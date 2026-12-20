//! Project instructions: a file in the workspace root (ALTAIR.md, AGENTS.md, CLAUDE.md or
//! .github/copilot-instructions.md) the user wrote for the folder. Read through the same
//! allowlist and path checks as the file tools.

use std::{
    fs,
    io::Write,
    path::{Path, PathBuf},
    time::UNIX_EPOCH,
};

use serde::Serialize;
use tauri::{AppHandle, State};
use tauri_plugin_opener::OpenerExt;

use crate::{
    api_err,
    workspace::{self, Workspaces},
    ApiResult,
};

/// Looked for in this order; the first that exists wins. Names are matched ignoring case.
pub(crate) const CANDIDATES: &[&str] = &["ALTAIR.md", "AGENTS.md", "CLAUDE.md", ".github/copilot-instructions.md"];
/// At most this much of the file goes into the system prompt.
pub(crate) const MAX_TEXT: usize = 16 * 1024;
const TEMPLATE: &str = "# Instructions for Altair\n\n\
<!-- Altair reads this file at the start of every reply in this folder and follows it. -->\n\
<!-- Describe the project, preferred stack, style, language and anything the AI should always do here. -->\n\
<!-- For example: \"Plain HTML, CSS and JavaScript, no frameworks. Answer in English. Keep the design minimal.\" -->\n\n";

/// The entry of `dir` called `name`, ignoring case (the name as it is on disk).
fn entry_named(dir: &Path, name: &str) -> Option<PathBuf> {
    let exact = dir.join(name);
    fs::read_dir(dir)
        .ok()?
        .flatten()
        .map(|e| e.path())
        .find(|p| p.file_name().is_some_and(|n| n.to_string_lossy().eq_ignore_ascii_case(name)))
        .or_else(|| exact.exists().then_some(exact))
}

/// The instructions file in `root`: its path relative to the root (forward slashes, as on disk).
pub(crate) fn find_instructions(root: &Path) -> Option<String> {
    CANDIDATES.iter().find_map(|candidate| {
        let mut at = root.to_path_buf();
        let mut parts = Vec::new();
        for part in candidate.split('/') {
            at = entry_named(&at, part)?;
            parts.push(at.file_name()?.to_string_lossy().into_owned());
        }
        at.is_file().then(|| parts.join("/"))
    })
}

/// Size and modified time: changes whenever the file does (cheap to check before every reply).
fn stamp(full: &Path) -> Option<String> {
    let meta = fs::metadata(full).ok()?;
    let modified = meta.modified().ok()?.duration_since(UNIX_EPOCH).ok()?.as_nanos();
    Some(format!("{}-{modified}", meta.len()))
}

/// `text` cut to at most `max` bytes (at a line break when there's one in the last quarter), with
/// a note saying so. The flag says whether anything was cut.
pub(crate) fn cut_text(text: &str, max: usize) -> (String, bool) {
    if text.len() <= max {
        return (text.to_string(), false);
    }
    let mut end = max;
    while !text.is_char_boundary(end) {
        end -= 1;
    }
    if let Some(nl) = text[..end].rfind('\n').filter(|&nl| nl >= max * 3 / 4) {
        end = nl;
    }
    let kb = max / 1024;
    (format!("{}\n\n[The file goes on; only its first {kb} KB is included.]", text[..end].trim_end()), true)
}

#[derive(Debug, Default, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Instructions {
    /// Relative path of the file, `None` when the folder has none.
    file: Option<String>,
    stamp: Option<String>,
    /// Left out when `unchanged`.
    text: Option<String>,
    truncated: bool,
    /// The stamp matches `known`: the caller's copy is current.
    unchanged: bool,
}

fn instructions_in(root: &Path, known: Option<&str>) -> ApiResult<Instructions> {
    let Some(file) = find_instructions(root) else { return Ok(Instructions::default()) };
    let (full, _) = workspace::resolve(root, &file, false)?;
    let stamp = stamp(&full);
    if stamp.is_some() && stamp.as_deref() == known {
        return Ok(Instructions { file: Some(file), stamp, unchanged: true, ..Default::default() });
    }
    let (text, truncated) = match workspace::read_text(root, &file)? {
        Some(text) => cut_text(&text, MAX_TEXT),
        None => (String::new(), false),
    };
    Ok(Instructions { file: Some(file), stamp, text: Some(text), truncated, unchanged: false })
}

/// The workspace's instructions file. `known`: the stamp the caller already has; when it still
/// matches, the text isn't read again.
#[tauri::command]
pub async fn project_instructions(ws: State<'_, Workspaces>, root: String, known: Option<String>) -> ApiResult<Instructions> {
    let folders = ws.folders();
    workspace::blocking(move || instructions_in(&workspace::open_root(&folders, &root)?, known.as_deref())).await
}

fn open(app: &AppHandle, full: &Path) -> ApiResult<()> {
    app.opener()
        .open_path(full.to_string_lossy(), None::<&str>)
        .map_err(|e| api_err(500, format!("Couldn't open {}: {e}", full.display())))
}

/// Opens the instructions file with the system's default app.
#[tauri::command]
pub async fn open_instructions(app: AppHandle, ws: State<'_, Workspaces>, root: String) -> ApiResult<()> {
    let root = workspace::open_root(&ws.folders(), &root)?;
    let file = find_instructions(&root).ok_or_else(|| api_err(404, "This folder has no instructions file."))?;
    let (full, _) = workspace::resolve(&root, &file, false)?;
    open(&app, &full)
}

fn create_in(root: &Path) -> ApiResult<PathBuf> {
    if let Some(file) = find_instructions(root) {
        return Err(api_err(409, format!("This folder already has {file}.")));
    }
    let (full, rel) = workspace::resolve(root, "ALTAIR.md", true)?;
    let mut f = fs::File::create_new(&full).map_err(|e| api_err(500, format!("Couldn't create {rel}: {e}")))?;
    f.write_all(TEMPLATE.as_bytes()).map_err(|e| api_err(500, format!("Couldn't write {rel}: {e}")))?;
    Ok(full)
}

/// Writes a short ALTAIR.md template into the root (only when there's no instructions file yet)
/// and opens it.
#[tauri::command]
pub async fn create_instructions(app: AppHandle, ws: State<'_, Workspaces>, root: String) -> ApiResult<String> {
    let root = workspace::open_root(&ws.folders(), &root)?;
    let full = create_in(&root)?;
    open(&app, &full)?;
    Ok("ALTAIR.md".into())
}

#[cfg(test)]
mod tests {
    use super::*;

    struct Temp(PathBuf);
    impl Temp {
        fn new(name: &str) -> Self {
            let nanos = std::time::SystemTime::now().duration_since(UNIX_EPOCH).unwrap().as_nanos();
            let dir = std::env::temp_dir().join(format!("altair-proj-{name}-{}-{nanos}", std::process::id()));
            fs::create_dir_all(&dir).unwrap();
            Self(dunce::canonicalize(dir).unwrap())
        }
        fn file(&self, rel: &str, text: &str) {
            let p = self.0.join(rel);
            fs::create_dir_all(p.parent().unwrap()).unwrap();
            fs::write(p, text).unwrap();
        }
    }
    impl Drop for Temp {
        fn drop(&mut self) {
            let _ = fs::remove_dir_all(&self.0);
        }
    }

    #[test]
    fn finds_the_first_instructions_file() {
        let t = Temp::new("find");
        assert_eq!(find_instructions(&t.0), None);
        t.file(".github/Copilot-Instructions.md", "copilot");
        assert_eq!(find_instructions(&t.0).as_deref(), Some(".github/Copilot-Instructions.md"));
        t.file("claude.md", "claude");
        assert_eq!(find_instructions(&t.0).as_deref(), Some("claude.md"));
        t.file("Agents.MD", "agents");
        assert_eq!(find_instructions(&t.0).as_deref(), Some("Agents.MD"));
        t.file("ALTAIR.md", "altair");
        assert_eq!(find_instructions(&t.0).as_deref(), Some("ALTAIR.md"));
        // A folder with the name doesn't count.
        let t2 = Temp::new("dir");
        fs::create_dir_all(t2.0.join("ALTAIR.md")).unwrap();
        t2.file("AGENTS.md", "x");
        assert_eq!(find_instructions(&t2.0).as_deref(), Some("AGENTS.md"));
    }

    #[test]
    fn reads_and_stamps_instructions() {
        let t = Temp::new("read");
        let none = instructions_in(&t.0, None).unwrap();
        assert!(none.file.is_none() && none.text.is_none());
        t.file("AGENTS.md", "Use tabs.");
        let got = instructions_in(&t.0, None).unwrap();
        assert_eq!(got.file.as_deref(), Some("AGENTS.md"));
        assert_eq!(got.text.as_deref(), Some("Use tabs."));
        assert!(!got.truncated && !got.unchanged);
        let again = instructions_in(&t.0, got.stamp.as_deref()).unwrap();
        assert!(again.unchanged && again.text.is_none());
        t.file("AGENTS.md", "Use spaces, four of them.");
        let changed = instructions_in(&t.0, got.stamp.as_deref()).unwrap();
        assert_eq!(changed.text.as_deref(), Some("Use spaces, four of them."));
    }

    #[test]
    fn cuts_long_files_with_a_note() {
        let long = "abcdé\n".repeat(5000);
        let (text, cut) = cut_text(&long, MAX_TEXT);
        assert!(cut);
        assert!(text.len() < MAX_TEXT + 100);
        assert!(text.ends_with("[The file goes on; only its first 16 KB is included.]"));
        assert_eq!(cut_text("short", MAX_TEXT), ("short".to_string(), false));
        // Never splits a character.
        let (t, _) = cut_text(&"é".repeat(10), 5);
        assert!(t.starts_with("éé"));
    }

    #[test]
    fn creates_the_template_only_once() {
        let t = Temp::new("create");
        let full = create_in(&t.0).unwrap();
        assert!(fs::read_to_string(full).unwrap().starts_with("# Instructions for Altair"));
        assert_eq!(create_in(&t.0).unwrap_err().status, 409);
        let t2 = Temp::new("create2");
        t2.file("claude.md", "x");
        assert_eq!(create_in(&t2.0).unwrap_err().status, 409);
    }
}

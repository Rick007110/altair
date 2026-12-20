//! Saving a chat as Markdown, and files the chat offers for download (diagrams, widgets, skills).
//! The webview never names a path: Rust shows the save dialog and writes only to the file the
//! user picked there.

use std::path::{Path, PathBuf};

use tauri::{AppHandle, Manager};
use tauri_plugin_dialog::DialogExt;

use crate::{api_err, workspace, ApiResult};

/// A chat export larger than this is refused (images are never embedded, so this is plenty).
const MAX_EXPORT: usize = 32 * 1024 * 1024;

/// A file name from a chat title: no characters Windows refuses, no device names, at most 80 chars.
pub(crate) fn file_stem(title: &str) -> String {
    let cleaned: String = title
        .chars()
        .map(|c| if c.is_control() || "<>:\"/\\|?*".contains(c) { ' ' } else { c })
        .collect();
    let squeezed = cleaned.split_whitespace().collect::<Vec<_>>().join(" ");
    let mut stem: String = squeezed.chars().take(80).collect();
    stem = stem.trim_matches(['.', ' ']).to_string();
    if stem.is_empty() || workspace::is_device(&stem) { "chat".into() } else { stem }
}

/// The path the dialog returned, checked: absolute, a file name Windows accepts, not a folder.
/// Without an extension it gets `.md`.
pub(crate) fn export_target(picked: &Path) -> ApiResult<PathBuf> {
    save_target(picked, "md")
}

/// [`export_target`] with the extension to add when the picked name has none.
pub(crate) fn save_target(picked: &Path, default_ext: &str) -> ApiResult<PathBuf> {
    if !picked.is_absolute() {
        return Err(api_err(400, "The save dialog returned a relative path."));
    }
    let name = picked.file_name().map(|n| n.to_string_lossy().into_owned()).unwrap_or_default();
    if name.trim_matches(['.', ' ']).is_empty() || name.contains(':') || workspace::is_device(&name) {
        return Err(api_err(400, format!("{name} isn't a file name Altair can write.")));
    }
    let mut target = picked.to_path_buf();
    if target.extension().is_none() && !default_ext.is_empty() {
        target.set_extension(default_ext);
    }
    if target.is_dir() {
        return Err(api_err(400, format!("{} is a folder.", target.display())));
    }
    if !target.parent().is_some_and(Path::is_dir) {
        return Err(api_err(404, "The folder to save in doesn't exist."));
    }
    Ok(target)
}

/// Shows the save dialog (named after `title`) and writes `text` to the chosen file. Resolves
/// with the path written, or `None` when the user cancelled.
#[tauri::command]
pub async fn export_markdown(app: AppHandle, title: String, text: String) -> ApiResult<Option<String>> {
    if text.len() > MAX_EXPORT {
        return Err(api_err(413, "This chat is too large to export."));
    }
    let (tx, rx) = tokio::sync::oneshot::channel();
    let mut dialog = app
        .dialog()
        .file()
        .set_title("Export chat as Markdown")
        .set_file_name(format!("{}.md", file_stem(&title)))
        .add_filter("Markdown", &["md"]);
    if let Some(main) = app.get_window("main") {
        dialog = dialog.set_parent(&main);
    }
    dialog.save_file(move |file| {
        let _ = tx.send(file);
    });
    let Some(file) = rx.await.ok().flatten() else { return Ok(None) };
    let picked = file.into_path().map_err(|e| api_err(400, e.to_string()))?;
    workspace::blocking(move || {
        let target = export_target(&picked)?;
        workspace::write_atomic(&target, text.as_bytes())
            .map_err(|e| api_err(500, format!("Couldn't write {}: {e}", target.display())))?;
        Ok(Some(target.display().to_string()))
    })
    .await
}

/// A download larger than this is refused (diagrams, widgets and skills are far smaller).
const MAX_DOWNLOAD: usize = 32 * 1024 * 1024;

/// What the file dialog filters on, from the suggested name's extension.
fn filter_for(ext: &str) -> (&'static str, &'static [&'static str]) {
    match ext {
        "svg" => ("SVG image", &["svg"]),
        "png" => ("PNG image", &["png"]),
        "html" | "htm" => ("Web page", &["html", "htm"]),
        "md" => ("Markdown", &["md"]),
        "json" => ("JSON", &["json"]),
        "csv" => ("CSV", &["csv"]),
        "txt" => ("Text", &["txt"]),
        _ => ("All files", &["*"]),
    }
}

/// The browser's download link does nothing in Altair's window, so downloads come here: the save
/// dialog opens in Downloads with `name` filled in, and `data` (base64) is written to the file the
/// user picks. Resolves with the path written, or `None` when cancelled.
#[tauri::command]
pub async fn save_download(app: AppHandle, name: String, data: String) -> ApiResult<Option<String>> {
    use base64::Engine as _;
    if data.len() > MAX_DOWNLOAD / 3 * 4 + 4 {
        return Err(api_err(413, "This file is too large to save."));
    }
    let bytes = base64::engine::general_purpose::STANDARD
        .decode(data.as_bytes())
        .map_err(|e| api_err(400, format!("The file data isn't valid: {e}")))?;
    let suggested = Path::new(&name);
    let ext = suggested.extension().map(|e| e.to_string_lossy().to_ascii_lowercase()).unwrap_or_default();
    let stem = file_stem(&suggested.file_stem().map(|s| s.to_string_lossy().into_owned()).unwrap_or_default());
    let file_name = if ext.is_empty() { stem } else { format!("{stem}.{ext}") };
    let (label, exts) = filter_for(&ext);

    let (tx, rx) = tokio::sync::oneshot::channel();
    let mut dialog = app.dialog().file().set_title("Save file").set_file_name(&file_name).add_filter(label, exts);
    if let Ok(dir) = app.path().download_dir() {
        dialog = dialog.set_directory(dir);
    }
    if let Some(main) = app.get_window("main") {
        dialog = dialog.set_parent(&main);
    }
    dialog.save_file(move |file| {
        let _ = tx.send(file);
    });
    let Some(file) = rx.await.ok().flatten() else { return Ok(None) };
    let picked = file.into_path().map_err(|e| api_err(400, e.to_string()))?;
    workspace::blocking(move || {
        let target = save_target(&picked, &ext)?;
        workspace::write_atomic(&target, &bytes).map_err(|e| api_err(500, format!("Couldn't write {}: {e}", target.display())))?;
        Ok(Some(target.display().to_string()))
    })
    .await
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn makes_safe_file_names() {
        assert_eq!(file_stem("What is: a/b?"), "What is a b");
        assert_eq!(file_stem("  ...  "), "chat");
        assert_eq!(file_stem("CON"), "chat");
        assert_eq!(file_stem("line\nbreak\ttab"), "line break tab");
        assert_eq!(file_stem(&"x".repeat(200)).len(), 80);
    }

    #[test]
    fn checks_the_picked_path() {
        let dir = dunce::canonicalize(std::env::temp_dir()).unwrap();
        // Relative paths are refused.
        assert_eq!(export_target(Path::new("chat.md")).unwrap_err().status, 400);
        // An extension is added when there's none; an existing one is kept.
        assert_eq!(export_target(&dir.join("notes")).unwrap(), dir.join("notes.md"));
        assert_eq!(export_target(&dir.join("notes.markdown")).unwrap(), dir.join("notes.markdown"));
        // Device names and folders are refused.
        assert_eq!(export_target(&dir.join("NUL.md")).unwrap_err().status, 400);
        assert_eq!(export_target(&dir.join("..")).unwrap_err().status, 400);
        let sub = dir.join(format!("altair-export-test-{}.md", std::process::id()));
        std::fs::create_dir_all(&sub).unwrap();
        let refused = export_target(&sub);
        std::fs::remove_dir_all(&sub).unwrap();
        assert_eq!(refused.unwrap_err().status, 400);
        // A download keeps its own extension, or gets the suggested one.
        assert_eq!(save_target(&dir.join("diagram"), "svg").unwrap(), dir.join("diagram.svg"));
        assert_eq!(save_target(&dir.join("widget.htm"), "html").unwrap(), dir.join("widget.htm"));
        assert_eq!(filter_for("png").1, &["png"]);
        // A missing folder is refused.
        assert_eq!(export_target(&dir.join("no-such-folder-altair").join("a.md")).unwrap_err().status, 404);
    }
}

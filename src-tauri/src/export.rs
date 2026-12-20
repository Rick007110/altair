//! Saving a chat as Markdown. The webview never names a path: Rust shows the save dialog and
//! writes only to the file the user picked there.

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
    if !picked.is_absolute() {
        return Err(api_err(400, "The save dialog returned a relative path."));
    }
    let name = picked.file_name().map(|n| n.to_string_lossy().into_owned()).unwrap_or_default();
    if name.trim_matches(['.', ' ']).is_empty() || name.contains(':') || workspace::is_device(&name) {
        return Err(api_err(400, format!("{name} isn't a file name Altair can write.")));
    }
    let mut target = picked.to_path_buf();
    if target.extension().is_none() {
        target.set_extension("md");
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
        // A missing folder is refused.
        assert_eq!(export_target(&dir.join("no-such-folder-altair").join("a.md")).unwrap_err().status, 404);
    }
}

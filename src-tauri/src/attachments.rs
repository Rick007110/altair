//! Attachments (images, text files and PDFs) kept as files in `<app data>/attachments/<id>.<ext>`.
//!
//! The UI saves the bytes once and keeps only the id in the chat; it reads them back when it
//! sends a message or shows the image. See `docs/CONTRACT-attachments.md`, section 2.

use std::{
    io::Write,
    path::{Path, PathBuf},
};

use base64::Engine;
use serde::Serialize;
use tauri::{AppHandle, Manager};

use crate::{ApiResult, api_err};

/// Bigger files are refused (413).
pub const MAX_BYTES: usize = 10 * 1024 * 1024;

/// The types that can be saved, with their file extension.
const TYPES: &[(&str, &str)] =
    &[("image/png", "png"), ("image/jpeg", "jpg"), ("image/webp", "webp"), ("image/gif", "gif"), ("text/plain", "txt"), ("application/pdf", "pdf")];

#[derive(Debug, Serialize)]
pub struct Saved {
    pub id: String,
    pub mime: String,
    pub size: usize,
}

#[derive(Debug, Serialize)]
pub struct Loaded {
    pub mime: String,
    /// Base64, no `data:` prefix.
    pub data: String,
}

#[derive(Debug, Serialize, PartialEq)]
pub struct Usage {
    pub count: u64,
    pub bytes: u64,
}

/// A MIME type the UI sent, without parameters (`text/plain; charset=utf-8` → `text/plain`).
/// `image/jpg` counts as `image/jpeg`.
fn clean_mime(raw: &str) -> String {
    let mime = raw.split(';').next().unwrap_or_default().trim().to_ascii_lowercase();
    if mime == "image/jpg" { "image/jpeg".into() } else { mime }
}

fn ext_of(mime: &str) -> Option<&'static str> {
    TYPES.iter().find(|(m, _)| *m == mime).map(|(_, e)| *e)
}

fn mime_of(ext: &str) -> Option<&'static str> {
    TYPES.iter().find(|(_, e)| *e == ext).map(|(m, _)| *m)
}

/// True when an image's or PDF's first bytes are what its type says. Text has no magic bytes.
pub fn magic_ok(mime: &str, bytes: &[u8]) -> bool {
    match mime {
        "image/png" => bytes.starts_with(b"\x89PNG\r\n\x1a\n"),
        "image/jpeg" => bytes.starts_with(&[0xFF, 0xD8, 0xFF]),
        "image/gif" => bytes.starts_with(b"GIF87a") || bytes.starts_with(b"GIF89a"),
        "image/webp" => bytes.len() >= 12 && bytes.starts_with(b"RIFF") && &bytes[8..12] == b"WEBP",
        "text/plain" => true,
        // Readers accept a PDF whose header sits a little further on, after some other bytes.
        "application/pdf" => bytes[..bytes.len().min(1024)].windows(5).any(|w| w == b"%PDF-"),
        _ => false,
    }
}

/// Exactly 16 lowercase hex characters: never a path, a dot or a separator.
pub fn valid_id(id: &str) -> bool {
    id.len() == 16 && id.bytes().all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b))
}

/// 16 hex characters from the OS's CSPRNG.
pub fn new_id() -> ApiResult<String> {
    let mut bytes = [0u8; 8];
    getrandom::fill(&mut bytes).map_err(|e| api_err(500, format!("No random numbers: {e}")))?;
    Ok(bytes.iter().map(|b| format!("{b:02x}")).collect())
}

/// What the UI sent, checked: the clean MIME type and its extension, or the error to give.
pub fn check(mime: &str, bytes: &[u8]) -> ApiResult<(String, &'static str)> {
    let mime = clean_mime(mime);
    let ext = ext_of(&mime).ok_or_else(|| api_err(415, format!("Can't attach this type of file ({mime})")))?;
    if bytes.len() > MAX_BYTES {
        return Err(api_err(413, "Attachments can be at most 10 MB"));
    }
    if !magic_ok(&mime, bytes) {
        return Err(api_err(415, format!("This file isn't a valid {mime} file")));
    }
    Ok((mime, ext))
}

/// Writes the bytes under a new id. A new file never replaces an existing one.
pub fn save_in(dir: &Path, mime: &str, bytes: &[u8]) -> ApiResult<Saved> {
    let (mime, ext) = check(mime, bytes)?;
    std::fs::create_dir_all(dir).map_err(|e| api_err(500, format!("Could not create the attachments folder: {e}")))?;
    for _ in 0..8 {
        let id = new_id()?;
        let path = dir.join(format!("{id}.{ext}"));
        let mut file = match std::fs::OpenOptions::new().write(true).create_new(true).open(&path) {
            Ok(f) => f,
            Err(e) if e.kind() == std::io::ErrorKind::AlreadyExists => continue,
            Err(e) => return Err(api_err(500, format!("Could not save the attachment: {e}"))),
        };
        if let Err(e) = file.write_all(bytes).and_then(|_| file.sync_all()) {
            drop(file);
            let _ = std::fs::remove_file(&path);
            return Err(api_err(500, format!("Could not save the attachment: {e}")));
        }
        return Ok(Saved { id, mime, size: bytes.len() });
    }
    Err(api_err(500, "Could not pick a new attachment id"))
}

/// The file of an id, with its MIME type. `None` for an invalid or unknown id.
fn find(dir: &Path, id: &str) -> Option<(PathBuf, &'static str)> {
    if !valid_id(id) {
        return None;
    }
    TYPES.iter().map(|(mime, ext)| (dir.join(format!("{id}.{ext}")), *mime)).find(|(path, _)| path.is_file())
}

pub fn read_in(dir: &Path, id: &str) -> ApiResult<Loaded> {
    let not_found = || api_err(404, "This attachment is no longer available");
    let (path, mime) = find(dir, id).ok_or_else(not_found)?;
    let bytes = std::fs::read(&path).map_err(|e| match e.kind() {
        std::io::ErrorKind::NotFound => not_found(),
        _ => api_err(500, format!("Could not read the attachment: {e}")),
    })?;
    Ok(Loaded { mime: mime.into(), data: base64::engine::general_purpose::STANDARD.encode(bytes) })
}

/// Removes the files of these ids; invalid and unknown ids are skipped.
pub fn delete_in(dir: &Path, ids: &[String]) {
    for id in ids.iter().filter(|id| valid_id(id)) {
        for (_, ext) in TYPES {
            let _ = std::fs::remove_file(dir.join(format!("{id}.{ext}")));
        }
    }
}

/// How many attachments there are and their total size. Only files named like attachments count.
pub fn usage_in(dir: &Path) -> Usage {
    let mut usage = Usage { count: 0, bytes: 0 };
    let Ok(entries) = std::fs::read_dir(dir) else { return usage };
    for entry in entries.flatten() {
        let name = entry.file_name();
        let Some((id, ext)) = name.to_str().and_then(|n| n.split_once('.')) else { continue };
        if !valid_id(id) || mime_of(ext).is_none() {
            continue;
        }
        if let Ok(meta) = entry.metadata()
            && meta.is_file()
        {
            usage.count += 1;
            usage.bytes += meta.len();
        }
    }
    usage
}

/* ----------------------------------------------------------- commands --- */

fn dir(app: &AppHandle) -> ApiResult<PathBuf> {
    let base = app.path().app_data_dir().map_err(|e| api_err(500, format!("No app data folder: {e}")))?;
    Ok(base.join("attachments"))
}

/// File work runs off the async threads.
async fn blocking<T: Send + 'static>(work: impl FnOnce() -> ApiResult<T> + Send + 'static) -> ApiResult<T> {
    tokio::task::spawn_blocking(work).await.map_err(|e| api_err(500, e.to_string()))?
}

/// Saves one attachment. The bytes are the raw invoke body; `x-mime` gives the type
/// (`x-name`, URI-encoded, is accepted but not needed: the UI keeps the name).
#[tauri::command]
pub async fn save_attachment(app: AppHandle, request: tauri::ipc::Request<'_>) -> ApiResult<Saved> {
    let tauri::ipc::InvokeBody::Raw(bytes) = request.body() else {
        return Err(api_err(400, "Expected the file's bytes"));
    };
    let mime = request.headers().get("x-mime").and_then(|v| v.to_str().ok()).unwrap_or_default().to_string();
    // Cheap checks before the bytes are copied.
    check(&mime, bytes)?;
    let bytes = bytes.clone();
    let dir = dir(&app)?;
    blocking(move || save_in(&dir, &mime, &bytes)).await
}

#[tauri::command]
pub async fn read_attachment(app: AppHandle, id: String) -> ApiResult<Loaded> {
    let dir = dir(&app)?;
    blocking(move || read_in(&dir, &id)).await
}

#[tauri::command]
pub async fn delete_attachments(app: AppHandle, ids: Vec<String>) -> ApiResult<()> {
    let dir = dir(&app)?;
    blocking(move || {
        delete_in(&dir, &ids);
        Ok(())
    })
    .await
}

#[tauri::command]
pub async fn attachments_usage(app: AppHandle) -> ApiResult<Usage> {
    let dir = dir(&app)?;
    blocking(move || Ok(usage_in(&dir))).await
}

#[cfg(test)]
mod tests {
    use super::*;

    const PNG: &[u8] = b"\x89PNG\r\n\x1a\n\0\0\0\rIHDR";
    const JPEG: &[u8] = &[0xFF, 0xD8, 0xFF, 0xE0, 0, 0x10, b'J', b'F', b'I', b'F'];
    const GIF: &[u8] = b"GIF89a\x01\0\x01\0";
    const WEBP: &[u8] = b"RIFF\x24\0\0\0WEBPVP8 ";

    /// A fresh, empty folder under the system temp folder.
    fn temp_dir(name: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!("altair-attachments-test-{name}-{}", new_id().unwrap()));
        let _ = std::fs::remove_dir_all(&dir);
        dir
    }

    #[test]
    fn checks_magic_bytes() {
        assert!(magic_ok("image/png", PNG));
        assert!(magic_ok("image/jpeg", JPEG));
        assert!(magic_ok("image/gif", GIF) && magic_ok("image/gif", b"GIF87a...."));
        assert!(magic_ok("image/webp", WEBP));
        assert!(magic_ok("text/plain", b"") && magic_ok("text/plain", b"hello"));
        // A JPEG sent as a PNG, a truncated header, a RIFF that isn't WebP (a WAV), an unknown type.
        assert!(!magic_ok("image/png", JPEG));
        assert!(!magic_ok("image/png", &PNG[..4]));
        assert!(!magic_ok("image/webp", b"RIFF\x24\0\0\0WAVEfmt "));
        assert!(!magic_ok("image/webp", b"RIFF"));
        assert!(!magic_ok("image/gif", PNG));
        assert!(magic_ok("application/pdf", b"%PDF-1.7\n") && magic_ok("application/pdf", b"\r\n\0%PDF-1.4"));
        assert!(!magic_ok("application/pdf", b"") && !magic_ok("application/pdf", PNG) && !magic_ok("application/zip", b"PK"));
        // Too far in to be a header.
        assert!(!magic_ok("application/pdf", &[vec![b' '; 2000], b"%PDF-1.7".to_vec()].concat()));
    }

    #[test]
    fn checks_type_and_size() {
        assert_eq!(check("image/png", PNG).unwrap(), ("image/png".to_string(), "png"));
        assert_eq!(check("IMAGE/JPG", JPEG).unwrap(), ("image/jpeg".to_string(), "jpg"));
        assert_eq!(check("text/plain; charset=utf-8", b"x").unwrap(), ("text/plain".to_string(), "txt"));
        assert_eq!(check("application/pdf", b"%PDF-1.7").unwrap(), ("application/pdf".to_string(), "pdf"));
        assert_eq!(check("application/pdf", b"%PDF").unwrap_err().status, 415);
        assert_eq!(check("image/svg+xml", b"<svg/>").unwrap_err().status, 415);
        assert_eq!(check("image/png", JPEG).unwrap_err().status, 415);
        let big = vec![b'a'; MAX_BYTES + 1];
        assert_eq!(check("text/plain", &big).unwrap_err().status, 413);
        assert!(check("text/plain", &big[..MAX_BYTES]).is_ok());
    }

    #[test]
    fn validates_ids() {
        assert!(valid_id("0123456789abcdef"));
        let id = new_id().unwrap();
        assert!(valid_id(&id), "{id}");
        assert_ne!(id, new_id().unwrap());
        for bad in ["", "0123456789abcde", "0123456789abcdef0", "0123456789ABCDEF", "0123456789abcdeg", "../../etc/passwd",
                    "..\\..\\windows\\x", "0123456789abcd.f", "0123456789abc/ef", "0123456789abcdé"] {
            assert!(!valid_id(bad), "{bad}");
        }
    }

    #[test]
    fn saves_reads_and_deletes() {
        let dir = temp_dir("roundtrip");
        // A missing folder: nothing there yet.
        assert_eq!(usage_in(&dir), Usage { count: 0, bytes: 0 });

        let png = save_in(&dir, "image/png", PNG).unwrap();
        assert!(valid_id(&png.id));
        assert_eq!((png.mime.as_str(), png.size), ("image/png", PNG.len()));
        assert!(dir.join(format!("{}.png", png.id)).is_file());
        let text = save_in(&dir, "text/plain", "héllo".as_bytes()).unwrap();
        assert_ne!(png.id, text.id);
        assert_eq!(save_in(&dir, "image/gif", PNG).unwrap_err().status, 415);

        let loaded = read_in(&dir, &png.id).unwrap();
        assert_eq!(loaded.mime, "image/png");
        assert_eq!(base64::engine::general_purpose::STANDARD.decode(&loaded.data).unwrap(), PNG);
        assert_eq!(read_in(&dir, &text.id).unwrap().data, "aMOpbGxv");

        // Other files in the folder don't count and can't be read.
        std::fs::write(dir.join("notes.txt"), "not an attachment").unwrap();
        assert_eq!(usage_in(&dir), Usage { count: 2, bytes: (PNG.len() + "héllo".len()) as u64 });
        assert_eq!(read_in(&dir, "notes").unwrap_err().status, 404);
        assert_eq!(read_in(&dir, "0000000000000000").unwrap_err().status, 404);
        assert_eq!(read_in(&dir, "../attachments/x").unwrap_err().status, 404);

        delete_in(&dir, &[png.id.clone(), "0000000000000000".into(), "../notes".into()]);
        assert_eq!(read_in(&dir, &png.id).unwrap_err().status, 404);
        // A PDF is kept, read back and deleted like the rest.
        let pdf = save_in(&dir, "application/pdf", b"%PDF-1.7 x").unwrap();
        assert_eq!(read_in(&dir, &pdf.id).unwrap().mime, "application/pdf");
        delete_in(&dir, std::slice::from_ref(&pdf.id));
        assert_eq!(read_in(&dir, &pdf.id).unwrap_err().status, 404);
        assert!(dir.join("notes.txt").is_file());
        assert_eq!(usage_in(&dir).count, 1);
        let _ = std::fs::remove_dir_all(&dir);
    }
}

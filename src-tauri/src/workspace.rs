//! Workspace folders and the file tools, as `docs/CONTRACT-workspace.md` (sections 2 and 3) describes.
//!
//! Only folders the user picked in the native dialog are accepted as a root. Every path is
//! resolved inside that root with symlinks and junctions followed, so nothing outside it can be
//! read or changed, whatever path the model sends.

use std::{
    fs,
    io::{self, Write},
    path::{Component, Path, PathBuf, Prefix},
    sync::Mutex,
    time::{SystemTime, UNIX_EPOCH},
};

use globset::{GlobBuilder, GlobMatcher};
use ignore::WalkBuilder;
use regex::Regex;
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use tauri::{AppHandle, Manager, State};
use tauri_plugin_dialog::DialogExt;

use crate::{ApiError, ApiResult, api_err, checkpoints};

/// Files larger than this can't be read.
const MAX_READ: u64 = 2 * 1024 * 1024;
/// Files larger than this can't be edited or searched, and content larger than this can't be written.
const MAX_EDIT: u64 = 1024 * 1024;
const MAX_ENTRIES: usize = 400;
const MAX_MATCHES: usize = 200;
const MAX_PER_FILE: usize = 20;
const MAX_MATCH_CHARS: usize = 200;
/// A NUL byte this close to the start means binary.
const SNIFF: usize = 8192;
/// Folders that are never walked, ignore files or not.
const SKIPPED: &[&str] = &["node_modules", "target", ".git", "dist", "build", ".next", "__pycache__", ".venv"];

/* ---------------------------------------------------------- allowlist --- */

/// The folders the user picked, saved as workspaces.json in the app's config folder.
#[derive(Default)]
pub struct Workspaces {
    folders: Mutex<Vec<PathBuf>>,
    file: Mutex<Option<PathBuf>>,
}

#[derive(Default, Serialize, Deserialize)]
struct Saved {
    #[serde(default)]
    folders: Vec<PathBuf>,
}

impl Workspaces {
    /// Reads the saved list (if any) and remembers where to save it.
    pub fn load(&self, file: PathBuf) {
        if let Some(saved) = fs::read_to_string(&file).ok().and_then(|t| serde_json::from_str::<Saved>(&t).ok()) {
            *self.folders.lock().unwrap() = saved.folders;
        }
        *self.file.lock().unwrap() = Some(file);
    }

    pub(crate) fn folders(&self) -> Vec<PathBuf> {
        self.folders.lock().unwrap().clone()
    }

    fn add(&self, folder: PathBuf) -> ApiResult<()> {
        let saved = {
            let mut folders = self.folders.lock().unwrap();
            if !folders.iter().any(|f| same(f, &folder)) {
                folders.push(folder);
            }
            Saved { folders: folders.clone() }
        };
        let Some(file) = self.file.lock().unwrap().clone() else { return Ok(()) };
        let text = serde_json::to_string_pretty(&saved).map_err(|e| api_err(500, e.to_string()))?;
        if let Some(dir) = file.parent() {
            let _ = fs::create_dir_all(dir);
        }
        fs::write(&file, text).map_err(|e| api_err(500, format!("Could not save the workspace list: {e}")))
    }
}

/// A path's components for comparing: lowercase, and `\\?\C:` the same as `C:`.
fn keys(p: &Path) -> Vec<String> {
    p.components()
        .map(|c| match c {
            Component::Prefix(prefix) => match prefix.kind() {
                Prefix::Disk(d) | Prefix::VerbatimDisk(d) => format!("{}:", (d as char).to_ascii_lowercase()),
                Prefix::UNC(server, share) | Prefix::VerbatimUNC(server, share) => {
                    format!(r"\\{}\{}", server.to_string_lossy(), share.to_string_lossy()).to_lowercase()
                }
                _ => c.as_os_str().to_string_lossy().to_lowercase(),
            },
            _ => c.as_os_str().to_string_lossy().to_lowercase(),
        })
        .collect()
}

pub(crate) fn same(a: &Path, b: &Path) -> bool {
    keys(a) == keys(b)
}

fn inside(p: &Path, root: &Path) -> bool {
    keys(p).starts_with(&keys(root))
}

/// `.` and `..` worked out without touching the disk (`..` never goes above the drive).
fn normalize(p: &Path) -> PathBuf {
    let mut out = PathBuf::new();
    for c in p.components() {
        match c {
            Component::CurDir => {}
            Component::ParentDir => {
                out.pop();
            }
            other => out.push(other.as_os_str()),
        }
    }
    out
}

fn not_allowed(root: &str) -> ApiError {
    api_err(403, format!("{root} isn't a workspace folder you picked. Pick it with the folder button first."))
}

/// The allowlisted folder that `root` names (compared canonically, ignoring case). 403 if none.
fn allowed(folders: &[PathBuf], root: &str) -> ApiResult<PathBuf> {
    let given = Path::new(root.trim());
    if !given.is_absolute() {
        return Err(not_allowed(root));
    }
    let lexical = normalize(dunce::simplified(given));
    let probe = dunce::canonicalize(&lexical).unwrap_or(lexical);
    folders.iter().find(|f| same(f, &probe)).cloned().ok_or_else(|| not_allowed(root))
}

/// The canonical root for a file command: allowlisted, still there, and still the same folder.
pub(crate) fn open_root(folders: &[PathBuf], root: &str) -> ApiResult<PathBuf> {
    let entry = allowed(folders, root)?;
    match dunce::canonicalize(&entry) {
        Ok(real) if same(&real, &entry) && real.is_dir() => Ok(real),
        // Replaced by a link to somewhere else, or by a file.
        Ok(_) => Err(not_allowed(root)),
        Err(_) => Err(api_err(404, format!("The workspace folder {} is gone.", entry.display()))),
    }
}

/* -------------------------------------------------------------- paths --- */

/// `CON`, `nul.txt`, `COM1` and the like, which Windows treats as devices.
pub(crate) fn is_device(name: &str) -> bool {
    let stem = name.split('.').next().unwrap_or_default().trim_end_matches([' ', '.']).to_ascii_uppercase();
    matches!(stem.as_str(), "CON" | "PRN" | "AUX" | "NUL" | "CONIN$" | "CONOUT$")
        || ((stem.starts_with("COM") || stem.starts_with("LPT"))
            && stem.chars().count() == 4
            && stem.chars().last().is_some_and(|c| c.is_ascii_digit() || "¹²³".contains(c)))
}

/// `.git`, also as Windows reads `.git.` and `.GIT `.
fn is_git(name: &str) -> bool {
    name.trim_end_matches([' ', '.']).eq_ignore_ascii_case(".git")
}

/// Forward-slash path below `root` (`.` for the root itself).
fn shown(full: &Path, root: &Path) -> String {
    let skip = root.components().count();
    let parts: Vec<String> = full.components().skip(skip).map(|c| c.as_os_str().to_string_lossy().into_owned()).collect();
    if parts.is_empty() { ".".into() } else { parts.join("/") }
}

/// A path the model sent, checked and made absolute: (absolute path, path shown to the model).
/// `write` also refuses anything inside `.git`.
pub(crate) fn resolve(root: &Path, path: &str, write: bool) -> ApiResult<(PathBuf, String)> {
    let raw = path.trim();
    let outside = || api_err(403, format!("That path is outside the workspace ({raw})."));
    let given = Path::new(raw);
    let joined = if raw.is_empty() {
        root.to_path_buf()
    } else if given.is_absolute() {
        dunce::simplified(given).to_path_buf()
    } else if given.has_root() || matches!(given.components().next(), Some(Component::Prefix(_))) {
        // `\Windows` or `C:file`: relative to some other folder.
        return Err(outside());
    } else {
        root.join(given)
    };
    let lexical = normalize(&joined);

    // Follow links and junctions as far as the path exists; the rest is joined on as written.
    let mut base = lexical.clone();
    let mut tail = Vec::new();
    let real = loop {
        match dunce::canonicalize(&base) {
            Ok(real) => break real,
            Err(_) => {
                // It's there but can't be followed (a broken link, or no access): refuse.
                if fs::symlink_metadata(&base).is_ok() {
                    return Err(outside());
                }
                let Some(name) = base.file_name().map(|n| n.to_os_string()) else { return Err(outside()) };
                tail.push(name);
                base.pop();
            }
        }
    };
    let full = tail.into_iter().rev().fold(real, |p, name| p.join(name));
    if !inside(&full, root) {
        return Err(outside());
    }

    let rel = shown(&full, root);
    for c in full.components().skip(root.components().count()) {
        let name = c.as_os_str().to_string_lossy();
        // A `..` kept as a name (from a `\\?\` path) would climb out once Windows reads it.
        if !matches!(c, Component::Normal(_)) || name.trim_matches(['.', ' ']).is_empty() {
            return Err(outside());
        }
        if name.contains(':') {
            return Err(api_err(403, format!("{rel} isn't a valid file name.")));
        }
        if is_device(&name) {
            return Err(api_err(403, format!("{rel} uses a name Windows keeps for devices.")));
        }
        if write && is_git(&name) {
            return Err(api_err(403, format!("Altair doesn't change files inside .git ({rel}).")));
        }
    }
    Ok((full, rel))
}

/* ------------------------------------------------------------- content --- */

/// How a text file was stored, so an edit writes it back the same way.
#[derive(Clone, Copy, Debug, PartialEq)]
pub(crate) enum Enc {
    Utf8,
    Utf8Bom,
    Utf16Le,
    Utf16Be,
}

fn utf16(bytes: &[u8], read: fn([u8; 2]) -> u16) -> String {
    let units: Vec<u16> = bytes.as_chunks::<2>().0.iter().map(|c| read(*c)).collect();
    String::from_utf16_lossy(&units)
}

fn is_binary(bytes: &[u8]) -> bool {
    bytes[..bytes.len().min(SNIFF)].contains(&0)
}

/// Text from file bytes (BOMs honoured, invalid UTF-8 replaced). `None` for binary.
pub(crate) fn decode(bytes: &[u8]) -> Option<(String, Enc)> {
    if let Some(rest) = bytes.strip_prefix(b"\xEF\xBB\xBF") {
        return Some((String::from_utf8_lossy(rest).into_owned(), Enc::Utf8Bom));
    }
    if let Some(rest) = bytes.strip_prefix(b"\xFF\xFE") {
        return Some((utf16(rest, u16::from_le_bytes), Enc::Utf16Le));
    }
    if let Some(rest) = bytes.strip_prefix(b"\xFE\xFF") {
        return Some((utf16(rest, u16::from_be_bytes), Enc::Utf16Be));
    }
    if is_binary(bytes) {
        return None;
    }
    Some((String::from_utf8_lossy(bytes).into_owned(), Enc::Utf8))
}

fn encode(text: &str, enc: Enc) -> Vec<u8> {
    match enc {
        Enc::Utf8 => text.as_bytes().to_vec(),
        Enc::Utf8Bom => [b"\xEF\xBB\xBF".as_slice(), text.as_bytes()].concat(),
        Enc::Utf16Le => [0xFF, 0xFE].into_iter().chain(text.encode_utf16().flat_map(u16::to_le_bytes)).collect(),
        Enc::Utf16Be => [0xFE, 0xFF].into_iter().chain(text.encode_utf16().flat_map(u16::to_be_bytes)).collect(),
    }
}

/// Hex SHA-256.
pub(crate) fn hash(bytes: &[u8]) -> String {
    Sha256::digest(bytes).iter().map(|b| format!("{b:02x}")).collect()
}

/// `4.2 KB`
fn size_text(bytes: u64) -> String {
    match bytes {
        b if b < 1024 => format!("{b} B"),
        b if b < 1024 * 1024 => format!("{:.1} KB", b as f64 / 1024.0),
        b => format!("{:.1} MB", b as f64 / (1024.0 * 1024.0)),
    }
}

fn io_error(e: io::Error, rel: &str) -> ApiError {
    match e.kind() {
        io::ErrorKind::NotFound => api_err(404, format!("{rel} was not found.")),
        io::ErrorKind::PermissionDenied => api_err(403, format!("Windows refused access to {rel}.")),
        _ => api_err(500, format!("Could not use {rel}: {e}")),
    }
}

/// A file's bytes, if it's a file no larger than `cap`.
fn load(full: &Path, rel: &str, cap: u64) -> ApiResult<Vec<u8>> {
    let meta = fs::metadata(full).map_err(|e| io_error(e, rel))?;
    if meta.is_dir() {
        return Err(api_err(400, format!("{rel} is a folder, not a file.")));
    }
    if meta.len() > cap {
        return Err(api_err(413, format!("{rel} is too large ({}). The limit is {}.", size_text(meta.len()), size_text(cap))));
    }
    fs::read(full).map_err(|e| io_error(e, rel))
}

/// A file's text for editing: no larger than 1 MB, not binary, and valid UTF-8 unless it has a BOM.
fn load_text(full: &Path, rel: &str) -> ApiResult<(Vec<u8>, String, Enc)> {
    let bytes = load(full, rel, MAX_EDIT)?;
    let binary = || api_err(415, format!("{rel} is a binary file."));
    let (text, enc) = decode(&bytes).ok_or_else(binary)?;
    if enc == Enc::Utf8 && std::str::from_utf8(&bytes).is_err() {
        return Err(api_err(415, format!("{rel} isn't UTF-8 text, so it can't be changed safely.")));
    }
    Ok((bytes, text, enc))
}

/// A text file inside `root`, through the same checks as `read_file` (for Altair's own reads,
/// like the project instructions). `None` when it's binary.
pub(crate) fn read_text(root: &Path, path: &str) -> ApiResult<Option<String>> {
    let (full, rel) = resolve(root, path, false)?;
    Ok(decode(&load(&full, &rel, MAX_READ)?).map(|(text, _)| text))
}

/// The file's current bytes, or `None` when it doesn't exist.
pub(crate) fn current(full: &Path, rel: &str) -> ApiResult<Option<Vec<u8>>> {
    match fs::metadata(full) {
        Err(e) if e.kind() == io::ErrorKind::NotFound => Ok(None),
        Err(e) => Err(io_error(e, rel)),
        Ok(meta) if meta.is_dir() => Err(api_err(400, format!("{rel} is a folder, not a file."))),
        Ok(_) => fs::read(full).map(Some).map_err(|e| io_error(e, rel)),
    }
}

/// Writes to a temp file next to `target`, then renames it over the target.
pub(crate) fn write_atomic(target: &Path, bytes: &[u8]) -> io::Result<()> {
    let dir = target.parent().ok_or_else(|| io::Error::other("no parent folder"))?;
    fs::create_dir_all(dir)?;
    let name = target.file_name().unwrap_or_default().to_string_lossy();
    let nanos = SystemTime::now().duration_since(UNIX_EPOCH).map(|d| d.as_nanos()).unwrap_or_default();
    let tmp = dir.join(format!(".{name}.{}-{nanos}.tmp", std::process::id()));
    let result = (|| {
        let mut file = fs::File::create_new(&tmp)?;
        file.write_all(bytes)?;
        file.sync_all()?;
        drop(file);
        // rename replaces an existing file on Windows; remove and retry if it still refuses.
        fs::rename(&tmp, target).or_else(|_| {
            fs::remove_file(target)?;
            fs::rename(&tmp, target)
        })
    })();
    if result.is_err() {
        let _ = fs::remove_file(&tmp);
    }
    result
}

/* ----------------------------------------------------------- listing --- */

/// The walker `list_files` and `search_files` share: ignore files and hidden files are skipped,
/// and so are the folders in [`SKIPPED`]. Links aren't followed.
fn walker(start: &Path, depth: Option<usize>) -> WalkBuilder {
    let mut b = WalkBuilder::new(start);
    b.hidden(true)
        .git_ignore(true)
        .require_git(false)
        .follow_links(false)
        .max_depth(depth)
        .sort_by_file_name(|a, b| a.to_ascii_lowercase().cmp(&b.to_ascii_lowercase()).then_with(|| a.cmp(b)))
        .filter_entry(|e| {
            e.depth() == 0
                || !(e.file_type().is_some_and(|t| t.is_dir()) && SKIPPED.iter().any(|s| e.file_name().eq_ignore_ascii_case(s)))
        });
    b
}

#[derive(Debug, Serialize)]
pub struct Listing {
    text: String,
    truncated: bool,
}

fn list_in(root: &Path, path: &str, depth: Option<f64>) -> ApiResult<Listing> {
    let (full, rel) = resolve(root, path, false)?;
    let meta = fs::metadata(&full).map_err(|e| io_error(e, &rel))?;
    if !meta.is_dir() {
        return Err(api_err(400, format!("{rel} is a file, not a folder. Use read_file to read it.")));
    }
    let depth = depth.filter(|d| d.is_finite()).map_or(2, |d| d.round().clamp(1.0, 4.0) as usize);
    let mut lines = Vec::new();
    let mut truncated = false;
    for entry in walker(&full, Some(depth)).build().flatten() {
        if entry.depth() == 0 {
            continue;
        }
        if lines.len() == MAX_ENTRIES {
            truncated = true;
            break;
        }
        let indent = "  ".repeat(entry.depth() - 1);
        let name = entry.file_name().to_string_lossy();
        if entry.file_type().is_some_and(|t| t.is_dir()) {
            lines.push(format!("{indent}{name}/"));
        } else {
            let size = entry.metadata().map(|m| m.len()).unwrap_or_default();
            lines.push(format!("{indent}{name}  ({})", size_text(size)));
        }
    }
    let text = if lines.is_empty() { "(empty folder)".into() } else { lines.join("\n") };
    Ok(Listing { text, truncated })
}

/* ------------------------------------------------------------ reading --- */

#[derive(Debug, Serialize)]
pub struct FileText {
    text: String,
    lines: usize,
    truncated: bool,
    size: u64,
}

fn read_in(root: &Path, path: &str, offset: Option<f64>, limit: Option<f64>) -> ApiResult<FileText> {
    let (full, rel) = resolve(root, path, false)?;
    let bytes = load(&full, &rel, MAX_READ)?;
    let (text, _) = decode(&bytes).ok_or_else(|| api_err(415, format!("{rel} is a binary file.")))?;
    let all: Vec<&str> = text.lines().collect();
    let first = offset.filter(|o| o.is_finite()).map_or(1, |o| o.max(1.0) as usize);
    let limit = limit.filter(|l| l.is_finite()).map_or(2000, |l| l.clamp(1.0, 5000.0) as usize);
    if first > all.len() && !all.is_empty() {
        return Err(api_err(400, format!("{rel} has only {} lines.", all.len())));
    }
    let shown: Vec<String> = all.iter().enumerate().skip(first - 1).take(limit).map(|(i, line)| format!("{:>5}\t{line}", i + 1)).collect();
    Ok(FileText { text: shown.join("\n"), lines: all.len(), truncated: first - 1 + limit < all.len(), size: bytes.len() as u64 })
}

/* ----------------------------------------------------------- searching --- */

#[derive(Debug, Serialize)]
pub struct Found {
    text: String,
    matches: usize,
    truncated: bool,
}

enum Matcher {
    Text(String),
    Regex(Regex),
}

impl Matcher {
    fn is_match(&self, line: &str) -> bool {
        match self {
            Matcher::Text(q) => line.to_lowercase().contains(q),
            Matcher::Regex(r) => r.is_match(line),
        }
    }
}

/// At most `max` characters.
fn cut(s: &str, max: usize) -> &str {
    s.char_indices().nth(max).map_or(s, |(i, _)| &s[..i])
}

fn search_in(root: &Path, query: &str, path: &str, regex: bool, glob: Option<&str>) -> ApiResult<Found> {
    if query.is_empty() {
        return Err(api_err(400, "The search query is empty."));
    }
    let matcher = if regex {
        Matcher::Regex(Regex::new(query).map_err(|e| api_err(400, e.to_string()))?)
    } else {
        Matcher::Text(query.to_lowercase())
    };
    let glob: Option<(GlobMatcher, bool)> = match glob.map(str::trim).filter(|g| !g.is_empty()) {
        None => None,
        Some(g) => {
            let built = GlobBuilder::new(g).case_insensitive(true).build().map_err(|e| api_err(400, e.to_string()))?;
            Some((built.compile_matcher(), g.contains(['/', '\\'])))
        }
    };
    let (full, rel) = resolve(root, path, false)?;
    fs::metadata(&full).map_err(|e| io_error(e, &rel))?;

    let mut lines = Vec::new();
    let mut truncated = false;
    'files: for entry in walker(&full, None).build().flatten() {
        if !entry.file_type().is_some_and(|t| t.is_file()) {
            continue;
        }
        let file_rel = shown(entry.path(), root);
        if let Some((g, whole_path)) = &glob {
            let name = entry.file_name().to_string_lossy();
            if !g.is_match(if *whole_path { file_rel.as_str() } else { &name }) {
                continue;
            }
        }
        if entry.metadata().map_or(true, |m| m.len() > MAX_EDIT) {
            continue;
        }
        let Some((text, _)) = fs::read(entry.path()).ok().and_then(|b| decode(&b)) else { continue };
        let mut in_file = 0;
        for (i, line) in text.lines().enumerate() {
            if !matcher.is_match(line) {
                continue;
            }
            if lines.len() == MAX_MATCHES {
                truncated = true;
                break 'files;
            }
            if in_file == MAX_PER_FILE {
                truncated = true;
                break;
            }
            in_file += 1;
            lines.push(format!("{file_rel}:{}: {}", i + 1, cut(line.trim(), MAX_MATCH_CHARS)));
        }
    }
    Ok(Found { matches: lines.len(), text: lines.join("\n"), truncated })
}

/* ------------------------------------------------------------ writing --- */

#[derive(Debug, Serialize)]
pub struct Preview {
    path: String,
    exists: bool,
    old: Option<String>,
    new: String,
    hash: Option<String>,
}

#[derive(Debug, Serialize)]
pub struct Applied {
    path: String,
    bytes: usize,
    created: bool,
    /// With a checkpoint: whether the file's earlier state was saved for undo (CONTRACT-changes §2).
    #[serde(skip_serializing_if = "Option::is_none")]
    snapshot: Option<bool>,
}

fn check_content(content: &str) -> ApiResult<()> {
    if content.len() as u64 > MAX_EDIT {
        return Err(api_err(413, format!("The content is too large ({}). The limit is {}.", size_text(content.len() as u64), size_text(MAX_EDIT))));
    }
    Ok(())
}

/// `text` with `old` replaced by `new`, by the contract's rules (CRLF retried when nothing matched).
fn replace(text: &str, old: &str, new: &str, all: bool, rel: &str) -> ApiResult<String> {
    if old.is_empty() {
        return Err(api_err(400, "old_text is empty."));
    }
    let attempt = |old: &str, new: &str| -> Option<ApiResult<String>> {
        match text.matches(old).count() {
            0 => None,
            n if n > 1 && !all => Some(Err(api_err(
                409,
                format!("old_text occurs {n} times in {rel}. Add more surrounding text so it is unique, or set replace_all."),
            ))),
            _ => Some(Ok(if all { text.replace(old, new) } else { text.replacen(old, new, 1) })),
        }
    };
    if let Some(result) = attempt(old, new) {
        return result;
    }
    if text.contains("\r\n") {
        let crlf = |s: &str| s.replace("\r\n", "\n").replace('\n', "\r\n");
        let (old2, new2) = (crlf(old), crlf(new));
        if old2 != old
            && let Some(result) = attempt(&old2, &new2)
        {
            return result;
        }
    }
    Err(api_err(404, format!("old_text was not found in {rel}. Read the file again and copy the text exactly.")))
}

fn preview_write_in(root: &Path, path: &str, content: &str) -> ApiResult<Preview> {
    let (full, rel) = resolve(root, path, true)?;
    check_content(content)?;
    match current(&full, &rel)? {
        None => Ok(Preview { path: rel, exists: false, old: None, new: content.into(), hash: None }),
        Some(_) => {
            let (bytes, old, _) = load_text(&full, &rel)?;
            Ok(Preview { path: rel, exists: true, old: Some(old), new: content.into(), hash: Some(hash(&bytes)) })
        }
    }
}

fn preview_edit_in(root: &Path, path: &str, old_text: &str, new_text: &str, all: bool) -> ApiResult<Preview> {
    let (full, rel) = resolve(root, path, true)?;
    let (bytes, old, _) = load_text(&full, &rel)?;
    let new = replace(&old, old_text, new_text, all, &rel)?;
    check_content(&new)?;
    Ok(Preview { path: rel, exists: true, old: Some(old), new, hash: Some(hash(&bytes)) })
}

/// 409 unless the file is still what the preview saw.
fn check_unchanged(now: Option<&[u8]>, expected: Option<&str>, rel: &str) -> ApiResult<()> {
    let expected = expected.map(str::trim).filter(|h| !h.is_empty());
    let same = match (now, expected) {
        (None, None) => true,
        (Some(bytes), Some(h)) => hash(bytes).eq_ignore_ascii_case(h),
        _ => false,
    };
    if same { Ok(()) } else { Err(api_err(409, format!("{rel} changed since the preview. Read it again."))) }
}

#[cfg(test)]
fn apply_write_in(root: &Path, path: &str, content: &str, expected: Option<&str>) -> ApiResult<Applied> {
    apply_write_at(root, path, content, expected, None)
}

/// `cp`: the reply's checkpoint, which keeps the file's earlier state for undo.
fn apply_write_at(root: &Path, path: &str, content: &str, expected: Option<&str>, cp: Option<&checkpoints::Point>) -> ApiResult<Applied> {
    let (full, rel) = resolve(root, path, true)?;
    check_content(content)?;
    let now = current(&full, &rel)?;
    check_unchanged(now.as_deref(), expected, &rel)?;
    // An existing file keeps its BOM and encoding.
    let enc = now.as_deref().and_then(decode).map_or(Enc::Utf8, |(_, enc)| enc);
    let bytes = encode(content, enc);
    let snapshot = cp.map(|p| p.before(root, &rel, now.as_deref())).transpose()?;
    write_atomic(&full, &bytes).map_err(|e| io_error(e, &rel))?;
    if let Some(p) = cp {
        p.after(&rel, &bytes);
    }
    Ok(Applied { path: rel, bytes: bytes.len(), created: now.is_none(), snapshot })
}

#[cfg(test)]
fn apply_edit_in(root: &Path, path: &str, old_text: &str, new_text: &str, all: bool, expected: Option<&str>) -> ApiResult<Applied> {
    apply_edit_at(root, path, old_text, new_text, all, expected, None)
}

fn apply_edit_at(
    root: &Path,
    path: &str,
    old_text: &str,
    new_text: &str,
    all: bool,
    expected: Option<&str>,
    cp: Option<&checkpoints::Point>,
) -> ApiResult<Applied> {
    let (full, rel) = resolve(root, path, true)?;
    let now = current(&full, &rel)?;
    check_unchanged(now.as_deref(), expected, &rel)?;
    let (_, old, enc) = load_text(&full, &rel)?;
    let new = replace(&old, old_text, new_text, all, &rel)?;
    check_content(&new)?;
    let bytes = encode(&new, enc);
    let snapshot = cp.map(|p| p.before(root, &rel, now.as_deref())).transpose()?;
    write_atomic(&full, &bytes).map_err(|e| io_error(e, &rel))?;
    if let Some(p) = cp {
        p.after(&rel, &bytes);
    }
    Ok(Applied { path: rel, bytes: bytes.len(), created: false, snapshot })
}

/// The checkpoint a write names, if any (`checkpoint`: 16 hex, made by the UI per reply).
fn checkpoint_point(app: &AppHandle, checkpoint: Option<String>) -> ApiResult<Option<checkpoints::Point>> {
    match checkpoint.filter(|c| !c.is_empty()) {
        Some(id) => Ok(Some(checkpoints::Point::new(checkpoints::dir(app)?, &id)?)),
        None => Ok(None),
    }
}

/* ----------------------------------------------------------- commands --- */

/// File work runs off the async threads.
pub(crate) async fn blocking<T: Send + 'static>(work: impl FnOnce() -> ApiResult<T> + Send + 'static) -> ApiResult<T> {
    tokio::task::spawn_blocking(work).await.map_err(|e| api_err(500, e.to_string()))?
}

/// The name shown for a folder (the whole path for a drive root).
fn folder_name(p: &Path) -> String {
    p.file_name().map_or_else(|| p.display().to_string(), |n| n.to_string_lossy().into_owned())
}

#[derive(Debug, Serialize)]
pub struct Picked {
    path: String,
    name: String,
}

/// Opens the folder dialog and adds the chosen folder to the allowlist. `None` when cancelled.
#[tauri::command]
pub async fn pick_workspace(app: AppHandle, ws: State<'_, Workspaces>) -> ApiResult<Option<Picked>> {
    let (tx, rx) = tokio::sync::oneshot::channel();
    let mut dialog = app.dialog().file().set_title("Choose a workspace folder");
    // The window, not the webview window: with the preview open the main window has two webviews.
    if let Some(main) = app.get_window("main") {
        dialog = dialog.set_parent(&main);
    }
    dialog.pick_folder(move |folder| {
        let _ = tx.send(folder);
    });
    let Some(folder) = rx.await.ok().flatten() else { return Ok(None) };
    let path = folder.into_path().map_err(|e| api_err(400, e.to_string()))?;
    let real = dunce::canonicalize(&path).map_err(|e| api_err(400, format!("Could not open {}: {e}", path.display())))?;
    ws.add(real.clone())?;
    Ok(Some(Picked { path: real.display().to_string(), name: folder_name(&real) }))
}

#[derive(Debug, Serialize)]
pub struct Info {
    path: String,
    name: String,
    exists: bool,
}

#[tauri::command]
pub async fn workspace_info(ws: State<'_, Workspaces>, root: String) -> ApiResult<Info> {
    let entry = allowed(&ws.folders(), &root)?;
    Ok(Info { path: entry.display().to_string(), name: folder_name(&entry), exists: entry.is_dir() })
}

#[tauri::command]
pub async fn list_files(ws: State<'_, Workspaces>, root: String, path: Option<String>, depth: Option<f64>) -> ApiResult<Listing> {
    let folders = ws.folders();
    blocking(move || list_in(&open_root(&folders, &root)?, path.as_deref().unwrap_or(""), depth)).await
}

#[tauri::command]
pub async fn read_file(ws: State<'_, Workspaces>, root: String, path: String, offset: Option<f64>, limit: Option<f64>) -> ApiResult<FileText> {
    let folders = ws.folders();
    blocking(move || read_in(&open_root(&folders, &root)?, &path, offset, limit)).await
}

#[tauri::command]
pub async fn search_files(
    ws: State<'_, Workspaces>,
    root: String,
    query: String,
    path: Option<String>,
    regex: Option<bool>,
    glob: Option<String>,
) -> ApiResult<Found> {
    let folders = ws.folders();
    blocking(move || {
        search_in(&open_root(&folders, &root)?, &query, path.as_deref().unwrap_or(""), regex.unwrap_or(false), glob.as_deref())
    })
    .await
}

#[tauri::command]
pub async fn preview_write(ws: State<'_, Workspaces>, root: String, path: String, content: String) -> ApiResult<Preview> {
    let folders = ws.folders();
    blocking(move || preview_write_in(&open_root(&folders, &root)?, &path, &content)).await
}

#[tauri::command]
pub async fn preview_edit(
    ws: State<'_, Workspaces>,
    root: String,
    path: String,
    old_text: String,
    new_text: String,
    replace_all: Option<bool>,
) -> ApiResult<Preview> {
    let folders = ws.folders();
    blocking(move || preview_edit_in(&open_root(&folders, &root)?, &path, &old_text, &new_text, replace_all.unwrap_or(false))).await
}

#[tauri::command]
pub async fn apply_write(
    app: AppHandle,
    ws: State<'_, Workspaces>,
    root: String,
    path: String,
    content: String,
    hash: Option<String>,
    checkpoint: Option<String>,
) -> ApiResult<Applied> {
    let folders = ws.folders();
    let cp = checkpoint_point(&app, checkpoint)?;
    blocking(move || apply_write_at(&open_root(&folders, &root)?, &path, &content, hash.as_deref(), cp.as_ref())).await
}

#[tauri::command]
#[allow(clippy::too_many_arguments)]
pub async fn apply_edit(
    app: AppHandle,
    ws: State<'_, Workspaces>,
    root: String,
    path: String,
    old_text: String,
    new_text: String,
    replace_all: Option<bool>,
    hash: Option<String>,
    checkpoint: Option<String>,
) -> ApiResult<Applied> {
    let folders = ws.folders();
    let cp = checkpoint_point(&app, checkpoint)?;
    blocking(move || {
        apply_edit_at(&open_root(&folders, &root)?, &path, &old_text, &new_text, replace_all.unwrap_or(false), hash.as_deref(), cp.as_ref())
    })
    .await
}

#[cfg(test)]
mod tests {
    use super::*;

    /// A fresh folder in the temp folder, removed when dropped.
    struct Temp(PathBuf);

    impl Temp {
        fn new(name: &str) -> Self {
            let nanos = SystemTime::now().duration_since(UNIX_EPOCH).unwrap().as_nanos();
            let dir = std::env::temp_dir().join(format!("altair-ws-{name}-{}-{nanos}", std::process::id()));
            fs::create_dir_all(&dir).unwrap();
            Temp(dunce::canonicalize(&dir).unwrap())
        }

        fn file(&self, rel: &str, content: impl AsRef<[u8]>) {
            let path = self.0.join(rel);
            fs::create_dir_all(path.parent().unwrap()).unwrap();
            fs::write(path, content).unwrap();
        }

        fn read(&self, rel: &str) -> Vec<u8> {
            fs::read(self.0.join(rel)).unwrap()
        }
    }

    impl Drop for Temp {
        fn drop(&mut self) {
            let _ = fs::remove_dir_all(&self.0);
        }
    }

    fn status<T: std::fmt::Debug>(result: ApiResult<T>) -> u16 {
        result.unwrap_err().status
    }

    #[test]
    fn resolves_paths_inside_the_root() {
        let t = Temp::new("resolve");
        t.file("a/b.txt", "x");
        for (input, rel) in [
            ("", "."),
            (".", "."),
            ("a/b.txt", "a/b.txt"),
            (r"a\b.txt", "a/b.txt"),
            ("./a/../a/b.txt", "a/b.txt"),
            ("A/B.TXT", "a/b.txt"),
            ("new/dir/file.txt", "new/dir/file.txt"),
            ("  a/b.txt  ", "a/b.txt"),
        ] {
            let (full, shown) = resolve(&t.0, input, true).unwrap();
            assert_eq!(shown, rel, "{input}");
            assert!(inside(&full, &t.0), "{input}");
        }
        let abs = t.0.join("a").join("b.txt");
        assert_eq!(resolve(&t.0, &abs.display().to_string(), false).unwrap().1, "a/b.txt");
        assert_eq!(resolve(&t.0, &format!(r"\\?\{}", abs.display()), false).unwrap().1, "a/b.txt");
        assert_eq!(resolve(&t.0, &abs.display().to_string().to_uppercase(), false).unwrap().1, "a/b.txt");
    }

    #[test]
    fn refuses_paths_outside_the_root() {
        let t = Temp::new("escape");
        let outside = Temp::new("escape-out");
        outside.file("secret.txt", "s");
        let sibling = format!("../{}/secret.txt", outside.0.file_name().unwrap().to_string_lossy());
        let absolute = outside.0.join("secret.txt").display().to_string();
        let verbatim = format!(r"\\?\{}\{}", t.0.display(), sibling.replace('/', r"\"));
        let dots = format!(r"\\?\{}\...\x", t.0.display());
        for input in ["..", "../x", "a/../../x", r"..\..", r"\Windows", "C:Windows", r"C:\Windows\win.ini", &sibling, &absolute, &verbatim, &dots] {
            for write in [false, true] {
                let err = resolve(&t.0, input, write).unwrap_err();
                assert_eq!((err.status, err.message), (403, format!("That path is outside the workspace ({input}).")), "{input}");
            }
        }
        assert_eq!(status(read_in(&t.0, &sibling, None, None)), 403);
        assert_eq!(status(apply_write_in(&t.0, &sibling, "x", None)), 403);
        assert_eq!(status(apply_write_in(&t.0, &verbatim, "x", None)), 403);
        assert_eq!(outside.read("secret.txt"), b"s");
    }

    #[test]
    fn refuses_links_that_lead_outside() {
        let t = Temp::new("link");
        let outside = Temp::new("link-out");
        outside.file("secret.txt", "s");
        t.file("inner/ok.txt", "fine");

        // Junctions need no admin rights.
        let junction = |link: &Path, target: &Path| {
            std::process::Command::new("cmd").args(["/C", "mklink", "/J"]).arg(link).arg(target).output().is_ok_and(|o| o.status.success())
        };
        let door = t.0.join("door");
        if junction(&door, &outside.0) {
            for input in ["door", "door/secret.txt", "door/new.txt", "door/sub/new.txt", "door/../door/secret.txt"] {
                assert_eq!(status(resolve(&t.0, input, false)), 403, "{input}");
                assert_eq!(status(resolve(&t.0, input, true)), 403, "{input}");
            }
            assert_eq!(status(read_in(&t.0, "door/secret.txt", None, None)), 403);
            assert_eq!(status(apply_write_in(&t.0, "door/new.txt", "x", None)), 403);
            assert!(!outside.0.join("new.txt").exists());
            // The walker doesn't go through it either.
            assert!(!search_in(&t.0, "s", "", false, None).unwrap().text.contains("secret"));
            fs::remove_dir(&door).unwrap();
        } else {
            eprintln!("skipped the junction checks: mklink /J failed");
        }

        // A junction that stays inside is fine, and shows the real path.
        let alias = t.0.join("alias");
        if junction(&alias, &t.0.join("inner")) {
            assert_eq!(resolve(&t.0, "alias/ok.txt", false).unwrap().1, "inner/ok.txt");
            fs::remove_dir(&alias).unwrap();
        }

        // File symlinks need Developer Mode; skip when they can't be made.
        let link = t.0.join("link.txt");
        if std::os::windows::fs::symlink_file(outside.0.join("secret.txt"), &link).is_ok() {
            assert_eq!(status(read_in(&t.0, "link.txt", None, None)), 403);
            fs::remove_file(&link).unwrap();
            // A dangling link can't be followed, so it's refused too.
            let dangling = t.0.join("dangling.txt");
            std::os::windows::fs::symlink_file(outside.0.join("missing.txt"), &dangling).unwrap();
            assert_eq!(status(apply_write_in(&t.0, "dangling.txt", "x", None)), 403);
            assert!(!outside.0.join("missing.txt").exists());
            fs::remove_file(&dangling).unwrap();
        } else {
            eprintln!("skipped the symlink checks: no symlink rights");
        }
    }

    #[test]
    fn refuses_git_writes_and_device_names() {
        let t = Temp::new("git");
        t.file(".git/config", "[core]");
        assert_eq!(resolve(&t.0, ".git/config", false).unwrap().1, ".git/config");
        assert!(read_in(&t.0, ".git/config", None, None).is_ok());
        for input in [".git/config", ".GIT/hooks/pre-commit", "sub/.git/x", ".git", ".git./config", ".git /config"] {
            let err = resolve(&t.0, input, true).unwrap_err();
            assert_eq!(err.status, 403, "{input}");
        }
        assert_eq!(status(apply_write_in(&t.0, ".git/config", "x", None)), 403);
        assert_eq!(t.read(".git/config"), b"[core]");
        for input in ["CON", "nul.txt", "a/COM1", "lpt9.log", "aux", "PRN.md", "a.txt:stream"] {
            assert_eq!(status(resolve(&t.0, input, false)), 403, "{input}");
            assert_eq!(status(resolve(&t.0, input, true)), 403, "{input}");
        }
        for name in ["CON", "con.txt", "Com1", "LPT3.x", "AUX", "nul "] {
            assert!(is_device(name), "{name}");
        }
        for name in ["console", "COM10", "lpt", "auxiliary.txt", "CONx"] {
            assert!(!is_device(name), "{name}");
        }
    }

    #[test]
    fn only_picked_folders_are_roots() {
        let t = Temp::new("allow");
        let other = Temp::new("allow-other");
        fs::create_dir(t.0.join("sub")).unwrap();
        let folders = vec![t.0.clone()];
        let root = t.0.display().to_string();
        for given in [root.clone(), root.to_uppercase(), format!(r"{root}\"), format!(r"\\?\{root}"), format!("{root}/sub/..")] {
            assert!(same(&open_root(&folders, &given).unwrap(), &t.0), "{given}");
        }
        let parent = t.0.parent().unwrap().display().to_string();
        for given in [other.0.display().to_string(), t.0.join("sub").display().to_string(), parent, "relative".into(), String::new()] {
            let err = open_root(&folders, &given).unwrap_err();
            assert_eq!(err.status, 403, "{given}");
        }

        // A folder that's gone stays allowed for workspace_info, but file commands get a 404.
        let gone = Temp::new("allow-gone");
        let path = gone.0.clone();
        drop(gone);
        let folders = vec![path.clone()];
        assert!(!allowed(&folders, &path.display().to_string()).unwrap().is_dir());
        assert_eq!(status(open_root(&folders, &path.display().to_string())), 404);
        assert_eq!(status(open_root(&folders, &other.0.display().to_string())), 403);
    }

    #[test]
    fn saves_the_allowlist() {
        let t = Temp::new("saved");
        let file = t.0.join("config").join("workspaces.json");
        let ws = Workspaces::default();
        ws.load(file.clone());
        ws.add(t.0.clone()).unwrap();
        ws.add(PathBuf::from(t.0.display().to_string().to_uppercase())).unwrap();
        assert_eq!(ws.folders(), vec![t.0.clone()]);
        let again = Workspaces::default();
        again.load(file);
        assert_eq!(again.folders(), vec![t.0.clone()]);
    }

    #[test]
    fn reads_files_with_line_numbers() {
        let t = Temp::new("read");
        t.file("a.txt", "one\r\ntwo\nthree\n");
        let r = read_in(&t.0, "a.txt", None, None).unwrap();
        assert_eq!((r.text.as_str(), r.lines, r.truncated, r.size), ("    1\tone\n    2\ttwo\n    3\tthree", 3, false, 15));
        let r = read_in(&t.0, "a.txt", Some(2.0), Some(1.0)).unwrap();
        assert_eq!((r.text.as_str(), r.lines, r.truncated), ("    2\ttwo", 3, true));
        let r = read_in(&t.0, "a.txt", Some(3.0), Some(10.0)).unwrap();
        assert_eq!((r.text.as_str(), r.truncated), ("    3\tthree", false));
        let err = read_in(&t.0, "a.txt", Some(9.0), None).unwrap_err();
        assert_eq!((err.status, err.message.as_str()), (400, "a.txt has only 3 lines."));
        let long: String = (1..=6000).map(|i| format!("line {i}\n")).collect();
        t.file("long.txt", &long);
        let r = read_in(&t.0, "long.txt", None, None).unwrap();
        assert_eq!((r.text.lines().count(), r.lines, r.truncated), (2000, 6000, true));
        assert!(r.text.ends_with(" 2000\tline 2000"));
        let r = read_in(&t.0, "long.txt", Some(100.0), Some(99999.0)).unwrap();
        assert_eq!(r.text.lines().count(), 5000);
        assert!(r.text.starts_with("  100\tline 100\n"));

        t.file("empty.txt", "");
        let r = read_in(&t.0, "empty.txt", None, None).unwrap();
        assert_eq!((r.text.as_str(), r.lines, r.truncated), ("", 0, false));

        // Byte order marks are decoded; a NUL byte means binary.
        t.file("bom8.txt", b"\xEF\xBB\xBFh\xC3\xA9llo");
        assert_eq!(read_in(&t.0, "bom8.txt", None, None).unwrap().text, "    1\théllo");
        t.file("bom16.txt", encode("hi\r\nthere", Enc::Utf16Le));
        assert_eq!(read_in(&t.0, "bom16.txt", None, None).unwrap().text, "    1\thi\n    2\tthere");
        t.file("bom16be.txt", encode("é", Enc::Utf16Be));
        assert_eq!(read_in(&t.0, "bom16be.txt", None, None).unwrap().text, "    1\té");
        t.file("bin.dat", b"PNG\x00\x01\x02");
        let err = read_in(&t.0, "bin.dat", None, None).unwrap_err();
        assert_eq!((err.status, err.message.as_str()), (415, "bin.dat is a binary file."));

        t.file("big.txt", vec![b'a'; MAX_READ as usize + 1]);
        assert_eq!(status(read_in(&t.0, "big.txt", None, None)), 413);
        assert_eq!(status(read_in(&t.0, "missing.txt", None, None)), 404);
        fs::create_dir(t.0.join("dir")).unwrap();
        assert_eq!(status(read_in(&t.0, "dir", None, None)), 400);
    }

    #[test]
    fn lists_files_as_a_tree() {
        let t = Temp::new("list");
        t.file("src/main.rs", "fn main() {}");
        t.file("src/deep/a/b/c.txt", "x");
        t.file("node_modules/x/index.js", "");
        t.file("target/debug/app.exe", "");
        t.file("Build/out.txt", "");
        t.file(".hidden", "");
        t.file(".gitignore", "*.log\n");
        t.file("debug.log", "");
        t.file("README.md", "hello");
        t.file("big.bin", vec![0u8; 4300]);

        let r = list_in(&t.0, "", None).unwrap();
        assert_eq!(r.text, "big.bin  (4.2 KB)\nREADME.md  (5 B)\nsrc/\n  deep/\n  main.rs  (12 B)");
        assert!(!r.truncated);
        let r = list_in(&t.0, ".", Some(9.0)).unwrap();
        assert!(r.text.contains("\n      b/") && !r.text.contains("c.txt"), "{}", r.text);
        assert_eq!(list_in(&t.0, "src", Some(1.0)).unwrap().text, "deep/\nmain.rs  (12 B)");
        assert_eq!(list_in(&t.0, "src/deep/a/b", None).unwrap().text, "c.txt  (1 B)");
        // Listing a skipped folder by name still works.
        assert_eq!(list_in(&t.0, "node_modules", Some(1.0)).unwrap().text, "x/");

        for i in 0..410 {
            t.file(&format!("many/f{i:03}.txt"), "");
        }
        let r = list_in(&t.0, "many", None).unwrap();
        assert_eq!((r.text.lines().count(), r.truncated), (MAX_ENTRIES, true));
        fs::create_dir(t.0.join("void")).unwrap();
        assert_eq!(list_in(&t.0, "void", None).unwrap().text, "(empty folder)");
        assert_eq!(status(list_in(&t.0, "README.md", None)), 400);
        assert_eq!(status(list_in(&t.0, "nope", None)), 404);
    }

    #[test]
    fn searches_files() {
        let t = Temp::new("search");
        t.file("a.txt", "Hello World\nnothing\n   hello again   \n");
        t.file("src/b.tsx", "const hello = 1;\n");
        t.file("node_modules/c.txt", "hello");
        t.file("bin.dat", b"hello\x00");
        t.file(".gitignore", "*.log\n");
        t.file("x.log", "hello");
        t.file("huge.txt", [b"hello\n".as_slice(), &vec![b'a'; MAX_EDIT as usize]].concat());

        let r = search_in(&t.0, "HELLO", "", false, None).unwrap();
        assert_eq!(r.text, "a.txt:1: Hello World\na.txt:3: hello again\nsrc/b.tsx:1: const hello = 1;");
        assert_eq!((r.matches, r.truncated), (3, false));
        let r = search_in(&t.0, r"^\s*hel+o", "", true, None).unwrap();
        assert_eq!(r.text, "a.txt:3: hello again");
        let err = search_in(&t.0, "(", "", true, None).unwrap_err();
        assert_eq!(err.status, 400);
        assert!(err.message.contains("unclosed group"), "{}", err.message);
        assert_eq!(search_in(&t.0, "hello", "", false, Some("*.TSX")).unwrap().text, "src/b.tsx:1: const hello = 1;");
        assert_eq!(search_in(&t.0, "hello", "", false, Some("src/*.tsx")).unwrap().matches, 1);
        assert_eq!(search_in(&t.0, "hello", "", false, Some("*.{txt,tsx}")).unwrap().matches, 3);
        let none = search_in(&t.0, "hello", "", false, Some("*.md")).unwrap();
        assert_eq!((none.text.as_str(), none.matches), ("", 0));
        assert_eq!(search_in(&t.0, "hello", "src", false, None).unwrap().matches, 1);
        assert_eq!(search_in(&t.0, "hello", "a.txt", false, None).unwrap().matches, 2);
        assert_eq!(status(search_in(&t.0, "", "", false, None)), 400);
        assert_eq!(status(search_in(&t.0, "x", "", false, Some("a[b"))), 400);

        // Long lines are cut; at most 20 matches per file and 200 in all.
        t.file("caps/long.txt", format!("match {}", "z".repeat(500)));
        let r = search_in(&t.0, "match", "caps", false, None).unwrap();
        assert_eq!(r.text.chars().count(), "caps/long.txt:1: ".len() + MAX_MATCH_CHARS);
        t.file("caps/many.txt", "hit\n".repeat(30));
        let r = search_in(&t.0, "hit", "caps", false, None).unwrap();
        assert_eq!((r.matches, r.truncated), (MAX_PER_FILE, true));
        for i in 0..12 {
            t.file(&format!("lots/f{i:02}.txt"), "hit\n".repeat(20));
        }
        let r = search_in(&t.0, "hit", "lots", false, None).unwrap();
        assert_eq!((r.matches, r.truncated), (MAX_MATCHES, true));
        assert!(r.text.ends_with("lots/f09.txt:20: hit"), "{}", &r.text[r.text.len() - 40..]);
    }

    #[test]
    fn previews_edits() {
        let t = Temp::new("edit");
        t.file("e.txt", "alpha\nbeta\nalpha\n");
        let p = preview_edit_in(&t.0, "e.txt", "beta", "BETA", false).unwrap();
        assert_eq!((p.path.as_str(), p.exists), ("e.txt", true));
        assert_eq!((p.old.as_deref(), p.new.as_str()), (Some("alpha\nbeta\nalpha\n"), "alpha\nBETA\nalpha\n"));
        assert_eq!(p.hash, Some(hash(b"alpha\nbeta\nalpha\n")));
        assert_eq!(p.hash.as_deref().unwrap().len(), 64);

        let err = preview_edit_in(&t.0, "e.txt", "alpha", "x", false).unwrap_err();
        assert_eq!(
            (err.status, err.message.as_str()),
            (409, "old_text occurs 2 times in e.txt. Add more surrounding text so it is unique, or set replace_all.")
        );
        assert_eq!(preview_edit_in(&t.0, "e.txt", "alpha", "x", true).unwrap().new, "x\nbeta\nx\n");
        let err = preview_edit_in(&t.0, "e.txt", "gamma", "x", false).unwrap_err();
        assert_eq!(
            (err.status, err.message.as_str()),
            (404, "old_text was not found in e.txt. Read the file again and copy the text exactly.")
        );
        assert_eq!(status(preview_edit_in(&t.0, "e.txt", "", "x", false)), 400);

        // CRLF files match text sent with plain newlines.
        t.file("crlf.txt", "one\r\ntwo\r\nthree\r\n");
        assert_eq!(preview_edit_in(&t.0, "crlf.txt", "one\ntwo", "1\n2", false).unwrap().new, "1\r\n2\r\nthree\r\n");
        assert_eq!(preview_edit_in(&t.0, "crlf.txt", "two\r\n", "2\r\n", false).unwrap().new, "one\r\n2\r\nthree\r\n");
        assert_eq!(status(preview_edit_in(&t.0, "e.txt", "alpha\r\nbeta", "x", false)), 404);

        assert_eq!(status(preview_edit_in(&t.0, "missing.txt", "a", "b", false)), 404);
        t.file("bin.dat", b"a\x00b");
        assert_eq!(status(preview_edit_in(&t.0, "bin.dat", "a", "b", false)), 415);
        t.file("latin.txt", b"caf\xe9");
        assert_eq!(status(preview_edit_in(&t.0, "latin.txt", "caf", "x", false)), 415);
        t.file("big.txt", vec![b'a'; MAX_EDIT as usize + 1]);
        assert_eq!(status(preview_edit_in(&t.0, "big.txt", "a", "b", false)), 413);

        let p = preview_write_in(&t.0, "new/file.txt", "hi").unwrap();
        assert_eq!((p.path.as_str(), p.exists, p.old, p.new.as_str(), p.hash), ("new/file.txt", false, None, "hi", None));
        let p = preview_write_in(&t.0, "e.txt", "all new").unwrap();
        assert_eq!((p.exists, p.old.as_deref(), p.new.as_str()), (true, Some("alpha\nbeta\nalpha\n"), "all new"));
        assert_eq!(status(preview_write_in(&t.0, "x.txt", &"a".repeat(MAX_EDIT as usize + 1))), 413);
        assert!(!t.0.join("new").exists());
    }

    #[test]
    fn applies_writes_and_edits() {
        let t = Temp::new("apply");
        let a = apply_write_in(&t.0, "new/dir/f.txt", "hi", None).unwrap();
        assert_eq!((a.path.as_str(), a.bytes, a.created), ("new/dir/f.txt", 2, true));
        assert_eq!(t.read("new/dir/f.txt"), b"hi");
        // It exists now, so a write that expects a new file is stale.
        let err = apply_write_in(&t.0, "new/dir/f.txt", "again", None).unwrap_err();
        assert_eq!((err.status, err.message.as_str()), (409, "new/dir/f.txt changed since the preview. Read it again."));

        let p = preview_write_in(&t.0, "new/dir/f.txt", "replaced").unwrap();
        let a = apply_write_in(&t.0, "new/dir/f.txt", "replaced", p.hash.as_deref()).unwrap();
        assert_eq!((a.bytes, a.created), (8, false));
        assert_eq!(t.read("new/dir/f.txt"), b"replaced");

        // Changed between preview and apply.
        t.file("e.txt", "one\ntwo\n");
        let p = preview_edit_in(&t.0, "e.txt", "two", "2", false).unwrap();
        t.file("e.txt", "one\ntwo\nthree\n");
        assert_eq!(status(apply_edit_in(&t.0, "e.txt", "two", "2", false, p.hash.as_deref())), 409);
        assert_eq!(status(apply_edit_in(&t.0, "e.txt", "two", "2", false, None)), 409);
        assert_eq!(t.read("e.txt"), b"one\ntwo\nthree\n");
        let p = preview_edit_in(&t.0, "e.txt", "two", "2", false).unwrap();
        let a = apply_edit_in(&t.0, "e.txt", "two", "2", false, p.hash.as_deref().map(str::to_uppercase).as_deref()).unwrap();
        assert_eq!((a.path.as_str(), a.bytes, a.created), ("e.txt", 12, false));
        assert_eq!(t.read("e.txt"), b"one\n2\nthree\n");
        assert_eq!(status(apply_edit_in(&t.0, "missing.txt", "a", "b", false, None)), 404);

        // The BOM and encoding are kept.
        t.file("bom.txt", b"\xEF\xBB\xBFkeep me");
        let p = preview_edit_in(&t.0, "bom.txt", "keep", "kept", false).unwrap();
        apply_edit_in(&t.0, "bom.txt", "keep", "kept", false, p.hash.as_deref()).unwrap();
        assert_eq!(t.read("bom.txt"), b"\xEF\xBB\xBFkept me");
        t.file("u16.txt", encode("a\r\nb", Enc::Utf16Le));
        let p = preview_edit_in(&t.0, "u16.txt", "a\nb", "c\nd", false).unwrap();
        apply_edit_in(&t.0, "u16.txt", "a\nb", "c\nd", false, p.hash.as_deref()).unwrap();
        assert_eq!(t.read("u16.txt"), encode("c\r\nd", Enc::Utf16Le));

        assert_eq!(status(apply_write_in(&t.0, "huge.txt", &"a".repeat(MAX_EDIT as usize + 1), None)), 413);
        fs::create_dir(t.0.join("folder")).unwrap();
        assert_eq!(status(apply_write_in(&t.0, "folder", "x", None)), 400);

        // No temp files are left behind.
        let mut names: Vec<String> = fs::read_dir(&t.0).unwrap().map(|e| e.unwrap().file_name().to_string_lossy().into_owned()).collect();
        names.sort();
        assert_eq!(names, ["bom.txt", "e.txt", "folder", "new", "u16.txt"]);
        assert_eq!(fs::read_dir(t.0.join("new/dir")).unwrap().count(), 1);
    }

    #[test]
    fn writes_atomically_over_an_existing_file() {
        let t = Temp::new("atomic");
        t.file("f.txt", "old");
        write_atomic(&t.0.join("f.txt"), b"new").unwrap();
        assert_eq!(t.read("f.txt"), b"new");
        assert_eq!(fs::read_dir(&t.0).unwrap().count(), 1);
    }
}

//! Undo per reply: what each file looked like before a reply changed it, as
//! `docs/CONTRACT-changes.md` (section 2) describes.
//!
//! `<app data>/checkpoints/<id>/manifest.json` lists the files one reply changed; their earlier
//! contents live once in `<app data>/checkpoints/blobs/<sha256>`, shared by every checkpoint.
//! Undo and redo write through the same allowlist and atomic writes as the file tools.

use std::{
    collections::{BTreeMap, HashSet},
    fs, io,
    path::{Path, PathBuf},
    sync::Mutex,
    time::{SystemTime, UNIX_EPOCH},
};

use serde::{Deserialize, Serialize};
use tauri::{AppHandle, Manager, State};

use crate::{
    ApiResult, api_err,
    workspace::{self, Workspaces},
};

/// Files larger than this aren't snapshotted (the write still happens).
pub const MAX_SNAPSHOT: u64 = 5 * 1024 * 1024;
/// At most this many files per checkpoint.
pub const MAX_FILES: usize = 500;
/// Larger files aren't shown as text in a diff.
const MAX_DIFF: u64 = 5 * 1024 * 1024;

/// Every manifest and blob change happens under this lock, so parallel writes in one reply
/// (and a delete's blob sweep) never see each other half-done.
static LOCK: Mutex<()> = Mutex::new(());

fn locked() -> std::sync::MutexGuard<'static, ()> {
    LOCK.lock().unwrap_or_else(|e| e.into_inner())
}

/* ------------------------------------------------------------ manifest --- */

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct Entry {
    existed: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    blob: Option<String>,
    /// Hash of what the reply left ("" = the file doesn't exist).
    after_hash: String,
}

/// A file's state saved for redo: what undo replaced.
#[derive(Debug, Clone, Serialize, Deserialize)]
struct Saved {
    existed: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    blob: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct Manifest {
    id: String,
    root: String,
    created_at: u64,
    files: BTreeMap<String, Entry>,
    #[serde(default)]
    undone: bool,
    #[serde(default, skip_serializing_if = "BTreeMap::is_empty")]
    redo: BTreeMap<String, Saved>,
}

/// Exactly 16 lowercase hex characters: never a path, a dot or a separator.
pub fn valid_id(id: &str) -> bool {
    id.len() == 16 && id.bytes().all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b))
}

fn check_id(id: &str) -> ApiResult<()> {
    if valid_id(id) { Ok(()) } else { Err(api_err(400, "That isn't a checkpoint id.")) }
}

fn now_ms() -> u64 {
    SystemTime::now().duration_since(UNIX_EPOCH).map(|d| d.as_millis() as u64).unwrap_or_default()
}

fn manifest_path(dir: &Path, id: &str) -> PathBuf {
    dir.join(id).join("manifest.json")
}

fn blob_path(dir: &Path, sha: &str) -> PathBuf {
    dir.join("blobs").join(sha)
}

fn load(dir: &Path, id: &str) -> ApiResult<Option<Manifest>> {
    match fs::read_to_string(manifest_path(dir, id)) {
        Ok(text) => serde_json::from_str(&text).map(Some).map_err(|e| api_err(500, format!("The undo record is damaged: {e}"))),
        Err(e) if e.kind() == io::ErrorKind::NotFound => Ok(None),
        Err(e) => Err(api_err(500, format!("Could not read the undo record: {e}"))),
    }
}

fn load_existing(dir: &Path, id: &str) -> ApiResult<Manifest> {
    check_id(id)?;
    load(dir, id)?.ok_or_else(|| api_err(404, "There is nothing saved to undo for that reply anymore."))
}

fn save(dir: &Path, m: &Manifest) -> ApiResult<()> {
    let text = serde_json::to_vec_pretty(m).map_err(|e| api_err(500, e.to_string()))?;
    workspace::write_atomic(&manifest_path(dir, &m.id), &text).map_err(|e| api_err(500, format!("Could not save the undo record: {e}")))
}

/// Stores `bytes` once under their hash; returns the hash.
fn put_blob(dir: &Path, bytes: &[u8]) -> ApiResult<String> {
    let sha = workspace::hash(bytes);
    let path = blob_path(dir, &sha);
    if !path.is_file() {
        workspace::write_atomic(&path, bytes).map_err(|e| api_err(500, format!("Could not save a copy for undo: {e}")))?;
    }
    Ok(sha)
}

/// A blob's bytes, only if they still match their name.
fn get_blob(dir: &Path, sha: &str) -> Option<Vec<u8>> {
    if sha.len() != 64 || !sha.bytes().all(|b| b.is_ascii_hexdigit()) {
        return None;
    }
    fs::read(blob_path(dir, sha)).ok().filter(|b| workspace::hash(b) == sha)
}

/// The hash a file's state is compared by: "" when it doesn't exist.
fn state_hash(bytes: Option<&[u8]>) -> String {
    bytes.map(workspace::hash).unwrap_or_default()
}

/* ----------------------------------------------------- while writing --- */

/// The checkpoint a write belongs to: where they're kept and the reply's id.
pub struct Point {
    pub dir: PathBuf,
    pub id: String,
}

impl Point {
    pub fn new(dir: PathBuf, id: &str) -> ApiResult<Self> {
        check_id(id)?;
        Ok(Point { dir, id: id.to_string() })
    }

    /// Before a write: remembers `rel` as it is now (`now`), once per reply.
    /// False when the file isn't snapshotted (too large, or the checkpoint is full).
    pub fn before(&self, root: &Path, rel: &str, now: Option<&[u8]>) -> ApiResult<bool> {
        let _guard = locked();
        let root_text = root.display().to_string();
        let mut m = load(&self.dir, &self.id)?.unwrap_or_else(|| Manifest {
            id: self.id.clone(),
            root: root_text.clone(),
            created_at: now_ms(),
            files: BTreeMap::new(),
            undone: false,
            redo: BTreeMap::new(),
        });
        if !workspace::same(Path::new(&m.root), root) {
            return Err(api_err(400, "That checkpoint belongs to another folder."));
        }
        if m.files.contains_key(rel) {
            return Ok(true);
        }
        if m.files.len() >= MAX_FILES || now.is_some_and(|b| b.len() as u64 > MAX_SNAPSHOT) {
            return Ok(false);
        }
        let blob = now.map(|b| put_blob(&self.dir, b)).transpose()?;
        // Until the write lands, the file is still what it was.
        m.files.insert(rel.to_string(), Entry { existed: now.is_some(), after_hash: state_hash(now), blob });
        save(&self.dir, &m)?;
        Ok(true)
    }

    /// After a write: what the reply left in `rel` now.
    pub fn after(&self, rel: &str, bytes: &[u8]) {
        let _guard = locked();
        if let Ok(Some(mut m)) = load(&self.dir, &self.id)
            && let Some(e) = m.files.get_mut(rel)
        {
            e.after_hash = workspace::hash(bytes);
            let _ = save(&self.dir, &m);
        }
    }
}

/* ------------------------------------------------------- undo / redo --- */

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct FileState {
    path: String,
    existed: bool,
    changed_since: bool,
    deleted: bool,
}

#[derive(Debug, Serialize)]
pub struct Info {
    id: String,
    root: String,
    /// Undone (at least partly) and not redone yet.
    undone: bool,
    files: Vec<FileState>,
}

#[derive(Debug, Serialize, PartialEq)]
pub struct Skip {
    pub path: String,
    pub reason: String,
}

#[derive(Debug, Serialize, Default)]
pub struct Outcome {
    pub restored: Vec<String>,
    pub skipped: Vec<Skip>,
}

/// The file's absolute path, re-checked against the allowlist and the root.
fn locate(root: &Path, rel: &str) -> ApiResult<PathBuf> {
    workspace::resolve(root, rel, true).map(|(full, _)| full)
}

fn read_now(full: &Path, rel: &str) -> ApiResult<Option<Vec<u8>>> {
    workspace::current(full, rel)
}

/// Puts `full` into the state `existed`/`bytes` describe: writes atomically or deletes.
fn put_state(full: &Path, bytes: Option<&[u8]>) -> io::Result<()> {
    match bytes {
        Some(b) => workspace::write_atomic(full, b),
        None => match fs::remove_file(full) {
            Err(e) if e.kind() == io::ErrorKind::NotFound => Ok(()),
            other => other,
        },
    }
}

fn info_in(dir: &Path, folders: &[PathBuf], id: &str) -> ApiResult<Info> {
    let m = load_existing(dir, id)?;
    let root = workspace::open_root(folders, &m.root)?;
    let files = m
        .files
        .iter()
        .map(|(rel, e)| {
            let now = locate(&root, rel).and_then(|full| read_now(&full, rel)).ok().flatten();
            FileState { path: rel.clone(), existed: e.existed, changed_since: state_hash(now.as_deref()) != e.after_hash, deleted: now.is_none() }
        })
        .collect();
    Ok(Info { id: m.id, root: m.root, undone: m.undone, files })
}

fn undo_in(dir: &Path, folders: &[PathBuf], id: &str, force: bool, only: Option<&[String]>) -> ApiResult<Outcome> {
    let _guard = locked();
    let mut m = load_existing(dir, id)?;
    let root = workspace::open_root(folders, &m.root)?;
    let mut out = Outcome::default();
    let wanted = |rel: &str| only.is_none_or(|o| o.iter().any(|p| p == rel));
    for (rel, e) in m.files.clone() {
        if !wanted(&rel) {
            continue;
        }
        let mut skip = |reason: &str| out.skipped.push(Skip { path: rel.clone(), reason: reason.into() });
        let full = match locate(&root, &rel) {
            Ok(f) => f,
            Err(err) => {
                skip(&err.message);
                continue;
            }
        };
        let now = match read_now(&full, &rel) {
            Ok(n) => n,
            Err(err) => {
                skip(&err.message);
                continue;
            }
        };
        if !force && state_hash(now.as_deref()) != e.after_hash {
            skip("It was changed again after this reply.");
            continue;
        }
        let target = match (&e.existed, &e.blob) {
            (false, _) => None,
            (true, Some(sha)) => match get_blob(dir, sha) {
                Some(b) => Some(b),
                None => {
                    skip("The saved copy is missing.");
                    continue;
                }
            },
            (true, None) => {
                skip("The saved copy is missing.");
                continue;
            }
        };
        // What undo replaces, for redo (the first undo's state wins).
        if !m.redo.contains_key(&rel) {
            let blob = now.as_deref().map(|b| put_blob(dir, b)).transpose()?;
            m.redo.insert(rel.clone(), Saved { existed: now.is_some(), blob });
        }
        if let Err(err) = put_state(&full, target.as_deref()) {
            skip(&format!("Could not write it: {err}"));
            continue;
        }
        out.restored.push(rel);
    }
    m.undone = !m.redo.is_empty();
    save(dir, &m)?;
    Ok(out)
}

fn redo_in(dir: &Path, folders: &[PathBuf], id: &str, force: bool) -> ApiResult<Outcome> {
    let _guard = locked();
    let mut m = load_existing(dir, id)?;
    let root = workspace::open_root(folders, &m.root)?;
    let mut out = Outcome::default();
    for (rel, s) in m.redo.clone() {
        let mut skip = |reason: &str| out.skipped.push(Skip { path: rel.clone(), reason: reason.into() });
        let full = match locate(&root, &rel) {
            Ok(f) => f,
            Err(err) => {
                skip(&err.message);
                continue;
            }
        };
        let now = match read_now(&full, &rel) {
            Ok(n) => n,
            Err(err) => {
                skip(&err.message);
                continue;
            }
        };
        // Undo left the file as it was before the reply.
        let expected = m.files.get(&rel).and_then(|e| e.blob.clone()).unwrap_or_default();
        if !force && state_hash(now.as_deref()) != expected {
            skip("It was changed again after the undo.");
            continue;
        }
        let target = match (&s.existed, &s.blob) {
            (false, _) => None,
            (true, Some(sha)) => match get_blob(dir, sha) {
                Some(b) => Some(b),
                None => {
                    skip("The saved copy is missing.");
                    continue;
                }
            },
            (true, None) => {
                skip("The saved copy is missing.");
                continue;
            }
        };
        if let Err(err) = put_state(&full, target.as_deref()) {
            skip(&format!("Could not write it: {err}"));
            continue;
        }
        m.redo.remove(&rel);
        out.restored.push(rel);
    }
    m.undone = !m.redo.is_empty();
    save(dir, &m)?;
    Ok(out)
}

/* --------------------------------------------------------------- diff --- */

#[derive(Debug, Serialize, PartialEq)]
pub struct DiffText {
    before: Option<String>,
    after: Option<String>,
    binary: bool,
}

fn text_of(bytes: &[u8]) -> Option<String> {
    workspace::decode(bytes).map(|(t, _)| t)
}

fn diff_in(dir: &Path, folders: &[PathBuf], ids: &[String], path: &str) -> ApiResult<DiffText> {
    // The oldest snapshot of this file among the given checkpoints.
    let mut oldest: Option<(u64, Entry, PathBuf)> = None;
    for id in ids {
        if !valid_id(id) {
            continue;
        }
        let Some(m) = load(dir, id)? else { continue };
        let Ok(root) = workspace::open_root(folders, &m.root) else { continue };
        let Ok((full, rel)) = workspace::resolve(&root, path, false) else { continue };
        if let Some(e) = m.files.get(&rel).or_else(|| m.files.get(path))
            && oldest.as_ref().is_none_or(|(at, _, _)| m.created_at < *at)
        {
            oldest = Some((m.created_at, e.clone(), full));
        }
    }
    let Some((_, entry, full)) = oldest else {
        return Err(api_err(404, format!("No saved copy of {path} in this chat.")));
    };
    let before = if entry.existed {
        let bytes = entry.blob.as_deref().and_then(|sha| get_blob(dir, sha)).ok_or_else(|| api_err(404, "The saved copy is missing."))?;
        Some(bytes)
    } else {
        None
    };
    let after = match fs::metadata(&full) {
        Ok(meta) if meta.is_file() && meta.len() > MAX_DIFF => return Ok(DiffText { before: None, after: None, binary: true }),
        Ok(meta) if meta.is_file() => Some(fs::read(&full).map_err(|e| api_err(500, format!("Could not read {path}: {e}")))?),
        _ => None,
    };
    let b = before.as_deref().map(text_of);
    let a = after.as_deref().map(text_of);
    if matches!(b, Some(None)) || matches!(a, Some(None)) {
        return Ok(DiffText { before: None, after: None, binary: true });
    }
    Ok(DiffText { before: b.flatten(), after: a.flatten(), binary: false })
}

/* ------------------------------------------------------ housekeeping --- */

#[derive(Debug, Serialize, PartialEq)]
pub struct Usage {
    pub count: u64,
    pub bytes: u64,
}

fn checkpoint_ids(dir: &Path) -> Vec<String> {
    let Ok(read) = fs::read_dir(dir) else { return vec![] };
    read.flatten()
        .filter(|e| e.file_type().is_ok_and(|t| t.is_dir()))
        .filter_map(|e| e.file_name().to_str().map(str::to_string))
        .filter(|n| valid_id(n))
        .collect()
}

/// Removes blobs no checkpoint refers to anymore.
fn sweep(dir: &Path) {
    let mut used = HashSet::new();
    for id in checkpoint_ids(dir) {
        // A record that can't be read keeps every blob: never delete what might still be needed.
        let Ok(Some(m)) = load(dir, &id) else { return };
        used.extend(m.files.values().filter_map(|e| e.blob.clone()));
        used.extend(m.redo.values().filter_map(|s| s.blob.clone()));
    }
    let Ok(read) = fs::read_dir(dir.join("blobs")) else { return };
    for e in read.flatten() {
        let name = e.file_name().to_string_lossy().into_owned();
        if !used.contains(&name) {
            let _ = fs::remove_file(e.path());
        }
    }
}

fn delete_in(dir: &Path, ids: &[String]) {
    let _guard = locked();
    for id in ids.iter().filter(|id| valid_id(id)) {
        let _ = fs::remove_dir_all(dir.join(id));
    }
    sweep(dir);
}

fn size_of(path: &Path) -> u64 {
    let Ok(read) = fs::read_dir(path) else { return 0 };
    read.flatten()
        .map(|e| match e.file_type() {
            Ok(t) if t.is_dir() => size_of(&e.path()),
            Ok(_) => e.metadata().map(|m| m.len()).unwrap_or(0),
            Err(_) => 0,
        })
        .sum()
}

fn usage_in(dir: &Path) -> Usage {
    Usage { count: checkpoint_ids(dir).len() as u64, bytes: size_of(dir) }
}

/* ----------------------------------------------------------- commands --- */

pub fn dir(app: &AppHandle) -> ApiResult<PathBuf> {
    let base = app.path().app_data_dir().map_err(|e| api_err(500, format!("No app data folder: {e}")))?;
    Ok(base.join("checkpoints"))
}

/// File work runs off the async threads.
async fn blocking<T: Send + 'static>(work: impl FnOnce() -> ApiResult<T> + Send + 'static) -> ApiResult<T> {
    tokio::task::spawn_blocking(work).await.map_err(|e| api_err(500, e.to_string()))?
}

#[tauri::command]
pub async fn checkpoint_info(app: AppHandle, ws: State<'_, Workspaces>, id: String) -> ApiResult<Info> {
    let (dir, folders) = (dir(&app)?, ws.folders());
    blocking(move || info_in(&dir, &folders, &id)).await
}

#[tauri::command]
pub async fn checkpoint_undo(
    app: AppHandle,
    ws: State<'_, Workspaces>,
    id: String,
    force: Option<bool>,
    only: Option<Vec<String>>,
) -> ApiResult<Outcome> {
    let (dir, folders) = (dir(&app)?, ws.folders());
    blocking(move || undo_in(&dir, &folders, &id, force.unwrap_or(false), only.as_deref())).await
}

#[tauri::command]
pub async fn checkpoint_redo(app: AppHandle, ws: State<'_, Workspaces>, id: String, force: Option<bool>) -> ApiResult<Outcome> {
    let (dir, folders) = (dir(&app)?, ws.folders());
    blocking(move || redo_in(&dir, &folders, &id, force.unwrap_or(false))).await
}

#[tauri::command]
pub async fn checkpoint_diff(
    app: AppHandle,
    ws: State<'_, Workspaces>,
    id: Option<String>,
    ids: Option<Vec<String>>,
    path: String,
) -> ApiResult<DiffText> {
    let (dir, folders) = (dir(&app)?, ws.folders());
    let ids: Vec<String> = ids.unwrap_or_default().into_iter().chain(id).collect();
    blocking(move || diff_in(&dir, &folders, &ids, &path)).await
}

#[tauri::command]
pub async fn delete_checkpoints(app: AppHandle, ids: Vec<String>) -> ApiResult<()> {
    let dir = dir(&app)?;
    blocking(move || {
        delete_in(&dir, &ids);
        Ok(())
    })
    .await
}

#[tauri::command]
pub async fn checkpoints_usage(app: AppHandle) -> ApiResult<Usage> {
    let dir = dir(&app)?;
    blocking(move || Ok(usage_in(&dir))).await
}

#[cfg(test)]
mod tests {
    use super::*;

    /// A workspace folder and a checkpoint store, both removed when dropped.
    struct Env {
        root: PathBuf,
        store: PathBuf,
    }

    impl Env {
        fn new(name: &str) -> Self {
            let nanos = SystemTime::now().duration_since(UNIX_EPOCH).unwrap().as_nanos();
            let base = std::env::temp_dir().join(format!("altair-cp-{name}-{}-{nanos}", std::process::id()));
            fs::create_dir_all(base.join("ws")).unwrap();
            fs::create_dir_all(base.join("store")).unwrap();
            let base = dunce::canonicalize(&base).unwrap();
            Env { root: base.join("ws"), store: base.join("store") }
        }
        fn folders(&self) -> Vec<PathBuf> {
            vec![self.root.clone()]
        }
        fn file(&self, rel: &str, content: &str) {
            let p = self.root.join(rel);
            fs::create_dir_all(p.parent().unwrap()).unwrap();
            fs::write(p, content).unwrap();
        }
        fn read(&self, rel: &str) -> Option<String> {
            fs::read_to_string(self.root.join(rel)).ok()
        }
        fn point(&self, id: &str) -> Point {
            Point::new(self.store.clone(), id).unwrap()
        }
        /// What apply_write does: snapshot, write, record the result.
        fn write(&self, id: &str, rel: &str, content: &str) -> bool {
            let p = self.point(id);
            let full = self.root.join(rel);
            let now = fs::read(&full).ok();
            let ok = p.before(&self.root, rel, now.as_deref()).unwrap();
            workspace::write_atomic(&full, content.as_bytes()).unwrap();
            p.after(rel, content.as_bytes());
            ok
        }
        fn blobs(&self) -> usize {
            fs::read_dir(self.store.join("blobs")).map(|r| r.count()).unwrap_or(0)
        }
    }

    impl Drop for Env {
        fn drop(&mut self) {
            let _ = fs::remove_dir_all(self.root.parent().unwrap());
        }
    }

    const A: &str = "aaaaaaaaaaaaaaaa";
    const B: &str = "bbbbbbbbbbbbbbbb";

    #[test]
    fn ids_are_checked() {
        assert!(valid_id("0123456789abcdef"));
        for bad in ["", "0123456789ABCDEF", "0123456789abcde", "../../etc/passwd", "0123456789abcdeg", "blobs"] {
            assert!(!valid_id(bad), "{bad}");
            assert!(Point::new(PathBuf::new(), bad).is_err());
        }
    }

    #[test]
    fn undo_restores_created_modified_and_deleted_files() {
        let env = Env::new("undo");
        env.file("keep.txt", "one");
        env.file("gone.txt", "will be removed");
        assert!(env.write(A, "keep.txt", "two"));
        assert!(env.write(A, "keep.txt", "three")); // second write in the same reply: first snapshot stays
        assert!(env.write(A, "sub/new.txt", "fresh"));
        assert!(env.write(A, "gone.txt", "rewritten"));

        let info = info_in(&env.store, &env.folders(), A).unwrap();
        assert_eq!(info.files.len(), 3);
        assert!(info.files.iter().all(|f| !f.changed_since && !f.deleted));
        assert!(!info.undone);

        // Deleted afterwards (by a command, say): that's a later change, so it needs "anyway".
        fs::remove_file(env.root.join("gone.txt")).unwrap();
        let info = info_in(&env.store, &env.folders(), A).unwrap();
        let gone = info.files.iter().find(|f| f.path == "gone.txt").unwrap();
        assert!(gone.deleted && gone.changed_since);
        let out = undo_in(&env.store, &env.folders(), A, false, None).unwrap();
        assert_eq!(out.restored.len(), 2);
        assert_eq!(out.skipped[0].path, "gone.txt");
        assert_eq!(env.read("gone.txt"), None);
        let out = undo_in(&env.store, &env.folders(), A, true, Some(&["gone.txt".to_string()])).unwrap();
        assert_eq!(out.restored, vec!["gone.txt"]);
        // Put it back the way the reply left it, so redo has the whole reply to redo.
        let _ = redo_in(&env.store, &env.folders(), A, true).unwrap();
        env.file("gone.txt", "rewritten");
        let out = undo_in(&env.store, &env.folders(), A, false, None).unwrap();
        assert_eq!(out.restored.len(), 3);
        assert!(out.skipped.is_empty());
        assert_eq!(env.read("keep.txt").as_deref(), Some("one"));
        assert_eq!(env.read("gone.txt").as_deref(), Some("will be removed"));
        assert_eq!(env.read("sub/new.txt"), None, "a file the reply created is deleted again");
        assert!(info_in(&env.store, &env.folders(), A).unwrap().undone);

        // Redo puts back what undo replaced.
        let out = redo_in(&env.store, &env.folders(), A, false).unwrap();
        assert_eq!(out.restored.len(), 3);
        assert_eq!(env.read("keep.txt").as_deref(), Some("three"));
        assert_eq!(env.read("sub/new.txt").as_deref(), Some("fresh"));
        assert_eq!(env.read("gone.txt").as_deref(), Some("rewritten"));
        let info = info_in(&env.store, &env.folders(), A).unwrap();
        assert!(!info.undone);
        assert!(info.files.iter().all(|f| !f.changed_since));
    }

    #[test]
    fn conflicts_are_skipped_unless_forced() {
        let env = Env::new("conflict");
        env.file("a.txt", "a0");
        env.file("b.txt", "b0");
        env.write(A, "a.txt", "a1");
        env.write(A, "b.txt", "b1");
        // Changed again later (another reply, the user, a command).
        env.file("b.txt", "b2 by hand");

        let info = info_in(&env.store, &env.folders(), A).unwrap();
        let b = info.files.iter().find(|f| f.path == "b.txt").unwrap();
        assert!(b.changed_since);

        let out = undo_in(&env.store, &env.folders(), A, false, None).unwrap();
        assert_eq!(out.restored, vec!["a.txt"]);
        assert_eq!(out.skipped.len(), 1);
        assert_eq!(out.skipped[0].path, "b.txt");
        assert_eq!(env.read("b.txt").as_deref(), Some("b2 by hand"), "never silently overwritten");

        // "Undo all anyway".
        let out = undo_in(&env.store, &env.folders(), A, true, None).unwrap();
        assert_eq!(out.restored.len(), 2);
        assert_eq!(env.read("a.txt").as_deref(), Some("a0"));
        assert_eq!(env.read("b.txt").as_deref(), Some("b0"));

        // Redo brings back the later change too: the first undo's state of a.txt wins.
        redo_in(&env.store, &env.folders(), A, false).unwrap();
        assert_eq!(env.read("a.txt").as_deref(), Some("a1"));
        assert_eq!(env.read("b.txt").as_deref(), Some("b2 by hand"));
    }

    #[test]
    fn only_undoes_the_named_files_and_redo_checks_for_changes() {
        let env = Env::new("only");
        env.file("a.txt", "a0");
        env.file("b.txt", "b0");
        env.write(A, "a.txt", "a1");
        env.write(A, "b.txt", "b1");
        let only = vec!["a.txt".to_string()];
        let out = undo_in(&env.store, &env.folders(), A, false, Some(&only)).unwrap();
        assert_eq!(out.restored, vec!["a.txt"]);
        assert_eq!(env.read("b.txt").as_deref(), Some("b1"));

        // Changed after the undo: redo leaves it alone unless forced.
        env.file("a.txt", "a by hand");
        let out = redo_in(&env.store, &env.folders(), A, false).unwrap();
        assert!(out.restored.is_empty());
        assert_eq!(out.skipped.len(), 1);
        assert_eq!(env.read("a.txt").as_deref(), Some("a by hand"));
        assert!(info_in(&env.store, &env.folders(), A).unwrap().undone);
        redo_in(&env.store, &env.folders(), A, true).unwrap();
        assert_eq!(env.read("a.txt").as_deref(), Some("a1"));
    }

    #[test]
    fn blobs_are_shared_and_swept() {
        let env = Env::new("dedup");
        env.file("x.txt", "same");
        env.file("y.txt", "same");
        env.write(A, "x.txt", "x1");
        env.write(A, "y.txt", "y1");
        assert_eq!(env.blobs(), 1, "identical contents are stored once");
        env.write(B, "x.txt", "x2"); // B's snapshot of x.txt is "x1"
        assert_eq!(env.blobs(), 2);
        assert_eq!(usage_in(&env.store).count, 2);
        assert!(usage_in(&env.store).bytes > 0);

        delete_in(&env.store, &[A.to_string()]);
        assert_eq!(env.blobs(), 1, "the blob only A used is gone");
        assert_eq!(usage_in(&env.store).count, 1);
        delete_in(&env.store, &[B.to_string(), "../nope".to_string()]);
        assert_eq!(env.blobs(), 0);
        assert_eq!(usage_in(&env.store), Usage { count: 0, bytes: 0 });
        assert_eq!(undo_in(&env.store, &env.folders(), A, false, None).unwrap_err().status, 404);
    }

    #[test]
    fn limits() {
        let env = Env::new("limits");
        let big = "x".repeat(MAX_SNAPSHOT as usize + 1);
        env.file("big.txt", &big);
        assert!(!env.write(A, "big.txt", "small now"), "too large to snapshot");
        assert!(info_in(&env.store, &env.folders(), A).is_err() || info_in(&env.store, &env.folders(), A).unwrap().files.is_empty());

        for i in 0..MAX_FILES {
            assert!(env.write(B, &format!("f{i}.txt"), "x"));
        }
        assert!(!env.write(B, "one-too-many.txt", "x"));
        assert!(env.write(B, "f0.txt", "again"), "a file already in it is still fine");
        assert_eq!(info_in(&env.store, &env.folders(), B).unwrap().files.len(), MAX_FILES);
    }

    #[test]
    fn diff_uses_the_oldest_snapshot() {
        let env = Env::new("diff");
        env.file("d.txt", "v0\n");
        env.write(A, "d.txt", "v1\n");
        std::thread::sleep(std::time::Duration::from_millis(5));
        env.write(B, "d.txt", "v2\n");
        env.write(B, "n.txt", "new\n");
        let ids = [B.to_string(), A.to_string()];
        let d = diff_in(&env.store, &env.folders(), &ids, "d.txt").unwrap();
        assert_eq!(d, DiffText { before: Some("v0\n".into()), after: Some("v2\n".into()), binary: false });
        let d = diff_in(&env.store, &env.folders(), &ids[..1], "d.txt").unwrap();
        assert_eq!(d.before.as_deref(), Some("v1\n"));
        let d = diff_in(&env.store, &env.folders(), &ids, "n.txt").unwrap();
        assert_eq!(d.before, None);
        env.file("bin.dat", "x");
        env.write(A, "bin.dat", "a\0b");
        assert!(diff_in(&env.store, &env.folders(), &ids, "bin.dat").unwrap().binary);
        assert_eq!(diff_in(&env.store, &env.folders(), &ids, "other.txt").unwrap_err().status, 404);
    }

    #[test]
    fn restores_stay_inside_the_allowlist() {
        let env = Env::new("allow");
        env.file("a.txt", "a0");
        env.write(A, "a.txt", "a1");
        // The folder was removed from the allowlist: nothing is touched.
        assert_eq!(undo_in(&env.store, &[], A, false, None).unwrap_err().status, 403);
        assert_eq!(env.read("a.txt").as_deref(), Some("a1"));

        // A tampered record can't reach outside the root.
        let path = manifest_path(&env.store, A);
        let text = fs::read_to_string(&path).unwrap().replace("\"a.txt\"", "\"../escape.txt\"");
        fs::write(&path, text).unwrap();
        let out = undo_in(&env.store, &env.folders(), A, true, None).unwrap();
        assert!(out.restored.is_empty());
        assert_eq!(out.skipped.len(), 1);
        assert!(!env.root.parent().unwrap().join("escape.txt").exists());
    }

    #[test]
    fn another_root_is_refused() {
        let env = Env::new("roots");
        env.write(A, "a.txt", "x");
        let other = env.store.clone();
        assert_eq!(env.point(A).before(&other, "b.txt", None).unwrap_err().status, 400);
    }
}

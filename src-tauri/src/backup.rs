//! Backup and restore: one zip file with every chat, its attachments and recordings, the
//! settings, skills and saved prompts, and the MCP servers without their secrets.
//!
//! ```text
//! manifest.json                      format, version, when, how much
//! chats.json                         the chats, as the UI keeps them
//! data.json                          settings, skills, prompts (the UI checks what's inside)
//! mcp.json                           MCP servers; every secret value left out
//! attachments/<id>.<ext>
//! recordings/<id>/meta.json, timeline.json, clip.webm, frames/<ms>.jpg
//! ```
//!
//! The webview never names a path: Rust shows the dialogs. A backup being restored is untrusted.
//! Its entry names must match the shapes above exactly (a name never becomes a path before that),
//! every size is capped, files are unpacked into a staging folder and checked there, and only when
//! all of them are fine do they move into place. An existing file is never replaced.

use std::{
    collections::{HashMap, HashSet},
    fs::{self, File},
    io::{self, BufReader, BufWriter, Read, Seek, Write},
    path::{Path, PathBuf},
    sync::{LazyLock, Mutex},
    time::{SystemTime, UNIX_EPOCH},
};

use regex::Regex;
use serde::{Deserialize, Serialize, de::IgnoredAny};
use tauri::{AppHandle, Manager, State};
use tauri_plugin_dialog::DialogExt;
use zip::{CompressionMethod, ZipArchive, ZipWriter, write::SimpleFileOptions};

use crate::{
    ApiError, ApiResult, api_err, attachments, checkpoints, export,
    mcp::{self, Mcp, ServerConfig},
    recording, workspace,
};

const FORMAT: &str = "altair-backup";
const VERSION: u32 = 1;

const MB: u64 = 1024 * 1024;
/// Caps per kind of entry. The chats come from the webview's storage (about 5 MB): plenty.
const MAX_JSON: u64 = 64 * MB;
const MAX_SMALL_JSON: u64 = 4 * MB;
/// `attachments::check` has the final say per type; this only bounds what is read into memory.
const MAX_ATTACHMENT: u64 = 64 * MB;
const MAX_FRAME: u64 = 10 * MB;
const MAX_VIDEO: u64 = 200 * MB;
const MAX_ENTRIES: usize = 500_000;
const MAX_SERVERS: usize = 100;

/// The attachment types a backup may hold; `attachments::check` decides whether each is one.
const MIMES: &[&str] = &["image/png", "image/jpeg", "image/webp", "image/gif", "text/plain", "application/pdf"];

/* ----------------------------------------------------------- entries --- */

#[derive(Debug, Clone, PartialEq, Eq, Hash)]
enum Item {
    Manifest,
    Chats,
    Data,
    Mcp,
    Attachment { id: String, ext: String },
    Recording { id: String, file: RecFile },
}

#[derive(Debug, Clone, PartialEq, Eq, Hash)]
enum RecFile {
    Meta,
    Timeline,
    Clip,
    Frame(String),
}

fn frame_ok(name: &str) -> bool {
    name.strip_suffix(".jpg").is_some_and(|d| d.len() == 7 && d.bytes().all(|b| b.is_ascii_digit()))
}

fn rec_file(name: &str) -> Option<RecFile> {
    match name {
        "meta.json" => Some(RecFile::Meta),
        "timeline.json" => Some(RecFile::Timeline),
        "clip.webm" => Some(RecFile::Clip),
        _ => name.strip_prefix("frames/").filter(|n| frame_ok(n)).map(|n| RecFile::Frame(n.into())),
    }
}

/// What an entry is, from its exact name. Anything else (`..`, a drive, a backslash) is `None`.
fn item_of(name: &str) -> Option<Item> {
    match name {
        "manifest.json" => return Some(Item::Manifest),
        "chats.json" => return Some(Item::Chats),
        "data.json" => return Some(Item::Data),
        "mcp.json" => return Some(Item::Mcp),
        _ => {}
    }
    if let Some(rest) = name.strip_prefix("attachments/") {
        let (id, ext) = rest.split_once('.')?;
        let ext_ok = (1..=5).contains(&ext.len()) && ext.bytes().all(|b| b.is_ascii_lowercase() || b.is_ascii_digit());
        return (attachments::valid_id(id) && ext_ok).then(|| Item::Attachment { id: id.into(), ext: ext.into() });
    }
    let (id, file) = name.strip_prefix("recordings/")?.split_once('/')?;
    if !attachments::valid_id(id) {
        return None;
    }
    Some(Item::Recording { id: id.into(), file: rec_file(file)? })
}

impl Item {
    fn cap(&self) -> u64 {
        match self {
            Item::Manifest | Item::Mcp => MAX_SMALL_JSON,
            Item::Chats | Item::Data => MAX_JSON,
            Item::Attachment { .. } => MAX_ATTACHMENT,
            Item::Recording { file, .. } => match file {
                RecFile::Meta => MAX_SMALL_JSON,
                RecFile::Timeline => MAX_JSON,
                RecFile::Clip => MAX_VIDEO,
                RecFile::Frame(_) => MAX_FRAME,
            },
        }
    }
}

/// What's wrong with a file's contents, if anything. Saving and restoring check the same things, so
/// a damaged file on this PC can't end up in a backup that then won't restore.
fn wrong_with(item: &Item, bytes: &[u8]) -> Option<&'static str> {
    let ok = match item {
        Item::Attachment { ext, .. } => {
            return (!MIMES.iter().any(|m| attachments::check(m, bytes).is_ok_and(|(_, e)| e == ext))).then_some("attachment");
        }
        Item::Recording { id, file } => match file {
            RecFile::Frame(_) => attachments::magic_ok("image/jpeg", bytes).then_some(()).ok_or("picture"),
            RecFile::Timeline => serde_json::from_slice::<IgnoredAny>(bytes).map(|_| ()).map_err(|_| "timeline"),
            RecFile::Meta => {
                serde_json::from_slice::<recording::Meta>(bytes).ok().filter(|m| m.id == *id).map(|_| ()).ok_or("description")
            }
            // Only its first bytes are needed: it can be 200 MB.
            RecFile::Clip => recording::is_webm(bytes).then_some(()).ok_or("video"),
        },
        _ => Ok(()),
    };
    ok.err()
}

/// Whether a file on this PC can go in a backup.
fn can_save(name: &str, path: &Path) -> bool {
    let Some(item) = item_of(name) else { return false };
    let read = || -> io::Result<Vec<u8>> {
        let mut file = File::open(path)?;
        if file.metadata()?.len() > item.cap() {
            return Err(io::ErrorKind::FileTooLarge.into());
        }
        let mut bytes = Vec::new();
        if matches!(&item, Item::Recording { file: RecFile::Clip, .. }) {
            file.take(4).read_to_end(&mut bytes)?;
        } else {
            file.read_to_end(&mut bytes)?;
        }
        Ok(bytes)
    };
    read().is_ok_and(|bytes| wrong_with(&item, &bytes).is_none())
}

#[derive(Debug, Clone, Default, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase", default)]
pub struct Manifest {
    format: String,
    version: u32,
    app: String,
    /// Milliseconds since the Unix epoch.
    created_at: u64,
    chats: u64,
    attachments: u64,
    recordings: u64,
}

fn now_ms() -> u64 {
    SystemTime::now().duration_since(UNIX_EPOCH).map(|d| d.as_millis() as u64).unwrap_or_default()
}

/* ------------------------------------------------------------ saving --- */

/// Everything a backup is made of.
struct Source<'a> {
    app_data: &'a Path,
    app: String,
    chats: &'a str,
    data: &'a str,
    servers: Vec<ServerConfig>,
    attachments: &'a [String],
    recordings: &'a [String],
}

#[derive(Debug, Serialize, Default, PartialEq)]
pub struct Saved {
    path: String,
    bytes: u64,
    attachments: u64,
    recordings: u64,
    /// Files a chat names that weren't on this PC any more.
    missing: u64,
}

fn save_err(e: impl std::fmt::Display) -> ApiError {
    api_err(500, format!("Couldn't write the backup: {e}"))
}

fn json(value: &impl Serialize) -> ApiResult<Vec<u8>> {
    serde_json::to_vec_pretty(value).map_err(save_err)
}

fn put_text<W: Write + Seek>(zip: &mut ZipWriter<W>, name: &str, text: &[u8]) -> ApiResult<()> {
    let opts = SimpleFileOptions::default().compression_method(CompressionMethod::Deflated);
    zip.start_file(name, opts).map_err(save_err)?;
    zip.write_all(text).map_err(save_err)
}

/// Copies a file in, a piece at a time. Pictures and video are compressed already, so it's stored.
fn put_file<W: Write + Seek>(zip: &mut ZipWriter<W>, name: &str, path: &Path) -> ApiResult<()> {
    let mut file = File::open(path).map_err(save_err)?;
    let opts = SimpleFileOptions::default().compression_method(CompressionMethod::Stored);
    zip.start_file(name, opts).map_err(save_err)?;
    io::copy(&mut file, zip).map_err(save_err)?;
    Ok(())
}

/// The attachment files on disk: id → `<id>.<ext>`.
fn attachment_files(dir: &Path) -> HashMap<String, String> {
    let mut out = HashMap::new();
    for e in fs::read_dir(dir).into_iter().flatten().flatten() {
        let name = e.file_name().to_string_lossy().into_owned();
        if let Some(Item::Attachment { id, .. }) = item_of(&format!("attachments/{name}"))
            && e.file_type().is_ok_and(|t| t.is_file())
        {
            out.insert(id, name);
        }
    }
    out
}

/// A clip's files, by the names they have in the backup.
fn clip_files(dir: &Path) -> Vec<String> {
    let mut out: Vec<String> =
        ["meta.json", "timeline.json", "clip.webm"].into_iter().filter(|n| dir.join(n).is_file()).map(String::from).collect();
    let mut frames: Vec<String> = fs::read_dir(dir.join("frames"))
        .into_iter()
        .flatten()
        .flatten()
        .filter_map(|e| e.file_name().into_string().ok())
        .filter(|n| frame_ok(n))
        .map(|n| format!("frames/{n}"))
        .collect();
    frames.sort_unstable();
    out.append(&mut frames);
    out
}

/// The valid ids, each once.
fn unique(ids: &[String]) -> Vec<&str> {
    let mut seen = HashSet::new();
    ids.iter().map(String::as_str).filter(|id| attachments::valid_id(id) && seen.insert(*id)).collect()
}

fn write_to<W: Write + Seek>(out: W, src: &Source) -> ApiResult<(W, Saved)> {
    let dir = src.app_data.join("attachments");
    let clips = src.app_data.join("recordings");
    let on_disk = attachment_files(&dir);
    let (files, gone): (Vec<&str>, Vec<&str>) = unique(src.attachments).into_iter().partition(|id| on_disk.get(*id).is_some_and(|name| can_save(&format!("attachments/{name}"), &dir.join(name))));
    let (recordings, gone_clips): (Vec<&str>, Vec<&str>) =
        unique(src.recordings).into_iter().partition(|id| can_save(&format!("recordings/{id}/meta.json"), &clips.join(id).join("meta.json")));
    let saved = Saved {
        attachments: files.len() as u64,
        recordings: recordings.len() as u64,
        missing: (gone.len() + gone_clips.len()) as u64,
        ..Default::default()
    };
    let chats: Vec<IgnoredAny> = serde_json::from_str(src.chats).map_err(save_err)?;
    let manifest = Manifest {
        format: FORMAT.into(),
        version: VERSION,
        app: src.app.clone(),
        created_at: now_ms(),
        chats: chats.len() as u64,
        attachments: saved.attachments,
        recordings: saved.recordings,
    };
    let servers: Vec<ServerConfig> = src.servers.iter().map(scrub_server).collect();

    let mut zip = ZipWriter::new(out);
    put_text(&mut zip, "manifest.json", &json(&manifest)?)?;
    put_text(&mut zip, "chats.json", src.chats.as_bytes())?;
    put_text(&mut zip, "data.json", src.data.as_bytes())?;
    put_text(&mut zip, "mcp.json", &json(&servers)?)?;
    for id in files {
        let name = &on_disk[id];
        put_file(&mut zip, &format!("attachments/{name}"), &dir.join(name))?;
    }
    for id in recordings {
        let clip = clips.join(id);
        for file in clip_files(&clip) {
            let name = format!("recordings/{id}/{file}");
            if can_save(&name, &clip.join(&file)) {
                put_file(&mut zip, &name, &clip.join(&file))?;
            }
        }
    }
    Ok((zip.finish().map_err(save_err)?, saved))
}

/// Writes next to `target` first, so a failed save never leaves half a backup or ruins an old one.
fn save_in(target: &Path, src: &Source) -> ApiResult<Saved> {
    let name = target.file_name().unwrap_or_default().to_string_lossy();
    let tmp = target.with_file_name(format!(".{name}.{}.tmp", attachments::new_id()?));
    let work = || -> ApiResult<Saved> {
        let file = File::create_new(&tmp).map_err(save_err)?;
        let (out, mut saved) = write_to(BufWriter::new(file), src)?;
        let file = out.into_inner().map_err(save_err)?;
        file.sync_all().map_err(save_err)?;
        saved.bytes = file.metadata().map_err(save_err)?.len();
        drop(file);
        fs::rename(&tmp, target).map_err(save_err)?;
        saved.path = target.display().to_string();
        Ok(saved)
    };
    let result = work();
    if result.is_err() {
        let _ = fs::remove_file(&tmp);
    }
    result
}

/* ------------------------------------------- MCP servers, no secrets --- */

/// Stands where a key was.
const REMOVED: &str = "REMOVED";

/// `scheme://user:password@host`
static USERINFO: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"([A-Za-z][A-Za-z0-9+.\-]*://)[^/@\s]+@").unwrap());
/// `API_KEY=…`, `"token": "…"`, `Authorization: Bearer …`
static NAMED: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(
        r#"(?i)([\w-]*(?:key|token|secret|passw(?:or)?d|pwd|credential|auth(?:orization)?|_pat)[\w-]*["']?\s*[=:]\s*["']?(?:(?:bearer|basic|token)\s+)?)[^"'\s&,}]+"#,
    )
    .unwrap()
});
static WORD: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"[A-Za-z0-9_\-+]{16,}").unwrap());

/// A word that looks like a key: a known prefix, or long with digits mixed in.
fn token_like(word: &str) -> bool {
    const PREFIXES: &[&str] = &[
        "sk-", "sk_", "pk_", "rk_", "ghp_", "gho_", "ghs_", "ghu_", "github_pat_", "glpat-", "xox", "gsk_", "AIza", "ya29", "eyJ", "hf_",
        "npm_", "AKIA", "xai-", "BSA",
    ];
    let digits = word.bytes().filter(u8::is_ascii_digit).count();
    PREFIXES.iter().any(|p| word.starts_with(p))
        || (word.len() >= 24 && digits >= 4 && word.bytes().any(|b| b.is_ascii_alphabetic()))
        || (word.len() >= 32 && word.bytes().all(|b| b.is_ascii_alphanumeric()))
}

fn scrub_text(text: &str) -> String {
    let text = USERINFO.replace_all(text, "${1}");
    let text = NAMED.replace_all(&text, format!("${{1}}{REMOVED}"));
    WORD.replace_all(&text, |c: &regex::Captures| if token_like(&c[0]) { REMOVED.to_string() } else { c[0].to_string() }).into_owned()
}

/// A server without its secrets. Marked ones have no value on disk to begin with; this also takes
/// out keys someone typed into the arguments, the address or a variable that wasn't marked.
fn scrub_server(s: &ServerConfig) -> ServerConfig {
    let mut out = s.clone();
    out.command = scrub_text(&s.command);
    out.url = scrub_text(&s.url);
    let mut after_flag = false;
    for arg in &mut out.args {
        // `--api-key VALUE`: the value is an argument of its own.
        *arg = if after_flag && !arg.starts_with('-') { REMOVED.into() } else { scrub_text(arg) };
        after_flag = arg.starts_with('-') && !arg.contains('=') && mcp::looks_secret(arg);
    }
    for v in out.env.iter_mut().chain(&mut out.headers) {
        v.secret |= mcp::looks_secret(&v.name);
        v.value = if v.secret { String::new() } else { scrub_text(&v.value) };
    }
    out
}

/* ----------------------------------------------------------- reading --- */

fn bad(message: impl Into<String>) -> ApiError {
    api_err(400, message)
}

fn damaged(why: impl std::fmt::Display) -> ApiError {
    bad(format!("This backup is damaged: {why}. Nothing was restored."))
}

fn not_ours() -> ApiError {
    bad("This isn't an Altair backup.")
}

/// A name from the file, safe to show in a message.
fn short(name: &str) -> String {
    let clean: String = name.chars().map(|c| if c.is_control() { ' ' } else { c }).take(61).collect();
    if clean.chars().count() > 60 { clean.chars().take(60).collect::<String>() + "…" } else { clean }
}

/// The folder entries another zip tool adds when someone packs a backup again.
fn is_folder_entry(name: &str) -> bool {
    if matches!(name, "attachments/" | "recordings/") {
        return true;
    }
    let Some(rest) = name.strip_prefix("recordings/").and_then(|n| n.strip_suffix('/')) else { return false };
    attachments::valid_id(rest.strip_suffix("/frames").unwrap_or(rest))
}

type Zip = ZipArchive<BufReader<File>>;

/// Opens the zip and checks every entry's name and size before anything is unpacked. Returns
/// each known entry's index.
fn open_checked(path: &Path) -> ApiResult<(Zip, HashMap<Item, usize>, Manifest)> {
    let file = File::open(path).map_err(|e| bad(format!("Couldn't open the file: {e}")))?;
    let len = file.metadata().map_err(damaged)?.len();
    let mut zip = ZipArchive::new(BufReader::new(file)).map_err(|_| not_ours())?;
    if zip.len() > MAX_ENTRIES {
        return Err(damaged("it has too many files"));
    }
    if zip.index_for_name("manifest.json").is_none() {
        return Err(not_ours());
    }
    if zip.has_duplicate_names() {
        return Err(damaged("it has the same file twice"));
    }
    let mut items = HashMap::new();
    let mut unpacked: u64 = 0;
    for i in 0..zip.len() {
        let entry = zip.by_index_raw(i).map_err(damaged)?;
        let name = std::str::from_utf8(entry.name_raw()).map_err(|_| damaged("a file name in it isn't readable"))?;
        if is_folder_entry(name) {
            continue;
        }
        let item = item_of(name).ok_or_else(|| damaged(format!("it has a file that doesn't belong in it ({})", short(name))))?;
        if entry.size() > item.cap() {
            return Err(damaged(format!("{} is too large", short(name))));
        }
        unpacked = unpacked.saturating_add(entry.size());
        if items.insert(item, i).is_some() {
            return Err(damaged("it has the same file twice"));
        }
    }
    // Text shrinks a lot; pictures and video don't. Far more than that is a zip bomb.
    if unpacked > len.saturating_mul(8).saturating_add(2 * MAX_JSON) {
        return Err(damaged("its files are larger than they can be"));
    }
    let at = *items.get(&Item::Manifest).ok_or_else(not_ours)?;
    let manifest: Manifest =
        serde_json::from_slice(&read_entry(&mut zip, at, MAX_SMALL_JSON)?).map_err(|_| damaged("its description can't be read"))?;
    if manifest.format != FORMAT {
        return Err(not_ours());
    }
    if manifest.version == 0 || manifest.version > VERSION {
        return Err(bad("This backup was made by a newer Altair. Update Altair first, then restore it."));
    }
    Ok((zip, items, manifest))
}

/// Copies one entry out, never more than `cap` bytes, and checks its size (the zip reader checks
/// its checksum when it reaches the end).
fn copy_entry(zip: &mut Zip, at: usize, cap: u64, out: &mut impl Write) -> ApiResult<()> {
    let entry = zip.by_index(at).map_err(damaged)?;
    let size = entry.size();
    let n = io::copy(&mut entry.take(cap + 1), out).map_err(damaged)?;
    if n > cap || n != size {
        return Err(damaged("a file in it doesn't have the size it says"));
    }
    Ok(())
}

fn read_entry(zip: &mut Zip, at: usize, cap: u64) -> ApiResult<Vec<u8>> {
    let mut out = Vec::new();
    copy_entry(zip, at, cap, &mut out)?;
    Ok(out)
}

#[derive(Debug, Serialize)]
pub struct ServerName {
    name: String,
    /// There's a server with this name already.
    known: bool,
}

#[derive(Debug, Serialize)]
pub struct Opened {
    token: String,
    name: String,
    bytes: u64,
    manifest: Manifest,
    /// Both are valid JSON; the UI checks what's inside.
    chats: String,
    data: String,
    servers: Vec<ServerName>,
    attachments: Vec<String>,
    recordings: Vec<String>,
}

fn json_text(zip: &mut Zip, items: &HashMap<Item, usize>, item: &Item, name: &str) -> ApiResult<String> {
    let at = *items.get(item).ok_or_else(|| damaged(format!("{name} is missing")))?;
    let unreadable = || damaged(format!("{name} can't be read"));
    let text = String::from_utf8(read_entry(zip, at, item.cap())?).map_err(|_| unreadable())?;
    serde_json::from_str::<IgnoredAny>(&text).map_err(|_| unreadable())?;
    Ok(text)
}

fn read_servers(zip: &mut Zip, items: &HashMap<Item, usize>) -> ApiResult<Vec<ServerConfig>> {
    let Some(&at) = items.get(&Item::Mcp) else { return Ok(vec![]) };
    let list: Vec<ServerConfig> =
        serde_json::from_slice(&read_entry(zip, at, MAX_SMALL_JSON)?).map_err(|_| damaged("mcp.json can't be read"))?;
    if list.len() > MAX_SERVERS { Err(damaged("it lists too many MCP servers")) } else { Ok(list) }
}

fn open_in(path: &Path, known: &[String]) -> ApiResult<Opened> {
    let (mut zip, items, manifest) = open_checked(path)?;
    let chats = json_text(&mut zip, &items, &Item::Chats, "chats.json")?;
    let data = json_text(&mut zip, &items, &Item::Data, "data.json")?;
    let servers = read_servers(&mut zip, &items)?
        .into_iter()
        .map(|s| ServerName { known: known.iter().any(|k| k.trim().eq_ignore_ascii_case(s.name.trim())), name: short(&s.name) })
        .collect();
    let mut attachments = vec![];
    let mut recordings = vec![];
    for item in items.keys() {
        match item {
            Item::Attachment { id, .. } => attachments.push(id.clone()),
            Item::Recording { id, file: RecFile::Meta } => recordings.push(id.clone()),
            _ => {}
        }
    }
    Ok(Opened {
        token: attachments::new_id()?,
        name: path.file_name().unwrap_or_default().to_string_lossy().into_owned(),
        bytes: fs::metadata(path).map(|m| m.len()).unwrap_or_default(),
        manifest,
        chats,
        data,
        servers,
        attachments,
        recordings,
    })
}

/* --------------------------------------------------------- restoring --- */

#[derive(Debug, Serialize, Default, PartialEq)]
pub struct Restored {
    /// Ids whose files were put in place just now (those that were there already aren't listed),
    /// so the UI can take them away again if it can't save the chats.
    attachments: Vec<String>,
    recordings: Vec<String>,
    /// Which of the asked undo points exist on this PC.
    checkpoints: Vec<String>,
}

/// The staging folder, gone again however the restore ends.
struct Staging(PathBuf);

impl Drop for Staging {
    fn drop(&mut self) {
        let _ = fs::remove_dir_all(&self.0);
    }
}

fn write_err(e: io::Error) -> ApiError {
    api_err(500, format!("Couldn't restore the files: {e}"))
}

/// Unpacks one clip file into `dir` and checks it is what its name says.
fn stage_clip_file(zip: &mut Zip, at: usize, item: &Item, file: &RecFile, dir: &Path) -> ApiResult<()> {
    let wrong = |what: &str| damaged(format!("a recording's {what} isn't valid"));
    // Up to 200 MB: straight to disk, never whole in memory.
    if *file == RecFile::Clip {
        let path = dir.join("clip.webm");
        copy_entry(zip, at, item.cap(), &mut File::create(&path).map_err(write_err)?)?;
        let mut head = vec![];
        File::open(&path).and_then(|f| f.take(4).read_to_end(&mut head)).map_err(write_err)?;
        return wrong_with(item, &head).map_or(Ok(()), |what| Err(wrong(what)));
    }
    let bytes = read_entry(zip, at, item.cap())?;
    if let Some(what) = wrong_with(item, &bytes) {
        return Err(wrong(what));
    }
    let target = match file {
        RecFile::Frame(name) => dir.join("frames").join(name),
        RecFile::Timeline => dir.join("timeline.json"),
        _ => dir.join("meta.json"),
    };
    fs::write(target, bytes).map_err(write_err)
}

/// Unpacks the files of these ids: first all of them into a staging folder, checked there, then
/// into place. If anything is wrong, nothing is left behind.
fn extract_in(app_data: &Path, path: &Path, attachment_ids: &[String], recording_ids: &[String]) -> ApiResult<Restored> {
    let (mut zip, items, _) = open_checked(path)?;
    let attachment_dir = app_data.join("attachments");
    let clip_root = app_data.join("recordings");
    let have = attachment_files(&attachment_dir);
    let want: HashSet<&str> = unique(attachment_ids).into_iter().filter(|id| !have.contains_key(*id)).collect();
    let want_clips: HashSet<&str> = unique(recording_ids).into_iter().filter(|id| !clip_root.join(id).exists()).collect();

    // Leftovers of a restore that was cut short (the app was closed) go first.
    let base = app_data.join("restore");
    let _ = fs::remove_dir_all(&base);
    let staging = Staging(base.clone());
    let files_dir = base.join("attachments");
    let clips_dir = base.join("recordings");
    fs::create_dir_all(&files_dir).and_then(|_| fs::create_dir_all(&clips_dir)).map_err(write_err)?;

    let mut order: Vec<(&Item, usize)> = items.iter().map(|(k, v)| (k, *v)).collect();
    order.sort_unstable_by_key(|(_, at)| *at);
    let mut files: Vec<(&str, String)> = vec![];
    let mut clips: Vec<&str> = vec![];
    for (item, at) in order {
        match item {
            Item::Attachment { id, ext } if want.contains(id.as_str()) => {
                let bytes = read_entry(&mut zip, at, item.cap())?;
                if wrong_with(item, &bytes).is_some() {
                    return Err(damaged(format!("the attachment {id}.{ext} isn't what its name says")));
                }
                let name = format!("{id}.{ext}");
                fs::write(files_dir.join(&name), bytes).map_err(write_err)?;
                files.push((id, name));
            }
            Item::Recording { id, file } if want_clips.contains(id.as_str()) => {
                let dir = clips_dir.join(id);
                if !dir.is_dir() {
                    fs::create_dir_all(dir.join("frames")).map_err(write_err)?;
                    clips.push(id);
                }
                stage_clip_file(&mut zip, at, item, file, &dir)?;
            }
            _ => {}
        }
    }
    if clips.iter().any(|id| !clips_dir.join(id).join("meta.json").is_file()) {
        return Err(damaged("a recording has no description"));
    }

    // Everything checked out: move it into place, or take back what was moved.
    let mut done = Restored::default();
    let mut place = || -> io::Result<()> {
        fs::create_dir_all(&attachment_dir)?;
        fs::create_dir_all(&clip_root)?;
        for (id, name) in &files {
            fs::rename(files_dir.join(name), attachment_dir.join(name))?;
            done.attachments.push(id.to_string());
        }
        for id in &clips {
            fs::rename(clips_dir.join(id), clip_root.join(id))?;
            done.recordings.push(id.to_string());
        }
        Ok(())
    };
    let placed = place();
    drop(staging);
    if let Err(e) = placed {
        attachments::delete_in(&attachment_dir, &done.attachments);
        recording::delete_in(&clip_root, &done.recordings);
        return Err(write_err(e));
    }
    Ok(done)
}

/* ---------------------------------------------------------- commands --- */

/// The backup the user picked, by the token the UI got for it (so it never names a path).
#[derive(Default)]
pub struct Backups(Mutex<Option<(String, PathBuf)>>);

impl Backups {
    fn path(&self, token: &str) -> ApiResult<PathBuf> {
        let open = self.0.lock().unwrap_or_else(|e| e.into_inner());
        open.as_ref().filter(|(t, _)| t == token).map(|(_, p)| p.clone()).ok_or_else(|| api_err(404, "Choose the backup file again."))
    }
}

fn app_data(app: &AppHandle) -> ApiResult<PathBuf> {
    app.path().app_data_dir().map_err(|e| api_err(500, format!("No app data folder: {e}")))
}

fn dialog(app: &AppHandle, title: &str) -> tauri_plugin_dialog::FileDialogBuilder<tauri::Wry> {
    let mut dialog = app.dialog().file().set_title(title).add_filter("Altair backup", &["zip"]);
    if let Ok(dir) = app.path().document_dir() {
        dialog = dialog.set_directory(dir);
    }
    if let Some(main) = app.get_window("main") {
        dialog = dialog.set_parent(&main);
    }
    dialog
}

/// Shows the save dialog and writes the backup. `None` when cancelled.
#[tauri::command]
#[allow(clippy::too_many_arguments)]
pub async fn backup_save(
    app: AppHandle,
    mcp: State<'_, Mcp>,
    name: String,
    chats: String,
    data: String,
    attachments: Vec<String>,
    recordings: Vec<String>,
) -> ApiResult<Option<Saved>> {
    let (tx, rx) = tokio::sync::oneshot::channel();
    dialog(&app, "Save a backup").set_file_name(format!("{}.zip", export::file_stem(&name))).save_file(move |file| {
        let _ = tx.send(file);
    });
    let Some(file) = rx.await.ok().flatten() else { return Ok(None) };
    let picked = file.into_path().map_err(|e| api_err(400, e.to_string()))?;
    let app_data = app_data(&app)?;
    let version = app.package_info().version.to_string();
    let servers = mcp.configs();
    workspace::blocking(move || {
        let target = export::save_target(&picked, "zip")?;
        let src = Source {
            app_data: &app_data,
            app: version,
            chats: &chats,
            data: &data,
            servers,
            attachments: &attachments,
            recordings: &recordings,
        };
        save_in(&target, &src).map(Some)
    })
    .await
}

/// Shows the open dialog and reads what's in the backup; nothing is restored yet.
#[tauri::command]
pub async fn backup_open(app: AppHandle, mcp: State<'_, Mcp>, open: State<'_, Backups>) -> ApiResult<Option<Opened>> {
    let (tx, rx) = tokio::sync::oneshot::channel();
    dialog(&app, "Open a backup").pick_file(move |file| {
        let _ = tx.send(file);
    });
    let Some(file) = rx.await.ok().flatten() else { return Ok(None) };
    let picked = file.into_path().map_err(|e| api_err(400, e.to_string()))?;
    let known: Vec<String> = mcp.configs().into_iter().map(|c| c.name).collect();
    let path = picked.clone();
    let opened = workspace::blocking(move || open_in(&path, &known)).await?;
    *open.0.lock().unwrap_or_else(|e| e.into_inner()) = Some((opened.token.clone(), picked));
    Ok(Some(opened))
}

/// Puts the files of these attachments and recordings in place (all of them or none), and says
/// which of `checkpoints` exist here.
#[tauri::command]
pub async fn backup_extract(
    app: AppHandle,
    open: State<'_, Backups>,
    token: String,
    attachments: Vec<String>,
    recordings: Vec<String>,
    checkpoints: Vec<String>,
) -> ApiResult<Restored> {
    let path = open.path(&token)?;
    let app_data = app_data(&app)?;
    workspace::blocking(move || {
        let mut done = extract_in(&app_data, &path, &attachments, &recordings)?;
        let dir = app_data.join("checkpoints");
        done.checkpoints =
            checkpoints.into_iter().filter(|id| checkpoints::valid_id(id) && dir.join(id).join("manifest.json").is_file()).collect();
        Ok(done)
    })
    .await
}

/// Adds the backup's MCP servers that aren't here yet, switched off: a server is a program that
/// runs on this PC, so only the user starts one. Resolves with the names added.
#[tauri::command]
pub async fn backup_servers(mcp: State<'_, Mcp>, open: State<'_, Backups>, token: String) -> ApiResult<Vec<String>> {
    let path = open.path(&token)?;
    let list = workspace::blocking(move || {
        let (mut zip, items, _) = open_checked(&path)?;
        read_servers(&mut zip, &items)
    })
    .await?;
    mcp.add_switched_off(list)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::mcp::{Kind, Var};

    const A: &str = "00000000000000aa";
    const B: &str = "00000000000000bb";
    const C: &str = "00000000000000cc";
    const PNG: &[u8] = b"\x89PNG\r\n\x1a\n\0\0\0\rIHDR";
    const WEBM: &[u8] = &[0x1A, 0x45, 0xDF, 0xA3, 1, 2, 3];
    const JPG: &[u8] = &[0xFF, 0xD8, 0xFF, 0xE0, 0];

    struct Temp(PathBuf);
    impl Temp {
        fn new(name: &str) -> Self {
            let dir = std::env::temp_dir().join(format!("altair-backup-test-{name}-{}", attachments::new_id().unwrap()));
            fs::create_dir_all(&dir).unwrap();
            Temp(dir)
        }
    }
    impl Drop for Temp {
        fn drop(&mut self) {
            let _ = fs::remove_dir_all(&self.0);
        }
    }

    fn meta(id: &str) -> String {
        format!(
            r#"{{"id":"{id}","url":"http://localhost:1","device":"desktop","width":10,"height":10,"durationMs":5,"startedAt":1,"hasVoice":false}}"#
        )
    }

    /// An app data folder with one picture, one text file and one recording.
    fn filled(root: &Path) {
        fs::create_dir_all(root.join("attachments")).unwrap();
        fs::write(root.join("attachments").join(format!("{A}.png")), PNG).unwrap();
        fs::write(root.join("attachments").join(format!("{B}.txt")), "héllo").unwrap();
        let clip = root.join("recordings").join(C);
        fs::create_dir_all(clip.join("frames")).unwrap();
        fs::write(clip.join("meta.json"), meta(C)).unwrap();
        fs::write(clip.join("timeline.json"), r#"{"events":[]}"#).unwrap();
        fs::write(clip.join("clip.webm"), WEBM).unwrap();
        fs::write(clip.join("frames/0000040.jpg"), JPG).unwrap();
        fs::write(clip.join("notes.tmp"), "left out").unwrap();
    }

    fn ids(list: &[&str]) -> Vec<String> {
        list.iter().map(|s| s.to_string()).collect()
    }

    /// Writes a zip with these entries (and a good manifest unless one is given).
    fn zip_with(dir: &Path, entries: &[(&str, &[u8])]) -> PathBuf {
        let path = dir.join(format!("{}.zip", attachments::new_id().unwrap()));
        let mut zip = ZipWriter::new(File::create(&path).unwrap());
        let has = |n: &str| entries.iter().any(|(name, _)| *name == n);
        for (name, body) in
            [("manifest.json", &br#"{"format":"altair-backup","version":1}"#[..]), ("chats.json", b"[]"), ("data.json", b"{}")]
        {
            if !has(name) {
                put_text(&mut zip, name, body).unwrap();
            }
        }
        for (name, body) in entries {
            put_text(&mut zip, name, body).unwrap();
        }
        zip.finish().unwrap();
        path
    }

    #[test]
    fn names_are_exact() {
        assert_eq!(item_of("chats.json"), Some(Item::Chats));
        assert!(item_of(&format!("attachments/{A}.png")).is_some());
        assert!(item_of(&format!("recordings/{A}/frames/0000040.jpg")).is_some());
        for bad in [
            "../chats.json".into(),
            "/chats.json".into(),
            "C:/x.txt".into(),
            "attachments/../../x.txt".into(),
            format!("attachments\\{A}.png"),
            format!("attachments/{A}.png/x"),
            format!("attachments/{A}.p/g"),
            format!("attachments/{A}"),
            format!("attachments/{A}.tar.gz"),
            format!("recordings/{A}/../x"),
            format!("recordings/{A}/frames/../../x.jpg"),
            format!("recordings/{A}/frames/40.jpg"),
            format!("recordings/{}/meta.json", A.to_uppercase()),
            "recordings/meta.json".into(),
            "evil.exe".into(),
        ] {
            assert_eq!(item_of(&bad), None, "{bad}");
        }
        assert!(is_folder_entry(&format!("recordings/{A}/frames/")));
        assert!(!is_folder_entry("recordings/../"));
    }

    #[test]
    fn round_trip() {
        let (from, to) = (Temp::new("from"), Temp::new("to"));
        filled(&from.0);
        let target = from.0.join("backup.zip");
        let src = Source {
            app_data: &from.0,
            app: "1.2.3".into(),
            chats: r#"[{"id":"x","messages":[]}]"#,
            data: r#"{"settings":{}}"#,
            servers: vec![],
            attachments: &ids(&[A, B, A, "0000000000000001", "../x"]),
            recordings: &ids(&[C, "0000000000000002"]),
        };
        let saved = save_in(&target, &src).unwrap();
        assert_eq!((saved.attachments, saved.recordings, saved.missing), (2, 1, 2));
        assert_eq!(saved.bytes, fs::metadata(&target).unwrap().len());

        let opened = open_in(&target, &[]).unwrap();
        assert_eq!((opened.manifest.chats, opened.manifest.app.as_str()), (1, "1.2.3"));
        assert_eq!(opened.chats, src.chats);
        assert_eq!(opened.recordings, ids(&[C]));

        // Only what's asked for, and what was there stays as it was.
        fs::create_dir_all(to.0.join("attachments")).unwrap();
        fs::write(to.0.join("attachments").join(format!("{B}.txt")), "mine").unwrap();
        let done = extract_in(&to.0, &target, &ids(&[A, B]), &ids(&[C])).unwrap();
        assert_eq!((done.attachments, done.recordings), (ids(&[A]), ids(&[C])));
        assert_eq!(fs::read(to.0.join("attachments").join(format!("{A}.png"))).unwrap(), PNG);
        assert_eq!(fs::read_to_string(to.0.join("attachments").join(format!("{B}.txt"))).unwrap(), "mine");
        let clip = to.0.join("recordings").join(C);
        assert_eq!(fs::read(clip.join("clip.webm")).unwrap(), WEBM);
        assert_eq!(fs::read(clip.join("frames/0000040.jpg")).unwrap(), JPG);
        assert!(!clip.join("notes.tmp").exists());
        assert!(!to.0.join("restore").exists());
    }

    #[test]
    fn damaged_files_stay_out_of_a_backup() {
        let (from, to) = (Temp::new("hurt"), Temp::new("healed"));
        filled(&from.0);
        fs::write(from.0.join("attachments").join(format!("{A}.png")), "not a picture").unwrap();
        let clip = from.0.join("recordings").join(C);
        fs::write(clip.join("frames/0000080.jpg"), "").unwrap();
        fs::write(clip.join("clip.webm"), "??").unwrap();
        let target = from.0.join("backup.zip");
        let src = Source {
            app_data: &from.0,
            app: "1".into(),
            chats: "[]",
            data: "{}",
            servers: vec![],
            attachments: &ids(&[A, B]),
            recordings: &ids(&[C]),
        };
        let saved = save_in(&target, &src).unwrap();
        assert_eq!((saved.attachments, saved.recordings, saved.missing), (1, 1, 1));
        let done = extract_in(&to.0, &target, &ids(&[A, B]), &ids(&[C])).unwrap();
        assert_eq!((done.attachments, done.recordings), (ids(&[B]), ids(&[C])));
        let restored = to.0.join("recordings").join(C);
        assert!(restored.join("frames/0000040.jpg").is_file() && !restored.join("frames/0000080.jpg").exists() && !restored.join("clip.webm").exists());
    }

    #[test]
    fn a_failed_save_leaves_the_old_backup() {
        let t = Temp::new("failed");
        let target = t.0.join("backup.zip");
        fs::write(&target, "old").unwrap();
        let src =
            Source { app_data: &t.0, app: String::new(), chats: "not json", data: "{}", servers: vec![], attachments: &[], recordings: &[] };
        assert!(save_in(&target, &src).is_err());
        assert_eq!(fs::read_to_string(&target).unwrap(), "old");
        assert_eq!(fs::read_dir(&t.0).unwrap().count(), 1);
    }

    #[test]
    fn refuses_what_is_not_a_good_backup() {
        let t = Temp::new("bad");
        let refuse = |path: &Path, want: &str| {
            let e = open_in(path, &[]).unwrap_err();
            assert_eq!(e.status, 400);
            assert!(e.message.contains(want), "{}", e.message);
        };
        let plain = t.0.join("plain.zip");
        fs::write(&plain, "hello").unwrap();
        refuse(&plain, "isn't an Altair backup");
        refuse(&zip_with(&t.0, &[("manifest.json", br#"{"format":"other","version":1}"#)]), "isn't an Altair backup");
        refuse(&zip_with(&t.0, &[("manifest.json", br#"{"format":"altair-backup","version":2}"#)]), "newer Altair");
        refuse(&zip_with(&t.0, &[("chats.json", b"[{")]), "chats.json can't be read");
        refuse(&zip_with(&t.0, &[("data.json", b"\xff\xfe")]), "data.json can't be read");
        refuse(&zip_with(&t.0, &[("mcp.json", b"{}")]), "mcp.json can't be read");
        refuse(&zip_with(&t.0, &[("../../evil.txt", b"x")]), "doesn't belong");
        refuse(&zip_with(&t.0, &[("attachments/..\\..\\evil.txt", b"x")]), "doesn't belong");
        refuse(&zip_with(&t.0, &[("manifest.json", &vec![b' '; MAX_SMALL_JSON as usize + 1])]), "too large");
        // Cut short, as after a broken download.
        let whole = fs::read(zip_with(&t.0, &[])).unwrap();
        fs::write(&plain, &whole[..whole.len() / 2]).unwrap();
        refuse(&plain, "isn't an Altair backup");
    }

    #[test]
    fn a_bad_file_restores_nothing() {
        let t = Temp::new("half");
        let to = t.0.join("data");
        let png = format!("attachments/{A}.png");
        let good = (png.as_str(), PNG);
        let clip = |file: &str| format!("recordings/{C}/{file}");
        let (m, w, f) = (clip("meta.json"), clip("clip.webm"), clip("frames/0000001.jpg"));
        let other = meta(B);
        let ok = meta(C);
        let cases: &[&[(&str, &[u8])]] = &[
            &[good, (&format!("attachments/{B}.png"), b"not a picture")],
            &[good, (&format!("attachments/{B}.exe"), b"MZ")],
            &[good, (&m, other.as_bytes())],
            &[good, (&m, ok.as_bytes()), (&w, b"no video")],
            &[good, (&m, ok.as_bytes()), (&f, b"no picture")],
            &[good, (&w, WEBM)],
        ];
        for (i, entries) in cases.iter().enumerate() {
            let path = zip_with(&t.0, entries);
            assert_eq!(extract_in(&to, &path, &ids(&[A, B]), &ids(&[C])).unwrap_err().status, 400, "case {i}");
            assert!(!to.join("attachments").join(format!("{A}.png")).exists(), "case {i}");
            assert!(!to.join("recordings").join(C).exists(), "case {i}");
            assert!(!to.join("restore").exists(), "case {i}");
        }
        // A changed byte fails the checksum.
        let path = t.0.join("flip.zip");
        let mut zip = ZipWriter::new(File::create(&path).unwrap());
        put_text(&mut zip, "manifest.json", br#"{"format":"altair-backup","version":1}"#).unwrap();
        let src = t.0.join("src.txt");
        fs::write(&src, "findme-findme").unwrap();
        put_file(&mut zip, &format!("attachments/{B}.txt"), &src).unwrap();
        zip.finish().unwrap();
        let mut bytes = fs::read(&path).unwrap();
        let at = bytes.windows(6).position(|w| w == b"findme").unwrap();
        bytes[at] ^= 1;
        fs::write(&path, bytes).unwrap();
        assert!(extract_in(&to, &path, &ids(&[B]), &[]).is_err());
        assert!(!to.join("attachments").join(format!("{B}.txt")).exists());
    }

    #[test]
    fn servers_lose_their_secrets() {
        let var = |name: &str, value: &str, secret: bool| Var { name: name.into(), value: value.into(), secret };
        let s: ServerConfig = serde_json::from_value(serde_json::json!({
            "id": "1", "name": "n", "kind": "stdio", "command": "npx",
            "args": ["-y", "@modelcontextprotocol/server-github", "--api-key", "abc", "--token=short", "--header", "Authorization: Bearer q1w2",
                     "postgres://me:pw@db.local:5432/shop", "sk-proj-1234567890abcdef", "--port", "8080", "C:/work/my-project"],
            "url": "https://u:p@host.example/api/s/0a1b2c3d4e5f60718293a4b5/mcp?api_key=zzz&mode=fast"
        }))
        .unwrap();
        let s = ServerConfig { env: vec![var("GITHUB_TOKEN", "ghp_x", false), var("MODE", "dev", false), var("X", "", true)], ..s };
        assert_eq!(s.kind, Kind::Stdio);
        let out = scrub_server(&s);
        assert_eq!(
            out.args,
            [
                "-y",
                "@modelcontextprotocol/server-github",
                "--api-key",
                "REMOVED",
                "--token=REMOVED",
                "--header",
                "Authorization: Bearer REMOVED",
                "postgres://db.local:5432/shop",
                "REMOVED",
                "--port",
                "8080",
                "C:/work/my-project"
            ]
        );
        assert_eq!(out.url, "https://host.example/api/s/REMOVED/mcp?api_key=REMOVED&mode=fast");
        assert_eq!(out.env, [var("GITHUB_TOKEN", "", true), var("MODE", "dev", false), var("X", "", true)]);
    }
}

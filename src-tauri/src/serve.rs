//! A small static file server for workspace folders without a dev script (plain HTML/CSS/JS
//! sites), so the preview can show them. One server per served folder, on 127.0.0.1 with a free
//! port, until `stop_serving` or the app exits.
//!
//! Every request path goes through the same checks as the file tools (`workspace::resolve`):
//! it stays inside the served folder (links followed), never reaches `.git` or any other dot
//! file or folder, and never names a Windows device or an alternate data stream. Folders are
//! never listed: a folder serves its `index.html` or nothing.

use std::{
    io,
    path::{Path, PathBuf},
    sync::{Arc, Mutex},
    time::Duration,
};

use serde::Serialize;
use tauri::State;
use tokio::{
    io::{AsyncReadExt, AsyncSeekExt, AsyncWriteExt},
    net::{TcpListener, TcpStream},
    task::{AbortHandle, JoinSet},
};

use crate::{
    ApiResult, api_err,
    workspace::{self, Workspaces},
};

/// Where a folder's `index.html` is looked for when no `dir` is given, in this order.
const SITE_DIRS: &[&str] = &["", "public", "site", "dist", "src"];
/// A request head larger than this is refused.
const MAX_HEAD: usize = 16 * 1024;
/// How long a connection may take to send its request head.
const HEAD_TIMEOUT: Duration = Duration::from_secs(10);

/* ------------------------------------------------------------- routing --- */

/// What a request path leads to.
#[derive(Debug, PartialEq)]
pub(crate) enum Route {
    File(PathBuf),
    /// A folder asked for without its trailing slash: relative links in its index need one.
    Redirect(String),
    NotFound,
}

/// `%20` and friends decoded; `None` for a bad escape or text that isn't UTF-8.
pub(crate) fn percent_decode(s: &str) -> Option<String> {
    let bytes = s.as_bytes();
    let mut out = Vec::with_capacity(bytes.len());
    let mut i = 0;
    while i < bytes.len() {
        if bytes[i] == b'%' {
            let hex = bytes.get(i + 1..i + 3)?;
            let hex = std::str::from_utf8(hex).ok()?;
            out.push(u8::from_str_radix(hex, 16).ok()?);
            i += 3;
        } else {
            out.push(bytes[i]);
            i += 1;
        }
    }
    String::from_utf8(out).ok()
}

/// The file a request target (`/css/site.css?v=2`) serves from `dir`, which must be canonical.
pub(crate) fn route(dir: &Path, target: &str) -> Route {
    let raw = target.split(['?', '#']).next().unwrap_or_default();
    if !raw.starts_with('/') {
        return Route::NotFound;
    }
    let Some(decoded) = percent_decode(raw) else { return Route::NotFound };
    // A backslash or NUL is never part of a real web path; on Windows a backslash would be a separator.
    if decoded.contains(['\\', '\0']) {
        return Route::NotFound;
    }
    let segments: Vec<&str> = decoded.split('/').filter(|s| !s.is_empty()).collect();
    // `.`, `..`, `.git`, `.env`, `.vscode`…: nothing that starts with a dot is served.
    // A colon names a drive or an alternate data stream (`index.html::$DATA` canonicalizes to the file itself).
    if segments.iter().any(|s| s.starts_with('.') || s.contains(':')) {
        return Route::NotFound;
    }
    let rel = segments.join("/");
    let Ok((full, _)) = workspace::resolve(dir, &rel, true) else { return Route::NotFound };
    if full.is_dir() {
        let index = if rel.is_empty() { "index.html".to_string() } else { format!("{rel}/index.html") };
        return match workspace::resolve(dir, &index, true) {
            Ok((file, _)) if file.is_file() => {
                if !rel.is_empty() && !decoded.ends_with('/') { Route::Redirect(format!("{raw}/")) } else { Route::File(file) }
            }
            _ => Route::NotFound,
        };
    }
    if full.is_file() {
        return Route::File(full);
    }
    // Clean URLs: `/about` serves `about.html` when there is one.
    let last = segments.last().copied().unwrap_or_default();
    if !last.is_empty() && !last.contains('.') && !decoded.ends_with('/') {
        match workspace::resolve(dir, &format!("{rel}.html"), true) {
            Ok((file, _)) if file.is_file() => Route::File(file),
            _ => Route::NotFound,
        }
    } else {
        Route::NotFound
    }
}

/// The Content-Type for a file, by its extension.
pub(crate) fn mime(path: &Path) -> &'static str {
    let ext = path.extension().map(|e| e.to_string_lossy().to_ascii_lowercase()).unwrap_or_default();
    match ext.as_str() {
        "html" | "htm" => "text/html; charset=utf-8",
        "css" => "text/css; charset=utf-8",
        "js" | "mjs" => "text/javascript; charset=utf-8",
        "json" | "map" => "application/json; charset=utf-8",
        "svg" => "image/svg+xml",
        "png" => "image/png",
        "jpg" | "jpeg" => "image/jpeg",
        "gif" => "image/gif",
        "webp" => "image/webp",
        "avif" => "image/avif",
        "ico" => "image/x-icon",
        "woff" => "font/woff",
        "woff2" => "font/woff2",
        "ttf" => "font/ttf",
        "txt" => "text/plain; charset=utf-8",
        "mp4" => "video/mp4",
        "webm" => "video/webm",
        "mp3" => "audio/mpeg",
        "wav" => "audio/wav",
        _ => "application/octet-stream",
    }
}

/// The folder (relative to `root`, `""` for the root itself) whose `index.html` a site starts at.
pub(crate) fn find_site_dir(root: &Path) -> Option<String> {
    SITE_DIRS.iter().find_map(|d| {
        let (dir, _) = workspace::resolve(root, d, true).ok()?;
        dir.join("index.html").is_file().then(|| d.to_string())
    })
}

/* ---------------------------------------------------------------- http --- */

struct Head {
    method: String,
    target: String,
    headers: Vec<(String, String)>,
}

impl Head {
    fn header(&self, name: &str) -> Option<&str> {
        self.headers.iter().find(|(k, _)| k.eq_ignore_ascii_case(name)).map(|(_, v)| v.as_str())
    }
}

fn parse_head(text: &str) -> Option<Head> {
    let mut lines = text.split("\r\n");
    let mut first = lines.next()?.split(' ');
    let method = first.next()?.to_string();
    let target = first.next()?.to_string();
    let version = first.next()?;
    if !version.starts_with("HTTP/1.") || method.is_empty() || target.is_empty() {
        return None;
    }
    let headers = lines
        .take_while(|l| !l.is_empty())
        .filter_map(|l| l.split_once(':').map(|(k, v)| (k.trim().to_string(), v.trim().to_string())))
        .collect();
    Some(Head { method, target, headers })
}

/// Only names for this PC: a page elsewhere that rebinds its own name to 127.0.0.1 gets nothing.
fn local_host(host: &str) -> bool {
    let host = host.trim().to_ascii_lowercase();
    let name = if host.starts_with('[') {
        host.split_once(']').map(|(h, _)| format!("{h}]")).unwrap_or(host)
    } else {
        host.split(':').next().unwrap_or_default().to_string()
    };
    matches!(name.as_str(), "localhost" | "127.0.0.1" | "[::1]") || name.ends_with(".localhost")
}

/// A single `bytes=` range over a file of `len` bytes: `Some(Ok((start, end)))` (inclusive),
/// `Some(Err(()))` when it can't be satisfied, `None` to send the whole file.
fn byte_range(value: &str, len: u64) -> Option<Result<(u64, u64), ()>> {
    let spec = value.trim().strip_prefix("bytes=")?;
    if spec.contains(',') {
        return None;
    }
    let (a, b) = spec.split_once('-')?;
    let (a, b) = (a.trim(), b.trim());
    let range = if a.is_empty() {
        let n: u64 = b.parse().ok()?;
        if n == 0 || len == 0 {
            return Some(Err(()));
        }
        (len.saturating_sub(n), len - 1)
    } else {
        let start: u64 = a.parse().ok()?;
        let end = if b.is_empty() { len.saturating_sub(1) } else { b.parse::<u64>().ok()?.min(len.saturating_sub(1)) };
        if start >= len || end < start {
            return Some(Err(()));
        }
        (start, end)
    };
    Some(Ok(range))
}

enum Body {
    Text(&'static str),
    File { path: PathBuf, start: u64, len: u64 },
}

struct Reply {
    status: u16,
    headers: Vec<(&'static str, String)>,
    body: Body,
    /// HEAD: the headers say what GET would send, but nothing follows them.
    head_only: bool,
}

impl Reply {
    fn text(status: u16, text: &'static str) -> Self {
        Reply {
            status,
            headers: vec![("Content-Type", "text/plain; charset=utf-8".into()), ("Content-Length", text.len().to_string())],
            body: Body::Text(text),
            head_only: false,
        }
    }
}

fn reason(status: u16) -> &'static str {
    match status {
        200 => "OK",
        206 => "Partial Content",
        301 => "Moved Permanently",
        400 => "Bad Request",
        403 => "Forbidden",
        404 => "Not Found",
        405 => "Method Not Allowed",
        416 => "Range Not Satisfiable",
        _ => "Internal Server Error",
    }
}

/// What to send for a request (touches the disk: run it off the async threads).
fn plan(dir: &Path, head: &Head) -> Reply {
    let head_only = head.method == "HEAD";
    if head.method != "GET" && !head_only {
        let mut r = Reply::text(405, "Only GET and HEAD.\n");
        r.headers.push(("Allow", "GET, HEAD".into()));
        return r;
    }
    if head.header("host").is_some_and(|h| !local_host(h)) {
        return Reply::text(403, "Forbidden.\n");
    }
    let mut reply = match route(dir, &head.target) {
        Route::NotFound => Reply::text(404, "Not found.\n"),
        Route::Redirect(to) => {
            let mut r = Reply::text(301, "Moved.\n");
            r.headers.push(("Location", to));
            r
        }
        Route::File(path) => match std::fs::metadata(&path) {
            Err(_) => Reply::text(404, "Not found.\n"),
            Ok(meta) => {
                let size = meta.len();
                let mut headers = vec![("Content-Type", mime(&path).to_string()), ("Accept-Ranges", "bytes".to_string())];
                match head.header("range").and_then(|v| byte_range(v, size)) {
                    Some(Err(())) => {
                        let mut r = Reply::text(416, "Range not satisfiable.\n");
                        r.headers.push(("Content-Range", format!("bytes */{size}")));
                        r
                    }
                    Some(Ok((start, end))) => {
                        headers.push(("Content-Range", format!("bytes {start}-{end}/{size}")));
                        headers.push(("Content-Length", (end - start + 1).to_string()));
                        Reply { status: 206, headers, body: Body::File { path, start, len: end - start + 1 }, head_only: false }
                    }
                    None => {
                        headers.push(("Content-Length", size.to_string()));
                        Reply { status: 200, headers, body: Body::File { path, start: 0, len: size }, head_only: false }
                    }
                }
            }
        },
    };
    reply.head_only = head_only;
    reply
}

/// Reads up to the blank line that ends the request head.
async fn read_head(s: &mut TcpStream) -> io::Result<Option<String>> {
    let mut buf = Vec::with_capacity(1024);
    let mut chunk = [0u8; 2048];
    loop {
        let n = s.read(&mut chunk).await?;
        if n == 0 {
            return Ok(None);
        }
        buf.extend_from_slice(&chunk[..n]);
        if let Some(end) = buf.windows(4).position(|w| w == b"\r\n\r\n") {
            return Ok(Some(String::from_utf8_lossy(&buf[..end + 2]).into_owned()));
        }
        if buf.len() > MAX_HEAD {
            return Ok(None);
        }
    }
}

async fn write_reply(s: &mut TcpStream, reply: Reply) -> io::Result<()> {
    let mut head = format!("HTTP/1.1 {} {}\r\n", reply.status, reason(reply.status));
    for (k, v) in &reply.headers {
        head.push_str(&format!("{k}: {v}\r\n"));
    }
    head.push_str("Cache-Control: no-store\r\nX-Content-Type-Options: nosniff\r\nConnection: close\r\n\r\n");
    s.write_all(head.as_bytes()).await?;
    if !reply.head_only {
        match reply.body {
            Body::Text(t) => s.write_all(t.as_bytes()).await?,
            Body::File { path, start, len } => {
                let mut f = tokio::fs::File::open(&path).await?;
                if start > 0 {
                    f.seek(io::SeekFrom::Start(start)).await?;
                }
                tokio::io::copy(&mut f.take(len), s).await?;
            }
        }
    }
    s.flush().await?;
    s.shutdown().await
}

/// One request per connection (`Connection: close`).
async fn serve_conn(mut s: TcpStream, dir: Arc<PathBuf>) {
    let head = match tokio::time::timeout(HEAD_TIMEOUT, read_head(&mut s)).await {
        Ok(Ok(Some(text))) => parse_head(&text),
        _ => return,
    };
    let reply = match head {
        None => Reply::text(400, "Bad request.\n"),
        Some(head) => {
            let dir = dir.clone();
            tokio::task::spawn_blocking(move || plan(&dir, &head)).await.unwrap_or_else(|_| Reply::text(500, "Error.\n"))
        }
    };
    let _ = write_reply(&mut s, reply).await;
}

/// Starts serving `dir` (canonical) on 127.0.0.1 with a free port. Aborting the task stops the
/// server and every connection it still has open.
pub(crate) async fn start(dir: PathBuf) -> io::Result<(u16, AbortHandle)> {
    let listener = TcpListener::bind(("127.0.0.1", 0)).await?;
    let port = listener.local_addr()?.port();
    let dir = Arc::new(dir);
    let task = tokio::spawn(async move {
        let mut conns = JoinSet::new();
        loop {
            tokio::select! {
                accepted = listener.accept() => match accepted {
                    Ok((s, _)) => {
                        conns.spawn(serve_conn(s, dir.clone()));
                    }
                    // Out of sockets or the like: breathe, then go on.
                    Err(_) => tokio::time::sleep(Duration::from_millis(50)).await,
                },
                Some(_) = conns.join_next(), if !conns.is_empty() => {}
            }
        }
    });
    Ok((port, task.abort_handle()))
}

/* ------------------------------------------------------------ servers --- */

struct Running {
    root: PathBuf,
    dir: PathBuf,
    rel: String,
    url: String,
    task: AbortHandle,
}

/// The static servers that run now.
#[derive(Default)]
pub struct Servers {
    running: Mutex<Vec<Running>>,
}

impl Servers {
    fn find(&self, dir: &Path) -> Option<(String, String)> {
        let mut running = self.running.lock().unwrap();
        running.retain(|r| !r.task.is_finished());
        running.iter().find(|r| workspace::same(&r.dir, dir)).map(|r| (r.url.clone(), r.rel.clone()))
    }

    /// Stops every server of a workspace root.
    fn stop(&self, root: &Path) -> usize {
        let mut running = self.running.lock().unwrap();
        let before = running.len();
        running.retain(|r| {
            let gone = workspace::same(&r.root, root);
            if gone {
                r.task.abort();
            }
            !gone
        });
        before - running.len()
    }

    /// Stops them all (when the app exits).
    pub fn stop_all(&self) {
        for r in self.running.lock().unwrap().drain(..) {
            r.task.abort();
        }
    }
}

#[derive(Debug, Serialize)]
pub struct Served {
    url: String,
    /// The folder served, relative to the root (`""` for the root itself).
    dir: String,
}

/// Serves a workspace folder (or `dir` inside it; by default the first of the root, `public`,
/// `site`, `dist` and `src` that has an `index.html`) and returns its local address. A folder
/// that's already served keeps its server and address.
#[tauri::command]
pub async fn serve_folder(ws: State<'_, Workspaces>, servers: State<'_, Servers>, root: String, dir: Option<String>) -> ApiResult<Served> {
    let root = workspace::open_root(&ws.folders(), &root)?;
    let picked = root.clone();
    let rel = match dir.as_deref().map(str::trim).filter(|d| !d.is_empty() && *d != ".") {
        Some(d) => d.replace('\\', "/").trim_matches('/').to_string(),
        None => tokio::task::spawn_blocking(move || find_site_dir(&picked)).await.map_err(|e| api_err(500, e.to_string()))?.ok_or_else(|| {
            api_err(
                404,
                format!(
                    "There's no index.html in {} (looked in the folder itself and in public/, site/, dist/ and src/).",
                    root.file_name().map_or_else(|| root.display().to_string(), |n| n.to_string_lossy().into_owned())
                ),
            )
        })?,
    };
    let (full, shown) = workspace::resolve(&root, &rel, true)?;
    if !full.is_dir() {
        return Err(api_err(404, format!("{shown} is not a folder in the workspace.")));
    }
    let rel = if shown == "." { String::new() } else { shown };
    if let Some((url, rel)) = servers.find(&full) {
        return Ok(Served { url, dir: rel });
    }
    let (port, task) = start(full.clone()).await.map_err(|e| api_err(500, format!("The file server didn't start: {e}")))?;
    let url = format!("http://localhost:{port}/");
    let mut running = servers.running.lock().unwrap();
    // Two calls at once: the first one in keeps its server.
    if let Some(r) = running.iter().find(|r| workspace::same(&r.dir, &full) && !r.task.is_finished()) {
        task.abort();
        return Ok(Served { url: r.url.clone(), dir: r.rel.clone() });
    }
    running.push(Running { root, dir: full, rel: rel.clone(), url: url.clone(), task });
    Ok(Served { url, dir: rel })
}

/// Stops the file servers of a workspace root. No error when none runs.
#[tauri::command]
pub async fn stop_serving(servers: State<'_, Servers>, root: String) -> ApiResult<usize> {
    let given = dunce::simplified(Path::new(root.trim())).to_path_buf();
    let root = dunce::canonicalize(&given).unwrap_or(given);
    Ok(servers.stop(&root))
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::{
        fs,
        time::{SystemTime, UNIX_EPOCH},
    };

    struct Temp(PathBuf);

    impl Temp {
        fn new(name: &str) -> Self {
            let nanos = SystemTime::now().duration_since(UNIX_EPOCH).unwrap().as_nanos();
            let dir = std::env::temp_dir().join(format!("altair-serve-{name}-{}-{nanos}", std::process::id()));
            fs::create_dir_all(&dir).unwrap();
            Temp(dunce::canonicalize(&dir).unwrap())
        }

        fn file(&self, rel: &str, content: impl AsRef<[u8]>) {
            let path = self.0.join(rel);
            fs::create_dir_all(path.parent().unwrap()).unwrap();
            fs::write(path, content).unwrap();
        }
    }

    impl Drop for Temp {
        fn drop(&mut self) {
            let _ = fs::remove_dir_all(&self.0);
        }
    }

    fn site(name: &str) -> Temp {
        let t = Temp::new(name);
        t.file("site/index.html", "<h1>Home</h1>");
        t.file("site/about/index.html", "<h1>About</h1>");
        t.file("site/contact.html", "<h1>Contact</h1>");
        t.file("site/css/site.css", "body{}");
        t.file("site/a b.txt", "spaced");
        t.file("site/caf\u{e9}.txt", "accent");
        t.file("site/.env", "SECRET=1");
        t.file("site/.git/config", "[core]");
        t.file("site/empty/readme.md", "no index here");
        t.file("secret.txt", "outside the served folder");
        t
    }

    #[test]
    fn decodes_percent_escapes() {
        assert_eq!(percent_decode("/a%20b.txt").as_deref(), Some("/a b.txt"));
        assert_eq!(percent_decode("/caf%C3%A9").as_deref(), Some("/caf\u{e9}"));
        assert_eq!(percent_decode("/plain"), Some("/plain".into()));
        assert_eq!(percent_decode("/bad%zz"), None);
        assert_eq!(percent_decode("/cut%2"), None);
        assert_eq!(percent_decode("/notutf8%FF"), None);
    }

    #[test]
    fn routes_paths_inside_the_folder() {
        let t = site("route");
        let dir = t.0.join("site");
        let file = |rel: &str| Route::File(dir.join(rel));
        assert_eq!(route(&dir, "/"), file("index.html"));
        assert_eq!(route(&dir, "/?v=2#top"), file("index.html"));
        assert_eq!(route(&dir, "/index.html"), file("index.html"));
        assert_eq!(route(&dir, "/about/"), file("about/index.html"));
        assert_eq!(route(&dir, "/about"), Route::Redirect("/about/".into()));
        assert_eq!(route(&dir, "/contact"), file("contact.html"));
        assert_eq!(route(&dir, "/css/site.css?x=1"), file("css/site.css"));
        assert_eq!(route(&dir, "/a%20b.txt"), file("a b.txt"));
        assert_eq!(route(&dir, "/caf%C3%A9.txt"), file("caf\u{e9}.txt"));
        assert_eq!(route(&dir, "//css//site.css"), file("css/site.css"));
    }

    #[test]
    fn refuses_what_the_file_tools_refuse() {
        let t = site("refuse");
        let dir = t.0.join("site");
        for target in [
            "/missing.html",
            "/../secret.txt",
            "/%2e%2e/secret.txt",
            "/css/../../secret.txt",
            "/..%2fsecret.txt",
            "/..%5csecret.txt",
            "/css%5c..%5c..%5csecret.txt",
            "/.env",
            "/.git/config",
            "/%2egit/config",
            "/empty/",
            "/empty",
            "/con",
            "/nul.txt",
            "/COM1",
            "/index.html:stream",
            "/index.html::$DATA",
            "/a%00b",
            "/bad%zz",
            "index.html",
            "http://localhost/index.html",
        ] {
            assert_eq!(route(&dir, target), Route::NotFound, "{target}");
        }
        // An absolute Windows path in the target stays a name below the folder.
        let abs = format!("/{}", t.0.join("secret.txt").display().to_string().replace('\\', "/"));
        assert_eq!(route(&dir, &abs), Route::NotFound);
    }

    #[test]
    fn mime_types_by_extension() {
        for (name, want) in [
            ("a.html", "text/html; charset=utf-8"),
            ("A.HTM", "text/html; charset=utf-8"),
            ("a.css", "text/css; charset=utf-8"),
            ("a.js", "text/javascript; charset=utf-8"),
            ("a.mjs", "text/javascript; charset=utf-8"),
            ("a.json", "application/json; charset=utf-8"),
            ("a.js.map", "application/json; charset=utf-8"),
            ("a.svg", "image/svg+xml"),
            ("a.png", "image/png"),
            ("a.jpg", "image/jpeg"),
            ("a.jpeg", "image/jpeg"),
            ("a.gif", "image/gif"),
            ("a.webp", "image/webp"),
            ("a.avif", "image/avif"),
            ("a.ico", "image/x-icon"),
            ("a.woff", "font/woff"),
            ("a.woff2", "font/woff2"),
            ("a.ttf", "font/ttf"),
            ("a.txt", "text/plain; charset=utf-8"),
            ("a.mp4", "video/mp4"),
            ("a.webm", "video/webm"),
            ("a.mp3", "audio/mpeg"),
            ("a.wav", "audio/wav"),
            ("a.bin", "application/octet-stream"),
            ("noext", "application/octet-stream"),
        ] {
            assert_eq!(mime(Path::new(name)), want, "{name}");
        }
    }

    #[test]
    fn finds_the_folder_with_the_index() {
        let t = Temp::new("find");
        assert_eq!(find_site_dir(&t.0), None);
        t.file("src/index.html", "x");
        assert_eq!(find_site_dir(&t.0).as_deref(), Some("src"));
        t.file("site/index.html", "x");
        assert_eq!(find_site_dir(&t.0).as_deref(), Some("site"));
        t.file("index.html", "x");
        assert_eq!(find_site_dir(&t.0).as_deref(), Some(""));
    }

    #[test]
    fn ranges_and_hosts() {
        assert_eq!(byte_range("bytes=0-3", 10), Some(Ok((0, 3))));
        assert_eq!(byte_range("bytes=5-", 10), Some(Ok((5, 9))));
        assert_eq!(byte_range("bytes=-4", 10), Some(Ok((6, 9))));
        assert_eq!(byte_range("bytes=8-100", 10), Some(Ok((8, 9))));
        assert_eq!(byte_range("bytes=10-", 10), Some(Err(())));
        assert_eq!(byte_range("bytes=0-1,4-5", 10), None);
        assert_eq!(byte_range("items=0-1", 10), None);
        for ok in ["localhost:4000", "127.0.0.1:80", "[::1]:3000", "LOCALHOST", "app.localhost:5000"] {
            assert!(local_host(ok), "{ok}");
        }
        for bad in ["evil.example:4000", "localhost.evil.example", "10.0.0.2:80", "[::2]:80"] {
            assert!(!local_host(bad), "{bad}");
        }
    }

    /// Sends one raw request and returns (status, head, body).
    async fn ask(port: u16, request: &str) -> (u16, String, Vec<u8>) {
        let mut s = TcpStream::connect(("127.0.0.1", port)).await.unwrap();
        s.write_all(request.as_bytes()).await.unwrap();
        let mut raw = Vec::new();
        s.read_to_end(&mut raw).await.unwrap();
        let end = raw.windows(4).position(|w| w == b"\r\n\r\n").expect("a head");
        let head = String::from_utf8_lossy(&raw[..end]).into_owned();
        let status = head.split(' ').nth(1).unwrap().parse().unwrap();
        (status, head, raw[end + 4..].to_vec())
    }

    fn get(path: &str) -> String {
        format!("GET {path} HTTP/1.1\r\nHost: localhost\r\nUser-Agent: test\r\n\r\n")
    }

    #[tokio::test]
    async fn serves_over_http() {
        let t = site("http");
        let (port, task) = start(t.0.join("site")).await.unwrap();

        let (status, head, body) = ask(port, &get("/")).await;
        assert_eq!(status, 200, "{head}");
        assert_eq!(body, b"<h1>Home</h1>");
        assert!(head.contains("Content-Type: text/html; charset=utf-8"), "{head}");
        assert!(head.contains("Cache-Control: no-store"), "{head}");
        assert!(head.contains("Content-Length: 13"), "{head}");

        let (status, head, body) = ask(port, "HEAD /css/site.css HTTP/1.1\r\nHost: 127.0.0.1\r\n\r\n").await;
        assert_eq!(status, 200);
        assert!(head.contains("Content-Type: text/css") && head.contains("Content-Length: 6"), "{head}");
        assert!(body.is_empty());

        let (status, _, body) = ask(port, &get("/a%20b.txt")).await;
        assert_eq!((status, body.as_slice()), (200, b"spaced".as_slice()));

        let (status, head, _) = ask(port, &get("/about")).await;
        assert_eq!(status, 301);
        assert!(head.contains("Location: /about/"), "{head}");

        for path in ["/missing", "/../secret.txt", "/.env", "/.git/config", "/empty/"] {
            let (status, _, body) = ask(port, &get(path)).await;
            assert_eq!(status, 404, "{path}");
            assert!(!String::from_utf8_lossy(&body).contains("SECRET"), "{path}");
        }

        let (status, head, body) = ask(port, "GET /index.html HTTP/1.1\r\nHost: localhost\r\nRange: bytes=4-8\r\n\r\n").await;
        assert_eq!(status, 206, "{head}");
        assert_eq!(body, b"Home<");
        assert!(head.contains("Content-Range: bytes 4-8/13"), "{head}");

        let (status, head, _) = ask(port, "POST / HTTP/1.1\r\nHost: localhost\r\nContent-Length: 0\r\n\r\n").await;
        assert_eq!(status, 405);
        assert!(head.contains("Allow: GET, HEAD"));

        let (status, _, _) = ask(port, "GET / HTTP/1.1\r\nHost: rebound.example:80\r\n\r\n").await;
        assert_eq!(status, 403);

        let (status, _, _) = ask(port, "nonsense\r\n\r\n").await;
        assert_eq!(status, 400);

        // Stopped: the port no longer answers.
        task.abort();
        tokio::time::sleep(Duration::from_millis(100)).await;
        assert!(TcpStream::connect(("127.0.0.1", port)).await.is_err());
    }
}

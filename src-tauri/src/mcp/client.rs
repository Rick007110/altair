//! One connection to an MCP server: a local process spoken to over stdin/stdout, or a remote
//! server over Streamable HTTP. Requests, notifications, the server's own requests (`ping`)
//! and its notifications (`tools/list_changed`, log messages).

use std::{
    collections::HashMap,
    ffi::OsString,
    path::{Path, PathBuf},
    process::Stdio as PipeMode,
    sync::{
        Arc, Mutex, Weak,
        atomic::{AtomicI64, Ordering},
    },
    time::Duration,
};

use futures_util::StreamExt;
use serde_json::{Value, json};
use tokio::{
    io::{AsyncRead, AsyncReadExt, AsyncWriteExt},
    process::{Child, ChildStdin, Command},
    sync::oneshot,
};

use super::rpc::{self, Incoming, Lines, RpcError, Sse};

const CREATE_NO_WINDOW: u32 = 0x0800_0000;

/// Said when a server asks to sign in with OAuth, which Altair doesn't do.
pub const SIGN_IN: &str = "This server needs a sign-in; Altair supports servers with a token/header.";

/// Why a request failed.
#[derive(Clone, Debug, PartialEq)]
pub enum Failure {
    /// No answer within this many seconds.
    Timeout(u64),
    /// The remote server forgot our session (HTTP 404): connect again.
    SessionGone,
    /// The server answered with a JSON-RPC error.
    Rpc(RpcError),
    Other(String),
}

impl std::fmt::Display for Failure {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            Failure::Timeout(s) => write!(f, "The server didn't answer within {s} s."),
            Failure::SessionGone => write!(f, "The server ended the session."),
            Failure::Rpc(e) => write!(f, "The server answered with an error: {} ({})", e.message, e.code),
            Failure::Other(m) => f.write_str(m),
        }
    }
}

/// What a connection tells its owner.
#[derive(Clone, Debug, PartialEq)]
pub enum Event {
    ToolsChanged,
    /// A line for the server's log (stderr, log notifications, lines that weren't JSON).
    Log(String),
    /// The connection is gone (the process exited); no request will be answered.
    Closed(String),
}

pub type OnEvent = Arc<dyn Fn(Event) + Send + Sync>;

/// How to start a local server.
pub struct StdioSpec {
    pub command: String,
    pub args: Vec<String>,
    pub cwd: Option<PathBuf>,
    pub env: Vec<(String, String)>,
}

/// Where a remote server is.
pub struct HttpSpec {
    pub url: String,
    pub headers: Vec<(String, String)>,
}

struct StdioConn {
    stdin: tokio::sync::Mutex<Option<ChildStdin>>,
    /// Sending (or dropping) it kills the process tree.
    kill: Mutex<Option<oneshot::Sender<()>>>,
}

struct HttpConn {
    http: reqwest::Client,
    url: String,
    headers: Vec<(String, String)>,
    session: Mutex<Option<String>>,
}

enum Transport {
    Stdio(StdioConn),
    Http(HttpConn),
}

type Pending = oneshot::Sender<Result<Value, RpcError>>;

pub struct Client {
    next: AtomicI64,
    /// Requests waiting for their answer (stdio; HTTP answers come in the POST's own response).
    pending: Mutex<HashMap<i64, Pending>>,
    on_event: OnEvent,
    transport: Transport,
    /// The protocol version agreed in `initialize` (sent as a header over HTTP).
    protocol: Mutex<Option<String>>,
    /// Why the connection ended, once it did.
    closed: Mutex<Option<String>>,
}

/* ---------------------------------------------------------- programs --- */

/// Finds a bare command (`npx`, `uvx`, `node`) on PATH the way a shell would, trying PATHEXT's
/// extensions, so `npx` finds `npx.cmd`. A path is taken relative to `cwd`.
pub fn resolve_program(command: &str, cwd: Option<&Path>, path: Option<OsString>) -> PathBuf {
    let exts: Vec<String> = std::env::var("PATHEXT")
        .unwrap_or_else(|_| ".COM;.EXE;.BAT;.CMD".into())
        .split(';')
        .filter(|e| !e.is_empty())
        .map(|e| e.to_ascii_lowercase())
        .collect();
    let candidates = |base: PathBuf| -> Vec<PathBuf> {
        if base.extension().is_some() {
            vec![base]
        } else {
            let mut with_ext: Vec<PathBuf> = exts.iter().map(|e| PathBuf::from(format!("{}{e}", base.display()))).collect();
            with_ext.push(base);
            with_ext
        }
    };
    let p = Path::new(command);
    if p.components().count() > 1 || p.is_absolute() {
        let base = match cwd {
            Some(dir) if p.is_relative() => dir.join(p),
            _ => p.to_path_buf(),
        };
        return candidates(base.clone()).into_iter().find(|c| c.is_file()).unwrap_or(base);
    }
    let path = path.or_else(|| std::env::var_os("PATH")).unwrap_or_default();
    for dir in std::env::split_paths(&path) {
        if let Some(found) = candidates(dir.join(command)).into_iter().find(|c| c.is_file()) {
            return found;
        }
    }
    PathBuf::from(command)
}

/* ------------------------------------------------------------ client --- */

impl Client {
    fn new(transport: Transport, on_event: OnEvent) -> Arc<Client> {
        Arc::new(Client {
            next: AtomicI64::new(1),
            pending: Mutex::default(),
            on_event,
            transport,
            protocol: Mutex::default(),
            closed: Mutex::default(),
        })
    }

    /// Starts a local server with no window. `adopt` gets the process first (to put it in the
    /// app's Job Object). The process and everything it starts die when the client is dropped.
    pub fn stdio(spec: StdioSpec, on_event: OnEvent, adopt: impl FnOnce(&Child)) -> Result<Arc<Client>, String> {
        let path = spec.env.iter().find(|(k, _)| k.eq_ignore_ascii_case("PATH")).map(|(_, v)| OsString::from(v));
        let program = resolve_program(&spec.command, spec.cwd.as_deref(), path);
        let mut cmd = Command::new(&program);
        cmd.args(&spec.args)
            .envs(spec.env.iter().map(|(k, v)| (k.as_str(), v.as_str())))
            .stdin(PipeMode::piped())
            .stdout(PipeMode::piped())
            .stderr(PipeMode::piped())
            .creation_flags(CREATE_NO_WINDOW)
            .kill_on_drop(true);
        if let Some(dir) = &spec.cwd {
            if !dir.is_dir() {
                return Err(format!("The working folder doesn't exist: {}", dir.display()));
            }
            cmd.current_dir(dir);
        }
        let mut child = cmd.spawn().map_err(|e| {
            if e.kind() == std::io::ErrorKind::NotFound {
                format!("Couldn't find \"{}\". Is it installed and on PATH?", spec.command)
            } else {
                format!("Couldn't start \"{}\": {e}", spec.command)
            }
        })?;
        adopt(&child);
        let pid = child.id();
        let (stdin, stdout, stderr) = (child.stdin.take(), child.stdout.take(), child.stderr.take());
        let (kill_tx, kill_rx) = oneshot::channel();
        let client = Client::new(
            Transport::Stdio(StdioConn { stdin: tokio::sync::Mutex::new(stdin), kill: Mutex::new(Some(kill_tx)) }),
            on_event.clone(),
        );
        (client.on_event)(Event::Log(format!("[altair] Started {} (process {})", program.display(), pid.unwrap_or_default())));
        let weak = Arc::downgrade(&client);
        let mut readers = Vec::new();
        if let Some(out) = stdout {
            readers.push(tokio::spawn(read_stdout(out, weak.clone())));
        }
        if let Some(err) = stderr {
            readers.push(tokio::spawn(read_lines(err, on_event)));
        }
        tokio::spawn(wait_exit(child, pid, kill_rx, readers, weak));
        Ok(client)
    }

    /// A remote server. Nothing is sent until the first request.
    pub fn http(spec: HttpSpec, on_event: OnEvent) -> Result<Arc<Client>, String> {
        let url = reqwest::Url::parse(spec.url.trim()).map_err(|_| format!("Not a valid address: {}", spec.url))?;
        if !matches!(url.scheme(), "http" | "https") {
            return Err("The address must start with http:// or https://".into());
        }
        let http = reqwest::Client::builder()
            .connect_timeout(Duration::from_secs(15))
            .user_agent(concat!("Altair/", env!("CARGO_PKG_VERSION"), " (MCP client)"))
            .build()
            .map_err(|e| e.to_string())?;
        Ok(Client::new(Transport::Http(HttpConn { http, url: url.to_string(), headers: spec.headers, session: Mutex::default() }), on_event))
    }

    pub fn next_id(&self) -> i64 {
        self.next.fetch_add(1, Ordering::Relaxed)
    }

    pub fn set_protocol(&self, version: &str) {
        *self.protocol.lock().unwrap() = Some(version.to_string());
    }

    pub fn closed(&self) -> Option<String> {
        self.closed.lock().unwrap().clone()
    }

    /// Sends a request and waits (up to `limit`) for its answer.
    pub async fn request(self: &Arc<Self>, method: &str, params: Option<Value>, limit: Duration) -> Result<Value, Failure> {
        let id = self.next_id();
        self.request_with_id(id, method, params, limit).await
    }

    /// Like [`Client::request`] with an id picked beforehand (so the call can be cancelled by it).
    pub async fn request_with_id(self: &Arc<Self>, id: i64, method: &str, params: Option<Value>, limit: Duration) -> Result<Value, Failure> {
        if let Some(why) = self.closed() {
            return Err(Failure::Other(why));
        }
        let msg = rpc::request(id, method, params);
        let secs = limit.as_secs().max(1);
        match &self.transport {
            Transport::Stdio(_) => {
                let (tx, rx) = oneshot::channel();
                self.pending.lock().unwrap().insert(id, tx);
                if let Err(e) = self.write(&msg).await {
                    self.forget(id);
                    // A process that just exited: say that rather than "the pipe is closed".
                    for _ in 0..40 {
                        if let Some(why) = self.closed() {
                            return Err(Failure::Other(why));
                        }
                        tokio::time::sleep(Duration::from_millis(50)).await;
                    }
                    return Err(Failure::Other(e));
                }
                match tokio::time::timeout(limit, rx).await {
                    Ok(Ok(Ok(v))) => Ok(v),
                    Ok(Ok(Err(e))) => Err(Failure::Rpc(e)),
                    Ok(Err(_)) => Err(Failure::Other(self.closed().unwrap_or_else(|| "The server stopped.".into()))),
                    Err(_) => {
                        self.forget(id);
                        Err(Failure::Timeout(secs))
                    }
                }
            }
            Transport::Http(h) => match tokio::time::timeout(limit, self.exchange(h, &msg, Some(id), method == "initialize")).await {
                Ok(Ok(Some(v))) => Ok(v),
                Ok(Ok(None)) => Err(Failure::Other("The server sent no answer.".into())),
                Ok(Err(e)) => Err(e),
                Err(_) => Err(Failure::Timeout(secs)),
            },
        }
    }

    /// Sends a notification (or an answer to the server) without waiting for anything back.
    pub async fn notify(self: &Arc<Self>, method: &str, params: Option<Value>) -> Result<(), Failure> {
        self.send_one_way(rpc::notification(method, params)).await
    }

    async fn send_one_way(self: &Arc<Self>, msg: Value) -> Result<(), Failure> {
        match &self.transport {
            Transport::Stdio(_) => self.write(&msg).await.map_err(Failure::Other),
            Transport::Http(h) => tokio::time::timeout(Duration::from_secs(15), self.exchange(h, &msg, None, false))
                .await
                .map_err(|_| Failure::Timeout(15))?
                .map(|_| ()),
        }
    }

    /// Stops waiting for a request (it was cancelled or timed out).
    pub fn forget(&self, id: i64) {
        self.pending.lock().unwrap().remove(&id);
    }

    /// Tells the server to stop working on a request, and stops waiting for it.
    pub async fn cancel(self: &Arc<Self>, id: i64, reason: &str) {
        self.forget(id);
        let _ = self.notify("notifications/cancelled", Some(json!({ "requestId": id, "reason": reason }))).await;
    }

    /// Ends the connection: kills a local server's process tree, ends a remote session.
    pub async fn shutdown(self: &Arc<Self>) {
        self.close("Stopped.".into());
        match &self.transport {
            Transport::Stdio(s) => {
                // Closing stdin first lets a well-behaved server exit by itself.
                s.stdin.lock().await.take();
                if let Some(kill) = s.kill.lock().unwrap().take() {
                    let _ = kill.send(());
                }
            }
            Transport::Http(h) => {
                let session = h.session.lock().unwrap().clone();
                if let Some(session) = session {
                    let req = h.http.delete(&h.url).header("mcp-session-id", session);
                    let req = h.headers.iter().fold(req, |r, (k, v)| r.header(k.as_str(), v.as_str()));
                    let _ = tokio::time::timeout(Duration::from_secs(3), req.send()).await;
                }
            }
        }
    }

    /// Marks the connection gone and fails every request still waiting.
    fn close(&self, why: String) {
        {
            let mut closed = self.closed.lock().unwrap();
            if closed.is_some() {
                return;
            }
            *closed = Some(why.clone());
        }
        self.pending.lock().unwrap().clear();
        (self.on_event)(Event::Closed(why));
    }

    async fn write(&self, msg: &Value) -> Result<(), String> {
        let Transport::Stdio(s) = &self.transport else { return Err("Not a local server.".into()) };
        let mut stdin = s.stdin.lock().await;
        let pipe = stdin.as_mut().ok_or_else(|| self.closed().unwrap_or_else(|| "The server stopped.".into()))?;
        let bytes = rpc::frame(msg);
        pipe.write_all(&bytes).await.map_err(|e| format!("Couldn't write to the server: {e}"))?;
        pipe.flush().await.map_err(|e| format!("Couldn't write to the server: {e}"))
    }

    /// Something the server sent: an answer, a request (answered right away) or a notification.
    fn handle(self: &Arc<Self>, msg: Incoming) {
        match msg {
            Incoming::Response { id, result } => {
                if let Some(tx) = id.and_then(|id| self.pending.lock().unwrap().remove(&id)) {
                    let _ = tx.send(result);
                }
            }
            Incoming::Request { id, method, .. } => {
                // We offer no client features (roots, sampling, elicitation): only ping is answered.
                let reply = if method == "ping" { rpc::response(id, json!({})) } else { rpc::error_response(id, -32601, "Method not found") };
                let me = self.clone();
                tokio::spawn(async move {
                    let _ = me.send_one_way(reply).await;
                });
            }
            Incoming::Notification { method, params } => match method.as_str() {
                "notifications/tools/list_changed" => (self.on_event)(Event::ToolsChanged),
                "notifications/message" => {
                    let level = params.get("level").and_then(Value::as_str).unwrap_or("info");
                    let data = params.get("data").map(|d| d.as_str().map_or_else(|| d.to_string(), str::to_string)).unwrap_or_default();
                    (self.on_event)(Event::Log(format!("[{level}] {data}")));
                }
                _ => {}
            },
        }
    }

    fn receive_line(self: &Arc<Self>, line: &str) {
        let line = line.trim();
        if line.is_empty() {
            return;
        }
        match serde_json::from_str::<Value>(line) {
            Ok(v) => classify_into(self, v),
            Err(_) => (self.on_event)(Event::Log(format!("[stdout] {}", line.chars().take(2000).collect::<String>()))),
        }
    }

    /// One HTTP POST: the answer comes back as JSON or as an event stream (which may carry the
    /// server's own requests and notifications before the answer).
    async fn exchange(self: &Arc<Self>, h: &HttpConn, msg: &Value, id: Option<i64>, init: bool) -> Result<Option<Value>, Failure> {
        let mut req = h
            .http
            .post(&h.url)
            .header(reqwest::header::CONTENT_TYPE, "application/json")
            .header(reqwest::header::ACCEPT, "application/json, text/event-stream");
        for (k, v) in &h.headers {
            req = req.header(k.as_str(), v.as_str());
        }
        let session = h.session.lock().unwrap().clone();
        if let Some(s) = &session {
            req = req.header("mcp-session-id", s.as_str());
        }
        let protocol = self.protocol.lock().unwrap().clone();
        if let Some(p) = protocol {
            req = req.header("mcp-protocol-version", p);
        }
        let host = reqwest::Url::parse(&h.url).ok().and_then(|u| u.host_str().map(str::to_string)).unwrap_or_default();
        let resp = req.body(serde_json::to_vec(msg).unwrap_or_default()).send().await.map_err(|e| {
            Failure::Other(if e.is_connect() { format!("Couldn't connect to {host}.") } else { format!("Couldn't reach {host}: {e}") })
        })?;
        let status = resp.status();
        if init && let Some(s) = resp.headers().get("mcp-session-id").and_then(|v| v.to_str().ok()) {
            *h.session.lock().unwrap() = Some(s.to_string());
        }
        if !status.is_success() {
            let wants_sign_in = resp.headers().contains_key(reqwest::header::WWW_AUTHENTICATE);
            let body = resp.text().await.unwrap_or_default();
            let said: String = rpc_message(&body).unwrap_or(body).chars().take(300).collect();
            return Err(match status.as_u16() {
                401 if wants_sign_in => Failure::Other(SIGN_IN.into()),
                401 => Failure::Other("The server refused the request (401 Unauthorized). Check the token or header.".into()),
                404 if session.is_some() && !init => Failure::SessionGone,
                code => Failure::Other(format!(
                    "The server answered {code} {}{}",
                    status.canonical_reason().unwrap_or(""),
                    if said.trim().is_empty() { String::new() } else { format!(": {}", said.trim()) }
                )),
            });
        }
        let Some(id) = id else { return Ok(None) };
        let is_sse = resp
            .headers()
            .get(reqwest::header::CONTENT_TYPE)
            .and_then(|v| v.to_str().ok())
            .is_some_and(|t| t.to_ascii_lowercase().starts_with("text/event-stream"));
        if !is_sse {
            let bytes = resp.bytes().await.map_err(|e| Failure::Other(format!("Couldn't read the answer: {e}")))?;
            let v: Value = serde_json::from_slice(&bytes).map_err(|_| Failure::Other("The server's answer wasn't JSON.".into()))?;
            return match self.pick(rpc::classify(v), id) {
                Some(r) => r.map(Some),
                None => Err(Failure::Other("The server's answer didn't answer this request.".into())),
            };
        }
        let mut stream = resp.bytes_stream();
        let mut sse = Sse::default();
        while let Some(chunk) = stream.next().await {
            let chunk = chunk.map_err(|e| Failure::Other(format!("The event stream broke off: {e}")))?;
            for ev in sse.push(&chunk) {
                if let Some(found) = self.pick_event(&ev.data, id) {
                    return found.map(Some);
                }
            }
        }
        if let Some(found) = sse.finish().and_then(|ev| self.pick_event(&ev.data, id)) {
            return found.map(Some);
        }
        Err(Failure::Other("The server closed the stream without answering.".into()))
    }

    fn pick_event(self: &Arc<Self>, data: &str, id: i64) -> Option<Result<Value, Failure>> {
        let v: Value = serde_json::from_str(data).ok()?;
        self.pick(rpc::classify(v), id)
    }

    /// The answer to `id` among `msgs`; everything else is handled as it would be on stdio.
    fn pick(self: &Arc<Self>, msgs: Vec<Incoming>, id: i64) -> Option<Result<Value, Failure>> {
        let mut found = None;
        for m in msgs {
            match m {
                Incoming::Response { id: Some(got), result } if got == id && found.is_none() => found = Some(result.map_err(Failure::Rpc)),
                other => self.handle(other),
            }
        }
        found
    }
}

fn classify_into(client: &Arc<Client>, v: Value) {
    for m in rpc::classify(v) {
        client.handle(m);
    }
}

/// The `error.message` of a JSON-RPC error body, if that's what it is.
fn rpc_message(body: &str) -> Option<String> {
    let v: Value = serde_json::from_str(body).ok()?;
    v.get("error")?.get("message")?.as_str().map(str::to_string)
}

async fn read_stdout(mut out: impl AsyncRead + Unpin, client: Weak<Client>) {
    let mut lines = Lines::default();
    let mut buf = vec![0u8; 16 * 1024];
    loop {
        let n = match out.read(&mut buf).await {
            Ok(0) | Err(_) => break,
            Ok(n) => n,
        };
        let got = lines.push(&buf[..n]);
        let Some(c) = client.upgrade() else { return };
        for line in got {
            c.receive_line(&line);
        }
    }
    if let (Some(rest), Some(c)) = (lines.finish(), client.upgrade()) {
        c.receive_line(&rest);
    }
}

/// stderr, line by line, into the log.
async fn read_lines(mut pipe: impl AsyncRead + Unpin, on_event: OnEvent) {
    let mut lines = Lines::default();
    let mut buf = vec![0u8; 8 * 1024];
    loop {
        let n = match pipe.read(&mut buf).await {
            Ok(0) | Err(_) => break,
            Ok(n) => n,
        };
        for line in lines.push(&buf[..n]) {
            on_event(Event::Log(line));
        }
    }
    if let Some(rest) = lines.finish() {
        on_event(Event::Log(rest));
    }
}

/// Waits for the process to exit, or kills its whole tree when asked (or when the client is gone).
async fn wait_exit(mut child: Child, pid: Option<u32>, kill: oneshot::Receiver<()>, readers: Vec<tokio::task::JoinHandle<()>>, client: Weak<Client>) {
    let status = tokio::select! {
        s = child.wait() => {
            // What it wrote last (often why it quit) reaches the log first. A child process that
            // kept the pipes open doesn't hold this up for long.
            let _ = tokio::time::timeout(Duration::from_secs(2), futures_util::future::join_all(readers)).await;
            s.ok()
        }
        _ = kill => {
            if let Some(pid) = pid {
                crate::commands::kill_pid_tree(pid).await;
            }
            let _ = child.kill().await;
            child.wait().await.ok()
        }
    };
    let why = match status.and_then(|s| s.code()) {
        Some(code) => format!("The server stopped (exit code {code})."),
        None => "The server stopped.".into(),
    };
    if let Some(c) = client.upgrade() {
        (c.on_event)(Event::Log(format!("[altair] {why}")));
        c.close(why);
    }
}

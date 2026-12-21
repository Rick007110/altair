//! MCP servers (docs/CONTRACT-mcp.md): the user's list (`mcp.json` in the config folder, no
//! secrets), secret header and environment values (Windows Credential Manager), one live
//! connection per enabled server, and the Tauri commands the UI uses. The UI offers the tools to
//! the model and asks the user; Rust only connects, lists and calls.

pub mod client;
pub mod convert;
pub mod rpc;

use std::{
    collections::{HashMap, HashSet},
    path::PathBuf,
    sync::{Arc, Mutex, OnceLock, Weak},
    time::Duration,
};

use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use tauri::{AppHandle, Emitter, Manager, State};
use tokio::sync::oneshot;

use crate::{ApiResult, api_err};
use client::{Client, Event, Failure, HttpSpec, OnEvent, StdioSpec};
use convert::{CallOutput, RESULT_CAP, clean_schema, tool_names};

/// The version we ask for; a server may answer with another one, which we then use.
pub const PROTOCOL: &str = "2025-06-18";
const INIT_TIMEOUT: u64 = 30;
const CALL_TIMEOUT: u64 = 120;
const LIST_TIMEOUT: Duration = Duration::from_secs(30);
const LOG_CAP: usize = 128 * 1024;
const VAULT: &str = "Altair (MCP server secret)";
/// Event for the UI: something changed, read `mcp_servers` again.
const CHANGED: &str = "mcp://changed";

/* ------------------------------------------------------------- config --- */

#[derive(Clone, Copy, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum Kind {
    Stdio,
    Http,
}

/// An environment variable or a header. A secret's value lives in Credential Manager; on disk and
/// in the webview it is always empty.
#[derive(Clone, Debug, Default, PartialEq, Serialize, Deserialize)]
pub struct Var {
    pub name: String,
    #[serde(default)]
    pub value: String,
    #[serde(default)]
    pub secret: bool,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ServerConfig {
    pub id: String,
    pub name: String,
    #[serde(default = "yes")]
    pub enabled: bool,
    pub kind: Kind,
    #[serde(default)]
    pub command: String,
    #[serde(default)]
    pub args: Vec<String>,
    #[serde(default)]
    pub cwd: Option<String>,
    #[serde(default)]
    pub env: Vec<Var>,
    #[serde(default)]
    pub url: String,
    #[serde(default)]
    pub headers: Vec<Var>,
    /// Tools (by the server's own name) the user switched off.
    #[serde(default)]
    pub tools_off: Vec<String>,
    /// Every tool of this server runs without asking.
    #[serde(default)]
    pub always_allow: bool,
    /// Seconds.
    #[serde(default)]
    pub init_timeout: Option<u64>,
    #[serde(default)]
    pub call_timeout: Option<u64>,
}

fn yes() -> bool {
    true
}

#[derive(Default, Serialize, Deserialize)]
struct ConfigFile {
    #[serde(default)]
    servers: Vec<ServerConfig>,
}

/// What the UI sends to add or change a server. A secret with an empty value keeps the saved one.
#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ServerInput {
    #[serde(default)]
    pub id: Option<String>,
    pub name: String,
    pub kind: Kind,
    #[serde(default)]
    pub enabled: Option<bool>,
    #[serde(default)]
    pub command: String,
    #[serde(default)]
    pub args: Vec<String>,
    #[serde(default)]
    pub cwd: Option<String>,
    #[serde(default)]
    pub env: Vec<Var>,
    #[serde(default)]
    pub url: String,
    #[serde(default)]
    pub headers: Vec<Var>,
    #[serde(default)]
    pub init_timeout: Option<u64>,
    #[serde(default)]
    pub call_timeout: Option<u64>,
}

/* ------------------------------------------------------------ secrets --- */

fn vault(id: &str, kind: &str, name: &str) -> Option<keyring_core::Entry> {
    keyring_core::Entry::new(VAULT, &format!("{id}/{kind}/{name}")).ok()
}

fn read_secret(id: &str, kind: &str, name: &str) -> Option<String> {
    vault(id, kind, name)?.get_password().ok()
}

fn delete_secret(id: &str, kind: &str, name: &str) {
    if let Some(e) = vault(id, kind, name) {
        let _ = e.delete_credential();
    }
}

/// The values to use: plain ones as they are, secrets from the vault (empty if missing).
fn resolve(id: &str, kind: &str, vars: &[Var]) -> Vec<(String, String)> {
    vars.iter()
        .filter(|v| !v.name.trim().is_empty())
        .map(|v| (v.name.trim().to_string(), if v.secret { read_secret(id, kind, v.name.trim()).unwrap_or_default() } else { v.value.clone() }))
        .collect()
}

/* --------------------------------------------------------------- views --- */

#[derive(Clone, Debug, PartialEq, Serialize)]
#[serde(tag = "state", rename_all = "lowercase")]
pub enum Status {
    Off,
    Starting,
    Connected,
    Error { message: String },
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct VarView {
    name: String,
    /// Empty for a secret.
    value: String,
    secret: bool,
    /// A secret whose value is in Credential Manager.
    saved: bool,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ToolView {
    /// The model's name for it (`mcp__server__tool`).
    name: String,
    /// The server's name for it.
    tool: String,
    title: Option<String>,
    description: String,
    /// Cleaned for every provider.
    schema: Value,
    read_only: bool,
    enabled: bool,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ServerView {
    id: String,
    name: String,
    enabled: bool,
    kind: Kind,
    command: String,
    args: Vec<String>,
    cwd: Option<String>,
    env: Vec<VarView>,
    url: String,
    headers: Vec<VarView>,
    always_allow: bool,
    init_timeout: u64,
    call_timeout: u64,
    status: Status,
    tools: Vec<ToolView>,
    /// `serverInfo` from `initialize`.
    server_name: Option<String>,
    server_version: Option<String>,
    protocol: Option<String>,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CallResult {
    #[serde(flatten)]
    output: CallOutput,
    server: String,
}

#[derive(Serialize)]
pub struct ImportResult {
    added: Vec<String>,
    /// "name: why".
    skipped: Vec<String>,
}

/* ------------------------------------------------------------- runtime --- */

/// The last [`LOG_CAP`] bytes a server wrote to stderr, plus Altair's own notes.
#[derive(Default)]
struct Log {
    text: String,
}

impl Log {
    fn push(&mut self, line: &str) {
        self.text.push_str(line.trim_end());
        self.text.push('\n');
        if self.text.len() > LOG_CAP {
            let mut cut = self.text.len() - LOG_CAP;
            while !self.text.is_char_boundary(cut) {
                cut += 1;
            }
            let cut = self.text[cut..].find('\n').map_or(cut, |i| cut + i + 1);
            self.text.drain(..cut);
        }
    }

    /// The last line the server itself wrote (not one of Altair's notes).
    fn last_server_line(&self) -> Option<String> {
        self.text.lines().rev().find(|l| !l.starts_with("[altair]") && !l.trim().is_empty()).map(|l| l.chars().take(240).collect())
    }
}

/// One start of one server. A restart makes a new one; late news from an old one is ignored.
struct Run {
    status: Mutex<Status>,
    client: Mutex<Option<Arc<Client>>>,
    /// `tools/list` as the server sent it.
    tools: Mutex<Vec<Value>>,
    info: Mutex<(Option<String>, Option<String>, Option<String>)>,
}

impl Run {
    fn new(status: Status) -> Arc<Run> {
        Arc::new(Run { status: Mutex::new(status), client: Mutex::default(), tools: Mutex::default(), info: Mutex::default() })
    }

    async fn shutdown(&self) {
        let client = self.client.lock().unwrap().take();
        if let Some(c) = client {
            c.shutdown().await;
        }
    }
}

#[derive(Default)]
struct Inner {
    configs: Mutex<Vec<ServerConfig>>,
    path: Mutex<Option<PathBuf>>,
    runs: Mutex<HashMap<String, Arc<Run>>>,
    logs: Mutex<HashMap<String, Arc<Mutex<Log>>>>,
    /// Tool calls in flight, by the UI's call id: send to stop one.
    calls: Mutex<HashMap<String, oneshot::Sender<()>>>,
    app: OnceLock<AppHandle>,
}

#[derive(Clone, Default)]
pub struct Mcp(Arc<Inner>);

impl Mcp {
    /// Reads the saved servers (once, at startup).
    pub fn load(&self, app: AppHandle, path: PathBuf) {
        let _ = self.0.app.set(app);
        if let Some(file) = std::fs::read_to_string(&path).ok().and_then(|t| serde_json::from_str::<ConfigFile>(&t).ok()) {
            *self.0.configs.lock().unwrap() = file.servers;
        }
        *self.0.path.lock().unwrap() = Some(path);
    }

    /// Starts every enabled server. Call from inside the async runtime.
    pub fn start_all(&self) {
        let ids: Vec<String> = self.0.configs.lock().unwrap().iter().filter(|c| c.enabled).map(|c| c.id.clone()).collect();
        for id in ids {
            self.start(&id);
        }
    }

    fn save(&self) -> ApiResult<()> {
        let Some(path) = self.0.path.lock().unwrap().clone() else { return Ok(()) };
        let file = ConfigFile { servers: self.0.configs.lock().unwrap().clone() };
        let text = serde_json::to_string_pretty(&file).map_err(|e| api_err(500, e.to_string()))?;
        if let Some(dir) = path.parent() {
            let _ = std::fs::create_dir_all(dir);
        }
        std::fs::write(&path, text).map_err(|e| api_err(500, format!("Could not save the MCP servers: {e}")))
    }

    fn emit(&self) {
        if let Some(app) = self.0.app.get() {
            let _ = app.emit_to("main", CHANGED, ());
        }
    }

    fn config(&self, id: &str) -> Option<ServerConfig> {
        self.0.configs.lock().unwrap().iter().find(|c| c.id == id).cloned()
    }

    fn log(&self, id: &str) -> Arc<Mutex<Log>> {
        self.0.logs.lock().unwrap().entry(id.to_string()).or_default().clone()
    }

    fn is_current(&self, id: &str, run: &Arc<Run>) -> bool {
        self.0.runs.lock().unwrap().get(id).is_some_and(|r| Arc::ptr_eq(r, run))
    }

    fn set_status(&self, id: &str, run: &Arc<Run>, status: Status) {
        if self.is_current(id, run) {
            *run.status.lock().unwrap() = status;
            self.emit();
        }
    }

    /// (Re)starts a server, or stops it when it's disabled or gone. Call from inside the runtime.
    fn start(&self, id: &str) {
        let old = self.0.runs.lock().unwrap().remove(id);
        let cfg = self.config(id).filter(|c| c.enabled);
        let run = cfg.as_ref().map(|_| Run::new(Status::Starting));
        if let Some(run) = &run {
            self.0.runs.lock().unwrap().insert(id.to_string(), run.clone());
        }
        self.emit();
        let me = self.clone();
        tokio::spawn(async move {
            // The old process goes first, so the new one doesn't find its port or files taken.
            if let Some(old) = old {
                old.shutdown().await;
            }
            let (Some(cfg), Some(run)) = (cfg, run) else { return };
            let log = me.log(&cfg.id);
            log.lock().unwrap().push(&format!("[altair] ---- Connecting to {} ----", cfg.name));
            let result = me.connect(&cfg, &run).await;
            if !me.is_current(&cfg.id, &run) {
                if let Ok(client) = result {
                    client.shutdown().await;
                }
                return;
            }
            match result {
                Ok(client) => {
                    let n = run.tools.lock().unwrap().len();
                    *run.client.lock().unwrap() = Some(client);
                    log.lock().unwrap().push(&format!("[altair] Connected: {n} tools."));
                    me.set_status(&cfg.id, &run, Status::Connected);
                }
                Err(message) => {
                    log.lock().unwrap().push(&format!("[altair] {message}"));
                    me.set_status(&cfg.id, &run, Status::Error { message });
                }
            }
        });
    }

    /// What a connection reports: log lines, a changed tool list, its end.
    fn events(&self, id: &str, run: &Arc<Run>) -> OnEvent {
        let me: Weak<Inner> = Arc::downgrade(&self.0);
        let run = Arc::downgrade(run);
        let log = self.log(id);
        let id = id.to_string();
        Arc::new(move |ev| match ev {
            Event::Log(line) => log.lock().unwrap().push(&line),
            Event::ToolsChanged => {
                if let (Some(inner), Some(run)) = (me.upgrade(), run.upgrade()) {
                    let mcp = Mcp(inner);
                    let id = id.clone();
                    tokio::spawn(async move { mcp.refresh_tools(&id, &run).await });
                }
            }
            Event::Closed(why) => {
                if let (Some(inner), Some(run)) = (me.upgrade(), run.upgrade()) {
                    let mcp = Mcp(inner);
                    // Only a connection that was up: one dying while it starts reports through `connect`.
                    if mcp.is_current(&id, &run) && *run.status.lock().unwrap() == Status::Connected {
                        run.client.lock().unwrap().take();
                        let detail = log.lock().unwrap().last_server_line().map(|l| format!(" Last output: {l}")).unwrap_or_default();
                        mcp.set_status(&id, &run, Status::Error { message: format!("{why}{detail}") });
                    }
                }
            }
        })
    }

    /// Starts the process (or checks the address), `initialize`, `notifications/initialized`, `tools/list`.
    async fn connect(&self, cfg: &ServerConfig, run: &Arc<Run>) -> Result<Arc<Client>, String> {
        let events = self.events(&cfg.id, run);
        let client = match cfg.kind {
            Kind::Stdio => {
                if cfg.command.trim().is_empty() {
                    return Err("No command is set.".into());
                }
                let spec = StdioSpec {
                    command: cfg.command.trim().to_string(),
                    args: cfg.args.clone(),
                    cwd: cfg.cwd.as_deref().map(str::trim).filter(|c| !c.is_empty()).map(PathBuf::from),
                    env: resolve(&cfg.id, "env", &cfg.env),
                };
                let app = self.0.app.get().cloned();
                Client::stdio(spec, events, |child| {
                    if let Some(app) = &app {
                        app.state::<crate::commands::Processes>().adopt(child);
                    }
                })?
            }
            Kind::Http => Client::http(HttpSpec { url: cfg.url.clone(), headers: resolve(&cfg.id, "header", &cfg.headers) }, events)?,
        };
        match self.handshake(cfg, run, &client).await {
            Ok(()) => Ok(client),
            Err(e) => {
                client.shutdown().await;
                // A process that died while starting: its last words say why.
                let detail = match (&e, cfg.kind) {
                    (Failure::Other(m), Kind::Stdio) if m.starts_with("The server stopped") => {
                        self.log(&cfg.id).lock().unwrap().last_server_line().map(|l| format!(" Last output: {l}")).unwrap_or_default()
                    }
                    _ => String::new(),
                };
                Err(format!("{e}{detail}"))
            }
        }
    }

    async fn handshake(&self, cfg: &ServerConfig, run: &Arc<Run>, client: &Arc<Client>) -> Result<(), Failure> {
        let limit = Duration::from_secs(cfg.init_timeout.unwrap_or(INIT_TIMEOUT));
        let params = json!({
            "protocolVersion": PROTOCOL,
            "capabilities": {},
            "clientInfo": { "name": "Altair", "version": env!("CARGO_PKG_VERSION") }
        });
        let init = client.request("initialize", Some(params), limit).await?;
        let version = init.get("protocolVersion").and_then(Value::as_str).unwrap_or(PROTOCOL).to_string();
        client.set_protocol(&version);
        let info = init.get("serverInfo");
        let field = |k: &str| info.and_then(|i| i.get(k)).and_then(Value::as_str).map(str::to_string);
        *run.info.lock().unwrap() = (field("name"), field("version"), Some(version));
        client.notify("notifications/initialized", None).await?;
        let tools = list_tools(client).await?;
        *run.tools.lock().unwrap() = tools;
        Ok(())
    }

    async fn refresh_tools(&self, id: &str, run: &Arc<Run>) {
        let client = run.client.lock().unwrap().clone();
        let Some(client) = client else { return };
        match list_tools(&client).await {
            Ok(tools) => {
                if self.is_current(id, run) {
                    self.log(id).lock().unwrap().push(&format!("[altair] The tool list changed: {} tools.", tools.len()));
                    *run.tools.lock().unwrap() = tools;
                    self.emit();
                }
            }
            Err(e) => self.log(id).lock().unwrap().push(&format!("[altair] Couldn't read the new tool list: {e}")),
        }
    }

    /// Every server's tools with the model's names for them, in the order of the list.
    fn table(&self) -> Vec<(String, String, Value)> {
        let configs = self.0.configs.lock().unwrap().clone();
        let runs = self.0.runs.lock().unwrap().clone();
        let mut rows: Vec<(String, String, Value)> = Vec::new();
        for c in &configs {
            if let Some(run) = runs.get(&c.id).filter(|r| *r.status.lock().unwrap() == Status::Connected) {
                for t in run.tools.lock().unwrap().iter() {
                    rows.push((c.id.clone(), c.name.clone(), t.clone()));
                }
            }
        }
        let pairs: Vec<(&str, &str)> = rows.iter().map(|(_, server, t)| (server.as_str(), t["name"].as_str().unwrap_or_default())).collect();
        let names = tool_names(&pairs);
        rows.into_iter().zip(names).map(|((id, _, t), name)| (name, id, t)).collect()
    }

    pub fn views(&self) -> Vec<ServerView> {
        let configs = self.0.configs.lock().unwrap().clone();
        let runs = self.0.runs.lock().unwrap().clone();
        let table = self.table();
        configs
            .into_iter()
            .map(|c| {
                let run = runs.get(&c.id);
                let status = run.map_or(Status::Off, |r| r.status.lock().unwrap().clone());
                let (server_name, server_version, protocol) = run.map(|r| r.info.lock().unwrap().clone()).unwrap_or_default();
                let tools = table
                    .iter()
                    .filter(|(_, id, _)| *id == c.id)
                    .map(|(name, _, t)| {
                        let tool = t["name"].as_str().unwrap_or_default().to_string();
                        let annotations = t.get("annotations");
                        let title = t.get("title").or_else(|| annotations.and_then(|a| a.get("title"))).and_then(Value::as_str).map(str::to_string);
                        ToolView {
                            name: name.clone(),
                            title,
                            description: t.get("description").and_then(Value::as_str).unwrap_or_default().to_string(),
                            schema: clean_schema(t.get("inputSchema").unwrap_or(&Value::Null)),
                            read_only: annotations.and_then(|a| a.get("readOnlyHint")).and_then(Value::as_bool).unwrap_or(false),
                            enabled: !c.tools_off.contains(&tool),
                            tool,
                        }
                    })
                    .collect();
                let vars = |kind: &str, vars: &[Var]| -> Vec<VarView> {
                    vars.iter()
                        .map(|v| VarView {
                            name: v.name.clone(),
                            value: if v.secret { String::new() } else { v.value.clone() },
                            secret: v.secret,
                            saved: v.secret && read_secret(&c.id, kind, &v.name).is_some_and(|s| !s.is_empty()),
                        })
                        .collect()
                };
                ServerView {
                    env: vars("env", &c.env),
                    headers: vars("header", &c.headers),
                    id: c.id.clone(),
                    name: c.name.clone(),
                    enabled: c.enabled,
                    kind: c.kind,
                    command: c.command.clone(),
                    args: c.args.clone(),
                    cwd: c.cwd.clone(),
                    url: c.url.clone(),
                    always_allow: c.always_allow,
                    init_timeout: c.init_timeout.unwrap_or(INIT_TIMEOUT),
                    call_timeout: c.call_timeout.unwrap_or(CALL_TIMEOUT),
                    status,
                    tools,
                    server_name,
                    server_version,
                    protocol,
                }
            })
            .collect()
    }

    /// Adds or changes a server (secrets go to the vault) and (re)starts it.
    pub fn save_server(&self, input: ServerInput) -> ApiResult<String> {
        let old = input.id.as_deref().and_then(|id| self.config(id));
        if input.id.is_some() && old.is_none() {
            return Err(api_err(404, "That server is gone."));
        }
        let id = match &old {
            Some(o) => o.id.clone(),
            None => new_id()?,
        };
        let cfg = validate(&input, &id, &self.0.configs.lock().unwrap(), old.as_ref())?;
        // Secrets: new values into the vault; ones no longer used out of it.
        for (kind, vars) in [("env", &input.env), ("header", &input.headers)] {
            for v in vars.iter().filter(|v| v.secret && !v.value.is_empty()) {
                vault(&id, kind, v.name.trim())
                    .ok_or_else(|| api_err(500, "Windows Credential Manager is not available"))?
                    .set_password(&v.value)
                    .map_err(|e| api_err(500, format!("Could not save {}: {e}", v.name.trim())))?;
            }
        }
        if let Some(old) = &old {
            forget_unused_secrets(old, Some(&cfg));
        }
        {
            let mut configs = self.0.configs.lock().unwrap();
            match configs.iter_mut().find(|c| c.id == id) {
                Some(c) => *c = cfg,
                None => configs.push(cfg),
            }
        }
        self.save()?;
        self.start(&id);
        Ok(id)
    }

    pub fn remove_server(&self, id: &str) -> ApiResult<()> {
        let old = {
            let mut configs = self.0.configs.lock().unwrap();
            let i = configs.iter().position(|c| c.id == id).ok_or_else(|| api_err(404, "That server is gone."))?;
            configs.remove(i)
        };
        forget_unused_secrets(&old, None);
        self.save()?;
        self.start(id);
        self.0.logs.lock().unwrap().remove(id);
        Ok(())
    }

    /// The saved servers (a secret's value is always empty in them), for a backup.
    pub fn configs(&self) -> Vec<ServerConfig> {
        self.0.configs.lock().unwrap().clone()
    }

    /// Adds servers from a backup: switched off, without "always allow" and without secret values.
    /// One whose name is taken, or that isn't valid, is left out. Returns the names added.
    pub fn add_switched_off(&self, servers: Vec<ServerConfig>) -> ApiResult<Vec<String>> {
        let mut added = Vec::new();
        for s in servers {
            // `validate` wants a value for every secret, and never keeps it.
            let filled = |vars: Vec<Var>| vars.into_iter().map(|v| if v.secret { Var { value: "x".into(), ..v } } else { v }).collect();
            let input = ServerInput {
                id: None,
                name: s.name,
                kind: s.kind,
                enabled: Some(false),
                command: s.command,
                args: s.args,
                cwd: s.cwd,
                env: filled(s.env),
                url: s.url,
                headers: filled(s.headers),
                init_timeout: s.init_timeout,
                call_timeout: s.call_timeout,
            };
            let id = new_id()?;
            let mut configs = self.0.configs.lock().unwrap();
            let Ok(cfg) = validate(&input, &id, &configs, None) else { continue };
            added.push(cfg.name.clone());
            configs.push(ServerConfig { tools_off: s.tools_off, ..cfg });
        }
        if !added.is_empty() {
            self.save()?;
            self.emit();
        }
        Ok(added)
    }

    fn update(&self, id: &str, f: impl FnOnce(&mut ServerConfig)) -> ApiResult<()> {
        {
            let mut configs = self.0.configs.lock().unwrap();
            let c = configs.iter_mut().find(|c| c.id == id).ok_or_else(|| api_err(404, "That server is gone."))?;
            f(c);
        }
        self.save()
    }

    /// Calls a tool by the model's name for it. `call_id` lets [`Mcp::cancel`] stop it.
    pub async fn call(&self, name: &str, args: Value, call_id: &str) -> ApiResult<CallResult> {
        let (sid, tool) = self
            .table()
            .into_iter()
            .find(|(n, _, _)| n == name)
            .map(|(_, sid, t)| (sid, t["name"].as_str().unwrap_or_default().to_string()))
            .ok_or_else(|| api_err(404, format!("There is no MCP tool called {name} right now (its server may have stopped).")))?;
        let cfg = self.config(&sid).ok_or_else(|| api_err(404, "That server is gone."))?;
        if cfg.tools_off.contains(&tool) {
            return Err(api_err(403, format!("{tool} is switched off in Settings.")));
        }
        let run = self.0.runs.lock().unwrap().get(&sid).cloned();
        let client = run
            .as_ref()
            .and_then(|r| r.client.lock().unwrap().clone())
            .ok_or_else(|| api_err(503, format!("{} isn't connected.", cfg.name)))?;
        if !args.is_object() {
            return Err(api_err(400, "The arguments must be a JSON object."));
        }
        let (tx, rx) = oneshot::channel();
        self.0.calls.lock().unwrap().insert(call_id.to_string(), tx);
        let id = client.next_id();
        let limit = Duration::from_secs(cfg.call_timeout.unwrap_or(CALL_TIMEOUT));
        let request = client.request_with_id(id, "tools/call", Some(json!({ "name": tool, "arguments": args })), limit);
        let outcome = tokio::select! {
            r = request => Some(r),
            _ = rx => None,
        };
        self.0.calls.lock().unwrap().remove(call_id);
        match outcome {
            None => {
                client.cancel(id, "The user stopped the reply.").await;
                Err(api_err(499, "Stopped."))
            }
            Some(Err(Failure::Timeout(s))) => {
                client.cancel(id, "Timed out.").await;
                Err(api_err(504, format!("{} didn't answer within {s} s.", cfg.name)))
            }
            Some(Err(Failure::SessionGone)) => {
                self.start(&sid);
                Err(api_err(503, format!("{} ended the session; Altair is connecting again. Try again in a moment.", cfg.name)))
            }
            Some(Err(e)) => Err(api_err(502, e.to_string())),
            Some(Ok(v)) => Ok(CallResult { output: convert::convert_result(&cfg.name, &v, RESULT_CAP), server: cfg.name }),
        }
    }

    pub fn cancel(&self, call_id: &str) {
        if let Some(tx) = self.0.calls.lock().unwrap().remove(call_id) {
            let _ = tx.send(());
        }
    }
}

/// `tools/list`, every page (at most 50).
async fn list_tools(client: &Arc<Client>) -> Result<Vec<Value>, Failure> {
    let mut tools = Vec::new();
    let mut cursor: Option<String> = None;
    for _ in 0..50 {
        let params = cursor.as_ref().map(|c| json!({ "cursor": c }));
        let page = client.request("tools/list", params, LIST_TIMEOUT).await?;
        tools.extend(page.get("tools").and_then(Value::as_array).into_iter().flatten().filter(|t| t.get("name").and_then(Value::as_str).is_some_and(|n| !n.is_empty())).cloned());
        cursor = page.get("nextCursor").and_then(Value::as_str).filter(|c| !c.is_empty()).map(str::to_string);
        if cursor.is_none() {
            break;
        }
    }
    Ok(tools)
}

fn new_id() -> ApiResult<String> {
    let mut bytes = [0u8; 6];
    getrandom::fill(&mut bytes).map_err(|e| api_err(500, format!("No random numbers: {e}")))?;
    Ok(bytes.iter().map(|b| format!("{b:02x}")).collect())
}

/// Deletes vault entries `old` had that `new` (if any) doesn't use as secrets any more.
fn forget_unused_secrets(old: &ServerConfig, new: Option<&ServerConfig>) {
    for (kind, old_vars, new_vars) in [("env", &old.env, new.map(|n| &n.env)), ("header", &old.headers, new.map(|n| &n.headers))] {
        for v in old_vars.iter().filter(|v| v.secret) {
            let kept = new_vars.is_some_and(|vars| vars.iter().any(|n| n.secret && n.name == v.name));
            if !kept {
                delete_secret(&old.id, kind, &v.name);
            }
        }
    }
}

/// Checks what the UI sent and turns it into a config (secret values left out).
fn validate(input: &ServerInput, id: &str, all: &[ServerConfig], old: Option<&ServerConfig>) -> ApiResult<ServerConfig> {
    let name = input.name.trim();
    if name.is_empty() {
        return Err(api_err(400, "Give the server a name."));
    }
    if name.chars().count() > 40 {
        return Err(api_err(400, "Keep the name under 40 characters."));
    }
    if all.iter().any(|c| c.id != id && c.name.trim().eq_ignore_ascii_case(name)) {
        return Err(api_err(409, format!("There's already a server called {name}.")));
    }
    let clean_vars = |kind: &str, vars: &[Var], old_vars: Option<&Vec<Var>>| -> ApiResult<Vec<Var>> {
        let mut out: Vec<Var> = Vec::new();
        let mut seen = HashSet::new();
        for v in vars {
            let vname = v.name.trim();
            if vname.is_empty() {
                if v.value.trim().is_empty() {
                    continue;
                }
                return Err(api_err(400, format!("A {} has a value but no name.", if kind == "header" { "header" } else { "variable" })));
            }
            if !seen.insert(vname.to_ascii_lowercase()) {
                return Err(api_err(400, format!("{vname} is there twice.")));
            }
            if kind == "header" {
                if reqwest::header::HeaderName::from_bytes(vname.as_bytes()).is_err() {
                    return Err(api_err(400, format!("\"{vname}\" isn't a valid header name.")));
                }
                if !v.value.is_empty() && reqwest::header::HeaderValue::from_str(&v.value).is_err() {
                    return Err(api_err(400, format!("The value of {vname} has characters a header can't hold.")));
                }
            } else if vname.contains('=') {
                return Err(api_err(400, format!("\"{vname}\" isn't a valid variable name.")));
            }
            if v.secret && v.value.is_empty() {
                let had = old_vars.is_some_and(|o| o.iter().any(|x| x.secret && x.name == vname)) && read_secret(id, kind, vname).is_some();
                if !had {
                    return Err(api_err(400, format!("Enter the value of {vname}.")));
                }
            }
            out.push(Var { name: vname.to_string(), value: if v.secret { String::new() } else { v.value.clone() }, secret: v.secret });
        }
        Ok(out)
    };
    let (command, url) = match input.kind {
        Kind::Stdio => {
            if input.command.trim().is_empty() {
                return Err(api_err(400, "Enter the command that starts the server."));
            }
            (input.command.trim().to_string(), String::new())
        }
        Kind::Http => {
            let url = input.url.trim();
            match reqwest::Url::parse(url) {
                Ok(u) if matches!(u.scheme(), "http" | "https") => {}
                _ => return Err(api_err(400, "Enter the server's address, starting with https:// (or http://).")),
            }
            (String::new(), url.to_string())
        }
    };
    let clamp = |t: Option<u64>| t.map(|s| s.clamp(5, 3600));
    Ok(ServerConfig {
        id: id.to_string(),
        name: name.to_string(),
        enabled: input.enabled.unwrap_or_else(|| old.is_none_or(|o| o.enabled)),
        kind: input.kind,
        command,
        args: if input.kind == Kind::Stdio { input.args.iter().filter(|a| !a.is_empty()).cloned().collect() } else { Vec::new() },
        cwd: input.cwd.as_deref().map(str::trim).filter(|c| !c.is_empty() && input.kind == Kind::Stdio).map(str::to_string),
        env: if input.kind == Kind::Stdio { clean_vars("env", &input.env, old.map(|o| &o.env))? } else { Vec::new() },
        url,
        headers: if input.kind == Kind::Http { clean_vars("header", &input.headers, old.map(|o| &o.headers))? } else { Vec::new() },
        tools_off: old.map(|o| o.tools_off.clone()).unwrap_or_default(),
        always_allow: old.is_some_and(|o| o.always_allow),
        init_timeout: clamp(input.init_timeout),
        call_timeout: clamp(input.call_timeout),
    })
}

/// A name that suggests the value is a secret (API keys, tokens, passwords, Authorization).
pub(crate) fn looks_secret(name: &str) -> bool {
    let n = name.to_ascii_uppercase();
    n == "AUTHORIZATION" || ["KEY", "TOKEN", "SECRET", "PASSWORD", "PASSWD", "CREDENTIAL", "_PAT", "AUTH"].iter().any(|w| n.contains(w))
}

/// Reads the common config format: `{ "mcpServers": { "name": { "command", "args", "env", "cwd" } | { "url", "headers" } } }`
/// (also `servers`, as VS Code writes it, or the bare map). Returns the servers, or why one was skipped.
pub fn parse_import(text: &str) -> Result<Vec<Result<ServerInput, (String, String)>>, String> {
    let v: Value = serde_json::from_str(text.trim()).map_err(|e| format!("That isn't valid JSON: {e}"))?;
    let map = v
        .get("mcpServers")
        .or_else(|| v.get("servers"))
        .or_else(|| v.get("mcp").and_then(|m| m.get("servers")))
        .unwrap_or(&v)
        .as_object()
        .ok_or("Expected { \"mcpServers\": { … } }.")?;
    if map.is_empty() {
        return Err("No servers in it.".into());
    }
    let strings = |v: Option<&Value>| -> Vec<Var> {
        v.and_then(Value::as_object)
            .into_iter()
            .flatten()
            .map(|(k, v)| {
                let value = v.as_str().map_or_else(|| v.to_string(), str::to_string);
                Var { secret: looks_secret(k) && !value.is_empty(), name: k.clone(), value }
            })
            .collect()
    };
    Ok(map
        .iter()
        .map(|(name, s)| {
            let kind = s.get("type").and_then(Value::as_str).unwrap_or_default();
            let url = s.get("url").or_else(|| s.get("serverUrl")).and_then(Value::as_str);
            if let Some(command) = s.get("command").and_then(Value::as_str) {
                Ok(ServerInput {
                    id: None,
                    name: name.clone(),
                    kind: Kind::Stdio,
                    enabled: Some(s.get("disabled").and_then(Value::as_bool) != Some(true)),
                    command: command.to_string(),
                    args: s.get("args").and_then(Value::as_array).into_iter().flatten().map(|a| a.as_str().map_or_else(|| a.to_string(), str::to_string)).collect(),
                    cwd: s.get("cwd").and_then(Value::as_str).map(str::to_string),
                    env: strings(s.get("env")),
                    url: String::new(),
                    headers: Vec::new(),
                    init_timeout: None,
                    call_timeout: None,
                })
            } else if kind == "sse" {
                Err((name.clone(), "it uses the older SSE transport, which Altair doesn't support".into()))
            } else if let Some(url) = url {
                Ok(ServerInput {
                    id: None,
                    name: name.clone(),
                    kind: Kind::Http,
                    enabled: Some(s.get("disabled").and_then(Value::as_bool) != Some(true)),
                    command: String::new(),
                    args: Vec::new(),
                    cwd: None,
                    env: Vec::new(),
                    url: url.to_string(),
                    headers: strings(s.get("headers")),
                    init_timeout: None,
                    call_timeout: None,
                })
            } else {
                Err((name.clone(), "it has neither a command nor a url".into()))
            }
        })
        .collect())
}

/* ------------------------------------------------------------ commands --- */
// All async: they run on the async runtime, which `start` needs.

#[tauri::command]
pub async fn mcp_servers(mcp: State<'_, Mcp>) -> ApiResult<Vec<ServerView>> {
    Ok(mcp.views())
}

#[tauri::command]
pub async fn mcp_save(mcp: State<'_, Mcp>, server: ServerInput) -> ApiResult<String> {
    mcp.save_server(server)
}

#[tauri::command]
pub async fn mcp_remove(mcp: State<'_, Mcp>, id: String) -> ApiResult<()> {
    mcp.remove_server(&id)
}

#[tauri::command]
pub async fn mcp_set_enabled(mcp: State<'_, Mcp>, id: String, enabled: bool) -> ApiResult<()> {
    mcp.update(&id, |c| c.enabled = enabled)?;
    mcp.start(&id);
    Ok(())
}

#[tauri::command]
pub async fn mcp_set_tool(mcp: State<'_, Mcp>, id: String, tool: String, enabled: bool) -> ApiResult<()> {
    mcp.update(&id, |c| {
        c.tools_off.retain(|t| *t != tool);
        if !enabled {
            c.tools_off.push(tool);
        }
    })?;
    mcp.emit();
    Ok(())
}

#[tauri::command]
pub async fn mcp_set_always(mcp: State<'_, Mcp>, id: String, always: bool) -> ApiResult<()> {
    mcp.update(&id, |c| c.always_allow = always)?;
    mcp.emit();
    Ok(())
}

#[tauri::command]
pub async fn mcp_restart(mcp: State<'_, Mcp>, id: String) -> ApiResult<()> {
    mcp.config(&id).ok_or_else(|| api_err(404, "That server is gone."))?;
    mcp.start(&id);
    Ok(())
}

#[tauri::command]
pub async fn mcp_log(mcp: State<'_, Mcp>, id: String) -> ApiResult<String> {
    Ok(mcp.log(&id).lock().unwrap().text.clone())
}

#[tauri::command]
pub async fn mcp_import(mcp: State<'_, Mcp>, json: String) -> ApiResult<ImportResult> {
    let parsed = parse_import(&json).map_err(|e| api_err(400, e))?;
    let mut result = ImportResult { added: Vec::new(), skipped: Vec::new() };
    for item in parsed {
        match item {
            Ok(input) => {
                let name = input.name.clone();
                match mcp.save_server(input) {
                    Ok(_) => result.added.push(name),
                    Err(e) => result.skipped.push(format!("{name}: {}", e.message)),
                }
            }
            Err((name, why)) => result.skipped.push(format!("{name}: {why}")),
        }
    }
    Ok(result)
}

#[tauri::command]
pub async fn mcp_call(mcp: State<'_, Mcp>, name: String, args: Value, call_id: String) -> ApiResult<CallResult> {
    let mcp = mcp.inner().clone();
    mcp.call(&name, args, &call_id).await
}

#[tauri::command]
pub async fn mcp_cancel(mcp: State<'_, Mcp>, call_id: String) -> ApiResult<()> {
    mcp.cancel(&call_id);
    Ok(())
}

#[cfg(test)]
mod tests;

//! The design canvas's live preview, as `docs/CONTRACT-canvas.md` (section 2) describes.
//!
//! The preview is a child webview (label `preview`) inside the main window, positioned by the UI
//! over its panel. It only ever shows local addresses and has no way into Altair:
//! - Tauri injects its IPC bridge into every webview it creates; those scripts are removed from the
//!   preview before it loads anything (`strip_injected_scripts`), so `window.__TAURI_INTERNALS__`
//!   doesn't exist there and the page never learns the invoke key.
//! - Even so, `lib.rs` refuses every command that doesn't come from the `main` or `splash` webview,
//!   and the capabilities name those webviews only.
//!
//! Everything the AI does to the page goes through the DevTools protocol (`devtools.rs`). Our own
//! script (`preview.js`) runs in an isolated world: the page can't see it, call it or fake its input.

use std::{
    collections::VecDeque,
    fs,
    path::Path,
    sync::Mutex,
    time::{SystemTime, UNIX_EPOCH},
};

use base64::Engine;
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use tauri::{
    AppHandle, Emitter, LogicalPosition, LogicalSize, Manager, Rect, State, Url, Webview, WebviewUrl, Wry,
    webview::{Color, NewWindowResponse, PageLoadEvent, WebviewBuilder},
};
use webview2_com::{AddScriptToExecuteOnDocumentCreatedCompletedHandler, take_pwstr};
use windows_core::{BOOL, HSTRING, PWSTR};

use crate::{ApiError, ApiResult, api_err, devtools, recording, sidebyside, workspace};

pub const LABEL: &str = "preview";
/// The isolated world our script lives in, and the binding it reports through (only exposed there).
pub(crate) const WORLD: &str = "altair";
pub(crate) const BINDING: &str = "__altairReport";
pub(crate) const PAGE_JS: &str = include_str!("preview.js");
/// The preview's own browsing data (cookies, storage), apart from the app's.
pub(crate) const PROFILE: [u8; 16] = *b"altair-preview\0\0";
/// The app's own custom protocols are served on `http://<scheme>.localhost`: never in the preview.
const APP_HOSTS: &[&str] = &["tauri.localhost", "ipc.localhost", "asset.localhost"];

/// Screenshots are scaled down to this longest side (what vision models take without resizing).
const MAX_SIDE: f64 = 1568.0;
/// Images up to this many pixels are sent as PNG, bigger ones as JPEG.
const SMALL_AREA: f64 = 250_000.0;
const JPEG_QUALITY: u32 = 85;
/// A selector or pick screenshot shows this much around the element.
const CLIP_PAD: f64 = 8.0;
/// Full-page screenshots stop here (taller pages would be a sliver after scaling anyway).
const MAX_FULL_HEIGHT: f64 = 16_000.0;
const MAX_CONSOLE: usize = 200;
const MAX_CONSOLE_TEXT: usize = 2000;
/// Errors kept for "fix errors automatically", and how much is kept of each.
const MAX_PROBLEMS: usize = 100;
const MAX_FRAMES: usize = 12;
const MAX_TYPE: usize = 20_000;
const MAX_SELECTOR: usize = 1000;
/// Guide lines drawn over the page: at most this many, at most this far out (CSS px).
const MAX_GUIDES: usize = 200;
const MAX_GUIDE_POS: f64 = 100_000.0;

/* -------------------------------------------------------------- state --- */

#[derive(Default)]
pub struct Preview {
    inner: Mutex<Inner>,
    /// Only one `preview_open` creates the webview at a time.
    open_lock: tokio::sync::Mutex<()>,
    /// Guide updates reach the page one at a time, each with the latest lines.
    guides_lock: tokio::sync::Mutex<()>,
}

#[derive(Default)]
struct Inner {
    /// WebView2 zoom factor (0 = not set yet, meaning 1).
    zoom: f64,
    pick: bool,
    loading: bool,
    /// Execution context of our isolated world in the current document.
    world: Option<i64>,
    console: VecDeque<Entry>,
    last_id: u64,
    /// Counts the documents the page area showed; `problems` name the one they happened in.
    doc: u64,
    /// The document is the browser's own error page: the address couldn't be loaded.
    unreachable: bool,
    problems: VecDeque<Problem>,
    last_problem: u64,
    /// The ruler guides drawn over the page (kept for the next document) and whether they show.
    guides: Vec<GuideLine>,
    guides_visible: bool,
}

#[derive(Debug, Clone, Serialize)]
pub struct Entry {
    #[serde(skip)]
    id: u64,
    level: String,
    text: String,
    /// Milliseconds since the Unix epoch.
    at: u64,
}

/// Something that went wrong in the page, with where it came from, so the UI can tell the page's
/// own errors from an extension's or another site's (`lib/autofix.ts`).
#[derive(Debug, Clone, PartialEq, Serialize)]
pub struct Problem {
    id: u64,
    doc: u64,
    kind: &'static str,
    text: String,
    url: String,
    frames: Vec<String>,
}

impl Inner {
    /// The same problem again in the same document moves to the end instead of filling the list.
    fn push_problem(&mut self, kind: &'static str, text: &str, url: &str, frames: Vec<String>) {
        self.last_problem += 1;
        let p = Problem { id: self.last_problem, doc: self.doc, kind, text: cut(text, MAX_CONSOLE_TEXT), url: cut(url, 1000), frames };
        self.problems.retain(|o| !(o.doc == p.doc && o.kind == p.kind && o.text == p.text && o.url == p.url));
        self.problems.push_back(p);
        while self.problems.len() > MAX_PROBLEMS {
            self.problems.pop_front();
        }
    }
}

/// The scripts on a CDP stack trace, top first.
fn stack_urls(trace: &Value) -> Vec<String> {
    let frames = trace["callFrames"].as_array().map(Vec::as_slice).unwrap_or_default();
    let mut urls: Vec<String> = Vec::new();
    for url in frames.iter().filter_map(|f| f["url"].as_str()).filter(|u| !u.is_empty()) {
        if urls.len() < MAX_FRAMES && !urls.iter().any(|u| u == url) {
            urls.push(cut(url, 1000));
        }
    }
    urls
}

fn inner(app: &AppHandle) -> std::sync::MutexGuard<'_, Inner> {
    app.state::<Preview>().inner().inner.lock().unwrap()
}

impl Preview {
    fn reset(&self) {
        *self.inner.lock().unwrap() = Inner::default();
    }
}

fn not_open() -> ApiError {
    api_err(409, "The preview isn't open")
}

pub(crate) fn webview(app: &AppHandle) -> ApiResult<Webview> {
    app.get_webview(LABEL).ok_or_else(not_open)
}

fn now_ms() -> u64 {
    SystemTime::now().duration_since(UNIX_EPOCH).map(|d| d.as_millis() as u64).unwrap_or(0)
}

/// Events for the UI go to the main webview only.
fn emit(app: &AppHandle, event: &'static str, payload: Value) {
    let app = app.clone();
    // Off the UI thread: emitting evaluates script in the main webview.
    tauri::async_runtime::spawn(async move {
        let _ = app.emit_to("main", event, payload);
    });
}

/* --------------------------------------------------------------- urls --- */

fn not_local() -> ApiError {
    api_err(400, "The preview only opens local addresses")
}

/// `localhost`, `*.localhost`, `127.0.0.1` and `[::1]` over http or https, and nothing else
/// (not the app's own `tauri.localhost` and friends).
pub fn is_local(url: &Url) -> bool {
    if !matches!(url.scheme(), "http" | "https") || !url.username().is_empty() || url.password().is_some() {
        return false;
    }
    let Some(host) = url.host_str() else { return false };
    let host = host.trim_end_matches('.').to_ascii_lowercase();
    match host.as_str() {
        "localhost" | "127.0.0.1" | "[::1]" => true,
        h => h.ends_with(".localhost") && !APP_HOSTS.contains(&h),
    }
}

/// What the address bar or the model typed, as a local URL (`localhost:3000` gets `http://`).
pub fn local_url(raw: &str) -> ApiResult<Url> {
    let raw = raw.trim();
    let full = if raw.contains("://") { raw.to_string() } else { format!("http://{raw}") };
    let url = Url::parse(&full).map_err(|_| not_local())?;
    if is_local(&url) { Ok(url) } else { Err(not_local()) }
}

/// Navigations the preview may make: local pages, and the blank page it starts on.
pub(crate) fn may_navigate(url: &Url) -> bool {
    url.as_str() == "about:blank" || is_local(url)
}

/* ------------------------------------------------------------- bounds --- */

#[derive(Debug, Clone, Copy, Deserialize)]
pub struct Bounds {
    x: f64,
    y: f64,
    width: f64,
    height: f64,
}

impl Bounds {
    pub(crate) fn check(self) -> ApiResult<Self> {
        if [self.x, self.y, self.width, self.height].iter().all(|v| v.is_finite()) {
            Ok(Bounds { x: self.x.max(0.0), y: self.y.max(0.0), width: self.width.max(1.0), height: self.height.max(1.0) })
        } else {
            Err(api_err(400, "Bad preview bounds"))
        }
    }

    pub(crate) fn rect(self) -> Rect {
        Rect { position: LogicalPosition::new(self.x, self.y).into(), size: LogicalSize::new(self.width, self.height).into() }
    }
}

pub(crate) fn clean_scale(scale: Option<f64>) -> ApiResult<f64> {
    match scale {
        None => Ok(1.0),
        Some(s) if s.is_finite() && s > 0.0 => Ok(s.clamp(0.1, 4.0)),
        Some(_) => Err(api_err(400, "Bad preview scale")),
    }
}

/* ------------------------------------------------------------ webview --- */

fn builder(app: &AppHandle) -> WebviewBuilder<Wry> {
    let nav_app = app.clone();
    let window_app = app.clone();
    let title_app = app.clone();
    let load_app = app.clone();
    WebviewBuilder::new(LABEL, WebviewUrl::External(Url::parse("about:blank").expect("about:blank")))
        .on_navigation(move |url| {
            let ok = may_navigate(url);
            if !ok {
                emit(&nav_app, "preview://blocked", json!({ "url": url.as_str() }));
            }
            ok
        })
        // `target=_blank` and window.open: local pages open in the preview itself.
        .on_new_window(move |url, _| {
            if is_local(&url) {
                let app = window_app.clone();
                tauri::async_runtime::spawn(async move {
                    if let Some(wv) = app.get_webview(LABEL) {
                        let _ = wv.navigate(url);
                    }
                });
            } else {
                emit(&window_app, "preview://blocked", json!({ "url": url.as_str() }));
            }
            NewWindowResponse::Deny
        })
        .on_document_title_changed(move |_, _| emit_state(&title_app))
        .on_page_load(move |wv, payload| {
            let started = matches!(payload.event(), PageLoadEvent::Started);
            let zoom = {
                let mut i = inner(&load_app);
                i.loading = started;
                i.zoom
            };
            if !started && zoom > 0.0 {
                let _ = wv.set_zoom(zoom);
            }
            emit_state(&load_app);
        })
        .profile_identifier(PROFILE)
        .zoom_hotkeys_enabled(false)
        .disable_drag_drop_handler()
        .background_color(Color(255, 255, 255, 255))
        .focused(false)
}

/// Removes every script Tauri and wry added to run on new documents (the IPC bridge, the invoke
/// key, `window.ipc`). WebView2 numbers these scripts in order, so adding one more tells us the
/// highest id. Fails closed: if the ids aren't numbers, the preview isn't opened.
pub(crate) async fn strip_injected_scripts(wv: &Webview) -> ApiResult<()> {
    devtools::on_ui(wv, |core, tx| {
        let remover = core.clone();
        let handler = AddScriptToExecuteOnDocumentCreatedCompletedHandler::create(Box::new(move |status, id| {
            let result = match (status, id.trim().parse::<u32>()) {
                (Ok(()), Ok(last)) => {
                    for n in 0..=last {
                        // SAFETY: COM call on the UI thread. Unknown ids are simply not found.
                        let _ = unsafe { remover.RemoveScriptToExecuteOnDocumentCreated(&HSTRING::from(n.to_string())) };
                    }
                    Ok(())
                }
                (Err(e), _) => Err(api_err(500, format!("Could not isolate the preview: {e}"))),
                (_, Err(_)) => Err(api_err(500, format!("Could not isolate the preview (script id {id:?})"))),
            };
            let _ = tx.send(result);
            Ok(())
        }));
        // SAFETY: COM call on the UI thread.
        let _ = unsafe { core.AddScriptToExecuteOnDocumentCreated(&HSTRING::from("void 0"), &handler) };
    })
    .await
}

/// Console, exceptions, our isolated world and its reports.
async fn attach_devtools(app: &AppHandle, wv: &Webview) -> ApiResult<()> {
    let a = app.clone();
    devtools::subscribe(wv, "Runtime.consoleAPICalled", move |p| {
        let text = p["args"].as_array().map(|args| args.iter().map(remote_text).collect::<Vec<_>>().join(" ")).unwrap_or_default();
        let level = console_level(p["type"].as_str().unwrap_or("log"));
        if level == "error" {
            inner(&a).push_problem("console", &text, "", stack_urls(&p["stackTrace"]));
        }
        push_console(&a, level, text);
    })
    .await?;
    let a = app.clone();
    devtools::subscribe(wv, "Runtime.exceptionThrown", move |p| {
        let details = &p["exceptionDetails"];
        let text = exception_text(details);
        inner(&a).push_problem("exception", &text, details["url"].as_str().unwrap_or_default(), stack_urls(&details["stackTrace"]));
        push_console(&a, "error", text);
    })
    .await?;
    let a = app.clone();
    devtools::subscribe(wv, "Log.entryAdded", move |p| {
        let entry = &p["entry"];
        let level = match entry["level"].as_str() {
            Some("error") => "error",
            Some("warning") => "warn",
            _ => return,
        };
        if level == "error" {
            let kind = if entry["source"] == "network" { "request" } else { "log" };
            let (text, url) = (entry["text"].as_str().unwrap_or_default(), entry["url"].as_str().unwrap_or_default());
            inner(&a).push_problem(kind, text, url, stack_urls(&entry["stackTrace"]));
        }
        let mut text = entry["text"].as_str().unwrap_or_default().to_string();
        if let Some(url) = entry["url"].as_str().filter(|u| !u.is_empty() && !text.contains(*u)) {
            text = format!("{text} ({url})");
        }
        push_console(&a, level, text);
    })
    .await?;
    let a = app.clone();
    devtools::subscribe(wv, "Runtime.executionContextsCleared", move |_| inner(&a).world = None).await?;
    let a = app.clone();
    devtools::subscribe(wv, "Runtime.executionContextDestroyed", move |p| {
        let mut i = inner(&a);
        if i.world.is_some() && i.world == p["executionContextId"].as_i64() {
            i.world = None;
        }
    })
    .await?;
    let a = app.clone();
    devtools::subscribe(wv, "Runtime.bindingCalled", move |p| on_report(&a, &p)).await?;
    // Pick mode and the guides stay across navigations: the new document's script starts
    // without them.
    let a = app.clone();
    devtools::subscribe(wv, "Page.domContentEventFired", move |_| {
        let (pick, guides) = {
            let i = inner(&a);
            (i.pick, !i.guides.is_empty())
        };
        if pick || guides {
            let app = a.clone();
            tauri::async_runtime::spawn(async move {
                if let Ok(wv) = webview(&app) {
                    if pick {
                        let _ = run(&app, &wv, "__altair.pick(true)").await;
                    }
                    if guides {
                        let _ = apply_guides(&app, &wv).await;
                    }
                }
            });
        }
    })
    .await?;
    let a = app.clone();
    devtools::subscribe(wv, "Page.frameNavigated", move |p| {
        let frame = &p["frame"];
        // Frames inside the page have a parent.
        if frame["parentId"].as_str().is_none() {
            let mut i = inner(&a);
            i.doc += 1;
            i.unreachable = frame["unreachableUrl"].as_str().is_some_and(|u| !u.is_empty());
        }
    })
    .await?;
    let a = app.clone();
    devtools::subscribe(wv, "Page.navigatedWithinDocument", move |_| emit_state(&a)).await?;

    devtools::call(wv, "Runtime.enable", json!({})).await?;
    devtools::call(wv, "Page.enable", json!({})).await?;
    devtools::call(wv, "Log.enable", json!({})).await?;
    devtools::call(wv, "Runtime.addBinding", json!({ "name": BINDING, "executionContextName": WORLD })).await?;
    devtools::call(wv, "Page.addScriptToEvaluateOnNewDocument", json!({ "source": PAGE_JS, "worldName": WORLD })).await?;
    Ok(())
}

async fn create(app: &AppHandle, bounds: Bounds, scale: f64) -> ApiResult<Webview> {
    let window = app.get_window("main").ok_or_else(|| api_err(500, "The main window is gone"))?;
    let handle = app.clone();
    let wv = tauri::async_runtime::spawn_blocking(move || {
        window.add_child(builder(&handle), LogicalPosition::new(bounds.x, bounds.y), LogicalSize::new(bounds.width, bounds.height))
    })
    .await
    .map_err(|e| api_err(500, e.to_string()))?
    .map_err(|e| api_err(500, format!("Could not open the preview: {e}")))?;
    let setup = async {
        strip_injected_scripts(&wv).await?;
        let _ = wv.set_zoom(scale);
        attach_devtools(app, &wv).await
    };
    if let Err(e) = setup.await {
        let _ = wv.close();
        return Err(e);
    }
    Ok(wv)
}

/* ------------------------------------------------------------ console --- */

fn console_level(kind: &str) -> &'static str {
    match kind {
        "error" | "assert" => "error",
        "warning" => "warn",
        "info" => "info",
        "debug" => "debug",
        _ => "log",
    }
}

fn cut(s: &str, max: usize) -> String {
    if s.chars().count() <= max { s.to_string() } else { s.chars().take(max).collect::<String>() + "…" }
}

/// A console argument (a CDP `RemoteObject`) as text.
fn remote_text(o: &Value) -> String {
    if let Some(s) = o["value"].as_str() {
        return s.to_string();
    }
    if let Some(v) = o.get("value").filter(|v| !v.is_null()) {
        return v.to_string();
    }
    if let Some(u) = o["unserializableValue"].as_str() {
        return u.to_string();
    }
    // Errors and functions read best as their description (an Error's is its stack).
    if o["subtype"] == "error" || o["type"] == "function" {
        if let Some(d) = o["description"].as_str() {
            return d.to_string();
        }
    }
    if let Some(preview) = o.get("preview").filter(|p| p.is_object()) {
        let props = preview["properties"].as_array().cloned().unwrap_or_default();
        let more = if preview["overflow"].as_bool() == Some(true) { ", …" } else { "" };
        let value = |p: &Value| {
            let v = p["value"].as_str().unwrap_or_default();
            if p["type"] == "string" { format!("{v:?}") } else { v.to_string() }
        };
        return if preview["subtype"] == "array" {
            format!("[{}{more}]", props.iter().map(value).collect::<Vec<_>>().join(", "))
        } else {
            let fields = props.iter().map(|p| format!("{}: {}", p["name"].as_str().unwrap_or_default(), value(p)));
            format!("{{{}{more}}}", fields.collect::<Vec<_>>().join(", "))
        };
    }
    if let Some(d) = o["description"].as_str() {
        return d.to_string();
    }
    match o["type"].as_str() {
        Some("object") if o["subtype"] == "null" => "null".into(),
        Some(t) => t.to_string(),
        None => String::new(),
    }
}

fn exception_text(details: &Value) -> String {
    let description = details["exception"]["description"].as_str().map(str::to_string);
    description.unwrap_or_else(|| {
        let text = details["text"].as_str().unwrap_or("Uncaught exception");
        match details["url"].as_str().filter(|u| !u.is_empty()) {
            Some(url) => format!("{text} ({url}:{})", details["lineNumber"].as_i64().unwrap_or(0) + 1),
            None => text.to_string(),
        }
    })
}

fn push_console(app: &AppHandle, level: &str, text: String) {
    let mut i = inner(app);
    i.last_id += 1;
    let id = i.last_id;
    i.console.push_back(Entry { id, level: level.to_string(), text: cut(&text, MAX_CONSOLE_TEXT), at: now_ms() });
    while i.console.len() > MAX_CONSOLE {
        i.console.pop_front();
    }
}

/* -------------------------------------------------------- page script --- */

/// Our isolated world in the current document, made if needed. `Page.createIsolatedWorld` with the
/// same name gives the world `Page.addScriptToEvaluateOnNewDocument` already ran our script in.
async fn world(app: &AppHandle, wv: &Webview) -> ApiResult<i64> {
    if let Some(id) = inner(app).world {
        return Ok(id);
    }
    let tree = devtools::call(wv, "Page.getFrameTree", json!({})).await?;
    let frame = tree["frameTree"]["frame"]["id"].as_str().ok_or_else(|| api_err(500, "The preview has no page"))?.to_string();
    let made = devtools::call(wv, "Page.createIsolatedWorld", json!({ "frameId": frame, "worldName": WORLD, "grantUniveralAccess": false })).await?;
    let id = made["executionContextId"].as_i64().ok_or_else(|| api_err(500, "No isolated world"))?;
    inner(app).world = Some(id);
    Ok(id)
}

/// Runs `expression` (a call on `__altair`) in our isolated world and returns its value. The
/// script is sent along each time; it does nothing when it's already there.
pub(crate) async fn run(app: &AppHandle, wv: &Webview, expression: &str) -> ApiResult<Value> {
    evaluate(app, wv, &format!("{PAGE_JS}\n;({expression})")).await
}

/// Like `run`, without sending the script along when it's already in the page (for calls made
/// many times a second, like moving a guide).
pub(crate) async fn run_quick(app: &AppHandle, wv: &Webview, expression: &str) -> ApiResult<Value> {
    const MISSING: &str = "\u{0}altair-missing";
    let guarded = format!("typeof __altair === 'undefined' ? {} : ({expression})", js(MISSING));
    match evaluate(app, wv, &guarded).await? {
        Value::String(s) if s == MISSING => run(app, wv, expression).await,
        v => Ok(v),
    }
}

pub(crate) async fn evaluate(app: &AppHandle, wv: &Webview, expression: &str) -> ApiResult<Value> {
    let mut retried = false;
    loop {
        let context = world(app, wv).await?;
        let params = json!({ "expression": expression, "contextId": context, "returnByValue": true, "awaitPromise": true, "silent": true });
        match devtools::call(wv, "Runtime.evaluate", params).await {
            Ok(reply) => {
                if let Some(details) = reply.get("exceptionDetails") {
                    return Err(api_err(500, format!("The page script failed: {}", exception_text(details))));
                }
                return Ok(reply["result"]["value"].clone());
            }
            // The document changed under us (its world went with it): once more in the new one.
            Err(e) if e.status == 500 && !retried => {
                retried = true;
                inner(app).world = None;
            }
            Err(e) => return Err(e),
        }
    }
}

pub(crate) fn js(s: &str) -> String {
    serde_json::to_string(s).unwrap_or_else(|_| "\"\"".into())
}

pub(crate) fn check_selector(selector: &str) -> ApiResult<&str> {
    let s = selector.trim();
    if s.is_empty() {
        return Err(api_err(400, "The selector is empty"));
    }
    if s.len() > MAX_SELECTOR {
        return Err(api_err(400, "The selector is too long"));
    }
    Ok(s)
}

/// The script's `{ error }` replies as API errors.
pub(crate) fn page_error(reply: &Value, selector: &str) -> Option<ApiError> {
    let desc = reply["desc"].as_str().unwrap_or(selector);
    Some(match reply["error"].as_str()? {
        "none" => api_err(404, format!("No element matches {selector}")),
        "syntax" => api_err(400, format!("{selector} isn't a valid CSS selector")),
        "hidden" => api_err(422, format!("{desc} isn't visible (it has no size)")),
        "focus" => api_err(400, format!("{desc} can't take keyboard focus")),
        other => api_err(500, format!("The page script failed ({other})")),
    })
}

pub(crate) async fn run_on(app: &AppHandle, wv: &Webview, selector: &str, call: &str) -> ApiResult<Value> {
    let reply = run(app, wv, call).await?;
    match page_error(&reply, selector) {
        Some(e) => Err(e),
        None => Ok(reply),
    }
}

#[derive(Debug, Clone, Copy, Default, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct Metrics {
    pub(crate) dpr: f64,
    pub(crate) scroll_x: f64,
    pub(crate) scroll_y: f64,
    pub(crate) width: f64,
    pub(crate) height: f64,
    pub(crate) content_width: f64,
    pub(crate) content_height: f64,
}

pub(crate) async fn metrics(app: &AppHandle, wv: &Webview) -> ApiResult<Metrics> {
    let reply = run(app, wv, "__altair.metrics()").await?;
    let mut m: Metrics = serde_json::from_value(reply).map_err(|e| api_err(500, format!("Bad page metrics: {e}")))?;
    if !(m.dpr.is_finite() && m.dpr > 0.0) {
        m.dpr = 1.0;
    }
    Ok(m)
}

/* ------------------------------------------------------------- guides --- */

/// A ruler guide: `h` is a horizontal line at viewport y = `pos`, `v` a vertical one at x = `pos`
/// (page CSS pixels from the viewport's corner, what the rulers measure). `live` is the one being
/// dragged, `removing` one let go over its ruler would be removed.
#[derive(Debug, Clone, PartialEq, Deserialize, Serialize)]
pub struct GuideLine {
    axis: String,
    pos: f64,
    #[serde(default)]
    live: bool,
    #[serde(default)]
    removing: bool,
}

fn clean_guides(guides: Vec<GuideLine>) -> ApiResult<Vec<GuideLine>> {
    if guides.len() > MAX_GUIDES {
        return Err(api_err(400, format!("Too many guides (at most {MAX_GUIDES})")));
    }
    guides
        .into_iter()
        .map(|g| {
            if g.axis != "h" && g.axis != "v" {
                return Err(api_err(400, "A guide's axis is 'h' or 'v'"));
            }
            if !g.pos.is_finite() || g.pos < 0.0 || g.pos > MAX_GUIDE_POS {
                return Err(api_err(400, "Bad guide position"));
            }
            Ok(GuideLine { pos: (g.pos * 100.0).round() / 100.0, ..g })
        })
        .collect()
}

/// Draws the stored guides in the page (our isolated world's overlay), at the current zoom so a
/// line stays one screen pixel thick.
async fn apply_guides(app: &AppHandle, wv: &Webview) -> ApiResult<()> {
    let state = app.state::<Preview>();
    let _turn = state.guides_lock.lock().await;
    let payload = {
        let i = state.inner.lock().unwrap();
        json!({ "list": i.guides, "visible": i.guides_visible, "zoom": if i.zoom > 0.0 { i.zoom } else { 1.0 } })
    };
    run_quick(app, wv, &format!("__altair.guides({payload})")).await.map(|_| ())
}

/// Runs `work` (a capture) with our overlay (guides, pick highlight) out of the picture.
async fn without_overlay<T>(app: &AppHandle, wv: &Webview, work: impl Future<Output = ApiResult<T>>) -> ApiResult<T> {
    let shown = {
        let i = inner(app);
        i.pick || (i.guides_visible && !i.guides.is_empty())
    };
    if !shown {
        return work.await;
    }
    // Resolves once the page has painted without it.
    let _ = run_quick(app, wv, "__altair.hold(true)").await;
    let out = work.await;
    let _ = run_quick(app, wv, "__altair.hold(false)").await;
    out
}

/* -------------------------------------------------------- screenshots --- */

/// A rectangle in document CSS pixels.
#[derive(Debug, Clone, Copy, PartialEq, Deserialize)]
pub struct Clip {
    pub(crate) x: f64,
    pub(crate) y: f64,
    pub(crate) width: f64,
    pub(crate) height: f64,
}

/// The factor that brings `width`×`height` down to `max` on its longest side (never up).
pub fn fit_scale(width: f64, height: f64, max: f64) -> f64 {
    let longest = width.max(height);
    if longest <= max || longest <= 0.0 { 1.0 } else { max / longest }
}

/// `clip` grown by `pad` on every side and kept inside the document.
fn padded(clip: Clip, pad: f64, m: &Metrics) -> Clip {
    let x0 = (clip.x - pad).max(0.0);
    let y0 = (clip.y - pad).max(0.0);
    let x1 = (clip.x + clip.width + pad).min(m.content_width.max(clip.x + clip.width));
    let y1 = (clip.y + clip.height + pad).min(m.content_height.max(clip.y + clip.height));
    Clip { x: x0, y: y0, width: (x1 - x0).max(0.0), height: (y1 - y0).max(0.0) }
}

fn inside_viewport(clip: Clip, m: &Metrics) -> bool {
    clip.x >= m.scroll_x && clip.y >= m.scroll_y && clip.x + clip.width <= m.scroll_x + m.width && clip.y + clip.height <= m.scroll_y + m.height
}

/// PNG for small images, JPEG for the rest.
fn use_png(width: f64, height: f64) -> bool {
    width * height <= SMALL_AREA
}

/// Width and height from a PNG or JPEG header.
pub fn image_size(bytes: &[u8]) -> Option<(u32, u32)> {
    if bytes.starts_with(b"\x89PNG\r\n\x1a\n") && bytes.len() >= 24 {
        let w = u32::from_be_bytes(bytes[16..20].try_into().ok()?);
        let h = u32::from_be_bytes(bytes[20..24].try_into().ok()?);
        return Some((w, h));
    }
    if bytes.starts_with(&[0xFF, 0xD8]) {
        let mut i = 2;
        while i + 4 <= bytes.len() {
            if bytes[i] != 0xFF {
                i += 1;
                continue;
            }
            let marker = bytes[i + 1];
            if marker == 0xFF {
                i += 1;
                continue;
            }
            if marker == 0xD8 || marker == 0x01 || (0xD0..=0xD7).contains(&marker) {
                i += 2;
                continue;
            }
            let len = u16::from_be_bytes([bytes[i + 2], bytes[i + 3]]) as usize;
            let sof = matches!(marker, 0xC0..=0xCF) && !matches!(marker, 0xC4 | 0xC8 | 0xCC);
            if sof && i + 9 <= bytes.len() {
                let h = u16::from_be_bytes([bytes[i + 5], bytes[i + 6]]) as u32;
                let w = u16::from_be_bytes([bytes[i + 7], bytes[i + 8]]) as u32;
                return Some((w, h));
            }
            i += 2 + len;
        }
    }
    None
}

#[derive(Debug, Clone, Serialize)]
pub struct Shot {
    mime: &'static str,
    data: String,
    width: u32,
    height: u32,
    /// What the image shows, in viewport CSS pixels (the rulers' and `preview_inspect`'s
    /// coordinates: the document position minus the scroll).
    area: Area,
    /// The viewport's CSS size and scroll position when it was taken.
    viewport: Area,
}

#[derive(Debug, Clone, Copy, Serialize)]
pub struct Area {
    x: f64,
    y: f64,
    width: f64,
    height: f64,
}

/// The WebView2 zoom factor the preview is at.
pub(crate) fn zoom(app: &AppHandle) -> f64 {
    let z = inner(app).zoom;
    if z > 0.0 { z } else { 1.0 }
}

/// CDP's screenshot clip in device-independent pixels (CSS pixels × zoom) and its scale, for one
/// image pixel per CSS pixel (times `fit`). CDP renders at `scale × devicePixelRatio ÷ zoom`.
fn cdp_clip(clip: Clip, fit: f64, dpr: f64, zoom: f64) -> Value {
    json!({ "x": clip.x * zoom, "y": clip.y * zoom, "width": clip.width * zoom, "height": clip.height * zoom, "scale": fit / dpr })
}

/// Captures `clip` (document CSS pixels) at one image pixel per CSS pixel, scaled down to
/// `MAX_SIDE`. Input coordinates are CSS pixels, so the model can click what it sees.
pub(crate) async fn capture(wv: &Webview, clip: Clip, m: &Metrics, zoom: f64, beyond_viewport: bool) -> ApiResult<Shot> {
    if clip.width < 1.0 || clip.height < 1.0 {
        return Err(api_err(422, "There's nothing to capture (the area has no size)"));
    }
    let fit = fit_scale(clip.width, clip.height, MAX_SIDE);
    let png = use_png(clip.width * fit, clip.height * fit);
    let mut params = json!({
        "format": if png { "png" } else { "jpeg" },
        "clip": cdp_clip(clip, fit, m.dpr, zoom),
        "captureBeyondViewport": beyond_viewport,
        "fromSurface": true,
    });
    if !png {
        params["quality"] = json!(JPEG_QUALITY);
    }
    let reply = devtools::call(wv, "Page.captureScreenshot", params).await?;
    let data = reply["data"].as_str().ok_or_else(|| api_err(500, "The screenshot came back empty"))?.to_string();
    let bytes = base64::engine::general_purpose::STANDARD.decode(&data).map_err(|e| api_err(500, format!("Bad screenshot data: {e}")))?;
    let (width, height) = image_size(&bytes).unwrap_or(((clip.width * fit).round() as u32, (clip.height * fit).round() as u32));
    Ok(Shot {
        mime: if png { "image/png" } else { "image/jpeg" },
        data,
        width,
        height,
        area: Area { x: clip.x - m.scroll_x, y: clip.y - m.scroll_y, width: clip.width, height: clip.height },
        viewport: Area { x: m.scroll_x, y: m.scroll_y, width: m.width, height: m.height },
    })
}

/* ------------------------------------------------------------- picking --- */

/// What our page script reports through the binding: a pick, Esc in pick mode, a shortcut, or
/// what the recording's tracer saw.
fn on_report(app: &AppHandle, params: &Value) {
    if params["name"] != BINDING {
        return;
    }
    let Some(message) = params["payload"].as_str().and_then(|p| serde_json::from_str::<Value>(p).ok()) else { return };
    match message["type"].as_str() {
        Some("pick") => {
            let app = app.clone();
            tauri::async_runtime::spawn(async move { picked(&app, message).await });
        }
        Some("cancel") => {
            inner(app).pick = false;
            emit(app, "preview://pick-cancelled", Value::Null);
        }
        // The recording's tracer (`recording.rs`).
        Some("rec" | "viewport") => recording::on_report(app, &message),
        Some("key") => emit(app, "preview://key", key_event(&message)),
        _ => {}
    }
}

/// A shortcut pressed in the page, for the UI: P (pick), Shift+R (rulers), Shift+Alt+R (record)
/// and Esc (stop recording; the script only sends it while a recording runs).
fn key_event(message: &Value) -> Value {
    let flag = |k: &str| message[k].as_bool().unwrap_or(false);
    match message["key"].as_str() {
        Some("Escape") => json!({ "key": "Escape" }),
        Some("R") if flag("alt") => json!({ "key": "R", "shift": true, "alt": true }),
        Some("R") => json!({ "key": "R", "shift": flag("shift") }),
        _ => json!({ "key": "p", "shift": flag("shift") }),
    }
}

async fn picked(app: &AppHandle, message: Value) {
    if !inner(app).pick {
        return;
    }
    let Ok(wv) = webview(app) else { return };
    let screenshot = match serde_json::from_value::<Clip>(message["clip"].clone()) {
        Ok(clip) => match metrics(app, &wv).await {
            Ok(m) => {
                let clip = padded(clip, CLIP_PAD, &m);
                without_overlay(app, &wv, capture(&wv, clip, &m, zoom(app), !inside_viewport(clip, &m))).await.ok()
            }
            Err(_) => None,
        },
        Err(_) => None,
    };
    let text = |key: &str, max: usize| cut(message[key].as_str().unwrap_or_default(), max);
    let styles: serde_json::Map<String, Value> = message["styles"]
        .as_object()
        .map(|o| o.iter().filter(|(_, v)| v.is_string()).take(40).map(|(k, v)| (cut(k, 60), json!(cut(v.as_str().unwrap_or_default(), 300)))).collect())
        .unwrap_or_default();
    let num = |v: &Value| v.as_f64().filter(|n| n.is_finite()).unwrap_or(0.0);
    let b = &message["box"];
    emit(
        app,
        "preview://picked",
        json!({
            "selector": text("selector", MAX_SELECTOR),
            "tag": text("tag", 60),
            "box": { "x": num(&b["x"]), "y": num(&b["y"]), "width": num(&b["width"]), "height": num(&b["height"]) },
            "html": text("html", 2100),
            "styles": styles,
            "screenshot": screenshot,
        }),
    );
}

/* -------------------------------------------------------------- state --- */

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PreviewState {
    open: bool,
    url: String,
    title: String,
    loading: bool,
    can_back: bool,
    can_forward: bool,
}

async fn read_state(app: &AppHandle) -> PreviewState {
    let closed = PreviewState { open: false, url: String::new(), title: String::new(), loading: false, can_back: false, can_forward: false };
    let Some(wv) = app.get_webview(LABEL) else { return closed };
    let read = devtools::on_ui(&wv, |core, tx| {
        // SAFETY: COM calls on the UI thread; `take_pwstr` frees the strings.
        let (url, title, back, forward) = unsafe {
            let mut url = PWSTR::null();
            let _ = core.Source(&mut url);
            let mut title = PWSTR::null();
            let _ = core.DocumentTitle(&mut title);
            let mut back = BOOL::default();
            let _ = core.CanGoBack(&mut back);
            let mut forward = BOOL::default();
            let _ = core.CanGoForward(&mut forward);
            (take_pwstr(url), take_pwstr(title), back.as_bool(), forward.as_bool())
        };
        let _ = tx.send(Ok((url, title, back, forward)));
    })
    .await;
    match read {
        Ok((url, title, can_back, can_forward)) => {
            PreviewState { open: true, url, title, loading: inner(app).loading, can_back, can_forward }
        }
        Err(_) => closed,
    }
}

fn emit_state(app: &AppHandle) {
    let app = app.clone();
    tauri::async_runtime::spawn(async move {
        let state = read_state(&app).await;
        let _ = app.emit_to("main", "preview://state", state);
    });
}

/// Closes the preview (with the main window, or from the UI).
pub fn close(app: &AppHandle) {
    recording::abort(app, recording::Reason::Closed);
    // The side-by-side pages go with it.
    sidebyside::close(app);
    if let Some(wv) = app.get_webview(LABEL) {
        let _ = wv.close();
    }
    app.state::<Preview>().reset();
}

/* ----------------------------------------------------------- commands --- */

#[derive(Debug, Serialize)]
pub struct Opened {
    url: String,
}

#[tauri::command]
pub async fn preview_open(app: AppHandle, state: State<'_, Preview>, url: String, bounds: Bounds, scale: Option<f64>) -> ApiResult<Opened> {
    let url = local_url(&url)?;
    let bounds = bounds.check()?;
    let scale = clean_scale(scale)?;
    let _creating = state.open_lock.lock().await;
    state.inner.lock().unwrap().zoom = scale;
    let wv = match app.get_webview(LABEL) {
        Some(wv) => {
            wv.set_bounds(bounds.rect()).map_err(|e| api_err(500, e.to_string()))?;
            let _ = wv.set_zoom(scale);
            let _ = wv.show();
            wv
        }
        None => create(&app, bounds, scale).await?,
    };
    wv.navigate(url.clone()).map_err(|e| api_err(500, format!("Could not open {url}: {e}")))?;
    Ok(Opened { url: url.to_string() })
}

#[tauri::command]
pub async fn preview_bounds(app: AppHandle, state: State<'_, Preview>, bounds: Bounds, scale: Option<f64>, visible: Option<bool>) -> ApiResult<()> {
    let wv = webview(&app)?;
    let bounds = bounds.check()?;
    wv.set_bounds(bounds.rect()).map_err(|e| api_err(500, e.to_string()))?;
    if let Some(scale) = scale {
        let scale = clean_scale(Some(scale))?;
        let changed = {
            let mut i = state.inner.lock().unwrap();
            let changed = (i.zoom - scale).abs() > 1e-6;
            i.zoom = scale;
            changed
        };
        if changed {
            wv.set_zoom(scale).map_err(|e| api_err(500, e.to_string()))?;
            // Lines are one screen pixel thick at any zoom.
            if !state.inner.lock().unwrap().guides.is_empty() {
                let (app, wv) = (app.clone(), wv.clone());
                tauri::async_runtime::spawn(async move {
                    let _ = apply_guides(&app, &wv).await;
                });
            }
        }
    }
    match visible {
        Some(false) => wv.hide(),
        _ => wv.show(),
    }
    .map_err(|e| api_err(500, e.to_string()))
}

#[tauri::command]
pub async fn preview_nav(app: AppHandle, action: Option<String>, url: Option<String>) -> ApiResult<Opened> {
    let wv = webview(&app)?;
    if let Some(url) = url {
        let url = local_url(&url)?;
        wv.navigate(url.clone()).map_err(|e| api_err(500, e.to_string()))?;
        return Ok(Opened { url: url.to_string() });
    }
    match action.as_deref() {
        Some("reload") => {
            let url = wv.url().map(|u| u.to_string()).unwrap_or_default();
            wv.reload().map_err(|e| api_err(500, e.to_string()))?;
            Ok(Opened { url })
        }
        Some(step @ ("back" | "forward")) => {
            let history = devtools::call(&wv, "Page.getNavigationHistory", json!({})).await?;
            let index = history["currentIndex"].as_i64().unwrap_or(0) + if step == "back" { -1 } else { 1 };
            let entry = usize::try_from(index).ok().and_then(|i| history["entries"].get(i)).filter(|e| e.is_object());
            let Some(entry) = entry else {
                return Err(api_err(400, if step == "back" { "There's no page to go back to" } else { "There's no page to go forward to" }));
            };
            devtools::call(&wv, "Page.navigateToHistoryEntry", json!({ "entryId": entry["id"] })).await?;
            Ok(Opened { url: entry["url"].as_str().unwrap_or_default().to_string() })
        }
        _ => Err(api_err(400, "Give a url, or an action: back, forward or reload")),
    }
}

#[tauri::command]
pub async fn preview_close(app: AppHandle) -> ApiResult<()> {
    close(&app);
    Ok(())
}

#[tauri::command]
pub async fn preview_screenshot(app: AppHandle, selector: Option<String>, full_page: Option<bool>) -> ApiResult<Shot> {
    let wv = webview(&app)?;
    let m = metrics(&app, &wv).await?;
    match selector.as_deref().map(str::trim).filter(|s| !s.is_empty()) {
        Some(selector) => {
            let selector = check_selector(selector)?;
            let reply = run_on(&app, &wv, selector, &format!("__altair.clip({})", js(selector))).await?;
            let clip: Clip = serde_json::from_value(reply["clip"].clone()).map_err(|e| api_err(500, e.to_string()))?;
            if clip.width < 1.0 || clip.height < 1.0 {
                return Err(api_err(422, format!("{selector} isn't visible (it has no size)")));
            }
            let clip = padded(clip, CLIP_PAD, &m);
            without_overlay(&app, &wv, capture(&wv, clip, &m, zoom(&app), !inside_viewport(clip, &m))).await
        }
        None if full_page == Some(true) => {
            let clip = Clip { x: 0.0, y: 0.0, width: m.content_width, height: m.content_height.min(MAX_FULL_HEIGHT) };
            without_overlay(&app, &wv, capture(&wv, clip, &m, zoom(&app), true)).await
        }
        None => {
            let clip = Clip { x: m.scroll_x, y: m.scroll_y, width: m.width, height: m.height };
            without_overlay(&app, &wv, capture(&wv, clip, &m, zoom(&app), false)).await
        }
    }
}

#[tauri::command]
pub async fn preview_guides(app: AppHandle, state: State<'_, Preview>, guides: Vec<GuideLine>, visible: bool) -> ApiResult<()> {
    let guides = clean_guides(guides)?;
    let wv = webview(&app)?;
    {
        let mut i = state.inner.lock().unwrap();
        i.guides = guides;
        i.guides_visible = visible;
    }
    apply_guides(&app, &wv).await
}

#[derive(Debug, Serialize)]
pub struct Clicked {
    clicked: String,
}

/// A real mouse click (moved, pressed, released) at a viewport point in CSS pixels.
async fn click_at(wv: &Webview, x: f64, y: f64) -> ApiResult<()> {
    for (kind, buttons) in [("mouseMoved", 0), ("mousePressed", 1), ("mouseReleased", 0)] {
        let mut event = json!({ "type": kind, "x": x, "y": y, "button": "left", "buttons": buttons, "pointerType": "mouse" });
        if kind != "mouseMoved" {
            event["clickCount"] = json!(1);
        } else {
            event["button"] = json!("none");
        }
        devtools::call(wv, "Input.dispatchMouseEvent", event).await?;
    }
    Ok(())
}

#[tauri::command]
pub async fn preview_click(app: AppHandle, selector: Option<String>, x: Option<f64>, y: Option<f64>) -> ApiResult<Clicked> {
    let wv = webview(&app)?;
    if let Some(selector) = selector.as_deref().map(str::trim).filter(|s| !s.is_empty()) {
        let selector = check_selector(selector)?;
        let target = run_on(&app, &wv, selector, &format!("__altair.target({})", js(selector))).await?;
        let (px, py) = (target["x"].as_f64().unwrap_or(0.0), target["y"].as_f64().unwrap_or(0.0));
        click_at(&wv, px, py).await?;
        let desc = target["desc"].as_str().unwrap_or(selector);
        let clicked = match target["covered"].as_str() {
            Some(cover) => format!("{desc}, but {cover} lies on top of it and got the click"),
            None => desc.to_string(),
        };
        return Ok(Clicked { clicked });
    }
    let (Some(x), Some(y)) = (x, y) else { return Err(api_err(400, "Give a selector, or x and y")) };
    if !(x.is_finite() && y.is_finite()) {
        return Err(api_err(400, "x and y must be numbers"));
    }
    let m = metrics(&app, &wv).await?;
    if x < 0.0 || y < 0.0 || x >= m.width || y >= m.height {
        return Err(api_err(400, format!("({x}, {y}) is outside the page's viewport ({}×{})", m.width, m.height)));
    }
    let at = run(&app, &wv, &format!("__altair.at({x}, {y})")).await?;
    click_at(&wv, x, y).await?;
    Ok(Clicked { clicked: at["desc"].as_str().map(str::to_string).unwrap_or_else(|| format!("nothing at ({x}, {y})")) })
}

#[tauri::command]
pub async fn preview_type(app: AppHandle, text: String, selector: Option<String>, submit: Option<bool>) -> ApiResult<()> {
    let wv = webview(&app)?;
    if text.chars().count() > MAX_TYPE {
        return Err(api_err(413, "That's too much text to type at once"));
    }
    if let Some(selector) = selector.as_deref().map(str::trim).filter(|s| !s.is_empty()) {
        let selector = check_selector(selector)?;
        run_on(&app, &wv, selector, &format!("__altair.focus({})", js(selector))).await?;
    }
    if !text.is_empty() {
        devtools::call(&wv, "Input.insertText", json!({ "text": text })).await?;
    }
    if submit == Some(true) {
        let key = json!({ "key": "Enter", "code": "Enter", "windowsVirtualKeyCode": 13, "nativeVirtualKeyCode": 13 });
        let mut down = key.clone();
        down["type"] = json!("keyDown");
        down["text"] = json!("\r");
        let mut up = key;
        up["type"] = json!("keyUp");
        devtools::call(&wv, "Input.dispatchKeyEvent", down).await?;
        devtools::call(&wv, "Input.dispatchKeyEvent", up).await?;
    }
    Ok(())
}

#[tauri::command]
pub async fn preview_scroll(app: AppHandle, x: Option<f64>, y: Option<f64>, selector: Option<String>) -> ApiResult<Value> {
    let wv = webview(&app)?;
    let num = |v: Option<f64>| v.filter(|n| n.is_finite()).map_or_else(|| "undefined".to_string(), |n| n.to_string());
    match selector.as_deref().map(str::trim).filter(|s| !s.is_empty()) {
        Some(selector) => {
            let selector = check_selector(selector)?;
            run_on(&app, &wv, selector, &format!("__altair.scroll({}, 0, 0)", js(selector))).await
        }
        None => run(&app, &wv, &format!("__altair.scroll(null, {}, {})", num(x), num(y))).await,
    }
}

/// Refreshes the page in place after files changed: `css` swaps the stylesheets named in `paths`
/// (all when empty) and returns how many; `html` patches the page from its file again and returns
/// "patched…", "same" or "reload" (scripts changed: only a reload shows that).
#[tauri::command]
pub async fn preview_refresh(app: AppHandle, kind: String, paths: Option<Vec<String>>) -> ApiResult<Value> {
    let wv = webview(&app)?;
    let expression = match kind.as_str() {
        "css" => {
            let paths: Vec<String> = paths.unwrap_or_default().into_iter().filter(|p| p.len() <= 1024).take(200).collect();
            format!("__altair.refreshCss({})", serde_json::to_string(&paths).unwrap_or_else(|_| "[]".into()))
        }
        "html" => "__altair.refreshHtml()".to_string(),
        _ => return Err(api_err(400, "kind must be css or html")),
    };
    run(&app, &wv, &expression).await
}

#[tauri::command]
pub async fn preview_inspect(app: AppHandle, selector: String) -> ApiResult<Value> {
    let wv = webview(&app)?;
    let selector = check_selector(&selector)?;
    run_on(&app, &wv, selector, &format!("__altair.inspect({})", js(selector))).await
}

#[derive(Debug, Serialize)]
pub struct ConsolePage {
    entries: Vec<Entry>,
    cursor: u64,
}

fn console_since(i: &Inner, since: u64) -> ConsolePage {
    ConsolePage { entries: i.console.iter().filter(|e| e.id > since).cloned().collect(), cursor: i.last_id }
}

#[tauri::command]
pub async fn preview_console(app: AppHandle, state: State<'_, Preview>, since: Option<f64>) -> ApiResult<ConsolePage> {
    webview(&app)?;
    let since = since.filter(|s| s.is_finite() && *s > 0.0).map_or(0, |s| s as u64);
    Ok(console_since(&state.inner.lock().unwrap(), since))
}

#[derive(Debug, Serialize)]
pub struct Problems {
    entries: Vec<Problem>,
    /// The last problem's id: later ones are new.
    cursor: u64,
    /// The document that shows now.
    doc: u64,
    url: String,
    unreachable: bool,
    /// The page's own HTTP status (0 = unknown) and a dev server's error overlay, as text.
    status: u64,
    overlay: Option<String>,
}

/// What went wrong in the document that shows now.
#[tauri::command]
pub async fn preview_problems(app: AppHandle) -> ApiResult<Problems> {
    let wv = webview(&app)?;
    let health = run(&app, &wv, "__altair.health()").await.unwrap_or(Value::Null);
    let url = read_state(&app).await.url;
    let i = inner(&app);
    Ok(Problems {
        entries: i.problems.iter().filter(|p| p.doc == i.doc).cloned().collect(),
        cursor: i.last_problem,
        doc: i.doc,
        url,
        unreachable: i.unreachable,
        status: health["status"].as_u64().unwrap_or(0),
        overlay: health["overlay"].as_str().map(|s| cut(s, MAX_CONSOLE_TEXT)),
    })
}

/// The size and scroll position a before/after pair is taken at (CSS pixels).
#[derive(Debug, Clone, Copy, Deserialize)]
pub struct View {
    x: f64,
    y: f64,
    width: f64,
    height: f64,
}

impl View {
    /// The zoomed page's size is rounded to whole screen pixels.
    fn fits(&self, m: &Metrics) -> bool {
        (self.width - m.width).abs() <= 3.0 && (self.height - m.height).abs() <= 3.0
    }

    fn check(self) -> ApiResult<Self> {
        let ok = [self.x, self.y, self.width, self.height].iter().all(|v| v.is_finite() && *v >= 0.0 && *v <= 1_000_000.0);
        if ok && self.width >= 1.0 && self.height >= 1.0 { Ok(self) } else { Err(api_err(400, "Bad view")) }
    }
}

/// A screenshot of what the page shows, without rulers and guides. With `view`: at that scroll
/// size and scroll position (the user's own are put back afterwards); the device may have been
/// switched in between. 409 when the page can't get that size: the pictures wouldn't line up.
#[tauri::command]
pub async fn preview_compare_shot(app: AppHandle, view: Option<View>) -> ApiResult<Shot> {
    let wv = webview(&app)?;
    let view = view.map(View::check).transpose()?;
    let m = metrics(&app, &wv).await?;
    let Some(v) = view.filter(|v| !v.fits(&m)) else { return shot_at(&app, &wv, view, &m).await };
    // The override is in device-independent pixels and includes the scrollbar.
    let bar = run(&app, &wv, "innerWidth - document.documentElement.clientWidth").await?.as_f64().unwrap_or(0.0).clamp(0.0, 40.0);
    let z = zoom(&app);
    let size = json!({ "width": ((v.width + bar) * z).round(), "height": (v.height * z).round(), "deviceScaleFactor": 0, "mobile": false });
    let taken = async {
        devtools::call(&wv, "Emulation.setDeviceMetricsOverride", size).await?;
        let _ = run_quick(&app, &wv, "__altair.painted()").await;
        // Layouts that follow the width with a transition.
        tokio::time::sleep(std::time::Duration::from_millis(250)).await;
        let now = metrics(&app, &wv).await?;
        if !v.fits(&now) {
            return Err(api_err(409, "The preview has another size now"));
        }
        shot_at(&app, &wv, view, &now).await
    }
    .await;
    let _ = devtools::call(&wv, "Emulation.clearDeviceMetricsOverride", json!({})).await;
    let _ = run(&app, &wv, &format!("__altair.scroll(null, {}, {})", m.scroll_x, m.scroll_y)).await;
    taken
}

/// The viewport at `view`'s scroll position; `m`: the page as it is now.
async fn shot_at(app: &AppHandle, wv: &Webview, view: Option<View>, m: &Metrics) -> ApiResult<Shot> {
    let moved = view.filter(|v| (v.x - m.scroll_x).abs() > 1.0 || (v.y - m.scroll_y).abs() > 1.0);
    without_overlay(app, wv, async {
        let Some(v) = moved else {
            let clip = Clip { x: m.scroll_x, y: m.scroll_y, width: m.width, height: m.height };
            return capture(wv, clip, m, zoom(app), false).await;
        };
        run(app, wv, &format!("__altair.scroll(null, {}, {})", v.x, v.y)).await?;
        let shot = async {
            // The page paints at the new position first (sticky headers, lazy pictures).
            let _ = run_quick(app, wv, "__altair.painted()").await;
            let at = metrics(app, wv).await?;
            capture(wv, Clip { x: at.scroll_x, y: at.scroll_y, width: at.width, height: at.height }, &at, zoom(app), false).await
        }
        .await;
        let _ = run(app, wv, &format!("__altair.scroll(null, {}, {})", m.scroll_x, m.scroll_y)).await;
        shot
    })
    .await
}

#[tauri::command]
pub async fn preview_pick(app: AppHandle, state: State<'_, Preview>, on: bool) -> ApiResult<()> {
    let Some(wv) = app.get_webview(LABEL) else {
        state.inner.lock().unwrap().pick = false;
        return if on { Err(not_open()) } else { Ok(()) };
    };
    state.inner.lock().unwrap().pick = on;
    run(&app, &wv, &format!("__altair.pick({on})")).await?;
    if on {
        let _ = wv.set_focus();
    }
    Ok(())
}

#[tauri::command]
pub async fn preview_state(app: AppHandle) -> ApiResult<PreviewState> {
    Ok(read_state(&app).await)
}

/* --------------------------------------------------------- dev server --- */

#[derive(Debug, PartialEq, Serialize)]
pub struct DevCommand {
    command: String,
    script: String,
}

/// The package manager a project uses: its `packageManager` field, else its lockfile, else npm.
fn package_manager(root: &Path, package: &Value) -> &'static str {
    let declared = package["packageManager"].as_str().unwrap_or_default();
    for pm in ["pnpm", "yarn", "bun", "npm"] {
        if declared.starts_with(&format!("{pm}@")) {
            return pm;
        }
    }
    let locks: [(&str, &'static str); 6] = [
        ("bun.lock", "bun"),
        ("bun.lockb", "bun"),
        ("pnpm-lock.yaml", "pnpm"),
        ("yarn.lock", "yarn"),
        ("package-lock.json", "npm"),
        ("npm-shrinkwrap.json", "npm"),
    ];
    locks.iter().find(|(file, _)| root.join(file).is_file()).map_or("npm", |(_, pm)| pm)
}

/// The command that starts a project's dev server: its `dev` script, else `start`.
pub fn dev_command_in(root: &Path) -> Option<DevCommand> {
    let package: Value = serde_json::from_str(&fs::read_to_string(root.join("package.json")).ok()?).ok()?;
    let scripts = package["scripts"].as_object()?;
    let script = ["dev", "start"].into_iter().find(|s| scripts.get(*s).and_then(Value::as_str).is_some_and(|v| !v.trim().is_empty()))?;
    let command = match package_manager(root, &package) {
        "npm" => format!("npm run {script}"),
        pm => format!("{pm} {script}"),
    };
    Some(DevCommand { command, script: script.to_string() })
}

#[tauri::command]
pub async fn find_dev_command(ws: State<'_, workspace::Workspaces>, root: String) -> ApiResult<Option<DevCommand>> {
    let root = workspace::open_root(&ws.folders(), &root)?;
    tokio::task::spawn_blocking(move || dev_command_in(&root)).await.map_err(|e| api_err(500, e.to_string()))
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::path::PathBuf;

    #[test]
    fn only_local_addresses() {
        for ok in [
            "http://localhost:3000/",
            "https://localhost/app?x=1",
            "http://127.0.0.1:5173",
            "http://[::1]:8080/",
            "http://my-app.localhost:3000",
            "http://LOCALHOST:3000",
            "localhost:5173",
            "127.0.0.1:8000/path",
        ] {
            assert!(local_url(ok).is_ok(), "{ok} should be allowed");
        }
        for bad in [
            "https://example.com",
            "http://localhost.example.com",
            "http://evil.com/?localhost",
            "http://localhost@evil.com/",
            "http://user:pass@localhost:3000",
            "file:///C:/Windows/win.ini",
            "ftp://localhost/",
            "javascript:alert(1)",
            "http://10.0.0.5:3000",
            "http://192.168.1.2",
            "http://0.0.0.0:3000",
            "http://tauri.localhost/",
            "https://ipc.localhost/plugin",
            "http://asset.localhost/x",
            "",
        ] {
            let err = local_url(bad).expect_err(bad);
            assert_eq!(err.status, 400);
            assert_eq!(err.message, "The preview only opens local addresses");
        }
    }

    #[test]
    fn navigation_check() {
        assert!(may_navigate(&Url::parse("about:blank").unwrap()));
        assert!(may_navigate(&Url::parse("http://localhost:3000/next").unwrap()));
        assert!(!may_navigate(&Url::parse("https://www.google.com/").unwrap()));
        assert!(!may_navigate(&Url::parse("data:text/html,hi").unwrap()));
        assert!(!may_navigate(&Url::parse("about:srcdoc").unwrap()));
        assert!(!may_navigate(&Url::parse("http://tauri.localhost/index.html").unwrap()));
    }

    #[test]
    fn screenshot_scaling() {
        assert_eq!(fit_scale(1280.0, 800.0, 1568.0), 1.0);
        assert_eq!(fit_scale(1568.0, 400.0, 1568.0), 1.0);
        assert!((fit_scale(3136.0, 1000.0, 1568.0) - 0.5).abs() < 1e-9);
        assert!((fit_scale(390.0, 6272.0, 1568.0) - 0.25).abs() < 1e-9);
        assert_eq!(fit_scale(0.0, 0.0, 1568.0), 1.0);
        // A small crop is PNG, a viewport JPEG.
        assert!(use_png(320.0, 48.0));
        // At 50 % zoom on a 100 % display (devicePixelRatio 0.5) the clip is in device-independent
        // pixels and the scale doubles back to one image pixel per CSS pixel.
        let c = cdp_clip(Clip { x: 10.0, y: 20.0, width: 100.0, height: 50.0 }, 1.0, 0.5, 0.5);
        assert_eq!(c, json!({ "x": 5.0, "y": 10.0, "width": 50.0, "height": 25.0, "scale": 2.0 }));
        // At 150 % display scaling and no zoom: CSS clip, scale 1 / 1.5.
        let c = cdp_clip(Clip { x: 10.0, y: 20.0, width: 100.0, height: 50.0 }, 1.0, 1.5, 1.0);
        assert_eq!(c["x"], json!(10.0));
        assert!((c["scale"].as_f64().unwrap() - 1.0 / 1.5).abs() < 1e-9);
        assert!(!use_png(1440.0, 900.0));
    }

    #[test]
    fn clips_are_padded_inside_the_document() {
        let m = Metrics { dpr: 1.0, scroll_x: 0.0, scroll_y: 0.0, width: 800.0, height: 600.0, content_width: 800.0, content_height: 2000.0 };
        let c = padded(Clip { x: 4.0, y: 100.0, width: 50.0, height: 20.0 }, 8.0, &m);
        assert_eq!(c, Clip { x: 0.0, y: 92.0, width: 62.0, height: 36.0 });
        let edge = padded(Clip { x: 780.0, y: 1990.0, width: 20.0, height: 10.0 }, 8.0, &m);
        assert_eq!(edge, Clip { x: 772.0, y: 1982.0, width: 28.0, height: 18.0 });
        assert!(inside_viewport(c, &m));
        assert!(!inside_viewport(edge, &m));
    }

    #[test]
    fn reads_image_sizes() {
        let mut png = b"\x89PNG\r\n\x1a\n\0\0\0\rIHDR".to_vec();
        png.extend_from_slice(&640u32.to_be_bytes());
        png.extend_from_slice(&480u32.to_be_bytes());
        assert_eq!(image_size(&png), Some((640, 480)));
        // SOI, an APP0 segment, then SOF0 with height 300 and width 500.
        let jpeg = [
            0xFF, 0xD8, 0xFF, 0xE0, 0x00, 0x04, 0x00, 0x00, 0xFF, 0xC0, 0x00, 0x11, 0x08, 0x01, 0x2C, 0x01, 0xF4, 0x03,
        ];
        assert_eq!(image_size(&jpeg), Some((500, 300)));
        assert_eq!(image_size(b"GIF89a"), None);
    }

    #[test]
    fn maps_page_errors() {
        assert!(page_error(&json!({ "x": 1, "y": 2 }), "a").is_none());
        let none = page_error(&json!({ "error": "none" }), "#missing").unwrap();
        assert_eq!((none.status, none.message.as_str()), (404, "No element matches #missing"));
        let syntax = page_error(&json!({ "error": "syntax", "message": "bad" }), "a[").unwrap();
        assert_eq!((syntax.status, syntax.message.as_str()), (400, "a[ isn't a valid CSS selector"));
        let hidden = page_error(&json!({ "error": "hidden", "desc": "button.go" }), "button").unwrap();
        assert_eq!(hidden.status, 422);
        assert!(hidden.message.starts_with("button.go"));
        assert_eq!(page_error(&json!({ "error": "focus" }), "div").unwrap().status, 400);
        assert_eq!(check_selector("  ").unwrap_err().status, 400);
        assert_eq!(check_selector(&"a".repeat(2000)).unwrap_err().status, 400);
        // Selectors reach the script as JSON string literals, so quotes can't break out.
        assert_eq!(js(r#"a"); alert(1); ("#), r#""a\"); alert(1); (""#);
    }

    #[test]
    fn console_text() {
        assert_eq!(remote_text(&json!({ "type": "string", "value": "hi" })), "hi");
        assert_eq!(remote_text(&json!({ "type": "number", "value": 42 })), "42");
        assert_eq!(remote_text(&json!({ "type": "number", "unserializableValue": "NaN" })), "NaN");
        assert_eq!(remote_text(&json!({ "type": "undefined" })), "undefined");
        assert_eq!(remote_text(&json!({ "type": "object", "subtype": "null", "value": null })), "null");
        let obj = json!({ "type": "object", "description": "Object", "preview": { "type": "object", "overflow": false, "properties": [
            { "name": "a", "type": "number", "value": "1" }, { "name": "b", "type": "string", "value": "x" } ] } });
        assert_eq!(remote_text(&obj), r#"{a: 1, b: "x"}"#);
        let arr = json!({ "type": "object", "subtype": "array", "preview": { "subtype": "array", "overflow": true, "properties": [
            { "name": "0", "type": "number", "value": "1" } ] } });
        assert_eq!(remote_text(&arr), "[1, …]");
        let err = json!({ "type": "object", "subtype": "error", "description": "Error: boom\n    at f", "preview": { "properties": [] } });
        assert_eq!(remote_text(&err), "Error: boom\n    at f");
        assert_eq!(console_level("warning"), "warn");
        assert_eq!(console_level("assert"), "error");
        assert_eq!(console_level("table"), "log");
        let ex = json!({ "text": "Uncaught", "exception": { "description": "TypeError: x is undefined\n    at f (app.js:1:2)" } });
        assert!(exception_text(&ex).starts_with("TypeError: x is undefined"));
        assert_eq!(exception_text(&json!({ "text": "Uncaught", "url": "http://localhost/a.js", "lineNumber": 9 })), "Uncaught (http://localhost/a.js:10)");
    }

    #[test]
    fn guide_arguments() {
        let g = |axis: &str, pos: f64| GuideLine { axis: axis.into(), pos, live: false, removing: false };
        let ok = clean_guides(vec![g("h", 0.0), g("v", 120.456), g("h", 100_000.0)]).unwrap();
        assert_eq!(ok.iter().map(|g| g.pos).collect::<Vec<_>>(), [0.0, 120.46, 100_000.0]);
        assert!(clean_guides(Vec::new()).unwrap().is_empty());
        for bad in [g("x", 10.0), g("", 10.0), g("H", 10.0), g("h", -1.0), g("v", f64::NAN), g("v", f64::INFINITY), g("h", 100_001.0)] {
            assert_eq!(clean_guides(vec![bad.clone()]).expect_err(&format!("{bad:?}")).status, 400);
        }
        assert_eq!(clean_guides(vec![g("h", 1.0); MAX_GUIDES]).unwrap().len(), MAX_GUIDES);
        assert_eq!(clean_guides(vec![g("h", 1.0); MAX_GUIDES + 1]).unwrap_err().status, 400);
        // From the UI's JSON, `live` and `removing` optional.
        let parsed: Vec<GuideLine> = serde_json::from_value(json!([{ "axis": "v", "pos": 5 }, { "axis": "h", "pos": 9, "live": true }])).unwrap();
        assert!(!parsed[0].live && parsed[1].live);
    }

    #[test]
    fn page_shortcuts() {
        assert_eq!(key_event(&json!({ "type": "key", "key": "R", "shift": true, "alt": true })), json!({ "key": "R", "shift": true, "alt": true }));
        assert_eq!(key_event(&json!({ "type": "key", "key": "R", "shift": true })), json!({ "key": "R", "shift": true }));
        assert_eq!(key_event(&json!({ "type": "key", "key": "Escape" })), json!({ "key": "Escape" }));
        assert_eq!(key_event(&json!({ "type": "key", "key": "p", "shift": false })), json!({ "key": "p", "shift": false }));
        // Anything else is P, as before.
        assert_eq!(key_event(&json!({ "type": "key", "key": "<script>" })), json!({ "key": "p", "shift": false }));
    }

    #[test]
    fn console_cursor() {
        let mut i = Inner::default();
        for n in 1..=3 {
            i.last_id = n;
            i.console.push_back(Entry { id: n, level: "log".into(), text: format!("{n}"), at: 0 });
        }
        let page = console_since(&i, 1);
        assert_eq!(page.entries.iter().map(|e| e.text.as_str()).collect::<Vec<_>>(), ["2", "3"]);
        assert_eq!(page.cursor, 3);
        assert!(console_since(&i, 3).entries.is_empty());
    }

    #[test]
    fn problems_are_kept_once_per_document() {
        let mut i = Inner { doc: 1, ..Inner::default() };
        i.push_problem("console", "boom", "", vec![]);
        i.push_problem("exception", "boom", "", vec![]);
        i.push_problem("console", "boom", "", vec![]);
        assert_eq!(i.problems.iter().map(|p| (p.id, p.kind)).collect::<Vec<_>>(), [(2, "exception"), (3, "console")]);
        // The same text after a reload is a new one: it is what tells an error came back.
        i.doc = 2;
        i.push_problem("console", "boom", "", vec![]);
        assert_eq!(i.problems.iter().filter(|p| p.doc == 2).count(), 1);
        assert_eq!(i.problems.len(), 3);
        for n in 0..MAX_PROBLEMS * 2 {
            i.push_problem("console", &format!("error {n}"), "", vec![]);
        }
        assert_eq!(i.problems.len(), MAX_PROBLEMS);
        i.push_problem("console", &"x".repeat(MAX_CONSOLE_TEXT * 2), "", vec![]);
        assert_eq!(i.problems.back().unwrap().text.chars().count(), MAX_CONSOLE_TEXT + 1);
    }

    #[test]
    fn stack_scripts() {
        let trace = json!({ "callFrames": [
            { "url": "http://localhost/a.js", "lineNumber": 1 }, { "url": "" }, { "url": "http://localhost/a.js", "lineNumber": 9 }, { "url": "https://cdn.example/x.js" } ] });
        assert_eq!(stack_urls(&trace), ["http://localhost/a.js", "https://cdn.example/x.js"]);
        assert!(stack_urls(&Value::Null).is_empty());
    }

    #[test]
    fn compare_views() {
        let v = |width: f64, y: f64| View { x: 0.0, y, width, height: 700.0 };
        assert!(v(390.0, 1200.0).check().is_ok());
        for bad in [v(0.0, 0.0), v(f64::NAN, 0.0), v(390.0, -1.0), v(390.0, f64::INFINITY)] {
            assert_eq!(bad.check().unwrap_err().status, 400);
        }
    }

    struct Temp(PathBuf);

    impl Temp {
        fn new(name: &str) -> Self {
            let dir = std::env::temp_dir().join(format!("altair-preview-{name}-{}", std::process::id()));
            let _ = fs::remove_dir_all(&dir);
            fs::create_dir_all(&dir).unwrap();
            Temp(dir)
        }

        fn file(&self, name: &str, content: &str) -> &Self {
            fs::write(self.0.join(name), content).unwrap();
            self
        }
    }

    impl Drop for Temp {
        fn drop(&mut self) {
            let _ = fs::remove_dir_all(&self.0);
        }
    }

    fn found(t: &Temp) -> Option<(String, String)> {
        dev_command_in(&t.0).map(|d| (d.command, d.script))
    }

    #[test]
    fn finds_the_dev_command() {
        let t = Temp::new("npm");
        assert_eq!(found(&t), None);
        t.file("package.json", r#"{ "scripts": { "build": "vite build" } }"#);
        assert_eq!(found(&t), None);
        t.file("package.json", r#"{ "scripts": { "start": "node server.js", "dev": "vite" } }"#);
        assert_eq!(found(&t), Some(("npm run dev".into(), "dev".into())));
        t.file("package.json", r#"{ "scripts": { "start": "next start", "dev": " " } }"#);
        assert_eq!(found(&t), Some(("npm run start".into(), "start".into())));
        t.file("package.json", "{ not json");
        assert_eq!(found(&t), None);

        let t = Temp::new("pnpm");
        t.file("package.json", r#"{ "scripts": { "dev": "vite" } }"#).file("pnpm-lock.yaml", "");
        assert_eq!(found(&t), Some(("pnpm dev".into(), "dev".into())));

        let t = Temp::new("yarn");
        t.file("package.json", r#"{ "scripts": { "dev": "vite" } }"#).file("yarn.lock", "");
        assert_eq!(found(&t), Some(("yarn dev".into(), "dev".into())));

        let t = Temp::new("bun");
        t.file("package.json", r#"{ "scripts": { "dev": "vite" } }"#).file("bun.lockb", "");
        assert_eq!(found(&t), Some(("bun dev".into(), "dev".into())));

        // The packageManager field wins over a stray lockfile.
        let t = Temp::new("declared");
        t.file("package.json", r#"{ "packageManager": "pnpm@9.1.0", "scripts": { "dev": "vite" } }"#).file("package-lock.json", "{}");
        assert_eq!(found(&t), Some(("pnpm dev".into(), "dev".into())));
    }
}

//! Altair desktop backend.
//!
//! API keys never reach the webview: they live in Windows Credential Manager
//! and every provider call is made from Rust. Replies stream to the UI as
//! provider-neutral events (see `providers.rs`) over a Tauri channel.

mod attachments;
mod audit;
mod backup;
mod checkpoints;
mod claude;
mod commands;
mod desktop;
mod devtools;
mod export;
mod git;
mod git_sync;
mod github;
mod local_context;
mod local_errors;
mod mcp;
mod preview;
mod project;
mod providers;
mod recording;
mod search;
mod serve;
mod sidebyside;
mod web;
mod workspace;

use std::{
    collections::HashMap,
    path::PathBuf,
    sync::{
        atomic::{AtomicBool, Ordering},
        Arc, Mutex,
    },
    time::{Duration, Instant},
};

use futures_util::StreamExt;
use providers::{Event, Kind, Provider, SseState};
use serde::{Deserialize, Serialize};
use serde_json::Value;
use tauri::{ipc::Channel, AppHandle, Manager, State};
use tokio::sync::Notify;

/// The splash intro plays at least this long before the main window shows.
const MIN_SPLASH: Duration = Duration::from_millis(2600);
const OUTRO: Duration = Duration::from_millis(480);

#[derive(Debug, Serialize)]
struct ApiError {
    message: String,
    status: u16,
    /// The server's own words, when `message` is a plain rewording of them (local servers).
    #[serde(skip_serializing_if = "Option::is_none")]
    detail: Option<String>,
    /// What went wrong, for the UI to offer a fix (`local_errors::Cause::code`).
    #[serde(skip_serializing_if = "Option::is_none")]
    code: Option<&'static str>,
}

fn api_err(status: u16, message: impl Into<String>) -> ApiError {
    ApiError { message: message.into(), status, detail: None, code: None }
}

type ApiResult<T> = Result<T, ApiError>;

struct AppState {
    http: reqwest::Client,
    /// Keys per provider id, loaded lazily.
    keys: Mutex<HashMap<&'static str, Option<String>>>,
    /// Addresses and names the user set for local and custom providers.
    config: Mutex<Config>,
    config_path: Mutex<Option<PathBuf>>,
    streams: Mutex<HashMap<String, Arc<Notify>>>,
    started: Instant,
    revealed: AtomicBool,
}

/// Saved as providers.json in the app's config folder. Holds no secrets.
#[derive(Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct Config {
    #[serde(default)]
    urls: HashMap<String, String>,
    #[serde(default)]
    custom_name: Option<String>,
}

impl AppState {
    fn base_url(&self, p: &Provider) -> Option<String> {
        let url = self.config.lock().unwrap().urls.get(p.id).cloned().unwrap_or_else(|| p.base_url.to_string());
        (!url.is_empty()).then_some(url)
    }

    fn save_config(&self) -> ApiResult<()> {
        let path = self.config_path.lock().unwrap().clone().ok_or_else(|| api_err(500, "No config folder"))?;
        let text = serde_json::to_string_pretty(&*self.config.lock().unwrap()).map_err(|e| api_err(500, e.to_string()))?;
        if let Some(dir) = path.parent() {
            let _ = std::fs::create_dir_all(dir);
        }
        std::fs::write(&path, text).map_err(|e| api_err(500, format!("Could not save settings: {e}")))
    }
}

fn provider(id: Option<&str>) -> ApiResult<&'static Provider> {
    let id = id.unwrap_or("groq");
    providers::find(id).ok_or_else(|| api_err(400, format!("Unknown provider: {id}")))
}

/* ---------------------------------------------------------------- key --- */

/// Credential Manager entry: the provider's service name, with its id as the user
/// (so the existing Groq entry, user "groq", keeps working).
fn vault(p: &Provider) -> Option<keyring_core::Entry> {
    keyring_core::Entry::new(p.key.as_ref()?.vault_service, p.id).ok()
}

/// Dev builds also read the project's .env, so `tauri dev` works out of the box.
#[cfg(debug_assertions)]
fn dev_env(var: &str) -> Option<String> {
    let path = concat!(env!("CARGO_MANIFEST_DIR"), "/../.env");
    let text = std::fs::read_to_string(path).ok()?;
    text.lines().find_map(|line| {
        let value = line.trim().strip_prefix(var)?.trim_start().strip_prefix('=')?;
        let value = value.trim().trim_matches('"').trim_matches('\'');
        (!value.is_empty()).then(|| value.to_string())
    })
}

#[cfg(not(debug_assertions))]
fn dev_env(_var: &str) -> Option<String> {
    None
}

fn load_key(p: &Provider) -> Option<String> {
    let spec = p.key.as_ref()?;
    vault(p)
        .and_then(|e| e.get_password().ok())
        .filter(|k| !k.trim().is_empty())
        .or_else(|| std::env::var(spec.env).ok().filter(|k| !k.trim().is_empty()))
        .or_else(|| dev_env(spec.env))
}

fn cached_key(state: &AppState, p: &'static Provider) -> Option<String> {
    let mut keys = state.keys.lock().unwrap();
    keys.entry(p.id).or_insert_with(|| load_key(p)).clone()
}

/// Where to send a request for `p`, and the key to send (`None` for servers that need none).
struct Target {
    p: &'static Provider,
    /// What to call it in messages (the custom server can have its own name).
    name: String,
    url: String,
    key: Option<String>,
}

fn display_name(state: &AppState, p: &Provider) -> String {
    let custom = if p.id == "custom" { state.config.lock().unwrap().custom_name.clone() } else { None };
    custom.unwrap_or_else(|| p.name.to_string())
}

fn target(state: &AppState, p: &'static Provider) -> ApiResult<Target> {
    let name = display_name(state, p);
    let url = state.base_url(p).ok_or_else(|| api_err(400, format!("Set an address for {name} first")))?;
    let key = match &p.key {
        None => None,
        Some(spec) => match cached_key(state, p) {
            Some(k) => Some(k),
            None if spec.optional => None,
            None => return Err(api_err(401, format!("No {name} API key set"))),
        },
    };
    Ok(Target { p, name, url, key })
}

fn with_auth(req: reqwest::RequestBuilder, key: &Option<String>) -> reqwest::RequestBuilder {
    match key {
        Some(k) => req.bearer_auth(k),
        None => req,
    }
}

fn upstream_message(status: u16, body: &str) -> String {
    serde_json::from_str::<Value>(body)
        .ok()
        .and_then(|v| v["error"]["message"].as_str().or(v["error"].as_str()).map(str::to_string))
        .unwrap_or_else(|| if body.is_empty() { format!("The provider returned status {status}") } else { body.chars().take(300).collect() })
}

fn reach_error(t: &Target, e: reqwest::Error) -> ApiError {
    if t.p.local && e.is_connect() {
        ApiError {
            message: local_errors::not_running(&t.name, &t.url),
            status: 503,
            detail: Some(e.to_string()),
            code: Some(local_errors::Cause::NotRunning.code()),
        }
    } else {
        api_err(502, format!("Could not reach {}: {e}", t.name))
    }
}

/// A failed reply as the user reads it: for a local server's known errors (no model loaded, out
/// of context, out of memory…) a plain message, with the server's own words kept as `detail`.
fn reply_error(t: &Target, model: &str, status: u16, message: String, body: &str) -> ApiError {
    let explained = if t.p.local { local_errors::explain(t.p.id, &t.name, model, status, &message, body) } else { None };
    match explained {
        Some(e) => ApiError { message: e.message, status, detail: Some(message), code: Some(e.cause.code()) },
        None => api_err(status, message),
    }
}

/* ---------------------------------------------------------- providers --- */

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct ProviderState {
    id: &'static str,
    name: String,
    has_key: bool,
    needs_key: bool,
    base_url: String,
    url_editable: bool,
    local: bool,
}

fn provider_state(state: &AppState, p: &'static Provider) -> ProviderState {
    ProviderState {
        id: p.id,
        name: display_name(state, p),
        has_key: p.key.is_some() && cached_key(state, p).is_some(),
        needs_key: p.key.as_ref().is_some_and(|k| !k.optional),
        base_url: state.base_url(p).unwrap_or_default(),
        url_editable: p.url_editable,
        local: p.local,
    }
}

#[tauri::command]
fn list_providers(state: State<'_, AppState>) -> Vec<ProviderState> {
    providers::PROVIDERS.iter().map(|p| provider_state(&state, p)).collect()
}

#[derive(Serialize)]
struct Model {
    /// `provider:model`
    id: String,
    provider: &'static str,
    owner: String,
    context: Option<u64>,
    /// A best guess at whether the model can see images (see `providers::vision`).
    vision: bool,
}

async fn fetch_models(http: &reqwest::Client, t: &Target) -> ApiResult<Vec<Model>> {
    if let Kind::Anthropic = t.p.kind {
        return claude::models(&claude::client(t)?).await;
    }
    let timeout = Duration::from_secs(if t.p.local { 5 } else { 20 });
    let resp = with_auth(http.get(format!("{}/models", t.url)), &t.key)
        .timeout(timeout)
        .send()
        .await
        .map_err(|e| reach_error(t, e))?;
    let status = resp.status().as_u16();
    let body = resp.text().await.unwrap_or_default();
    if !(200..300).contains(&status) {
        return Err(api_err(status, upstream_message(status, &body)));
    }
    let data: Value = serde_json::from_str(&body).map_err(|_| api_err(502, format!("{} sent something that isn't a model list", t.name)))?;
    let p = t.p;
    let mut models: Vec<Model> = data["data"]
        .as_array()
        .into_iter()
        .flatten()
        .filter(|m| m["active"].as_bool() != Some(false))
        .filter_map(|m| {
            let raw = m["id"].as_str()?;
            let lower = raw.to_lowercase();
            if p.non_chat.iter().any(|w| lower.contains(w)) {
                return None;
            }
            Some(Model {
                id: format!("{}:{raw}", p.id),
                provider: p.id,
                owner: m["owned_by"].as_str().unwrap_or_default().to_string(),
                context: m["context_window"].as_u64().or(m["context_length"].as_u64()),
                vision: providers::vision(p.id, raw),
            })
        })
        .collect();
    if p.id == "lmstudio" {
        // LM Studio's own API says which models see (`type: "vlm"`) and their context windows.
        let info = local_context::lmstudio_models(http, t).await;
        for m in &mut models {
            let raw = m.id.split_once(':').map_or("", |(_, raw)| raw);
            if let Some(i) = info.iter().find(|i| i.id == raw) {
                m.vision |= i.vision;
                m.context = m.context.or(i.context);
            }
        }
    }
    models.sort_by(|a, b| a.id.cmp(&b.id));
    Ok(models)
}

#[derive(Serialize)]
struct Problem {
    provider: &'static str,
    message: String,
    status: u16,
}

#[derive(Serialize)]
struct ModelList {
    models: Vec<Model>,
    /// Providers that are set up but failed. Local servers that are off aren't listed.
    problems: Vec<Problem>,
}

/// Models from every provider that is set up, fetched in parallel.
#[tauri::command]
async fn list_models(state: State<'_, AppState>) -> ApiResult<ModelList> {
    let targets: Vec<Target> = providers::PROVIDERS.iter().filter_map(|p| target(&state, p).ok()).collect();
    let results = futures_util::future::join_all(targets.iter().map(|t| fetch_models(&state.http, t))).await;
    let mut list = ModelList { models: Vec::new(), problems: Vec::new() };
    for (t, result) in targets.iter().zip(results) {
        match result {
            Ok(m) => list.models.extend(m),
            Err(e) if t.p.local && e.status == 503 => {}
            Err(e) => list.problems.push(Problem { provider: t.p.id, message: e.message, status: e.status }),
        }
    }
    Ok(list)
}

/// "Test connection": how many chat models the provider offers right now.
#[tauri::command]
async fn test_provider(state: State<'_, AppState>, provider: String) -> ApiResult<usize> {
    let t = target(&state, self::provider(Some(&provider))?)?;
    Ok(fetch_models(&state.http, &t).await?.len())
}

/// Checks the key against the provider first, then stores it in Credential Manager.
#[tauri::command]
async fn set_key(state: State<'_, AppState>, key: String, provider: Option<String>) -> ApiResult<()> {
    let p = self::provider(provider.as_deref())?;
    if p.key.is_none() {
        return Err(api_err(400, format!("{} doesn't use a key", p.name)));
    }
    let key = key.trim().to_string();
    if key.is_empty() {
        return Err(api_err(400, "Paste a key first"));
    }
    let name = display_name(&state, p);
    let url = state.base_url(p).ok_or_else(|| api_err(400, format!("Set an address for {name} first")))?;
    let t = Target { p, name, url, key: Some(key.clone()) };
    match fetch_models(&state.http, &t).await {
        Err(e) if e.status == 401 || e.status == 403 => return Err(api_err(401, format!("{} rejected this key", t.name))),
        Err(e) => return Err(e),
        Ok(_) => {}
    }
    vault(p)
        .ok_or_else(|| api_err(500, "Windows Credential Manager is not available"))?
        .set_password(&key)
        .map_err(|e| api_err(500, format!("Could not save the key: {e}")))?;
    state.keys.lock().unwrap().insert(p.id, Some(key));
    Ok(())
}

#[tauri::command]
fn clear_key(state: State<'_, AppState>, provider: Option<String>) -> ApiResult<()> {
    let p = self::provider(provider.as_deref())?;
    if let Some(entry) = vault(p) {
        let _ = entry.delete_credential();
    }
    // A key from .env or the environment would come straight back; this hides it until restart.
    state.keys.lock().unwrap().insert(p.id, None);
    Ok(())
}

/// Address (and, for the custom provider, display name) of a local or custom server.
/// An empty url resets it to the default.
#[tauri::command]
fn set_provider(state: State<'_, AppState>, provider: String, url: Option<String>, name: Option<String>) -> ApiResult<ProviderState> {
    let p = self::provider(Some(&provider))?;
    if let Some(url) = url {
        if !p.url_editable {
            return Err(api_err(400, format!("{}'s address can't be changed", p.name)));
        }
        let mut config = state.config.lock().unwrap();
        if url.trim().is_empty() {
            config.urls.remove(p.id);
        } else {
            let clean = providers::clean_url(&url).ok_or_else(|| api_err(400, "Use an address that starts with http:// or https://"))?;
            config.urls.insert(p.id.to_string(), clean);
        }
    }
    if let (Some(name), "custom") = (name, p.id) {
        let name = name.trim().chars().take(40).collect::<String>();
        state.config.lock().unwrap().custom_name = (!name.is_empty()).then_some(name);
    }
    state.save_config()?;
    Ok(provider_state(&state, p))
}

/* --------------------------------------------------------------- chat --- */

/// Streams one reply. `model` is `provider:model`; the UI gets [`Event`]s.
#[tauri::command]
async fn chat_stream(
    state: State<'_, AppState>,
    id: String,
    model: String,
    body: Value,
    on_event: Channel<Event>,
) -> ApiResult<()> {
    let (p, model) = providers::split_model(&model).ok_or_else(|| api_err(400, format!("Unknown model: {model}")))?;
    let t = target(&state, p)?;
    let stop = Arc::new(Notify::new());
    state.streams.lock().unwrap().insert(id.clone(), stop.clone());

    let result = async {
        let send = |e: Event| on_event.send(e).map_err(|e| api_err(500, e.to_string()));
        match p.kind {
            Kind::OpenAiCompat => {
                // Some reasoning models refuse a custom temperature, some models have no tools:
                // retry once without each.
                let mut attempt = providers::Attempt::FIRST;
                let resp = loop {
                    let payload = providers::openai_body(p, model, &body, attempt);
                    let request = with_auth(state.http.post(format!("{}/chat/completions", t.url)), &t.key).json(&payload).send();
                    let resp = tokio::select! {
                        r = request => r.map_err(|e| reach_error(&t, e))?,
                        _ = stop.notified() => return Ok(()),
                    };
                    let status = resp.status().as_u16();
                    if (200..300).contains(&status) {
                        break resp;
                    }
                    let text = resp.text().await.unwrap_or_default();
                    let message = upstream_message(status, &text);
                    // A model that can't see: say so, with no retry that would quietly drop the images.
                    if providers::rejects_images(status, &message) && providers::has_images(&body) {
                        return Err(api_err(400, providers::NO_VISION));
                    }
                    attempt = providers::retry(attempt, &body, status, &message).ok_or_else(|| reply_error(&t, model, status, message, &text))?;
                };

                let mut stream = resp.bytes_stream();
                let mut buf: Vec<u8> = Vec::new();
                let mut st = SseState::default();
                let handle = |line: &[u8], st: &mut SseState| -> ApiResult<()> {
                    for e in providers::openai_line(&String::from_utf8_lossy(line), st) {
                        // A local server's error mid-stream ("context size exceeded"…), in plain words.
                        if let Event::Error { message, status } = &e {
                            let err = reply_error(&t, model, *status, message.clone(), "");
                            if err.detail.is_some() {
                                return Err(err);
                            }
                        }
                        send(e)?;
                    }
                    Ok(())
                };
                loop {
                    tokio::select! {
                        _ = stop.notified() => break,
                        chunk = stream.next() => match chunk {
                            None => break,
                            Some(Err(e)) => return Err(api_err(502, format!("Stream broke off: {e}"))),
                            Some(Ok(bytes)) => {
                                buf.extend_from_slice(&bytes);
                                // Only complete lines are parsed, so UTF-8 is never split.
                                while let Some(pos) = buf.iter().position(|b| *b == b'\n') {
                                    let line: Vec<u8> = buf.drain(..=pos).collect();
                                    handle(&line, &mut st)?;
                                }
                            }
                        }
                    }
                }
                handle(&buf, &mut st)?;
                // Some local servers end the stream without [DONE].
                if !st.done && !stop_requested(&state, &id) {
                    send(Event::Done { stop: None })?;
                }
                Ok(())
            }
            Kind::Anthropic => claude::stream(&claude::client(&t)?, model, &body, &stop, &send).await,
        }
    }
    .await;

    state.streams.lock().unwrap().remove(&id);
    result
}

fn stop_requested(state: &AppState, id: &str) -> bool {
    !state.streams.lock().unwrap().contains_key(id)
}

#[tauri::command]
fn cancel_chat(state: State<'_, AppState>, id: String) {
    if let Some(stop) = state.streams.lock().unwrap().remove(&id) {
        stop.notify_one();
    }
}

/* -------------------------------------------------------------- tools --- */

/// The `fetch_url` tool: a public web page as text (never one on the user's own network).
#[tauri::command]
async fn fetch_url(url: String) -> ApiResult<web::Page> {
    web::fetch(&url).await
}

/* ------------------------------------------------------------- speech --- */

/// Undoes the UI's encodeURIComponent (headers must be ASCII).
fn percent_decode(s: &str) -> String {
    let bytes = s.as_bytes();
    let mut out = Vec::with_capacity(bytes.len());
    let mut i = 0;
    while i < bytes.len() {
        if bytes[i] == b'%' && i + 2 < bytes.len() {
            if let Some(b) = std::str::from_utf8(&bytes[i + 1..i + 3]).ok().and_then(|h| u8::from_str_radix(h, 16).ok()) {
                out.push(b);
                i += 3;
                continue;
            }
        }
        out.push(bytes[i]);
        i += 1;
    }
    String::from_utf8_lossy(&out).into_owned()
}

/// The text fields of a Whisper request. With `words` (a recording's narration) Groq also sends
/// word and segment timestamps.
fn transcription_fields(model: String, prompt: Option<String>, words: bool) -> Vec<(&'static str, String)> {
    let mut fields = vec![("model", model), ("response_format", "verbose_json".into()), ("temperature", "0".into())];
    if let Some(p) = prompt {
        fields.push(("prompt", p));
    }
    if words {
        fields.push(("timestamp_granularities[]", "word".into()));
        fields.push(("timestamp_granularities[]", "segment".into()));
    }
    fields
}

/// A timed transcript from Whisper's verbose JSON: `{ text, words, segments }`, times in seconds.
fn timed_transcript(v: &Value) -> Value {
    let time = |x: &Value, key: &str| x[key].as_f64().filter(|n| n.is_finite()).unwrap_or(0.0);
    let words: Vec<Value> = v["words"]
        .as_array()
        .into_iter()
        .flatten()
        .map(|w| serde_json::json!({ "word": w["word"].as_str().unwrap_or_default().trim(), "start": time(w, "start"), "end": time(w, "end") }))
        .collect();
    let segments: Vec<Value> = v["segments"]
        .as_array()
        .into_iter()
        .flatten()
        .map(|s| serde_json::json!({ "text": s["text"].as_str().unwrap_or_default().trim(), "start": time(s, "start"), "end": time(s, "end") }))
        .collect();
    serde_json::json!({ "text": v["text"].as_str().unwrap_or_default().trim(), "words": words, "segments": segments })
}

/// Transcribes one recorded speech segment with Groq Whisper.
/// The audio arrives as the raw invoke body; settings ride along as headers. `x-words: 1` (a
/// recording's narration) returns `{ text, words, segments }` with timestamps.
#[tauri::command]
async fn transcribe(state: State<'_, AppState>, request: tauri::ipc::Request<'_>) -> ApiResult<Value> {
    let header = |name: &str| request.headers().get(name).and_then(|v| v.to_str().ok()).map(str::to_string);
    let words = header("x-words").is_some_and(|v| v.trim() == "1");
    // Speech to text runs on Groq Whisper.
    let groq = match target(&state, provider(Some("groq"))?) {
        Err(e) if words && e.status == 401 => return Err(api_err(412, "Voice needs a Groq key for transcription")),
        other => other?,
    };
    let tauri::ipc::InvokeBody::Raw(audio) = request.body() else {
        return Err(api_err(400, "Expected raw audio"));
    };
    if audio.is_empty() || audio.len() > 25 * 1024 * 1024 {
        return Err(api_err(400, "Audio segment is empty or too large"));
    }
    let mime = header("x-mime").unwrap_or_else(|| "audio/webm".into());
    let model = header("x-model").unwrap_or_else(|| "whisper-large-v3-turbo".into());
    let prompt = header("x-prompt").map(|p| percent_decode(&p)).filter(|p| !p.is_empty());
    let ext = match mime.as_str() {
        m if m.contains("ogg") => "ogg",
        m if m.contains("mp4") => "m4a",
        m if m.contains("wav") => "wav",
        m if m.contains("mpeg") => "mp3",
        _ => "webm",
    };

    let file = reqwest::multipart::Part::bytes(audio.clone())
        .file_name(format!("speech.{ext}"))
        .mime_str(mime.split(';').next().unwrap_or("audio/webm"))
        .map_err(|e| api_err(400, e.to_string()))?;
    let mut form = reqwest::multipart::Form::new().part("file", file);
    for (name, value) in transcription_fields(model, prompt, words) {
        form = form.text(name, value);
    }

    let resp = state
        .http
        .post(format!("{}/audio/transcriptions", groq.url))
        .bearer_auth(groq.key.clone().unwrap_or_default())
        .multipart(form)
        .send()
        .await
        .map_err(|e| api_err(502, format!("Could not reach Groq: {e}")))?;
    let status = resp.status().as_u16();
    let body = resp.text().await.unwrap_or_default();
    if !(200..300).contains(&status) {
        return Err(api_err(status, upstream_message(status, &body)));
    }
    let reply: Value = serde_json::from_str(&body).map_err(|e| api_err(502, e.to_string()))?;
    Ok(if words { timed_transcript(&reply) } else { reply })
}

/* ------------------------------------------------------------- splash --- */

/// Plays the splash outro and hands over to the main window (only once).
async fn reveal(app: AppHandle) {
    let state = app.state::<AppState>();
    if state.revealed.swap(true, Ordering::SeqCst) {
        return;
    }
    let elapsed = state.started.elapsed();
    if elapsed < MIN_SPLASH {
        tokio::time::sleep(MIN_SPLASH - elapsed).await;
    }
    let splash = app.get_webview_window("splash");
    if let Some(s) = &splash {
        let _ = s.eval("window.outro && window.outro()");
        tokio::time::sleep(OUTRO).await;
    }
    // The window, not the webview window: once the preview is a child webview of it, the main
    // window is no longer a single-webview window and `get_webview_window` won't find it.
    if let Some(main) = app.get_window("main") {
        let _ = main.show();
        let _ = main.set_focus();
    }
    if let Some(s) = splash {
        let _ = s.close();
    }
}

/// Called by the main UI once it has rendered its first real screen.
#[tauri::command]
async fn app_ready(app: AppHandle) {
    reveal(app).await;
}

/* ---------------------------------------------------------------- run --- */

/// Webviews that may call Altair's commands. The preview (a page from a local dev server) is not
/// one of them: it gets no IPC bridge at all (see `preview.rs`), and this refuses it regardless.
const TRUSTED_WEBVIEWS: &[&str] = &["main", "splash"];

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    if let Ok(store) = windows_native_keyring_store::Store::new() {
        keyring_core::set_default_store(store);
    }

    let mut context = tauri::generate_context!();
    let desktop = desktop::prepare(&mut context);

    tauri::Builder::default()
        .plugin(tauri_plugin_single_instance::init(|app, _args, _cwd| {
            if let Some(main) = app.get_window("main") {
                let _ = main.unminimize();
                let _ = main.show();
                let _ = main.set_focus();
            }
        }))
        .plugin(tauri_plugin_opener::init())
        // Updates come from GitHub Releases, signed with the key in tauri.conf.json (plugins.updater).
        .plugin(tauri_plugin_updater::Builder::new().build())
        .plugin(tauri_plugin_process::init())
        // The workspace folder picker (opened from Rust only).
        .plugin(tauri_plugin_dialog::init())
        // The shortcut that brings Altair up; used from Rust only (desktop.rs).
        .plugin(tauri_plugin_global_shortcut::Builder::new().build())
        .manage(AppState {
            http: reqwest::Client::builder()
                .connect_timeout(Duration::from_secs(15))
                .build()
                .expect("http client"),
            keys: Mutex::new(HashMap::new()),
            config: Mutex::new(Config::default()),
            config_path: Mutex::new(None),
            streams: Mutex::new(HashMap::new()),
            started: Instant::now(),
            revealed: AtomicBool::new(false),
        })
        .manage(workspace::Workspaces::default())
        .manage(commands::Processes::default())
        .manage(preview::Preview::default())
        .manage(sidebyside::SideBySide::default())
        .manage(recording::Recordings::default())
        .manage(serve::Servers::default())
        .manage(mcp::Mcp::default())
        .manage(desktop)
        .manage(backup::Backups::default())
        .on_window_event(|window, event| {
            if window.label() == "main" && matches!(event, tauri::WindowEvent::CloseRequested { .. } | tauri::WindowEvent::Destroyed) {
                preview::close(window.app_handle());
                // The static file servers go with the window (and again on RunEvent::Exit).
                window.app_handle().state::<serve::Servers>().stop_all();
            }
            if window.label() == "main" && matches!(event, tauri::WindowEvent::Focused(true)) {
                desktop::seen(window.app_handle());
            }
        })
        .setup(|app| {
            if let Ok(dir) = app.path().app_config_dir() {
                let path = dir.join("providers.json");
                let state = app.state::<AppState>();
                if let Some(config) = std::fs::read_to_string(&path).ok().and_then(|t| serde_json::from_str(&t).ok()) {
                    *state.config.lock().unwrap() = config;
                }
                *state.config_path.lock().unwrap() = Some(path);
                app.state::<workspace::Workspaces>().load(dir.join("workspaces.json"));
                // MCP servers start with the app (docs/CONTRACT-mcp.md).
                let mcp = app.state::<mcp::Mcp>().inner().clone();
                mcp.load(app.handle().clone(), dir.join("mcp.json"));
                tauri::async_runtime::spawn(async move { mcp.start_all() });
            }
            desktop::setup(app.handle());
            // Safety net: never leave the user staring at the splash forever.
            let handle = app.handle().clone();
            tauri::async_runtime::spawn(async move {
                tokio::time::sleep(Duration::from_secs(9)).await;
                reveal(handle).await;
            });
            Ok(())
        })
        .invoke_handler({
            let commands: Box<dyn Fn(tauri::ipc::Invoke) -> bool + Send + Sync> = Box::new(tauri::generate_handler![
                list_providers,
                list_models,
                test_provider,
                set_provider,
                set_key,
                clear_key,
                chat_stream,
                cancel_chat,
                fetch_url,
                local_context::model_context,
                local_context::load_local_model,
                search::web_search,
                search::search_key_status,
                search::set_search_key,
                search::clear_search_key,
                transcribe,
                app_ready,
                desktop::set_theme,
                desktop::set_shortcut,
                desktop::notify,
                attachments::save_attachment,
                attachments::read_attachment,
                attachments::delete_attachments,
                attachments::attachments_usage,
                workspace::pick_workspace,
                workspace::workspace_info,
                workspace::list_files,
                workspace::read_file,
                workspace::search_files,
                workspace::preview_write,
                workspace::preview_edit,
                workspace::apply_write,
                workspace::apply_edit,
                checkpoints::checkpoint_info,
                checkpoints::checkpoint_undo,
                checkpoints::checkpoint_redo,
                checkpoints::checkpoint_diff,
                checkpoints::delete_checkpoints,
                checkpoints::checkpoints_usage,
                git::git_status,
                git::git_diff,
                git::git_commit,
                git_sync::git_init,
                git_sync::git_sync_state,
                git_sync::git_fetch,
                git_sync::git_push,
                git_sync::git_pull,
                git_sync::git_branches,
                git_sync::git_switch,
                git_sync::git_create_branch,
                github::github_status,
                github::github_connect,
                github::github_disconnect,
                github::github_create_repo,
                project::project_instructions,
                project::open_instructions,
                project::create_instructions,
                export::export_markdown,
                export::save_download,
                backup::backup_save,
                backup::backup_open,
                backup::backup_extract,
                backup::backup_servers,
                commands::run_command,
                commands::cancel_command,
                commands::command_output,
                commands::list_processes,
                commands::process_log,
                commands::remove_process,
                preview::preview_open,
                preview::preview_bounds,
                preview::preview_nav,
                preview::preview_close,
                preview::preview_screenshot,
                preview::preview_click,
                preview::preview_type,
                preview::preview_scroll,
            preview::preview_refresh,
                preview::preview_inspect,
                preview::preview_console,
                preview::preview_pick,
                preview::preview_problems,
                preview::preview_compare_shot,
                preview::preview_state,
                preview::preview_guides,
                preview::find_dev_command,
                audit::preview_audit,
                audit::preview_highlight,
                sidebyside::preview_sbs_open,
                sidebyside::preview_sbs_bounds,
                sidebyside::preview_sbs_close,
                sidebyside::preview_sbs_screenshot,
                serve::serve_folder,
                serve::stop_serving,
                recording::recording_start,
                recording::recording_stop,
                recording::recording_save_video,
                recording::recording_frames,
                recording::recording_timeline,
                recording::recording_meta,
                recording::recording_video,
                recording::delete_recordings,
                recording::recordings_usage,
                mcp::mcp_servers,
                mcp::mcp_save,
                mcp::mcp_remove,
                mcp::mcp_set_enabled,
                mcp::mcp_set_tool,
                mcp::mcp_set_always,
                mcp::mcp_restart,
                mcp::mcp_log,
                mcp::mcp_import,
                mcp::mcp_call,
                mcp::mcp_cancel
            ]);
            move |invoke| {
                if !TRUSTED_WEBVIEWS.contains(&invoke.message.webview_ref().label()) {
                    invoke.resolver.reject("Not allowed");
                    return true;
                }
                commands(invoke)
            }
        })
        .build(context)
        .expect("error while building Altair")
        .run(|app, event| {
            // Commands started from chats don't outlive the app. The job object in `Processes`
            // already sees to that (even on a crash); this also waits until they are gone.
            if let tauri::RunEvent::Exit = event {
                // A recording still running is saved as it is.
                recording::abort(app, recording::Reason::Closed);
                app.state::<commands::Processes>().kill_all();
                app.state::<serve::Servers>().stop_all();
            }
        });
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn transcription_form() {
        let plain = transcription_fields("whisper-large-v3-turbo".into(), None, false);
        assert_eq!(
            plain,
            [("model", "whisper-large-v3-turbo".to_string()), ("response_format", "verbose_json".into()), ("temperature", "0".into())]
        );
        let timed = transcription_fields("m".into(), Some("Altair".into()), true);
        assert!(timed.contains(&("prompt", "Altair".to_string())));
        let granularities: Vec<&str> = timed.iter().filter(|(k, _)| *k == "timestamp_granularities[]").map(|(_, v)| v.as_str()).collect();
        assert_eq!(granularities, ["word", "segment"]);
        assert!(timed.contains(&("response_format", "verbose_json".to_string())));
    }

    #[test]
    fn timed_transcripts() {
        let reply = serde_json::json!({
            "text": " Look at this button. ",
            "words": [{ "word": " Look", "start": 0.0, "end": 0.32 }, { "word": "this", "start": 0.5, "end": 0.7 }],
            "segments": [{ "id": 0, "text": " Look at this button.", "start": 0.0, "end": 2.4, "avg_logprob": -0.2 }],
            "x_groq": { "id": "req" }
        });
        assert_eq!(
            timed_transcript(&reply),
            serde_json::json!({
                "text": "Look at this button.",
                "words": [{ "word": "Look", "start": 0.0, "end": 0.32 }, { "word": "this", "start": 0.5, "end": 0.7 }],
                "segments": [{ "text": "Look at this button.", "start": 0.0, "end": 2.4 }]
            })
        );
        assert_eq!(timed_transcript(&serde_json::json!({ "text": "hi" })), serde_json::json!({ "text": "hi", "words": [], "segments": [] }));
    }
}

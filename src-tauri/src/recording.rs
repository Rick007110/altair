//! Recording the preview, as `docs/CONTRACT-recording.md` (section 2) describes.
//!
//! A clip is the preview's screencast (`Page.startScreencast` on the preview webview, through
//! `devtools.rs`) plus a timeline of what happened, reported by the tracer in our isolated-world
//! script (`preview.js`, `__altair.trace`). Everything lives in `<app data>/recordings/<id>/`:
//! `frames/<ms>.jpg`, `timeline.json`, `meta.json`, and `clip.webm` (the video the UI makes).
//!
//! The clip's clock is milliseconds since the recording started, on the wall clock: frames are
//! stamped with their screencast metadata `timestamp`, page events with the page's `Date.now()`,
//! both minus the start time Rust took.

use std::{
    collections::VecDeque,
    fs,
    io::Write,
    path::{Path, PathBuf},
    sync::{Arc, Mutex},
    time::{Duration, Instant, SystemTime, UNIX_EPOCH},
};

use base64::Engine;
use serde::{Deserialize, Serialize};
use serde_json::{Map, Value, json};
use tauri::{AppHandle, Emitter, Manager, State};
use tokio::sync::{mpsc, watch};

use crate::{ApiError, ApiResult, api_err, attachments, devtools, preview};

/// Frames per second a clip may ask for.
const MAX_FPS: f64 = 30.0;
/// The longest clip (three minutes, the "With voice" limit) and the shortest limit we accept.
const MAX_CLIP_MS: u64 = 180_000;
const MIN_CLIP_MS: u64 = 1_000;
/// Screencast frames: JPEG at this quality, at most this many pixels on either side.
const FRAME_QUALITY: u32 = 80;
const FRAME_SIDE: u32 = 1568;
/// The timeline keeps this many events (pointer samples go first).
const MAX_EVENTS: usize = 5000;
/// `recording_frames` returns at most this many frames per call.
const MAX_FRAMES_PER_CALL: usize = 12;
/// `recording_save_video` takes at most this much.
const MAX_VIDEO: usize = 200 * 1024 * 1024;
/// The live loop: one `recording://event` per tick (≤ 30/s), a `recording://frame` every other
/// tick (≤ 15/s).
const TICK: Duration = Duration::from_millis(34);
/// Clicks waiting for the live loop; more are dropped (the timeline still has them).
const MAX_UI_CLICKS: usize = 8;
/// Frame file names: milliseconds, zero-padded to this many digits.
const MS_DIGITS: usize = 7;
/// A screencast timestamp further than this from the wall clock isn't trusted.
const CLOCK_SLACK_MS: f64 = 60_000.0;

fn now_ms() -> u64 {
    SystemTime::now().duration_since(UNIX_EPOCH).map(|d| d.as_millis() as u64).unwrap_or(0)
}

fn cut(s: &str, max: usize) -> String {
    if s.chars().count() <= max { s.to_string() } else { s.chars().take(max).collect::<String>() + "…" }
}

/* ------------------------------------------------------------ pacing --- */

/// Keeps frames to `fps` on average: a frame is kept once it is due, and the next one is due an
/// interval later (counted from when this one was due, so a 33 ms source still gives 24 fps when
/// asked for 24, not 15). After a pause the schedule starts over from the frame that ended it.
#[derive(Debug, Clone)]
pub struct Pacer {
    interval: f64,
    next_due: Option<f64>,
}

impl Pacer {
    pub fn new(fps: f64) -> Self {
        Pacer { interval: 1000.0 / fps.clamp(1.0, MAX_FPS), next_due: None }
    }

    /// Whether the frame at `ms` is kept.
    pub fn keep(&mut self, ms: f64) -> bool {
        match self.next_due {
            // A millisecond of slack for timestamps rounded to whole milliseconds.
            Some(due) if ms + 1.0 < due => false,
            Some(due) => {
                self.next_due = Some(if ms - due < self.interval { due + self.interval } else { ms + self.interval });
                true
            }
            None => {
                self.next_due = Some(ms + self.interval);
                true
            }
        }
    }
}

/// `Page.startScreencast`'s `everyNthFrame`. Always 1: the screencast only sends a frame when the
/// page draws, and `everyNthFrame` counts draws, not screen refreshes, so anything higher loses
/// changes (an instant scroll is one draw; with 5, four out of five scrolls never showed up). It
/// also gets us the frame of the page as it is when the recording starts. The pacer drops the
/// frames beyond the fps.
const EVERY_NTH_FRAME: u32 = 1;

/// The clip time of a frame: its screencast timestamp (seconds since the Unix epoch) minus the
/// start, or `fallback` (time since the start by our own clock) when it has none or it is off.
pub fn frame_ms(timestamp: Option<f64>, started_at: u64, now: u64, fallback: u64) -> u64 {
    match timestamp.filter(|t| t.is_finite() && *t > 0.0).map(|t| t * 1000.0) {
        Some(ms) if (ms - now as f64).abs() <= CLOCK_SLACK_MS => (ms - started_at as f64).max(0.0).round() as u64,
        _ => fallback,
    }
}

pub fn frame_name(ms: u64) -> String {
    format!("{ms:0width$}.jpg", width = MS_DIGITS)
}

fn frame_ms_of(name: &str) -> Option<u64> {
    let digits = name.strip_suffix(".jpg")?;
    (digits.len() == MS_DIGITS && digits.bytes().all(|b| b.is_ascii_digit())).then(|| digits.parse().ok())?
}

/* ------------------------------------------------------------ events --- */

/// The timeline: events sorted by time, at most `cap` of them. When full, a pointer sample makes
/// room for anything else; a new pointer sample (or anything, once there are no samples left) is
/// dropped.
#[derive(Debug, Default)]
pub struct EventLog {
    cap: usize,
    events: Vec<Value>,
    dropped: u64,
}

fn time_of(ev: &Value) -> f64 {
    ev["t"].as_f64().unwrap_or(0.0)
}

impl EventLog {
    pub fn new(cap: usize) -> Self {
        EventLog { cap, events: Vec::new(), dropped: 0 }
    }

    pub fn push(&mut self, ev: Value) {
        if self.events.len() >= self.cap {
            let room = ev["type"] != "pointer" && {
                match self.events.iter().position(|e| e["type"] == "pointer") {
                    Some(i) => {
                        self.events.remove(i);
                        true
                    }
                    None => false,
                }
            };
            self.dropped += 1;
            if !room {
                return;
            }
        }
        // Events come in nearly in order; find the place from the end.
        let t = time_of(&ev);
        let at = self.events.iter().rposition(|e| time_of(e) <= t).map_or(0, |i| i + 1);
        self.events.insert(at, ev);
    }

    pub fn between(&self, from: f64, to: f64) -> Vec<Value> {
        self.events.iter().filter(|e| (from..=to).contains(&time_of(e))).cloned().collect()
    }

    #[cfg(test)]
    fn last_t(&self) -> f64 {
        self.events.last().map(time_of).unwrap_or(0.0)
    }
}

/// An event from the tracer, checked and trimmed: only the known types and fields, numbers
/// finite and rounded, strings cut. The page's text is data; nothing in it is trusted.
pub fn clean_event(raw: &Value) -> Option<Value> {
    let t = raw["t"].as_f64().filter(|t| t.is_finite())?.clamp(0.0, 86_400_000.0).round();
    let kind = raw["type"].as_str()?;
    let mut out = Map::new();
    out.insert("t".into(), json!(t as u64));
    out.insert("type".into(), json!(kind));
    let num = |key: &str| raw[key].as_f64().filter(|n| n.is_finite()).map(|n| (n.clamp(-1e7, 1e7) * 10.0).round() / 10.0);
    let copy_num = |out: &mut Map<String, Value>, key: &str, required: bool| -> Option<()> {
        match num(key) {
            Some(n) => {
                out.insert(key.into(), json!(n));
                Some(())
            }
            None if required => None,
            None => Some(()),
        }
    };
    let copy_str = |out: &mut Map<String, Value>, key: &str, max: usize| {
        if let Some(s) = raw[key].as_str() {
            out.insert(key.into(), json!(cut(s, max)));
        }
    };
    let target = |out: &mut Map<String, Value>| {
        copy_str(out, "target", 160);
        copy_str(out, "selector", 300);
    };
    match kind {
        "pointer" => {
            copy_num(&mut out, "x", true)?;
            copy_num(&mut out, "y", true)?;
        }
        "click" => {
            copy_num(&mut out, "x", true)?;
            copy_num(&mut out, "y", true)?;
            target(&mut out);
        }
        "hover" => target(&mut out),
        "input" => {
            target(&mut out);
            copy_str(&mut out, "value", 81);
        }
        "scroll" => {
            copy_num(&mut out, "scrollX", true)?;
            copy_num(&mut out, "scrollY", true)?;
            target(&mut out);
        }
        "animation" => {
            target(&mut out);
            copy_str(&mut out, "kind", 12);
            copy_str(&mut out, "name", 80);
            copy_num(&mut out, "duration", false)?;
            copy_str(&mut out, "easing", 80);
        }
        "layout-shift" => {
            copy_num(&mut out, "value", true)?;
            if raw["afterInput"] == true {
                out.insert("afterInput".into(), json!(true));
            }
            let sources: Vec<Value> =
                raw["sources"].as_array().into_iter().flatten().filter_map(Value::as_str).take(5).map(|s| json!(cut(s, 160))).collect();
            out.insert("sources".into(), Value::Array(sources));
        }
        "long-frame" => {
            copy_num(&mut out, "duration", true)?;
        }
        // `navigate` comes from Rust (DevTools), never from the page.
        _ => return None,
    }
    Some(Value::Object(out))
}

/* ------------------------------------------------------------ frames --- */

/// The stored frames of a clip (their times, sorted).
fn frame_list(dir: &Path) -> Vec<u64> {
    let mut list: Vec<u64> = fs::read_dir(dir.join("frames"))
        .into_iter()
        .flatten()
        .flatten()
        .filter_map(|e| e.file_name().to_str().and_then(frame_ms_of))
        .collect();
    list.sort_unstable();
    list
}

/// The frame on screen at `at`: the last one at or before it (the screencast only sends a frame
/// when the page changes), or the first one for earlier times.
pub fn on_screen(list: &[u64], at: f64) -> Option<u64> {
    if list.is_empty() {
        return None;
    }
    let after = list.partition_point(|&ms| (ms as f64) <= at);
    Some(list[after.saturating_sub(1)])
}

/// Which frames a `recording_frames` call gets: one per `at`, or `from`..`to` at `fps` (spread
/// over the span, 12 at most, when no fps is given). Duplicates are left out.
pub fn select_frames(
    list: &[u64],
    at: Option<&[f64]>,
    from: Option<f64>,
    to: Option<f64>,
    fps: Option<f64>,
    duration_ms: f64,
) -> ApiResult<Vec<u64>> {
    let finite = |v: f64, name: &str| if v.is_finite() && v >= 0.0 { Ok(v) } else { Err(api_err(400, format!("{name} must be a time in ms (0 or more)"))) };
    let times: Vec<f64> = match at {
        Some(at) => {
            if at.is_empty() {
                return Err(api_err(400, "Give at least one time in at"));
            }
            if at.len() > MAX_FRAMES_PER_CALL {
                return Err(api_err(400, format!("At most {MAX_FRAMES_PER_CALL} frames per call")));
            }
            at.iter().map(|&t| finite(t, "at")).collect::<ApiResult<_>>()?
        }
        None => {
            let from = finite(from.unwrap_or(0.0), "from")?;
            let to = finite(to.unwrap_or(duration_ms.max(list.last().copied().unwrap_or(0) as f64)), "to")?;
            if to < from {
                return Err(api_err(400, "to must not come before from"));
            }
            match fps {
                Some(fps) => {
                    if !(fps.is_finite() && fps > 0.0) {
                        return Err(api_err(400, "fps must be more than 0"));
                    }
                    let step = 1000.0 / fps;
                    let count = ((to - from) / step + 1e-9).floor() as usize + 1;
                    if count > MAX_FRAMES_PER_CALL {
                        return Err(api_err(
                            400,
                            format!("That's {count} frames; at most {MAX_FRAMES_PER_CALL} per call (shorten the span or lower fps)"),
                        ));
                    }
                    (0..count).map(|i| from + step * i as f64).collect()
                }
                None if to == from => vec![from],
                None => {
                    let n = MAX_FRAMES_PER_CALL;
                    (0..n).map(|i| from + (to - from) * i as f64 / (n - 1) as f64).collect()
                }
            }
        }
    };
    let mut picked: Vec<u64> = Vec::new();
    for t in times {
        if let Some(ms) = on_screen(list, t)
            && !picked.contains(&ms)
        {
            picked.push(ms);
        }
    }
    Ok(picked)
}

/* ----------------------------------------------------------- storage --- */

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct Meta {
    pub id: String,
    pub url: String,
    pub device: String,
    /// The page's viewport in CSS pixels (frames can be another size: they're device pixels,
    /// scaled down to 1568).
    pub width: u32,
    pub height: u32,
    pub duration_ms: u64,
    /// Milliseconds since the Unix epoch.
    pub started_at: u64,
    pub has_voice: bool,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Summary {
    id: String,
    duration_ms: u64,
    frames: u64,
}

fn root(app: &AppHandle) -> ApiResult<PathBuf> {
    let base = app.path().app_data_dir().map_err(|e| api_err(500, format!("No app data folder: {e}")))?;
    Ok(base.join("recordings"))
}

fn not_found() -> ApiError {
    api_err(404, "This recording is no longer available")
}

/// The folder of a clip that exists. Invalid ids never become paths.
fn clip_dir(root: &Path, id: &str) -> ApiResult<PathBuf> {
    if !attachments::valid_id(id) {
        return Err(not_found());
    }
    let dir = root.join(id);
    if dir.is_dir() { Ok(dir) } else { Err(not_found()) }
}

fn write_json(path: &Path, value: &impl Serialize) -> ApiResult<()> {
    let text = serde_json::to_vec_pretty(value).map_err(|e| api_err(500, e.to_string()))?;
    write_atomic(path, &text)
}

/// Writes through a temporary file, so a reader never sees half a file.
fn write_atomic(path: &Path, bytes: &[u8]) -> ApiResult<()> {
    let tmp = path.with_extension("tmp");
    let written = fs::File::create(&tmp).and_then(|mut f| f.write_all(bytes).and_then(|_| f.sync_all()));
    if let Err(e) = written.and_then(|_| fs::rename(&tmp, path)) {
        let _ = fs::remove_file(&tmp);
        return Err(api_err(500, format!("Could not save the recording: {e}")));
    }
    Ok(())
}

fn read_meta(dir: &Path) -> ApiResult<Meta> {
    let text = fs::read_to_string(dir.join("meta.json")).map_err(|_| not_found())?;
    serde_json::from_str(&text).map_err(|e| api_err(500, format!("This recording's details are damaged: {e}")))
}

fn read_events(dir: &Path) -> ApiResult<Vec<Value>> {
    let text = fs::read_to_string(dir.join("timeline.json")).map_err(|_| not_found())?;
    let v: Value = serde_json::from_str(&text).map_err(|e| api_err(500, format!("This recording's timeline is damaged: {e}")))?;
    Ok(v["events"].as_array().cloned().unwrap_or_default())
}

fn dir_size(dir: &Path) -> u64 {
    fs::read_dir(dir)
        .into_iter()
        .flatten()
        .flatten()
        .map(|e| match e.file_type() {
            Ok(t) if t.is_dir() => dir_size(&e.path()),
            Ok(t) if t.is_file() => e.metadata().map(|m| m.len()).unwrap_or(0),
            _ => 0,
        })
        .sum()
}

/// How many clips there are and their size. Only folders named like clips count.
pub fn usage_in(root: &Path) -> attachments::Usage {
    let mut usage = attachments::Usage { count: 0, bytes: 0 };
    for entry in fs::read_dir(root).into_iter().flatten().flatten() {
        let is_clip = entry.file_name().to_str().is_some_and(attachments::valid_id) && entry.file_type().is_ok_and(|t| t.is_dir());
        if is_clip {
            usage.count += 1;
            usage.bytes += dir_size(&entry.path());
        }
    }
    usage
}

pub fn delete_in(root: &Path, ids: &[String]) {
    for id in ids.iter().filter(|id| attachments::valid_id(id)) {
        let _ = fs::remove_dir_all(root.join(id));
    }
}

/// True when the bytes start like a WebM (Matroska EBML) file.
pub fn is_webm(bytes: &[u8]) -> bool {
    bytes.starts_with(&[0x1A, 0x45, 0xDF, 0xA3])
}

/* ------------------------------------------------------------ session --- */

#[derive(Debug, Clone, Copy, PartialEq)]
pub enum Reason {
    User,
    Limit,
    Closed,
    Error,
}

impl Reason {
    fn as_str(self) -> &'static str {
        match self {
            Reason::User => "user",
            Reason::Limit => "limit",
            Reason::Closed => "closed",
            Reason::Error => "error",
        }
    }
}

#[derive(Default)]
pub struct Recordings {
    active: Mutex<Option<Arc<Session>>>,
    /// Starting and stopping one at a time (a stop turns the tracer off; a start right behind it
    /// must not have its tracer turned off).
    turn: tokio::sync::Mutex<()>,
}

struct Session {
    id: String,
    dir: PathBuf,
    started_at: u64,
    started: Instant,
    max_ms: u64,
    url: String,
    device: String,
    has_voice: bool,
    live: Mutex<Live>,
    /// Tells the frame writer and the live loop to finish.
    done: watch::Sender<bool>,
    subs: Mutex<Vec<devtools::Subscription>>,
    writer: Mutex<Option<tauri::async_runtime::JoinHandle<()>>>,
}

struct Live {
    /// A stop is under way (with its reason and the clip's length).
    stopping: Option<(Reason, u64)>,
    /// Files written; nothing more is taken.
    finished: Option<Summary>,
    pacer: Pacer,
    frames: u64,
    last_frame: Option<u64>,
    viewport: (u32, u32),
    main_frame: Option<String>,
    log: EventLog,
    ui_frame: Option<(u64, String)>,
    ui_clicks: VecDeque<Value>,
    ui_pointer: Option<Value>,
}

impl Session {
    fn elapsed_ms(&self) -> u64 {
        self.started.elapsed().as_millis() as u64
    }

    fn live(&self) -> std::sync::MutexGuard<'_, Live> {
        self.live.lock().unwrap()
    }
}

fn active(app: &AppHandle) -> Option<Arc<Session>> {
    app.state::<Recordings>().active.lock().unwrap().clone()
}

fn emit(app: &AppHandle, event: &'static str, payload: Value) {
    let app = app.clone();
    // Off the caller's thread (it can be the UI thread): emitting runs script in the main webview.
    tauri::async_runtime::spawn(async move {
        let _ = app.emit_to("main", event, payload);
    });
}

/// Writes `timeline.json` and `meta.json` once, emits `recording://stopped` and clears the slot.
/// A second call (the preview closed while a stop was under way) gets the same summary.
fn finish(app: &AppHandle, s: &Arc<Session>, reason: Reason) -> Summary {
    let (summary, reason, events, dropped, viewport) = {
        let mut live = s.live();
        if let Some(done) = &live.finished {
            return done.clone();
        }
        let (reason, duration_ms) = live.stopping.unwrap_or((reason, s.elapsed_ms().min(s.max_ms)));
        let summary = Summary { id: s.id.clone(), duration_ms, frames: live.frames };
        live.finished = Some(summary.clone());
        live.ui_frame = None;
        live.ui_pointer = None;
        live.ui_clicks.clear();
        (summary, reason, std::mem::take(&mut live.log.events), live.log.dropped, live.viewport)
    };
    let _ = s.done.send(true);
    let meta = Meta {
        id: s.id.clone(),
        url: s.url.clone(),
        device: s.device.clone(),
        width: viewport.0,
        height: viewport.1,
        duration_ms: summary.duration_ms,
        started_at: s.started_at,
        has_voice: s.has_voice,
    };
    let written = write_json(&s.dir.join("timeline.json"), &json!({ "events": events, "dropped": dropped }))
        .and_then(|_| write_json(&s.dir.join("meta.json"), &meta));
    let reason = if written.is_err() { Reason::Error } else { reason };
    {
        let state = app.state::<Recordings>();
        let mut slot = state.active.lock().unwrap();
        if slot.as_ref().is_some_and(|a| Arc::ptr_eq(a, s)) {
            *slot = None;
        }
    }
    emit(app, "recording://stopped", json!({ "id": s.id, "durationMs": summary.duration_ms, "reason": reason.as_str() }));
    summary
}

/// Stops the running recording (the one with `id`, if given): ends the screencast and the
/// tracer, waits for the last frames, then writes the files. `None` when there is none.
async fn stop(app: &AppHandle, id: Option<&str>, reason: Reason) -> Option<Summary> {
    let state = app.state::<Recordings>();
    let _turn = state.turn.lock().await;
    let s = active(app).filter(|s| id.is_none_or(|id| id == s.id))?;
    {
        let mut live = s.live();
        if let Some(done) = &live.finished {
            return Some(done.clone());
        }
        if live.stopping.is_none() {
            live.stopping = Some((reason, s.elapsed_ms().min(s.max_ms)));
        }
    }
    if let Some(wv) = app.get_webview(preview::LABEL) {
        let _ = devtools::call(&wv, "Page.stopScreencast", json!({})).await;
        let subs = std::mem::take(&mut *s.subs.lock().unwrap());
        for sub in subs {
            let _ = devtools::unsubscribe(&wv, sub).await;
        }
        // The tracer hands back what it still held (typing that hadn't paused yet).
        if let Ok(Value::Array(rest)) = preview::run(app, &wv, "__altair.trace(0)").await {
            let mut live = s.live();
            for ev in rest.iter().filter_map(clean_event) {
                live.log.push(ev);
            }
        }
    }
    let _ = s.done.send(true);
    let writer = s.writer.lock().unwrap().take();
    if let Some(writer) = writer {
        let _ = tokio::time::timeout(Duration::from_secs(5), writer).await;
    }
    let (app2, s2) = (app.clone(), s.clone());
    tauri::async_runtime::spawn_blocking(move || finish(&app2, &s2, reason)).await.ok()
}

/// Ends the recording at once, without DevTools (the preview is gone, or the app is quitting).
pub fn abort(app: &AppHandle, reason: Reason) {
    if let Some(s) = active(app) {
        finish(app, &s, reason);
    }
}

/// Stops the recording from a callback (the preview left local pages, the limit, a disk error).
fn stop_later(app: &AppHandle, id: &str, reason: Reason) {
    let (app, id) = (app.clone(), id.to_string());
    tauri::async_runtime::spawn(async move {
        stop(&app, Some(&id), reason).await;
    });
}

/* ------------------------------------------------------ live handlers --- */

/// What the tracer reports (`preview.js` → binding → `preview::on_report`).
pub fn on_report(app: &AppHandle, message: &Value) {
    let Some(s) = active(app) else { return };
    let mut live = s.live();
    if live.finished.is_some() {
        return;
    }
    match message["type"].as_str() {
        Some("rec") => {
            let Some(ev) = clean_event(&message["ev"]) else { return };
            match ev["type"].as_str() {
                Some("pointer") => live.ui_pointer = Some(ev.clone()),
                Some("click") if live.ui_clicks.len() < MAX_UI_CLICKS => live.ui_clicks.push_back(ev.clone()),
                _ => {}
            }
            live.log.push(ev);
        }
        Some("viewport") => {
            if let Some(v) = viewport_of(message) {
                live.viewport = v;
            }
        }
        _ => {}
    }
}

fn viewport_of(v: &Value) -> Option<(u32, u32)> {
    let side = |k: &str| v[k].as_f64().filter(|n| n.is_finite() && *n >= 1.0).map(|n| n.min(100_000.0).round() as u32);
    Some((side("width")?, side("height")?))
}

/// One screencast frame: kept when due (written to disk), and always offered to the live loop.
async fn on_frame(app: &AppHandle, s: &Arc<Session>, params: Value) {
    let Some(data) = params["data"].as_str() else { return };
    let ms = frame_ms(params["metadata"]["timestamp"].as_f64(), s.started_at, now_ms(), s.elapsed_ms());
    let keep = {
        let mut live = s.live();
        if live.finished.is_some() {
            return;
        }
        live.ui_frame = Some((ms, data.to_string()));
        live.last_frame.is_none_or(|last| ms > last) && live.pacer.keep(ms as f64)
    };
    if !keep {
        return;
    }
    let Ok(bytes) = base64::engine::general_purpose::STANDARD.decode(data) else { return };
    let path = s.dir.join("frames").join(frame_name(ms));
    let written = tauri::async_runtime::spawn_blocking(move || fs::write(path, bytes)).await;
    match written {
        Ok(Ok(())) => {
            let mut live = s.live();
            live.frames += 1;
            live.last_frame = Some(ms);
        }
        _ => stop_later(app, &s.id, Reason::Error),
    }
}

/// Emits the live frame and pointer for the UI's canvas, and ends the clip at its limit.
async fn live_loop(app: AppHandle, s: Arc<Session>, mut done: watch::Receiver<bool>) {
    let mut tick = tokio::time::interval(TICK);
    tick.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Delay);
    let mut n: u64 = 0;
    loop {
        tokio::select! {
            _ = tick.tick() => {}
            _ = done.changed() => break,
        }
        if *done.borrow() {
            break;
        }
        n += 1;
        if s.elapsed_ms() >= s.max_ms {
            stop_later(&app, &s.id, Reason::Limit);
            break;
        }
        let (ev, frame, viewport) = {
            let mut live = s.live();
            let ev = live.ui_clicks.pop_front().or_else(|| live.ui_pointer.take());
            let frame = if n.is_multiple_of(2) { live.ui_frame.take() } else { None };
            (ev, frame, live.viewport)
        };
        if let Some(ev) = ev {
            let _ = app.emit_to("main", "recording://event", json!({ "id": s.id, "ev": ev }));
        }
        if let Some((ms, data)) = frame {
            let payload = json!({ "id": s.id, "ms": ms, "data": data, "viewport": { "width": viewport.0, "height": viewport.1 } });
            let _ = app.emit_to("main", "recording://frame", payload);
        }
    }
}

/// DevTools events the recording needs while it runs. Their handlers run on the UI thread, so
/// they only hand work on.
async fn subscribe(app: &AppHandle, wv: &tauri::Webview, s: &Arc<Session>, frames: mpsc::UnboundedSender<Value>) -> ApiResult<()> {
    let a = app.clone();
    let sub = devtools::subscribe(wv, "Page.screencastFrame", move |p| {
        // Acknowledge at once: the screencast waits for it before sending the next frame.
        let (app, session) = (a.clone(), p["sessionId"].clone());
        tauri::async_runtime::spawn(async move {
            if let Some(wv) = app.get_webview(preview::LABEL) {
                let _ = devtools::call(&wv, "Page.screencastFrameAck", json!({ "sessionId": session })).await;
            }
        });
        let _ = frames.send(p);
    })
    .await?;
    s.subs.lock().unwrap().push(sub);

    let (a, rec) = (app.clone(), Arc::downgrade(s));
    let sub = devtools::subscribe(wv, "Page.frameNavigated", move |p| {
        let Some(s) = rec.upgrade() else { return };
        let frame = &p["frame"];
        if frame["parentId"].is_string() {
            return;
        }
        let url = frame["url"].as_str().unwrap_or_default();
        if !tauri::Url::parse(url).is_ok_and(|u| preview::is_local(&u)) {
            stop_later(&a, &s.id, Reason::Closed);
            return;
        }
        let t = s.elapsed_ms();
        let mut live = s.live();
        live.main_frame = frame["id"].as_str().map(str::to_string);
        if live.finished.is_none() {
            live.log.push(json!({ "t": t, "type": "navigate", "url": cut(url, 500) }));
        }
    })
    .await?;
    s.subs.lock().unwrap().push(sub);

    let rec = Arc::downgrade(s);
    let sub = devtools::subscribe(wv, "Page.navigatedWithinDocument", move |p| {
        let Some(s) = rec.upgrade() else { return };
        let t = s.elapsed_ms();
        let mut live = s.live();
        let main = live.main_frame.as_deref().is_none_or(|m| p["frameId"].as_str() == Some(m));
        if main && live.finished.is_none() {
            let url = p["url"].as_str().unwrap_or_default();
            live.log.push(json!({ "t": t, "type": "navigate", "url": cut(url, 500) }));
        }
    })
    .await?;
    s.subs.lock().unwrap().push(sub);

    // A new document starts with the tracer off: turn it back on.
    let (a, rec) = (app.clone(), Arc::downgrade(s));
    let sub = devtools::subscribe(wv, "Page.domContentEventFired", move |_| {
        let Some(s) = rec.upgrade() else { return };
        let (app, started_at) = (a.clone(), s.started_at);
        tauri::async_runtime::spawn(async move {
            if let Some(wv) = app.get_webview(preview::LABEL) {
                let _ = preview::run(&app, &wv, &format!("__altair.trace({started_at})")).await;
            }
        });
    })
    .await?;
    s.subs.lock().unwrap().push(sub);
    Ok(())
}

/* ----------------------------------------------------------- commands --- */

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Started {
    id: String,
    started_at: u64,
    /// The page's viewport in CSS pixels (pointer coordinates are in these).
    width: u32,
    height: u32,
}

fn clean_fps(fps: f64) -> ApiResult<f64> {
    if fps.is_finite() && fps > 0.0 { Ok(fps.clamp(1.0, MAX_FPS)) } else { Err(api_err(400, "fps must be more than 0 (at most 30)")) }
}

fn clean_max_ms(max_ms: f64) -> ApiResult<u64> {
    if max_ms.is_finite() && max_ms > 0.0 {
        Ok((max_ms.round() as u64).clamp(MIN_CLIP_MS, MAX_CLIP_MS))
    } else {
        Err(api_err(400, "maxMs must be more than 0"))
    }
}

#[tauri::command]
pub async fn recording_start(
    app: AppHandle,
    state: State<'_, Recordings>,
    fps: f64,
    max_ms: f64,
    device: Option<String>,
    has_voice: Option<bool>,
) -> ApiResult<Started> {
    let fps = clean_fps(fps)?;
    let max_ms = clean_max_ms(max_ms)?;
    let _turn = state.turn.lock().await;
    if state.active.lock().unwrap().is_some() {
        return Err(api_err(409, "A recording is already running"));
    }
    let wv = app.get_webview(preview::LABEL).ok_or_else(|| api_err(409, "The preview isn't open"))?;
    let url = wv.url().ok().filter(preview::is_local).ok_or_else(|| api_err(409, "The preview has no local page open"))?;

    let root = root(&app)?;
    let id = attachments::new_id()?;
    let dir = root.join(&id);
    fs::create_dir_all(dir.join("frames")).map_err(|e| api_err(500, format!("Could not create the recording folder: {e}")))?;

    let started_at = now_ms();
    let (done, done_rx) = watch::channel(false);
    let s = Arc::new(Session {
        id: id.clone(),
        dir: dir.clone(),
        started_at,
        started: Instant::now(),
        max_ms,
        url: url.to_string(),
        device: device.map(|d| cut(d.trim(), 40)).filter(|d| !d.is_empty()).unwrap_or_else(|| "desktop".into()),
        has_voice: has_voice.unwrap_or(false),
        live: Mutex::new(Live {
            stopping: None,
            finished: None,
            pacer: Pacer::new(fps),
            frames: 0,
            last_frame: None,
            viewport: (0, 0),
            main_frame: None,
            log: EventLog::new(MAX_EVENTS),
            ui_frame: None,
            ui_clicks: VecDeque::new(),
            ui_pointer: None,
        }),
        done,
        subs: Mutex::new(Vec::new()),
        writer: Mutex::new(None),
    });

    let begin = async {
        let (tx, mut rx) = mpsc::unbounded_channel::<Value>();
        subscribe(&app, &wv, &s, tx).await?;
        // Frames are written one after another, in the order they came.
        let (a, w, mut finished) = (app.clone(), s.clone(), done_rx.clone());
        let writer = tauri::async_runtime::spawn(async move {
            loop {
                tokio::select! {
                    biased;
                    frame = rx.recv() => match frame {
                        Some(p) => on_frame(&a, &w, p).await,
                        None => break,
                    },
                    _ = finished.changed() => {
                        while let Ok(p) = rx.try_recv() {
                            on_frame(&a, &w, p).await;
                        }
                        break;
                    }
                }
            }
        });
        *s.writer.lock().unwrap() = Some(writer);
        *state.active.lock().unwrap() = Some(s.clone());
        let viewport = preview::run(&app, &wv, &format!("__altair.trace({started_at})")).await?;
        if let Some(v) = viewport_of(&viewport) {
            s.live().viewport = v;
        }
        let params = json!({
            "format": "jpeg",
            "quality": FRAME_QUALITY,
            "maxWidth": FRAME_SIDE,
            "maxHeight": FRAME_SIDE,
            "everyNthFrame": EVERY_NTH_FRAME,
        });
        devtools::call(&wv, "Page.startScreencast", params).await?;
        Ok::<(), ApiError>(())
    };
    if let Err(e) = begin.await {
        // Undo: nothing of this clip stays.
        *state.active.lock().unwrap() = None;
        s.live().finished = Some(Summary { id: id.clone(), duration_ms: 0, frames: 0 });
        let _ = s.done.send(true);
        let _ = devtools::call(&wv, "Page.stopScreencast", json!({})).await;
        let subs = std::mem::take(&mut *s.subs.lock().unwrap());
        for sub in subs {
            let _ = devtools::unsubscribe(&wv, sub).await;
        }
        let _ = preview::run(&app, &wv, "__altair.trace(0)").await;
        let _ = fs::remove_dir_all(&dir);
        return Err(e);
    }
    tauri::async_runtime::spawn(live_loop(app.clone(), s.clone(), done_rx));
    let (width, height) = s.live().viewport;
    Ok(Started { id, started_at, width, height })
}

#[tauri::command]
pub async fn recording_stop(app: AppHandle, id: String) -> ApiResult<Summary> {
    if let Some(summary) = stop(&app, Some(&id), Reason::User).await {
        return Ok(summary);
    }
    // Already stopped (at the limit, or the preview closed): the clip as it was saved.
    let dir = clip_dir(&root(&app)?, &id)?;
    tauri::async_runtime::spawn_blocking(move || {
        let meta = read_meta(&dir)?;
        Ok(Summary { id: meta.id, duration_ms: meta.duration_ms, frames: frame_list(&dir).len() as u64 })
    })
    .await
    .map_err(|e| api_err(500, e.to_string()))?
}

/// The UI's video (webm with sound) for a clip: the raw invoke body, its id in `x-id`.
#[tauri::command]
pub async fn recording_save_video(app: AppHandle, request: tauri::ipc::Request<'_>) -> ApiResult<Value> {
    let tauri::ipc::InvokeBody::Raw(bytes) = request.body() else {
        return Err(api_err(400, "Expected the video's bytes"));
    };
    if bytes.len() > MAX_VIDEO {
        return Err(api_err(413, "Recordings can be at most 200 MB"));
    }
    if !is_webm(bytes) {
        return Err(api_err(415, "This isn't a WebM video"));
    }
    let id = request.headers().get("x-id").and_then(|v| v.to_str().ok()).unwrap_or_default().to_string();
    let dir = clip_dir(&root(&app)?, &id)?;
    let bytes = bytes.clone();
    let size = bytes.len();
    tauri::async_runtime::spawn_blocking(move || write_atomic(&dir.join("clip.webm"), &bytes))
        .await
        .map_err(|e| api_err(500, e.to_string()))??;
    Ok(json!({ "size": size }))
}

#[derive(Debug, Serialize)]
pub struct Frame {
    ms: u64,
    mime: &'static str,
    data: String,
}

#[tauri::command]
pub async fn recording_frames(
    app: AppHandle,
    id: String,
    at: Option<Vec<f64>>,
    from: Option<f64>,
    to: Option<f64>,
    fps: Option<f64>,
) -> ApiResult<Value> {
    let dir = clip_dir(&root(&app)?, &id)?;
    let running = active(&app).filter(|s| s.id == id).map(|s| s.elapsed_ms());
    tauri::async_runtime::spawn_blocking(move || {
        let list = frame_list(&dir);
        let duration = match running {
            Some(ms) => ms,
            None => read_meta(&dir).map(|m| m.duration_ms).unwrap_or(0),
        };
        let picked = select_frames(&list, at.as_deref(), from, to, fps, duration as f64)?;
        let mut frames = Vec::with_capacity(picked.len());
        for ms in picked {
            let bytes = fs::read(dir.join("frames").join(frame_name(ms))).map_err(|e| api_err(500, format!("Could not read a frame: {e}")))?;
            frames.push(Frame { ms, mime: "image/jpeg", data: base64::engine::general_purpose::STANDARD.encode(bytes) });
        }
        Ok(json!({ "frames": frames }))
    })
    .await
    .map_err(|e| api_err(500, e.to_string()))?
}

#[tauri::command]
pub async fn recording_timeline(app: AppHandle, id: String, from: Option<f64>, to: Option<f64>) -> ApiResult<Value> {
    let from = from.filter(|v| v.is_finite()).unwrap_or(0.0);
    let to = to.filter(|v| v.is_finite()).unwrap_or(f64::MAX);
    if let Some(s) = active(&app).filter(|s| s.id == id) {
        let live = s.live();
        if live.finished.is_none() {
            return Ok(json!({ "events": live.log.between(from, to) }));
        }
    }
    let dir = clip_dir(&root(&app)?, &id)?;
    tauri::async_runtime::spawn_blocking(move || {
        let events: Vec<Value> = read_events(&dir)?.into_iter().filter(|e| (from..=to).contains(&time_of(e))).collect();
        Ok(json!({ "events": events }))
    })
    .await
    .map_err(|e| api_err(500, e.to_string()))?
}

#[tauri::command]
pub async fn recording_meta(app: AppHandle, id: String) -> ApiResult<Meta> {
    let dir = clip_dir(&root(&app)?, &id)?;
    tauri::async_runtime::spawn_blocking(move || read_meta(&dir)).await.map_err(|e| api_err(500, e.to_string()))?
}

/// The clip's video as raw bytes (`ArrayBuffer` in the UI: make a Blob URL from it).
#[tauri::command]
pub async fn recording_video(app: AppHandle, id: String) -> ApiResult<tauri::ipc::Response> {
    let dir = clip_dir(&root(&app)?, &id)?;
    let bytes = tauri::async_runtime::spawn_blocking(move || fs::read(dir.join("clip.webm")))
        .await
        .map_err(|e| api_err(500, e.to_string()))?
        .map_err(|e| match e.kind() {
            std::io::ErrorKind::NotFound => api_err(404, "This recording has no video"),
            _ => api_err(500, format!("Could not read the video: {e}")),
        })?;
    Ok(tauri::ipc::Response::new(bytes))
}

#[tauri::command]
pub async fn delete_recordings(app: AppHandle, ids: Vec<String>) -> ApiResult<()> {
    if let Some(s) = active(&app).filter(|s| ids.contains(&s.id)) {
        stop(&app, Some(&s.id), Reason::Closed).await;
    }
    let root = root(&app)?;
    tauri::async_runtime::spawn_blocking(move || delete_in(&root, &ids)).await.map_err(|e| api_err(500, e.to_string()))
}

#[tauri::command]
pub async fn recordings_usage(app: AppHandle) -> ApiResult<attachments::Usage> {
    let root = root(&app)?;
    tauri::async_runtime::spawn_blocking(move || usage_in(&root)).await.map_err(|e| api_err(500, e.to_string()))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn temp_root(name: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!("altair-recordings-test-{name}-{}", attachments::new_id().unwrap()));
        let _ = fs::remove_dir_all(&dir);
        dir
    }

    #[test]
    fn validates_clip_ids() {
        let root = temp_root("ids");
        let id = attachments::new_id().unwrap();
        fs::create_dir_all(root.join(&id).join("frames")).unwrap();
        fs::create_dir_all(root.join("notaclip")).unwrap();
        assert_eq!(clip_dir(&root, &id).unwrap(), root.join(&id));
        for bad in ["", "notaclip", "../recordings", "0123456789ABCDEF", "0123456789abcdef/..", "..\\x", "0000000000000000"] {
            assert_eq!(clip_dir(&root, bad).unwrap_err().status, 404, "{bad}");
        }
        fs::write(root.join(&id).join("frames").join(frame_name(40)), b"\xFF\xD8\xFF").unwrap();
        // Usage counts clip folders only, with everything in them.
        let usage = usage_in(&root);
        assert_eq!((usage.count, usage.bytes), (1, 3));
        delete_in(&root, &["../notaclip".into(), "notaclip".into(), id.clone()]);
        assert!(!root.join(&id).exists());
        assert!(root.join("notaclip").is_dir());
        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn frame_names() {
        assert_eq!(frame_name(0), "0000000.jpg");
        assert_eq!(frame_name(2400), "0002400.jpg");
        assert_eq!(frame_ms_of("0002400.jpg"), Some(2400));
        for bad in ["2400.jpg", "0002400.png", "000240a.jpg", "00002400.jpg", "x"] {
            assert_eq!(frame_ms_of(bad), None, "{bad}");
        }
    }

    #[test]
    fn frame_clock() {
        let start = 1_700_000_000_000;
        // Metadata timestamps are seconds since the epoch.
        assert_eq!(frame_ms(Some(1_700_000_001.25), start, start + 1300, 999), 1250);
        // Slightly before the start (the first frame): 0.
        assert_eq!(frame_ms(Some(1_699_999_999.9), start, start, 7), 0);
        // Missing, or on another clock (seconds since boot): our own clock.
        assert_eq!(frame_ms(None, start, start + 500, 480), 480);
        assert_eq!(frame_ms(Some(12345.6), start, start + 500, 480), 480);
        assert_eq!(frame_ms(Some(f64::NAN), start, start + 500, 480), 480);
    }

    fn kept(fps: f64, every_ms: f64, span_ms: f64) -> Vec<u64> {
        let mut pacer = Pacer::new(fps);
        let mut t = 0.0;
        let mut out = Vec::new();
        while t <= span_ms {
            let ms = t.round();
            if pacer.keep(ms) {
                out.push(ms as u64);
            }
            t += every_ms;
        }
        out
    }

    #[test]
    fn drops_frames_to_the_fps() {
        // 60 Hz in, 10 fps out: one frame per 100 ms.
        let k = kept(10.0, 1000.0 / 60.0, 999.0);
        assert_eq!(k.len(), 10, "{k:?}");
        assert!(k.windows(2).all(|w| w[1] - w[0] >= 99), "{k:?}");
        // 30 Hz in, 24 fps out: about 24 a second, never more.
        let k = kept(24.0, 1000.0 / 30.0, 2000.0);
        assert!((46..=49).contains(&k.len()), "{}", k.len());
        // 60 Hz in, 30 fps out.
        assert_eq!(kept(30.0, 1000.0 / 60.0, 999.0).len(), 30);
        // Slower than the fps: everything is kept.
        assert_eq!(kept(30.0, 100.0, 1000.0).len(), 11);
        // After a pause the next frame is kept, and the one 10 ms later isn't.
        let mut p = Pacer::new(10.0);
        assert!(p.keep(0.0));
        assert!(p.keep(5000.0));
        assert!(!p.keep(5010.0));
        assert!(p.keep(5100.0));
    }

    #[test]
    fn selects_frames() {
        let list = [0, 100, 250, 900, 2000];
        // `at`: the frame on screen then.
        assert_eq!(select_frames(&list, Some(&[0.0, 120.0, 899.0, 5000.0]), None, None, None, 3000.0).unwrap(), [0, 100, 250, 2000]);
        // Duplicates once.
        assert_eq!(select_frames(&list, Some(&[910.0, 1500.0, 950.0]), None, None, None, 3000.0).unwrap(), [900]);
        assert_eq!(select_frames(&list, Some(&[]), None, None, None, 0.0).unwrap_err().status, 400);
        assert_eq!(select_frames(&list, Some(&[1.0; 13]), None, None, None, 0.0).unwrap_err().status, 400);
        assert!(select_frames(&list, Some(&[1.0; 12]), None, None, None, 0.0).is_ok());
        assert_eq!(select_frames(&list, Some(&[-1.0]), None, None, None, 0.0).unwrap_err().status, 400);
        assert_eq!(select_frames(&list, Some(&[f64::NAN]), None, None, None, 0.0).unwrap_err().status, 400);
        // from/to at fps: 0, 500, 1000 → 0, 250, 900.
        assert_eq!(select_frames(&list, None, Some(0.0), Some(1000.0), Some(2.0), 3000.0).unwrap(), [0, 250, 900]);
        // 12 points is fine, 13 is not.
        assert!(select_frames(&list, None, Some(0.0), Some(1100.0), Some(10.0), 3000.0).is_ok());
        assert_eq!(select_frames(&list, None, Some(0.0), Some(1200.0), Some(10.0), 3000.0).unwrap_err().status, 400);
        assert_eq!(select_frames(&list, None, Some(0.0), Some(1000.0), Some(0.0), 3000.0).unwrap_err().status, 400);
        assert_eq!(select_frames(&list, None, Some(500.0), Some(100.0), None, 3000.0).unwrap_err().status, 400);
        // No fps: spread over the span, at most 12, to the end of the clip by default.
        let spread = select_frames(&list, None, None, None, None, 3000.0).unwrap();
        assert_eq!(spread, [0, 250, 900, 2000]);
        let many: Vec<u64> = (0..100).map(|i| i * 30).collect();
        let spread = select_frames(&many, None, Some(0.0), Some(2970.0), None, 2970.0).unwrap();
        assert_eq!(spread.len(), 12);
        assert_eq!((spread[0], spread[11]), (0, 2970));
        // A clip without frames gives none.
        assert!(select_frames(&[], Some(&[10.0]), None, None, None, 100.0).unwrap().is_empty());
    }

    #[test]
    fn caps_events() {
        let mut log = EventLog::new(4);
        log.push(json!({ "t": 0, "type": "pointer", "x": 1, "y": 1 }));
        log.push(json!({ "t": 10, "type": "click", "x": 1, "y": 1 }));
        log.push(json!({ "t": 20, "type": "pointer", "x": 2, "y": 2 }));
        log.push(json!({ "t": 5, "type": "hover", "target": "a" }));
        // Sorted by time.
        assert_eq!(log.events.iter().map(time_of).collect::<Vec<_>>(), [0.0, 5.0, 10.0, 20.0]);
        // Full: a scroll makes the first pointer sample go.
        log.push(json!({ "t": 30, "type": "scroll", "scrollX": 0, "scrollY": 9 }));
        assert_eq!(log.events.len(), 4);
        assert_eq!(log.events[0]["type"], "hover");
        // A new pointer sample is dropped.
        log.push(json!({ "t": 40, "type": "pointer", "x": 3, "y": 3 }));
        assert_eq!(log.last_t(), 30.0);
        // The last sample goes for an input; after that, new events are dropped.
        log.push(json!({ "t": 50, "type": "input", "value": "x" }));
        assert!(log.events.iter().all(|e| e["type"] != "pointer"));
        log.push(json!({ "t": 60, "type": "click", "x": 0, "y": 0 }));
        assert_eq!(log.last_t(), 50.0);
        assert_eq!(log.dropped, 4);
        assert_eq!(log.between(5.0, 30.0).len(), 3);
    }

    #[test]
    fn cleans_events() {
        let ev = clean_event(&json!({ "t": 812.4, "type": "click", "x": 10.04, "y": 20, "target": "button#cta \"Go\"", "selector": "#cta", "extra": 1 })).unwrap();
        assert_eq!(ev, json!({ "t": 812, "type": "click", "x": 10.0, "y": 20.0, "target": "button#cta \"Go\"", "selector": "#cta" }));
        assert!(clean_event(&json!({ "t": 1, "type": "navigate", "url": "http://x" })).is_none());
        assert!(clean_event(&json!({ "t": 1, "type": "pointer", "x": 1 })).is_none());
        assert!(clean_event(&json!({ "type": "hover" })).is_none());
        assert!(clean_event(&json!({ "t": 1, "type": "eval" })).is_none());
        let long = clean_event(&json!({ "t": 1, "type": "input", "value": "x".repeat(500), "target": "t".repeat(500) })).unwrap();
        assert_eq!(long["value"].as_str().unwrap().chars().count(), 82);
        assert!(long["target"].as_str().unwrap().chars().count() <= 161);
        let shift = clean_event(&json!({ "t": 3, "type": "layout-shift", "value": 0.12, "afterInput": true, "sources": ["a", 1, "b", "c", "d", "e", "f"] })).unwrap();
        assert_eq!(shift["sources"].as_array().unwrap().len(), 5);
        assert_eq!(shift["afterInput"], true);
        let shift = clean_event(&json!({ "t": 3, "type": "layout-shift", "value": 0.1, "afterInput": "yes" })).unwrap();
        assert!(shift.get("afterInput").is_none());
        let anim = clean_event(&json!({ "t": 3, "type": "animation", "name": "fade-in", "kind": "animation", "duration": 300, "easing": "ease-out" })).unwrap();
        assert_eq!(anim["duration"], 300.0);
    }

    #[test]
    fn recognises_webm() {
        assert!(is_webm(&[0x1A, 0x45, 0xDF, 0xA3, 0x9F]));
        assert!(!is_webm(b"RIFF....WEBP"));
        assert!(!is_webm(&[]));
    }

    #[test]
    fn limits() {
        assert_eq!(clean_fps(12.0).unwrap(), 12.0);
        assert_eq!(clean_fps(60.0).unwrap(), 30.0);
        assert_eq!(clean_fps(0.0).unwrap_err().status, 400);
        assert_eq!(clean_max_ms(60_000.0).unwrap(), 60_000);
        assert_eq!(clean_max_ms(1e9).unwrap(), MAX_CLIP_MS);
        assert_eq!(clean_max_ms(f64::INFINITY).unwrap_err().status, 400);
    }

    #[test]
    fn meta_round_trip() {
        let meta = Meta {
            id: "0123456789abcdef".into(),
            url: "http://localhost:3000/".into(),
            device: "mobile".into(),
            width: 390,
            height: 844,
            duration_ms: 4200,
            started_at: 1,
            has_voice: true,
        };
        let v = serde_json::to_value(&meta).unwrap();
        assert_eq!(v["durationMs"], 4200);
        assert_eq!(v["hasVoice"], true);
        assert_eq!(serde_json::from_value::<Meta>(v).unwrap(), meta);
    }
}

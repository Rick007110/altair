//! Devices side by side, as `docs/CONTRACT-canvas.md` (section 7) describes.
//!
//! The main preview (`preview`) shows the page at Desktop size; two more child webviews
//! (`preview-2`, `preview-3`) show the same page at Tablet and Mobile size beside it. They are
//! made like the main one: the preview's own profile, no IPC (Tauri's injected scripts are
//! stripped, and `lib.rs` only takes commands from `main`), only local addresses, the same
//! isolated script. They follow the main preview's navigation (a reload, a new address), a link
//! followed in one of them takes the main one there too, and scrolling one scrolls the others to
//! the same element (`preview.js` reports where it is once a frame; the latest wins here).
//! Rulers, guides, pick mode and recording stay with the main preview.

use std::{
    collections::HashMap,
    sync::Mutex,
    time::{Duration, Instant},
};

use serde::Deserialize;
use serde_json::{Value, json};
use tauri::{
    AppHandle, Manager, State, Url, Webview, WebviewUrl, Wry,
    webview::{Color, NewWindowResponse, PageLoadEvent, WebviewBuilder},
};

use crate::{ApiResult, api_err, devtools, preview};

/// The extra webviews, in the UI's order (Tablet, Mobile).
pub const LABELS: [&str; 2] = ["preview-2", "preview-3"];
/// A page that went to an address this recently isn't sent there again (it got there itself,
/// a dev server's live reload, or it's the one the change came from).
const RECENT: Duration = Duration::from_millis(1500);
const MAX_SELECTOR: usize = 1000;

#[derive(Default)]
pub struct SideBySide {
    inner: Mutex<Inner>,
    /// Opening and closing happen one at a time.
    lock: tokio::sync::Mutex<()>,
}

#[derive(Default)]
struct Inner {
    on: bool,
    /// Counts closes: an open that was overtaken by a close doesn't leave a webview behind.
    generation: u64,
    zoom: HashMap<String, f64>,
    /// Our isolated world's execution context in each extra page.
    worlds: HashMap<String, i64>,
    /// Subscriptions on the main preview while the mode is on.
    main_subs: Vec<devtools::Subscription>,
    /// Where each page last went, and when.
    navs: HashMap<String, (String, Instant)>,
    /// The latest scroll position to pass on (and the page it came from); a pass is running.
    pending: Option<(String, Value)>,
    busy: bool,
}

fn inner(app: &AppHandle) -> std::sync::MutexGuard<'_, Inner> {
    app.state::<SideBySide>().inner().inner.lock().unwrap()
}

pub fn is_on(app: &AppHandle) -> bool {
    app.try_state::<SideBySide>().is_some_and(|s| s.inner.lock().unwrap().on)
}

fn check_label(label: &str) -> ApiResult<&'static str> {
    LABELS.iter().copied().find(|l| *l == label).ok_or_else(|| api_err(400, format!("Unknown side-by-side page \"{}\"", label.chars().take(30).collect::<String>())))
}

/* ------------------------------------------------------------ webview --- */

fn builder(app: &AppHandle, label: &'static str) -> WebviewBuilder<Wry> {
    let window_app = app.clone();
    let load_app = app.clone();
    WebviewBuilder::new(label, WebviewUrl::External(Url::parse("about:blank").expect("about:blank")))
        .on_navigation(preview::may_navigate)
        // A local link that opens a new window takes all the pages there (through the main one).
        .on_new_window(move |url, _| {
            if preview::is_local(&url) {
                let app = window_app.clone();
                tauri::async_runtime::spawn(async move {
                    if let Some(main) = app.get_webview(preview::LABEL) {
                        let _ = main.navigate(url);
                    }
                });
            }
            NewWindowResponse::Deny
        })
        .on_page_load(move |wv, payload| {
            if matches!(payload.event(), PageLoadEvent::Finished) {
                let zoom = inner(&load_app).zoom.get(label).copied().unwrap_or(0.0);
                if zoom > 0.0 {
                    let _ = wv.set_zoom(zoom);
                }
            }
        })
        .profile_identifier(preview::PROFILE)
        .zoom_hotkeys_enabled(false)
        .disable_drag_drop_handler()
        .background_color(Color(255, 255, 255, 255))
        .focused(false)
}

async fn create(app: &AppHandle, label: &'static str, bounds: preview::Bounds, scale: f64) -> ApiResult<Webview> {
    let window = app.get_window("main").ok_or_else(|| api_err(500, "The main window is gone"))?;
    let handle = app.clone();
    let rect = bounds.rect();
    let wv = tauri::async_runtime::spawn_blocking(move || window.add_child(builder(&handle, label), rect.position, rect.size))
        .await
        .map_err(|e| api_err(500, e.to_string()))?
        .map_err(|e| api_err(500, format!("Could not open the side-by-side page: {e}")))?;
    let _ = wv.hide();
    let setup = async {
        preview::strip_injected_scripts(&wv).await?;
        let _ = wv.set_zoom(scale);
        attach(app, label, &wv).await
    };
    if let Err(e) = setup.await {
        let _ = wv.close();
        return Err(e);
    }
    Ok(wv)
}

/// The extra page's DevTools: our isolated world and its reports, and where it navigates.
async fn attach(app: &AppHandle, label: &'static str, wv: &Webview) -> ApiResult<()> {
    let a = app.clone();
    devtools::subscribe(wv, "Runtime.executionContextsCleared", move |_| {
        inner(&a).worlds.remove(label);
    })
    .await?;
    let a = app.clone();
    devtools::subscribe(wv, "Runtime.executionContextDestroyed", move |p| {
        let mut i = inner(&a);
        if i.worlds.get(label).copied() == p["executionContextId"].as_i64() {
            i.worlds.remove(label);
        }
    })
    .await?;
    let a = app.clone();
    devtools::subscribe(wv, "Runtime.bindingCalled", move |p| on_report(&a, label, &p)).await?;
    let a = app.clone();
    devtools::subscribe(wv, "Page.domContentEventFired", move |_| follow_later(&a, label)).await?;
    let a = app.clone();
    devtools::subscribe(wv, "Page.frameNavigated", move |p| {
        if let Some(url) = main_frame_url(&p) {
            on_navigated(&a, label, url);
        }
    })
    .await?;
    let a = app.clone();
    devtools::subscribe(wv, "Page.navigatedWithinDocument", move |p| {
        if let Some(url) = p["url"].as_str() {
            on_navigated(&a, label, url.to_string());
        }
    })
    .await?;
    devtools::call(wv, "Runtime.enable", json!({})).await?;
    devtools::call(wv, "Page.enable", json!({})).await?;
    devtools::call(wv, "Runtime.addBinding", json!({ "name": preview::BINDING, "executionContextName": preview::WORLD })).await?;
    devtools::call(wv, "Page.addScriptToEvaluateOnNewDocument", json!({ "source": preview::PAGE_JS, "worldName": preview::WORLD })).await?;
    Ok(())
}

/// The main preview's events this mode needs: its scroll reports, new documents, navigation.
async fn watch_main(app: &AppHandle, main: &Webview) -> Vec<devtools::Subscription> {
    let mut subs = Vec::new();
    let a = app.clone();
    if let Ok(s) = devtools::subscribe(main, "Runtime.bindingCalled", move |p| on_report(&a, preview::LABEL, &p)).await {
        subs.push(s);
    }
    let a = app.clone();
    if let Ok(s) = devtools::subscribe(main, "Page.domContentEventFired", move |_| follow_later(&a, preview::LABEL)).await {
        subs.push(s);
    }
    let a = app.clone();
    if let Ok(s) = devtools::subscribe(main, "Page.frameNavigated", move |p| {
        if let Some(url) = main_frame_url(&p) {
            on_navigated(&a, preview::LABEL, url);
        }
    })
    .await
    {
        subs.push(s);
    }
    let a = app.clone();
    if let Ok(s) = devtools::subscribe(main, "Page.navigatedWithinDocument", move |p| {
        if let Some(url) = p["url"].as_str() {
            on_navigated(&a, preview::LABEL, url.to_string());
        }
    })
    .await
    {
        subs.push(s);
    }
    subs
}

/// The address of a `Page.frameNavigated` for the top frame (with its #fragment), else None.
fn main_frame_url(p: &Value) -> Option<String> {
    let frame = &p["frame"];
    if !frame["parentId"].is_null() {
        return None;
    }
    let url = frame["url"].as_str()?;
    Some(format!("{url}{}", frame["urlFragment"].as_str().unwrap_or_default()))
}

/// Which pages to send to `url` after `from` went there: the main preview leads (the extras
/// follow it, unless they just got there); an extra that went somewhere else takes the main
/// one along (which then brings the other extra).
fn followers(from: &str, url: &str, main_url: &str, navs: &HashMap<String, (String, Instant)>, now: Instant) -> Vec<&'static str> {
    if from == preview::LABEL {
        LABELS.iter().copied().filter(|l| !navs.get(*l).is_some_and(|(u, at)| u == url && now.duration_since(*at) < RECENT)).collect()
    } else if url != main_url {
        vec![preview::LABEL]
    } else {
        Vec::new()
    }
}

fn on_navigated(app: &AppHandle, label: &'static str, url: String) {
    let now = Instant::now();
    let targets = {
        let mut i = inner(app);
        if !i.on {
            return;
        }
        let main_url = app.get_webview(preview::LABEL).and_then(|w| w.url().ok()).map(|u| u.to_string()).unwrap_or_default();
        let t = followers(label, &url, &main_url, &i.navs, now);
        i.navs.insert(label.to_string(), (url.clone(), now));
        t
    };
    let Ok(parsed) = Url::parse(&url) else { return };
    if targets.is_empty() || !preview::is_local(&parsed) {
        return;
    }
    let app = app.clone();
    tauri::async_runtime::spawn(async move {
        for t in targets {
            if let Some(wv) = app.get_webview(t) {
                let _ = wv.navigate(parsed.clone());
            }
        }
    });
}

/* ------------------------------------------------------- page script --- */

/// Our isolated world in an extra page, made if needed.
async fn world(app: &AppHandle, label: &str, wv: &Webview) -> ApiResult<i64> {
    if let Some(id) = inner(app).worlds.get(label).copied() {
        return Ok(id);
    }
    let tree = devtools::call(wv, "Page.getFrameTree", json!({})).await?;
    let frame = tree["frameTree"]["frame"]["id"].as_str().ok_or_else(|| api_err(500, "The page has no frame"))?.to_string();
    let made = devtools::call(wv, "Page.createIsolatedWorld", json!({ "frameId": frame, "worldName": preview::WORLD, "grantUniveralAccess": false })).await?;
    let id = made["executionContextId"].as_i64().ok_or_else(|| api_err(500, "No isolated world"))?;
    inner(app).worlds.insert(label.to_string(), id);
    Ok(id)
}

async fn evaluate(app: &AppHandle, label: &str, wv: &Webview, expression: &str) -> ApiResult<Value> {
    let mut retried = false;
    loop {
        let context = world(app, label, wv).await?;
        let params = json!({ "expression": expression, "contextId": context, "returnByValue": true, "awaitPromise": true, "silent": true });
        match devtools::call(wv, "Runtime.evaluate", params).await {
            Ok(reply) => {
                if reply.get("exceptionDetails").is_some() {
                    return Err(api_err(500, "The page script failed"));
                }
                return Ok(reply["result"]["value"].clone());
            }
            Err(e) if e.status == 500 && !retried => {
                retried = true;
                inner(app).worlds.remove(label);
            }
            Err(e) => return Err(e),
        }
    }
}

/// Runs a call on `__altair` in any of the pages (sending the script along only when it's missing).
async fn run(app: &AppHandle, label: &str, expression: &str) -> ApiResult<Value> {
    let wv = app.get_webview(label).ok_or_else(|| api_err(409, "The side-by-side page isn't open"))?;
    if label == preview::LABEL {
        return preview::run_quick(app, &wv, expression).await;
    }
    const MISSING: &str = "\u{0}altair-missing";
    let guarded = format!("typeof __altair === 'undefined' ? {} : ({expression})", preview::js(MISSING));
    match evaluate(app, label, &wv, &guarded).await? {
        Value::String(s) if s == MISSING => evaluate(app, label, &wv, &format!("{}\n;({expression})", preview::PAGE_JS)).await,
        v => Ok(v),
    }
}

/// A new document starts without the scroll reports: turn them on again.
fn follow_later(app: &AppHandle, label: &'static str) {
    if !is_on(app) {
        return;
    }
    let app = app.clone();
    // The extras (Tablet, Mobile) also lose their scrollbar, like the devices.
    let call = if label == preview::LABEL { "__altair.follow(true)" } else { "(__altair.noScrollbar(true), __altair.follow(true))" };
    tauri::async_runtime::spawn(async move {
        let _ = run(&app, label, call).await;
    });
}

/* -------------------------------------------------------- scroll sync --- */

/// The part of a scroll report that is passed on (and nothing else from the page).
pub fn sync_payload(message: &Value) -> Option<Value> {
    let num = |k: &str| message[k].as_f64().filter(|n| n.is_finite());
    let fy = num("fy")?.clamp(0.0, 1.0);
    let mut out = json!({ "fy": fy });
    if let Some(selector) = message["selector"].as_str().filter(|s| !s.is_empty() && s.len() <= MAX_SELECTOR) {
        out["selector"] = json!(selector);
        out["progress"] = json!(num("progress").unwrap_or(0.0).clamp(-1.0, 2.0));
        out["at"] = json!(num("at").unwrap_or(0.0).clamp(0.0, 1.0));
    }
    Some(out)
}

fn on_report(app: &AppHandle, label: &'static str, params: &Value) {
    if params["name"] != preview::BINDING {
        return;
    }
    let Some(message) = params["payload"].as_str().and_then(|p| serde_json::from_str::<Value>(p).ok()) else { return };
    if message["type"] != "sync" {
        return;
    }
    let Some(payload) = sync_payload(&message) else { return };
    {
        let mut i = inner(app);
        if !i.on {
            return;
        }
        i.pending = Some((label.to_string(), payload));
        if i.busy {
            return;
        }
        i.busy = true;
    }
    let app = app.clone();
    tauri::async_runtime::spawn(async move { pump(&app).await });
}

/// Passes scroll positions on, the latest first; ones that arrived meanwhile are skipped.
async fn pump(app: &AppHandle) {
    loop {
        let next = {
            let mut i = inner(app);
            match i.pending.take() {
                Some(n) if i.on => n,
                _ => {
                    i.busy = false;
                    i.pending = None;
                    return;
                }
            }
        };
        let (from, payload) = next;
        let call = format!("__altair.syncTo({payload})");
        let targets = std::iter::once(preview::LABEL).chain(LABELS).filter(|l| *l != from);
        for t in targets {
            let _ = run(app, t, &call).await;
        }
    }
}

/* ------------------------------------------------------------ closing --- */

/// Closes the extra pages and stops following the main one (the mode or the panel closed, or
/// the app is going).
pub fn close(app: &AppHandle) {
    let Some(state) = app.try_state::<SideBySide>() else { return };
    let (was_on, subs) = {
        let mut i = state.inner.lock().unwrap();
        let generation = i.generation + 1;
        let was_on = i.on;
        let subs = std::mem::take(&mut i.main_subs);
        *i = Inner { generation, ..Inner::default() };
        (was_on, subs)
    };
    for label in LABELS {
        if let Some(wv) = app.get_webview(label) {
            let _ = wv.close();
        }
    }
    if !was_on && subs.is_empty() {
        return;
    }
    if let Some(main) = app.get_webview(preview::LABEL) {
        let app = app.clone();
        tauri::async_runtime::spawn(async move {
            for sub in subs {
                let _ = devtools::unsubscribe(&main, sub).await;
            }
            let _ = preview::run_quick(&app, &main, "__altair.follow(false)").await;
        });
    }
}

/* ----------------------------------------------------------- commands --- */

#[derive(Debug, Deserialize)]
pub struct Frame {
    label: String,
    bounds: preview::Bounds,
    scale: Option<f64>,
}

/// Checked frames: known labels, each once, good bounds and scale.
fn check_frames(frames: Vec<Frame>) -> ApiResult<Vec<(&'static str, preview::Bounds, f64)>> {
    if frames.is_empty() || frames.len() > LABELS.len() {
        return Err(api_err(400, "Give one or two side-by-side pages"));
    }
    let mut out: Vec<(&'static str, preview::Bounds, f64)> = Vec::new();
    for f in frames {
        let label = check_label(&f.label)?;
        if out.iter().any(|(l, _, _)| *l == label) {
            return Err(api_err(400, format!("{label} is given twice")));
        }
        out.push((label, f.bounds.check()?, preview::clean_scale(f.scale)?));
    }
    Ok(out)
}

#[tauri::command]
pub async fn preview_sbs_open(app: AppHandle, state: State<'_, SideBySide>, frames: Vec<Frame>, visible: Option<bool>) -> ApiResult<()> {
    let frames = check_frames(frames)?;
    let main = preview::webview(&app)?;
    let _turn = state.lock.lock().await;
    let generation = state.inner.lock().unwrap().generation;
    let url = main.url().ok().filter(preview::is_local);
    for (label, bounds, scale) in frames {
        state.inner.lock().unwrap().zoom.insert(label.to_string(), scale);
        let wv = match app.get_webview(label) {
            Some(wv) => {
                wv.set_bounds(bounds.rect()).map_err(|e| api_err(500, e.to_string()))?;
                let _ = wv.set_zoom(scale);
                wv
            }
            None => create(&app, label, bounds, scale).await?,
        };
        if state.inner.lock().unwrap().generation != generation {
            // Closed while it opened.
            let _ = wv.close();
            return Err(api_err(409, "Side by side was closed"));
        }
        if let Some(url) = &url {
            inner(&app).navs.insert(label.to_string(), (url.to_string(), Instant::now()));
            let _ = wv.navigate(url.clone());
        }
        if visible != Some(false) {
            let _ = wv.show();
        }
    }
    let first = {
        let mut i = state.inner.lock().unwrap();
        let first = !i.on;
        i.on = true;
        first
    };
    if first {
        let subs = watch_main(&app, &main).await;
        let mut i = state.inner.lock().unwrap();
        if i.generation == generation {
            i.main_subs = subs;
        }
    }
    let _ = preview::run_quick(&app, &main, "__altair.follow(true)").await;
    Ok(())
}

#[tauri::command]
pub async fn preview_sbs_bounds(app: AppHandle, state: State<'_, SideBySide>, frames: Vec<Frame>, visible: bool) -> ApiResult<()> {
    let frames = check_frames(frames)?;
    for (label, bounds, scale) in frames {
        let Some(wv) = app.get_webview(label) else { continue };
        wv.set_bounds(bounds.rect()).map_err(|e| api_err(500, e.to_string()))?;
        let changed = {
            let mut i = state.inner.lock().unwrap();
            let old = i.zoom.insert(label.to_string(), scale);
            old.is_none_or(|z| (z - scale).abs() > 1e-6)
        };
        if changed {
            let _ = wv.set_zoom(scale);
        }
        let _ = if visible { wv.show() } else { wv.hide() };
    }
    Ok(())
}

#[tauri::command]
pub async fn preview_sbs_close(app: AppHandle) -> ApiResult<()> {
    close(&app);
    Ok(())
}

/// A screenshot of one extra page's viewport (`preview_screenshot` takes the main one).
#[tauri::command]
pub async fn preview_sbs_screenshot(app: AppHandle, label: String) -> ApiResult<preview::Shot> {
    let label = check_label(&label)?;
    let wv = app.get_webview(label).ok_or_else(|| api_err(409, "Side by side isn't on"))?;
    let reply = run(&app, label, "__altair.metrics()").await?;
    let mut m: preview::Metrics = serde_json::from_value(reply).map_err(|e| api_err(500, format!("Bad page metrics: {e}")))?;
    if !(m.dpr.is_finite() && m.dpr > 0.0) {
        m.dpr = 1.0;
    }
    let zoom = inner(&app).zoom.get(label).copied().filter(|z| *z > 0.0).unwrap_or(1.0);
    let clip = preview::Clip { x: m.scroll_x, y: m.scroll_y, width: m.width, height: m.height };
    preview::capture(&wv, clip, &m, zoom, false).await
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn labels_and_frames() {
        assert_eq!(check_label("preview-2").unwrap(), "preview-2");
        for bad in ["preview", "main", "preview-4", ""] {
            assert_eq!(check_label(bad).unwrap_err().status, 400);
        }
        let frame = |label: &str, scale: Option<f64>| -> Frame {
            serde_json::from_value(json!({ "label": label, "bounds": { "x": 1, "y": 2, "width": 300, "height": 400 }, "scale": scale })).unwrap()
        };
        let ok = check_frames(vec![frame("preview-2", Some(0.4)), frame("preview-3", None)]).unwrap();
        assert_eq!(ok.iter().map(|f| (f.0, f.2)).collect::<Vec<_>>(), [("preview-2", 0.4), ("preview-3", 1.0)]);
        assert_eq!(check_frames(Vec::new()).unwrap_err().status, 400);
        assert_eq!(check_frames(vec![frame("preview-2", None), frame("preview-2", None)]).unwrap_err().status, 400);
        assert_eq!(check_frames(vec![frame("preview", None)]).unwrap_err().status, 400);
        assert_eq!(check_frames(vec![frame("preview-3", Some(-1.0))]).unwrap_err().status, 400);
        let mut bad = frame("preview-2", None);
        bad.scale = Some(f64::INFINITY);
        assert_eq!(check_frames(vec![bad]).unwrap_err().status, 400);
    }

    #[test]
    fn scroll_payload_is_filtered() {
        let p = sync_payload(&json!({ "type": "sync", "fy": 0.5, "selector": "main > section:nth-of-type(2)", "progress": 0.25, "at": 0.08, "evil": "x" })).unwrap();
        assert_eq!(p, json!({ "fy": 0.5, "selector": "main > section:nth-of-type(2)", "progress": 0.25, "at": 0.08 }));
        // Out-of-range numbers are clamped, odd selectors dropped, a missing fraction refused.
        let p = sync_payload(&json!({ "fy": 7, "selector": "", "progress": 9 })).unwrap();
        assert_eq!(p, json!({ "fy": 1.0 }));
        let p = sync_payload(&json!({ "fy": 0.2, "selector": "a".repeat(2000) })).unwrap();
        assert!(p.get("selector").is_none());
        assert!(sync_payload(&json!({ "selector": "x" })).is_none());
        assert!(sync_payload(&json!({ "fy": "0.5" })).is_none());
        // It becomes a JS call with a JSON literal: quotes in a selector can't break out.
        let p = sync_payload(&json!({ "fy": 0.1, "selector": "a\"); alert(1); (\"" })).unwrap();
        assert!(format!("__altair.syncTo({p})").contains(r#"a\"); alert(1); (\""#));
    }

    #[test]
    fn who_follows_a_navigation() {
        let now = Instant::now();
        let mut navs = HashMap::new();
        let url = "http://localhost:3000/about";
        // The main preview went somewhere: both extras follow.
        assert_eq!(followers(preview::LABEL, url, url, &navs, now), LABELS.to_vec());
        // One extra just got there by itself (a live reload, or it led): only the other follows.
        navs.insert("preview-2".to_string(), (url.to_string(), now));
        assert_eq!(followers(preview::LABEL, url, url, &navs, now), vec!["preview-3"]);
        // A while later the same address again is a reload: both follow.
        assert_eq!(followers(preview::LABEL, url, url, &navs, now + Duration::from_secs(5)), LABELS.to_vec());
        // An extra went elsewhere: the main preview goes there (and brings the other one).
        assert_eq!(followers("preview-3", "http://localhost:3000/contact", url, &navs, now), vec![preview::LABEL]);
        // An extra followed the main one: nothing more to do.
        assert!(followers("preview-3", url, url, &navs, now).is_empty());
    }
}

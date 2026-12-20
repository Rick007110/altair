//! Quality checks on the preview (accessibility and performance), as `docs/CONTRACT-canvas.md`
//! (section 6) describes.
//!
//! The accessibility checks and the page's performance timeline are read by `audit.js` in our
//! isolated world (after `preview.js`, whose selector and description helpers it uses); the
//! engine's own counters come from the DevTools `Performance` domain. The result goes to the UI
//! as groups of issues and to the model as compact text (at most ~3 KB) with selectors, so it
//! can fix them in the project's files and run the check again. Everything in it comes from
//! the page: the UI wraps the text as untrusted data.

use std::{
    sync::{Arc, Mutex},
    time::Duration,
};

use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use tauri::AppHandle;
use tokio::sync::oneshot;

use crate::{ApiResult, api_err, devtools, preview};

const AUDIT_JS: &str = include_str!("audit.js");
/// The text for the model stays under this many bytes.
const TEXT_BUDGET: usize = 3000;
/// A clean measurement waits this long for the reload, then this long for late paints and shifts.
const RELOAD_TIMEOUT: Duration = Duration::from_secs(30);
const SETTLE: Duration = Duration::from_millis(1500);
const MAX_ISSUES: usize = 300;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum Kind {
    All,
    Accessibility,
    Performance,
}

impl Kind {
    pub fn parse(kind: Option<&str>) -> ApiResult<Kind> {
        match kind.map(str::trim).filter(|k| !k.is_empty()) {
            None | Some("all") => Ok(Kind::All),
            Some("accessibility" | "a11y") => Ok(Kind::Accessibility),
            Some("performance" | "perf") => Ok(Kind::Performance),
            Some(other) => Err(api_err(400, format!("Unknown kind \"{}\": use all, accessibility or performance", cut(other, 40)))),
        }
    }

    fn a11y(self) -> bool {
        self != Kind::Performance
    }

    fn perf(self) -> bool {
        self != Kind::Accessibility
    }
}

/* ------------------------------------------------------------- issues --- */

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct Issue {
    pub check: String,
    /// `error` (fails a rule), `warn` (likely a problem) or `info`.
    pub severity: String,
    /// A selector for the element (empty for page-wide issues).
    #[serde(default)]
    pub selector: String,
    /// A short description of the element (`button.icon "Save"`).
    #[serde(default)]
    pub name: String,
    pub message: String,
    /// How many elements share this issue (grouped ones), 0 or 1 for one.
    #[serde(default)]
    pub count: u32,
}

#[derive(Debug, Clone, PartialEq, Serialize)]
pub struct Group {
    pub check: String,
    pub title: &'static str,
    pub issues: Vec<Issue>,
}

fn title(check: &str) -> &'static str {
    match check {
        "contrast" => "Text contrast (WCAG AA)",
        "alt" => "Images without alt text",
        "label" => "Form fields without a label",
        "name" => "Buttons and links without a name",
        "lang" => "Page language",
        "headings" => "Heading order",
        "ids" => "Duplicate ids",
        "tap" => "Small tap targets",
        "focus" => "Focus styles",
        "viewport" => "Viewport",
        "speed" => "Loading speed",
        "shift" => "Layout shifts",
        "longtask" => "Long tasks",
        "size" => "Page weight",
        "image" => "Oversized images",
        "blocking" => "Render-blocking resources",
        _ => "Other",
    }
}

fn rank(severity: &str) -> u8 {
    match severity {
        "error" => 0,
        "warn" => 1,
        _ => 2,
    }
}

fn cut(s: &str, max: usize) -> String {
    if s.chars().count() <= max { s.to_string() } else { s.chars().take(max).collect::<String>() + "…" }
}

/// Tidies what the page script reported: known severities, bounded strings, a bounded list.
fn clean(issues: Vec<Issue>) -> Vec<Issue> {
    issues
        .into_iter()
        .take(MAX_ISSUES)
        .map(|i| Issue {
            check: cut(&i.check, 20),
            severity: match i.severity.as_str() {
                "error" | "warn" => i.severity,
                _ => "info".into(),
            },
            selector: cut(&i.selector, 300),
            name: cut(&i.name, 90),
            message: cut(&i.message, 300),
            count: i.count,
        })
        .collect()
}

/// Issues grouped by check, the worst groups first (then the biggest), issues by severity.
pub fn group(issues: Vec<Issue>) -> Vec<Group> {
    let mut groups: Vec<Group> = Vec::new();
    for issue in issues {
        match groups.iter_mut().find(|g| g.check == issue.check) {
            Some(g) => g.issues.push(issue),
            None => groups.push(Group { check: issue.check.clone(), title: title(&issue.check), issues: vec![issue] }),
        }
    }
    for g in &mut groups {
        g.issues.sort_by_key(|i| rank(&i.severity));
    }
    let worst = |g: &Group| g.issues.iter().map(|i| rank(&i.severity)).min().unwrap_or(2);
    groups.sort_by(|a, b| worst(a).cmp(&worst(b)).then(b.issues.len().cmp(&a.issues.len())));
    groups
}

/* -------------------------------------------------------- performance --- */

#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct Shift {
    pub selector: String,
    pub name: String,
    pub value: f64,
}

#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct LongTasks {
    pub count: u32,
    pub total_ms: f64,
    pub longest_ms: f64,
}

#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct Resource {
    pub name: String,
    pub bytes: f64,
    pub kind: String,
    pub cached: bool,
}

#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct BigImage {
    pub selector: String,
    pub name: String,
    pub natural: String,
    pub shown: String,
    pub bytes: f64,
}

/// What `audit.js` measures, plus the engine's counters (`Performance.getMetrics`).
#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct Perf {
    pub load_ms: Option<f64>,
    pub dcl_ms: Option<f64>,
    pub ttfb_ms: Option<f64>,
    pub since_load_ms: Option<f64>,
    pub fcp_ms: Option<f64>,
    pub lcp_ms: Option<f64>,
    pub lcp_selector: String,
    pub lcp_name: String,
    pub cls: Option<f64>,
    pub shifts: Vec<Shift>,
    pub long_tasks: Option<LongTasks>,
    pub transfer_bytes: f64,
    pub requests: u32,
    pub largest: Vec<Resource>,
    pub oversized: Vec<BigImage>,
    pub blocking: Vec<String>,
    pub nodes: Option<f64>,
    pub heap_mb: Option<f64>,
    pub script_ms: Option<f64>,
    pub layout_ms: Option<f64>,
    /// The page was reloaded for this measurement.
    pub reloaded: bool,
}

pub fn secs(ms: f64) -> String {
    if ms < 1000.0 { format!("{} ms", ms.round()) } else { format!("{:.2} s", ms / 1000.0) }
}

pub fn bytes(n: f64) -> String {
    if n >= 1_048_576.0 {
        format!("{:.1} MB", n / 1_048_576.0)
    } else if n >= 1024.0 {
        format!("{} KB", (n / 1024.0).round())
    } else {
        format!("{} B", n.round())
    }
}

fn issue(check: &str, severity: &str, selector: &str, name: &str, message: String) -> Issue {
    Issue { check: check.into(), severity: severity.into(), selector: selector.into(), name: name.into(), message, count: 0 }
}

/// The performance findings as issues (Core Web Vitals thresholds for LCP, CLS and FCP).
pub fn perf_issues(p: &Perf) -> Vec<Issue> {
    let mut out = Vec::new();
    if let Some(lcp) = p.lcp_ms {
        let sev = if lcp > 4000.0 { "error" } else if lcp > 2500.0 { "warn" } else { "" };
        if !sev.is_empty() {
            let what = if p.lcp_name.is_empty() { String::new() } else { format!(" ({})", p.lcp_name) };
            out.push(issue("speed", sev, &p.lcp_selector, &p.lcp_name, format!("Largest contentful paint {}{what}: aim for 2.5 s or less.", secs(lcp))));
        }
    }
    if let Some(fcp) = p.fcp_ms.filter(|f| *f > 1800.0) {
        out.push(issue("speed", if fcp > 3000.0 { "error" } else { "warn" }, "", "", format!("First contentful paint {}: aim for 1.8 s or less.", secs(fcp))));
    }
    if let Some(cls) = p.cls.filter(|c| *c > 0.1) {
        let sev = if cls > 0.25 { "error" } else { "warn" };
        out.push(issue("shift", sev, "", "", format!("Cumulative layout shift {cls:.3}: aim for 0.1 or less.")));
        for s in &p.shifts {
            out.push(issue("shift", sev, &s.selector, &s.name, format!("Moved (shift {:.3}). Reserve its space (width/height, aspect-ratio, min-height).", s.value)));
        }
    }
    if let Some(lt) = p.long_tasks.as_ref().filter(|l| l.count > 0) {
        let blocking = (lt.total_ms - 50.0 * lt.count as f64).max(0.0);
        let sev = if blocking > 600.0 { "error" } else if blocking > 200.0 { "warn" } else { "info" };
        out.push(issue(
            "longtask",
            sev,
            "",
            "",
            format!("{} long task{} ({} in all, the longest {}): the page doesn't respond meanwhile.", lt.count, if lt.count == 1 { "" } else { "s" }, secs(lt.total_ms), secs(lt.longest_ms)),
        ));
    }
    if p.transfer_bytes > 2.0 * 1_048_576.0 {
        let sev = if p.transfer_bytes > 5.0 * 1_048_576.0 { "error" } else { "warn" };
        out.push(issue("size", sev, "", "", format!("{} in {} requests: heavy for a phone connection.", bytes(p.transfer_bytes), p.requests)));
    }
    for img in &p.oversized {
        let weight = if img.bytes > 0.0 { format!(", {}", bytes(img.bytes)) } else { String::new() };
        let sev = if img.bytes > 500_000.0 { "error" } else { "warn" };
        out.push(issue("image", sev, &img.selector, &img.name, format!("{} is {} but shown at {}{weight}: serve a smaller file (or srcset).", img.name, img.natural, img.shown)));
    }
    for name in &p.blocking {
        out.push(issue("blocking", "info", "", name, format!("{name} blocks the first paint (defer/async the script, or inline critical CSS).")));
    }
    out
}

/// One line with the measurements, for the text and the panel's header.
pub fn perf_line(p: &Perf) -> String {
    let mut parts = Vec::new();
    if let Some(v) = p.load_ms {
        parts.push(format!("load {}", secs(v)));
    }
    if let Some(v) = p.fcp_ms {
        parts.push(format!("FCP {}", secs(v)));
    }
    if let Some(v) = p.lcp_ms {
        let at = if p.lcp_selector.is_empty() { String::new() } else { format!(" ({})", cut(&p.lcp_selector, 60)) };
        parts.push(format!("LCP {}{at}", secs(v)));
    }
    if let Some(v) = p.cls {
        parts.push(format!("CLS {v:.3}"));
    }
    if let Some(lt) = &p.long_tasks {
        parts.push(format!("long tasks {}", lt.count));
    }
    parts.push(format!("{} in {} requests", bytes(p.transfer_bytes), p.requests));
    if let Some(n) = p.nodes {
        parts.push(format!("{} DOM nodes", n.round()));
    }
    let mut line = format!("Performance: {}.", parts.join(", "));
    if !p.largest.is_empty() {
        let list = p.largest.iter().map(|r| format!("{} {}", cut(&r.name, 50), bytes(r.bytes))).collect::<Vec<_>>().join(", ");
        line.push_str(&format!(" Largest: {list}."));
    }
    if p.reloaded {
        line.push_str(" (Measured on a fresh reload.)");
    } else if let Some(age) = p.since_load_ms.filter(|a| *a > 10_000.0) {
        line.push_str(&format!(" (Times are from the page's last full load, {} ago; reload: true measures afresh.)", secs(age)));
    }
    line
}

/* ------------------------------------------------------------- report --- */

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Report {
    pub url: String,
    pub kind: Kind,
    pub groups: Vec<Group>,
    pub perf: Option<Perf>,
    pub notes: Vec<String>,
    pub errors: usize,
    pub warnings: usize,
    /// The compact text for the model.
    pub text: String,
}

/// The report as text of at most `budget` bytes: the measurements, then each group's issues
/// (selector and message), then notes; what doesn't fit is counted at the end.
pub fn format_text(groups: &[Group], perf: Option<&Perf>, notes: &[String], budget: usize) -> String {
    let mut out = String::new();
    if let Some(p) = perf {
        out.push_str(&perf_line(p));
        out.push('\n');
    }
    let total: usize = groups.iter().map(|g| g.issues.len()).sum();
    if total == 0 {
        out.push_str("No problems found.\n");
    }
    let tail: String = notes.iter().map(|n| format!("Note: {}\n", cut(n, 200))).collect();
    // Room kept for the notes and the "not listed" line.
    let room = budget.saturating_sub(tail.len().min(budget / 4) + 80);
    let mut listed = 0;
    'groups: for g in groups {
        let head = format!("{} ({}):\n", g.title, g.issues.len());
        if out.len() + head.len() > room {
            break;
        }
        out.push_str(&head);
        for i in &g.issues {
            let at = if i.selector.is_empty() { String::new() } else { format!("{} — ", cut(&i.selector, 120)) };
            let line = format!("- [{}] {at}{}\n", i.severity, i.message);
            if out.len() + line.len() > room {
                break 'groups;
            }
            out.push_str(&line);
            listed += 1;
        }
    }
    if listed < total {
        out.push_str(&format!("…and {} more not listed. Fix these, then run preview_audit again.\n", total - listed));
    }
    for n in notes {
        let line = format!("Note: {}\n", cut(n, 200));
        if out.len() + line.len() > budget {
            break;
        }
        out.push_str(&line);
    }
    // Never over the budget, whatever the lines were.
    if out.len() > budget {
        let mut end = budget;
        while !out.is_char_boundary(end) {
            end -= 1;
        }
        out.truncate(end);
    }
    out.trim_end().to_string()
}

pub fn report(url: String, kind: Kind, issues: Vec<Issue>, perf: Option<Perf>, notes: Vec<String>) -> Report {
    let mut all = clean(issues);
    if let Some(p) = &perf {
        all.extend(perf_issues(p));
    }
    let errors = all.iter().filter(|i| i.severity == "error").count();
    let warnings = all.iter().filter(|i| i.severity == "warn").count();
    let groups = group(all);
    let notes: Vec<String> = notes.into_iter().take(10).map(|n| cut(&n, 200)).collect();
    let text = format_text(&groups, perf.as_ref(), &notes, TEXT_BUDGET);
    Report { url, kind, groups, perf, notes, errors, warnings, text }
}

/* ------------------------------------------------------------ running --- */

/// Runs a call on `__altairAudit` in our isolated world (preview.js first, then audit.js).
async fn run_audit(app: &AppHandle, wv: &tauri::Webview, call: &str) -> ApiResult<Value> {
    preview::evaluate(app, wv, &format!("{}\n;{AUDIT_JS}\n;({call})", preview::PAGE_JS)).await
}

/// The engine's counters: DOM nodes, JS heap, script and layout time.
async fn engine_metrics(wv: &tauri::Webview, p: &mut Perf) {
    if devtools::call(wv, "Performance.enable", json!({})).await.is_err() {
        return;
    }
    if let Ok(reply) = devtools::call(wv, "Performance.getMetrics", json!({})).await {
        let get = |name: &str| reply["metrics"].as_array().and_then(|m| m.iter().find(|x| x["name"] == name)).and_then(|x| x["value"].as_f64());
        p.nodes = get("Nodes");
        p.heap_mb = get("JSHeapUsedSize").map(|b| (b / 1_048_576.0 * 10.0).round() / 10.0);
        p.script_ms = get("ScriptDuration").map(|s| (s * 1000.0).round());
        p.layout_ms = get("LayoutDuration").map(|s| (s * 1000.0).round());
    }
    let _ = devtools::call(wv, "Performance.disable", json!({})).await;
}

/// Reloads the page (bypassing the cache) and waits for its load event, then a little longer.
async fn reload_and_wait(wv: &tauri::Webview) -> ApiResult<()> {
    let (tx, rx) = oneshot::channel::<()>();
    let tx = Arc::new(Mutex::new(Some(tx)));
    let sub = devtools::subscribe(wv, "Page.loadEventFired", move |_| {
        if let Some(tx) = tx.lock().unwrap().take() {
            let _ = tx.send(());
        }
    })
    .await?;
    let reloaded = devtools::call(wv, "Page.reload", json!({ "ignoreCache": true })).await;
    let loaded = match reloaded {
        Ok(_) => tokio::time::timeout(RELOAD_TIMEOUT, rx).await,
        Err(e) => {
            let _ = devtools::unsubscribe(wv, sub).await;
            return Err(e);
        }
    };
    let _ = devtools::unsubscribe(wv, sub).await;
    if loaded.is_err() {
        return Err(api_err(504, "The page didn't finish loading within 30 s"));
    }
    tokio::time::sleep(SETTLE).await;
    Ok(())
}

#[derive(Debug, Deserialize)]
struct A11y {
    #[serde(default)]
    issues: Vec<Issue>,
    #[serde(default)]
    notes: Vec<String>,
}

#[tauri::command]
pub async fn preview_audit(app: AppHandle, kind: Option<String>, selector: Option<String>, reload: Option<bool>, mobile: Option<bool>) -> ApiResult<Report> {
    let kind = Kind::parse(kind.as_deref())?;
    let selector = match selector.as_deref().map(str::trim).filter(|s| !s.is_empty()) {
        Some(s) => Some(preview::check_selector(s)?.to_string()),
        None => None,
    };
    let wv = preview::webview(&app)?;
    if reload == Some(true) {
        reload_and_wait(&wv).await?;
    }
    let url = wv.url().map(|u| u.to_string()).unwrap_or_default();
    let mut issues = Vec::new();
    let mut notes = Vec::new();
    if kind.a11y() {
        let args = json!({ "selector": selector, "mobile": mobile == Some(true) });
        let reply = run_audit(&app, &wv, &format!("__altairAudit.accessibility({args})")).await?;
        if let Some(e) = preview::page_error(&reply, selector.as_deref().unwrap_or("the page")) {
            return Err(e);
        }
        let a: A11y = serde_json::from_value(reply).map_err(|e| api_err(500, format!("Bad check result: {e}")))?;
        issues = a.issues;
        notes = a.notes;
    }
    let perf = if kind.perf() {
        let reply = run_audit(&app, &wv, "__altairAudit.performance()").await?;
        let mut p: Perf = serde_json::from_value(reply).map_err(|e| api_err(500, format!("Bad measurement: {e}")))?;
        p.reloaded = reload == Some(true);
        engine_metrics(&wv, &mut p).await;
        Some(p)
    } else {
        None
    };
    Ok(report(url, kind, issues, perf, notes))
}

/// "Show": scrolls the element into view in the preview and outlines it for a moment.
#[tauri::command]
pub async fn preview_highlight(app: AppHandle, selector: String) -> ApiResult<Value> {
    let selector = preview::check_selector(&selector)?;
    let wv = preview::webview(&app)?;
    preview::run_on(&app, &wv, selector, &format!("__altair.flash({})", preview::js(selector))).await
}

#[cfg(test)]
mod tests {
    use super::*;

    fn i(check: &str, severity: &str, selector: &str, message: &str) -> Issue {
        Issue { check: check.into(), severity: severity.into(), selector: selector.into(), name: String::new(), message: message.into(), count: 0 }
    }

    #[test]
    fn kinds() {
        assert_eq!(Kind::parse(None).unwrap(), Kind::All);
        assert_eq!(Kind::parse(Some(" ")).unwrap(), Kind::All);
        assert_eq!(Kind::parse(Some("all")).unwrap(), Kind::All);
        assert_eq!(Kind::parse(Some("accessibility")).unwrap(), Kind::Accessibility);
        assert_eq!(Kind::parse(Some("performance")).unwrap(), Kind::Performance);
        let bad = Kind::parse(Some("seo")).unwrap_err();
        assert_eq!(bad.status, 400);
        assert!(bad.message.contains("seo"));
        assert!(Kind::All.a11y() && Kind::All.perf());
        assert!(!Kind::Accessibility.perf() && !Kind::Performance.a11y());
    }

    #[test]
    fn cleans_and_groups() {
        let mut long = i("alt", "nonsense", &"x".repeat(500), &"m".repeat(500));
        long.name = "n".repeat(200);
        let cleaned = clean(vec![long]);
        assert_eq!(cleaned[0].severity, "info");
        assert!(cleaned[0].selector.chars().count() <= 301);
        assert!(cleaned[0].message.chars().count() <= 301);
        assert_eq!(clean(vec![i("a", "error", "", "m"); MAX_ISSUES + 5]).len(), MAX_ISSUES);

        let groups = group(vec![
            i("headings", "warn", "h4", "skip"),
            i("contrast", "error", "p", "low"),
            i("headings", "info", "", "no h1"),
            i("ids", "warn", "#a", "dup"),
            i("ids", "warn", "#b", "dup"),
            i("contrast", "warn", "span", "meh"),
        ]);
        let order: Vec<_> = groups.iter().map(|g| g.check.as_str()).collect();
        // Errors first; among warnings, the bigger group first.
        assert_eq!(order, ["contrast", "headings", "ids"]);
        assert_eq!(groups[0].title, "Text contrast (WCAG AA)");
        assert_eq!(groups[0].issues[0].severity, "error");
        assert_eq!(groups[1].issues[0].severity, "warn");
    }

    #[test]
    fn performance_issues() {
        let p = Perf {
            lcp_ms: Some(4200.0),
            lcp_selector: "img.hero".into(),
            lcp_name: "img.hero".into(),
            fcp_ms: Some(900.0),
            cls: Some(0.18),
            shifts: vec![Shift { selector: "div.banner".into(), name: "div.banner".into(), value: 0.15 }],
            long_tasks: Some(LongTasks { count: 3, total_ms: 450.0, longest_ms: 250.0 }),
            transfer_bytes: 3.0 * 1_048_576.0,
            requests: 9,
            oversized: vec![BigImage { selector: "img.hero".into(), name: "/hero.jpg".into(), natural: "4000×3000".into(), shown: "390×292".into(), bytes: 2_000_000.0 }],
            blocking: vec!["/style.css".into()],
            ..Perf::default()
        };
        let issues = perf_issues(&p);
        let find = |c: &str| issues.iter().filter(|i| i.check == c).collect::<Vec<_>>();
        assert_eq!(find("speed").len(), 1, "a fast FCP isn't an issue");
        assert_eq!(find("speed")[0].severity, "error");
        assert_eq!(find("speed")[0].selector, "img.hero");
        assert_eq!(find("shift").len(), 2);
        assert_eq!(find("shift")[1].selector, "div.banner");
        assert_eq!(find("longtask")[0].severity, "warn");
        assert_eq!(find("size")[0].severity, "warn");
        assert!(find("image")[0].message.contains("4000×3000"));
        assert_eq!(find("blocking")[0].severity, "info");
        // A fast, light page has nothing to say.
        let good = Perf { lcp_ms: Some(800.0), fcp_ms: Some(300.0), cls: Some(0.01), transfer_bytes: 200_000.0, ..Perf::default() };
        assert!(perf_issues(&good).is_empty());
        let line = perf_line(&p);
        assert!(line.starts_with("Performance: "));
        assert!(line.contains("LCP 4.20 s (img.hero)"));
        assert!(line.contains("CLS 0.180"));
        assert!(line.contains("3.0 MB in 9 requests"));
        assert_eq!(secs(912.4), "912 ms");
        assert_eq!(bytes(2048.0), "2 KB");
    }

    #[test]
    fn text_stays_within_budget() {
        let many: Vec<Issue> = (0..200).map(|n| i("contrast", "error", &format!("main > p:nth-of-type({n})"), &"low contrast text here ".repeat(4))).collect();
        let notes = vec!["Contrast not checked for 3 text elements on a background image or gradient.".to_string()];
        let r = report("http://localhost:4801/".into(), Kind::Accessibility, many, None, notes);
        assert!(r.text.len() <= TEXT_BUDGET, "{} bytes", r.text.len());
        assert!(r.text.starts_with("Text contrast (WCAG AA) (200):"));
        assert!(r.text.contains("- [error] main > p:nth-of-type(0) — low contrast"));
        assert!(r.text.contains("more not listed"));
        assert!(r.text.contains("Note: Contrast not checked"));
        assert_eq!(r.errors, 200);

        let none = report("http://localhost/".into(), Kind::Accessibility, Vec::new(), None, Vec::new());
        assert_eq!(none.text, "No problems found.");
        assert_eq!((none.errors, none.warnings), (0, 0));

        // A tiny budget is still respected (and cut on a character boundary).
        let small = format_text(&group(vec![i("alt", "error", "img.é", &"é".repeat(100))]), None, &[], 50);
        assert!(small.len() <= 50);
    }

    #[test]
    fn page_script_results_parse() {
        let v = json!({ "issues": [{ "check": "alt", "severity": "error", "selector": "img", "name": "img", "message": "No alt", "count": 1 }], "notes": ["n"] });
        let a: A11y = serde_json::from_value(v).unwrap();
        assert_eq!(a.issues[0].check, "alt");
        let p: Perf = serde_json::from_value(json!({ "loadMs": 120, "cls": null, "longTasks": { "count": 1, "totalMs": 80, "longestMs": 80 }, "largest": [{ "name": "/a.js", "bytes": 10 }] })).unwrap();
        assert_eq!(p.load_ms, Some(120.0));
        assert_eq!(p.cls, None);
        assert_eq!(p.long_tasks.unwrap().count, 1);
        assert_eq!(p.largest[0].name, "/a.js");
        // The page script's errors map like the other preview calls.
        assert_eq!(preview::page_error(&json!({ "error": "none" }), "#x").unwrap().status, 404);
    }
}

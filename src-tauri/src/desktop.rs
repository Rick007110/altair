//! What Altair does outside its own page: the theme of the window itself, Windows notifications,
//! and the shortcut that brings it up from anywhere.
//!
//! The settings live in the UI. Only the theme is kept here too (desktop.json), because the splash
//! and the window's backdrop are drawn before the UI has run.

use std::{
    collections::{HashMap, HashSet},
    path::PathBuf,
    sync::Mutex,
};

use serde::{Deserialize, Serialize};
use tauri::{utils::config::WindowEffectsConfig, window::Effect, AppHandle, Emitter, Manager, State, WebviewUrl};

#[derive(Clone, Copy, Debug, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum Theme {
    Dark,
    Light,
    /// "Automatic" in Settings: as Windows has it, also when nothing is saved yet.
    #[default]
    System,
}

impl Theme {
    fn is_light(self, windows_is_light: bool) -> bool {
        match self {
            Theme::Dark => false,
            Theme::Light => true,
            Theme::System => windows_is_light,
        }
    }
}

/// desktop.json in the app's config folder.
#[derive(Default, Serialize, Deserialize)]
struct Saved {
    #[serde(default)]
    theme: Theme,
}

fn read_saved(text: &str) -> Saved {
    serde_json::from_str(text).unwrap_or_default()
}

#[derive(Default)]
pub struct Desktop {
    theme: Mutex<Theme>,
    /// Shown notifications by chat, so a click still reaches us and a newer one takes its place.
    #[cfg(windows)]
    toasts: Mutex<HashMap<String, windows::UI::Notifications::ToastNotification>>,
    /// Replies that already asked for attention since the user last looked at Altair.
    asked: Mutex<HashSet<String>>,
}

/* -------------------------------------------------------------- theme --- */

fn saved_path(identifier: &str) -> Option<PathBuf> {
    Some(PathBuf::from(std::env::var_os("APPDATA")?).join(identifier).join("desktop.json"))
}

fn effects(light: bool) -> WindowEffectsConfig {
    WindowEffectsConfig { effects: vec![if light { Effect::MicaLight } else { Effect::MicaDark }], ..Default::default() }
}

/// The page of a window, told which look to start with (index.html and splash.html read `theme`).
fn themed_url(page: &str, light: bool) -> String {
    let page = page.split('?').next().unwrap_or(page);
    if light { format!("{page}?theme=light") } else { page.to_string() }
}

/// Before the windows exist: they open in the saved theme, so a light Altair never flashes dark.
///
/// Tauri's own window theme stays "Dark" on purpose. It would also set the `prefers-color-scheme`
/// of the preview, whose page must not change with Altair's look.
pub fn prepare<R: tauri::Runtime>(context: &mut tauri::Context<R>) -> Desktop {
    let config = context.config_mut();
    let theme = saved_path(&config.identifier)
        .and_then(|p| std::fs::read_to_string(p).ok())
        .map(|t| read_saved(&t).theme)
        .unwrap_or_default();
    let light = theme.is_light(windows_is_light());
    for window in &mut config.app.windows {
        if let WebviewUrl::App(page) = &window.url {
            window.url = WebviewUrl::App(themed_url(&page.to_string_lossy(), light).into());
        }
        if window.window_effects.is_some() {
            window.window_effects = Some(effects(light));
        }
    }
    Desktop { theme: Mutex::new(theme), ..Default::default() }
}

fn dress_window(app: &AppHandle, light: bool) {
    if let Some(main) = app.get_window("main") {
        let _ = main.set_effects(effects(light));
    }
}

/// Saves the theme for the next start and dresses the window. Returns whether that means light.
#[tauri::command]
pub fn set_theme(app: AppHandle, state: State<'_, Desktop>, theme: Theme) -> bool {
    let changed = std::mem::replace(&mut *state.theme.lock().unwrap(), theme) != theme;
    let light = theme.is_light(windows_is_light());
    if changed {
        if let (Some(path), Ok(text)) = (saved_path(&app.config().identifier), serde_json::to_string(&Saved { theme })) {
            if let Some(dir) = path.parent() {
                let _ = std::fs::create_dir_all(dir);
            }
            let _ = std::fs::write(path, text);
        }
        dress_window(&app, light);
    }
    light
}

#[cfg(windows)]
const PERSONALIZE: &str = r"Software\Microsoft\Windows\CurrentVersion\Themes\Personalize";

/// Where Windows keeps its light or dark setting. A test build can be pointed at a key of its own.
#[cfg(windows)]
fn personalize() -> Vec<u16> {
    #[cfg(debug_assertions)]
    if let Ok(key) = std::env::var("ALTAIR_THEME_KEY") {
        return wide(&key);
    }
    wide(PERSONALIZE)
}

#[cfg(windows)]
fn wide(s: &str) -> Vec<u16> {
    s.encode_utf16().chain([0]).collect()
}

/// Whether Windows' own setting for apps is light. Windows itself takes a missing one as light.
#[cfg(windows)]
fn windows_is_light() -> bool {
    use windows_sys::Win32::System::Registry::{RegGetValueW, HKEY_CURRENT_USER, RRF_RT_REG_DWORD};
    let mut value = 0u32;
    let mut size = size_of::<u32>() as u32;
    // SAFETY: both strings end in a zero and `value` has room for the four bytes of a DWORD.
    let result = unsafe {
        RegGetValueW(
            HKEY_CURRENT_USER,
            personalize().as_ptr(),
            wide("AppsUseLightTheme").as_ptr(),
            RRF_RT_REG_DWORD,
            std::ptr::null_mut(),
            (&raw mut value).cast(),
            &mut size,
        )
    };
    result != 0 || value != 0
}

#[cfg(not(windows))]
fn windows_is_light() -> bool {
    false
}

/// Tells the UI when Windows switches between light and dark ("windows-theme", with `true` for
/// light). The page can't see it itself: its own `prefers-color-scheme` is pinned (see `prepare`).
#[cfg(windows)]
fn watch_windows_theme(app: AppHandle) {
    use windows_sys::Win32::System::Registry::{RegNotifyChangeKeyValue, RegOpenKeyExW, HKEY_CURRENT_USER, KEY_NOTIFY, REG_NOTIFY_CHANGE_LAST_SET};
    std::thread::spawn(move || {
        let mut key = std::ptr::null_mut();
        // SAFETY: the path ends in a zero; the key stays open for as long as this thread runs.
        if unsafe { RegOpenKeyExW(HKEY_CURRENT_USER, personalize().as_ptr(), 0, KEY_NOTIFY, &mut key) } != 0 {
            return;
        }
        let mut light = windows_is_light();
        // SAFETY: a valid key; the call waits here until something under it changes.
        while unsafe { RegNotifyChangeKeyValue(key, 0, REG_NOTIFY_CHANGE_LAST_SET, std::ptr::null_mut(), 0) } == 0 {
            let now = windows_is_light();
            if now == light {
                continue;
            }
            light = now;
            if *app.state::<Desktop>().theme.lock().unwrap() == Theme::System {
                dress_window(&app, light);
            }
            let _ = app.emit_to("main", "windows-theme", light);
        }
    });
}

/* ------------------------------------------------------ bringing it up --- */

/// Whether Altair, or a dialog of its own such as the folder picker, is the window in front.
#[cfg(windows)]
fn in_front(app: &AppHandle) -> bool {
    use windows_sys::Win32::UI::WindowsAndMessaging::{GetAncestor, GetForegroundWindow, GA_ROOTOWNER};
    let Some(hwnd) = app.get_window("main").and_then(|w| w.hwnd().ok()) else { return false };
    // SAFETY: plain queries; a null or closed window gives null back.
    let front = unsafe { GetAncestor(GetForegroundWindow(), GA_ROOTOWNER) };
    front == hwnd.0
}

#[cfg(not(windows))]
fn in_front(app: &AppHandle) -> bool {
    app.get_window("main").is_some_and(|w| w.is_focused().unwrap_or(false))
}

/// Still behind the splash: the window shows itself in a moment, and not before it's ready.
fn starting(app: &AppHandle) -> bool {
    !app.state::<crate::AppState>().revealed.load(std::sync::atomic::Ordering::SeqCst)
}

fn bring_up(app: &AppHandle) {
    if starting(app) {
        return;
    }
    if let Some(main) = app.get_window("main") {
        let _ = main.unminimize();
        let _ = main.show();
        let _ = main.set_focus();
    }
    // Keys go to the page, not to the bare window around it.
    if let Some(page) = app.get_webview("main") {
        let _ = page.set_focus();
    }
}

/* ----------------------------------------------------------- shortcut --- */

/// Registers the shortcut that brings Altair up (`"Ctrl+Shift+Space"`), or none for "".
/// Fails with "taken" when another program has it and "invalid" when it isn't a key combination.
#[tauri::command]
pub async fn set_shortcut(app: AppHandle, shortcut: String) -> Result<(), &'static str> {
    use tauri_plugin_global_shortcut::{GlobalShortcutExt, Shortcut, ShortcutState};
    let keys = app.global_shortcut();
    let _ = keys.unregister_all();
    if shortcut.trim().is_empty() {
        return Ok(());
    }
    let parsed: Shortcut = shortcut.parse().map_err(|_| "invalid")?;
    keys.on_shortcut(parsed, |app, _, event| {
        if event.state != ShortcutState::Pressed {
            return;
        }
        if in_front(app) {
            if let Some(main) = app.get_window("main") {
                let _ = main.minimize();
            }
        } else {
            bring_up(app);
            let _ = app.emit_to("main", "summoned", ());
        }
    })
    .map_err(|_| "taken")
}

/* ------------------------------------------------------ notifications --- */

#[derive(Clone, Copy, Debug, PartialEq, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum Kind {
    Done,
    Failed,
    Approval,
}

impl Kind {
    fn heading(self) -> &'static str {
        match self {
            Kind::Done => "Your reply is ready",
            Kind::Failed => "The reply didn’t finish",
            Kind::Approval => "Altair needs your approval",
        }
    }
}

fn escape(text: &str) -> String {
    text.chars()
        // Control characters aren't allowed in XML at all, escaped or not.
        .filter(|c| !c.is_control())
        .map(|c| match c {
            '&' => "&amp;".to_string(),
            '<' => "&lt;".into(),
            '>' => "&gt;".into(),
            '"' => "&quot;".into(),
            c => c.into(),
        })
        .collect()
}

fn toast_xml(kind: Kind, title: &str) -> String {
    let title: String = title.chars().take(80).collect();
    format!(
        "<toast><visual><binding template=\"ToastGeneric\"><text>{}</text><text>{}</text></binding></visual></toast>",
        kind.heading(),
        escape(&title)
    )
}

/// Shows a Windows notification for a chat, unless Altair is in front. A newer one for the same
/// chat replaces the older, and a reply asks for approval at most once until the user has been back.
/// Clicking it brings Altair up and sends the UI "open-chat" with the chat's id.
#[tauri::command]
pub fn notify(app: AppHandle, state: State<'_, Desktop>, kind: Kind, chat: String, reply: String, title: String) -> Result<bool, String> {
    if in_front(&app) || (kind == Kind::Approval && !state.asked.lock().unwrap().insert(reply)) {
        return Ok(false);
    }
    #[cfg(windows)]
    show_toast(&app, &state, kind, chat, &title).map_err(|e| e.message())?;
    Ok(true)
}

#[cfg(windows)]
fn show_toast(app: &AppHandle, state: &Desktop, kind: Kind, chat: String, title: &str) -> windows::core::Result<()> {
    use windows::{
        core::HSTRING,
        Data::Xml::Dom::XmlDocument,
        Foundation::TypedEventHandler,
        UI::Notifications::{ToastNotification, ToastNotificationManager},
    };
    let xml = XmlDocument::new()?;
    xml.LoadXml(&HSTRING::from(toast_xml(kind, title)))?;
    let toast = ToastNotification::CreateToastNotification(&xml)?;
    // Same tag, same notification: Windows swaps the old one for this. Tags hold 64 characters.
    toast.SetTag(&HSTRING::from(chat.chars().take(64).collect::<String>()))?;
    toast.SetGroup(&HSTRING::from("chats"))?;
    toast.Activated(&TypedEventHandler::new({
        let app = app.clone();
        let chat = chat.clone();
        move |_, _| {
            bring_up(&app);
            let _ = app.emit_to("main", "open-chat", &chat);
            Ok(())
        }
    }))?;
    ToastNotificationManager::CreateToastNotifierWithId(&HSTRING::from(&app.config().identifier))?.Show(&toast)?;
    state.toasts.lock().unwrap().insert(chat, toast);
    Ok(())
}

/// The user is looking at Altair again: its notifications have done their work.
pub fn seen(app: &AppHandle) {
    let state = app.state::<Desktop>();
    state.asked.lock().unwrap().clear();
    #[cfg(windows)]
    {
        use windows::{core::HSTRING, UI::Notifications::ToastNotificationManager};
        if std::mem::take(&mut *state.toasts.lock().unwrap()).is_empty() {
            return;
        }
        if let Ok(history) = ToastNotificationManager::History() {
            let _ = history.ClearWithId(&HSTRING::from(&app.config().identifier));
        }
    }
}

/// Windows shows notifications only for an app it knows by id. The installer's Start menu shortcut
/// takes care of that; this covers a missing shortcut and test builds, with the name and icon.
#[cfg(windows)]
fn introduce(app: &AppHandle) {
    use windows_sys::Win32::System::Registry::{RegSetKeyValueW, HKEY_CURRENT_USER, REG_SZ};
    let Ok(dir) = app.path().app_config_dir() else { return };
    let icon = dir.join("icon.png");
    if !icon.exists() {
        let _ = std::fs::create_dir_all(&dir);
        let _ = std::fs::write(&icon, include_bytes!("../icons/128x128.png"));
    }
    let key = wide(&format!(r"Software\Classes\AppUserModelId\{}", app.config().identifier));
    for (name, value) in [("DisplayName", "Altair".to_string()), ("IconUri", icon.to_string_lossy().into_owned())] {
        let value = wide(&value);
        // SAFETY: every string ends in a zero, and the size counts the bytes including it.
        unsafe { RegSetKeyValueW(HKEY_CURRENT_USER, key.as_ptr(), wide(name).as_ptr(), REG_SZ, value.as_ptr().cast(), (value.len() * 2) as u32) };
    }
}

pub fn setup(app: &AppHandle) {
    #[cfg(windows)]
    {
        introduce(app);
        watch_windows_theme(app.clone());
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn themes() {
        assert!(Theme::Light.is_light(false));
        assert!(!Theme::Dark.is_light(true));
        assert!(Theme::System.is_light(true) && !Theme::System.is_light(false));
        assert_eq!(read_saved(r#"{"theme":"light"}"#).theme, Theme::Light);
        assert_eq!(read_saved(r#"{"theme":"sepia"}"#).theme, Theme::System);
        assert_eq!(read_saved("not json").theme, Theme::System);
        assert_eq!(read_saved("{}").theme, Theme::System);
        assert_eq!(Desktop::default().theme.into_inner().unwrap(), Theme::System);
        assert_eq!(serde_json::to_string(&Saved { theme: Theme::System }).unwrap(), r#"{"theme":"system"}"#);
    }

    #[test]
    fn pages_know_their_theme() {
        assert_eq!(themed_url("index.html", true), "index.html?theme=light");
        assert_eq!(themed_url("splash.html?theme=light", false), "splash.html");
    }

    #[test]
    fn toasts_hold_only_the_title() {
        let xml = toast_xml(Kind::Done, "Q&A <b>\u{7}\"x\"");
        assert!(xml.contains("<text>Your reply is ready</text><text>Q&amp;A &lt;b&gt;&quot;x&quot;</text>"), "{xml}");
        assert!(toast_xml(Kind::Approval, &"a".repeat(500)).len() < 300);
    }

    #[test]
    fn shortcuts_from_settings_parse() {
        use tauri_plugin_global_shortcut::Shortcut;
        for s in ["Ctrl+Shift+Space", "Alt+KeyK", "Ctrl+Alt+Digit1", "Super+F9", "Ctrl+Shift+Backquote", "Ctrl+Alt+ArrowUp", "Ctrl+Shift+NumpadAdd"] {
            assert!(s.parse::<Shortcut>().is_ok(), "{s}");
        }
        assert!("Ctrl+".parse::<Shortcut>().is_err());
    }
}

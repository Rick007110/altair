//! The Chrome DevTools Protocol on a WebView2 webview, as `docs/CONTRACT-canvas.md` (section 2) describes.
//!
//! WebView2 exposes CDP on the webview itself (`CallDevToolsProtocolMethod`,
//! `GetDevToolsProtocolEventReceiver`), so no debugging port is opened. Every COM call has to run on
//! the UI thread: `with_webview` gets us there, and a oneshot channel brings the result back to the
//! async command that asked. The preview (phase 6) uses this; phase 7 adds `Page.startScreencast`.

use std::time::Duration;

use serde_json::Value;
use tauri::Webview;
use tokio::sync::oneshot;
use webview2_com::{
    CallDevToolsProtocolMethodCompletedHandler, DevToolsProtocolEventReceivedEventHandler,
    Microsoft::Web::WebView2::Win32::ICoreWebView2, take_pwstr,
};
use windows_core::{HSTRING, PWSTR};

use crate::{ApiError, ApiResult, api_err};

/// A CDP call that takes longer than this is given up on (a screenshot of a long page takes a while).
const CALL_TIMEOUT: Duration = Duration::from_secs(30);

fn gone() -> ApiError {
    api_err(409, "The preview isn't open")
}

/// Runs `work` with the webview's `ICoreWebView2` on the UI thread and waits for what it sends back.
/// `work` gets the sender; dropping it unsent (the webview closed, a COM call failed) is an error.
pub async fn on_ui<T: Send + 'static>(
    wv: &Webview,
    work: impl FnOnce(ICoreWebView2, oneshot::Sender<ApiResult<T>>) + Send + 'static,
) -> ApiResult<T> {
    let (tx, rx) = oneshot::channel();
    wv.with_webview(move |platform| {
        // SAFETY: plain COM calls on the UI thread, which is where `with_webview` runs us.
        match unsafe { platform.controller().CoreWebView2() } {
            Ok(core) => work(core, tx),
            Err(e) => {
                let _ = tx.send(Err(api_err(500, format!("WebView2: {e}"))));
            }
        }
    })
    .map_err(|_| gone())?;
    match tokio::time::timeout(CALL_TIMEOUT, rx).await {
        Ok(Ok(result)) => result,
        Ok(Err(_)) => Err(gone()),
        Err(_) => Err(api_err(504, "The preview didn't answer in time")),
    }
}

/// The message of a CDP error reply (`{"code":-32000,"message":"…"}`), or the raw text.
pub fn error_message(json: &str) -> String {
    serde_json::from_str::<Value>(json)
        .ok()
        .and_then(|v| v["message"].as_str().map(str::to_string))
        .unwrap_or_else(|| json.chars().take(300).collect())
}

/// Calls one CDP method, e.g. `call(&wv, "Page.captureScreenshot", json!({ "format": "png" }))`.
pub async fn call(wv: &Webview, method: &str, params: Value) -> ApiResult<Value> {
    let method_name = method.to_string();
    let params = if params.is_null() { "{}".to_string() } else { params.to_string() };
    let result = on_ui(wv, move |core, tx| {
        let handler = CallDevToolsProtocolMethodCompletedHandler::create(Box::new(move |status, json| {
            let reply = match status {
                Ok(()) => serde_json::from_str::<Value>(&json).map_err(|e| api_err(500, format!("DevTools sent bad JSON: {e}"))),
                Err(e) if json.is_empty() => Err(api_err(500, format!("DevTools: {e}"))),
                Err(_) => Err(api_err(500, format!("DevTools: {}", error_message(&json)))),
            };
            let _ = tx.send(reply);
            Ok(())
        }));
        // SAFETY: COM call on the UI thread. If it fails, the handler (and its sender) is dropped
        // and the caller sees the preview as gone.
        let _ = unsafe { core.CallDevToolsProtocolMethod(&HSTRING::from(method_name), &HSTRING::from(params), &handler) };
    })
    .await;
    result.map_err(|e| if e.status == 500 { api_err(500, format!("{method}: {}", e.message)) } else { e })
}

/// A subscription made with [`subscribe`]; pass it to [`unsubscribe`] to stop it.
#[derive(Debug, Clone)]
#[allow(dead_code)] // Read by `unsubscribe`, which phase 7 (screencast) uses.
pub struct Subscription {
    pub event: String,
    pub token: i64,
}

/// Calls `f` with the parameters of every `event` (e.g. `Runtime.consoleAPICalled`). Most events
/// only fire once their domain is enabled (`Runtime.enable`, `Page.enable`). `f` runs on the UI
/// thread: keep it short and hand longer work to a task.
pub async fn subscribe(wv: &Webview, event: &str, f: impl FnMut(Value) + Send + 'static) -> ApiResult<Subscription> {
    let name = event.to_string();
    let token = on_ui(wv, move |core, tx| {
        let mut f = f;
        let handler = DevToolsProtocolEventReceivedEventHandler::create(Box::new(move |_, args| {
            if let Some(args) = args {
                let mut json = PWSTR::null();
                // SAFETY: COM call on the UI thread; `take_pwstr` frees the string.
                unsafe { args.ParameterObjectAsJson(&mut json)? };
                f(serde_json::from_str(&take_pwstr(json)).unwrap_or(Value::Null));
            }
            Ok(())
        }));
        let mut token = 0i64;
        // SAFETY: COM calls on the UI thread.
        let added = unsafe {
            core.GetDevToolsProtocolEventReceiver(&HSTRING::from(name.as_str()))
                .and_then(|receiver| receiver.add_DevToolsProtocolEventReceived(&handler, &mut token))
        };
        let _ = tx.send(added.map(|_| token).map_err(|e| api_err(500, format!("DevTools event {name}: {e}"))));
    })
    .await?;
    Ok(Subscription { event: event.to_string(), token })
}

/// Stops a subscription. Nothing happens if the webview is gone.
#[allow(dead_code)] // Phase 7 (screencast) stops its frame subscription with this.
pub async fn unsubscribe(wv: &Webview, sub: Subscription) -> ApiResult<()> {
    on_ui(wv, move |core, tx| {
        // SAFETY: COM calls on the UI thread.
        let removed = unsafe {
            core.GetDevToolsProtocolEventReceiver(&HSTRING::from(sub.event.as_str()))
                .and_then(|receiver| receiver.remove_DevToolsProtocolEventReceived(sub.token))
        };
        let _ = tx.send(removed.map_err(|e| api_err(500, e.to_string())));
    })
    .await
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn reads_cdp_error_messages() {
        assert_eq!(error_message(r#"{"code":-32000,"message":"No node with given id found"}"#), "No node with given id found");
        assert_eq!(error_message("plain failure"), "plain failure");
    }
}

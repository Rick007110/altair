//! Context windows of models on local servers, read where the server says them: LM Studio's own
//! API, Ollama's running models and Modelfile parameters, Unsloth Studio's status. Short timeouts;
//! any failure just means "unknown".

use std::time::Duration;

use serde_json::{Value, json};
use tauri::State;

use crate::{AppState, ApiResult, Target, api_err, providers, reach_error, reply_error, target, upstream_message, with_auth};

const QUICK: Duration = Duration::from_secs(2);

/// A positive number, or nothing.
fn positive(v: &Value) -> Option<u64> {
    v.as_u64().filter(|n| *n > 0)
}

async fn get_json(req: reqwest::RequestBuilder) -> Option<Value> {
    let resp = req.timeout(QUICK).send().await.ok()?;
    if !resp.status().is_success() {
        return None;
    }
    resp.json().await.ok()
}

/* ----------------------------------------------------------- LM Studio --- */

/// One model of LM Studio's own API (`/api/v0/models`).
pub struct LmModel {
    pub id: String,
    pub vision: bool,
    /// The window it is loaded with, else the most it can take (for the model picker).
    pub context: Option<u64>,
    /// The window it is loaded with right now; `None` while it isn't loaded.
    pub loaded: Option<u64>,
}

/// LM Studio's model entry → (loaded window, largest window).
pub fn lmstudio_context(m: &Value) -> (Option<u64>, Option<u64>) {
    let loaded = if m["state"] == "loaded" { positive(&m["loaded_context_length"]) } else { None };
    (loaded, positive(&m["max_context_length"]))
}

pub fn lmstudio_parse(data: &Value) -> Vec<LmModel> {
    data["data"]
        .as_array()
        .into_iter()
        .flatten()
        .filter_map(|m| {
            let (loaded, max) = lmstudio_context(m);
            Some(LmModel { id: m["id"].as_str()?.to_string(), vision: m["type"] == "vlm", context: loaded.or(max), loaded })
        })
        .collect()
}

/// The models of LM Studio's own API. Empty when that API isn't there (an older LM Studio, or
/// another server on its address): it never fails the model list.
pub async fn lmstudio_models(http: &reqwest::Client, t: &Target) -> Vec<LmModel> {
    let Some(base) = t.url.strip_suffix("/v1") else { return Vec::new() };
    get_json(with_auth(http.get(format!("{base}/api/v0/models")), &t.key)).await.map(|d| lmstudio_parse(&d)).unwrap_or_default()
}

/* -------------------------------------------------------------- Ollama --- */

/// The window of `model` among Ollama's running models (`/api/ps`, newer versions say it).
pub fn ollama_ps_context(ps: &Value, model: &str) -> Option<u64> {
    ps["models"]
        .as_array()
        .into_iter()
        .flatten()
        .find(|m| m["name"] == model || m["model"] == model)
        .and_then(|m| positive(&m["context_length"]))
}

/// `num_ctx` from a model's Modelfile parameters (`/api/show`), e.g. "num_ctx 8192".
pub fn ollama_num_ctx(show: &Value) -> Option<u64> {
    show["parameters"].as_str()?.lines().find_map(|line| {
        let mut words = line.split_whitespace();
        (words.next() == Some("num_ctx")).then(|| words.next()?.parse().ok()).flatten().filter(|n| *n > 0)
    })
}

/// Running: the window it runs with. Otherwise its Modelfile's `num_ctx`. Without either the
/// window is Ollama's own default, which depends on its version and settings: unknown.
async fn ollama(http: &reqwest::Client, t: &Target, model: &str) -> Option<u64> {
    let root = t.url.strip_suffix("/v1").unwrap_or(&t.url);
    if let Some(n) = get_json(http.get(format!("{root}/api/ps"))).await.and_then(|ps| ollama_ps_context(&ps, model)) {
        return Some(n);
    }
    let show = get_json(http.post(format!("{root}/api/show")).json(&json!({ "model": model, "name": model }))).await?;
    ollama_num_ctx(&show)
}

/* ------------------------------------------------------------- Unsloth --- */

/// The same model, whether named by its id or by a path or repo that ends in it.
fn same_model(a: &str, b: &str) -> bool {
    let (a, b) = (a.to_lowercase(), b.to_lowercase());
    a == b || a.ends_with(&format!("/{b}")) || b.ends_with(&format!("/{a}"))
}

/// Unsloth Studio's `/v1/status`: the loaded model's runtime window, when it is `model`.
pub fn unsloth_context(status: &Value, model: &str) -> Option<u64> {
    let active = status["active_model"].as_str().into_iter();
    let loaded = status["loaded"].as_array().into_iter().flatten().filter_map(Value::as_str);
    let is_loaded = active.chain(loaded).any(|name| same_model(name, model));
    if is_loaded { positive(&status["context_length"]) } else { None }
}

async fn unsloth(http: &reqwest::Client, t: &Target, model: &str) -> Option<u64> {
    let status = get_json(with_auth(http.get(format!("{}/status", t.url)), &t.key)).await?;
    unsloth_context(&status, model)
}

/* ------------------------------------------------------------- command --- */

/// The context window a local model runs with right now, when its server says it; `None` for
/// cloud models and whenever it isn't known. Never fails.
#[tauri::command]
pub async fn model_context(state: State<'_, AppState>, model: String) -> ApiResult<Option<u64>> {
    let Some((p, name)) = providers::split_model(&model) else { return Ok(None) };
    if !p.local {
        return Ok(None);
    }
    let Ok(t) = target(&state, p) else { return Ok(None) };
    Ok(match p.id {
        "lmstudio" => lmstudio_models(&state.http, &t).await.into_iter().find(|m| m.id == name).and_then(|m| m.loaded),
        "ollama" => ollama(&state.http, &t, name).await,
        "unsloth" => unsloth(&state.http, &t, name).await,
        _ => None,
    })
}

/// Loads a model on LM Studio or Ollama, for the error card's fix button (both load a model when
/// asked for it, so this only helps when that is switched off or failed). Unsloth Studio is never
/// asked: loading there needs the user, in Unsloth Studio itself.
#[tauri::command]
pub async fn load_local_model(state: State<'_, AppState>, model: String) -> ApiResult<()> {
    let (p, name) = providers::split_model(&model).ok_or_else(|| api_err(400, format!("Unknown model: {model}")))?;
    let t = target(&state, p)?;
    let root = t.url.strip_suffix("/v1").unwrap_or(&t.url).to_string();
    let request = match p.id {
        // An empty generate request loads the model and keeps it loaded.
        "ollama" => state.http.post(format!("{root}/api/generate")).json(&json!({ "model": name })),
        "lmstudio" => with_auth(state.http.post(format!("{root}/api/v1/models/load")), &t.key).json(&json!({ "model": name })),
        _ => return Err(api_err(400, format!("Load {name} in {} itself.", t.name))),
    };
    let resp = request.timeout(LOAD_TIME).send().await.map_err(|e| reach_error(&t, e))?;
    let status = resp.status().as_u16();
    if (200..300).contains(&status) {
        return Ok(());
    }
    let body = resp.text().await.unwrap_or_default();
    if p.id == "lmstudio" && (status == 404 || status == 405) {
        return Err(api_err(status, format!("This LM Studio can't load models for other apps. Load {name} in LM Studio.")));
    }
    Err(reply_error(&t, name, status, upstream_message(status, &body), &body))
}

/// Loading a big model from disk takes a while.
const LOAD_TIME: Duration = Duration::from_secs(180);

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn reads_lmstudio() {
        let data = json!({"object": "list", "data": [
            {"id": "qwen3-8b", "type": "llm", "state": "loaded", "max_context_length": 40960, "loaded_context_length": 8192},
            {"id": "gemma-3-12b", "type": "vlm", "state": "not-loaded", "max_context_length": 131072},
            {"id": "nomic-embed", "type": "embeddings", "state": "not-loaded"},
            {"type": "llm"}
        ]});
        let models = lmstudio_parse(&data);
        assert_eq!(models.len(), 3);
        assert_eq!((models[0].context, models[0].loaded, models[0].vision), (Some(8192), Some(8192), false));
        assert_eq!((models[1].context, models[1].loaded, models[1].vision), (Some(131_072), None, true));
        assert_eq!((models[2].context, models[2].loaded), (None, None));
    }

    #[test]
    fn reads_ollama() {
        let ps = json!({"models": [{"name": "llama3.2:latest", "model": "llama3.2:latest", "context_length": 4096}, {"name": "qwen3:8b"}]});
        assert_eq!(ollama_ps_context(&ps, "llama3.2:latest"), Some(4096));
        assert_eq!(ollama_ps_context(&ps, "qwen3:8b"), None);
        assert_eq!(ollama_ps_context(&json!({}), "x"), None);
        let show = json!({"parameters": "stop                           \"<|eot_id|>\"\nnum_ctx                        16384\ntemperature 0.6",
                          "model_info": {"llama.context_length": 131072}});
        assert_eq!(ollama_num_ctx(&show), Some(16384));
        assert_eq!(ollama_num_ctx(&json!({"parameters": "temperature 0.6"})), None);
        assert_eq!(ollama_num_ctx(&json!({})), None);
    }

    #[test]
    fn reads_unsloth() {
        let status = json!({"active_model": "unsloth/Qwen3-4B-GGUF", "loaded": ["unsloth/Qwen3-4B-GGUF"], "context_length": 32768, "max_context_length": 131072});
        assert_eq!(unsloth_context(&status, "unsloth/Qwen3-4B-GGUF"), Some(32768));
        assert_eq!(unsloth_context(&status, "qwen3-4b-gguf"), Some(32768));
        assert_eq!(unsloth_context(&status, "other-model"), None);
        assert_eq!(unsloth_context(&json!({"active_model": null, "loaded": [], "context_length": null}), "x"), None);
    }
}

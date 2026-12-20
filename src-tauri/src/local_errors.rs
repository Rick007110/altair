//! Plain, actionable messages for errors from AI servers on the user's own PC (LM Studio, Ollama,
//! Unsloth Studio). The server's own words stay available to the UI as the error's `detail`.

use std::sync::OnceLock;

use regex::Regex;
use serde_json::Value;

/// What went wrong, as far as the server's message tells.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Cause {
    /// Nothing answers on the server's address.
    NotRunning,
    /// The server runs but has no model loaded (and won't load one by itself).
    NotLoaded,
    /// The server doesn't have the model at all.
    NotFound,
    /// The conversation doesn't fit the model's context window.
    ContextFull,
    /// The GPU or the PC ran out of memory.
    OutOfMemory,
}

impl Cause {
    /// The `code` the UI gets with the error (it picks a fix button by it).
    pub fn code(self) -> &'static str {
        match self {
            Cause::NotRunning => "not_running",
            Cause::NotLoaded => "not_loaded",
            Cause::NotFound => "model_missing",
            Cause::ContextFull => "context_full",
            Cause::OutOfMemory => "out_of_memory",
        }
    }
}

pub struct Explained {
    pub cause: Cause,
    pub message: String,
}

fn re(cell: &'static OnceLock<Regex>, pattern: &str) -> &'static Regex {
    cell.get_or_init(|| Regex::new(pattern).expect("valid pattern"))
}

/// The cause behind a local server's error message, if it is one of the known ones.
pub fn cause_of(status: u16, message: &str) -> Option<Cause> {
    let m = message.to_lowercase();
    let has = |words: &[&str]| words.iter().any(|w| m.contains(w));
    static OOM: OnceLock<Regex> = OnceLock::new();

    // Memory first: an allocation failure may mention the context it was allocating for.
    if has(&[
        "out of memory",
        "outofmemory",
        "cudamalloc",
        "failed to allocate",
        "unable to allocate",
        "not enough memory",
        "insufficient memory",
        "requires more system memory",
        "insufficient vram",
        "not enough vram",
    ]) || re(&OOM, r"\boom\b").is_match(&m)
    {
        return Some(Cause::OutOfMemory);
    }
    if has(&[
        "context length",
        "context size",
        "context window",
        "context_length_exceeded",
        "exceed_context_size",
        "n_ctx",
        "maximum context",
        "context overflow",
        "when context the overflows",
        "prompt is too long",
        "prompt too long",
        "input is too long",
        "too many tokens",
    ]) {
        return Some(Cause::ContextFull);
    }
    if has(&[
        "no model loaded",
        "no models loaded",
        "no model is loaded",
        "no model is currently loaded",
        "model not loaded",
        "model is not loaded",
        "models/load",
        "load a model",
        "please load",
    ]) {
        return Some(Cause::NotLoaded);
    }
    let names_model = m.contains("model");
    if has(&["model not found", "try pulling it", "no such model", "model_not_found", "unknown model", "invalid model", "pull model manifest", "is not downloaded"])
        || (names_model && (has(&["not found", "does not exist", "doesn't exist", "couldn't find", "could not find"]) || status == 404))
    {
        return Some(Cause::NotFound);
    }
    None
}

/// The model's context size, if the error says it: llama.cpp's `n_ctx` field in the body, or
/// a number in the message ("context length of only 4096 tokens", "maximum context length is 8192").
pub fn context_tokens(message: &str, body: &str) -> Option<u64> {
    if let Ok(v) = serde_json::from_str::<Value>(body) {
        if let Some(n) = v["error"]["n_ctx"].as_u64().or_else(|| v["n_ctx"].as_u64()).filter(|n| *n > 0) {
            return Some(n);
        }
    }
    static NUMBER: OnceLock<Regex> = OnceLock::new();
    let lower = message.to_lowercase();
    re(
        &NUMBER,
        r"(?:context (?:length|size|window)(?: is| of)?(?: only)?|n_ctx\s*[:=]?|maximum context length is)\s*(?:of\s*)?(?:only\s*)?\(?\s*(\d[\d,]{2,9})",
    )
    .captures(&lower)
    .and_then(|c| c[1].replace(',', "").parse().ok())
    .filter(|n: &u64| *n >= 128)
}

/// `32768` → `32,768`.
fn thousands(n: u64) -> String {
    let digits = n.to_string();
    let mut out = String::with_capacity(digits.len() + digits.len() / 3);
    for (i, c) in digits.chars().enumerate() {
        if i > 0 && (digits.len() - i) % 3 == 0 {
            out.push(',');
        }
        out.push(c);
    }
    out
}

/// "LM Studio isn't running on http://localhost:1234/v1. Start it and try again."
pub fn not_running(name: &str, url: &str) -> String {
    format!("{name} isn't running on {url}. Start it and try again.")
}

/// A plain message for a local server's error, per provider. `body` is the response body (may be
/// empty); `None` when the error isn't one of the known causes (the raw message is shown then).
pub fn explain(provider: &str, name: &str, model: &str, status: u16, message: &str, body: &str) -> Option<Explained> {
    let cause = cause_of(status, message)?;
    let text = match cause {
        // Found from the connection, not from a message (see `not_running`).
        Cause::NotRunning => format!("{name} isn't running. Start it and try again."),
        Cause::NotLoaded => match provider {
            "unsloth" => format!("No model is loaded in Unsloth Studio. Load {model} there, or turn on Model auto-switch in its Settings > API."),
            "lmstudio" => format!("No model is loaded in LM Studio. Load {model} there, or turn on Just-in-Time model loading in its Developer settings."),
            "ollama" => format!("Ollama hasn't loaded {model}. Load it and try again."),
            _ => format!("No model is loaded in {name}. Load {model} there and try again."),
        },
        Cause::NotFound => match provider {
            "ollama" => format!("{model} isn't downloaded in Ollama. Run `ollama pull {model}`, or pick another model."),
            "lmstudio" => format!("LM Studio doesn't have {model}. Download it in LM Studio, or pick another model."),
            "unsloth" => format!("Unsloth Studio doesn't have {model}. Download it there, or pick another model."),
            _ => format!("{name} doesn't have {model}. Download it there, or pick another model."),
        },
        Cause::ContextFull => {
            let size = context_tokens(message, body).map(|n| format!(" ({} tokens)", thousands(n))).unwrap_or_default();
            format!("The conversation is longer than this model's context{size}. Start a new chat or raise the context length in {name}.")
        }
        Cause::OutOfMemory => format!(
            "{name} ran out of memory with {model}. Close other apps that use the GPU, pick a smaller model or quantization, or lower the context length in {name}."
        ),
    };
    Some(Explained { cause, message: text })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn maps_known_errors() {
        // (provider, status, raw message, expected cause)
        let table: &[(&str, u16, &str, Option<Cause>)] = &[
            ("unsloth", 400, "No model loaded. Call POST /models/load first, or enable model auto-switch.", Some(Cause::NotLoaded)),
            ("unsloth", 409, "No model is currently loaded", Some(Cause::NotLoaded)),
            ("lmstudio", 400, "No models loaded. Please load a model in the developer page or use the `lms load` command.", Some(Cause::NotLoaded)),
            ("lmstudio", 404, "Model qwen3-8b not found", Some(Cause::NotFound)),
            ("lmstudio", 400, "Invalid model identifier \"foo\". Please specify a valid downloaded model.", Some(Cause::NotFound)),
            ("ollama", 404, "model \"llama3.2\" not found, try pulling it first", Some(Cause::NotFound)),
            ("ollama", 500, "pull model manifest: file does not exist", Some(Cause::NotFound)),
            (
                "lmstudio",
                400,
                "Trying to keep the first 5310 tokens when context the overflows. However, the model is loaded with context length of only 4096 tokens, which is not enough. Try to load the model with a larger context length, or provide a shorter input",
                Some(Cause::ContextFull),
            ),
            ("unsloth", 400, "the request exceeds the available context size, try increasing it", Some(Cause::ContextFull)),
            ("ollama", 400, "This model's maximum context length is 8192 tokens. However, you requested 9000 tokens.", Some(Cause::ContextFull)),
            ("ollama", 500, "model requires more system memory (12.3 GiB) than is available (7.9 GiB)", Some(Cause::OutOfMemory)),
            ("unsloth", 500, "CUDA error: out of memory", Some(Cause::OutOfMemory)),
            ("lmstudio", 500, "Failed to load model: failed to allocate buffer for kv cache", Some(Cause::OutOfMemory)),
            ("llama", 500, "OOM while loading", Some(Cause::OutOfMemory)),
            // Not ours: left as the server said it.
            ("unsloth", 401, "Not authenticated", None),
            ("ollama", 400, "tools are not supported", None),
            ("lmstudio", 500, "Zoom in on the room", None),
            ("lmstudio", 404, "Not Found", None),
        ];
        for (provider, status, message, expected) in table {
            assert_eq!(cause_of(*status, message), *expected, "{provider} {status} {message}");
            assert_eq!(explain(provider, "X", "m", *status, message, "").map(|e| e.cause), *expected);
        }
    }

    #[test]
    fn words_messages_per_provider() {
        let unsloth = explain("unsloth", "Unsloth", "qwen3-4b", 400, "No model loaded. Call POST /models/load first", "").unwrap();
        assert_eq!(
            unsloth.message,
            "No model is loaded in Unsloth Studio. Load qwen3-4b there, or turn on Model auto-switch in its Settings > API."
        );
        assert_eq!(unsloth.cause.code(), "not_loaded");
        let ollama = explain("ollama", "Ollama", "llama3.2", 404, "model \"llama3.2\" not found, try pulling it first", "").unwrap();
        assert_eq!(ollama.message, "llama3.2 isn't downloaded in Ollama. Run `ollama pull llama3.2`, or pick another model.");
        let oom = explain("lmstudio", "LM Studio", "big", 500, "out of memory", "").unwrap();
        assert!(oom.message.starts_with("LM Studio ran out of memory with big."));
        assert_eq!(not_running("LM Studio", "http://localhost:1234/v1"), "LM Studio isn't running on http://localhost:1234/v1. Start it and try again.");
    }

    #[test]
    fn reads_the_context_size() {
        let lm = explain(
            "lmstudio",
            "LM Studio",
            "m",
            400,
            "Trying to keep the first 5310 tokens when context the overflows. However, the model is loaded with context length of only 4096 tokens, which is not enough.",
            "",
        )
        .unwrap();
        assert_eq!(lm.message, "The conversation is longer than this model's context (4,096 tokens). Start a new chat or raise the context length in LM Studio.");
        // llama.cpp puts it in the body.
        let body = r#"{"error":{"code":400,"message":"the request exceeds the available context size, try increasing it","type":"exceed_context_size_error","n_prompt_tokens":40000,"n_ctx":32768}}"#;
        let us = explain("unsloth", "Unsloth", "m", 400, "the request exceeds the available context size, try increasing it", body).unwrap();
        assert!(us.message.contains("(32,768 tokens)"), "{}", us.message);
        assert_eq!(context_tokens("This model's maximum context length is 131072 tokens.", ""), Some(131_072));
        assert_eq!(context_tokens("n_ctx: 8192", ""), Some(8192));
        // No number: no size in the message.
        let plain = explain("ollama", "Ollama", "m", 400, "prompt is too long", "").unwrap();
        assert_eq!(plain.message, "The conversation is longer than this model's context. Start a new chat or raise the context length in Ollama.");
        assert_eq!(thousands(1_000_000), "1,000,000");
        assert_eq!(thousands(512), "512");
    }
}

//! AI providers and the one event format every provider's stream is turned into.
//!
//! Each provider has an id ("groq"), and models are addressed as
//! `provider:model` (e.g. `groq:openai/gpt-oss-120b`). The UI only ever sees
//! [`Event`]s, so it doesn't care which provider produced a reply.

use serde::Serialize;
use serde_json::{Map, Value, json};

/// How we talk to a provider.
pub enum Kind {
    /// `/models` + `/chat/completions` with SSE, as OpenAI defined it.
    OpenAiCompat,
    /// Claude's Messages API, through the official `anthropic` SDK (see `anthropic.rs`).
    Anthropic,
}

/// Where a provider's key lives. Local servers have none.
pub struct KeySpec {
    /// Windows Credential Manager entry.
    pub vault_service: &'static str,
    /// Environment variable (and, in dev builds, the project's .env).
    pub env: &'static str,
    /// The provider works without a key too (custom servers).
    pub optional: bool,
}

pub struct Provider {
    pub id: &'static str,
    pub name: &'static str,
    /// Default endpoint; empty means the user has to give one.
    pub base_url: &'static str,
    /// The user can point it at another address (local and custom servers).
    pub url_editable: bool,
    /// Runs on this PC: skipped quietly when its server isn't running.
    pub local: bool,
    pub kind: Kind,
    pub key: Option<KeySpec>,
    /// Model ids containing any of these are not chat models (speech, moderation, embeddings).
    pub non_chat: &'static [&'static str],
    /// The name this provider uses for the reply length limit.
    pub max_tokens_field: &'static str,
    /// Ask for a final usage chunk (`stream_options.include_usage`). Off for Groq, which always
    /// reports usage (under `x_groq`). A server that refuses the option is asked again without it.
    pub stream_usage: bool,
}

const fn key(vault_service: &'static str, env: &'static str) -> Option<KeySpec> {
    Some(KeySpec { vault_service, env, optional: false })
}

pub const PROVIDERS: &[Provider] = &[
    Provider {
        id: "groq",
        name: "Groq",
        base_url: "https://api.groq.com/openai/v1",
        url_editable: false,
        local: false,
        kind: Kind::OpenAiCompat,
        // Vault names keep the old app name ("Harness") so saved keys carry over.
        key: key("Harness (Groq API key)", "GROQ_API_KEY"),
        non_chat: &["whisper", "tts", "guard", "playai", "orpheus", "distil", "embed"],
        max_tokens_field: "max_completion_tokens",
        stream_usage: false,
    },
    Provider {
        id: "anthropic",
        name: "Anthropic Claude",
        base_url: "https://api.anthropic.com",
        url_editable: false,
        local: false,
        kind: Kind::Anthropic,
        key: key("Harness (Anthropic API key)", "ANTHROPIC_API_KEY"),
        non_chat: &[],
        // The SDK names it; unused here.
        max_tokens_field: "max_tokens",
        stream_usage: false,
    },
    Provider {
        id: "openai",
        name: "OpenAI",
        base_url: "https://api.openai.com/v1",
        url_editable: false,
        local: false,
        kind: Kind::OpenAiCompat,
        key: key("Harness (OpenAI API key)", "OPENAI_API_KEY"),
        non_chat: &[
            "embedding", "whisper", "tts", "dall-e", "image", "moderation", "audio", "realtime", "transcribe", "babbage",
            "davinci", "search", "computer-use", "sora", "codex", "deep-research", "-pro",
        ],
        max_tokens_field: "max_completion_tokens",
        stream_usage: true,
    },
    Provider {
        id: "xai",
        name: "xAI Grok",
        base_url: "https://api.x.ai/v1",
        url_editable: false,
        local: false,
        kind: Kind::OpenAiCompat,
        key: key("Harness (xAI API key)", "XAI_API_KEY"),
        non_chat: &["image", "imagine", "video", "embed"],
        max_tokens_field: "max_completion_tokens",
        stream_usage: true,
    },
    Provider {
        id: "deepseek",
        name: "DeepSeek",
        base_url: "https://api.deepseek.com/v1",
        url_editable: false,
        local: false,
        kind: Kind::OpenAiCompat,
        key: key("Harness (DeepSeek API key)", "DEEPSEEK_API_KEY"),
        non_chat: &[],
        max_tokens_field: "max_tokens",
        stream_usage: true,
    },
    Provider {
        id: "lmstudio",
        name: "LM Studio",
        base_url: "http://localhost:1234/v1",
        url_editable: true,
        local: true,
        kind: Kind::OpenAiCompat,
        key: None,
        non_chat: &["embed"],
        max_tokens_field: "max_tokens",
        stream_usage: true,
    },
    Provider {
        id: "ollama",
        name: "Ollama",
        base_url: "http://localhost:11434/v1",
        url_editable: true,
        local: true,
        kind: Kind::OpenAiCompat,
        key: None,
        non_chat: &["embed"],
        max_tokens_field: "max_tokens",
        stream_usage: true,
    },
    Provider {
        id: "unsloth",
        name: "Unsloth",
        base_url: "http://localhost:8888/v1",
        url_editable: true,
        local: true,
        kind: Kind::OpenAiCompat,
        // Unsloth Studio asks for its own sk-unsloth-… key; optional so a running server still answers.
        key: Some(KeySpec { vault_service: "Altair (Unsloth API key)", env: "UNSLOTH_API_KEY", optional: true }),
        non_chat: &["embed"],
        max_tokens_field: "max_tokens",
        stream_usage: true,
    },
    Provider {
        id: "custom",
        name: "Custom",
        base_url: "",
        url_editable: true,
        local: false,
        kind: Kind::OpenAiCompat,
        key: Some(KeySpec { vault_service: "Harness (Custom API key)", env: "CUSTOM_API_KEY", optional: true }),
        non_chat: &["embed", "whisper", "tts"],
        max_tokens_field: "max_tokens",
        stream_usage: true,
    },
];

pub fn find(id: &str) -> Option<&'static Provider> {
    PROVIDERS.iter().find(|p| p.id == id)
}

/// `groq:openai/gpt-oss-120b` → (Groq, `openai/gpt-oss-120b`).
pub fn split_model(qualified: &str) -> Option<(&'static Provider, &str)> {
    let (provider, model) = qualified.split_once(':')?;
    Some((find(provider)?, model))
}

/// A base URL the user typed: http(s) only, no trailing slash.
pub fn clean_url(url: &str) -> Option<String> {
    let url = url.trim().trim_end_matches('/');
    let rest = url.strip_prefix("http://").or_else(|| url.strip_prefix("https://"))?;
    (!rest.is_empty() && !rest.contains(char::is_whitespace)).then(|| url.to_string())
}

/* ------------------------------------------------------------- vision --- */

/// Names of local and custom models that can see (matched anywhere in the name, any case).
const VISION_NAMES: &[&str] = &[
    "vision", "llava", "moondream", "pixtral", "gemma-3", "gemma3", "gemma-4", "gemma4", "llama-4", "llama4", "minicpm-v",
    "qwen2.5-vl", "qwen3-vl", "mistral-small-3.1", "mistral-small-3.2", "mistral-small3.1", "mistral-small3.2",
    "granite-vision", "phi-4-multimodal", "internvl",
];

/// `vl` as a word of its own (`qwen2-vl`, `qwen2.5vl:7b`), not inside one (`evolve`).
fn has_vl(name: &str) -> bool {
    let bytes = name.as_bytes();
    name.match_indices("vl").any(|(i, _)| {
        let before = i.checked_sub(1).map(|j| bytes[j]);
        let after = bytes.get(i + 2).copied();
        !before.is_some_and(|b| b.is_ascii_alphabetic()) && !after.is_some_and(|b| b.is_ascii_alphabetic())
    })
}

/// `o1`, `o3` and their dated snapshots (`o3-2025-04-16`), not `o3-mini`.
fn is_o_model(name: &str, base: &str) -> bool {
    name.strip_prefix(base)
        .is_some_and(|rest| rest.is_empty() || rest.strip_prefix('-').is_some_and(|d| !d.is_empty() && d.bytes().all(|b| b.is_ascii_digit() || b == b'-')))
}

/// A best guess at whether a model can see images, from its provider and name.
pub fn vision(provider: &str, model: &str) -> bool {
    let name = model.to_lowercase();
    match provider {
        "anthropic" => true,
        "openai" => {
            ["gpt-4o", "chatgpt-4o", "gpt-4.1", "gpt-5", "o4"].iter().any(|p| name.starts_with(p))
                || is_o_model(&name, "o1")
                || is_o_model(&name, "o3")
        }
        "xai" => name.starts_with("grok-4") || name.contains("vision"),
        "groq" => ["llama-4", "vision", "scout", "maverick"].iter().any(|w| name.contains(w)),
        "deepseek" => false,
        _ => has_vl(&name) || VISION_NAMES.iter().any(|w| name.contains(w)),
    }
}

/* ------------------------------------------------------------- events --- */

/// What the UI receives while a reply streams, whatever the provider.
#[derive(Debug, Clone, Serialize)]
#[serde(tag = "type", rename_all = "snake_case", rename_all_fields = "camelCase")]
pub enum Event {
    Text {
        text: String,
    },
    Reasoning {
        text: String,
    },
    /// A piece of a tool call; arguments arrive in fragments, keyed by `index`.
    ToolCall {
        index: u32,
        #[serde(skip_serializing_if = "Option::is_none")]
        id: Option<String>,
        #[serde(skip_serializing_if = "Option::is_none")]
        name: Option<String>,
        #[serde(skip_serializing_if = "Option::is_none")]
        args: Option<String>,
    },
    /// What a request's input came to, sent as the reply starts (Claude), so a reply that is
    /// stopped or breaks off still counts it.
    Input {
        input_tokens: u64,
        #[serde(skip_serializing_if = "Option::is_none")]
        cached_tokens: Option<u64>,
    },
    Usage {
        /// All input, including the cached part.
        #[serde(skip_serializing_if = "Option::is_none")]
        input_tokens: Option<u64>,
        /// All output, including thinking.
        output_tokens: u64,
        /// The part of the input read from the provider's cache.
        #[serde(skip_serializing_if = "Option::is_none")]
        cached_tokens: Option<u64>,
        /// The part of the input written to the cache (some providers charge extra for it).
        #[serde(skip_serializing_if = "Option::is_none")]
        cache_write_tokens: Option<u64>,
        /// Time spent generating, as the provider measured it.
        #[serde(skip_serializing_if = "Option::is_none")]
        gen_ms: Option<f64>,
        #[serde(skip_serializing_if = "Option::is_none")]
        total_ms: Option<f64>,
    },
    /// Claude's own content blocks of a turn that ended in `tool_use` (thinking with its signature,
    /// text, tool calls), for the UI to send back unchanged on the reply's next round.
    Native {
        content: Value,
    },
    /// Something to tell the user about this reply (e.g. Claude handed it to a fallback model).
    Notice {
        text: String,
    },
    Done {
        #[serde(skip_serializing_if = "Option::is_none")]
        stop: Option<String>,
    },
    Error {
        message: String,
        status: u16,
    },
}

/* -------------------------------------------------------------- tools --- */

/// The UI's tool definitions (`{ name, description, parameters }`); empty means no tools.
pub fn tool_defs(body: &Value) -> &[Value] {
    body["tools"].as_array().map_or(&[], Vec::as_slice)
}

/// Plain text of a UI message: a string, or its text parts joined by a blank line (image parts
/// are left out).
pub fn text_of(content: &Value) -> String {
    match content {
        Value::String(s) => s.clone(),
        Value::Array(parts) => {
            let texts: Vec<&str> = parts.iter().filter_map(|p| p["text"].as_str()).filter(|t| !t.is_empty()).collect();
            texts.join("\n\n")
        }
        _ => String::new(),
    }
}

/// An image part of a UI message: `{ type: "image", mime, data }`, data in base64.
pub struct Image<'a> {
    pub mime: &'a str,
    pub data: &'a str,
}

/// The image parts of a UI message's content (none for a string).
pub fn images_of(content: &Value) -> Vec<Image<'_>> {
    content.as_array().into_iter().flatten().filter_map(image_part).collect()
}

/// One part as an image, if it is an image part with data.
pub fn image_part(part: &Value) -> Option<Image<'_>> {
    if part["type"] != "image" {
        return None;
    }
    let data = part["data"].as_str().filter(|d| !d.is_empty())?;
    Some(Image { mime: part["mime"].as_str().unwrap_or("image/png"), data })
}

/// True when any message of the request carries an image.
pub fn has_images(body: &Value) -> bool {
    body["messages"].as_array().into_iter().flatten().any(|m| !images_of(&m["content"]).is_empty())
}

/// What the user sees when a model refuses images.
pub const NO_VISION: &str = "This model can't see images. Pick a model with the eye in the model picker, or remove the image.";

/// True when a 400 says the model can't take images.
pub fn rejects_images(status: u16, message: &str) -> bool {
    let message = message.to_lowercase();
    let names_images = ["image", "vision", "multimodal", "image_url"].iter().any(|w| message.contains(w))
        && ["support", "not", "cannot", "invalid"].iter().any(|w| message.contains(w));
    // Groq's text-only models: "messages[1].content must be a string" (only asked when we sent images).
    status == 400 && (names_images || message.contains("content must be a string"))
}

/// The tool calls of an assistant message, if it has any.
pub fn tool_calls(m: &Value) -> &[Value] {
    m["tool_calls"].as_array().map_or(&[], Vec::as_slice)
}

/// A tool result as the model reads it: errors start with `Error: `.
pub fn result_text(m: &Value) -> String {
    let content = text_of(&m["content"]);
    if m["is_error"].as_bool() == Some(true) { format!("Error: {content}") } else { content }
}

/// An assistant message with its tool calls written into the text, for a request without tools.
pub fn flat_assistant(m: &Value) -> String {
    let calls: Vec<String> = tool_calls(m)
        .iter()
        .map(|c| format!("[Used tool {} with {}]", c["name"].as_str().unwrap_or_default(), c["arguments"].as_str().unwrap_or_default()))
        .collect();
    let text = text_of(&m["content"]);
    match (text.is_empty(), calls.is_empty()) {
        (_, true) => text,
        (true, false) => calls.join("\n"),
        (false, false) => format!("{text}\n\n{}", calls.join("\n")),
    }
}

/// A tool message as user text, for a request without tools.
pub fn flat_result(m: &Value) -> String {
    format!("Result of {}: {}", m["name"].as_str().unwrap_or_default(), result_text(m))
}

/* ------------------------------------------------- OpenAI-compatible --- */

/// How a request is sent; each retry turns one thing off, once.
#[derive(Clone, Copy, Debug, PartialEq)]
pub struct Attempt {
    /// The UI's temperature (OpenAI's reasoning models refuse a custom one).
    pub temperature: bool,
    /// The tool definitions (some models have no tool support).
    pub tools: bool,
    /// `stream_options` (some servers don't know it).
    pub usage: bool,
}

impl Attempt {
    pub const FIRST: Attempt = Attempt { temperature: true, tools: true, usage: true };
}

fn openai_image(image: &Image) -> Value {
    json!({ "type": "image_url", "image_url": { "url": format!("data:{};base64,{}", image.mime, image.data) } })
}

/// A user message's content in OpenAI's format: a string as it is; parts as text and `image_url`
/// parts in their order, or one string when there are no images.
fn openai_user_content(content: &Value) -> Value {
    let Value::Array(parts) = content else { return content.clone() };
    if images_of(content).is_empty() {
        return Value::from(text_of(content));
    }
    let parts: Vec<Value> = parts
        .iter()
        .filter_map(|p| match image_part(p) {
            Some(image) => Some(openai_image(&image)),
            None => p["text"].as_str().filter(|t| !t.is_empty()).map(|text| json!({ "type": "text", "text": text })),
        })
        .collect();
    Value::Array(parts)
}

/// `[2 images follow in the next message]`
fn images_note(n: usize) -> String {
    if n == 1 { "[1 image follows in the next message]".into() } else { format!("[{n} images follow in the next message]") }
}

/// A run of tool results waiting to be closed: their text (when flattened) and their images, which
/// a tool message can't carry and so go in a user message after the run.
#[derive(Default)]
struct ToolRun {
    flat: Vec<String>,
    images: Vec<Value>,
}

impl ToolRun {
    fn flush(&mut self, out: &mut Vec<Value>) {
        let images = std::mem::take(&mut self.images);
        if !self.flat.is_empty() {
            let text = std::mem::take(&mut self.flat).join("\n\n");
            if images.is_empty() {
                out.push(json!({ "role": "user", "content": text }));
            } else {
                let mut parts = vec![json!({ "type": "text", "text": text })];
                parts.extend(images);
                out.push(json!({ "role": "user", "content": parts }));
            }
        } else if !images.is_empty() {
            let mut parts = vec![json!({ "type": "text", "text": "Images from the tool results above:" })];
            parts.extend(images);
            out.push(json!({ "role": "user", "content": parts }));
        }
    }
}

/// The UI's messages in OpenAI's format. With `flat`, tool calls and results become plain text
/// (a request without tools); consecutive results then share one user message, so roles still
/// alternate for chat templates that insist on it. Images in tool results follow the run of
/// results in a user message (in that same message when flat).
pub fn openai_messages(body: &Value, flat: bool) -> Vec<Value> {
    let mut out: Vec<Value> = Vec::new();
    let mut run = ToolRun::default();
    for m in body["messages"].as_array().into_iter().flatten() {
        let role = m["role"].as_str().unwrap_or("user");
        if role == "tool" {
            let images = images_of(&m["content"]);
            if flat {
                run.flat.push(flat_result(m));
            } else {
                let text = result_text(m);
                let content = match (images.len(), text.is_empty()) {
                    (0, _) => text,
                    (n, true) => images_note(n),
                    (n, false) => format!("{text}\n\n{}", images_note(n)),
                };
                out.push(json!({ "role": "tool", "tool_call_id": m["tool_call_id"], "content": content }));
            }
            run.images.extend(images.iter().map(openai_image));
            continue;
        }
        run.flush(&mut out);
        match role {
            "user" => out.push(json!({ "role": "user", "content": openai_user_content(&m["content"]) })),
            "assistant" if !tool_calls(m).is_empty() => {
                if flat {
                    out.push(json!({ "role": "assistant", "content": flat_assistant(m) }));
                } else {
                    let text = text_of(&m["content"]);
                    let calls: Vec<Value> = tool_calls(m)
                        .iter()
                        .map(|c| json!({ "id": c["id"], "type": "function", "function": { "name": c["name"], "arguments": c["arguments"] } }))
                        .collect();
                    let content = if text.is_empty() { Value::Null } else { Value::from(text) };
                    out.push(json!({ "role": "assistant", "content": content, "tool_calls": calls }));
                }
            }
            // Everything else as the UI sent it, minus Claude's `native` blocks.
            _ => out.push(json!({ "role": role, "content": m["content"] })),
        }
    }
    run.flush(&mut out);
    out
}

/// The request body for `/chat/completions`. Only fields the UI set are sent.
/// Without tools (none given, or a retry for a model that has no tool support) the history's
/// tool calls and results are sent as text.
pub fn openai_body(p: &Provider, model: &str, body: &Value, attempt: Attempt) -> Value {
    let tools = if attempt.tools { tool_defs(body) } else { &[] };
    let mut out = Map::new();
    out.insert("model".into(), Value::from(model));
    out.insert("messages".into(), Value::Array(openai_messages(body, tools.is_empty())));
    if !tools.is_empty() {
        let tools: Vec<Value> = tools
            .iter()
            .map(|t| json!({ "type": "function", "function": { "name": t["name"], "description": t["description"], "parameters": t["parameters"] } }))
            .collect();
        out.insert("tools".into(), Value::Array(tools));
    }
    if attempt.temperature && !body["temperature"].is_null() {
        out.insert("temperature".into(), body["temperature"].clone());
    }
    if !body["max_completion_tokens"].is_null() {
        out.insert(p.max_tokens_field.into(), body["max_completion_tokens"].clone());
    }
    out.insert("stream".into(), Value::Bool(true));
    if p.stream_usage && attempt.usage {
        out.insert("stream_options".into(), json!({ "include_usage": true }));
    }
    Value::Object(out)
}

/// True when a 400 says the model doesn't take a custom temperature.
pub fn rejects_temperature(status: u16, message: &str) -> bool {
    status == 400 && message.to_lowercase().contains("temperature")
}

/// True when a 400 says the model can't use tools.
pub fn rejects_tools(status: u16, message: &str) -> bool {
    let message = message.to_lowercase();
    status == 400 && message.contains("tool") && ["support", "not available", "not enabled", "does not"].iter().any(|w| message.contains(w))
}

/// True when the server refuses the request for a usage report.
pub fn rejects_usage(status: u16, message: &str) -> bool {
    (status == 400 || status == 422) && (message.contains("stream_options") || message.contains("include_usage"))
}

/// The retry for a failed request, if one can help: once without tools (and with the history
/// flattened), once without the temperature, once without asking for usage.
pub fn retry(attempt: Attempt, body: &Value, status: u16, message: &str) -> Option<Attempt> {
    if attempt.tools && !tool_defs(body).is_empty() && rejects_tools(status, message) {
        Some(Attempt { tools: false, ..attempt })
    } else if attempt.temperature && !body["temperature"].is_null() && rejects_temperature(status, message) {
        Some(Attempt { temperature: false, ..attempt })
    } else if attempt.usage && rejects_usage(status, message) {
        Some(Attempt { usage: false, ..attempt })
    } else {
        None
    }
}

#[derive(Default)]
pub struct SseState {
    finish: Option<String>,
    pub done: bool,
}

fn non_empty(v: &Value) -> Option<String> {
    v.as_str().filter(|s| !s.is_empty()).map(str::to_string)
}

/// A usage report as an event. The cached part is in `prompt_tokens_details` everywhere but on
/// DeepSeek's older field; `prompt_tokens` includes it. Thinking belongs to the output: where
/// `completion_tokens` leaves it out (xAI), the total says so.
fn usage_event(usage: &Value) -> Option<Event> {
    let completion = usage["completion_tokens"].as_u64()?;
    let prompt = usage["prompt_tokens"].as_u64();
    let thinking = usage["completion_tokens_details"]["reasoning_tokens"].as_u64().unwrap_or(0);
    let apart = thinking > 0 && usage["total_tokens"].as_u64() == Some(prompt.unwrap_or(0) + completion + thinking);
    let details = &usage["prompt_tokens_details"];
    Some(Event::Usage {
        input_tokens: prompt,
        output_tokens: if apart { completion + thinking } else { completion },
        cached_tokens: details["cached_tokens"].as_u64().or(usage["prompt_cache_hit_tokens"].as_u64()).filter(|n| *n > 0),
        cache_write_tokens: details["cache_write_tokens"].as_u64().filter(|n| *n > 0),
        gen_ms: usage["completion_time"].as_f64().map(|s| s * 1000.0),
        total_ms: usage["total_time"].as_f64().map(|s| s * 1000.0),
    })
}

/// Turns one SSE line from an OpenAI-compatible stream into events.
pub fn openai_line(line: &str, st: &mut SseState) -> Vec<Event> {
    let Some(payload) = line.trim().strip_prefix("data:") else {
        return vec![];
    };
    let payload = payload.trim();
    if payload == "[DONE]" {
        st.done = true;
        return vec![Event::Done { stop: st.finish.take() }];
    }
    let Ok(chunk) = serde_json::from_str::<Value>(payload) else {
        return vec![];
    };
    if let Some(err) = chunk.get("error") {
        let message = err["message"].as_str().or(err.as_str()).unwrap_or("Stream error").to_string();
        return vec![Event::Error { message, status: 500 }];
    }

    let mut out = Vec::new();
    let choice = &chunk["choices"][0];
    let delta = &choice["delta"];
    // gpt-oss on Groq uses `reasoning`, DeepSeek uses `reasoning_content`.
    if let Some(text) = non_empty(&delta["reasoning"]).or_else(|| non_empty(&delta["reasoning_content"])) {
        out.push(Event::Reasoning { text });
    }
    if let Some(text) = non_empty(&delta["content"]) {
        out.push(Event::Text { text });
    }
    for call in delta["tool_calls"].as_array().into_iter().flatten() {
        out.push(Event::ToolCall {
            index: call["index"].as_u64().unwrap_or(0) as u32,
            id: non_empty(&call["id"]),
            name: non_empty(&call["function"]["name"]),
            args: non_empty(&call["function"]["arguments"]),
        });
    }
    if let Some(reason) = non_empty(&choice["finish_reason"]) {
        st.finish = Some(reason);
    }
    // Groq reports usage under x_groq; others use a final `usage` chunk.
    let usage = if chunk["x_groq"]["usage"].is_object() { &chunk["x_groq"]["usage"] } else { &chunk["usage"] };
    out.extend(usage_event(usage));
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    fn json(events: &[Event]) -> String {
        serde_json::to_string(events).unwrap()
    }

    #[test]
    fn parses_groq_chunks() {
        let mut st = SseState::default();
        let e = openai_line(r#"data: {"choices":[{"delta":{"reasoning":"hmm","content":"Hi"}}]}"#, &mut st);
        assert_eq!(json(&e), r#"[{"type":"reasoning","text":"hmm"},{"type":"text","text":"Hi"}]"#);

        let e = openai_line(
            r#"data: {"choices":[{"delta":{},"finish_reason":"stop"}],"x_groq":{"usage":{"prompt_tokens":5,"completion_tokens":10,"completion_time":0.02,"total_time":0.05}}}"#,
            &mut st,
        );
        assert_eq!(json(&e), r#"[{"type":"usage","inputTokens":5,"outputTokens":10,"genMs":20.0,"totalMs":50.0}]"#);

        let e = openai_line("data: [DONE]", &mut st);
        assert_eq!(json(&e), r#"[{"type":"done","stop":"stop"}]"#);
        assert!(st.done);
    }

    #[test]
    fn parses_tool_calls_and_errors() {
        let mut st = SseState::default();
        let e = openai_line(
            r#"data: {"choices":[{"delta":{"tool_calls":[{"index":0,"id":"call_1","function":{"name":"get_time","arguments":"{\"tz"}}]}}]}"#,
            &mut st,
        );
        assert_eq!(json(&e), r#"[{"type":"tool_call","index":0,"id":"call_1","name":"get_time","args":"{\"tz"}]"#);

        let e = openai_line(r#"data: {"error":{"message":"boom"}}"#, &mut st);
        assert_eq!(json(&e), r#"[{"type":"error","message":"boom","status":500}]"#);
        assert!(openai_line(": keep-alive", &mut st).is_empty());
    }

    #[test]
    fn splits_qualified_ids() {
        let (p, m) = split_model("groq:openai/gpt-oss-120b").unwrap();
        assert_eq!((p.id, m), ("groq", "openai/gpt-oss-120b"));
        assert!(split_model("nope:x").is_none());
        assert!(split_model("no-provider").is_none());
    }

    #[test]
    fn body_skips_unset_fields() {
        let b = openai_body(find("groq").unwrap(), "m", &json!({"messages": [], "temperature": null, "max_completion_tokens": 100, "tools": []}), Attempt::FIRST);
        // Compared as values: key order depends on serde_json's `preserve_order` (the anthropic SDK turns it on).
        assert_eq!(b, json!({"max_completion_tokens":100,"messages":[],"model":"m","stream":true}));
    }

    #[test]
    fn body_follows_provider_quirks() {
        let body = json!({"messages": [], "temperature": 0.7, "max_completion_tokens": 50});
        let b = openai_body(find("deepseek").unwrap(), "m", &body, Attempt::FIRST);
        assert_eq!(
            b,
            json!({"max_tokens":50,"messages":[],"model":"m","stream":true,"stream_options":{"include_usage":true},"temperature":0.7})
        );
        let b = openai_body(find("openai").unwrap(), "m", &body, Attempt { temperature: false, ..Attempt::FIRST });
        assert!(b.get("temperature").is_none());
        assert!(rejects_temperature(400, "Unsupported value: 'temperature' does not support 0.7"));
        assert!(!rejects_temperature(401, "temperature"));
    }

    fn tool_body() -> Value {
        json!({
            "messages": [
                {"role": "system", "content": "Be brief."},
                {"role": "user", "content": "Time, and 2+2?"},
                {"role": "assistant", "content": "", "native": [{"type": "text", "text": "Claude only"}], "tool_calls": [
                    {"id": "c1", "name": "get_datetime", "arguments": "{}"},
                    {"id": "c2", "name": "calculate", "arguments": "{\"expression\":\"2+\"}"}
                ]},
                {"role": "tool", "tool_call_id": "c1", "name": "get_datetime", "content": "Monday 10:00"},
                {"role": "tool", "tool_call_id": "c2", "name": "calculate", "content": "Unexpected end", "is_error": true},
                {"role": "assistant", "content": "Checking again.", "tool_calls": [{"id": "c3", "name": "calculate", "arguments": "{\"expression\":\"2+2\"}"}]},
                {"role": "tool", "tool_call_id": "c3", "name": "calculate", "content": "2+2 = 4"},
                {"role": "assistant", "content": "10:00, and 4."},
                {"role": "user", "content": "Thanks"}
            ],
            "tools": [{"name": "calculate", "description": "Math", "parameters": {"type": "object", "properties": {"expression": {"type": "string"}}, "required": ["expression"]}}]
        })
    }

    #[test]
    fn sends_tools_and_their_history() {
        let b = openai_body(find("groq").unwrap(), "m", &tool_body(), Attempt::FIRST);
        assert_eq!(b["tools"], json!([{"type": "function", "function": {"name": "calculate", "description": "Math",
            "parameters": {"type": "object", "properties": {"expression": {"type": "string"}}, "required": ["expression"]}}}]));
        assert!(b.get("tool_choice").is_none());
        assert_eq!(b["messages"], json!([
            {"role": "system", "content": "Be brief."},
            {"role": "user", "content": "Time, and 2+2?"},
            {"role": "assistant", "content": null, "tool_calls": [
                {"id": "c1", "type": "function", "function": {"name": "get_datetime", "arguments": "{}"}},
                {"id": "c2", "type": "function", "function": {"name": "calculate", "arguments": "{\"expression\":\"2+\"}"}}
            ]},
            {"role": "tool", "tool_call_id": "c1", "content": "Monday 10:00"},
            {"role": "tool", "tool_call_id": "c2", "content": "Error: Unexpected end"},
            {"role": "assistant", "content": "Checking again.", "tool_calls": [
                {"id": "c3", "type": "function", "function": {"name": "calculate", "arguments": "{\"expression\":\"2+2\"}"}}
            ]},
            {"role": "tool", "tool_call_id": "c3", "content": "2+2 = 4"},
            {"role": "assistant", "content": "10:00, and 4."},
            {"role": "user", "content": "Thanks"}
        ]));
    }

    #[test]
    fn flattens_tools_for_models_without_them() {
        let body = tool_body();
        let a = retry(Attempt::FIRST, &body, 400, "This model does not support tools").unwrap();
        assert_eq!(a, Attempt { tools: false, ..Attempt::FIRST });
        let b = openai_body(find("groq").unwrap(), "m", &body, a);
        assert!(b.get("tools").is_none());
        assert_eq!(b["messages"], json!([
            {"role": "system", "content": "Be brief."},
            {"role": "user", "content": "Time, and 2+2?"},
            {"role": "assistant", "content": "[Used tool get_datetime with {}]\n[Used tool calculate with {\"expression\":\"2+\"}]"},
            {"role": "user", "content": "Result of get_datetime: Monday 10:00\n\nResult of calculate: Error: Unexpected end"},
            {"role": "assistant", "content": "Checking again.\n\n[Used tool calculate with {\"expression\":\"2+2\"}]"},
            {"role": "user", "content": "Result of calculate: 2+2 = 4"},
            {"role": "assistant", "content": "10:00, and 4."},
            {"role": "user", "content": "Thanks"}
        ]));
        // Without tools in the request, the history is always sent as text.
        let mut off = body.clone();
        off["tools"] = json!([]);
        assert_eq!(openai_body(find("groq").unwrap(), "m", &off, Attempt::FIRST)["messages"], b["messages"]);
    }

    #[test]
    fn retries_once_per_cause() {
        let body = json!({"messages": [], "temperature": 0.5, "tools": [{"name": "t", "description": "", "parameters": {}}]});
        for message in ["tools: not supported by this model", "Tool use is not available for this model", "`tool_choice` is not enabled",
                        "model llama3 does not support tools"] {
            assert!(rejects_tools(400, message), "{message}");
        }
        assert!(!rejects_tools(400, "tool_call_id c1 not found") && !rejects_tools(500, "tools not supported"));
        let no_tools = retry(Attempt::FIRST, &body, 400, "tools are not supported").unwrap();
        assert!(retry(no_tools, &body, 400, "tools are not supported").is_none());
        let plain = retry(no_tools, &body, 400, "temperature does not support 0.5").unwrap();
        assert_eq!(plain, Attempt { temperature: false, tools: false, usage: true });
        assert!(retry(plain, &body, 400, "temperature").is_none());
        // No tools sent: nothing to take away.
        assert!(retry(Attempt::FIRST, &json!({"messages": []}), 400, "tools are not supported").is_none());
    }

    #[test]
    fn native_events_keep_their_blocks() {
        let e = Event::Native { content: json!([{"type": "text", "text": "Hi"}]) };
        assert_eq!(json(&[e]), r#"[{"type":"native","content":[{"type":"text","text":"Hi"}]}]"#);
    }

    #[test]
    fn usage_only_chunk() {
        let mut st = SseState::default();
        let e = openai_line(r#"data: {"choices":[],"usage":{"prompt_tokens":3,"completion_tokens":7}}"#, &mut st);
        assert_eq!(json(&e), r#"[{"type":"usage","inputTokens":3,"outputTokens":7}]"#);
    }

    #[test]
    fn usage_counts_cache_and_thinking() {
        let line = |usage: Value| json(&openai_line(&format!("data: {}", json!({"choices": [], "usage": usage})), &mut SseState::default()));
        // OpenAI: the details are part of the totals.
        assert_eq!(
            line(json!({"prompt_tokens": 2000, "completion_tokens": 300, "total_tokens": 2300,
                "prompt_tokens_details": {"cached_tokens": 1024, "cache_write_tokens": 500}, "completion_tokens_details": {"reasoning_tokens": 200}})),
            r#"[{"type":"usage","inputTokens":2000,"outputTokens":300,"cachedTokens":1024,"cacheWriteTokens":500}]"#
        );
        // xAI: thinking counted beside the completion.
        assert_eq!(
            line(json!({"prompt_tokens": 32, "completion_tokens": 9, "total_tokens": 135, "prompt_tokens_details": {"cached_tokens": 0},
                "completion_tokens_details": {"reasoning_tokens": 94}})),
            r#"[{"type":"usage","inputTokens":32,"outputTokens":103}]"#
        );
        // DeepSeek's own field.
        assert_eq!(
            line(json!({"prompt_tokens": 100, "completion_tokens": 5, "prompt_cache_hit_tokens": 64, "prompt_cache_miss_tokens": 36})),
            r#"[{"type":"usage","inputTokens":100,"outputTokens":5,"cachedTokens":64}]"#
        );
        // `usage: null` on every chunk but the last.
        assert_eq!(line(Value::Null), "[]");
    }

    #[test]
    fn asks_for_usage_and_backs_off() {
        let body = json!({"messages": []});
        for id in ["openai", "xai", "deepseek", "lmstudio", "ollama", "unsloth", "custom"] {
            assert_eq!(openai_body(find(id).unwrap(), "m", &body, Attempt::FIRST)["stream_options"], json!({"include_usage": true}), "{id}");
        }
        let a = retry(Attempt::FIRST, &body, 400, "Unknown parameter: 'stream_options'").unwrap();
        assert_eq!(a, Attempt { usage: false, ..Attempt::FIRST });
        assert!(openai_body(find("custom").unwrap(), "m", &body, a).get("stream_options").is_none());
        assert!(retry(a, &body, 400, "Unknown parameter: 'stream_options'").is_none());
        assert!(retry(Attempt::FIRST, &body, 500, "stream_options").is_none());
    }

    #[test]
    fn claude_follows_groq() {
        let ids: Vec<_> = PROVIDERS.iter().map(|p| p.id).collect();
        assert_eq!(&ids[..3], ["groq", "anthropic", "openai"]);
        let p = find("anthropic").unwrap();
        assert!(matches!(p.kind, Kind::Anthropic) && !p.url_editable && !p.key.as_ref().unwrap().optional);
        assert_eq!(json(&[Event::Notice { text: "hi".into() }]), r#"[{"type":"notice","text":"hi"}]"#);
    }

    fn png(data: &str) -> Value {
        json!({"type": "image", "mime": "image/png", "data": data})
    }

    #[test]
    fn reads_text_of_parts() {
        assert_eq!(text_of(&json!("Hi")), "Hi");
        assert_eq!(text_of(&json!([{"type": "text", "text": "Look"}, png("AAA"), {"type": "text", "text": ""}, {"type": "text", "text": "File: a.txt"}])), "Look\n\nFile: a.txt");
        assert_eq!(text_of(&json!([png("AAA")])), "");
        assert_eq!(text_of(&Value::Null), "");
        assert_eq!(images_of(&json!("Hi")).len(), 0);
        // An image part without data is no image.
        assert_eq!(images_of(&json!([png("AAA"), png(""), {"type": "image", "mime": "image/gif"}])).len(), 1);
    }

    #[test]
    fn sends_user_images_as_image_url() {
        let body = json!({"messages": [
            {"role": "system", "content": "Be brief."},
            {"role": "user", "content": [{"type": "text", "text": "What's this?"}, {"type": "text", "text": "File: a.txt\n```txt\nhi\n```"},
                                         png("iVBO"), {"type": "image", "mime": "image/jpeg", "data": "/9j/"}]},
            {"role": "assistant", "content": "A cat."},
            {"role": "user", "content": [{"type": "text", "text": "Only"}, {"type": "text", "text": "text"}]},
            {"role": "user", "content": "Plain"}
        ]});
        assert!(has_images(&body));
        assert_eq!(openai_messages(&body, false), vec![
            json!({"role": "system", "content": "Be brief."}),
            json!({"role": "user", "content": [
                {"type": "text", "text": "What's this?"},
                {"type": "text", "text": "File: a.txt\n```txt\nhi\n```"},
                {"type": "image_url", "image_url": {"url": "data:image/png;base64,iVBO"}},
                {"type": "image_url", "image_url": {"url": "data:image/jpeg;base64,/9j/"}}
            ]}),
            json!({"role": "assistant", "content": "A cat."}),
            // Text parts only: one string.
            json!({"role": "user", "content": "Only\n\ntext"}),
            json!({"role": "user", "content": "Plain"}),
        ]);
        // The flattened retry keeps them.
        assert_eq!(openai_messages(&body, true)[1], openai_messages(&body, false)[1]);
        assert!(!has_images(&tool_body()));
    }

    fn screenshot_body() -> Value {
        json!({
            "messages": [
                {"role": "user", "content": "Show me both pages"},
                {"role": "assistant", "content": "", "tool_calls": [
                    {"id": "c1", "name": "screenshot", "arguments": "{}"},
                    {"id": "c2", "name": "screenshot", "arguments": "{}"},
                    {"id": "c3", "name": "calculate", "arguments": "{}"}
                ]},
                {"role": "tool", "tool_call_id": "c1", "name": "screenshot", "content": [{"type": "text", "text": "Page one"}, png("AAA")]},
                {"role": "tool", "tool_call_id": "c2", "name": "screenshot", "content": [png("BBB"), png("CCC")]},
                {"role": "tool", "tool_call_id": "c3", "name": "calculate", "content": "1 = 1"},
                {"role": "assistant", "content": "Here they are."}
            ],
            "tools": [{"name": "screenshot", "description": "", "parameters": {"type": "object"}}]
        })
    }

    #[test]
    fn moves_tool_images_into_a_user_message() {
        let image = |d: &str| json!({"type": "image_url", "image_url": {"url": format!("data:image/png;base64,{d}")}});
        let b = openai_body(find("openai").unwrap(), "gpt-5", &screenshot_body(), Attempt::FIRST);
        assert_eq!(b["messages"], json!([
            {"role": "user", "content": "Show me both pages"},
            {"role": "assistant", "content": null, "tool_calls": [
                {"id": "c1", "type": "function", "function": {"name": "screenshot", "arguments": "{}"}},
                {"id": "c2", "type": "function", "function": {"name": "screenshot", "arguments": "{}"}},
                {"id": "c3", "type": "function", "function": {"name": "calculate", "arguments": "{}"}}
            ]},
            {"role": "tool", "tool_call_id": "c1", "content": "Page one\n\n[1 image follows in the next message]"},
            {"role": "tool", "tool_call_id": "c2", "content": "[2 images follow in the next message]"},
            {"role": "tool", "tool_call_id": "c3", "content": "1 = 1"},
            {"role": "user", "content": [{"type": "text", "text": "Images from the tool results above:"}, image("AAA"), image("BBB"), image("CCC")]},
            {"role": "assistant", "content": "Here they are."}
        ]));

        // Flattened: the results' text, then their images, in one user message.
        let flat = openai_messages(&screenshot_body(), true);
        assert_eq!(flat.len(), 4);
        assert_eq!(flat[2], json!({"role": "user", "content": [
            {"type": "text", "text": "Result of screenshot: Page one\n\nResult of screenshot: \n\nResult of calculate: 1 = 1"},
            image("AAA"), image("BBB"), image("CCC")
        ]}));

        // A run of results at the end of the history still gets its images.
        let mut body = screenshot_body();
        body["messages"].as_array_mut().unwrap().pop();
        let m = openai_messages(&body, false);
        assert_eq!(m.last().unwrap()["content"][0]["text"], "Images from the tool results above:");
    }

    #[test]
    fn maps_image_errors() {
        for message in ["Image input is not supported for this model", "image_url is only supported by certain models",
                        "This model does not support vision", "Model cannot process multimodal input",
                        "Invalid content type. image_url is only supported by certain models.", "messages[1].content: images are not supported", "messages[1].content must be a string"] {
            assert!(rejects_images(400, message), "{message}");
        }
        for (status, message) in [(400, "temperature is not supported"), (401, "image not supported"), (400, "Image too large: 30 MB"),
                                  (400, "tools are not supported"), (500, "vision is not supported")] {
            assert!(!rejects_images(status, message), "{status} {message}");
        }
        // Never the tool retry for it: the images would be dropped quietly.
        assert!(retry(Attempt::FIRST, &screenshot_body(), 400, "Image input is not supported").is_none());
        assert!(NO_VISION.starts_with("This model can't see images."));
    }

    #[test]
    fn guesses_vision() {
        let table: &[(&str, &str, bool)] = &[
            ("anthropic", "claude-haiku-4-5", true),
            ("anthropic", "claude-opus-5-5", true),
            ("openai", "gpt-4o", true),
            ("openai", "gpt-4o-mini", true),
            ("openai", "chatgpt-4o-latest", true),
            ("openai", "gpt-4.1-nano", true),
            ("openai", "gpt-5", true),
            ("openai", "gpt-5.2-mini", true),
            ("openai", "o1", true),
            ("openai", "o1-2024-12-17", true),
            ("openai", "o3", true),
            ("openai", "o4-mini", true),
            ("openai", "o1-mini", false),
            ("openai", "o3-mini", false),
            ("openai", "gpt-4-turbo-preview", false),
            ("openai", "gpt-3.5-turbo", false),
            ("xai", "grok-4", true),
            ("xai", "grok-4-1-fast-reasoning", true),
            ("xai", "grok-2-vision-1212", true),
            ("xai", "grok-3-mini", false),
            ("groq", "meta-llama/llama-4-scout-17b-16e-instruct", true),
            ("groq", "meta-llama/llama-4-maverick-17b-128e-instruct", true),
            ("groq", "llama-3.2-11b-vision-preview", true),
            ("groq", "openai/gpt-oss-120b", false),
            ("groq", "llama-3.3-70b-versatile", false),
            ("deepseek", "deepseek-chat", false),
            ("deepseek", "deepseek-vision", false),
            ("lmstudio", "qwen2.5-vl-7b-instruct", true),
            ("lmstudio", "Qwen3-VL-30B-A3B", true),
            ("lmstudio", "google/gemma-3-27b", true),
            ("lmstudio", "mistralai/mistral-small-3.2-24b-instruct-2506", true),
            ("lmstudio", "internvl3-8b", true),
            ("lmstudio", "phi-4-multimodal-instruct", true),
            ("lmstudio", "ibm/granite-vision-3.2-2b", true),
            ("lmstudio", "qwen2.5-7b-instruct", false),
            ("ollama", "qwen2.5vl:7b", true),
            ("ollama", "llava:13b", true),
            ("ollama", "bakllava", true),
            ("ollama", "moondream:latest", true),
            ("ollama", "minicpm-v:8b", true),
            ("ollama", "llama3.2-vision:11b", true),
            ("ollama", "llama4:scout", true),
            ("ollama", "gemma3:12b", true),
            ("ollama", "gemma4:e4b", true),
            ("ollama", "mistral-small3.1:24b", true),
            ("ollama", "llama3.1:8b", false),
            ("ollama", "evolved-coder:7b", false),
            ("unsloth", "Pixtral-12B", true),
            ("custom", "my-VL-model", true),
            ("custom", "gpt-4o", false),
        ];
        for (provider, model, expected) in table {
            assert_eq!(vision(provider, model), *expected, "{provider}:{model}");
        }
    }

    #[test]
    fn cleans_urls() {
        assert_eq!(clean_url(" http://localhost:1234/v1/ ").as_deref(), Some("http://localhost:1234/v1"));
        assert!(clean_url("ftp://x").is_none());
        assert!(clean_url("http://").is_none());
    }
}

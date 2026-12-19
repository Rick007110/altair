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
    /// Ask for a final usage chunk (`stream_options.include_usage`).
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
        stream_usage: false,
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
        stream_usage: false,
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
        stream_usage: false,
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
    Usage {
        #[serde(skip_serializing_if = "Option::is_none")]
        input_tokens: Option<u64>,
        output_tokens: u64,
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

/// Plain text of a UI message (a string, or OpenAI-style text parts).
pub fn text_of(content: &Value) -> String {
    match content {
        Value::String(s) => s.clone(),
        Value::Array(parts) => parts.iter().filter_map(|p| p["text"].as_str()).collect(),
        _ => String::new(),
    }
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
}

impl Attempt {
    pub const FIRST: Attempt = Attempt { temperature: true, tools: true };
}

/// The UI's messages in OpenAI's format. With `flat`, tool calls and results become plain text
/// (a request without tools); consecutive results then share one user message, so roles still
/// alternate for chat templates that insist on it.
pub fn openai_messages(body: &Value, flat: bool) -> Vec<Value> {
    let mut out: Vec<Value> = Vec::new();
    let mut in_results = false;
    for m in body["messages"].as_array().into_iter().flatten() {
        let role = m["role"].as_str().unwrap_or("user");
        let was_results = std::mem::replace(&mut in_results, false);
        match role {
            "tool" if flat => {
                let text = flat_result(m);
                match out.last_mut() {
                    Some(last) if was_results => {
                        let joined = format!("{}\n\n{text}", last["content"].as_str().unwrap_or_default());
                        last["content"] = Value::from(joined);
                    }
                    _ => out.push(json!({ "role": "user", "content": text })),
                }
                in_results = true;
            }
            "tool" => out.push(json!({ "role": "tool", "tool_call_id": m["tool_call_id"], "content": result_text(m) })),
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
    if p.stream_usage {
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

/// The retry for a failed request, if one can help: once without tools (and with the history
/// flattened), once without the temperature.
pub fn retry(attempt: Attempt, body: &Value, status: u16, message: &str) -> Option<Attempt> {
    if attempt.tools && !tool_defs(body).is_empty() && rejects_tools(status, message) {
        Some(Attempt { tools: false, ..attempt })
    } else if attempt.temperature && !body["temperature"].is_null() && rejects_temperature(status, message) {
        Some(Attempt { temperature: false, ..attempt })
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
    if let Some(output_tokens) = usage["completion_tokens"].as_u64() {
        out.push(Event::Usage {
            input_tokens: usage["prompt_tokens"].as_u64(),
            output_tokens,
            gen_ms: usage["completion_time"].as_f64().map(|s| s * 1000.0),
            total_ms: usage["total_time"].as_f64().map(|s| s * 1000.0),
        });
    }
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
        let b = openai_body(find("openai").unwrap(), "m", &body, Attempt { temperature: false, tools: true });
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
        assert_eq!(a, Attempt { temperature: true, tools: false });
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
        assert_eq!(plain, Attempt { temperature: false, tools: false });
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
    fn claude_follows_groq() {
        let ids: Vec<_> = PROVIDERS.iter().map(|p| p.id).collect();
        assert_eq!(&ids[..3], ["groq", "anthropic", "openai"]);
        let p = find("anthropic").unwrap();
        assert!(matches!(p.kind, Kind::Anthropic) && !p.url_editable && !p.key.as_ref().unwrap().optional);
        assert_eq!(json(&[Event::Notice { text: "hi".into() }]), r#"[{"type":"notice","text":"hi"}]"#);
    }

    #[test]
    fn cleans_urls() {
        assert_eq!(clean_url(" http://localhost:1234/v1/ ").as_deref(), Some("http://localhost:1234/v1"));
        assert!(clean_url("ftp://x").is_none());
        assert!(clean_url("http://").is_none());
    }
}

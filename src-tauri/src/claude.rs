//! Claude, through the official `anthropic` SDK (beta Messages API, always streamed).
//!
//! Maps the UI's chat body to SDK params and the SDK's stream events to [`Event`]s,
//! as `docs/CONTRACT-claude.md` describes. Never raw HTTP to api.anthropic.com.

use std::{sync::OnceLock, time::Duration};

use anthropic::{
    ApiErrorKind, CallError, Client, StreamError,
    streaming::BetaMessageAccumulator,
    types::{
        beta::messages::{
            BetaAssistantMessageParam, BetaBase64ImageSourceMediaType, BetaContentBlockDelta as Delta, BetaContentBlockParam,
            BetaContentBlockStartEventContentBlock as Block, BetaEffortLevel, BetaFallbacksParam, BetaImageBlockParam,
            BetaImageBlockParamSource, BetaMessageContentParam, BetaMessageParam, BetaMessageStreamEvent as Sse,
            BetaOutputConfig, BetaTextBlockParam, BetaThinkingConfigAdaptive, BetaThinkingDisplayMode, BetaTool,
            BetaToolInputSchema, BetaToolResultBlockParam, BetaToolResultBlockParamContentItem, BetaToolUseBlockParam,
            MessageCreateParams,
        },
        models::{ModelInfoLifecycle, ModelListParams},
    },
};
use serde_json::{Map, Value};
use tokio::sync::Notify;

use crate::{
    ApiError, ApiResult, Model, Target, api_err,
    providers::{self, Event, Image, image_part, images_of, text_of, tool_calls, tool_defs},
};

/// `max_tokens` when the UI doesn't set a reply length.
pub const DEFAULT_MAX_TOKENS: i64 = 64000;
/// The cap for the retry when a model's output limit is lower than the reply length asked for.
pub const SMALL_MAX_TOKENS: i64 = 8192;
const FALLBACK_BETA: &str = "server-side-fallback-2026-07-01";
/// Models that hand a declined request to a fallback model on the server (`fallbacks: "default"`).
const FALLBACK_MODELS: &[&str] = &["claude-fable-5-2", "claude-fable-5-1", "claude-opus-5-5", "claude-sonnet-5-5"];

/* ------------------------------------------------------------- client --- */

/// Dev builds can point Claude at a fake server (tests, offline work). Never `ANTHROPIC_BASE_URL`,
/// which tools such as Claude Code set for themselves: the user's key would go to their host.
#[cfg(debug_assertions)]
fn base_url(default: &str) -> String {
    std::env::var("HARNESS_ANTHROPIC_BASE_URL")
        .ok()
        .and_then(|url| crate::providers::clean_url(&url))
        .unwrap_or_else(|| default.to_string())
}

#[cfg(not(debug_assertions))]
fn base_url(default: &str) -> String {
    default.to_string()
}

/// A client for `t`'s key and address, both set explicitly: `Client::builder()` reads no
/// environment variables or saved profiles. All of them share one connection pool.
pub fn client(t: &Target) -> ApiResult<Client> {
    static SHARED: OnceLock<Client> = OnceLock::new();
    let shared = match SHARED.get() {
        Some(c) => c,
        None => SHARED.get_or_init(|| Client::builder().build().expect("default Claude client")),
    };
    shared
        .to_builder()
        .base_url(base_url(&t.url))
        .api_key(t.key.clone().unwrap_or_default())
        .build()
        .map_err(|e| api_err(400, e.to_string()))
}

/* ------------------------------------------------------------- errors --- */

/// An SDK error before the stream: the API's own status and message where there is one.
fn call_error(e: CallError) -> ApiError {
    match &e {
        CallError::Api(a) if a.status().as_u16() >= 400 => {
            let status = a.status().as_u16();
            let message = a.message().filter(|m| !m.is_empty()).map(str::to_string);
            api_err(status, message.unwrap_or_else(|| format!("Anthropic returned status {status}")))
        }
        CallError::Connection(_) | CallError::Timeout(_) => api_err(502, format!("Could not reach Anthropic: {e}")),
        CallError::Request(_) => api_err(400, e.to_string()),
        _ => api_err(502, e.to_string()),
    }
}

/// An error event inside a stream has no HTTP status; this is the one its kind stands for.
fn kind_status(kind: ApiErrorKind) -> u16 {
    match kind {
        ApiErrorKind::BadRequest => 400,
        ApiErrorKind::Authentication => 401,
        ApiErrorKind::PaymentRequired => 402,
        ApiErrorKind::PermissionDenied => 403,
        ApiErrorKind::NotFound => 404,
        ApiErrorKind::RequestTimeout => 408,
        ApiErrorKind::ContentTooLarge => 413,
        ApiErrorKind::RateLimit => 429,
        ApiErrorKind::ServiceUnavailable => 503,
        ApiErrorKind::GatewayTimeout => 504,
        ApiErrorKind::Overloaded => 529,
        _ => 500,
    }
}

/* ------------------------------------------------------------- models --- */

/// Every page of the model list. Retired models are left out (inference on them fails).
pub async fn models(client: &Client) -> ApiResult<Vec<Model>> {
    let mut pages = client.models().list(ModelListParams::new().limit(1000)).timeout(Duration::from_secs(20)).auto_pager();
    let mut models = Vec::new();
    while let Some(m) = pages.try_next().await.map_err(call_error)? {
        if m.lifecycle == ModelInfoLifecycle::Retired {
            continue;
        }
        models.push(Model {
            id: format!("anthropic:{}", m.id),
            provider: "anthropic",
            owner: "Anthropic".into(),
            context: m.max_input_tokens.and_then(|n| u64::try_from(n).ok()),
            vision: true,
        });
    }
    models.sort_by(|a, b| a.id.cmp(&b.id));
    Ok(models)
}

/* ------------------------------------------------------------ request --- */

/// True for the models that get server-side refusal fallbacks. `claude-opus-5` counts only as
/// itself or a dated snapshot, so later 5.x ids aren't caught by accident.
pub fn uses_fallbacks(model: &str) -> bool {
    let opus_5 = model.strip_prefix("claude-opus-5").is_some_and(|rest| {
        rest.is_empty() || rest.strip_prefix('-').is_some_and(|d| d.len() == 8 && d.bytes().all(|b| b.is_ascii_digit()))
    });
    opus_5 || FALLBACK_MODELS.iter().any(|p| model.starts_with(p))
}

/// How a request is sent; each retry turns one thing off.
#[derive(Clone, Copy)]
pub struct Attempt {
    /// Adaptive thinking and effort.
    pub extras: bool,
    /// `max_tokens` capped at [`SMALL_MAX_TOKENS`] (older models with small output limits).
    pub small: bool,
}

impl Attempt {
    pub const FIRST: Attempt = Attempt { extras: true, small: false };
}

fn max_tokens(body: &Value) -> i64 {
    body["max_completion_tokens"].as_i64().filter(|n| *n > 0).unwrap_or(DEFAULT_MAX_TOKENS)
}

/// Thinking blocks, which the retry without thinking leaves out of `native`.
fn is_thinking(block: &Value) -> bool {
    matches!(block["type"].as_str(), Some("thinking" | "redacted_thinking"))
}

/// An assistant message's content: its `native` blocks as they came from Claude, or else its text
/// and tool calls. `None` when there is nothing to send.
fn assistant_content(m: &Value, thinking: bool, flat: bool) -> Option<BetaMessageContentParam> {
    if flat {
        let text = providers::flat_assistant(m);
        return (!text.trim().is_empty()).then(|| text.into());
    }
    let native: Vec<BetaContentBlockParam> = m["native"]
        .as_array()
        .into_iter()
        .flatten()
        .filter(|b| thinking || !is_thinking(b))
        .map(|b| BetaContentBlockParam::from_raw(b.clone()))
        .collect();
    if !native.is_empty() {
        return Some(BetaMessageContentParam::Blocks(native));
    }
    let text = text_of(&m["content"]);
    if tool_calls(m).is_empty() {
        // The API rejects empty text blocks (e.g. a reply that failed before any text).
        return (!text.trim().is_empty()).then(|| text.into());
    }
    let mut blocks: Vec<BetaContentBlockParam> = Vec::new();
    if !text.trim().is_empty() {
        blocks.push(BetaTextBlockParam::new(text).into());
    }
    for call in tool_calls(m) {
        // Claude needs an object; arguments that don't parse as one are sent as `{}`.
        let input = serde_json::from_str::<Value>(call["arguments"].as_str().unwrap_or_default())
            .ok()
            .filter(Value::is_object)
            .unwrap_or_else(|| Value::Object(Map::new()));
        let id = call["id"].as_str().unwrap_or_default();
        let name = call["name"].as_str().unwrap_or_default();
        blocks.push(BetaToolUseBlockParam::builder().id(id).name(name).input(input).build().into());
    }
    Some(BetaMessageContentParam::Blocks(blocks))
}

/// An image part as Claude's image block (base64 source).
fn image_block(image: &Image) -> BetaImageBlockParam {
    BetaImageBlockParam::new(BetaImageBlockParamSource::base64(image.data, BetaBase64ImageSourceMediaType::from_raw(image.mime)))
}

/// A user message's content: its text as one string, or text and image blocks in their order when
/// it has images. `None` when there is nothing to send.
fn user_content(content: &Value) -> Option<BetaMessageContentParam> {
    let parts = match content {
        Value::Array(parts) if !images_of(content).is_empty() => parts,
        _ => {
            let text = text_of(content);
            return (!text.trim().is_empty()).then(|| text.into());
        }
    };
    let blocks: Vec<BetaContentBlockParam> = parts
        .iter()
        .filter_map(|p| match image_part(p) {
            Some(image) => Some(image_block(&image).into()),
            None => p["text"].as_str().filter(|t| !t.trim().is_empty()).map(|t| BetaTextBlockParam::new(t).into()),
        })
        .collect();
    Some(BetaMessageContentParam::Blocks(blocks))
}

/// Tool results waiting to be sent as one user message.
#[derive(Default)]
struct Results {
    blocks: Vec<BetaContentBlockParam>,
    flat: Vec<String>,
    /// Images of flattened results, sent after their text.
    flat_images: Vec<BetaContentBlockParam>,
}

impl Results {
    fn add(&mut self, m: &Value, flat: bool) {
        let images = images_of(&m["content"]);
        if flat {
            self.flat.push(providers::flat_result(m));
            self.flat_images.extend(images.iter().map(|i| image_block(i).into()));
            return;
        }
        let content = text_of(&m["content"]);
        let mut result = BetaToolResultBlockParam::new(m["tool_call_id"].as_str().unwrap_or_default());
        if !images.is_empty() {
            if !content.is_empty() {
                result = result.add_block(BetaToolResultBlockParamContentItem::text(content));
            }
            for image in &images {
                result = result.add_block(image_block(image));
            }
        } else if !content.is_empty() {
            result = result.content(content);
        }
        if m["is_error"].as_bool() == Some(true) {
            result = result.is_error(true);
        }
        self.blocks.push(result.into());
    }

    fn flush(&mut self, messages: &mut Vec<BetaMessageParam>) {
        if !self.blocks.is_empty() {
            messages.push(BetaMessageParam::user(std::mem::take(&mut self.blocks)));
        }
        if !self.flat.is_empty() {
            let text = std::mem::take(&mut self.flat).join("\n\n");
            if self.flat_images.is_empty() {
                messages.push(BetaMessageParam::user(text));
            } else {
                let mut blocks: Vec<BetaContentBlockParam> = vec![BetaTextBlockParam::new(text).into()];
                blocks.append(&mut self.flat_images);
                messages.push(BetaMessageParam::user(blocks));
            }
        }
    }
}

/// The tool definitions, with their input streamed as Claude writes it.
fn tools(defs: &[Value]) -> Vec<BetaTool> {
    defs.iter()
        .map(|t| {
            let schema = BetaToolInputSchema::from_raw(t["parameters"].clone());
            BetaTool::new(t["name"].as_str().unwrap_or_default(), schema)
                .description(t["description"].as_str().map(str::to_string))
                .eager_input_streaming(true)
        })
        .collect()
}

/// The SDK params for the UI's chat body. `temperature` is never sent. Without tools in the
/// request, tool calls and results in the history are sent as text (the API refuses them otherwise).
pub fn params(model: &str, body: &Value, attempt: Attempt) -> MessageCreateParams {
    let defs = tool_defs(body);
    let flat = defs.is_empty();
    let mut system = Vec::new();
    let mut messages = Vec::new();
    // Consecutive tool results become one user message.
    let mut results = Results::default();
    for m in body["messages"].as_array().into_iter().flatten() {
        let role = m["role"].as_str();
        if role == Some("tool") {
            results.add(m, flat);
            continue;
        }
        results.flush(&mut messages);
        if role == Some("assistant") {
            if let Some(content) = assistant_content(m, attempt.extras, flat) {
                messages.push(BetaMessageParam::assistant(content));
            }
            continue;
        }
        if role == Some("system") {
            let text = text_of(&m["content"]);
            if !text.trim().is_empty() {
                system.push(text);
            }
        } else if let Some(content) = user_content(&m["content"]) {
            messages.push(BetaMessageParam::user(content));
        }
    }
    results.flush(&mut messages);

    let max_tokens = if attempt.small { max_tokens(body).min(SMALL_MAX_TOKENS) } else { max_tokens(body) };
    let mut params = MessageCreateParams::new(model, messages, max_tokens);
    if !system.is_empty() {
        params = params.system(system.join("\n\n"));
    }
    for tool in tools(defs) {
        params = params.add_tool(tool);
    }
    if attempt.extras {
        params = params.thinking(BetaThinkingConfigAdaptive::new().display(BetaThinkingDisplayMode::Summarized));
        if let Some(effort) = body["effort"].as_str().filter(|e| !e.is_empty()) {
            params = params.output_config(BetaOutputConfig::new().effort(BetaEffortLevel::from_raw(effort)));
        }
    }
    if uses_fallbacks(model) {
        params = params.add_beta(FALLBACK_BETA).fallbacks(BetaFallbacksParam::Default);
    }
    params
}

/// The retry for a failed request, if one can help: once without the long `max_tokens`
/// (when the 400 mentions it and capping changes anything), once without thinking and effort
/// (which also leaves the thinking blocks out of `native`).
pub fn retry(attempt: Attempt, body: &Value, status: u16, message: &str) -> Option<Attempt> {
    let message = message.to_lowercase();
    if status != 400 {
        None
    } else if !attempt.small && message.contains("max_tokens") && max_tokens(body) > SMALL_MAX_TOKENS {
        Some(Attempt { small: true, ..attempt })
    } else if attempt.extras && ["thinking", "effort", "output_config"].iter().any(|w| message.contains(w)) {
        Some(Attempt { extras: false, ..attempt })
    } else {
        None
    }
}

/* ------------------------------------------------------------- events --- */

#[derive(Default)]
pub struct StreamState {
    /// New input tokens; the API counts the cached ones apart.
    input: Option<u64>,
    cached: u64,
    cache_write: u64,
    output: u64,
    stop: Option<String>,
    /// The block index of each tool call in this turn; its position is the call's `index`.
    calls: Vec<i64>,
    /// The whole turn, for `native`.
    message: BetaMessageAccumulator,
    pub done: bool,
}

impl StreamState {
    /// The end of the reply: `native` after a tool call, usage, then done with Claude's stop reason as is.
    fn finish(&mut self) -> Vec<Event> {
        self.done = true;
        let mut out = Vec::new();
        if self.stop.as_deref() == Some("tool_use") {
            out.extend(self.native().map(|content| Event::Native { content }));
        }
        let some = |n: u64| (n > 0).then_some(n);
        out.push(Event::Usage {
            input_tokens: self.input.map(|_| self.all_input()),
            output_tokens: self.output,
            cached_tokens: some(self.cached),
            cache_write_tokens: some(self.cache_write),
            gen_ms: None,
            total_ms: None,
        });
        out.push(Event::Done { stop: self.stop.take() });
        out
    }

    /// All input: new, read from the cache and written to it.
    fn all_input(&self) -> u64 {
        self.input.unwrap_or(0) + self.cached + self.cache_write
    }

    /// This turn's content blocks in request shape, as the next round sends them back. Only the
    /// blocks after a fallback count: the API refuses the ones before it. Empty text is left out.
    fn native(&self) -> Option<Value> {
        let reply = BetaAssistantMessageParam::from(self.message.message_so_far()?.clone());
        let mut blocks = match serde_json::to_value(reply).ok()?["content"].take() {
            Value::Array(blocks) => blocks,
            _ => return None,
        };
        if let Some(last) = blocks.iter().rposition(|b| b["type"] == "fallback") {
            blocks.drain(..=last);
        }
        blocks.retain(|b| b["type"] != "text" || b["text"].as_str().is_some_and(|t| !t.trim().is_empty()));
        Some(Value::Array(blocks))
    }
}

fn tokens(n: i64) -> u64 {
    u64::try_from(n).unwrap_or(0)
}

fn fallback_notice(from: &str, to: &str) -> String {
    if from.is_empty() || to.is_empty() {
        "Answered by a fallback model after the requested model declined.".into()
    } else {
        format!("Answered by {to} after {from} declined.")
    }
}

/// Turns one SDK stream event into UI events.
pub fn on_event(event: &Sse, st: &mut StreamState) -> Vec<Event> {
    st.message.push(event);
    match event {
        Sse::MessageStart(e) => {
            let usage = &e.message.usage;
            st.input = Some(tokens(usage.input_tokens));
            st.output = tokens(usage.output_tokens);
            st.cached = tokens(usage.cache_read_input_tokens.unwrap_or(0));
            st.cache_write = tokens(usage.cache_creation_input_tokens.unwrap_or(0));
            vec![Event::Input { input_tokens: st.all_input(), cached_tokens: (st.cached > 0).then_some(st.cached) }]
        }
        Sse::ContentBlockStart(e) => match &e.content_block {
            Block::ToolUse(b) => {
                st.calls.push(e.index);
                let index = (st.calls.len() - 1) as u32;
                vec![Event::ToolCall { index, id: Some(b.id.clone()), name: Some(b.name.clone()), args: None }]
            }
            Block::Fallback(b) => vec![Event::Notice { text: fallback_notice(b.from.model.as_str(), b.to.model.as_str()) }],
            other if other.kind() == "fallback" => vec![Event::Notice { text: fallback_notice("", "") }],
            _ => vec![],
        },
        Sse::ContentBlockDelta(e) => match &e.delta {
            Delta::Text(d) if !d.text.is_empty() => vec![Event::Text { text: d.text.clone() }],
            Delta::Thinking(d) if !d.thinking.is_empty() => vec![Event::Reasoning { text: d.thinking.clone() }],
            Delta::InputJson(d) if !d.partial_json.is_empty() => match st.calls.iter().position(|i| *i == e.index) {
                Some(n) => vec![Event::ToolCall { index: n as u32, id: None, name: None, args: Some(d.partial_json.clone()) }],
                None => vec![],
            },
            _ => vec![],
        },
        Sse::MessageDelta(e) => {
            if let Some(reason) = &e.delta.stop_reason {
                st.stop = Some(reason.as_str().to_string());
            }
            if let Some(usage) = &e.usage {
                st.output = tokens(usage.output_tokens);
                if let Some(input) = usage.input_tokens {
                    st.input = Some(tokens(input));
                }
                if let Some(n) = usage.cache_read_input_tokens {
                    st.cached = tokens(n);
                }
                if let Some(n) = usage.cache_creation_input_tokens {
                    st.cache_write = tokens(n);
                }
            }
            vec![]
        }
        Sse::MessageStop(_) => st.finish(),
        _ => vec![],
    }
}

/* ------------------------------------------------------------- stream --- */

/// Streams one reply to `send`. A `stop` notification drops the stream, which closes the connection.
pub async fn stream(
    client: &Client,
    model: &str,
    body: &Value,
    stop: &Notify,
    send: impl Fn(Event) -> ApiResult<()>,
) -> ApiResult<()> {
    // Older models refuse adaptive thinking, effort or a long reply: retry without them.
    let mut attempt = Attempt::FIRST;
    let mut events = loop {
        let request = client.beta().messages().create_stream(params(model, body, attempt));
        let result = tokio::select! {
            biased;
            _ = stop.notified() => return Ok(()),
            r = request => r,
        };
        match result.map_err(call_error) {
            Ok(events) => break events,
            Err(e) => attempt = retry(attempt, body, e.status, &e.message).ok_or(e)?,
        }
    };

    let mut st = StreamState::default();
    while !st.done {
        let next = tokio::select! {
            biased;
            _ = stop.notified() => return Ok(()),
            next = events.try_next() => next,
        };
        match next {
            Ok(Some(event)) => {
                for e in on_event(&event, &mut st) {
                    send(e)?;
                }
            }
            Ok(None) => break,
            // An error event from the API (e.g. overloaded) ends the reply.
            Err(StreamError::Event(e)) => {
                let message = e.message().filter(|m| !m.is_empty()).unwrap_or("Claude's stream failed").to_string();
                return send(Event::Error { message, status: kind_status(e.kind()) });
            }
            Err(e) => return Err(api_err(502, format!("Stream broke off: {e}"))),
        }
    }
    // The stream ended without message_stop: close the reply anyway.
    if !st.done {
        for e in st.finish() {
            send(e)?;
        }
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use std::sync::Mutex;

    use anthropic::transport::mock::{InstantSleep, MockHttpClient};
    use serde_json::json;

    use super::*;

    fn mock_client(mock: &MockHttpClient) -> Client {
        Client::builder().api_key("sk-ant-test").http_client(mock.clone()).async_sleep(InstantSleep::new()).build().unwrap()
    }

    fn json_of(events: &[Event]) -> String {
        serde_json::to_string(events).unwrap()
    }

    /// The SSE stream of a real reply: thinking (with its signature), then text, then the end.
    fn reply_events(stop: &str, fallback: bool) -> Vec<(&'static str, Value)> {
        let mut events = vec![(
            "message_start",
            json!({"type": "message_start", "message": {
                "id": "msg_1", "type": "message", "role": "assistant", "model": "claude-opus-5-5", "content": [],
                "stop_reason": null, "stop_sequence": null, "usage": {"input_tokens": 12, "output_tokens": 1}}}),
        )];
        let mut index = 0;
        if fallback {
            events.push(("content_block_start", json!({"type": "content_block_start", "index": 0, "content_block": {
                "type": "fallback", "from": {"model": "claude-opus-5-5"}, "to": {"model": "claude-opus-5"}, "trigger": {"type": "refusal"}}})));
            events.push(("content_block_stop", json!({"type": "content_block_stop", "index": 0})));
            index = 1;
        }
        events.extend([
            ("content_block_start", json!({"type": "content_block_start", "index": index, "content_block": {"type": "thinking", "thinking": "", "signature": ""}})),
            ("content_block_delta", json!({"type": "content_block_delta", "index": index, "delta": {"type": "thinking_delta", "thinking": "Hmm."}})),
            ("content_block_delta", json!({"type": "content_block_delta", "index": index, "delta": {"type": "signature_delta", "signature": "c2ln"}})),
            ("content_block_stop", json!({"type": "content_block_stop", "index": index})),
            ("content_block_start", json!({"type": "content_block_start", "index": index + 1, "content_block": {"type": "text", "text": ""}})),
            ("content_block_delta", json!({"type": "content_block_delta", "index": index + 1, "delta": {"type": "text_delta", "text": "Hi"}})),
            ("content_block_stop", json!({"type": "content_block_stop", "index": index + 1})),
            ("message_delta", json!({"type": "message_delta", "delta": {"stop_reason": stop, "stop_sequence": null}, "usage": {"output_tokens": 30}})),
            ("message_stop", json!({"type": "message_stop"})),
        ]);
        events
    }

    /// A turn that calls two tools: thinking, text, then the calls with their input in fragments.
    /// With `fallback`, a fallback block cuts in after a first, abandoned tool call.
    fn tool_events(fallback: bool) -> Vec<(&'static str, Value)> {
        let start = |index: i64, block: Value| ("content_block_start", json!({"type": "content_block_start", "index": index, "content_block": block}));
        let delta = |index: i64, delta: Value| ("content_block_delta", json!({"type": "content_block_delta", "index": index, "delta": delta}));
        let stop = |index: i64| ("content_block_stop", json!({"type": "content_block_stop", "index": index}));
        let json_part = |index: i64, part: &str| delta(index, json!({"type": "input_json_delta", "partial_json": part}));
        let mut events = vec![(
            "message_start",
            json!({"type": "message_start", "message": {
                "id": "msg_2", "type": "message", "role": "assistant", "model": "claude-opus-5-5", "content": [],
                "stop_reason": null, "stop_sequence": null, "usage": {"input_tokens": 50, "output_tokens": 1}}}),
        )];
        let mut i = 0;
        if fallback {
            events.extend([
                start(0, json!({"type": "tool_use", "id": "toolu_gone", "name": "calculate", "input": {}})),
                json_part(0, "{}"),
                stop(0),
                start(1, json!({"type": "fallback", "from": {"model": "claude-opus-5-5"}, "to": {"model": "claude-opus-5"}, "trigger": {"type": "refusal"}})),
                stop(1),
            ]);
            i = 2;
        }
        events.extend([
            start(i, json!({"type": "thinking", "thinking": "", "signature": ""})),
            delta(i, json!({"type": "thinking_delta", "thinking": "Need the time."})),
            delta(i, json!({"type": "signature_delta", "signature": "c2lnLTE="})),
            stop(i),
            start(i + 1, json!({"type": "text", "text": ""})),
            delta(i + 1, json!({"type": "text_delta", "text": "Checking."})),
            stop(i + 1),
            start(i + 2, json!({"type": "tool_use", "id": "toolu_1", "name": "get_datetime", "input": {}})),
            json_part(i + 2, ""),
            json_part(i + 2, "{\"timezone\": \"Eur"),
            json_part(i + 2, "ope/Amsterdam\"}"),
            stop(i + 2),
            start(i + 3, json!({"type": "tool_use", "id": "toolu_2", "name": "calculate", "input": {}})),
            json_part(i + 3, "{\"expression\": \"2+2\"}"),
            stop(i + 3),
            ("message_delta", json!({"type": "message_delta", "delta": {"stop_reason": "tool_use", "stop_sequence": null}, "usage": {"output_tokens": 80}})),
            ("message_stop", json!({"type": "message_stop"})),
        ]);
        events
    }

    /// What `native` holds after [`tool_events`], keys in the SDK's order.
    fn tool_native() -> Value {
        json!([
            {"type": "thinking", "signature": "c2lnLTE=", "thinking": "Need the time."},
            {"type": "text", "text": "Checking."},
            {"type": "tool_use", "id": "toolu_1", "input": {"timezone": "Europe/Amsterdam"}, "name": "get_datetime"},
            {"type": "tool_use", "id": "toolu_2", "input": {"expression": "2+2"}, "name": "calculate"}
        ])
    }

    fn map_all(events: &[(&str, Value)]) -> Vec<Event> {
        let mut st = StreamState::default();
        events.iter().flat_map(|(_, e)| on_event(&serde_json::from_value(e.clone()).unwrap(), &mut st)).collect()
    }

    async fn run(client: &Client, model: &str, body: Value) -> (ApiResult<()>, Vec<Event>) {
        let sent = Mutex::new(Vec::new());
        let result = stream(client, model, &body, &Notify::new(), |e| {
            sent.lock().unwrap().push(e);
            Ok(())
        })
        .await;
        (result, sent.into_inner().unwrap())
    }

    #[test]
    fn maps_the_ui_body() {
        let body = json!({
            "messages": [
                {"role": "system", "content": "Be brief."},
                {"role": "user", "content": "Hi"},
                {"role": "assistant", "content": ""},
                {"role": "system", "content": "Use British spelling."},
                {"role": "assistant", "content": [{"type": "text", "text": "Hello"}]},
                {"role": "user", "content": "Colour?"}
            ],
            "temperature": 0.7, "effort": "high"
        });
        let p = serde_json::to_value(params("claude-opus-5-5", &body, Attempt::FIRST)).unwrap();
        assert_eq!(p["system"], "Be brief.\n\nUse British spelling.");
        assert_eq!(p["messages"], json!([
            {"role": "user", "content": "Hi"}, {"role": "assistant", "content": "Hello"}, {"role": "user", "content": "Colour?"}
        ]));
        assert_eq!(p["max_tokens"], DEFAULT_MAX_TOKENS);
        assert_eq!(p["thinking"], json!({"type": "adaptive", "display": "summarized"}));
        assert_eq!(p["output_config"], json!({"effort": "high"}));
        assert_eq!(p["fallbacks"], "default");
        assert!(p.get("temperature").is_none());

        // Retries: without thinking and effort, then with the small cap. No fallbacks for older models.
        let body = json!({"messages": [{"role": "user", "content": "Hi"}], "max_completion_tokens": 400, "effort": "low"});
        let p = serde_json::to_value(params("claude-haiku-4-5", &body, Attempt { extras: false, small: true })).unwrap();
        assert_eq!(p["max_tokens"], 400);
        assert!(p.get("thinking").is_none() && p.get("output_config").is_none() && p.get("fallbacks").is_none() && p.get("system").is_none());
    }

    /// A reply in its second round: an earlier reply with tool calls (as text and calls), then this
    /// reply's first round with its `native` blocks and two results.
    fn tool_body() -> Value {
        json!({
            "messages": [
                {"role": "system", "content": "Be brief."},
                {"role": "user", "content": "What's 1/0?"},
                {"role": "assistant", "content": "Let me see.", "tool_calls": [{"id": "toolu_0", "name": "calculate", "arguments": "{\"expression\": \"1/"}]},
                {"role": "tool", "tool_call_id": "toolu_0", "name": "calculate", "content": "Division by zero", "is_error": true},
                {"role": "assistant", "content": "It's undefined."},
                {"role": "user", "content": "Time in Amsterdam, and 2+2?"},
                {"role": "assistant", "content": "Checking.", "native": tool_native(), "tool_calls": [
                    {"id": "toolu_1", "name": "get_datetime", "arguments": "{\"timezone\": \"Europe/Amsterdam\"}"},
                    {"id": "toolu_2", "name": "calculate", "arguments": "{\"expression\": \"2+2\"}"}
                ]},
                {"role": "tool", "tool_call_id": "toolu_1", "name": "get_datetime", "content": "Monday 10:00"},
                {"role": "tool", "tool_call_id": "toolu_2", "name": "calculate", "content": "2+2 = 4"}
            ],
            "tools": [{"name": "calculate", "description": "Math", "parameters": {"type": "object", "properties": {"expression": {"type": "string"}}, "required": ["expression"]}}],
            "effort": "high"
        })
    }

    #[test]
    fn maps_tools_and_their_history() {
        let p = serde_json::to_value(params("claude-opus-5-5", &tool_body(), Attempt::FIRST)).unwrap();
        assert_eq!(p["tools"], json!([{"input_schema": {"type": "object", "properties": {"expression": {"type": "string"}}, "required": ["expression"]},
            "name": "calculate", "description": "Math", "eager_input_streaming": true}]));
        assert!(p.get("tool_choice").is_none());
        assert_eq!(p["messages"], json!([
            {"role": "user", "content": "What's 1/0?"},
            {"role": "assistant", "content": [
                {"type": "text", "text": "Let me see."},
                {"type": "tool_use", "id": "toolu_0", "input": {}, "name": "calculate"}
            ]},
            {"role": "user", "content": [{"type": "tool_result", "tool_use_id": "toolu_0", "content": "Division by zero", "is_error": true}]},
            {"role": "assistant", "content": "It's undefined."},
            {"role": "user", "content": "Time in Amsterdam, and 2+2?"},
            {"role": "assistant", "content": tool_native()},
            {"role": "user", "content": [
                {"type": "tool_result", "tool_use_id": "toolu_1", "content": "Monday 10:00"},
                {"type": "tool_result", "tool_use_id": "toolu_2", "content": "2+2 = 4"}
            ]}
        ]));
        // `native` goes back byte for byte (the SDK writes known keys in its own order, the same
        // order the `native` event has).
        let sent = serde_json::to_string(&p["messages"][5]["content"]).unwrap();
        assert_eq!(sent, serde_json::to_string(&tool_native()).unwrap());

        // The retry without thinking leaves the thinking out of `native`, and nothing else.
        let p = serde_json::to_value(params("claude-opus-5-5", &tool_body(), Attempt { extras: false, small: false })).unwrap();
        assert_eq!(p["messages"][5]["content"], json!(tool_native().as_array().unwrap()[1..]));
        assert!(p.get("thinking").is_none() && p["tools"].is_array());
    }

    #[test]
    fn flattens_tools_when_none_are_offered() {
        let mut body = tool_body();
        body["tools"] = json!([]);
        let p = serde_json::to_value(params("claude-opus-5-5", &body, Attempt::FIRST)).unwrap();
        assert!(p.get("tools").is_none());
        assert_eq!(p["messages"][1], json!({"role": "assistant", "content": "Let me see.\n\n[Used tool calculate with {\"expression\": \"1/]"}));
        assert_eq!(p["messages"][2], json!({"role": "user", "content": "Result of calculate: Error: Division by zero"}));
        assert_eq!(p["messages"][6], json!({"role": "user", "content": "Result of get_datetime: Monday 10:00\n\nResult of calculate: 2+2 = 4"}));
        assert_eq!(p["messages"].as_array().unwrap().len(), 7);
    }

    #[test]
    fn maps_images() {
        let png = |data: &str| json!({"type": "image", "mime": "image/png", "data": data});
        let block = |media: &str, data: &str| json!({"type": "image", "source": {"type": "base64", "data": data, "media_type": media}});
        let body = json!({
            "messages": [
                {"role": "user", "content": [{"type": "text", "text": "What's this?"}, {"type": "text", "text": " "},
                                             png("iVBO"), {"type": "image", "mime": "image/webp", "data": "UklG"}]},
                {"role": "assistant", "content": "Checking.", "tool_calls": [
                    {"id": "toolu_1", "name": "screenshot", "arguments": "{}"},
                    {"id": "toolu_2", "name": "screenshot", "arguments": "{}"}
                ]},
                {"role": "tool", "tool_call_id": "toolu_1", "name": "screenshot", "content": [{"type": "text", "text": "Page one"}, png("AAA")]},
                {"role": "tool", "tool_call_id": "toolu_2", "name": "screenshot", "content": [png("BBB")], "is_error": true},
                {"role": "user", "content": [{"type": "text", "text": "Only"}, {"type": "text", "text": "text"}]}
            ],
            "tools": [{"name": "screenshot", "description": "", "parameters": {"type": "object"}}]
        });
        let p = serde_json::to_value(params("claude-opus-5-5", &body, Attempt::FIRST)).unwrap();
        assert_eq!(p["messages"][0], json!({"role": "user", "content": [
            {"type": "text", "text": "What's this?"}, block("image/png", "iVBO"), block("image/webp", "UklG")
        ]}));
        assert_eq!(p["messages"][2], json!({"role": "user", "content": [
            {"type": "tool_result", "tool_use_id": "toolu_1", "content": [{"type": "text", "text": "Page one"}, block("image/png", "AAA")]},
            {"type": "tool_result", "tool_use_id": "toolu_2", "content": [block("image/png", "BBB")], "is_error": true}
        ]}));
        assert_eq!(p["messages"][3], json!({"role": "user", "content": "Only\n\ntext"}));

        // Without tools: results as text, their images after it; user images stay.
        let mut flat = body.clone();
        flat["tools"] = json!([]);
        let p = serde_json::to_value(params("claude-opus-5-5", &flat, Attempt::FIRST)).unwrap();
        assert_eq!(p["messages"][0]["content"][1], block("image/png", "iVBO"));
        assert_eq!(p["messages"][2], json!({"role": "user", "content": [
            {"type": "text", "text": "Result of screenshot: Page one\n\nResult of screenshot: Error: "},
            block("image/png", "AAA"), block("image/png", "BBB")
        ]}));
    }

    #[test]
    fn maps_tool_calls_and_native() {
        assert_eq!(
            json_of(&map_all(&tool_events(false))),
            concat!(
                r#"[{"type":"input","inputTokens":50},{"type":"reasoning","text":"Need the time."},{"type":"text","text":"Checking."},"#,
                r#"{"type":"tool_call","index":0,"id":"toolu_1","name":"get_datetime"},"#,
                r#"{"type":"tool_call","index":0,"args":"{\"timezone\": \"Eur"},{"type":"tool_call","index":0,"args":"ope/Amsterdam\"}"},"#,
                r#"{"type":"tool_call","index":1,"id":"toolu_2","name":"calculate"},{"type":"tool_call","index":1,"args":"{\"expression\": \"2+2\"}"},"#,
                r#"{"type":"native","content":[{"type":"thinking","signature":"c2lnLTE=","thinking":"Need the time."},"#,
                r#"{"type":"text","text":"Checking."},"#,
                r#"{"type":"tool_use","id":"toolu_1","input":{"timezone":"Europe/Amsterdam"},"name":"get_datetime"},"#,
                r#"{"type":"tool_use","id":"toolu_2","input":{"expression":"2+2"},"name":"calculate"}]},"#,
                r#"{"type":"usage","inputTokens":50,"outputTokens":80},{"type":"done","stop":"tool_use"}]"#
            )
        );

        // After a fallback, `native` starts after it; the calls keep counting.
        let events = map_all(&tool_events(true));
        let native = events.iter().find_map(|e| match e {
            Event::Native { content } => Some(content.clone()),
            _ => None,
        });
        assert_eq!(native.unwrap(), tool_native());
        assert_eq!(json_of(&events[1..2]), r#"[{"type":"tool_call","index":0,"id":"toolu_gone","name":"calculate"}]"#);
        assert!(json_of(&events).contains(r#"{"type":"tool_call","index":2,"id":"toolu_2","name":"calculate"}"#));

        // No `native` without a tool call.
        assert!(!json_of(&map_all(&reply_events("end_turn", false))).contains("native"));
    }

    #[test]
    fn counts_cached_input() {
        let mut events = reply_events("end_turn", false);
        for (key, n) in [("cache_read_input_tokens", 900), ("cache_creation_input_tokens", 100)] {
            events[0].1["message"]["usage"][key] = json!(n);
        }
        let events = map_all(&events);
        assert_eq!(json_of(&events[..1]), r#"[{"type":"input","inputTokens":1012,"cachedTokens":900}]"#);
        assert_eq!(
            json_of(&events[events.len() - 2..events.len() - 1]),
            r#"[{"type":"usage","inputTokens":1012,"outputTokens":30,"cachedTokens":900,"cacheWriteTokens":100}]"#
        );
    }

    #[tokio::test]
    async fn streams_a_tool_round_through_the_sdk() {
        let mock = MockHttpClient::new();
        mock.push_json(400, r#"{"type":"error","error":{"type":"invalid_request_error","message":"thinking: not supported"}}"#)
            .push_events(tool_events(false));
        let (result, events) = run(&mock_client(&mock), "claude-opus-5-5", tool_body()).await;
        result.unwrap();
        let n = events.len();
        assert!(matches!(&events[n - 3], Event::Native { content } if *content == tool_native()));
        assert_eq!(json_of(&events[n - 1..]), r#"[{"type":"done","stop":"tool_use"}]"#);

        let requests = mock.requests();
        let (first, retry) = (requests[0].json(), requests[1].json());
        assert_eq!(first["messages"][5]["content"], tool_native());
        assert_eq!(first["tools"][0]["eager_input_streaming"], true);
        assert_eq!(retry["messages"][5]["content"][0], json!({"type": "text", "text": "Checking."}));
        assert_eq!(retry["tools"], first["tools"]);
    }

    #[test]
    fn picks_fallback_models() {
        for id in ["claude-fable-5-2", "claude-fable-5-1-20260901", "claude-opus-5-5", "claude-opus-5", "claude-opus-5-20260101", "claude-sonnet-5-5"] {
            assert!(uses_fallbacks(id), "{id}");
        }
        for id in ["claude-opus-4-8", "claude-opus-5-1", "claude-sonnet-5", "claude-haiku-4-5", "claude-fable-5"] {
            assert!(!uses_fallbacks(id), "{id}");
        }
    }

    #[test]
    fn retries_once_per_cause() {
        let body = json!({"messages": []});
        let small = retry(Attempt::FIRST, &body, 400, "max_tokens: 64000 > 8192, which is the maximum").unwrap();
        assert!(small.small && small.extras);
        assert!(retry(small, &body, 400, "max_tokens: still too big").is_none());
        let plain = retry(small, &body, 400, "thinking.type: adaptive is not supported").unwrap();
        assert!(!plain.extras && plain.small);
        assert!(retry(plain, &body, 400, "output_config: effort not supported").is_none());
        assert!(retry(Attempt::FIRST, &body, 401, "thinking").is_none());
        // A cap that changes nothing isn't worth a retry.
        assert!(retry(Attempt::FIRST, &json!({"max_completion_tokens": 400}), 400, "max_tokens").is_none());
    }

    #[test]
    fn maps_stream_events() {
        assert_eq!(
            json_of(&map_all(&reply_events("end_turn", false))),
            concat!(
                r#"[{"type":"input","inputTokens":12},{"type":"reasoning","text":"Hmm."},{"type":"text","text":"Hi"},"#,
                r#"{"type":"usage","inputTokens":12,"outputTokens":30},{"type":"done","stop":"end_turn"}]"#
            )
        );
        let events = map_all(&reply_events("refusal", true));
        assert_eq!(
            json_of(&events[1..2]),
            r#"[{"type":"notice","text":"Answered by claude-opus-5 after claude-opus-5-5 declined."}]"#
        );
        assert_eq!(json_of(&events[events.len() - 1..]), r#"[{"type":"done","stop":"refusal"}]"#);
    }

    #[tokio::test]
    async fn streams_through_the_sdk() {
        let mock = MockHttpClient::new();
        mock.push_json(400, r#"{"type":"error","error":{"type":"invalid_request_error","message":"thinking: adaptive thinking is not supported on this model"}}"#)
            .push_events(reply_events("max_tokens", false));
        let client = mock_client(&mock);
        let (result, events) = run(&client, "claude-opus-5-5", json!({"messages": [{"role": "user", "content": "Hi"}], "effort": "max"})).await;
        result.unwrap();
        assert_eq!(json_of(&events[events.len() - 1..]), r#"[{"type":"done","stop":"max_tokens"}]"#);

        let requests = mock.requests();
        assert_eq!(requests.len(), 2);
        assert!(requests[0].json().get("thinking").is_some());
        let retry = requests[1].json();
        assert!(retry.get("thinking").is_none() && retry.get("output_config").is_none());
        assert_eq!(retry["stream"], true);
        assert_eq!(requests[1].uri.path(), "/v1/messages");
        assert!(requests[1].header("anthropic-beta").unwrap().contains(FALLBACK_BETA));
    }

    #[tokio::test]
    async fn reports_errors() {
        // Before the stream: the API's status and message.
        let mock = MockHttpClient::new();
        mock.push_json(401, r#"{"type":"error","error":{"type":"authentication_error","message":"invalid x-api-key"}}"#);
        let (result, _) = run(&mock_client(&mock), "claude-opus-5-5", json!({"messages": []})).await;
        let e = result.unwrap_err();
        assert_eq!((e.status, e.message.as_str()), (401, "invalid x-api-key"));

        // During it: an error event.
        let mock = MockHttpClient::new();
        let mut events = reply_events("end_turn", false);
        events.truncate(2);
        events.push(("error", json!({"type": "error", "error": {"type": "overloaded_error", "message": "Overloaded"}})));
        mock.push_events(events);
        let (result, events) = run(&mock_client(&mock), "claude-opus-5-5", json!({"messages": []})).await;
        result.unwrap();
        assert_eq!(json_of(&events), r#"[{"type":"input","inputTokens":12},{"type":"error","message":"Overloaded","status":529}]"#);
    }

    #[tokio::test]
    async fn stops_when_cancelled() {
        // A request that never answers (real timers here, so it doesn't time out).
        let mock = MockHttpClient::new();
        mock.push_stall();
        let client = Client::builder().api_key("sk-ant-test").http_client(mock.clone()).build().unwrap();
        let stop = std::sync::Arc::new(Notify::new());
        let later = stop.clone();
        tokio::spawn(async move {
            tokio::time::sleep(Duration::from_millis(50)).await;
            later.notify_one();
        });
        let result = stream(&client, "claude-opus-5-5", &json!({"messages": []}), &stop, |_| panic!("no events")).await;
        assert!(result.is_ok());
        assert_eq!(mock.requests().len(), 1);
    }

    #[tokio::test]
    async fn lists_every_page() {
        let model = |id: &str, context: Option<i64>, lifecycle: &str| {
            json!({"type": "model", "id": id, "display_name": id, "created_at": "2026-01-01T00:00:00Z", "lifecycle": lifecycle,
                   "max_input_tokens": context, "max_tokens": 64000})
        };
        let mock = MockHttpClient::new();
        mock.push_json(200, json!({"data": [model("claude-opus-5-5", Some(1_000_000), "active"), model("claude-2", None, "retired")],
                                   "has_more": true, "first_id": "claude-opus-5-5", "last_id": "claude-2"}).to_string())
            .push_json(200, json!({"data": [model("claude-haiku-4-5", None, "deprecated")],
                                   "has_more": false, "first_id": "claude-haiku-4-5", "last_id": "claude-haiku-4-5"}).to_string());
        let models = models(&mock_client(&mock)).await.unwrap();
        assert_eq!(
            serde_json::to_string(&models).unwrap(),
            concat!(
                r#"[{"id":"anthropic:claude-haiku-4-5","provider":"anthropic","owner":"Anthropic","context":null,"vision":true},"#,
                r#"{"id":"anthropic:claude-opus-5-5","provider":"anthropic","owner":"Anthropic","context":1000000,"vision":true}]"#
            )
        );
        assert!(mock.requests()[1].query_pairs().contains(&("after_id".into(), "claude-2".into())));
    }

    /// Against the fake server in a real stream (reqwest, SSE parsing, retries). Run with
    /// `HARNESS_ANTHROPIC_BASE_URL=http://127.0.0.1:4599 cargo test --lib -- --ignored`.
    #[tokio::test]
    #[ignore = "needs the fake Anthropic server"]
    async fn against_fake_server() {
        let fake = std::env::var("HARNESS_ANTHROPIC_BASE_URL").expect("HARNESS_ANTHROPIC_BASE_URL");
        let p = crate::providers::find("anthropic").unwrap();
        let target = |key: &str| Target { p, name: p.name.into(), url: p.base_url.into(), key: Some(key.into()) };
        let good = client(&target("sk-ant-fake")).unwrap();
        let last = || async { reqwest::get(format!("{fake}/_last")).await.unwrap().json::<Value>().await.unwrap() };
        let body = |text: &str| json!({"messages": [{"role": "system", "content": "A"}, {"role": "system", "content": "B"}, {"role": "user", "content": text}],
                                       "temperature": 0.7, "effort": "medium"});

        // Models: all pages, retired left out; a bad key keeps its 401.
        let ids: Vec<String> = models(&good).await.unwrap().into_iter().map(|m| m.id).collect();
        assert_eq!(ids, [
            "anthropic:claude-fallback-test", "anthropic:claude-haiku-4-5", "anthropic:claude-old-test", "anthropic:claude-opus-5-5",
            "anthropic:claude-refuse-test", "anthropic:claude-sonnet-5-5"
        ]);
        assert_eq!(last().await["query"], "?limit=1000&after_id=claude-refuse-test"); // the fourth page (2 per page)
        let bad = models(&client(&target("sk-ant-bad")).unwrap()).await.err().unwrap();
        assert_eq!((bad.status, bad.message.as_str()), (401, "invalid x-api-key"));

        // A normal reply, with what was sent.
        let (result, events) = run(&good, "claude-opus-5-5", body("Hi")).await;
        result.unwrap();
        assert_eq!(
            json_of(&events),
            concat!(
                r#"[{"type":"input","inputTokens":21},{"type":"reasoning","text":"The user greets me. "},{"type":"reasoning","text":"Reply warmly."},"#,
                r#"{"type":"text","text":"Hello"},{"type":"text","text":" there!"},"#,
                r#"{"type":"usage","inputTokens":21,"outputTokens":42},{"type":"done","stop":"end_turn"}]"#
            )
        );
        let sent = last().await;
        assert_eq!(sent["body"]["system"], "A\n\nB");
        assert_eq!(sent["body"]["max_tokens"], 64000);
        assert_eq!(sent["body"]["thinking"], json!({"type": "adaptive", "display": "summarized"}));
        assert_eq!(sent["body"]["output_config"], json!({"effort": "medium"}));
        assert_eq!(sent["body"]["fallbacks"], "default");
        assert!(sent["body"].get("temperature").is_none());
        assert!(sent["headers"]["anthropic-beta"].as_str().unwrap().contains(FALLBACK_BETA));

        // A fallback, a refusal and a mid-stream error.
        let (_, events) = run(&good, "claude-fallback-test", body("Hi")).await;
        assert_eq!(json_of(&events[1..2]), r#"[{"type":"notice","text":"Answered by claude-opus-5 after claude-fallback-test declined."}]"#);
        assert!(last().await["body"].get("fallbacks").is_none());
        let (_, events) = run(&good, "claude-refuse-test", body("Hi")).await;
        assert_eq!(json_of(&events[events.len() - 1..]), r#"[{"type":"done","stop":"refusal"}]"#);
        let (result, events) = run(&good, "claude-overloaded-test", body("Hi")).await;
        result.unwrap();
        assert_eq!(json_of(&events[events.len() - 1..]), r#"[{"type":"error","message":"Overloaded","status":529}]"#);

        // An old model: without thinking and effort, then with the small cap.
        let (result, events) = run(&good, "claude-old-test", body("Hi")).await;
        result.unwrap();
        assert_eq!(json_of(&events[1..3]), r#"[{"type":"text","text":"Old but "},{"type":"text","text":"gold."}]"#);
        let sent = last().await;
        assert_eq!(sent["body"]["max_tokens"], SMALL_MAX_TOKENS);
        assert!(sent["body"].get("thinking").is_none() && sent["body"].get("output_config").is_none());

        // A bad key on a chat.
        let (result, _) = run(&client(&target("sk-ant-bad")).unwrap(), "claude-opus-5-5", body("Hi")).await;
        assert_eq!(result.unwrap_err().status, 401);

        // A tool round and the answer after it, the way the UI runs the loop.
        let tools = json!([{"name": "get_datetime", "description": "The time", "parameters": {"type": "object", "properties": {"timezone": {"type": "string"}}}}]);
        let mut chat = json!({"messages": [{"role": "user", "content": "What time is it in Amsterdam?"}], "tools": tools, "effort": "low"});
        let (result, events) = run(&good, "claude-tools-test", chat.clone()).await;
        result.unwrap();
        let sent = last().await;
        assert_eq!(sent["body"]["tools"][0]["eager_input_streaming"], true);
        assert_eq!(
            json_of(&events[2..7]),
            concat!(
                r#"[{"type":"text","text":"Let me check the time."},{"type":"tool_call","index":0,"id":"toolu_fake1","name":"get_datetime"},"#,
                r#"{"type":"tool_call","index":0,"args":"{\"time"},{"type":"tool_call","index":0,"args":"zone\": \"Europe/"},"#,
                r#"{"type":"tool_call","index":0,"args":"Amsterdam\"}"}]"#
            )
        );
        let n = events.len();
        let Event::Native { content: native } = &events[n - 3] else { panic!("no native before usage: {}", json_of(&events)) };
        assert_eq!(json_of(&events[n - 1..]), r#"[{"type":"done","stop":"tool_use"}]"#);
        assert_eq!(native[0]["type"], "thinking");
        assert_eq!(native[2]["input"], json!({"timezone": "Europe/Amsterdam"}));

        chat["messages"].as_array_mut().unwrap().extend([
            json!({"role": "assistant", "content": "Let me check the time.", "native": native,
                   "tool_calls": [{"id": "toolu_fake1", "name": "get_datetime", "arguments": "{\"timezone\": \"Europe/Amsterdam\"}"}]}),
            json!({"role": "tool", "tool_call_id": "toolu_fake1", "name": "get_datetime", "content": "Monday 10:00"}),
        ]);
        let (result, events) = run(&good, "claude-tools-test", chat).await;
        result.unwrap();
        let text: String = events.iter().filter_map(|e| if let Event::Text { text } = e { Some(text.as_str()) } else { None }).collect();
        assert_eq!(text, "It is Monday 10:00.");
        assert!(!json_of(&events).contains("native"));
        assert_eq!(json_of(&events[events.len() - 1..]), r#"[{"type":"done","stop":"end_turn"}]"#);
        let check = last().await["check"].clone();
        assert_eq!(check, json!({"thinking_kept": true, "tool_input": {"timezone": "Europe/Amsterdam"}, "tools_defined": true}));
    }

    #[test]
    fn client_ignores_the_environment() {
        // Claude Code's own variables must never redirect the user's key.
        // SAFETY: no other test reads these variables.
        unsafe {
            std::env::set_var("ANTHROPIC_BASE_URL", "http://127.0.0.1:9");
            std::env::set_var("ANTHROPIC_API_KEY", "sk-ant-from-env");
        }
        let t = Target { p: crate::providers::find("anthropic").unwrap(), name: "Claude".into(), url: "https://api.anthropic.com".into(), key: Some("sk-ant-mine".into()) };
        let c = client(&t).unwrap();
        if std::env::var_os("HARNESS_ANTHROPIC_BASE_URL").is_none() {
            assert_eq!(c.base_url(), "https://api.anthropic.com");
        }
        assert_eq!(c.api_key(), Some("sk-ant-mine"));
    }
}

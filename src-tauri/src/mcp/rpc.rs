//! JSON-RPC 2.0 messages as MCP sends them: newline-delimited over stdio, or in an HTTP body
//! (plain JSON or Server-Sent Events). Pure functions and small parsers, no I/O.

use serde_json::{Value, json};

/// An error object a server answered with.
#[derive(Clone, Debug, PartialEq)]
pub struct RpcError {
    pub code: i64,
    pub message: String,
}

/// One message from the server, sorted by what it is.
#[derive(Clone, Debug, PartialEq)]
pub enum Incoming {
    /// The answer to one of our requests.
    Response { id: Option<i64>, result: Result<Value, RpcError> },
    /// The server asks us something (`ping`, …) and waits for an answer.
    Request { id: Value, method: String, params: Value },
    Notification { method: String, params: Value },
}

pub fn request(id: i64, method: &str, params: Option<Value>) -> Value {
    let mut msg = json!({ "jsonrpc": "2.0", "id": id, "method": method });
    if let Some(p) = params {
        msg["params"] = p;
    }
    msg
}

pub fn notification(method: &str, params: Option<Value>) -> Value {
    let mut msg = json!({ "jsonrpc": "2.0", "method": method });
    if let Some(p) = params {
        msg["params"] = p;
    }
    msg
}

pub fn response(id: Value, result: Value) -> Value {
    json!({ "jsonrpc": "2.0", "id": id, "result": result })
}

pub fn error_response(id: Value, code: i64, message: &str) -> Value {
    json!({ "jsonrpc": "2.0", "id": id, "error": { "code": code, "message": message } })
}

/// One message as a line for stdio. JSON never holds a raw newline (they're escaped in
/// strings), so the line can't be split by the content.
pub fn frame(msg: &Value) -> Vec<u8> {
    let mut out = serde_json::to_vec(msg).unwrap_or_default();
    out.push(b'\n');
    out
}

/// Our ids are numbers; a server that echoes them back as strings still matches.
fn id_of(v: &Value) -> Option<i64> {
    v.as_i64().or_else(|| v.as_str().and_then(|s| s.parse().ok()))
}

fn one(v: Value) -> Option<Incoming> {
    let Value::Object(mut m) = v else { return None };
    let method = m.get("method").and_then(Value::as_str).map(str::to_string);
    let params = m.remove("params").unwrap_or(Value::Null);
    match (method, m.remove("id")) {
        (Some(method), Some(id)) if !id.is_null() => Some(Incoming::Request { id, method, params }),
        (Some(method), _) => Some(Incoming::Notification { method, params }),
        (None, id) => {
            let id = id.as_ref().and_then(id_of);
            if let Some(err) = m.remove("error") {
                let code = err.get("code").and_then(Value::as_i64).unwrap_or(0);
                let message = err.get("message").and_then(Value::as_str).unwrap_or("Unknown error").to_string();
                Some(Incoming::Response { id, result: Err(RpcError { code, message }) })
            } else {
                m.remove("result").map(|r| Incoming::Response { id, result: Ok(r) })
            }
        }
    }
}

/// Sorts a parsed message, or a batch of them, into what they are. Anything that isn't
/// JSON-RPC is left out.
pub fn classify(v: Value) -> Vec<Incoming> {
    match v {
        Value::Array(items) => items.into_iter().filter_map(one).collect(),
        v => one(v).into_iter().collect(),
    }
}

/// Splits a byte stream into lines (`\n`, with an optional `\r` before it).
#[derive(Default)]
pub struct Lines {
    buf: Vec<u8>,
}

impl Lines {
    /// Feeds bytes; returns the complete lines, lossily decoded, without their ending.
    pub fn push(&mut self, bytes: &[u8]) -> Vec<String> {
        self.buf.extend_from_slice(bytes);
        let mut out = Vec::new();
        while let Some(i) = self.buf.iter().position(|&b| b == b'\n') {
            let mut line: Vec<u8> = self.buf.drain(..=i).collect();
            line.pop();
            if line.last() == Some(&b'\r') {
                line.pop();
            }
            out.push(String::from_utf8_lossy(&line).into_owned());
        }
        out
    }

    /// What's left after the stream ended (a last line without a newline).
    pub fn finish(&mut self) -> Option<String> {
        let rest = std::mem::take(&mut self.buf);
        let text = String::from_utf8_lossy(&rest).trim_end_matches('\r').to_string();
        (!text.is_empty()).then_some(text)
    }
}

/// One Server-Sent Event.
#[derive(Clone, Debug, PartialEq)]
pub struct SseEvent {
    pub event: Option<String>,
    pub data: String,
    pub id: Option<String>,
}

/// Parses `text/event-stream` as it arrives: lines end with `\r\n`, `\n` or `\r`; a blank
/// line ends an event; `:` starts a comment; `data:` lines are joined with `\n`.
#[derive(Default)]
pub struct Sse {
    buf: Vec<u8>,
    /// The last byte fed was a `\r`, so a `\n` right after it belongs to the same line end.
    after_cr: bool,
    event: Option<String>,
    data: Vec<String>,
    id: Option<String>,
}

impl Sse {
    pub fn push(&mut self, bytes: &[u8]) -> Vec<SseEvent> {
        let mut out = Vec::new();
        for &b in bytes {
            if self.after_cr {
                self.after_cr = false;
                if b == b'\n' {
                    continue;
                }
            }
            match b {
                b'\n' | b'\r' => {
                    self.after_cr = b == b'\r';
                    let line = String::from_utf8_lossy(&std::mem::take(&mut self.buf)).into_owned();
                    if let Some(ev) = self.line(&line) {
                        out.push(ev);
                    }
                }
                b => self.buf.push(b),
            }
        }
        out
    }

    /// The stream ended: an event that was still open counts if it had data.
    pub fn finish(&mut self) -> Option<SseEvent> {
        if !self.buf.is_empty() {
            let line = String::from_utf8_lossy(&std::mem::take(&mut self.buf)).into_owned();
            if let Some(ev) = self.line(&line) {
                return Some(ev);
            }
        }
        self.dispatch()
    }

    fn line(&mut self, line: &str) -> Option<SseEvent> {
        if line.is_empty() {
            return self.dispatch();
        }
        if line.starts_with(':') {
            return None;
        }
        let (field, value) = match line.split_once(':') {
            Some((f, v)) => (f, v.strip_prefix(' ').unwrap_or(v)),
            None => (line, ""),
        };
        match field {
            "data" => self.data.push(value.to_string()),
            "event" => self.event = Some(value.to_string()),
            "id" => self.id = Some(value.to_string()),
            _ => {}
        }
        None
    }

    fn dispatch(&mut self) -> Option<SseEvent> {
        let event = self.event.take();
        if self.data.is_empty() {
            return None;
        }
        let data = std::mem::take(&mut self.data).join("\n");
        Some(SseEvent { event, data, id: self.id.clone() })
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn frames_one_message_per_line() {
        let msg = request(7, "tools/call", Some(json!({ "name": "echo", "arguments": { "text": "two\nlines" } })));
        let bytes = frame(&msg);
        assert_eq!(bytes.last(), Some(&b'\n'));
        assert_eq!(bytes.iter().filter(|&&b| b == b'\n').count(), 1, "a newline in a string stays escaped");
        let back: Value = serde_json::from_slice(&bytes).unwrap();
        assert_eq!(back, json!({ "jsonrpc": "2.0", "id": 7, "method": "tools/call", "params": { "name": "echo", "arguments": { "text": "two\nlines" } } }));
        assert_eq!(notification("notifications/initialized", None), json!({ "jsonrpc": "2.0", "method": "notifications/initialized" }));
    }

    #[test]
    fn classifies_messages() {
        assert_eq!(
            classify(json!({ "jsonrpc": "2.0", "id": 3, "result": { "tools": [] } })),
            [Incoming::Response { id: Some(3), result: Ok(json!({ "tools": [] })) }]
        );
        assert_eq!(
            classify(json!({ "jsonrpc": "2.0", "id": "4", "error": { "code": -32602, "message": "Bad params" } })),
            [Incoming::Response { id: Some(4), result: Err(RpcError { code: -32602, message: "Bad params".into() }) }]
        );
        assert_eq!(
            classify(json!({ "jsonrpc": "2.0", "id": "s1", "method": "ping" })),
            [Incoming::Request { id: json!("s1"), method: "ping".into(), params: Value::Null }]
        );
        assert_eq!(
            classify(json!([{ "jsonrpc": "2.0", "method": "notifications/tools/list_changed" }, 5, { "jsonrpc": "2.0", "id": 1, "result": {} }])),
            [
                Incoming::Notification { method: "notifications/tools/list_changed".into(), params: Value::Null },
                Incoming::Response { id: Some(1), result: Ok(json!({})) }
            ]
        );
    }

    #[test]
    fn splits_lines_across_chunks() {
        let mut lines = Lines::default();
        assert!(lines.push(b"{\"a\":").is_empty());
        assert_eq!(lines.push(b"1}\r\n{\"b\":2}\n{\"c\""), ["{\"a\":1}", "{\"b\":2}"]);
        assert_eq!(lines.finish().as_deref(), Some("{\"c\""));
        // A character split between two chunks comes out whole.
        let mut lines = Lines::default();
        let text = "héllo\n".as_bytes();
        assert!(lines.push(&text[..2]).is_empty());
        assert_eq!(lines.push(&text[2..]), ["héllo"]);
    }

    #[test]
    fn parses_server_sent_events() {
        let mut sse = Sse::default();
        let mut got = sse.push(b": keep-alive\n\nevent: message\nid: 1\ndata: {\"jsonrpc\":\"2.0\",");
        assert!(got.is_empty());
        got = sse.push(b"\ndata: \"id\":1}\n\ndata:no space\r\n\r\n");
        assert_eq!(
            got,
            [
                SseEvent { event: Some("message".into()), data: "{\"jsonrpc\":\"2.0\",\n\"id\":1}".into(), id: Some("1".into()) },
                SseEvent { event: None, data: "no space".into(), id: Some("1".into()) },
            ]
        );
        // Bare \r line endings, split right between \r and \n.
        let mut sse = Sse::default();
        assert!(sse.push(b"data: a\r").is_empty());
        assert_eq!(sse.push(b"\n\r"), [SseEvent { event: None, data: "a".into(), id: None }]);
        // An event left open when the stream ends.
        let mut sse = Sse::default();
        assert!(sse.push(b"data: last").is_empty());
        assert_eq!(sse.finish(), Some(SseEvent { event: None, data: "last".into(), id: None }));
        // Events without data are not dispatched.
        let mut sse = Sse::default();
        assert!(sse.push(b"event: ping\n\n").is_empty());
    }
}

use std::sync::{Arc, Mutex};

use serde_json::{Value, json};
use tokio::{
    io::{AsyncReadExt, AsyncWriteExt},
    net::{TcpListener, TcpStream},
};

use super::*;

fn server(id: &str, name: &str, kind: Kind) -> ServerConfig {
    ServerConfig {
        id: id.into(),
        name: name.into(),
        enabled: true,
        kind,
        command: String::new(),
        args: Vec::new(),
        cwd: None,
        env: Vec::new(),
        url: String::new(),
        headers: Vec::new(),
        tools_off: Vec::new(),
        always_allow: false,
        init_timeout: Some(10),
        call_timeout: Some(10),
    }
}

async fn wait_for(mcp: &Mcp, id: &str, want: impl Fn(&Status) -> bool) -> Status {
    for _ in 0..200 {
        let status = mcp.0.runs.lock().unwrap().get(id).map(|r| r.status.lock().unwrap().clone());
        if let Some(s) = status.filter(|s| want(s)) {
            return s;
        }
        tokio::time::sleep(Duration::from_millis(50)).await;
    }
    panic!("{id} never reached the expected status: {:?}", mcp.views().into_iter().find(|v| v.id == id).map(|v| v.status));
}

/* ------------------------------------------------------------- import --- */

#[test]
fn imports_the_common_format() {
    let text = r#"{
        "mcpServers": {
            "files": { "command": "npx", "args": ["-y", "@scope/server-files", "C:\\work"], "env": { "API_KEY": "abc", "LOG_LEVEL": "debug" } },
            "remote": { "url": "https://example.com/mcp", "headers": { "Authorization": "Bearer xyz", "X-Team": "a" } },
            "old": { "type": "sse", "url": "https://example.com/sse" },
            "broken": { "args": [] },
            "off": { "command": "uvx", "args": ["thing"], "disabled": true }
        }
    }"#;
    let items = parse_import(text).unwrap();
    assert_eq!(items.len(), 5);
    let ok: Vec<&ServerInput> = items.iter().filter_map(|i| i.as_ref().ok()).collect();
    let files = ok.iter().find(|s| s.name == "files").unwrap();
    assert_eq!(files.kind, Kind::Stdio);
    assert_eq!(files.command, "npx");
    assert_eq!(files.args, ["-y", "@scope/server-files", "C:\\work"]);
    assert!(files.env.contains(&Var { name: "API_KEY".into(), value: "abc".into(), secret: true }));
    assert!(files.env.contains(&Var { name: "LOG_LEVEL".into(), value: "debug".into(), secret: false }));
    let remote = ok.iter().find(|s| s.name == "remote").unwrap();
    assert_eq!(remote.kind, Kind::Http);
    assert_eq!(remote.url, "https://example.com/mcp");
    assert!(remote.headers.contains(&Var { name: "Authorization".into(), value: "Bearer xyz".into(), secret: true }));
    assert!(remote.headers.contains(&Var { name: "X-Team".into(), value: "a".into(), secret: false }));
    assert_eq!(ok.iter().find(|s| s.name == "off").unwrap().enabled, Some(false));
    let skipped: Vec<&String> = items.iter().filter_map(|i| i.as_ref().err().map(|(n, _)| n)).collect();
    assert_eq!(skipped.len(), 2);
    assert!(skipped.contains(&&"old".to_string()) && skipped.contains(&&"broken".to_string()));

    // VS Code's `servers` and a bare map work too; junk doesn't.
    assert_eq!(parse_import(r#"{ "servers": { "a": { "command": "node" } } }"#).unwrap().len(), 1);
    assert_eq!(parse_import(r#"{ "a": { "url": "http://localhost:3000/mcp" } }"#).unwrap().len(), 1);
    assert!(parse_import("not json").is_err());
    assert!(parse_import("[1, 2]").is_err());
    assert!(parse_import(r#"{ "mcpServers": {} }"#).is_err());
}

#[test]
fn validates_servers() {
    let input = |name: &str, kind: Kind| ServerInput {
        id: None,
        name: name.into(),
        kind,
        enabled: None,
        command: "node".into(),
        args: vec!["server.js".into(), String::new()],
        cwd: Some("  ".into()),
        env: vec![Var { name: " A ".into(), value: "1".into(), secret: false }, Var::default()],
        url: "https://example.com/mcp".into(),
        headers: vec![Var { name: "X-Key".into(), value: "v".into(), secret: false }],
        init_timeout: Some(1),
        call_timeout: Some(99_999),
    };
    let cfg = validate(&input("Files", Kind::Stdio), "id1", &[], None).unwrap();
    assert_eq!(cfg.args, ["server.js"]);
    assert_eq!(cfg.cwd, None);
    assert_eq!(cfg.env, [Var { name: "A".into(), value: "1".into(), secret: false }]);
    assert!(cfg.headers.is_empty() && cfg.url.is_empty());
    assert_eq!((cfg.init_timeout, cfg.call_timeout), (Some(5), Some(3600)));

    let taken = [server("other", "files", Kind::Stdio)];
    assert_eq!(validate(&input("Files", Kind::Stdio), "id1", &taken, None).unwrap_err().status, 409);
    assert_eq!(validate(&input(" ", Kind::Stdio), "id1", &[], None).unwrap_err().status, 400);
    let mut bad = input("Remote", Kind::Http);
    bad.url = "ftp://example.com".into();
    assert!(validate(&bad, "id1", &[], None).is_err());
    let mut bad = input("Remote", Kind::Http);
    bad.headers = vec![Var { name: "Bad Header".into(), value: "v".into(), secret: false }];
    assert!(validate(&bad, "id1", &[], None).is_err());
    // A new secret needs a value.
    let mut bad = input("Remote", Kind::Http);
    bad.headers = vec![Var { name: "Authorization".into(), value: String::new(), secret: true }];
    assert!(validate(&bad, "id1", &[], None).unwrap_err().message.contains("Authorization"));
    // A secret's value never ends up in the config.
    let mut ok = input("Remote", Kind::Http);
    ok.headers = vec![Var { name: "Authorization".into(), value: "Bearer x".into(), secret: true }];
    let cfg = validate(&ok, "id1", &[], None).unwrap();
    assert_eq!(cfg.headers, [Var { name: "Authorization".into(), value: String::new(), secret: true }]);
    assert!(cfg.env.is_empty() && cfg.command.is_empty());
}

#[test]
fn log_keeps_the_newest_lines() {
    let mut log = Log::default();
    for i in 0..20_000 {
        log.push(&format!("line {i}"));
    }
    assert!(log.text.len() <= LOG_CAP);
    assert!(log.text.starts_with("line "), "starts on a whole line");
    assert!(log.text.ends_with("line 19999\n"));
    log.push("[altair] note");
    assert_eq!(log.last_server_line().as_deref(), Some("line 19999"));
}

/* ------------------------------------------------- Streamable HTTP mock --- */

#[derive(Default)]
struct Seen {
    bodies: Vec<Value>,
    /// (method, mcp-session-id, mcp-protocol-version, authorization)
    headers: Vec<(String, Option<String>, Option<String>, Option<String>)>,
}

async fn read_request(sock: &mut TcpStream) -> Option<(String, Vec<(String, String)>, Vec<u8>)> {
    let mut buf = Vec::new();
    let mut chunk = [0u8; 4096];
    let head_end = loop {
        let n = sock.read(&mut chunk).await.ok()?;
        if n == 0 {
            return None;
        }
        buf.extend_from_slice(&chunk[..n]);
        if let Some(i) = buf.windows(4).position(|w| w == b"\r\n\r\n") {
            break i + 4;
        }
    };
    let head = String::from_utf8_lossy(&buf[..head_end]).to_string();
    let mut lines = head.lines();
    let method = lines.next()?.split(' ').next()?.to_string();
    let headers: Vec<(String, String)> =
        lines.filter_map(|l| l.split_once(':')).map(|(k, v)| (k.trim().to_ascii_lowercase(), v.trim().to_string())).collect();
    let len: usize = headers.iter().find(|(k, _)| k == "content-length").and_then(|(_, v)| v.parse().ok()).unwrap_or(0);
    let mut body = buf[head_end..].to_vec();
    while body.len() < len {
        let n = sock.read(&mut chunk).await.ok()?;
        if n == 0 {
            break;
        }
        body.extend_from_slice(&chunk[..n]);
    }
    Some((method, headers, body))
}

async fn respond(sock: &mut TcpStream, status: &str, extra: &str, content_type: &str, body: &str) {
    let text = format!("HTTP/1.1 {status}\r\nContent-Type: {content_type}\r\nContent-Length: {}\r\nConnection: close\r\n{extra}\r\n{body}", body.len());
    let _ = sock.write_all(text.as_bytes()).await;
    let _ = sock.shutdown().await;
}

fn sse(events: &[Value]) -> String {
    events.iter().map(|e| format!("event: message\ndata: {e}\n\n")).collect()
}

/// A small Streamable HTTP MCP server: JSON for `initialize`, SSE (with a ping request first)
/// for `tools/list` (two pages) and `tools/call`; `slow` never answers.
async fn mock_server(seen: Arc<Mutex<Seen>>) -> String {
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let url = format!("http://{}/mcp", listener.local_addr().unwrap());
    tokio::spawn(async move {
        loop {
            let Ok((mut sock, _)) = listener.accept().await else { return };
            let seen = seen.clone();
            tokio::spawn(async move {
                let Some((verb, headers, body)) = read_request(&mut sock).await else { return };
                let h = |k: &str| headers.iter().find(|(n, _)| n == k).map(|(_, v)| v.clone());
                if verb == "DELETE" {
                    seen.lock().unwrap().headers.push(("DELETE".into(), h("mcp-session-id"), None, None));
                    return respond(&mut sock, "200 OK", "", "text/plain", "").await;
                }
                let msg: Value = serde_json::from_slice(&body).unwrap_or(Value::Null);
                let method = msg["method"].as_str().unwrap_or("(response)").to_string();
                {
                    let mut s = seen.lock().unwrap();
                    s.headers.push((method.clone(), h("mcp-session-id"), h("mcp-protocol-version"), h("authorization")));
                    s.bodies.push(msg.clone());
                }
                if h("authorization").as_deref() != Some("Bearer t0ken") {
                    return respond(&mut sock, "401 Unauthorized", "WWW-Authenticate: Bearer resource_metadata=\"x\"\r\n", "application/json", "{}").await;
                }
                let id = msg["id"].clone();
                match method.as_str() {
                    "initialize" => {
                        assert!(h("accept").unwrap_or_default().contains("text/event-stream"));
                        let r = json!({ "jsonrpc": "2.0", "id": id, "result": { "protocolVersion": "2025-03-26", "capabilities": { "tools": {} }, "serverInfo": { "name": "mock", "version": "1.0" } } });
                        respond(&mut sock, "200 OK", "Mcp-Session-Id: sess-1\r\n", "application/json", &r.to_string()).await
                    }
                    "tools/list" => {
                        let page2 = msg["params"]["cursor"] == "2";
                        let tools = if page2 {
                            json!([{ "name": "slow", "description": "Never answers", "inputSchema": { "type": "object" } }])
                        } else {
                            json!([{ "name": "add", "title": "Add numbers", "description": "Adds a and b", "annotations": { "readOnlyHint": true },
                                     "inputSchema": { "$schema": "x", "type": "object", "properties": { "a": { "type": "number" }, "b": { "type": "number" } }, "required": ["a", "b"] } }])
                        };
                        let mut result = json!({ "tools": tools });
                        if !page2 {
                            result["nextCursor"] = json!("2");
                        }
                        let events = [json!({ "jsonrpc": "2.0", "id": "p1", "method": "ping" }), json!({ "jsonrpc": "2.0", "id": id, "result": result })];
                        respond(&mut sock, "200 OK", "", "text/event-stream", &sse(&events)).await
                    }
                    "tools/call" if msg["params"]["name"] == "add" => {
                        let (a, b) = (msg["params"]["arguments"]["a"].as_f64().unwrap_or(0.0), msg["params"]["arguments"]["b"].as_f64().unwrap_or(0.0));
                        let result = json!({ "content": [{ "type": "text", "text": format!("{}", a + b) }], "structuredContent": { "sum": a + b } });
                        let events = [json!({ "jsonrpc": "2.0", "method": "notifications/message", "params": { "level": "info", "data": "adding" } }), json!({ "jsonrpc": "2.0", "id": id, "result": result })];
                        respond(&mut sock, "200 OK", "", "text/event-stream", &sse(&events)).await
                    }
                    "tools/call" => {
                        // Never answers; the connection stays open until the client gives up.
                        tokio::time::sleep(Duration::from_secs(30)).await;
                    }
                    // Notifications and our answer to the ping.
                    _ => respond(&mut sock, "202 Accepted", "", "text/plain", "").await,
                }
            });
        }
    });
    url
}

#[tokio::test]
async fn talks_to_a_streamable_http_server() {
    let seen = Arc::new(Mutex::new(Seen::default()));
    let url = mock_server(seen.clone()).await;
    let mcp = Mcp::default();
    let mut cfg = server("h1", "Mock HTTP", Kind::Http);
    cfg.url = url.clone();
    cfg.headers = vec![Var { name: "Authorization".into(), value: "Bearer t0ken".into(), secret: false }];
    mcp.0.configs.lock().unwrap().push(cfg);
    mcp.start("h1");
    wait_for(&mcp, "h1", |s| *s == Status::Connected).await;

    let view = mcp.views().into_iter().next().unwrap();
    assert_eq!(view.protocol.as_deref(), Some("2025-03-26"), "the server's version is used");
    assert_eq!(view.server_name.as_deref(), Some("mock"));
    let names: Vec<&str> = view.tools.iter().map(|t| t.name.as_str()).collect();
    assert_eq!(names, ["mcp__Mock_HTTP__add", "mcp__Mock_HTTP__slow"], "both pages");
    let add = &view.tools[0];
    assert!(add.read_only);
    assert_eq!(add.title.as_deref(), Some("Add numbers"));
    assert_eq!(add.schema, json!({ "type": "object", "properties": { "a": { "type": "number" }, "b": { "type": "number" } }, "required": ["a", "b"] }));

    let r = mcp.call("mcp__Mock_HTTP__add", json!({ "a": 2, "b": 3 }), "c1").await.unwrap();
    assert_eq!(r.server, "Mock HTTP");
    assert!(!r.output.is_error);
    assert_eq!(r.output.text, "<mcp-data server=\"Mock HTTP\">\n5\n\nStructured result:\n{\"sum\":5.0}\n</mcp-data>");
    assert!(mcp.log("h1").lock().unwrap().text.contains("[info] adding"));

    // Stop: the call returns at once and the server hears about it.
    let slow = {
        let mcp = mcp.clone();
        tokio::spawn(async move { mcp.call("mcp__Mock_HTTP__slow", json!({}), "c2").await })
    };
    tokio::time::sleep(Duration::from_millis(300)).await;
    mcp.cancel("c2");
    let err = tokio::time::timeout(Duration::from_secs(5), slow).await.unwrap().unwrap().unwrap_err();
    assert_eq!(err.status, 499);
    tokio::time::sleep(Duration::from_millis(300)).await;

    // Unknown tools and bad arguments are errors, not panics.
    assert_eq!(mcp.call("mcp__Mock_HTTP__nope", json!({}), "c3").await.unwrap_err().status, 404);
    assert_eq!(mcp.call("mcp__Mock_HTTP__add", json!([1]), "c4").await.unwrap_err().status, 400);

    // Switched-off tools are refused.
    mcp.update("h1", |c| c.tools_off.push("add".into())).unwrap();
    assert_eq!(mcp.call("mcp__Mock_HTTP__add", json!({ "a": 1, "b": 1 }), "c5").await.unwrap_err().status, 403);
    assert!(!mcp.views()[0].tools[0].enabled);

    // Stopping ends the session.
    mcp.update("h1", |c| c.enabled = false).unwrap();
    mcp.start("h1");
    tokio::time::sleep(Duration::from_millis(500)).await;
    assert_eq!(mcp.views()[0].status, Status::Off);

    let s = seen.lock().unwrap();
    let methods: Vec<&str> = s.headers.iter().map(|(m, ..)| m.as_str()).collect();
    assert_eq!(&methods[..3], ["initialize", "notifications/initialized", "tools/list"]);
    assert!(methods.contains(&"(response)"), "the ping was answered: {methods:?}");
    let pong = s.bodies.iter().find(|b| b["id"] == "p1").unwrap();
    assert_eq!(pong["result"], json!({}));
    assert!(methods.contains(&"notifications/cancelled"));
    let cancelled = s.bodies.iter().find(|b| b["method"] == "notifications/cancelled").unwrap();
    assert!(cancelled["params"]["requestId"].is_i64());
    assert!(methods.contains(&"DELETE"));
    // Every request after initialize carries the session and the agreed version.
    for (m, session, version, auth) in s.headers.iter().skip(1).filter(|(m, ..)| m != "DELETE") {
        assert_eq!(session.as_deref(), Some("sess-1"), "{m}");
        assert_eq!(version.as_deref(), Some("2025-03-26"), "{m}");
        assert_eq!(auth.as_deref(), Some("Bearer t0ken"), "{m}");
    }
}

#[tokio::test]
async fn explains_servers_that_want_a_sign_in() {
    let seen = Arc::new(Mutex::new(Seen::default()));
    let url = mock_server(seen).await;
    let mcp = Mcp::default();
    let mut cfg = server("h2", "Needs login", Kind::Http);
    cfg.url = url;
    mcp.0.configs.lock().unwrap().push(cfg);
    mcp.start("h2");
    let status = wait_for(&mcp, "h2", |s| matches!(s, Status::Error { .. })).await;
    assert_eq!(status, Status::Error { message: client::SIGN_IN.into() });
}

#[tokio::test]
async fn reports_servers_that_cannot_start() {
    let mcp = Mcp::default();
    let mut cfg = server("s1", "Missing", Kind::Stdio);
    cfg.command = "altair-no-such-program-xyz".into();
    mcp.0.configs.lock().unwrap().push(cfg);
    mcp.start("s1");
    let Status::Error { message } = wait_for(&mcp, "s1", |s| matches!(s, Status::Error { .. })).await else { unreachable!() };
    assert!(message.contains("Couldn't find"), "{message}");

    // A process that exits right away: the error says so, with its last words.
    let mut cfg = server("s2", "Quits", Kind::Stdio);
    cfg.command = "cmd".into();
    cfg.args = vec!["/c".into(), "echo boom 1>&2 & exit 3".into()];
    mcp.0.configs.lock().unwrap().push(cfg);
    mcp.start("s2");
    let Status::Error { message } = wait_for(&mcp, "s2", |s| matches!(s, Status::Error { .. })).await else { unreachable!() };
    assert!(message.contains("exit code 3") && message.contains("boom"), "{message}");
}

/* --------------------------------------------------------------- stdio --- */

/// Against a real stdio server: set ALTAIR_MCP_TEST_SERVER to a Node script (tools `add`, `echo`
/// and a read-only `time`). Skipped (passes) when it isn't set.
#[tokio::test]
async fn talks_to_a_stdio_server() {
    let Ok(script) = std::env::var("ALTAIR_MCP_TEST_SERVER") else {
        eprintln!("ALTAIR_MCP_TEST_SERVER not set: skipped");
        return;
    };
    let mcp = Mcp::default();
    let mut cfg = server("n1", "Test server", Kind::Stdio);
    cfg.command = "node".into();
    cfg.args = vec![script];
    cfg.env = vec![Var { name: "TEST_GREETING".into(), value: "hi".into(), secret: false }];
    mcp.0.configs.lock().unwrap().push(cfg);
    mcp.start("n1");
    wait_for(&mcp, "n1", |s| *s == Status::Connected).await;
    let view = mcp.views().into_iter().next().unwrap();
    let names: Vec<&str> = view.tools.iter().map(|t| t.name.as_str()).collect();
    assert!(names.contains(&"mcp__Test_server__add") && names.contains(&"mcp__Test_server__echo"), "{names:?}");
    assert!(view.tools.iter().any(|t| t.read_only));

    let r = mcp.call("mcp__Test_server__add", json!({ "a": 2, "b": 40 }), "a1").await.unwrap();
    assert!(r.output.text.contains("42"), "{}", r.output.text);
    let r = mcp.call("mcp__Test_server__echo", json!({ "text": "hello\nworld" }), "a2").await.unwrap();
    assert!(r.output.text.contains("hello\nworld"), "{}", r.output.text);
    // An error result comes back as such.
    let r = mcp.call("mcp__Test_server__echo", json!({}), "a3").await.unwrap();
    assert!(r.output.is_error, "{}", r.output.text);
    // stderr went to the log; the env var reached the process.
    assert!(mcp.log("n1").lock().unwrap().text.contains("greeting=hi"));

    // A restart replaces the process.
    mcp.start("n1");
    wait_for(&mcp, "n1", |s| *s == Status::Connected).await;
    assert!(mcp.call("mcp__Test_server__add", json!({ "a": 1, "b": 1 }), "a4").await.unwrap().output.text.contains('2'));
    mcp.update("n1", |c| c.enabled = false).unwrap();
    mcp.start("n1");
    tokio::time::sleep(Duration::from_millis(800)).await;
    assert_eq!(mcp.views()[0].status, Status::Off);
}

/// Against a real Streamable HTTP server: set ALTAIR_MCP_TEST_URL (tools `reverse` and a
/// read-only `now`). Skipped (passes) when it isn't set.
#[tokio::test]
async fn talks_to_a_remote_test_server() {
    let Ok(url) = std::env::var("ALTAIR_MCP_TEST_URL") else {
        eprintln!("ALTAIR_MCP_TEST_URL not set: skipped");
        return;
    };
    let mcp = Mcp::default();
    let mut cfg = server("r1", "Remote test", Kind::Http);
    cfg.url = url;
    mcp.0.configs.lock().unwrap().push(cfg);
    mcp.start("r1");
    wait_for(&mcp, "r1", |s| *s == Status::Connected).await;
    let view = mcp.views().into_iter().next().unwrap();
    assert_eq!(view.tools.len(), 2);
    assert!(view.tools.iter().any(|t| t.name == "mcp__Remote_test__now" && t.read_only));
    let r = mcp.call("mcp__Remote_test__reverse", json!({ "text": "Altair" }), "r").await.unwrap();
    assert!(r.output.text.contains("riatlA"), "{}", r.output.text);
    assert!(mcp.log("r1").lock().unwrap().text.contains("working on tools/call"));
    mcp.update("r1", |c| c.enabled = false).unwrap();
    mcp.start("r1");
    tokio::time::sleep(Duration::from_millis(300)).await;
}

//! The `web_search` tool: a few results (title, address, snippet) for a query.
//!
//! Without a key it reads DuckDuckGo's HTML results page. With a Brave Search API key (kept in
//! Windows Credential Manager like the provider keys, never sent to the webview) it uses Brave's
//! API instead. Requests carry only the query: no cookies, no language or location.

use std::{
    sync::{Mutex, OnceLock},
    time::Duration,
};

use reqwest::Url;
use serde::Serialize;
use serde_json::Value;

use crate::{ApiError, ApiResult, api_err, web};

const TIMEOUT: Duration = Duration::from_secs(10);
/// A plain desktop browser: DuckDuckGo's HTML page turns some app user agents away.
const DESKTOP_UA: &str = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36";
const DEFAULT_COUNT: usize = 5;
const MAX_COUNT: usize = 10;
const MAX_QUERY: usize = 400;
/// Characters of one snippet handed to the model.
const MAX_SNIPPET: usize = 400;

const VAULT_SERVICE: &str = "Altair (Brave Search API key)";
const VAULT_USER: &str = "brave";
const BRAVE_URL: &str = "https://api.search.brave.com/res/v1/web/search";
const DDG_URL: &str = "https://html.duckduckgo.com/html/";

#[derive(Debug, Clone, PartialEq, Serialize)]
pub struct SearchResult {
    pub title: String,
    pub url: String,
    pub snippet: String,
}

#[derive(Debug, Serialize)]
pub struct SearchResults {
    pub results: Vec<SearchResult>,
    /// Who answered: "duckduckgo" or "brave".
    pub source: &'static str,
}

fn client() -> &'static reqwest::Client {
    static CLIENT: OnceLock<reqwest::Client> = OnceLock::new();
    CLIENT.get_or_init(|| {
        reqwest::Client::builder()
            .user_agent(DESKTOP_UA)
            .timeout(TIMEOUT)
            .connect_timeout(Duration::from_secs(8))
            .build()
            .expect("search client")
    })
}

/* ----------------------------------------------------------------- key --- */

/// The key, read from Credential Manager once (`Some(None)`: looked, there is none).
fn cached() -> &'static Mutex<Option<Option<String>>> {
    static KEY: OnceLock<Mutex<Option<Option<String>>>> = OnceLock::new();
    KEY.get_or_init(|| Mutex::new(None))
}

fn vault() -> Option<keyring_core::Entry> {
    keyring_core::Entry::new(VAULT_SERVICE, VAULT_USER).ok()
}

fn brave_key() -> Option<String> {
    let mut cache = cached().lock().unwrap();
    cache
        .get_or_insert_with(|| vault().and_then(|e| e.get_password().ok()).map(|k| k.trim().to_string()).filter(|k| !k.is_empty()))
        .clone()
}

/// Whether a Brave Search key is set (the key itself never leaves Rust).
#[tauri::command]
pub fn search_key_status() -> bool {
    brave_key().is_some()
}

/// Checks the key with one small Brave search, then stores it in Credential Manager.
#[tauri::command]
pub async fn set_search_key(key: String) -> ApiResult<()> {
    let key = key.trim().to_string();
    if key.is_empty() {
        return Err(api_err(400, "Paste a key first"));
    }
    match brave(&key, "test", 1).await {
        Err(e) if e.status == 401 || e.status == 403 || e.status == 422 => return Err(api_err(401, "Brave Search rejected this key")),
        Err(e) => return Err(e),
        Ok(_) => {}
    }
    vault()
        .ok_or_else(|| api_err(500, "Windows Credential Manager is not available"))?
        .set_password(&key)
        .map_err(|e| api_err(500, format!("Could not save the key: {e}")))?;
    *cached().lock().unwrap() = Some(Some(key));
    Ok(())
}

#[tauri::command]
pub fn clear_search_key() -> ApiResult<()> {
    if let Some(entry) = vault() {
        let _ = entry.delete_credential();
    }
    *cached().lock().unwrap() = Some(None);
    Ok(())
}

/* -------------------------------------------------------------- search --- */

/// The `web_search` command: Brave with a key, DuckDuckGo without.
#[tauri::command]
pub async fn web_search(query: String, count: Option<u32>) -> ApiResult<SearchResults> {
    let query: String = query.split_whitespace().collect::<Vec<_>>().join(" ");
    if query.is_empty() {
        return Err(api_err(400, "The search query is empty."));
    }
    let query: String = query.chars().take(MAX_QUERY).collect();
    let count = count.map_or(DEFAULT_COUNT, |c| (c as usize).clamp(1, MAX_COUNT));
    match brave_key() {
        Some(key) => Ok(SearchResults { results: brave(&key, &query, count).await?, source: "brave" }),
        None => Ok(SearchResults { results: duckduckgo(&query, count).await?, source: "duckduckgo" }),
    }
}

fn send_error(who: &str, e: reqwest::Error) -> ApiError {
    if e.is_timeout() {
        api_err(504, format!("{who} took longer than 10 seconds to answer."))
    } else {
        api_err(502, format!("Could not reach {who}: {e}"))
    }
}

async fn duckduckgo(query: &str, count: usize) -> ApiResult<Vec<SearchResult>> {
    let url = Url::parse_with_params(DDG_URL, &[("q", query)]).map_err(|e| api_err(400, e.to_string()))?;
    let resp = client().get(url).header("Accept", "text/html").send().await.map_err(|e| send_error("DuckDuckGo", e))?;
    let status = resp.status().as_u16();
    let html = resp.text().await.map_err(|e| send_error("DuckDuckGo", e))?;
    if !(200..300).contains(&status) {
        return Err(api_err(502, format!("DuckDuckGo answered {status}. Try again in a minute, or add a Brave Search key in Settings.")));
    }
    let results = parse_duckduckgo(&html, count);
    // Its "are you a robot" page has no results either; a real empty search says "No results".
    if results.is_empty() && !html.contains("No results") && !html.contains("no-results") {
        return Err(api_err(
            503,
            "DuckDuckGo didn't return results (it may be limiting automated searches). Try again in a minute, or add a Brave Search key in Settings.",
        ));
    }
    Ok(results)
}

async fn brave(key: &str, query: &str, count: usize) -> ApiResult<Vec<SearchResult>> {
    let url = Url::parse_with_params(BRAVE_URL, &[("q", query), ("count", &count.to_string())]).map_err(|e| api_err(400, e.to_string()))?;
    let resp = client()
        .get(url)
        .header("Accept", "application/json")
        .header("X-Subscription-Token", key)
        .send()
        .await
        .map_err(|e| send_error("Brave Search", e))?;
    let status = resp.status().as_u16();
    let body = resp.text().await.map_err(|e| send_error("Brave Search", e))?;
    if !(200..300).contains(&status) {
        let message = match status {
            401 | 403 | 422 => "Brave Search didn't accept the key. Check it in Settings > Tools.".to_string(),
            429 => "Brave Search's rate limit was reached. Try again in a moment.".to_string(),
            _ => format!("Brave Search answered {status}."),
        };
        return Err(api_err(status, message));
    }
    let data: Value = serde_json::from_str(&body).map_err(|_| api_err(502, "Brave Search sent something that isn't a result list."))?;
    Ok(parse_brave(&data, count))
}

/* ------------------------------------------------------------- parsing --- */

/// Text of an HTML fragment: tags dropped, entities decoded, whitespace collapsed to one line.
fn fragment_text(html: &str) -> String {
    let (_, text) = web::html_to_text(html);
    text.split_whitespace().collect::<Vec<_>>().join(" ")
}

fn clip(text: String, max: usize) -> String {
    match text.char_indices().nth(max) {
        Some((cut, _)) => format!("{}…", text[..cut].trim_end()),
        None => text,
    }
}

/// The destination of a DuckDuckGo result link: its `uddg=` parameter for a redirect link
/// (`//duckduckgo.com/l/?uddg=https%3A%2F%2Fexample.com&rut=…`), otherwise the address itself.
/// Only http(s) addresses outside DuckDuckGo come back (ads point at duckduckgo.com/y.js).
pub fn decode_ddg_url(href: &str) -> Option<String> {
    let href = href.trim().replace("&amp;", "&");
    let absolute = if href.starts_with("//") {
        format!("https:{href}")
    } else if href.starts_with('/') {
        format!("https://duckduckgo.com{href}")
    } else {
        href
    };
    let url = Url::parse(&absolute).ok()?;
    let target = match url.query_pairs().find(|(k, _)| k == "uddg") {
        Some((_, v)) => Url::parse(&v).ok()?,
        None => url,
    };
    let host = target.host_str()?.to_ascii_lowercase();
    if !matches!(target.scheme(), "http" | "https") || host == "duckduckgo.com" || host.ends_with(".duckduckgo.com") {
        return None;
    }
    Some(target.to_string())
}

/// The value of attribute `name` in a start tag (`tag` is the text from `<` to `>`).
fn attr(tag: &str, name: &str) -> Option<String> {
    let lower = tag.to_ascii_lowercase();
    let mut from = 0;
    while let Some(at) = lower[from..].find(name) {
        let start = from + at;
        from = start + name.len();
        let before_ok = start == 0 || lower.as_bytes()[start - 1].is_ascii_whitespace();
        let rest = lower[from..].trim_start();
        if !before_ok || !rest.starts_with('=') {
            continue;
        }
        let value_at = tag.len() - rest.len() + 1;
        let value = tag[value_at..].trim_start();
        return Some(match value.chars().next() {
            Some(q @ ('"' | '\'')) => value[1..].split(q).next().unwrap_or_default().to_string(),
            _ => value.split(|c: char| c.is_whitespace() || c == '>').next().unwrap_or_default().to_string(),
        });
    }
    None
}

/// The element that starts at `open` (an index of `<`): its start tag and its inner HTML, up to
/// the first closing tag of the same name.
fn element(html: &str, open: usize) -> Option<(&str, &str)> {
    let tag_end = open + html[open..].find('>')? + 1;
    let tag = &html[open..tag_end];
    let name: String = tag[1..].chars().take_while(|c| c.is_ascii_alphanumeric()).collect::<String>().to_ascii_lowercase();
    if name.is_empty() {
        return None;
    }
    let close = html[tag_end..].to_ascii_lowercase().find(&format!("</{name}"))?;
    Some((tag, &html[tag_end..tag_end + close]))
}

/// Where the start tag containing `at` begins.
fn tag_start(html: &str, at: usize) -> Option<usize> {
    html[..at].rfind('<')
}

/// Results from DuckDuckGo's HTML page, ads left out, at most `count`.
pub fn parse_duckduckgo(html: &str, count: usize) -> Vec<SearchResult> {
    const TITLE: &str = "result__a";
    const SNIPPET: &str = "result__snippet";
    let titles: Vec<usize> = html.match_indices(TITLE).map(|(i, _)| i).filter(|i| !html[i + TITLE.len()..].starts_with('_')).collect();
    let mut out: Vec<SearchResult> = Vec::new();
    for (n, &at) in titles.iter().enumerate() {
        if out.len() >= count {
            break;
        }
        let Some(open) = tag_start(html, at) else { continue };
        // The result block this link sits in: ads are marked on it.
        let block_start = html[..open].rfind("class=\"result ").or_else(|| html[..open].rfind("class=\"result results")).unwrap_or(0);
        if html[block_start..open].contains("result--ad") {
            continue;
        }
        let Some((tag, inner)) = element(html, open) else { continue };
        let Some(url) = attr(tag, "href").and_then(|h| decode_ddg_url(&h)) else { continue };
        let title = fragment_text(inner);
        if title.is_empty() || out.iter().any(|r| r.url == url) {
            continue;
        }
        // The snippet belongs to this result when it comes before the next result's title.
        let end = titles.get(n + 1).copied().unwrap_or(html.len());
        let snippet = html[at..end]
            .find(SNIPPET)
            .and_then(|s| tag_start(html, at + s))
            .and_then(|o| element(html, o))
            .map(|(_, inner)| clip(fragment_text(inner), MAX_SNIPPET))
            .unwrap_or_default();
        out.push(SearchResult { title, url, snippet });
    }
    out
}

/// Results from Brave's API (`web.results[]`); its descriptions carry `<strong>` around matches.
pub fn parse_brave(data: &Value, count: usize) -> Vec<SearchResult> {
    data["web"]["results"]
        .as_array()
        .into_iter()
        .flatten()
        .filter_map(|r| {
            let url = r["url"].as_str()?;
            let parsed = Url::parse(url).ok()?;
            if !matches!(parsed.scheme(), "http" | "https") {
                return None;
            }
            Some(SearchResult {
                title: fragment_text(r["title"].as_str().unwrap_or_default()),
                url: url.to_string(),
                snippet: clip(fragment_text(r["description"].as_str().unwrap_or_default()), MAX_SNIPPET),
            })
        })
        .take(count)
        .collect()
}

#[cfg(test)]
mod tests {
    use super::*;

    /// Written by hand after the shape of DuckDuckGo's HTML results page: an ad, three results
    /// (one with a snippet in a `div`, one without a snippet), entities and bold matches.
    const DDG_SAMPLE: &str = r#"<!DOCTYPE html>
<html><head><title>rust async - DuckDuckGo</title></head>
<body>
<div class="serp__results"><div id="links" class="results">
  <div class="result results_links results_links_deep result--ad ">
    <div class="links_main links_deep result__body">
      <h2 class="result__title"><a rel="nofollow" class="result__a" href="https://duckduckgo.com/y.js?ad_domain=shop.example&amp;ad_provider=bing">Buy <b>Rust</b> Mugs</a></h2>
      <a class="result__snippet" href="https://duckduckgo.com/y.js?ad_domain=shop.example">Great deals on mugs.</a>
    </div>
  </div>
  <div class="result results_links results_links_deep web-result ">
    <div class="links_main links_deep result__body">
      <h2 class="result__title">
        <a rel="nofollow" class="result__a" href="//duckduckgo.com/l/?uddg=https%3A%2F%2Frust%2Dlang.github.io%2Fasync%2Dbook%2F&amp;rut=4f2a">Asynchronous Programming in <b>Rust</b></a>
      </h2>
      <div class="result__extras"><div class="result__extras__url">
        <a class="result__url" href="//duckduckgo.com/l/?uddg=https%3A%2F%2Frust%2Dlang.github.io%2Fasync%2Dbook%2F&amp;rut=4f2a">rust-lang.github.io/async-book</a>
      </div></div>
      <a class="result__snippet" href="//duckduckgo.com/l/?uddg=https%3A%2F%2Frust%2Dlang.github.io%2Fasync%2Dbook%2F&amp;rut=4f2a">Getting started with <b>async</b>/.await &amp; futures &#8212; the &quot;book&quot;.</a>
    </div>
  </div>
  <div class="result results_links results_links_deep web-result ">
    <div class="links_main links_deep result__body">
      <h2 class="result__title"><a rel="nofollow" class="result__a" href="//duckduckgo.com/l/?uddg=https%3A%2F%2Fdocs.rs%2Ftokio%2Flatest%2Ftokio%2F%3Fsearch%3Dspawn%26x%3D1&amp;rut=99">tokio - Rust</a></h2>
      <div class="result__snippet">A runtime for writing   reliable, asynchronous
        applications.</div>
    </div>
  </div>
  <div class="result results_links results_links_deep web-result ">
    <div class="links_main links_deep result__body">
      <h2 class="result__title"><a class="result__a" rel="nofollow" href='https://example.org/plain?a=1&amp;b=2'>Plain link</a></h2>
    </div>
  </div>
  <div class="nav-link"><form action="/html/" method="post"><input type="submit" class="btn btn--alt" value="Next" /></form></div>
</div></div>
</body></html>"#;

    #[test]
    fn parses_duckduckgo_results() {
        let results = parse_duckduckgo(DDG_SAMPLE, 10);
        assert_eq!(
            results,
            vec![
                SearchResult {
                    title: "Asynchronous Programming in Rust".into(),
                    url: "https://rust-lang.github.io/async-book/".into(),
                    snippet: "Getting started with async/.await & futures — the \"book\".".into(),
                },
                SearchResult {
                    title: "tokio - Rust".into(),
                    url: "https://docs.rs/tokio/latest/tokio/?search=spawn&x=1".into(),
                    snippet: "A runtime for writing reliable, asynchronous applications.".into(),
                },
                SearchResult { title: "Plain link".into(), url: "https://example.org/plain?a=1&b=2".into(), snippet: String::new() },
            ]
        );
        // `count` caps them.
        assert_eq!(parse_duckduckgo(DDG_SAMPLE, 1).len(), 1);
        assert!(parse_duckduckgo("<html><body>No results.</body></html>", 5).is_empty());
    }

    #[test]
    fn decodes_redirect_urls() {
        assert_eq!(decode_ddg_url("//duckduckgo.com/l/?uddg=https%3A%2F%2Fexample.com%2Fa%20b%3Fq%3D1&amp;rut=x").as_deref(), Some("https://example.com/a%20b?q=1"));
        assert_eq!(decode_ddg_url("/l/?kh=-1&uddg=http%3A%2F%2Fexample.net%2F").as_deref(), Some("http://example.net/"));
        assert_eq!(decode_ddg_url("https://example.com/x").as_deref(), Some("https://example.com/x"));
        // Ads, DuckDuckGo's own pages and other schemes are dropped.
        assert_eq!(decode_ddg_url("https://duckduckgo.com/y.js?ad_domain=a.com"), None);
        assert_eq!(decode_ddg_url("//duckduckgo.com/l/?uddg=javascript%3Aalert(1)"), None);
        assert_eq!(decode_ddg_url("//duckduckgo.com/l/?uddg=not%20a%20url"), None);
        assert_eq!(decode_ddg_url(""), None);
    }

    #[test]
    fn reads_attributes() {
        assert_eq!(attr(r#"<a rel="nofollow" class="result__a" href="//x/?a=1&amp;b">"#, "href").as_deref(), Some("//x/?a=1&amp;b"));
        assert_eq!(attr("<a data-href='no' href='yes'>", "href").as_deref(), Some("yes"));
        assert_eq!(attr("<a href=bare class=x>", "href").as_deref(), Some("bare"));
        assert_eq!(attr("<a class=x>", "href"), None);
    }

    #[test]
    fn parses_brave_results() {
        let data = serde_json::json!({"web": {"results": [
            {"title": "The <strong>Rust</strong> Book", "url": "https://doc.rust-lang.org/book/", "description": "Learn <strong>Rust</strong> &amp; more."},
            {"title": "FTP", "url": "ftp://example.com", "description": "no"},
            {"title": "Third", "url": "https://example.com/3", "description": ""}
        ]}});
        let results = parse_brave(&data, 10);
        assert_eq!(results.len(), 2);
        assert_eq!(results[0], SearchResult { title: "The Rust Book".into(), url: "https://doc.rust-lang.org/book/".into(), snippet: "Learn Rust & more.".into() });
        assert_eq!(parse_brave(&data, 1).len(), 1);
        assert!(parse_brave(&serde_json::json!({}), 5).is_empty());
    }

    /// One real search. Run with `cargo test --lib -- --ignored live_duckduckgo --nocapture`.
    #[tokio::test]
    #[ignore = "needs the internet"]
    async fn live_duckduckgo() {
        let results = duckduckgo("rust programming language", 5).await.unwrap();
        println!("{results:#?}");
        assert!(!results.is_empty() && results.len() <= 5);
        assert!(results.iter().all(|r| r.url.starts_with("http") && !r.title.is_empty() && !r.url.contains("duckduckgo.com")));
    }

    #[test]
    fn clips_long_snippets() {
        assert_eq!(clip("abcdef".into(), 3), "abc…");
        assert_eq!(clip("abc".into(), 3), "abc");
    }
}

//! `fetch_url`: reads a public web page for the model, as `docs/CONTRACT-tools.md` (section 5) describes.
//!
//! Pages on the user's own network are refused at every hop: IP literals and `localhost` names
//! before connecting, hostnames in the DNS resolver (so a public name that points inward is
//! caught too), and redirects are followed by hand so each new address gets the same checks.

use std::{
    error::Error as StdError,
    fmt,
    net::{IpAddr, Ipv4Addr, SocketAddr},
    sync::OnceLock,
    time::Duration,
};

use encoding_rs::{Encoding, UTF_8};
use reqwest::{
    Url,
    dns::{Addrs, Name, Resolve, Resolving},
    header::{CONTENT_TYPE, LOCATION},
};
use serde::Serialize;

use crate::{ApiError, ApiResult, api_err};

const USER_AGENT: &str = "Altair/0.1 (AI chat app)";
const MAX_REDIRECTS: usize = 5;
const TOTAL_TIME: Duration = Duration::from_secs(20);
/// Bytes read from the body; the rest is left unread.
const MAX_BYTES: usize = 1024 * 1024;
/// Characters of text handed to the model.
const MAX_CHARS: usize = 40_000;

/// What the model gets back.
#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Page {
    pub url: String,
    pub final_url: String,
    pub status: u16,
    pub content_type: String,
    pub title: Option<String>,
    pub text: String,
    pub truncated: bool,
}

/* ----------------------------------------------------------- addresses --- */

/// Decides which addresses are refused. Always [`is_private`], except in tests.
pub type Classifier = fn(IpAddr) -> bool;

/// Addresses on the user's own network, or no real destination at all: loopback, private,
/// link-local, CGNAT, unspecified, multicast, broadcast and reserved (v4); loopback, unspecified,
/// unique-local, link-local, site-local, multicast and every IPv4-mapped address (v6). Other IPv6
/// forms that carry an IPv4 address (compatible, NAT64) are judged by that address.
pub fn is_private(ip: IpAddr) -> bool {
    match ip {
        IpAddr::V4(v4) => private_v4(v4),
        IpAddr::V6(v6) => {
            let s = v6.segments();
            // ::ffff:a.b.c.d, whatever it points at.
            if v6.to_ipv4_mapped().is_some() {
                return true;
            }
            // ::a.b.c.d (the old "compatible" form) and 64:ff9b::a.b.c.d (NAT64).
            if (s[..6] == [0; 6] && !v6.is_unspecified() && !v6.is_loopback()) || s[..6] == [0x64, 0xff9b, 0, 0, 0, 0] {
                let [a, b] = s[6].to_be_bytes();
                let [c, d] = s[7].to_be_bytes();
                return private_v4(Ipv4Addr::new(a, b, c, d));
            }
            v6.is_unspecified()
                || v6.is_loopback()
                || v6.is_multicast()
                || (s[0] & 0xfe00) == 0xfc00 // unique local fc00::/7
                || (s[0] & 0xffc0) == 0xfe80 // link-local fe80::/10
                || (s[0] & 0xffc0) == 0xfec0 // old site-local fec0::/10
        }
    }
}

fn private_v4(ip: Ipv4Addr) -> bool {
    let [a, b, ..] = ip.octets();
    ip.is_loopback()
        || ip.is_private()
        || ip.is_link_local()
        || ip.is_multicast()
        || a == 0 // "this network", 0.0.0.0 included
        || (a == 100 && (64..128).contains(&b)) // CGNAT 100.64/10
        || a >= 240 // reserved, the broadcast address included
}

/// `localhost` and anything under it, whatever DNS says.
fn is_local_name(host: &str) -> bool {
    let host = host.trim_end_matches('.').to_ascii_lowercase();
    host == "localhost" || host.ends_with(".localhost")
}

fn refused_error(host: &str) -> ApiError {
    api_err(403, format!("Altair doesn't read pages on your own network ({host})."))
}

/// Checks an address before anything is sent to it: http(s), no credentials, and no host on the
/// user's network (names are checked again after DNS, by [`Guarded`]).
fn check_url(url: &Url, refused: Classifier) -> ApiResult<()> {
    if !matches!(url.scheme(), "http" | "https") {
        return Err(api_err(400, "Only http and https pages can be read."));
    }
    if !url.username().is_empty() || url.password().is_some() {
        return Err(api_err(400, "Addresses with a user name or password are refused."));
    }
    let host = url.host_str().filter(|h| !h.is_empty()).ok_or_else(|| api_err(400, "That address has no host."))?;
    let ip = host.trim_start_matches('[').trim_end_matches(']').parse::<IpAddr>().ok();
    if is_local_name(host) || ip.is_some_and(refused) {
        return Err(refused_error(host));
    }
    Ok(())
}

/* ----------------------------------------------------------------- dns --- */

/// The resolver's refusal, found again in reqwest's error chain to give the 403.
#[derive(Debug)]
struct Refused(String);

impl fmt::Display for Refused {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        write!(f, "{} resolves to an address on your own network", self.0)
    }
}

impl StdError for Refused {}

/// Resolves `host` with the system resolver and refuses it if any of its addresses is refused:
/// a name that points both outward and inward could be switched between them.
async fn resolve_checked(host: String, refused: Classifier) -> Result<Vec<SocketAddr>, Box<dyn StdError + Send + Sync>> {
    let addrs: Vec<SocketAddr> = tokio::net::lookup_host((host.as_str(), 0)).await?.collect();
    if addrs.iter().any(|a| refused(a.ip())) {
        return Err(Box::new(Refused(host)));
    }
    Ok(addrs)
}

/// reqwest's DNS resolver for page fetches.
struct Guarded(Classifier);

impl Resolve for Guarded {
    fn resolve(&self, name: Name) -> Resolving {
        let (host, refused) = (name.as_str().to_string(), self.0);
        Box::pin(async move {
            let addrs = resolve_checked(host, refused).await?;
            Ok(Box::new(addrs.into_iter()) as Addrs)
        })
    }
}

/* ---------------------------------------------------------------- fetch --- */

/// No redirects (followed by hand), no proxy (it would resolve names itself), no cookies
/// (reqwest keeps none without its `cookies` feature) and no auth.
fn client(refused: Classifier) -> reqwest::Client {
    reqwest::Client::builder()
        .user_agent(USER_AGENT)
        .redirect(reqwest::redirect::Policy::none())
        .no_proxy()
        .dns_resolver(Guarded(refused))
        .connect_timeout(Duration::from_secs(10))
        .build()
        .expect("fetch client")
}

/// The `fetch_url` command's work, always with [`is_private`].
pub async fn fetch(url: &str) -> ApiResult<Page> {
    static CLIENT: OnceLock<reqwest::Client> = OnceLock::new();
    fetch_with(CLIENT.get_or_init(|| client(is_private)), url, is_private).await
}

/// Reads `url` with `client`, which must have been built with the same `refused`.
async fn fetch_with(client: &reqwest::Client, url: &str, refused: Classifier) -> ApiResult<Page> {
    match tokio::time::timeout(TOTAL_TIME, read(client, url.trim(), refused)).await {
        Ok(result) => result,
        Err(_) => Err(api_err(504, "The page took longer than 20 seconds.")),
    }
}

/// A failed request: the resolver's refusal as a 403, anything else as unreachable.
fn send_error(url: &Url, e: reqwest::Error) -> ApiError {
    let mut source: Option<&(dyn StdError + 'static)> = Some(&e);
    while let Some(err) = source {
        if let Some(Refused(host)) = err.downcast_ref::<Refused>() {
            return refused_error(host);
        }
        source = err.source();
    }
    let host = url.host_str().unwrap_or_default();
    if e.is_timeout() {
        api_err(504, format!("{host} took too long to answer."))
    } else {
        api_err(502, format!("Could not reach {host}: {e}"))
    }
}

async fn read(client: &reqwest::Client, url: &str, refused: Classifier) -> ApiResult<Page> {
    let mut current = Url::parse(url).map_err(|_| api_err(400, "That isn't a valid web address."))?;
    let mut redirects = 0;
    let mut resp = loop {
        check_url(&current, refused)?;
        let resp = client.get(current.clone()).send().await.map_err(|e| send_error(&current, e))?;
        if !resp.status().is_redirection() {
            break resp;
        }
        let location = resp.headers().get(LOCATION).ok_or_else(|| api_err(502, "The page redirected without saying where."))?;
        if redirects == MAX_REDIRECTS {
            return Err(api_err(502, format!("The page redirected more than {MAX_REDIRECTS} times.")));
        }
        redirects += 1;
        current = location
            .to_str()
            .ok()
            .and_then(|l| current.join(l).ok())
            .ok_or_else(|| api_err(502, "The page redirected to an invalid address."))?;
    };

    let status = resp.status();
    if status.is_client_error() || status.is_server_error() {
        let message = match status.canonical_reason() {
            Some(reason) => format!("The page answered {} {reason}.", status.as_u16()),
            None => format!("The page answered {}.", status.as_u16()),
        };
        return Err(api_err(status.as_u16(), message));
    }
    let header = resp.headers().get(CONTENT_TYPE).and_then(|v| v.to_str().ok()).unwrap_or_default();
    let (mime, charset) = parse_content_type(header);
    if !is_text(&mime) {
        let shown = if mime.is_empty() { "no content type" } else { &mime };
        return Err(api_err(415, format!("Not a text page ({shown}).")));
    }

    // Up to MAX_BYTES; dropping the response then closes the connection.
    let mut bytes = Vec::new();
    let mut truncated = false;
    while let Some(chunk) = resp.chunk().await.map_err(|e| send_error(&current, e))? {
        let room = MAX_BYTES - bytes.len();
        if chunk.len() > room {
            bytes.extend_from_slice(&chunk[..room]);
            truncated = true;
            break;
        }
        bytes.extend_from_slice(&chunk);
    }

    let html = mime == "text/html" || mime == "application/xhtml+xml";
    let decoded = decode(&bytes, charset.as_deref(), html);
    let (title, mut text) = if html { html_to_text(&decoded) } else { (None, decoded) };
    if let Some((cut, _)) = text.char_indices().nth(MAX_CHARS) {
        text.truncate(cut);
        truncated = true;
    }
    Ok(Page {
        url: url.to_string(),
        final_url: current.to_string(),
        status: status.as_u16(),
        content_type: mime,
        title,
        text,
        truncated,
    })
}

/* -------------------------------------------------------------- content --- */

/// `text/HTML; charset="UTF-8"` → (`text/html`, `Some("UTF-8")`).
fn parse_content_type(header: &str) -> (String, Option<String>) {
    let mut parts = header.split(';');
    let mime = parts.next().unwrap_or_default().trim().to_ascii_lowercase();
    let charset = parts.find_map(|p| {
        let (key, value) = p.split_once('=')?;
        let value = value.trim().trim_matches('"').trim_matches('\'');
        (key.trim().eq_ignore_ascii_case("charset") && !value.is_empty()).then(|| value.to_string())
    });
    (mime, charset)
}

fn is_text(mime: &str) -> bool {
    mime.starts_with("text/")
        || matches!(mime, "application/json" | "application/xml" | "application/xhtml+xml")
        || mime.ends_with("+json")
        || mime.ends_with("+xml")
}

/// The charset of `<meta charset>` or `<meta http-equiv … content="…; charset=…">`, near the top of the page.
fn meta_charset(bytes: &[u8]) -> Option<String> {
    let head = String::from_utf8_lossy(&bytes[..bytes.len().min(4096)]).to_ascii_lowercase();
    let mut rest = head.as_str();
    while let Some(start) = rest.find("<meta") {
        let tag = &rest[start..];
        let tag = &tag[..tag.find('>').unwrap_or(tag.len())];
        if let Some(at) = tag.find("charset=") {
            let value = tag[at + 8..].trim_start_matches(['"', '\'', ' ']);
            let end = value.find(|c: char| matches!(c, '"' | '\'' | ';' | '/' | '>') || c.is_whitespace()).unwrap_or(value.len());
            if end > 0 {
                return Some(value[..end].to_string());
            }
        }
        rest = &rest[start + 5..];
    }
    None
}

/// Text in the header's charset, else the page's `<meta charset>`, else UTF-8 (lossy).
/// A byte order mark wins over both, as in browsers.
fn decode(bytes: &[u8], header_charset: Option<&str>, html: bool) -> String {
    let label = header_charset.map(str::to_string).or_else(|| if html { meta_charset(bytes) } else { None });
    let encoding = label.and_then(|l| Encoding::for_label(l.trim().as_bytes())).unwrap_or(UTF_8);
    encoding.decode(bytes).0.into_owned()
}

/// Elements dropped with everything in them. `title` goes too: it's returned on its own.
const DROPPED: &[&str] = &["script", "style", "noscript", "svg", "template", "iframe", "head", "title"];
/// Elements whose closing tag ends a line.
const BLOCKS: &[&str] = &[
    "p", "div", "section", "article", "header", "footer", "li", "tr", "h1", "h2", "h3", "h4", "h5", "h6", "pre", "blockquote", "table",
    "ul", "ol",
];

/// The index just past the `>` that ends the tag starting at `start` (quoted attribute values may hold `>`).
fn tag_end(lower: &str, start: usize) -> usize {
    let bytes = lower.as_bytes();
    let mut quote: Option<u8> = None;
    let mut last = 0u8;
    for (i, &b) in bytes.iter().enumerate().skip(start + 1) {
        match quote {
            Some(q) if b == q => quote = None,
            Some(_) => {}
            None if (b == b'"' || b == b'\'') && last == b'=' => quote = Some(b),
            None if b == b'>' => return i + 1,
            None => {}
        }
        if !b.is_ascii_whitespace() {
            last = b;
        }
    }
    bytes.len()
}

/// The index just past `</name…>`, searching from `from`.
fn closing_end(lower: &str, from: usize, name: &str) -> Option<usize> {
    let needle = format!("</{name}");
    let mut at = from;
    while let Some(found) = lower[at..].find(&needle) {
        let start = at + found;
        let after = start + needle.len();
        if !lower.as_bytes().get(after).is_some_and(u8::is_ascii_alphanumeric) {
            return Some(tag_end(lower, start));
        }
        at = after;
    }
    None
}

/// The page's `<title>` and its text, by the contract's rules.
pub fn html_to_text(html: &str) -> (Option<String>, String) {
    // ASCII lowercasing keeps every byte offset: `lower` is searched, `html` supplies the text.
    let lower = html.to_ascii_lowercase();
    let title = lower.find("<title").and_then(|start| {
        let open = tag_end(&lower, start);
        let close = lower[open..].find("</title").map_or(lower.len(), |p| open + p);
        let title = tidy_line(&decode_entities(&html[open..close]));
        (!title.is_empty()).then_some(title)
    });

    let mut out = String::with_capacity(html.len() / 2);
    let mut i = 0;
    while i < html.len() {
        let Some(found) = lower[i..].find('<') else {
            out.push_str(&html[i..]);
            break;
        };
        out.push_str(&html[i..i + found]);
        i += found;
        if lower[i..].starts_with("<!--") {
            i = lower[i + 4..].find("-->").map_or(html.len(), |p| i + 4 + p + 3);
            continue;
        }
        let closing = lower[i + 1..].starts_with('/');
        let name_start = i + 1 + usize::from(closing);
        let name_len = lower[name_start..].bytes().take_while(u8::is_ascii_alphanumeric).count();
        let name = &lower[name_start..name_start + name_len];
        if name.is_empty() {
            // `<!doctype …>`, `<?xml …?>` and `</ …>` are tags; any other `<` is text.
            if matches!(lower.as_bytes().get(i + 1), Some(b'!' | b'?' | b'/')) {
                i = tag_end(&lower, i);
            } else {
                out.push('<');
                i += 1;
            }
            continue;
        }
        let end = tag_end(&lower, i);
        if !closing && DROPPED.contains(&name) {
            i = if lower[..end].ends_with("/>") {
                end
            } else {
                match closing_end(&lower, end, name) {
                    Some(after) => after,
                    // An unclosed `<head>` or `<title>` would take the whole page with it.
                    None if name == "head" || name == "title" => end,
                    None => html.len(),
                }
            };
            continue;
        }
        i = end;
        if name == "br" {
            out.push('\n');
        } else if name == "li" && !closing {
            // A new item starts a line, even when the previous one wasn't closed.
            if !out.is_empty() && !out.trim_end_matches([' ', '\t']).ends_with('\n') {
                out.push('\n');
            }
            out.push_str("- ");
        } else if closing && BLOCKS.contains(&name) {
            out.push('\n');
        }
    }
    (title, tidy(&decode_entities(&out)))
}

/// One line, runs of whitespace collapsed to one space, trimmed.
fn tidy_line(line: &str) -> String {
    line.split([' ', '\t', '\n', '\r']).filter(|w| !w.is_empty()).collect::<Vec<_>>().join(" ")
}

/// Each line tidied, and at most one empty line in a row (3 or more newlines become 2).
fn tidy(text: &str) -> String {
    let mut out = String::with_capacity(text.len());
    let mut blank = false;
    for line in text.split('\n').map(tidy_line) {
        if line.is_empty() {
            blank = !out.is_empty();
            continue;
        }
        if !out.is_empty() {
            out.push_str(if blank { "\n\n" } else { "\n" });
        }
        out.push_str(&line);
        blank = false;
    }
    out
}

fn named_entity(name: &str) -> Option<char> {
    Some(match name {
        "amp" => '&',
        "lt" => '<',
        "gt" => '>',
        "quot" => '"',
        "apos" => '\'',
        "nbsp" => ' ',
        "mdash" => '—',
        "ndash" => '–',
        "hellip" => '…',
        "copy" => '©',
        "reg" => '®',
        "trade" => '™',
        "laquo" => '«',
        "raquo" => '»',
        "rsquo" => '’',
        "lsquo" => '‘',
        "rdquo" => '”',
        "ldquo" => '“',
        "bull" => '•',
        "middot" => '·',
        "euro" => '€',
        "pound" => '£',
        "deg" => '°',
        "times" => '×',
        _ => return None,
    })
}

/// `&amp;`, `&#233;`, `&#xe9;` and the like; anything unknown stays as written.
fn decode_entities(text: &str) -> String {
    let mut out = String::with_capacity(text.len());
    let mut rest = text;
    while let Some(at) = rest.find('&') {
        out.push_str(&rest[..at]);
        rest = &rest[at..];
        let entity = rest.bytes().take(12).position(|b| b == b';').and_then(|semi| {
            let body = &rest[1..semi];
            let ch = match body.strip_prefix('#') {
                Some(num) => {
                    let n = match num.strip_prefix(['x', 'X']) {
                        Some(hex) => u32::from_str_radix(hex, 16).ok(),
                        None => num.parse().ok(),
                    };
                    n.and_then(char::from_u32).filter(|c| *c != '\0')?
                }
                None => named_entity(body)?,
            };
            Some((ch, semi + 1))
        });
        match entity {
            Some((ch, len)) => {
                out.push(ch);
                rest = &rest[len..];
            }
            None => {
                out.push('&');
                rest = &rest[1..];
            }
        }
    }
    out.push_str(rest);
    out
}

#[cfg(test)]
mod tests {
    use tokio::{
        io::{AsyncReadExt, AsyncWriteExt},
        net::TcpListener,
    };

    use super::*;

    fn ip(s: &str) -> IpAddr {
        s.parse().unwrap()
    }

    #[test]
    fn classifies_addresses() {
        for a in [
            "127.0.0.1", "127.8.9.10", "10.1.2.3", "172.16.0.1", "172.31.255.255", "192.168.1.1", "169.254.169.254", "100.64.0.1",
            "100.127.255.255", "0.0.0.0", "0.1.2.3", "224.0.0.1", "255.255.255.255", "240.0.0.1",
        ] {
            assert!(is_private(ip(a)), "{a}");
        }
        for a in ["1.1.1.1", "8.8.8.8", "93.184.215.14", "100.63.255.255", "100.128.0.1", "172.32.0.1", "192.169.0.1", "223.255.255.255"] {
            assert!(!is_private(ip(a)), "{a}");
        }
        for a in [
            "::", "::1", "fc00::1", "fd12:3456::1", "fe80::1", "febf::1", "fec0::1", "ff02::1", "::ffff:127.0.0.1", "::ffff:8.8.8.8",
            "::ffff:10.0.0.1", "::127.0.0.1", "::10.0.0.1", "64:ff9b::7f00:1", "64:ff9b::192.168.0.1",
        ] {
            assert!(is_private(ip(a)), "{a}");
        }
        for a in ["2606:4700:4700::1111", "2001:4860:4860::8888", "64:ff9b::808:808", "::8.8.8.8", "fe00::1"] {
            assert!(!is_private(ip(a)), "{a}");
        }
    }

    #[test]
    fn checks_urls_before_sending() {
        let check = |u: &str| check_url(&Url::parse(u).unwrap(), is_private).map_err(|e| (e.status, e.message));
        assert!(check("https://example.com/a?b").is_ok());
        assert!(check("http://93.184.215.14/").is_ok());
        assert_eq!(check("http://127.0.0.1:5199/").unwrap_err(), (403, "Altair doesn't read pages on your own network (127.0.0.1).".into()));
        assert_eq!(check("http://localhost/").unwrap_err().0, 403);
        assert_eq!(check("http://LocalHost./").unwrap_err().0, 403);
        assert_eq!(check("http://app.localhost:3000/").unwrap_err().0, 403);
        assert_eq!(check("http://[::1]/").unwrap_err(), (403, "Altair doesn't read pages on your own network ([::1]).".into()));
        assert_eq!(check("http://[::ffff:7f00:1]/").unwrap_err().0, 403);
        // Odd IPv4 spellings are normalised by the URL parser first.
        assert_eq!(check("http://2130706433/").unwrap_err().0, 403);
        assert_eq!(check("http://0x7f.1/").unwrap_err().0, 403);
        assert_eq!(check("http://10.0.0.1/").unwrap_err().0, 403);
        assert_eq!(check("ftp://example.com/").unwrap_err().0, 400);
        assert_eq!(check("file:///C:/Windows/win.ini").unwrap_err().0, 400);
        assert_eq!(check("https://user:pw@example.com/").unwrap_err().0, 400);
        assert_eq!(check("https://user@example.com/").unwrap_err().0, 400);
    }

    #[test]
    fn turns_html_into_text() {
        let html = r#"<!DOCTYPE html><html><head><meta charset="utf-8"><title> Caf&eacute; &amp; Bar &mdash; Home </title>
            <style>p { color: red }</style><script>var x = "<p>no</p>";</script></head>
            <body><!-- a comment <p>hidden</p> -->
            <noscript>Enable JS</noscript><svg><text>logo</text></svg><template><p>tpl</p></template><iframe src="x">frame</iframe>
            <h1>Hello,&nbsp;  world</h1><p>First	 line<br>second line</p>
            <ul><li>One</li><li>Two<li>Three</ul>
            <p a=">" title='x > y'>5 &lt; 6 &#38; 7 &#x3e; 3 &unknown; &copy;&trade; &ldquo;q&rdquo;</p>
            <div>a < b</div><table><tr><td>x</td><td>y</td></tr></table>



            <pre>end</pre></body></html>"#;
        let (title, text) = html_to_text(html);
        // `&eacute;` isn't in the list, so it stays as written.
        assert_eq!(title.as_deref(), Some("Caf&eacute; & Bar — Home"));
        assert_eq!(
            text,
            "Hello, world\nFirst line\nsecond line\n\n- One\n- Two\n- Three\n\n5 < 6 & 7 > 3 &unknown; ©™ “q”\n\na < b\nxy\n\nend"
        );
        assert_eq!(html_to_text("<p>No title</p>").0, None);
        // An unclosed script drops the rest; an unclosed head doesn't.
        assert_eq!(html_to_text("<head><p>Body</p>").1, "Body");
        assert_eq!(html_to_text("before<script>alert(1)").1, "before");
        assert_eq!(html_to_text("<svg/><p>after</p>").1, "after");
    }

    #[test]
    fn decodes_charsets() {
        // "Café" in windows-1252.
        let latin = b"<p>Caf\xe9</p>";
        assert_eq!(decode(latin, Some("windows-1252"), true), "<p>Café</p>");
        assert_eq!(decode(b"<meta charset=\"ISO-8859-1\"><p>Caf\xe9</p>", None, true), "<meta charset=\"ISO-8859-1\"><p>Café</p>");
        let http_equiv = b"<meta http-equiv=\"Content-Type\" content=\"text/html; charset=windows-1252\">\xe9";
        assert!(decode(http_equiv, None, true).ends_with('é'));
        // The header wins over the page; no charset at all means lossy UTF-8.
        assert_eq!(decode("<meta charset=latin1>é".as_bytes(), Some("utf-8"), true), "<meta charset=latin1>é");
        assert_eq!(decode(latin, None, true), "<p>Caf\u{fffd}</p>");
        // `<meta>` only counts for HTML.
        assert_eq!(decode(b"<meta charset=latin1>\xe9", None, false), "<meta charset=latin1>\u{fffd}");
        assert_eq!(parse_content_type("Text/HTML; Charset=\"Shift_JIS\""), ("text/html".into(), Some("Shift_JIS".into())));
        for mime in ["text/plain", "text/csv", "application/json", "application/xml", "application/ld+json", "image/svg+xml"] {
            assert!(is_text(mime), "{mime}");
        }
        for mime in ["image/png", "application/pdf", "application/octet-stream", ""] {
            assert!(!is_text(mime), "{mime}");
        }
    }

    #[tokio::test]
    async fn resolver_refuses_names_that_point_inward() {
        let err = resolve_checked("localhost".into(), is_private).await.unwrap_err();
        assert!(err.downcast_ref::<Refused>().is_some(), "{err}");

        // A name that passes the URL check but resolves inward is refused after DNS, as a 403.
        // This PC's own name resolves to its own addresses; here every address counts as private.
        let Ok(name) = std::env::var("COMPUTERNAME") else { return };
        let err = fetch_with(&client(|_| true), &format!("http://{name}/"), |_| true).await.unwrap_err();
        assert_eq!(err.status, 403, "{}", err.message);
        assert!(err.message.to_lowercase().contains(&name.to_lowercase()), "{}", err.message);
    }

    /// A tiny HTTP server on 127.0.0.1 with canned answers by path.
    async fn serve() -> u16 {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let port = listener.local_addr().unwrap().port();
        tokio::spawn(async move {
            loop {
                let Ok((mut socket, _)) = listener.accept().await else { return };
                tokio::spawn(async move {
                    let mut request = Vec::new();
                    let mut buf = [0u8; 1024];
                    while !request.windows(4).any(|w| w == b"\r\n\r\n") {
                        match socket.read(&mut buf).await {
                            Ok(0) | Err(_) => return,
                            Ok(n) => request.extend_from_slice(&buf[..n]),
                        }
                    }
                    let request = String::from_utf8_lossy(&request).to_string();
                    let path = request.split(' ').nth(1).unwrap_or("/").to_string();
                    let head = |status: &str, headers: &str| format!("HTTP/1.1 {status}\r\n{headers}Connection: close\r\n\r\n").into_bytes();
                    let ok = |content_type: &str, body: &[u8]| [head("200 OK", &format!("Content-Type: {content_type}\r\n")), body.to_vec()].concat();
                    let redirect = |to: String| head("302 Found", &format!("Location: {to}\r\n"));
                    let reply = match path.as_str() {
                        "/page" => ok("text/html; charset=windows-1252", b"<title>Caf\xe9</title><p>Hello <b>there</b></p>"),
                        "/echo" => ok("text/plain", request.as_bytes()),
                        "/json" => ok("application/json", "{\"a\": \"<b>é</b>\"}".as_bytes()),
                        "/relative" => redirect("/page".into()),
                        "/to-private" => redirect(format!("http://127.0.0.2:{port}/page")),
                        "/to-localhost" => redirect(format!("http://localhost:{port}/page")),
                        "/to-mapped" => redirect(format!("http://[::ffff:127.0.0.1]:{port}/page")),
                        "/to-file" => redirect("file:///C:/Windows/win.ini".into()),
                        p if p.starts_with("/hop/") => match p[5..].parse::<u32>().unwrap_or(0) {
                            0 => redirect("/page".into()),
                            n => redirect(format!("/hop/{}", n - 1)),
                        },
                        "/image" => ok("image/png", b"\x89PNG"),
                        "/gone" => head("404 Not Found", ""),
                        "/broken" => head("503 Service Unavailable", ""),
                        "/long" => ok("text/plain", &vec![b'a'; 3 * MAX_CHARS]),
                        // A comment that closes only past the 1 MB cap: read in full, the page
                        // would end with "end".
                        "/big" => {
                            let mut body = b"<p>start</p><!--".to_vec();
                            body.extend(std::iter::repeat_n(b'x', 2 * MAX_BYTES));
                            body.extend_from_slice(b"--><p>end</p>");
                            ok("text/html", &body)
                        }
                        _ => head("500 Internal Server Error", ""),
                    };
                    let _ = socket.write_all(&reply).await;
                    let _ = socket.shutdown().await;
                });
            }
        });
        port
    }

    /// The test server counts as public; the rest of the network doesn't.
    fn test_classifier(ip: IpAddr) -> bool {
        ip != IpAddr::V4(Ipv4Addr::LOCALHOST) && is_private(ip)
    }

    #[tokio::test]
    async fn fetches_and_refuses() {
        let port = serve().await;
        let client = client(test_classifier);
        let get = |path: &str| {
            let (client, url) = (client.clone(), format!("http://127.0.0.1:{port}{path}"));
            async move { fetch_with(&client, &url, test_classifier).await }
        };

        let page = get("/relative").await.unwrap();
        assert_eq!(page.url, format!("http://127.0.0.1:{port}/relative"));
        assert_eq!(page.final_url, format!("http://127.0.0.1:{port}/page"));
        assert_eq!((page.status, page.content_type.as_str(), page.title.as_deref()), (200, "text/html", Some("Café")));
        assert_eq!((page.text.as_str(), page.truncated), ("Hello there", false));
        assert_eq!(get("/hop/4").await.unwrap().text, "Hello there"); // 5 redirects

        // What goes out: the User-Agent, and nothing that identifies the user.
        let echo = get("/echo").await.unwrap().text.to_lowercase();
        assert!(echo.starts_with("get /echo http/1.1"), "{echo}");
        assert!(echo.contains("user-agent: altair/0.1 (ai chat app)"));
        assert!(!echo.contains("cookie") && !echo.contains("authorization") && !echo.contains("referer"));

        // Other text types come back as they are.
        let json = get("/json").await.unwrap();
        assert_eq!((json.text.as_str(), json.title), ("{\"a\": \"<b>é</b>\"}", None));

        // A public page that redirects inward is refused at that hop.
        let err = get("/to-private").await.unwrap_err();
        assert_eq!((err.status, err.message.as_str()), (403, "Altair doesn't read pages on your own network (127.0.0.2)."));
        assert_eq!(get("/to-localhost").await.unwrap_err().status, 403);
        assert_eq!(get("/to-mapped").await.unwrap_err().status, 403);
        assert_eq!(get("/to-file").await.unwrap_err().status, 400);
        let err = get("/hop/5").await.unwrap_err();
        assert_eq!((err.status, err.message.as_str()), (502, "The page redirected more than 5 times."));

        let err = get("/gone").await.unwrap_err();
        assert_eq!((err.status, err.message.as_str()), (404, "The page answered 404 Not Found."));
        assert_eq!(get("/broken").await.unwrap_err().message, "The page answered 503 Service Unavailable.");
        let err = get("/image").await.unwrap_err();
        assert_eq!((err.status, err.message.as_str()), (415, "Not a text page (image/png)."));

        // At most 1 MB is read: the comment never closes, so "end" is never seen.
        let big = get("/big").await.unwrap();
        assert_eq!((big.text.as_str(), big.truncated), ("start", true));
        // The text is capped at 40 000 characters.
        let long = get("/long").await.unwrap();
        assert_eq!((long.text.len(), long.truncated), (MAX_CHARS, true));

        // The real rules refuse the test server itself.
        let err = fetch(&format!("http://127.0.0.1:{port}/page")).await.unwrap_err();
        assert_eq!(err.status, 403);
    }

    /// The real thing, against a public page. Run with `cargo test --lib -- --ignored live_fetch`.
    #[tokio::test]
    #[ignore = "needs the internet"]
    async fn live_fetch() {
        let page = fetch("https://example.com").await.unwrap();
        assert_eq!((page.status, page.content_type.as_str()), (200, "text/html"));
        assert!(page.title.is_some() && !page.text.is_empty(), "{page:?}");
        for url in ["http://127.0.0.1:5199/", "http://localhost/"] {
            assert_eq!(fetch(url).await.unwrap_err().status, 403, "{url}");
        }
    }
}

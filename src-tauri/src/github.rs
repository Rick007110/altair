//! The GitHub connection (Settings > Workspace) and creating a repository.
//!
//! There are two ways in:
//! - a sign-in that is already on this PC (Git Credential Manager or GitHub's own command line
//!   tool). Git uses it by itself; Altair only looks whether one is there and whose it is.
//! - a personal access token the user pastes. It is checked with GitHub, kept in Windows
//!   Credential Manager and never sent to the webview.
//!
//! How git gets the token is in `git_sync.rs` (`Auth`).
//!
//! GitHub's device sign-in ("enter this code on github.com") needs an OAuth app that the owner of
//! Altair registers. It would end in the same place: get an access token from GitHub, then hand it
//! to `keep`, which checks and stores it. Nothing else has to change.

use std::{
    path::PathBuf,
    sync::{Mutex, OnceLock},
    time::{Duration, Instant},
};

use reqwest::{Method, RequestBuilder, Response, Url};
use serde::Serialize;
use serde_json::{Value, json};
use tauri::State;

use crate::{
    ApiError, ApiResult, api_err,
    git::{self, Extra, QUICK, args},
    git_sync::{self, Auth, coded},
    workspace::{self, Workspaces},
};

const VAULT_USER: &str = "github";
const TIMEOUT: Duration = Duration::from_secs(20);
/// How long a look at the PC's own sign-in stays good.
const SIGNIN_CACHE: Duration = Duration::from_secs(60);

/* --------------------------------------------------------------- hosts --- */

/// GitHub's two addresses. The token goes to these and nowhere else.
#[derive(Clone, Debug)]
pub(crate) struct Hosts {
    pub api: String,
    pub web: String,
}

/// Debug builds can point at a mock server; release builds always talk to GitHub.
fn mock(_var: &str) -> Option<String> {
    #[cfg(debug_assertions)]
    return std::env::var(_var).ok().filter(|v| v.starts_with("http://127.0.0.1:"));
    #[cfg(not(debug_assertions))]
    None
}

pub(crate) fn hosts() -> Hosts {
    Hosts {
        api: mock("ALTAIR_GITHUB_API").unwrap_or_else(|| "https://api.github.com".into()),
        web: mock("ALTAIR_GITHUB_WEB").unwrap_or_else(|| "https://github.com".into()),
    }
}

/* --------------------------------------------------------------- token --- */

fn vault() -> Option<keyring_core::Entry> {
    // A mocked GitHub has its own entry, so a test can't touch the real one.
    let service = if mock("ALTAIR_GITHUB_API").is_some() { "Altair (GitHub token, test)" } else { "Altair (GitHub token)" };
    keyring_core::Entry::new(service, VAULT_USER).ok()
}

/// The token, read from Credential Manager once (`Some(None)`: looked, there is none).
fn cached() -> &'static Mutex<Option<Option<String>>> {
    static TOKEN: OnceLock<Mutex<Option<Option<String>>>> = OnceLock::new();
    TOKEN.get_or_init(|| Mutex::new(None))
}

/// For Rust only: no command returns it.
pub(crate) fn token() -> Option<String> {
    let mut cache = cached().lock().unwrap();
    cache
        .get_or_insert_with(|| vault().and_then(|e| e.get_password().ok()).map(|k| k.trim().to_string()).filter(|k| !k.is_empty()))
        .clone()
}

fn check_token(token: &str) -> ApiResult<String> {
    let t = token.trim();
    if t.is_empty() {
        return Err(api_err(400, "Paste a token first."));
    }
    // It goes into a header and to git's credential protocol, where a line break would add a field.
    if t.len() > 1000 || !t.chars().all(|c| c.is_ascii_alphanumeric() || "_-.".contains(c)) {
        return Err(api_err(400, "This doesn't look like a GitHub token. Copy it again: it starts with github_pat_ or ghp_."));
    }
    Ok(t.to_string())
}

/// Checks a token with GitHub and stores it. Any later way to sign in ends here too.
async fn keep(h: &Hosts, token: &str) -> ApiResult<Connection> {
    let token = check_token(token)?;
    let found = whoami(h, &token).await?;
    vault()
        .ok_or_else(|| api_err(500, "Windows Credential Manager is not available."))?
        .set_password(&token)
        .map_err(|e| api_err(500, format!("Could not save the token: {e}")))?;
    *cached().lock().unwrap() = Some(Some(token));
    Ok(found)
}

/* ----------------------------------------------------------------- api --- */

fn client() -> &'static reqwest::Client {
    static CLIENT: OnceLock<reqwest::Client> = OnceLock::new();
    CLIENT.get_or_init(|| {
        reqwest::Client::builder()
            .user_agent("Altair")
            .timeout(TIMEOUT)
            .connect_timeout(Duration::from_secs(10))
            // The token stays with the host it was meant for.
            .redirect(reqwest::redirect::Policy::none())
            .build()
            .expect("github client")
    })
}

fn request(h: &Hosts, method: Method, path: &str, token: &str) -> RequestBuilder {
    client()
        .request(method, format!("{}{path}", h.api))
        .bearer_auth(token)
        .header("Accept", "application/vnd.github+json")
        .header("X-GitHub-Api-Version", "2022-11-28")
}

async fn send(req: RequestBuilder) -> ApiResult<Response> {
    req.send().await.map_err(|e| {
        if e.is_timeout() {
            coded(504, "offline", "GitHub took too long to answer. Try again in a moment.")
        } else {
            coded(503, "offline", "Could not reach GitHub. Check your internet connection.")
        }
    })
}

fn header(resp: &Response, name: &str) -> Option<String> {
    resp.headers().get(name).and_then(|v| v.to_str().ok()).map(str::to_string)
}

/// A refusal from GitHub's API, in plain words.
fn refused(status: u16, rate_limited: bool, body: &str) -> ApiError {
    let said = serde_json::from_str::<Value>(body).ok();
    let message = said.as_ref().and_then(|v| v["message"].as_str()).unwrap_or_default();
    let detail = (!message.is_empty()).then(|| message.chars().take(300).collect::<String>());
    let e = match status {
        401 => coded(401, "auth", "GitHub didn't accept this token. It may have expired or been removed. Make a new one."),
        403 | 429 if rate_limited => coded(429, "limit", "GitHub is limiting requests for now. Try again in a few minutes."),
        403 | 404 => coded(403, "permission", "The GitHub sign-in isn't allowed to do this. Check the token's permissions."),
        500.. => coded(502, "offline", "GitHub has a problem right now. Try again later."),
        _ => coded(502, "github", format!("GitHub answered with an error ({status}).")),
    };
    ApiError { detail, ..e }
}

async fn read(resp: Response) -> ApiResult<Value> {
    let status = resp.status().as_u16();
    let limited = header(&resp, "x-ratelimit-remaining").as_deref() == Some("0") || header(&resp, "retry-after").is_some();
    let body = resp.text().await.unwrap_or_default();
    if !(200..300).contains(&status) {
        return Err(refused(status, limited, &body));
    }
    serde_json::from_str(&body).map_err(|_| api_err(502, "GitHub sent an answer Altair can't read."))
}

/* ------------------------------------------------------------- account --- */

#[derive(Debug, Clone, Serialize, PartialEq)]
pub struct Account {
    login: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    name: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    avatar: Option<String>,
}

/// One thing Altair needs a token for. `ok` is `None` when GitHub doesn't tell.
#[derive(Debug, Clone, Serialize, PartialEq)]
pub struct Ability {
    what: &'static str,
    ok: Option<bool>,
}

#[derive(Debug, Clone, Serialize)]
pub struct Connection {
    account: Account,
    /// "classic" or "fine-grained".
    kind: &'static str,
    can: Vec<Ability>,
    /// Classic scopes Altair has no use for.
    extra: Vec<String>,
    /// As GitHub writes it: `2026-03-01 12:00:00 UTC`.
    #[serde(skip_serializing_if = "Option::is_none")]
    expires: Option<String>,
}

const PUSH: &str = "Push and pull";
const CREATE: &str = "Create repositories";
const WORKFLOWS: &str = "Change GitHub Actions files";

/// What a token may do. Classic tokens list their scopes in a header; for fine-grained ones GitHub
/// has no way to ask.
fn abilities(scopes: Option<&str>) -> (&'static str, Vec<Ability>, Vec<String>) {
    let all = |ok| vec![Ability { what: PUSH, ok }, Ability { what: CREATE, ok }, Ability { what: WORKFLOWS, ok }];
    let Some(scopes) = scopes else { return ("fine-grained", all(None), Vec::new()) };
    let list: Vec<&str> = scopes.split(',').map(str::trim).filter(|s| !s.is_empty()).collect();
    let has = |s: &str| list.contains(&s);
    let can = if !has("repo") && has("public_repo") {
        vec![
            Ability { what: "Push and pull (public repositories only)", ok: Some(true) },
            Ability { what: "Create repositories (public only)", ok: Some(true) },
            Ability { what: WORKFLOWS, ok: Some(has("workflow")) },
        ]
    } else {
        let repo = Some(has("repo"));
        vec![Ability { what: PUSH, ok: repo }, Ability { what: CREATE, ok: repo }, Ability { what: WORKFLOWS, ok: Some(has("workflow")) }]
    };
    let useful = ["repo", "public_repo", "workflow", "read:user", "user:email"];
    let extra = list.iter().filter(|s| !useful.contains(s) && !s.starts_with("repo:")).map(|s| s.to_string()).collect();
    ("classic", can, extra)
}

async fn whoami(h: &Hosts, token: &str) -> ApiResult<Connection> {
    let resp = send(request(h, Method::GET, "/user", token)).await?;
    let scopes = header(&resp, "x-oauth-scopes");
    let expires = header(&resp, "github-authentication-token-expiration");
    let user = read(resp).await?;
    let text = |k: &str| user[k].as_str().map(str::trim).filter(|s| !s.is_empty()).map(str::to_string);
    let login = text("login").ok_or_else(|| api_err(502, "GitHub didn't say whose token this is."))?;
    let scopes = if token.starts_with("github_pat_") { None } else { Some(scopes.unwrap_or_default()) };
    let (kind, can, extra) = abilities(scopes.as_deref());
    // Shown as an image in the app, so only a web address.
    let avatar = text("avatar_url").filter(|u| u.starts_with("https://"));
    Ok(Connection { account: Account { login, name: text("name"), avatar }, kind, can, extra, expires })
}

/* ------------------------------------------------- sign-in on this PC --- */

/// A GitHub sign-in git already has on this PC.
#[derive(Debug, Clone, Serialize, PartialEq)]
pub struct SignIn {
    /// "gcm" (Git Credential Manager), "gh" (GitHub CLI) or "other".
    pub via: &'static str,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub account: Option<String>,
}

/// Who answers for github.com in git's settings, from the credential helper's value.
#[derive(Debug, PartialEq)]
enum Helper {
    Manager,
    /// The GitHub CLI, with the program git would start.
    Cli(String),
    Other,
}

fn helper_kind(value: &str) -> Option<Helper> {
    let v = value.trim();
    if v.is_empty() {
        return None;
    }
    if v.contains("auth git-credential") {
        let cmd = v.trim_start_matches('!').trim().split("auth git-credential").next().unwrap_or_default().trim();
        let exe = cmd.trim_matches(|c| c == '"' || c == '\'').replace("\\ ", " ");
        return Some(Helper::Cli(if exe.is_empty() { "gh".into() } else { exe }));
    }
    let last = v.rsplit(['/', '\\']).next().unwrap_or(v);
    Some(if last.starts_with("manager") || last.contains("credential-manager") { Helper::Manager } else { Helper::Other })
}

/// A GitHub user name: letters, digits and hyphens.
fn is_login(s: &str) -> bool {
    (1..=39).contains(&s.len()) && s.chars().all(|c| c.is_ascii_alphanumeric() || c == '-' || c == '_')
}

/// A folder outside every project, so only the user's own git settings count.
fn neutral() -> PathBuf {
    std::env::temp_dir()
}

async fn look_for_signin() -> Option<SignIn> {
    let home = neutral();
    let helper = git::git(&home, &args(&["config", "--get-urlmatch", "credential.helper", "https://github.com"]), QUICK).await.ok()??;
    match helper_kind(&helper.out)? {
        Helper::Manager => {
            // Lists account names; no password is read.
            let list = git::git(&home, &args(&["credential-manager", "github", "list"]), QUICK).await.ok()??;
            let account = list.out.lines().map(str::trim).find(|l| is_login(l))?.to_string();
            Some(SignIn { via: "gcm", account: Some(account) })
        }
        Helper::Cli(exe) => {
            let mut cmd = tokio::process::Command::new(exe);
            cmd.args(["config", "get", "user", "--host", "github.com"]).current_dir(&home).stdin(std::process::Stdio::null()).kill_on_drop(true);
            #[cfg(windows)]
            cmd.creation_flags(0x0800_0000);
            let out = tokio::time::timeout(QUICK, cmd.output()).await.ok()?.ok()?;
            let account = String::from_utf8_lossy(&out.stdout).trim().to_string();
            (out.status.success() && is_login(&account)).then_some(SignIn { via: "gh", account: Some(account) })
        }
        Helper::Other => Some(SignIn { via: "other", account: None }),
    }
}

/// The sign-in on this PC, looked up at most once a minute.
pub(crate) async fn signin() -> Option<SignIn> {
    static CACHE: OnceLock<Mutex<Option<(Instant, Option<SignIn>)>>> = OnceLock::new();
    let cache = CACHE.get_or_init(|| Mutex::new(None));
    if let Some((at, found)) = &*cache.lock().unwrap()
        && at.elapsed() < SIGNIN_CACHE
    {
        return found.clone();
    }
    let found = look_for_signin().await;
    *cache.lock().unwrap() = Some((Instant::now(), found.clone()));
    found
}

/// The password part of `git credential fill`'s answer.
fn credential_password(out: &str) -> Option<String> {
    out.lines().find_map(|l| l.strip_prefix("password=")).map(str::trim).filter(|p| !p.is_empty()).map(str::to_string)
}

/// Asks git for the PC's own GitHub sign-in, to create a repository with it. Only on the user's
/// click, kept for that one action, and never stored or shown.
async fn signin_token() -> Option<String> {
    let extra = Extra { stdin: Some("protocol=https\nhost=github.com\n\n".into()), env: vec![("GIT_ASKPASS".into(), String::new())], ..Default::default() };
    let r = git::git_with(&neutral(), &args(&["credential", "fill"]), QUICK, &extra).await.ok()??;
    if r.ok { credential_password(&r.out).and_then(|p| check_token(&p).ok()) } else { None }
}

/* ------------------------------------------------------ new repository --- */

fn check_repo_name(name: &str) -> ApiResult<String> {
    let n = name.trim();
    let ok = (1..=100).contains(&n.len())
        && n.chars().all(|c| c.is_ascii_alphanumeric() || "-_.".contains(c))
        && n != "."
        && n != ".."
        && !n.to_ascii_lowercase().ends_with(".git");
    ok.then(|| n.to_string()).ok_or_else(|| api_err(400, "Use letters, numbers, hyphens, dots and underscores for the name, without spaces."))
}

#[derive(Debug, Serialize)]
pub struct Created {
    /// `owner/name`.
    name: String,
    url: String,
    pushed: bool,
    /// Why the push didn't work, when the repository was made but is still empty.
    #[serde(skip_serializing_if = "Option::is_none")]
    problem: Option<String>,
}

/// Makes the repository on GitHub. Returns `owner/name`.
async fn create_on_github(h: &Hosts, token: &str, name: &str, private: bool) -> ApiResult<String> {
    let resp = send(request(h, Method::POST, "/user/repos", token).json(&json!({ "name": name, "private": private }))).await?;
    let status = resp.status().as_u16();
    if status == 422 {
        let body = resp.text().await.unwrap_or_default();
        return Err(if body.contains("already exists") {
            coded(409, "exists", format!("You already have a repository called {name}. Choose another name."))
        } else {
            refused(422, false, &body)
        });
    }
    let made = read(resp).await.map_err(|e| {
        if e.code == Some("permission") {
            let message = "This GitHub sign-in may not create repositories. For a fine-grained token, allow Administration: Read and write for all repositories.";
            ApiError { message: message.into(), ..e }
        } else {
            e
        }
    })?;
    let full = made["full_name"].as_str().unwrap_or_default();
    // Goes into an address: exactly `owner/name`.
    match full.split_once('/') {
        Some((owner, repo)) if is_login(owner) && check_repo_name(repo).is_ok() => Ok(full.to_string()),
        _ => Err(api_err(502, "GitHub made the repository but sent an answer Altair can't read. Look at your GitHub page.")),
    }
}

pub(crate) async fn create_and_push(h: &Hosts, root: &std::path::Path, auth: &Auth, api_token: &str, name: &str, private: bool) -> ApiResult<Created> {
    let name = check_repo_name(name)?;
    let st = git_sync::state_of(root, auth).await?;
    git_sync::ready_to_publish(&st)?;
    if st.remote.is_some() {
        return Err(coded(409, "exists", "This folder already belongs to an online repository."));
    }
    let full = create_on_github(h, api_token, &name, private).await?;
    let url = format!("{}/{full}", h.web);
    let result = async {
        git_sync::add_remote(root, "origin", &format!("{url}.git")).await?;
        git_sync::push(root, auth).await
    };
    // The repository exists from here on, so a failed push isn't a failed command.
    let problem = result.await.err().map(|e| e.message);
    Ok(Created { name: full, url, pushed: problem.is_none(), problem })
}

/* ------------------------------------------------------------ commands --- */

#[derive(Debug, Serialize)]
pub struct Status {
    git: bool,
    /// Altair has a token.
    token: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    connection: Option<Connection>,
    /// Why the token couldn't be checked (offline, expired).
    #[serde(skip_serializing_if = "Option::is_none")]
    problem: Option<ApiError>,
    /// The sign-in git has without Altair.
    #[serde(skip_serializing_if = "Option::is_none")]
    signin: Option<SignIn>,
}

#[tauri::command]
pub async fn github_status() -> ApiResult<Status> {
    let git = git::git(&neutral(), &args(&["--version"]), QUICK).await?.is_some();
    let token = token();
    let check = async {
        match &token {
            Some(t) => Some(whoami(&hosts(), t).await),
            None => None,
        }
    };
    let (checked, signin) = tokio::join!(check, signin());
    let (connection, problem) = match checked {
        Some(Ok(c)) => (Some(c), None),
        Some(Err(e)) => (None, Some(e)),
        None => (None, None),
    };
    Ok(Status { git, token: token.is_some(), connection, problem, signin })
}

#[tauri::command]
pub async fn github_connect(token: String) -> ApiResult<Connection> {
    keep(&hosts(), &token).await
}

/// Forgets Altair's token. The PC's own git sign-in is left alone.
#[tauri::command]
pub fn github_disconnect() -> ApiResult<()> {
    if let Some(entry) = vault() {
        match entry.delete_credential() {
            Ok(()) | Err(keyring_core::Error::NoEntry) => {}
            Err(e) => return Err(api_err(500, format!("Could not remove the token: {e}"))),
        }
    }
    *cached().lock().unwrap() = Some(None);
    Ok(())
}

#[tauri::command]
pub async fn github_create_repo(ws: State<'_, Workspaces>, root: String, name: String, private: bool) -> ApiResult<Created> {
    let root = workspace::open_root(&ws.folders(), &root)?;
    let auth = Auth::current();
    let api_token = match token() {
        Some(t) => t,
        None => signin_token().await.ok_or_else(|| coded(401, "auth", "Connect GitHub first, in Settings under Workspace."))?,
    };
    create_and_push(&hosts(), &root, &auth, &api_token, &name, private).await
}

/// The page of a repository on GitHub, from its https or ssh address.
pub(crate) fn web_page(url: &str, web: &str) -> Option<String> {
    let path = match url.strip_prefix("git@github.com:") {
        Some(p) => p.to_string(),
        None => {
            let u = Url::parse(url).ok()?;
            let same = Url::parse(web).ok().is_some_and(|w| w.host_str() == u.host_str());
            if !same {
                return None;
            }
            u.path().trim_start_matches('/').to_string()
        }
    };
    let path = path.trim_end_matches('/').trim_end_matches(".git");
    let mut parts = path.split('/');
    let (owner, repo) = (parts.next()?, parts.next()?);
    (parts.next().is_none() && is_login(owner) && check_repo_name(repo).is_ok()).then(|| format!("{web}/{owner}/{repo}"))
}

#[cfg(test)]
mod tests {
    use super::*;
    use tokio::{
        io::{AsyncReadExt, AsyncWriteExt},
        net::TcpListener,
    };

    const GOOD: &str = "ghp_goodtokengoodtokengoodtoken000000000";

    /// GitHub's API as far as Altair uses it. The token decides the answer.
    async fn api() -> Hosts {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let port = listener.local_addr().unwrap().port();
        tokio::spawn(async move {
            while let Ok((mut s, _)) = listener.accept().await {
                tokio::spawn(async move {
                    let mut req = Vec::new();
                    let mut buf = [0u8; 2048];
                    loop {
                        let text = String::from_utf8_lossy(&req).to_ascii_lowercase();
                        if let Some(end) = text.find("\r\n\r\n") {
                            let len = text.split("content-length: ").nth(1).and_then(|l| l.split("\r\n").next()?.parse().ok()).unwrap_or(0);
                            if req.len() >= end + 4 + len {
                                break;
                            }
                        }
                        match s.read(&mut buf).await {
                            Ok(0) | Err(_) => return,
                            Ok(n) => req.extend_from_slice(&buf[..n]),
                        }
                    }
                    let req = String::from_utf8_lossy(&req).to_string();
                    let has = |t: &str| req.contains(&format!("Bearer {t}\r\n")) || req.contains(&format!("bearer {t}\r\n"));
                    let user = r#"{"login":"octo-test","name":"Octo Test","avatar_url":"https://avatars.example/1"}"#;
                    let (status, headers, body) = if has("limited") {
                        ("403 Forbidden", "x-ratelimit-remaining: 0\r\n", r#"{"message":"API rate limit exceeded"}"#)
                    } else if has("github_pat_fine") {
                        if req.starts_with("GET /user ") {
                            ("200 OK", "github-authentication-token-expiration: 2027-01-01 10:00:00 UTC\r\n", user)
                        } else {
                            ("403 Forbidden", "", r#"{"message":"Resource not accessible by personal access token"}"#)
                        }
                    } else if !has(GOOD) {
                        ("401 Unauthorized", "", r#"{"message":"Bad credentials"}"#)
                    } else if req.starts_with("GET /user ") {
                        ("200 OK", "x-oauth-scopes: repo, delete_repo\r\n", user)
                    } else if req.contains(r#""name":"taken""#) {
                        ("422 Unprocessable Entity", "", r#"{"message":"Repository creation failed.","errors":[{"message":"name already exists on this account"}]}"#)
                    } else if req.contains(r#""name":"odd""#) {
                        ("201 Created", "", r#"{"full_name":"../../evil"}"#)
                    } else {
                        assert!(req.contains(r#""private":true"#), "{req}");
                        ("201 Created", "", r#"{"full_name":"octo-test/site"}"#)
                    };
                    let reply = format!("HTTP/1.1 {status}\r\n{headers}Content-Length: {}\r\nConnection: close\r\n\r\n{body}", body.len());
                    let _ = s.write_all(reply.as_bytes()).await;
                });
            }
        });
        Hosts { api: format!("http://127.0.0.1:{port}"), web: "https://github.com".into() }
    }

    #[tokio::test]
    async fn says_whose_token_it_is_and_what_it_may_do() {
        let h = api().await;
        let c = whoami(&h, GOOD).await.unwrap();
        assert_eq!(c.account.login, "octo-test");
        assert_eq!((c.kind, c.extra.as_slice()), ("classic", &["delete_repo".to_string()][..]));
        assert_eq!(c.can.iter().map(|a| a.ok).collect::<Vec<_>>(), [Some(true), Some(true), Some(false)]);
        let c = whoami(&h, "github_pat_fine").await.unwrap();
        assert_eq!(c.kind, "fine-grained");
        assert!(c.can.iter().all(|a| a.ok.is_none()));
        assert_eq!(c.expires.as_deref(), Some("2027-01-01 10:00:00 UTC"));
        // The token isn't in what goes to the webview.
        assert!(!serde_json::to_string(&c).unwrap().contains("github_pat_fine"));
    }

    #[tokio::test]
    async fn refusals_are_explained_without_the_token() {
        let h = api().await;
        for (token, code) in [("ghp_wrongwrong", "auth"), ("limited", "limit")] {
            let e = whoami(&h, token).await.unwrap_err();
            assert_eq!(e.code, Some(code));
            assert!(!serde_json::to_string(&e).unwrap().contains(token), "{e:?}");
        }
        let gone = Hosts { api: "http://127.0.0.1:1".into(), web: h.web.clone() };
        assert_eq!(whoami(&gone, GOOD).await.unwrap_err().code, Some("offline"));
    }

    #[tokio::test]
    async fn creates_a_repository() {
        let h = api().await;
        assert_eq!(create_on_github(&h, GOOD, "site", true).await.unwrap(), "octo-test/site");
        assert_eq!(create_on_github(&h, GOOD, "taken", true).await.unwrap_err().code, Some("exists"));
        assert!(create_on_github(&h, GOOD, "odd", true).await.is_err());
        let e = create_on_github(&h, "github_pat_fine", "site", true).await.unwrap_err();
        assert!(e.message.contains("Administration"), "{e:?}");
    }

    #[test]
    fn scopes_become_abilities() {
        let ok = |s| abilities(Some(s)).1.iter().map(|a| a.ok.unwrap()).collect::<Vec<_>>();
        assert_eq!(ok("repo, workflow"), [true, true, true]);
        assert_eq!(ok("public_repo"), [true, true, false]);
        assert_eq!(ok("gist"), [false, false, false]);
        assert_eq!(ok(""), [false, false, false]);
        assert_eq!(abilities(Some("gist, repo")).2, ["gist"]);
    }

    #[test]
    fn tokens_and_names_are_checked() {
        assert_eq!(check_token(" ghp_abc \n").unwrap(), "ghp_abc");
        for bad in ["", "a b", "ghp_a\nhost=evil.example", "ghp_é", "a'b", "$(x)"] {
            assert!(check_token(bad).is_err(), "{bad}");
        }
        assert!(check_repo_name("my-site_1.0").is_ok());
        for bad in ["", "..", "a/b", "my site", "x.git", "-é"] {
            assert!(check_repo_name(bad).is_err(), "{bad}");
        }
    }

    #[test]
    fn knows_who_signs_in() {
        assert_eq!(helper_kind("manager\n"), Some(Helper::Manager));
        assert_eq!(helper_kind("manager-core"), Some(Helper::Manager));
        assert_eq!(helper_kind(r"C:/Program\ Files/Git/mingw64/bin/git-credential-manager.exe"), Some(Helper::Manager));
        assert_eq!(
            helper_kind(r"!'C:\Program Files\GitHub CLI\gh.exe' auth git-credential"),
            Some(Helper::Cli(r"C:\Program Files\GitHub CLI\gh.exe".into()))
        );
        assert_eq!(helper_kind("!gh auth git-credential"), Some(Helper::Cli("gh".into())));
        assert_eq!(helper_kind("store"), Some(Helper::Other));
        assert_eq!(helper_kind(" \n"), None);
        assert_eq!(credential_password("protocol=https\nusername=x\npassword=abc\n").as_deref(), Some("abc"));
        assert_eq!(credential_password("username=x\n"), None);
    }

    #[test]
    fn finds_the_page_on_github() {
        let web = "https://github.com";
        for url in ["https://github.com/a-b/c.d.git", "git@github.com:a-b/c.d.git", "ssh://git@github.com/a-b/c.d", "https://u:p@github.com/a-b/c.d/"] {
            assert_eq!(web_page(url, web).as_deref(), Some("https://github.com/a-b/c.d"), "{url}");
        }
        for url in ["https://example.com/a/b", "https://github.com@example.com/a/b", "C:/repos/x.git", "https://github.com/a", "https://github.com/a/b/c"] {
            assert_eq!(web_page(url, web), None, "{url}");
        }
    }
}

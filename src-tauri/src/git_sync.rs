//! Push, pull and branches for the Changes drawer. Everything here is started by a button; the
//! AI has no tool for it.
//!
//! Three promises:
//! - **No work gets lost.** Nothing is forced. A switch or pull that would touch uncommitted or
//!   ignored files is refused before it starts, and a merge is tried outside the folder first.
//! - **The token stays put.** Git gets it through its environment, for one command, and only when
//!   every address that command talks to is `https://github.com` (`Auth::call`). Other remotes
//!   use the user's own git setup.
//! - **Plain words.** Git's errors are translated (`explain`), with its own text as `detail`,
//!   after `scrub` has taken anything secret out.

use std::{
    collections::HashMap,
    path::{Path, PathBuf},
    sync::{Arc, Mutex, OnceLock},
    time::Duration,
};

use base64::Engine;
use regex::Regex;
use reqwest::Url;
use serde::Serialize;
use tauri::State;

use crate::{
    ApiError, ApiResult, api_err,
    git::{self, Extra, QUICK, Run, SLOW, args, git, git_with},
    github,
    workspace::{self, Workspaces},
};

/// Moving commits to or from a server.
const TRANSFER: Duration = Duration::from_secs(300);
/// Files a switch or pull reports as changed, for refreshing the preview.
const MAX_FILES: usize = 500;
const MAX_BRANCHES: usize = 300;
const MAX_BRANCH_NAME: usize = 100;

pub(crate) const NO_IDENTITY: &str =
    "Git doesn't know your name yet. In a terminal, run: git config --global user.name \"Your name\" and git config --global user.email \"you@example.com\". Then commit again.";

/// An error the UI can act on.
pub(crate) fn coded(status: u16, code: &'static str, message: impl Into<String>) -> ApiError {
    ApiError { code: Some(code), ..api_err(status, message) }
}

fn no_git() -> ApiError {
    coded(404, "no-git", "Git isn't installed on this PC.")
}

/* --------------------------------------------------------------- locks --- */

type Locks = Mutex<HashMap<PathBuf, Arc<tokio::sync::Mutex<()>>>>;

fn lock_in(map: &'static OnceLock<Locks>, root: &Path) -> Arc<tokio::sync::Mutex<()>> {
    map.get_or_init(Default::default).lock().unwrap().entry(root.to_path_buf()).or_default().clone()
}

/// Held while something changes the folder or its commits: one at a time.
pub(crate) fn folder_lock(root: &Path) -> Arc<tokio::sync::Mutex<()>> {
    static FOLDER: OnceLock<Locks> = OnceLock::new();
    lock_in(&FOLDER, root)
}

/// Held while talking to the server, so a slow fetch doesn't hold up a commit. Always taken before
/// `folder_lock`.
fn server_lock(root: &Path) -> Arc<tokio::sync::Mutex<()>> {
    static SERVER: OnceLock<Locks> = OnceLock::new();
    lock_in(&SERVER, root)
}

/* ------------------------------------------------------ token and text --- */

/// Where a remote's address points.
#[derive(Debug, Clone, Copy, PartialEq, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum Kind {
    /// `https://github.com`: the only place the token goes.
    Github,
    Ssh,
    Https,
    Other,
}

fn kind_of(url: &str, web: &str) -> Kind {
    if let Ok(u) = Url::parse(url) {
        // Parsers disagree about these, so such an address never gets the token.
        let odd = url.contains('\\') || url.chars().any(|c| c.is_whitespace() || c.is_control());
        if !odd && Url::parse(web).is_ok_and(|w| w.origin() == u.origin()) {
            return Kind::Github;
        }
        match u.scheme() {
            "ssh" | "git+ssh" | "ssh+git" => return Kind::Ssh,
            "https" => return Kind::Https,
            // A drive letter reads as a scheme.
            s if s.len() == 1 => return Kind::Other,
            _ if url.contains("://") => return Kind::Other,
            _ => {}
        }
    }
    // `git@host:path`: a colon before the first slash.
    match (url.find(':'), url.find(['/', '\\'])) {
        (Some(c), Some(s)) if c > 1 && c < s => Kind::Ssh,
        (Some(c), None) if c > 1 => Kind::Ssh,
        _ => Kind::Other,
    }
}

/// Takes the token, sign-ins inside addresses and anything that looks like a GitHub token out.
pub(crate) fn scrub(text: &str, token: Option<&str>) -> String {
    static URLS: OnceLock<Regex> = OnceLock::new();
    static TOKENS: OnceLock<Regex> = OnceLock::new();
    let mut s = text.to_string();
    if let Some(t) = token.filter(|t| !t.is_empty()) {
        s = s.replace(t, "[token]");
        let basic = base64::engine::general_purpose::STANDARD.encode(format!("x-access-token:{t}"));
        s = s.replace(&basic, "[token]");
    }
    let urls = URLS.get_or_init(|| Regex::new(r"://[^/\s@'\x22]*@").unwrap());
    let tokens = TOKENS.get_or_init(|| Regex::new(r"gh[a-z]_[A-Za-z0-9_.\-]{16,}|github_pat_[A-Za-z0-9_]{10,}").unwrap());
    let s = urls.replace_all(&s, "://");
    tokens.replace_all(&s, "[token]").into_owned()
}

/// The GitHub sign-in for one action.
pub(crate) struct Auth {
    pub token: Option<String>,
    pub web: String,
}

const TOKEN_VAR: &str = "ALTAIR_GITHUB_TOKEN";

impl Auth {
    pub fn current() -> Self {
        Auth { token: github::token(), web: github::hosts().web }
    }

    /// The token, when every one of these addresses is GitHub's.
    fn for_urls(&self, urls: &[String]) -> Option<&str> {
        let github = !urls.is_empty() && urls.iter().all(|u| kind_of(u, &self.web) == Kind::Github);
        self.token.as_deref().filter(|_| github)
    }

    /// Settings for a command that talks to `urls`. With the token: git's own sign-ins are
    /// switched off for GitHub and replaced by a helper that prints the token from the
    /// environment. The command line only has the variable's name.
    fn call(&self, urls: &[String]) -> Extra {
        let mut config: Vec<String> = [
            // A dead connection ends by itself.
            "http.lowSpeedLimit=1000",
            "http.lowSpeedTime=40",
            "submodule.recurse=false",
            "gc.auto=0",
            "maintenance.auto=false",
        ]
        .map(String::from)
        .to_vec();
        // English messages, for `explain`.
        let mut env = vec![("LC_ALL".to_string(), "C.UTF-8".to_string()), ("LANGUAGE".to_string(), "en".to_string())];
        if let Some(token) = self.for_urls(urls) {
            let web = &self.web;
            config.push(format!("credential.{web}.helper="));
            config.push(format!(
                "credential.{web}.helper=!f() {{ test \"$1\" = get && printf 'username=x-access-token\\npassword=%s\\n' \"${TOKEN_VAR}\"; }}; f"
            ));
            // Hooks would inherit the environment. `pre_push` runs the one that matters, without it.
            config.push("core.hooksPath=/dev/null".into());
            config.push(format!("http.{web}.sslVerify=true"));
            env.push((TOKEN_VAR.into(), token.to_string()));
            // No password window when the token is refused, and no traces of what is sent.
            for (k, v) in [("GIT_ASKPASS", ""), ("GIT_TRACE", "0"), ("GIT_TRACE_CURL", "0"), ("GIT_CURL_VERBOSE", "0"), ("GIT_TRACE_REDACT", "1")] {
                env.push((k.into(), v.into()));
            }
        }
        Extra { config, env, stdin: None }
    }

    /// Runs a command that talks to `urls`; what it says is scrubbed.
    async fn run(&self, root: &Path, urls: &[String], a: &[String], timeout: Duration) -> ApiResult<Run> {
        let r = git_with(root, a, timeout, &self.call(urls)).await?.ok_or_else(no_git)?;
        let token = self.token.as_deref();
        Ok(Run { out: scrub(&r.out, token), err: scrub(&r.err, token), ..r })
    }
}

/// Settings for a local command: English messages, submodules left alone, no garbage collection.
fn local() -> Extra {
    Auth { token: None, web: String::new() }.call(&[])
}

async fn run(root: &Path, a: &[&str], timeout: Duration) -> ApiResult<Run> {
    let r = git_with(root, &args(a), timeout, &local()).await?.ok_or_else(no_git)?;
    Ok(Run { err: scrub(&r.err, None), ..r })
}

/// The trimmed output of a command that worked.
async fn line(root: &Path, a: &[&str]) -> ApiResult<Option<String>> {
    let r = git(root, &args(a), QUICK).await?.ok_or_else(no_git)?;
    let out = r.out.trim();
    Ok((r.ok && !out.is_empty()).then(|| out.to_string()))
}

pub(crate) fn no_identity(text: &str) -> bool {
    let t = text.to_ascii_lowercase();
    t.contains("tell me who you are") || t.contains("unable to auto-detect email")
}

/// What git said, as the user reads it.
fn explain(said: &str, kind: Kind, with_token: bool) -> ApiError {
    let t = said.to_ascii_lowercase();
    let any = |list: &[&str]| list.iter().any(|w| t.contains(w));
    let github = kind == Kind::Github;
    let e = if any(&["push cannot contain secrets", "push protection"]) {
        coded(409, "secret", "GitHub refused the push: there is a password or key in these commits. Take it out of the file and its history first, and replace the key.")
    } else if any(&["gh001", "exceeds github's file size limit", "larger than 100"]) {
        coded(409, "large", "GitHub refused the push: a file is larger than 100 MB. Take it out of the commits first.")
    } else if any(&["gh006", "gh013", "protected branch", "rule violations"]) {
        coded(409, "protected", "This branch is protected on GitHub, so you can't push to it directly. Make a new branch here and push that one.")
    } else if any(&["`workflow` scope", "without `workflows`", "create or update workflow"]) {
        coded(403, "workflow", "These commits change GitHub Actions files, and your token may not do that. Add the workflow permission to the token.")
    } else if any(&["non-fast-forward", "fetch first", "tip of your current branch is behind", "cannot lock ref 'refs/heads"]) {
        coded(409, "behind", "There are newer commits online. Pull them first.")
    } else if any(&["submodule paths contain changes"]) {
        coded(409, "submodule", "A submodule has commits that aren't online yet. Push the submodule first.")
    } else if any(&["permission denied (publickey", "host key verification failed", "no supported authentication methods"]) {
        coded(401, "ssh", "The server didn't accept your SSH key. This remote uses SSH, so Altair leaves the sign-in to your own git setup.")
    } else if any(&[
        "could not resolve host", "couldn't resolve host", "failed to connect", "could not connect", "couldn't connect", "connection timed out",
        "operation timed out", "operation too slow", "connection refused", "network is unreachable", "connection reset", "connection was reset",
    ]) {
        coded(503, "offline", "Could not reach the server. Check your internet connection and try again.")
    } else if any(&["write access to repository not granted", "returned error: 403"]) || (t.contains("permission to") && t.contains("denied")) {
        coded(403, "permission", match (github, with_token) {
            (true, true) => "Your GitHub token may not push to this repository. Give it access to this repository, with Contents: Read and write.",
            _ => "The sign-in on this PC may not push to this repository.",
        })
    } else if any(&[
        "authentication failed", "could not read username", "could not read password", "terminal prompts disabled", "invalid username",
        "bad credentials", "returned error: 401", "user interaction has been disabled", "cannot prompt because",
    ]) {
        coded(401, "auth", match (github, with_token) {
            (true, true) => "GitHub didn't accept your token. It may have expired. Connect again in Settings under Workspace.",
            (true, false) => "GitHub needs you to sign in. Connect your account in Settings under Workspace.",
            _ => "The server needs a sign-in. Altair leaves that to your own git setup: sign in once with git in a terminal.",
        })
    } else if t.contains("not found") && any(&["repository '", "repository not found", "returned error: 404"]) {
        coded(404, "missing", if github {
            "GitHub can't find this repository, or your sign-in isn't allowed to see it."
        } else {
            "The server can't find this repository."
        })
    } else if any(&["does not appear to be a git repository", "could not read from remote repository"]) {
        coded(404, "missing", "The online repository can't be reached at its address.")
    } else if any(&["detected dubious ownership"]) {
        coded(403, "owner", "Git doesn't trust this folder, because it belongs to another Windows user.")
    } else if any(&["index.lock", "unable to create", "another git process"]) {
        coded(409, "busy", "Another git program is using this folder. Wait until it's done and try again.")
    } else if any(&["is already checked out at", "is already used by worktree"]) {
        coded(409, "worktree", "This branch is already open in another folder on this PC.")
    } else if any(&["unrelated histories"]) {
        coded(409, "unrelated", "This folder and the online repository have no commits in common, so they can't be combined here.")
    } else if no_identity(said) {
        coded(409, "identity", NO_IDENTITY)
    } else {
        let first = said
            .lines()
            .map(|l| l.trim().trim_start_matches("fatal: ").trim_start_matches("error: "))
            .find(|l| !l.is_empty() && !l.starts_with("hint:") && !l.starts_with("To ") && !l.starts_with("remote:"))
            .unwrap_or("git refused.");
        api_err(409, first.chars().take(300).collect::<String>())
    };
    let detail = said.trim();
    ApiError { detail: (!detail.is_empty() && detail != e.message).then(|| detail.chars().take(4000).collect()), ..e }
}

fn said(r: &Run) -> String {
    format!("{}{}", r.err, r.out).trim().to_string()
}

/* --------------------------------------------------------------- state --- */

#[derive(Debug, Serialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct SyncState {
    /// Git is installed.
    pub git: bool,
    pub repo: bool,
    /// Not a repository itself, but inside one.
    pub nested: bool,
    /// `None` on a detached HEAD.
    pub branch: Option<String>,
    /// The short commit, `None` before the first one.
    pub head: Option<String>,
    /// A merge, rebase or the like that isn't finished.
    pub unfinished: Option<&'static str>,
    pub remote: Option<String>,
    pub kind: Option<Kind>,
    /// The repository's page on GitHub.
    pub page: Option<String>,
    /// The branch online that this one follows. `None`: not published.
    pub upstream: Option<String>,
    /// Commits here that aren't online. Without an upstream: that aren't on the remote at all.
    pub ahead: usize,
    pub behind: usize,
    /// Tracked files that differ from the last commit (submodules aside).
    pub changed: Vec<String>,
    pub submodules: bool,
    /// How git signs in: "token", "signin" (already on this PC), "own" (not GitHub over https) or
    /// "none".
    pub auth: Option<&'static str>,
    #[serde(skip)]
    remote_ref: Option<String>,
    #[serde(skip)]
    fetch_urls: Vec<String>,
    #[serde(skip)]
    push_urls: Vec<String>,
}

async fn unfinished(root: &Path) -> ApiResult<Option<&'static str>> {
    let Some(dir) = line(root, &["rev-parse", "--absolute-git-dir"]).await? else { return Ok(None) };
    let dir = PathBuf::from(dir);
    Ok([
        ("MERGE_HEAD", "merge"),
        ("rebase-merge", "rebase"),
        ("rebase-apply", "rebase"),
        ("CHERRY_PICK_HEAD", "cherry-pick"),
        ("REVERT_HEAD", "revert"),
        ("BISECT_LOG", "bisect"),
    ]
    .into_iter()
    .find(|(f, _)| dir.join(f).exists())
    .map(|(_, what)| what))
}

/// Tracked files that differ from the last commit. A changed submodule doesn't count: git never
/// touches its files here.
async fn changed_tracked(root: &Path) -> ApiResult<Vec<String>> {
    let r = run(root, &["status", "--porcelain=v1", "-z", "--untracked-files=no", "--no-renames", "--ignore-submodules=all"], QUICK).await?;
    if !r.ok {
        return Err(explain(&said(&r), Kind::Other, false));
    }
    Ok(r.out.split('\0').filter(|p| p.len() > 3).map(|p| p[3..].to_string()).collect())
}

async fn urls(root: &Path, remote: &str, push: bool) -> ApiResult<Vec<String>> {
    let mut a = vec!["remote", "get-url", "--all"];
    if push {
        a.push("--push");
    }
    a.push(remote);
    Ok(line(root, &a).await?.map(|s| s.lines().map(|l| l.trim().to_string()).collect()).unwrap_or_default())
}

async fn count(root: &Path, a: &[&str]) -> ApiResult<usize> {
    Ok(line(root, a).await?.and_then(|s| s.parse().ok()).unwrap_or(0))
}

/// The remote a new branch goes to: git's default for pushing, then `origin`, then the first.
fn choose_remote(names: &[&str], preferred: Option<&str>) -> Option<String> {
    let has = |n: &str| names.contains(&n);
    preferred.filter(|p| has(p)).or_else(|| has("origin").then_some("origin")).or(names.first().copied()).map(str::to_string)
}

pub(crate) async fn state_of(root: &Path, auth: &Auth) -> ApiResult<SyncState> {
    let mut st = SyncState::default();
    if !git::has_git_dir(root) {
        let Some(top) = git(root, &args(&["rev-parse", "--show-toplevel"]), QUICK).await? else { return Ok(st) };
        st.git = true;
        st.nested = top.ok;
        return Ok(st);
    }
    let Some(inside) = git_with(root, &args(&["rev-parse", "--is-inside-work-tree"]), QUICK, &local()).await? else { return Ok(st) };
    st.git = true;
    if !inside.ok {
        return Err(explain(&said(&inside), Kind::Other, false));
    }
    st.repo = true;
    let (branch, head, unfinished, changed, remotes, preferred) = tokio::try_join!(
        line(root, &["symbolic-ref", "--short", "-q", "HEAD"]),
        line(root, &["rev-parse", "--short", "--verify", "-q", "HEAD"]),
        unfinished(root),
        changed_tracked(root),
        line(root, &["remote"]),
        line(root, &["config", "--get", "remote.pushDefault"]),
    )?;
    st.submodules = root.join(".gitmodules").exists();
    (st.branch, st.head, st.unfinished, st.changed) = (branch, head, unfinished, changed);

    let remotes = remotes.unwrap_or_default();
    let names: Vec<&str> = remotes.lines().map(str::trim).filter(|l| !l.is_empty()).collect();
    if let Some(b) = &st.branch {
        let format = "--format=%(upstream)%00%(upstream:remotename)%00%(upstream:remoteref)%00%(upstream:track)";
        if let Some(up) = line(root, &["for-each-ref", format, &format!("refs/heads/{b}")]).await? {
            let f: Vec<&str> = up.split('\0').collect();
            if let [full, remote, theirs, track] = f[..]
                && names.contains(&remote)
            {
                st.remote = Some(remote.to_string());
                if track != "[gone]" {
                    st.upstream = full.strip_prefix("refs/remotes/").map(str::to_string);
                    st.remote_ref = Some(theirs.to_string());
                }
            }
        }
    }
    if st.remote.is_none() {
        st.remote = choose_remote(&names, preferred.as_deref());
    }
    if let Some(remote) = &st.remote {
        let (fetch, push) = tokio::try_join!(urls(root, remote, false), urls(root, remote, true))?;
        let first = push.first().or(fetch.first()).cloned().unwrap_or_default();
        let kind = kind_of(&first, &auth.web);
        st.kind = Some(kind);
        st.page = github::web_page(&first, &auth.web);
        st.auth = Some(match kind {
            Kind::Github if auth.token.is_some() => "token",
            Kind::Github => "none",
            _ => "own",
        });
        (st.fetch_urls, st.push_urls) = (fetch, push);
    }
    if st.head.is_some() {
        if let Some(up) = &st.upstream {
            let both = line(root, &["rev-list", "--left-right", "--count", &format!("HEAD...refs/remotes/{up}")]).await?.unwrap_or_default();
            let mut n = both.split_whitespace().map(|n| n.parse().unwrap_or(0));
            (st.ahead, st.behind) = (n.next().unwrap_or(0), n.next().unwrap_or(0));
        } else if let Some(remote) = &st.remote {
            st.ahead = count(root, &["rev-list", "--count", "HEAD", "--not", &format!("--remotes={remote}")]).await?;
        } else {
            st.ahead = count(root, &["rev-list", "--count", "HEAD"]).await?;
        }
    }
    Ok(st)
}

/// The state, or why there is nothing to do git things with.
async fn repo_state(root: &Path, auth: &Auth) -> ApiResult<SyncState> {
    let st = state_of(root, auth).await?;
    if !st.git {
        return Err(no_git());
    }
    if !st.repo {
        return Err(coded(404, "no-repo", "This folder isn't a git repository."));
    }
    Ok(st)
}

fn finished(st: &SyncState) -> ApiResult<()> {
    match st.unfinished {
        Some(what) => Err(coded(409, "unfinished", format!("A {what} isn't finished in this folder. Finish or cancel it with git first."))),
        None => Ok(()),
    }
}

/// On a branch, with a commit, and nothing half done.
pub(crate) fn ready_to_publish(st: &SyncState) -> ApiResult<()> {
    if !st.repo {
        return Err(coded(404, "no-repo", "This folder isn't a git repository."));
    }
    finished(st)?;
    if st.head.is_none() {
        return Err(coded(409, "no-commits", "There is nothing to send yet. Make a commit first."));
    }
    if st.branch.is_none() {
        return Err(coded(409, "detached", "You're looking at an old commit, not at a branch. Make a branch here first."));
    }
    Ok(())
}

/* --------------------------------------------------------- fetch, push --- */

async fn fetch(root: &Path, auth: &Auth, st: &SyncState) -> ApiResult<()> {
    let Some(remote) = &st.remote else { return Err(coded(409, "no-remote", "This folder isn't connected to an online repository.")) };
    let r = auth.run(root, &st.fetch_urls, &args(&["fetch", "--no-recurse-submodules", "--", remote]), TRANSFER).await?;
    if r.ok { Ok(()) } else { Err(explain(&said(&r), kind_of(st.fetch_urls.first().map_or("", |u| u), &auth.web), auth.for_urls(&st.fetch_urls).is_some())) }
}

/// Runs the repository's own `pre-push` hook. Pushes with the token switch hooks off, because a
/// hook inherits git's environment and the token is in there.
async fn pre_push(root: &Path, st: &SyncState, theirs: &str) -> ApiResult<String> {
    let (Some(branch), Some(remote)) = (&st.branch, &st.remote) else { return Ok(String::new()) };
    let hook = line(root, &["rev-parse", "--git-path", "hooks/pre-push"]).await?.map(|p| root.join(p));
    if !hook.is_some_and(|h| h.exists()) {
        return Ok(String::new());
    }
    let mine = line(root, &["rev-parse", "HEAD"]).await?.unwrap_or_default();
    let old = match &st.upstream {
        Some(up) => line(root, &["rev-parse", &format!("refs/remotes/{up}")]).await?.unwrap_or_default(),
        None => "0".repeat(mine.len()),
    };
    let mut id = [0u8; 8];
    getrandom::fill(&mut id).map_err(|e| api_err(500, e.to_string()))?;
    let file = std::env::temp_dir().join(format!("altair-push-{}.txt", id.map(|b| format!("{b:02x}")).concat()));
    std::fs::write(&file, format!("refs/heads/{branch} {mine} {theirs} {old}\n")).map_err(|e| api_err(500, format!("Could not start the hook: {e}")))?;
    let input = format!("--to-stdin={}", file.display());
    let url = st.push_urls.first().map(|u| scrub(u, None)).unwrap_or_default();
    let ran = run(root, &["hook", "run", "--ignore-missing", &input, "pre-push", "--", remote, &url], SLOW).await;
    let _ = std::fs::remove_file(&file);
    let r = ran?;
    let text = said(&r);
    if r.ok {
        return Ok(text);
    }
    if text.contains("is not a git command") || text.contains("unknown option") {
        return Err(coded(409, "old-git", "This project checks every push with a hook, and your version of git is too old for that here. Update git."));
    }
    Err(ApiError { detail: Some(text), ..coded(409, "hook", "This project's own check (the pre-push hook) stopped the push.") })
}

#[derive(Debug, Serialize)]
pub struct Pushed {
    /// Commits that went online.
    pub commits: usize,
    pub branch: String,
    /// What the hook and the server said.
    pub output: String,
}

/// Fetches, then pushes the current branch, or publishes it when it isn't online yet. Never forced.
pub(crate) async fn push(root: &Path, auth: &Auth) -> ApiResult<Pushed> {
    let lock = server_lock(root);
    let _one_at_a_time = lock.lock().await;
    let st = repo_state(root, auth).await?;
    ready_to_publish(&st)?;
    fetch(root, auth, &st).await?;
    let mut st = repo_state(root, auth).await?;
    ready_to_publish(&st)?;
    let (Some(branch), Some(remote)) = (st.branch.clone(), st.remote.clone()) else { return Err(api_err(409, "Nothing to push.")) };

    if st.upstream.is_none() {
        // Published before under this name, maybe from another PC: follow that branch.
        let theirs = format!("refs/remotes/{remote}/{branch}");
        if line(root, &["rev-parse", "--verify", "-q", &theirs]).await?.is_some() {
            let r = run(root, &["branch", &format!("--set-upstream-to={remote}/{branch}"), "--", &branch], QUICK).await?;
            if !r.ok {
                return Err(explain(&said(&r), Kind::Other, false));
            }
            st = repo_state(root, auth).await?;
        }
    }
    if st.behind > 0 {
        return Err(coded(409, "behind", format!("There {} online. Pull {} first.", if st.behind == 1 { "is 1 newer commit".into() } else { format!("are {} newer commits", st.behind) }, if st.behind == 1 { "it" } else { "them" })));
    }
    if st.upstream.is_some() && st.ahead == 0 {
        return Ok(Pushed { commits: 0, branch, output: String::new() });
    }

    let theirs = st.remote_ref.clone().unwrap_or_else(|| format!("refs/heads/{branch}"));
    let token = auth.for_urls(&st.push_urls).is_some();
    let hook = if token { pre_push(root, &st, &theirs).await? } else { String::new() };
    // A full `from:to` without `+`: whatever the push settings say, this never forces.
    let refspec = format!("refs/heads/{branch}:{theirs}");
    let submodules = if st.submodules { "--recurse-submodules=check" } else { "--recurse-submodules=no" };
    let mut a = args(&["push", "--no-force", "--no-mirror", submodules]);
    if st.upstream.is_none() {
        a.push("--set-upstream".into());
    }
    a.extend(args(&["--", &remote, &refspec]));
    let r = auth.run(root, &st.push_urls, &a, TRANSFER).await?;
    if !r.ok {
        return Err(explain(&said(&r), kind_of(st.push_urls.first().map_or("", |u| u), &auth.web), token));
    }
    let output = [hook, said(&r)].into_iter().filter(|s| !s.is_empty()).collect::<Vec<_>>().join("\n");
    Ok(Pushed { commits: st.ahead, branch, output })
}

pub(crate) async fn add_remote(root: &Path, name: &str, url: &str) -> ApiResult<()> {
    let r = run(root, &["remote", "add", "--", name, url], QUICK).await?;
    if r.ok { Ok(()) } else { Err(explain(&said(&r), Kind::Other, false)) }
}

/* ------------------------------------------- what a change would touch --- */

fn split0(s: &str) -> Vec<String> {
    s.split('\0').filter(|p| !p.is_empty()).map(str::to_string).collect()
}

/// Files in the folder that git doesn't know and `target` would write over. Git protects untracked
/// files itself, but it overwrites ignored ones (a local `.env`, say) without a word.
async fn in_the_way(root: &Path, target: &str) -> ApiResult<Vec<String>> {
    let r = run(root, &["diff", "--raw", "--no-renames", "--no-ext-diff", "--ignore-submodules=none", "-z", "HEAD", target], QUICK).await?;
    if !r.ok {
        return Err(explain(&said(&r), Kind::Other, false));
    }
    let parts = split0(&r.out);
    // `:000000 100644 0000000 1234567 A`, then the path.
    let pairs: Vec<(&str, &str)> = parts.chunks_exact(2).map(|c| (c[0].as_str(), c[1].as_str())).collect();
    // Windows ignores case, so a file that only changes its capitals leaves and comes back.
    let leaving: Vec<String> = pairs.iter().filter(|(s, _)| s.ends_with(" D")).map(|(_, p)| p.to_lowercase()).collect();
    let mut found: Vec<String> = Vec::new();
    for (what, path) in pairs.iter().filter(|(s, _)| s.ends_with(" A")) {
        let low = path.to_lowercase();
        let hit = if let Ok(meta) = std::fs::symlink_metadata(root.join(path)) {
            let inside = format!("{low}/");
            let known = leaving.contains(&low) || (meta.is_dir() && leaving.iter().any(|l| l.starts_with(&inside)));
            let empty = meta.is_dir() && std::fs::read_dir(root.join(path)).is_ok_and(|mut d| d.next().is_none());
            // A submodule's folder stays behind when its branch is left; git doesn't touch what's in it.
            let submodule = meta.is_dir() && what.starts_with(":000000 160000 ");
            (!known && !empty && !submodule).then(|| path.to_string())
        } else {
            // A file where the new version has a folder.
            path.match_indices('/')
                .map(|(i, _)| &path[..i])
                .find(|dir| std::fs::symlink_metadata(root.join(dir)).is_ok_and(|m| !m.is_dir()))
                .filter(|dir| !leaving.contains(&dir.to_lowercase()))
                .map(str::to_string)
        };
        if let Some(p) = hit
            && !found.contains(&p)
        {
            found.push(p);
        }
    }
    Ok(found)
}

fn list(files: &[String]) -> String {
    let shown = files.iter().take(3).cloned().collect::<Vec<_>>().join(", ");
    if files.len() > 3 { format!("{shown} and {} more", files.len() - 3) } else { shown }
}

fn blocked_by(files: &[String]) -> ApiError {
    let message = format!("This would write over {}, which git isn't keeping track of. Move or rename {} first.", list(files), if files.len() == 1 { "it" } else { "them" });
    ApiError { detail: Some(files.join("\n")), ..coded(409, "in-the-way", message) }
}

fn uncommitted(files: &[String], before: &str) -> ApiError {
    let message = format!("{} changed and not committed yet: {}. Commit {} before {before}, so nothing gets lost.", if files.len() == 1 { "1 file is" } else { "Some files are" }, list(files), if files.len() == 1 { "it" } else { "them" });
    ApiError { detail: Some(files.join("\n")), ..coded(409, "dirty", message) }
}

#[derive(Debug, Serialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct Moved {
    pub branch: Option<String>,
    /// Files that are different now (at most 500), for the preview.
    pub files: Vec<String>,
    /// Commits that came in.
    pub commits: usize,
    /// Both sides had new commits and were combined.
    pub merged: bool,
    /// A submodule should be on another commit now; its folder wasn't touched.
    pub submodules: bool,
}

async fn moved(root: &Path, from: Option<String>) -> ApiResult<Moved> {
    let branch = line(root, &["symbolic-ref", "--short", "-q", "HEAD"]).await?;
    let to = line(root, &["rev-parse", "--verify", "-q", "HEAD"]).await?;
    let (Some(from), Some(to)) = (from, to) else { return Ok(Moved { branch, ..Default::default() }) };
    let r = run(root, &["diff", "--raw", "--no-renames", "--no-ext-diff", "--ignore-submodules=none", "-z", &from, &to], QUICK).await?;
    // `:100644 100644 abc def M`, then the path.
    let parts = split0(&r.out);
    let submodules = parts.iter().any(|p| p.starts_with(":160000 ") || (p.starts_with(':') && p.contains(" 160000 ")));
    let files = parts.chunks_exact(2).map(|c| c[1].clone()).take(MAX_FILES).collect();
    Ok(Moved { branch, files, submodules, ..Default::default() })
}

async fn head(root: &Path) -> ApiResult<Option<String>> {
    line(root, &["rev-parse", "--verify", "-q", "HEAD"]).await
}

/* ---------------------------------------------------------------- pull --- */

fn conflicts(files: &[String]) -> ApiError {
    let what = if files.is_empty() { "the same lines".to_string() } else { list(files) };
    ApiError {
        detail: (!files.is_empty()).then(|| files.join("\n")),
        ..coded(
            409,
            "conflicts",
            format!("The online version and yours both changed {what}, so git can't combine them by itself. Nothing in your folder was changed. Put your commits on a new branch and push that, then combine the two online. Or ask someone who knows git to merge them."),
        )
    }
}

/// Tries the merge without touching the folder. `None`: this git can't (before 2.38).
async fn trial_merge(root: &Path, theirs: &str) -> ApiResult<Option<Vec<String>>> {
    let r = run(root, &["merge-tree", "--write-tree", "--name-only", "--no-messages", "-z", "HEAD", theirs], SLOW).await?;
    match r.code {
        Some(0) => Ok(Some(Vec::new())),
        Some(1) => Ok(Some(split0(&r.out).into_iter().skip(1).collect())),
        _ if said(&r).contains("unrelated histories") => Err(explain(&said(&r), Kind::Other, false)),
        _ => Ok(None),
    }
}

/// Fetches and brings the newer commits in, when that works without conflicts.
pub(crate) async fn pull(root: &Path, auth: &Auth) -> ApiResult<Moved> {
    let server = server_lock(root);
    let _server = server.lock().await;
    let st = repo_state(root, auth).await?;
    ready_to_publish(&st)?;
    fetch(root, auth, &st).await?;

    let folder = folder_lock(root);
    let _folder = folder.lock().await;
    let st = repo_state(root, auth).await?;
    ready_to_publish(&st)?;
    let Some(up) = &st.upstream else { return Err(coded(409, "no-upstream", "This branch isn't online yet, so there is nothing to pull. Publish it first.")) };
    if st.behind == 0 {
        return Ok(Moved { branch: st.branch, ..Default::default() });
    }
    let theirs = format!("refs/remotes/{up}");
    let from = head(root).await?;
    let blocked = in_the_way(root, &theirs).await?;
    if !blocked.is_empty() {
        return Err(blocked_by(&blocked));
    }
    let merged = st.ahead > 0;
    let r = if merged {
        if !st.changed.is_empty() {
            return Err(uncommitted(&st.changed, "pulling"));
        }
        if let Some(files) = trial_merge(root, &theirs).await?
            && !files.is_empty()
        {
            return Err(conflicts(&files));
        }
        run(root, &["merge", "--ff", "--no-edit", "--no-autostash", "--no-overwrite-ignore", "--no-squash", "--commit", &theirs], SLOW).await
    } else {
        // Git checks every uncommitted file before it starts, and changes nothing when one is hit.
        run(root, &["merge", "--ff-only", "--no-autostash", "--no-overwrite-ignore", "--no-squash", &theirs], SLOW).await
    };
    let failed = match &r {
        Ok(r) => !r.ok,
        Err(_) => true,
    };
    if failed {
        // Back to exactly how it was; there were no uncommitted changes when a merge started.
        if merged && unfinished(root).await? == Some("merge") {
            run(root, &["merge", "--abort"], SLOW).await?;
        }
        let text = said(&r?);
        let low = text.to_ascii_lowercase();
        if low.contains("conflict") {
            return Err(conflicts(&[]));
        }
        if low.contains("local changes") && low.contains("would be overwritten") {
            return Err(uncommitted(&st.changed, "pulling"));
        }
        return Err(explain(&text, Kind::Other, false));
    }
    Ok(Moved { commits: st.behind, merged, ..moved(root, from).await? })
}

/* ------------------------------------------------------------ branches --- */

#[derive(Debug, Serialize, PartialEq)]
pub struct Branch {
    pub name: String,
    pub current: bool,
    /// Only online: this is the remote it's on.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub remote: Option<String>,
    /// Seconds since 1970 of its last commit.
    pub time: u64,
    /// Open in another folder (a git worktree), so it can't be opened here.
    pub elsewhere: bool,
}

pub(crate) async fn branches(root: &Path) -> ApiResult<Vec<Branch>> {
    let format = "--format=%(refname)%00%(committerdate:unix)%00%(HEAD)%00%(worktreepath)%00%(symref)";
    let r = run(root, &["for-each-ref", "--sort=-committerdate", format, "refs/heads", "refs/remotes"], QUICK).await?;
    if !r.ok {
        return Err(explain(&said(&r), Kind::Other, false));
    }
    let remotes = line(root, &["remote"]).await?.unwrap_or_default();
    let mut local: Vec<Branch> = Vec::new();
    let mut online: Vec<Branch> = Vec::new();
    for l in r.out.lines() {
        let f: Vec<&str> = l.split('\0').collect();
        let [full, time, current, folder, symref] = f[..] else { continue };
        let time = time.parse().unwrap_or(0);
        if let Some(name) = full.strip_prefix("refs/heads/") {
            let current = current == "*";
            local.push(Branch { name: name.into(), current, remote: None, time, elsewhere: !current && !folder.is_empty() });
        } else if symref.is_empty()
            && let Some(rest) = full.strip_prefix("refs/remotes/")
            && let Some(remote) = remotes.lines().find(|r| rest.strip_prefix(r).is_some_and(|x| x.starts_with('/')))
        {
            online.push(Branch { name: rest[remote.len() + 1..].into(), current: false, remote: Some(remote.into()), time, elsewhere: false });
        }
    }
    online.retain(|o| !local.iter().any(|l| l.name.eq_ignore_ascii_case(&o.name)));
    local.extend(online);
    local.truncate(MAX_BRANCHES);
    Ok(local)
}

/// A name for a new branch: what git accepts, minus what Windows can't store as a file.
fn check_branch_name(name: &str) -> ApiResult<String> {
    let n = name.trim();
    let bad = |m: &str| Err(coded(400, "name", m));
    if n.is_empty() {
        return bad("Give the branch a name.");
    }
    if n.chars().count() > MAX_BRANCH_NAME {
        return bad("That name is too long. Use 100 characters at most.");
    }
    if n.contains(char::is_whitespace) {
        return bad("A branch name can't have spaces. Use hyphens instead.");
    }
    if let Some(c) = n.chars().find(|c| c.is_control() || "\\:?*[]~^<>\"|'`$&;%!#(){}".contains(*c)) {
        return bad(&format!("A branch name can't have {} in it.", if c.is_control() { "that character".to_string() } else { c.to_string() }));
    }
    let part_ok = |p: &str| !p.is_empty() && !p.starts_with('.') && !p.ends_with('.') && !p.to_ascii_lowercase().ends_with(".lock") && !workspace::is_device(p);
    if n.starts_with('-') || n.starts_with("refs/") || n.contains("..") || n.contains("@{") || n == "@" || n.eq_ignore_ascii_case("HEAD") || !n.split('/').all(part_ok) {
        return bad("Git can't use that name. Use letters, numbers and hyphens, like new-header.");
    }
    Ok(n.to_string())
}

/// `new` next to the existing names. Windows ignores case, and `a` and `a/b` can't both exist.
fn name_is_free(new: &str, existing: &[Branch]) -> ApiResult<()> {
    let n = new.to_lowercase();
    for b in existing {
        let e = b.name.to_lowercase();
        if e == n {
            return Err(coded(409, "exists", format!("There is already a branch called {}.", b.name)));
        }
        if b.remote.is_none() && (e.starts_with(&format!("{n}/")) || n.starts_with(&format!("{e}/"))) {
            return Err(coded(409, "exists", format!("That name clashes with the branch {}. Choose another one.", b.name)));
        }
    }
    Ok(())
}

/// Makes a branch at the current commit and opens it. Uncommitted changes simply stay.
pub(crate) async fn create_branch(root: &Path, auth: &Auth, name: &str) -> ApiResult<Moved> {
    let name = check_branch_name(name)?;
    let lock = folder_lock(root);
    let _one_at_a_time = lock.lock().await;
    let st = repo_state(root, auth).await?;
    finished(&st)?;
    name_is_free(&name, &branches(root).await?)?;
    let valid = run(root, &["check-ref-format", "--branch", &name], QUICK).await?;
    if !valid.ok || valid.out.trim() != name {
        return Err(coded(400, "name", "Git can't use that name. Use letters, numbers and hyphens, like new-header."));
    }
    let from = head(root).await?;
    let r = run(root, &["switch", "--no-guess", "-c", &name], SLOW).await?;
    if !r.ok {
        return Err(explain(&said(&r), Kind::Other, false));
    }
    moved(root, from).await
}

/// Opens another branch. `remote`: it's only online, so a local copy that follows it is made.
pub(crate) async fn switch(root: &Path, auth: &Auth, name: &str, remote: Option<&str>) -> ApiResult<Moved> {
    let lock = folder_lock(root);
    let _one_at_a_time = lock.lock().await;
    let st = repo_state(root, auth).await?;
    finished(&st)?;
    let all = branches(root).await?;
    let Some(target) = all.iter().find(|b| b.name == name && b.remote.as_deref() == remote) else {
        return Err(coded(404, "missing", format!("There is no branch called {name}.")));
    };
    if target.current {
        return Ok(Moved { branch: st.branch, ..Default::default() });
    }
    if target.elsewhere {
        return Err(coded(409, "worktree", "This branch is already open in another folder on this PC."));
    }
    if !st.changed.is_empty() {
        return Err(uncommitted(&st.changed, "switching"));
    }
    if st.branch.is_none() && count(root, &["rev-list", "--count", "HEAD", "--not", "--branches", "--tags", "--remotes"]).await? > 0 {
        return Err(coded(409, "detached", "The commits you're on aren't on any branch, so switching would lose sight of them. Make a branch here first."));
    }
    let full = match remote {
        Some(r) => format!("refs/remotes/{r}/{name}"),
        None => format!("refs/heads/{name}"),
    };
    if st.head.is_some() {
        let blocked = in_the_way(root, &full).await?;
        if !blocked.is_empty() {
            return Err(blocked_by(&blocked));
        }
    }
    let from = head(root).await?;
    let mut a = vec!["switch", "--no-guess", "--no-overwrite-ignore", "--no-recurse-submodules"];
    let short = remote.map(|r| format!("{r}/{name}"));
    match &short {
        // `--track` before `-c`: the new branch follows the online one.
        Some(s) => {
            check_branch_name(name)?;
            a.extend(["--track", "-c", name, s]);
        }
        None => a.push(name),
    }
    let r = run(root, &a, SLOW).await?;
    let now = line(root, &["symbolic-ref", "--short", "-q", "HEAD"]).await?;
    // A failing post-checkout hook also gives an error, after the switch is done.
    if !r.ok && now.as_deref() != Some(name) {
        let text = said(&r);
        if text.contains("would be overwritten") {
            let files: Vec<String> = text.lines().filter(|l| l.starts_with('\t')).map(|l| l.trim().to_string()).collect();
            return Err(blocked_by(&files));
        }
        return Err(explain(&text, Kind::Other, false));
    }
    moved(root, from).await
}

/* ------------------------------------------------------------ commands --- */

fn open(ws: &State<'_, Workspaces>, root: &str) -> ApiResult<PathBuf> {
    workspace::open_root(&ws.folders(), root)
}

async fn with_signin(mut st: SyncState) -> SyncState {
    if st.auth == Some("none") && github::signin().await.is_some() {
        st.auth = Some("signin");
    }
    st
}

/// Starts keeping track of a folder with git. Only makes `.git`; the files stay as they are.
#[tauri::command]
pub async fn git_init(ws: State<'_, Workspaces>, root: String) -> ApiResult<SyncState> {
    let root = open(&ws, &root)?;
    let auth = Auth::current();
    let st = state_of(&root, &auth).await?;
    if !st.git {
        return Err(no_git());
    }
    if st.nested {
        return Err(coded(409, "nested", "This folder is inside another git repository already."));
    }
    if !st.repo {
        let r = run(&root, &["init", "-q", "-b", "main"], QUICK).await?;
        if !r.ok {
            return Err(explain(&said(&r), Kind::Other, false));
        }
    }
    state_of(&root, &auth).await
}

#[tauri::command]
pub async fn git_sync_state(ws: State<'_, Workspaces>, root: String) -> ApiResult<SyncState> {
    Ok(with_signin(state_of(&open(&ws, &root)?, &Auth::current()).await?).await)
}

/// Looks for newer commits online. Changes nothing in the folder.
#[tauri::command]
pub async fn git_fetch(ws: State<'_, Workspaces>, root: String) -> ApiResult<SyncState> {
    let root = open(&ws, &root)?;
    let auth = Auth::current();
    let lock = server_lock(&root);
    let _one_at_a_time = lock.lock().await;
    let st = repo_state(&root, &auth).await?;
    fetch(&root, &auth, &st).await?;
    Ok(with_signin(state_of(&root, &auth).await?).await)
}

#[tauri::command]
pub async fn git_push(ws: State<'_, Workspaces>, root: String) -> ApiResult<Pushed> {
    push(&open(&ws, &root)?, &Auth::current()).await
}

#[tauri::command]
pub async fn git_pull(ws: State<'_, Workspaces>, root: String) -> ApiResult<Moved> {
    pull(&open(&ws, &root)?, &Auth::current()).await
}

#[tauri::command]
pub async fn git_branches(ws: State<'_, Workspaces>, root: String) -> ApiResult<Vec<Branch>> {
    let root = open(&ws, &root)?;
    repo_state(&root, &Auth::current()).await?;
    branches(&root).await
}

#[tauri::command]
pub async fn git_switch(ws: State<'_, Workspaces>, root: String, name: String, remote: Option<String>) -> ApiResult<Moved> {
    switch(&open(&ws, &root)?, &Auth::current(), &name, remote.as_deref()).await
}

#[tauri::command]
pub async fn git_create_branch(ws: State<'_, Workspaces>, root: String, name: String) -> ApiResult<Moved> {
    create_branch(&open(&ws, &root)?, &Auth::current(), &name).await
}

#[cfg(test)]
#[path = "git_sync_tests.rs"]
mod tests;

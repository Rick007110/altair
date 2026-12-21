//! Tests for `git_sync.rs`, with real git and bare repositories in a temporary folder as the
//! server. Nothing here talks to the internet or sees this PC's git settings (`git::git_with`).

use std::fs;

use super::*;

const WEB: &str = "https://github.com";
const TOKEN: &str = "ghp_testtokentesttokentesttoken00000000";

fn plain() -> Auth {
    Auth { token: None, web: WEB.into() }
}

fn with_token() -> Auth {
    Auth { token: Some(TOKEN.into()), web: WEB.into() }
}

/// A folder with a bare repository (`server.git`), and two clones of it: `mine` and `other`.
struct World(PathBuf);

impl World {
    async fn new(name: &str) -> Self {
        let nanos = std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).unwrap().as_nanos();
        let dir = std::env::temp_dir().join(format!("altair-sync-{name}-{}-{nanos}", std::process::id()));
        fs::create_dir_all(&dir).unwrap();
        let w = World(dunce::canonicalize(&dir).unwrap());
        w.git("", &["init", "-q", "--bare", "-b", "main", "server.git"]).await;
        w.git("", &["init", "-q", "-b", "main", "mine"]).await;
        w.setup("mine").await;
        w.write("mine", "a.txt", "one\ntwo\nthree\n");
        w.write("mine", "b.txt", "b\n");
        w.write("mine", ".gitignore", ".env\n");
        w.commit("mine", "first").await;
        w.git("mine", &["remote", "add", "origin", "../server.git"]).await;
        w
    }

    /// Published, with a second clone.
    async fn shared(name: &str) -> Self {
        let w = World::new(name).await;
        push(&w.at("mine"), &plain()).await.unwrap();
        w.git("", &["clone", "-q", "server.git", "other"]).await;
        w.setup("other").await;
        w
    }

    fn at(&self, dir: &str) -> PathBuf {
        if dir.is_empty() { self.0.clone() } else { self.0.join(dir) }
    }

    async fn git(&self, dir: &str, a: &[&str]) -> String {
        let r = git(&self.at(dir), &args(a), SLOW).await.unwrap().unwrap();
        assert!(r.ok, "git {a:?}: {}{}", r.out, r.err);
        r.out.trim().to_string()
    }

    async fn setup(&self, dir: &str) {
        for (k, v) in [("user.name", "Test"), ("user.email", "test@example.invalid"), ("core.autocrlf", "false")] {
            self.git(dir, &["config", k, v]).await;
        }
    }

    fn write(&self, dir: &str, file: &str, text: &str) {
        let p = self.at(dir).join(file);
        fs::create_dir_all(p.parent().unwrap()).unwrap();
        fs::write(p, text).unwrap();
    }

    fn read(&self, dir: &str, file: &str) -> String {
        fs::read_to_string(self.at(dir).join(file)).unwrap()
    }

    async fn commit(&self, dir: &str, message: &str) {
        self.git(dir, &["add", "-A"]).await;
        self.git(dir, &["commit", "-q", "-m", message]).await;
    }

    /// A commit someone else put online.
    async fn from_other(&self, file: &str, text: &str) {
        self.write("other", file, text);
        self.commit("other", "theirs").await;
        self.git("other", &["push", "-q"]).await;
    }

    async fn state(&self, dir: &str) -> SyncState {
        state_of(&self.at(dir), &plain()).await.unwrap()
    }
}

impl Drop for World {
    fn drop(&mut self) {
        let _ = fs::remove_dir_all(&self.0);
    }
}

fn code<T: std::fmt::Debug>(r: ApiResult<T>) -> &'static str {
    r.unwrap_err().code.unwrap_or("none")
}

/* ----------------------------------------------------------- the token --- */

#[test]
fn only_github_over_https_gets_the_token() {
    for url in ["https://github.com/a/b.git", "https://GitHub.com/a/b", "https://github.com:443/a/b", "https://user@github.com/a/b"] {
        assert_eq!(kind_of(url, WEB), Kind::Github, "{url}");
    }
    for (url, kind) in [
        ("git@github.com:a/b.git", Kind::Ssh),
        ("ssh://git@github.com/a/b", Kind::Ssh),
        ("http://github.com/a/b", Kind::Other),
        ("https://github.com.evil.example/a/b", Kind::Https),
        ("https://github.com@evil.example/a/b", Kind::Https),
        ("https://gitlab.com/a/b", Kind::Https),
        ("https://github.com:8443/a/b", Kind::Https),
        ("https://gist.github.com/a", Kind::Https),
        (r"https://github.com\@evil.example/a", Kind::Https),
        ("D:/repos/x.git", Kind::Other),
        (r"C:\repos\x.git", Kind::Other),
        ("../server.git", Kind::Other),
        ("file:///c/x", Kind::Other),
    ] {
        assert_eq!(kind_of(url, WEB), kind, "{url}");
        assert!(with_token().for_urls(&[url.to_string()]).is_none(), "{url}");
        assert!(with_token().call(&[url.to_string()]).env.iter().all(|(_, v)| !v.contains(TOKEN)), "{url}");
    }
    // One address that isn't GitHub's, and nothing gets it.
    let both = ["https://github.com/a/b".to_string(), "https://evil.example/a/b".to_string()];
    assert!(with_token().for_urls(&both).is_none());
    assert!(with_token().for_urls(&[]).is_none());
}

#[test]
fn the_token_is_in_the_environment_only() {
    let extra = with_token().call(&["https://github.com/a/b".into()]);
    assert!(extra.config.iter().all(|c| !c.contains(TOKEN)));
    assert_eq!(extra.env.iter().filter(|(_, v)| v.contains(TOKEN)).count(), 1);
}

/// Git itself hands the token to github.com and to nobody else.
#[tokio::test]
async fn git_gives_the_token_to_github_only() {
    let extra = with_token().call(&["https://github.com/a/b".into()]);
    let ask = |host: &str| {
        let extra = Extra { stdin: Some(format!("protocol=https\nhost={host}\n\n")), ..extra.clone() };
        async move { git_with(&std::env::temp_dir(), &args(&["credential", "fill"]), QUICK, &extra).await.unwrap().unwrap() }
    };
    let r = ask("github.com").await;
    assert!(r.ok && r.out.contains(&format!("password={TOKEN}")), "{r:?}");
    for host in ["gitlab.com", "github.com.evil.example", "gist.github.com", "evil.example"] {
        let r = ask(host).await;
        assert!(!r.ok && !r.out.contains(TOKEN), "{host}: {r:?}");
    }
}

#[test]
fn secrets_are_taken_out_of_text() {
    let basic = base64::engine::general_purpose::STANDARD.encode(format!("x-access-token:{TOKEN}"));
    let text = format!("fatal: https://me:hunter2@example.com/x {TOKEN} Basic {basic} ghp_abcdefghijklmnopqrstuv github_pat_11ABCDEFG0123_xyz");
    let s = scrub(&text, Some(TOKEN));
    for secret in ["hunter2", TOKEN, &basic, "ghp_", "github_pat_"] {
        assert!(!s.contains(secret), "{secret} in {s}");
    }
    assert!(s.contains("https://example.com/x"));
}

/* ----------------------------------------------------------- git's words --- */

#[test]
fn errors_are_explained() {
    for (text, want) in [
        ("fatal: unable to access 'https://github.com/a/b/': Could not resolve host: github.com", "offline"),
        ("fatal: unable to access 'https://github.com/a/b/': Failed to connect to github.com port 443 after 21 ms: Couldn't connect to server", "offline"),
        ("remote: Invalid username or token. Password authentication is not supported.\nfatal: Authentication failed for 'https://github.com/a/b/'", "auth"),
        ("fatal: could not read Username for 'https://github.com': terminal prompts disabled", "auth"),
        ("remote: Permission to a/b.git denied to c.\nfatal: unable to access 'https://github.com/a/b/': The requested URL returned error: 403", "permission"),
        ("remote: Write access to repository not granted.\nfatal: unable to access: The requested URL returned error: 403", "permission"),
        ("remote: error: GH006: Protected branch update failed for refs/heads/main.\n ! [remote rejected] main -> main (protected branch hook declined)", "protected"),
        ("remote: error: GH013: Repository rule violations found for refs/heads/main.\n ! [remote rejected]", "protected"),
        ("remote: error: GH013: Repository rule violations found\nremote: - Push cannot contain secrets", "secret"),
        ("remote: error: GH001: Large files detected.", "large"),
        ("! [remote rejected] main -> main (refusing to allow a Personal Access Token to create or update workflow `.github/workflows/a.yml` without `workflow` scope)", "workflow"),
        ("! [rejected] main -> main (fetch first)\nerror: failed to push some refs", "behind"),
        ("remote: Repository not found.\nfatal: repository 'https://github.com/a/b/' not found", "missing"),
        ("git@github.com: Permission denied (publickey).\nfatal: Could not read from remote repository.", "ssh"),
        ("fatal: Unable to create 'x/.git/index.lock': File exists.", "busy"),
        ("fatal: 'x' is already used by worktree at 'C:/x'", "worktree"),
    ] {
        let e = explain(text, Kind::Github, true);
        assert_eq!(e.code, Some(want), "{text} → {}", e.message);
        assert_eq!(e.detail.as_deref(), Some(text));
    }
    let e = explain("hint: x\nerror: something new\n", Kind::Other, false);
    assert_eq!((e.code, e.message.as_str()), (None, "something new"));
}

/* ------------------------------------------------------- push and pull --- */

#[tokio::test]
async fn publishes_then_pushes() {
    let w = World::new("push").await;
    let st = w.state("mine").await;
    assert_eq!((st.upstream.as_deref(), st.ahead, st.kind), (None, 1, Some(Kind::Other)));
    let p = push(&w.at("mine"), &plain()).await.unwrap();
    assert_eq!((p.commits, p.branch.as_str()), (1, "main"));
    let st = w.state("mine").await;
    assert_eq!((st.upstream.as_deref(), st.ahead, st.behind), (Some("origin/main"), 0, 0));
    w.write("mine", "a.txt", "new\n");
    w.commit("mine", "second").await;
    assert_eq!(w.state("mine").await.ahead, 1);
    assert_eq!(push(&w.at("mine"), &plain()).await.unwrap().commits, 1);
    assert_eq!(push(&w.at("mine"), &plain()).await.unwrap().commits, 0, "nothing left");
    assert_eq!(w.git("server.git", &["rev-parse", "main"]).await, w.git("mine", &["rev-parse", "HEAD"]).await);
}

#[tokio::test]
async fn never_pushes_over_newer_commits() {
    let w = World::shared("behind").await;
    w.from_other("c.txt", "theirs\n").await;
    let online = w.git("server.git", &["rev-parse", "main"]).await;
    w.write("mine", "b.txt", "mine\n");
    w.commit("mine", "mine").await;
    // Even when the push settings ask for a forced push.
    w.git("mine", &["config", "remote.origin.push", "+refs/heads/*:refs/heads/*"]).await;
    assert_eq!(code(push(&w.at("mine"), &plain()).await), "behind");
    assert_eq!(w.git("server.git", &["rev-parse", "main"]).await, online);
    let m = pull(&w.at("mine"), &plain()).await.unwrap();
    assert!(m.merged && m.commits == 1);
    assert_eq!((w.read("mine", "b.txt").as_str(), w.read("mine", "c.txt").as_str()), ("mine\n", "theirs\n"));
    push(&w.at("mine"), &plain()).await.unwrap();
}

#[tokio::test]
async fn follows_a_branch_that_was_already_online() {
    let w = World::shared("known").await;
    w.git("mine", &["branch", "--unset-upstream"]).await;
    w.from_other("c.txt", "x\n").await;
    assert_eq!(code(push(&w.at("mine"), &plain()).await), "behind");
    assert_eq!(w.state("mine").await.upstream.as_deref(), Some("origin/main"));
}

#[tokio::test]
async fn pulls_beside_uncommitted_changes_but_not_over_them() {
    let w = World::shared("ff").await;
    w.write("mine", "b.txt", "working on it\n");
    w.from_other("a.txt", "theirs\n").await;
    let m = pull(&w.at("mine"), &plain()).await.unwrap();
    assert_eq!((m.files.as_slice(), m.merged), (&["a.txt".to_string()][..], false));
    assert_eq!((w.read("mine", "a.txt").as_str(), w.read("mine", "b.txt").as_str()), ("theirs\n", "working on it\n"));

    w.from_other("b.txt", "theirs too\n").await;
    let before = w.git("mine", &["rev-parse", "HEAD"]).await;
    assert_eq!(code(pull(&w.at("mine"), &plain()).await), "dirty");
    assert_eq!(w.read("mine", "b.txt"), "working on it\n");
    assert_eq!(w.git("mine", &["rev-parse", "HEAD"]).await, before);
}

#[tokio::test]
async fn a_conflict_leaves_the_folder_as_it_was() {
    let w = World::shared("conflict").await;
    w.from_other("a.txt", "one\nTHEIRS\nthree\n").await;
    w.write("mine", "a.txt", "one\nMINE\nthree\n");
    w.commit("mine", "mine").await;
    w.write("mine", "untracked.txt", "u\n");
    let before = (w.git("mine", &["rev-parse", "HEAD"]).await, w.git("mine", &["status", "--porcelain"]).await);
    let e = pull(&w.at("mine"), &plain()).await.unwrap_err();
    assert_eq!((e.code, e.detail.as_deref()), (Some("conflicts"), Some("a.txt")));
    assert_eq!(w.read("mine", "a.txt"), "one\nMINE\nthree\n");
    assert_eq!((w.git("mine", &["rev-parse", "HEAD"]).await, w.git("mine", &["status", "--porcelain"]).await), before);
    assert_eq!(w.state("mine").await.unfinished, None);
}

/// A merge that fails halfway (here: its hook says no) is taken back.
#[tokio::test]
async fn a_failed_merge_is_undone() {
    let w = World::shared("abort").await;
    w.from_other("c.txt", "theirs\n").await;
    w.write("mine", "b.txt", "mine\n");
    w.commit("mine", "mine").await;
    w.write("mine", ".git/hooks/commit-msg", "#!/bin/sh\necho no thanks >&2\nexit 1\n");
    let before = w.git("mine", &["rev-parse", "HEAD"]).await;
    assert!(pull(&w.at("mine"), &plain()).await.is_err());
    let st = w.state("mine").await;
    assert_eq!((st.unfinished, st.changed.len()), (None, 0));
    assert_eq!(w.git("mine", &["rev-parse", "HEAD"]).await, before);
    assert!(!w.at("mine").join("c.txt").exists());
}

#[tokio::test]
async fn pull_keeps_ignored_files() {
    let w = World::shared("ignored").await;
    w.write("mine", ".env", "SECRET=1\n");
    w.write("other", ".env", "theirs\n");
    w.git("other", &["add", "-f", ".env"]).await;
    w.git("other", &["commit", "-q", "-m", "env"]).await;
    w.git("other", &["push", "-q"]).await;
    assert_eq!(code(pull(&w.at("mine"), &plain()).await), "in-the-way");
    assert_eq!(w.read("mine", ".env"), "SECRET=1\n");
}

/* ------------------------------------------------------------ branches --- */

#[tokio::test]
async fn makes_and_switches_branches() {
    let w = World::shared("branches").await;
    let root = w.at("mine");
    w.write("mine", "a.txt", "half done\n");
    // A new branch takes uncommitted work along.
    assert_eq!(create_branch(&root, &plain(), "new-header").await.unwrap().branch.as_deref(), Some("new-header"));
    assert_eq!(w.read("mine", "a.txt"), "half done\n");
    // Switching away with it isn't allowed, and changes nothing.
    let e = switch(&root, &plain(), "main", None).await.unwrap_err();
    assert_eq!((e.code, e.detail.as_deref()), (Some("dirty"), Some("a.txt")));
    assert_eq!((w.state("mine").await.branch.as_deref(), w.read("mine", "a.txt").as_str()), (Some("new-header"), "half done\n"));
    w.commit("mine", "header").await;
    let m = switch(&root, &plain(), "main", None).await.unwrap();
    assert_eq!((m.branch.as_deref(), m.files.as_slice()), (Some("main"), &["a.txt".to_string()][..]));
    assert_eq!(w.read("mine", "a.txt"), "one\ntwo\nthree\n");
    for (name, want) in [("NEW-header", "exists"), ("main/x", "exists"), ("a b", "name")] {
        assert_eq!(code(create_branch(&root, &plain(), name).await), want, "{name}");
    }
    assert_eq!(code(switch(&root, &plain(), "nope", None).await), "missing");
    assert_eq!(code(switch(&root, &plain(), "--detach", None).await), "missing");
}

#[tokio::test]
async fn opens_a_branch_that_is_only_online() {
    let w = World::shared("online").await;
    w.git("other", &["switch", "-q", "-c", "feature/x"]).await;
    w.write("other", "x.txt", "x\n");
    w.commit("other", "x").await;
    w.git("other", &["push", "-q", "-u", "origin", "feature/x"]).await;
    let st = w.state("mine").await;
    fetch(&w.at("mine"), &plain(), &st).await.unwrap();
    let all = branches(&w.at("mine")).await.unwrap();
    assert_eq!(all.iter().map(|b| (b.name.as_str(), b.remote.as_deref())).collect::<Vec<_>>(), [("main", None), ("feature/x", Some("origin"))]);
    switch(&w.at("mine"), &plain(), "feature/x", Some("origin")).await.unwrap();
    let st = w.state("mine").await;
    assert_eq!((st.branch.as_deref(), st.upstream.as_deref()), (Some("feature/x"), Some("origin/feature/x")));
}

/// Git overwrites ignored files without asking; Altair doesn't let it.
#[tokio::test]
async fn switching_keeps_untracked_and_ignored_files() {
    let w = World::new("keep").await;
    let root = w.at("mine");
    w.git("mine", &["switch", "-q", "-c", "with-env"]).await;
    w.write("mine", ".env", "from the branch\n");
    w.write("mine", "notes/n.txt", "n\n");
    w.git("mine", &["add", "-f", ".env", "notes"]).await;
    w.git("mine", &["commit", "-q", "-m", "env"]).await;
    w.git("mine", &["switch", "-q", "main"]).await;
    w.write("mine", ".env", "MY SECRET\n");
    let e = switch(&root, &plain(), "with-env", None).await.unwrap_err();
    assert_eq!((e.code, e.detail.as_deref()), (Some("in-the-way"), Some(".env")));
    assert_eq!(w.read("mine", ".env"), "MY SECRET\n");
    fs::remove_file(root.join(".env")).unwrap();
    // A file where the branch has a folder.
    w.write("mine", "notes", "a file\n");
    assert_eq!(switch(&root, &plain(), "with-env", None).await.unwrap_err().detail.as_deref(), Some("notes"));
    fs::remove_file(root.join("notes")).unwrap();
    w.write("mine", "loose.txt", "stays\n");
    switch(&root, &plain(), "with-env", None).await.unwrap();
    assert_eq!(w.read("mine", "loose.txt"), "stays\n");
}

#[tokio::test]
async fn detached_commits_arent_left_behind() {
    let w = World::new("detached").await;
    let root = w.at("mine");
    w.git("mine", &["switch", "-q", "--detach"]).await;
    assert_eq!(w.state("mine").await.branch, None);
    assert_eq!(code(push(&root, &plain()).await), "detached");
    w.write("mine", "a.txt", "loose commit\n");
    w.commit("mine", "loose").await;
    assert_eq!(code(switch(&root, &plain(), "main", None).await), "detached");
    create_branch(&root, &plain(), "rescued").await.unwrap();
    switch(&root, &plain(), "main", None).await.unwrap();
}

#[test]
fn branch_names_are_checked() {
    for ok in ["new-header", "feature/login", "v1.2", "héllo", "a_b"] {
        assert_eq!(check_branch_name(ok).unwrap(), ok);
    }
    for bad in [
        "", " ", "a b", "-x", "--force", "a..b", "a.lock", "a/.b", "/a", "a/", "a//b", "HEAD", "@", "a@{1}", "a~1", "a^", "a:b", "a?", "a*", "a[b", "a\\b", "a\nb",
        "con", "feature/nul", "a<b", "x.", "refs/heads/x", "$(x)",
    ] {
        assert!(check_branch_name(bad).is_err(), "{bad:?}");
    }
    assert!(check_branch_name(&"x".repeat(101)).is_err());
}

/* ------------------------------------------------------- special folders --- */

#[tokio::test]
async fn folders_without_a_repository_a_commit_or_a_remote() {
    let w = World::new("plain").await;
    fs::create_dir_all(w.at("empty")).unwrap();
    let st = w.state("empty").await;
    assert_eq!((st.git, st.repo, st.nested), (true, false, false));
    assert_eq!(code(push(&w.at("empty"), &plain()).await), "no-repo");
    fs::create_dir_all(w.at("mine/sub")).unwrap();
    assert!(w.state("mine/sub").await.nested);

    w.git("", &["init", "-q", "-b", "main", "fresh"]).await;
    let st = w.state("fresh").await;
    assert_eq!((st.branch.as_deref(), st.head, st.remote), (Some("main"), None, None));
    assert_eq!(code(push(&w.at("fresh"), &plain()).await), "no-commits");
    w.git("mine", &["remote", "remove", "origin"]).await;
    assert_eq!(code(push(&w.at("mine"), &plain()).await), "no-remote");
    w.git("mine", &["remote", "add", "origin", "../gone.git"]).await;
    assert_eq!(code(push(&w.at("mine"), &plain()).await), "missing");
}

#[tokio::test]
async fn submodules_are_left_alone() {
    let w = World::shared("sub").await;
    w.git("", &["init", "-q", "--bare", "-b", "main", "lib.git"]).await;
    w.git("", &["clone", "-q", "lib.git", "lib"]).await;
    w.setup("lib").await;
    w.write("lib", "l.txt", "1\n");
    w.commit("lib", "l").await;
    w.git("lib", &["push", "-q", "-u", "origin", "HEAD:main"]).await;
    let root = w.at("mine");
    create_branch(&root, &plain(), "with-sub").await.unwrap();
    let url = w.at("lib.git").display().to_string();
    w.git("mine", &["-c", "protocol.file.allow=always", "submodule", "add", "-q", &url, "lib"]).await;
    w.setup("mine/lib").await;
    w.commit("mine", "sub").await;
    // Uncommitted work inside the submodule survives going away and back.
    w.write("mine", "lib/l.txt", "my work\n");
    assert!(w.state("mine").await.submodules);
    assert!(switch(&root, &plain(), "main", None).await.unwrap().submodules);
    assert_eq!(w.read("mine", "lib/l.txt"), "my work\n");
    switch(&root, &plain(), "with-sub", None).await.unwrap();
    assert_eq!(w.read("mine", "lib/l.txt"), "my work\n");
    // A submodule commit that isn't online stops the push.
    w.commit("mine/lib", "local only").await;
    w.git("mine", &["add", "lib"]).await;
    w.git("mine", &["commit", "-q", "-m", "bump"]).await;
    assert_eq!(code(push(&root, &plain()).await), "submodule");
}

/* --------------------------------------------------------------- hooks --- */

/// The hook runs with what git would give it, can stop the push, and doesn't see the token.
#[tokio::test]
async fn the_pre_push_hook_runs_without_the_token() {
    let w = World::shared("hook").await;
    let hook = "#!/bin/sh\nenv > hook-env.txt\necho \"$1 $2\" > hook-args.txt\ncat > hook-in.txt\nexit 0\n";
    w.write("mine", ".git/hooks/pre-push", hook);
    w.write("mine", "a.txt", "x\n");
    w.commit("mine", "x").await;
    let st = w.state("mine").await;
    pre_push(&w.at("mine"), &st, "refs/heads/main").await.unwrap();
    assert_eq!(w.read("mine", "hook-args.txt").trim(), format!("origin {}", w.git("mine", &["remote", "get-url", "origin"]).await));
    let (mine, theirs) = (w.git("mine", &["rev-parse", "HEAD"]).await, w.git("mine", &["rev-parse", "origin/main"]).await);
    assert_eq!(w.read("mine", "hook-in.txt").trim(), format!("refs/heads/main {mine} refs/heads/main {theirs}"));
    assert!(!w.read("mine", "hook-env.txt").contains("ALTAIR_GITHUB_TOKEN"));

    w.write("mine", ".git/hooks/pre-push", "#!/bin/sh\necho tests failed >&2\nexit 1\n");
    let e = pre_push(&w.at("mine"), &st, "refs/heads/main").await.unwrap_err();
    assert_eq!(e.code, Some("hook"));
    assert!(e.detail.unwrap().contains("tests failed"));
    // Without the token git runs it itself.
    assert!(push(&w.at("mine"), &plain()).await.is_err());
    // And with it, git runs none.
    let extra = with_token().call(&["https://github.com/a/b".into()]);
    w.write("mine", ".git/hooks/pre-commit", "#!/bin/sh\nexit 1\n");
    let r = git_with(&w.at("mine"), &args(&["commit", "-q", "--allow-empty", "-m", "x"]), SLOW, &extra).await.unwrap().unwrap();
    assert!(r.ok, "{r:?}");
}

/* ------------------------------------------------------------- commits --- */

/// "Commit first, then switch" with everything a folder can hold: edits, new files, deletions
/// (also one git already knows about) and a rename.
#[tokio::test]
async fn commits_deletions_and_renames() {
    let w = World::new("all").await;
    let root = w.at("mine");
    w.write("mine", "c.txt", "a long enough line to count as a rename\nand another\n");
    w.commit("mine", "c").await;
    w.git("mine", &["mv", "c.txt", "d.txt"]).await;
    w.git("mine", &["rm", "-q", "b.txt"]).await;
    fs::remove_file(root.join("a.txt")).unwrap();
    let files = w.state("mine").await.changed;
    assert_eq!(files.len(), 4, "{files:?}");
    git::commit(&root, &files, "everything").await.unwrap();
    assert!(w.state("mine").await.changed.is_empty());
}

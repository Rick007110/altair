//! Git for the Changes drawer (`docs/CONTRACT-changes.md`, section 2): the branch, what differs
//! from HEAD, a diff for the commit message, and a commit of exactly the files a chat changed.
//!
//! Git runs with no window and no prompts, in the workspace root. It never pushes, never uses
//! `-a`, and pathspecs are literal, so a file name can't widen what gets added.
//!
//! Push, pull and branches are in `git_sync.rs`, the GitHub account in `github.rs`.

use std::{path::Path, process::Stdio, time::Duration};

use serde::Serialize;
use tauri::State;

use crate::{
    ApiError, ApiResult, api_err, commands, git_sync,
    workspace::{self, Workspaces},
};

#[cfg(windows)]
const CREATE_NO_WINDOW: u32 = 0x0800_0000;
/// Status and diff give up after this long.
pub(crate) const QUICK: Duration = Duration::from_secs(10);
/// A commit may run hooks.
pub(crate) const SLOW: Duration = Duration::from_secs(60);
const MAX_DIFF: usize = 20 * 1024;
const MAX_MESSAGE: usize = 500;
/// The start of a new (untracked) file that goes into the diff for the commit message.
const NEW_FILE_PREVIEW: usize = 2048;

#[derive(Debug)]
pub(crate) struct Run {
    pub ok: bool,
    pub code: Option<i32>,
    pub out: String,
    pub err: String,
}

/// What one git command gets on top of the usual: config for that command only (`-c key=value`,
/// so never a secret), environment variables, and text on its standard input.
#[derive(Default, Clone)]
pub(crate) struct Extra {
    pub config: Vec<String>,
    pub env: Vec<(String, String)>,
    pub stdin: Option<String>,
}

/// Runs `git <args>` in `root`. `None` when git isn't installed (or can't start).
pub(crate) async fn git(root: &Path, args: &[String], timeout: Duration) -> ApiResult<Option<Run>> {
    git_with(root, args, timeout, &Extra::default()).await
}

/// `git`, with config, environment or input for this one command.
pub(crate) async fn git_with(root: &Path, args: &[String], timeout: Duration, extra: &Extra) -> ApiResult<Option<Run>> {
    let mut cmd = tokio::process::Command::new("git");
    cmd.args(["-c", "core.quotepath=off", "-c", "color.ui=false"])
        .args(extra.config.iter().flat_map(|c| ["-c", c.as_str()]))
        .args(args)
        .current_dir(root)
        .env("GIT_TERMINAL_PROMPT", "0")
        .env("GIT_LITERAL_PATHSPECS", "1")
        .env("GIT_OPTIONAL_LOCKS", "0")
        .env("GCM_INTERACTIVE", "never")
        .envs(extra.env.iter().map(|(k, v)| (k, v)))
        .stdin(if extra.stdin.is_some() { Stdio::piped() } else { Stdio::null() })
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .kill_on_drop(true);
    // Tests never see this PC's git settings, so they can't reach a real sign-in.
    #[cfg(test)]
    cmd.env("GIT_CONFIG_NOSYSTEM", "1").env("GIT_CONFIG_GLOBAL", "/dev/null");
    #[cfg(windows)]
    cmd.creation_flags(CREATE_NO_WINDOW);
    let mut child = match cmd.spawn() {
        Ok(c) => c,
        Err(_) => return Ok(None),
    };
    let pid = child.id();
    if let (Some(text), Some(mut pipe)) = (&extra.stdin, child.stdin.take()) {
        use tokio::io::AsyncWriteExt;
        // A git that doesn't read it all closes the pipe; its own answer says what's wrong.
        let _ = pipe.write_all(text.as_bytes()).await;
    }
    let waiting = child.wait_with_output();
    tokio::pin!(waiting);
    let output = match tokio::time::timeout(timeout, &mut waiting).await {
        Ok(done) => done.map_err(|e| api_err(500, format!("Could not run git: {e}")))?,
        Err(_) => {
            // Git's helpers and hooks too, not only git itself.
            if let Some(pid) = pid {
                commands::kill_pid_tree(pid).await;
            }
            return Err(api_err(504, format!("git took longer than {} s and was stopped.", timeout.as_secs())));
        }
    };
    Ok(Some(Run {
        ok: output.status.success(),
        code: output.status.code(),
        out: String::from_utf8_lossy(&output.stdout).into_owned(),
        err: String::from_utf8_lossy(&output.stderr).into_owned(),
    }))
}

pub(crate) fn args(list: &[&str]) -> Vec<String> {
    list.iter().map(|s| s.to_string()).collect()
}

/* ------------------------------------------------------------- status --- */

#[derive(Debug, Serialize, PartialEq)]
pub struct FileStatus {
    pub path: String,
    /// The two porcelain letters, e.g. ` M`, `??`, `A `.
    pub status: String,
}

#[derive(Debug, Serialize, Default, PartialEq)]
pub struct Status {
    pub repo: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub branch: Option<String>,
    pub dirty: usize,
    pub files: Vec<FileStatus>,
}

/// Parses `git status --porcelain=v1 -b -z`.
fn parse_status(out: &str) -> Status {
    let mut st = Status { repo: true, ..Default::default() };
    let mut parts = out.split('\0').filter(|p| !p.is_empty());
    while let Some(part) = parts.next() {
        if let Some(head) = part.strip_prefix("## ") {
            let name = head
                .strip_prefix("No commits yet on ")
                .or_else(|| head.strip_prefix("Initial commit on "))
                .unwrap_or(head);
            let name = name.split("...").next().unwrap_or(name);
            let name = name.split(" [").next().unwrap_or(name).trim();
            st.branch = (!name.is_empty() && !name.starts_with("HEAD (no branch)")).then(|| name.to_string());
            continue;
        }
        if part.len() < 4 {
            continue;
        }
        let (code, path) = part.split_at(3);
        let code = code[..2].to_string();
        // A rename or copy is followed by its old name.
        if code.starts_with('R') || code.starts_with('C') {
            parts.next();
        }
        st.files.push(FileStatus { path: path.to_string(), status: code });
    }
    st.dirty = st.files.len();
    st
}

pub(crate) fn has_git_dir(root: &Path) -> bool {
    root.join(".git").exists()
}

pub(crate) async fn status_of(root: &Path) -> ApiResult<Status> {
    if !has_git_dir(root) {
        return Ok(Status::default());
    }
    match git(root, &args(&["status", "--porcelain=v1", "-b", "-z", "--untracked-files=all", "--no-renames"]), QUICK).await? {
        Some(r) if r.ok => Ok(parse_status(&r.out)),
        // Not usable as a repository (or no git): no git section.
        _ => Ok(Status::default()),
    }
}

/* ------------------------------------------------------- paths / args --- */

/// The paths as git spells them (relative to the root, forward slashes), checked to be inside
/// the root and outside `.git`. Duplicates are dropped.
fn clean_paths(root: &Path, paths: &[String]) -> ApiResult<Vec<String>> {
    let mut out: Vec<String> = Vec::new();
    for p in paths {
        let (_, rel) = workspace::resolve(root, p, true)?;
        if rel == "." {
            return Err(api_err(400, "Only files can be committed, not the whole folder."));
        }
        if !out.iter().any(|o| o.eq_ignore_ascii_case(&rel)) {
            out.push(rel);
        }
    }
    Ok(out)
}

/// Of `wanted`, the ones git reports as changed, in git's spelling (Windows paths ignore case).
fn changed_only(wanted: &[String], status: &Status) -> Vec<String> {
    wanted
        .iter()
        .filter_map(|w| status.files.iter().find(|f| f.path.eq_ignore_ascii_case(w)).map(|f| f.path.clone()))
        .collect()
}

fn check_message(message: &str) -> ApiResult<String> {
    let m = message.trim();
    let n = m.chars().count();
    if n == 0 || n > MAX_MESSAGE {
        return Err(api_err(400, format!("The commit message must be 1 to {MAX_MESSAGE} characters.")));
    }
    Ok(m.to_string())
}

/// The paths `git add` can take: a deletion that is already staged is in neither the folder nor
/// the index, and `git add` refuses it. The commit itself still takes it.
fn addable(root: &Path, paths: &[String], status: &Status) -> Vec<String> {
    let staged_gone = |p: &String| status.files.iter().any(|f| &f.path == p && f.status == "D ") && !root.join(p).exists();
    paths.iter().filter(|p| !staged_gone(p)).cloned().collect()
}

/// `git add -- <paths>`.
fn add_args(paths: &[String]) -> Vec<String> {
    let mut a = args(&["add", "--"]);
    a.extend(paths.iter().cloned());
    a
}

/// `git commit --message=<m> -- <paths>`: only these paths, whatever else is staged.
fn commit_args(paths: &[String], message: &str) -> Vec<String> {
    let mut a = vec!["commit".to_string(), format!("--message={message}"), "--".to_string()];
    a.extend(paths.iter().cloned());
    a
}

fn diff_args(stat: bool, paths: &[String]) -> Vec<String> {
    let mut a = args(&["diff", "--no-ext-diff", "--no-textconv"]);
    if stat {
        a.push("--stat".into());
    }
    a.extend(args(&["HEAD", "--"]));
    a.extend(paths.iter().cloned());
    a
}

/// `s` cut to at most `max` bytes at a character boundary.
fn trim_to(s: &mut String, max: usize) -> bool {
    if s.len() <= max {
        return false;
    }
    let mut end = max;
    while !s.is_char_boundary(end) {
        end -= 1;
    }
    s.truncate(end);
    true
}

/* ----------------------------------------------------------- commands --- */

#[tauri::command]
pub async fn git_status(ws: State<'_, Workspaces>, root: String) -> ApiResult<Status> {
    let root = workspace::open_root(&ws.folders(), &root)?;
    status_of(&root).await
}

#[derive(Debug, Serialize)]
pub struct Diff {
    stat: String,
    diff: String,
}

#[tauri::command]
pub async fn git_diff(ws: State<'_, Workspaces>, root: String, paths: Vec<String>) -> ApiResult<Diff> {
    let root = workspace::open_root(&ws.folders(), &root)?;
    let st = status_of(&root).await?;
    if !st.repo {
        return Err(api_err(404, "This folder isn't a git repository."));
    }
    let paths = changed_only(&clean_paths(&root, &paths)?, &st);
    if paths.is_empty() {
        return Ok(Diff { stat: String::new(), diff: String::new() });
    }
    let is_new = |p: &String| st.files.iter().any(|f| &f.path == p && f.status == "??");
    let has_head = git(&root, &args(&["rev-parse", "--verify", "-q", "HEAD"]), QUICK).await?.is_some_and(|r| r.ok);
    let (tracked, fresh): (Vec<String>, Vec<String>) = paths.into_iter().partition(|p| has_head && !is_new(p));

    let mut stat = String::new();
    let mut diff = String::new();
    if !tracked.is_empty() {
        if let Some(r) = git(&root, &diff_args(true, &tracked), QUICK).await? {
            stat.push_str(&r.out);
        }
        if let Some(r) = git(&root, &diff_args(false, &tracked), QUICK).await? {
            diff.push_str(&r.out);
        }
    }
    // New files aren't in `git diff HEAD` (adding them to see would touch the index): their start.
    for p in &fresh {
        let text = workspace::resolve(&root, p, false)
            .ok()
            .and_then(|(full, _)| std::fs::read(full).ok())
            .map(|b| String::from_utf8_lossy(&b[..b.len().min(NEW_FILE_PREVIEW)]).into_owned())
            .unwrap_or_default();
        let lines = text.lines().count();
        stat.push_str(&format!(" {p} | new file, {lines}{} lines\n", if text.len() >= NEW_FILE_PREVIEW { "+" } else { "" }));
        diff.push_str(&format!("new file {p}\n"));
        for l in text.lines() {
            diff.push('+');
            diff.push_str(l);
            diff.push('\n');
        }
    }
    if trim_to(&mut diff, MAX_DIFF) {
        diff.push_str("\n[diff cut off]\n");
    }
    Ok(Diff { stat, diff })
}

#[derive(Debug, Serialize)]
pub struct Committed {
    pub output: String,
    pub commit: String,
}

#[tauri::command]
pub async fn git_commit(ws: State<'_, Workspaces>, root: String, paths: Vec<String>, message: String) -> ApiResult<Committed> {
    let root = workspace::open_root(&ws.folders(), &root)?;
    let message = check_message(&message)?;
    commit(&root, &paths, &message).await
}

pub(crate) async fn commit(root: &Path, paths: &[String], message: &str) -> ApiResult<Committed> {
    let lock = git_sync::folder_lock(root);
    let _one_at_a_time = lock.lock().await;
    let wanted = clean_paths(root, paths)?;
    if wanted.is_empty() {
        return Err(api_err(400, "No files to commit."));
    }
    let st = status_of(&root).await?;
    if !st.repo {
        return Err(api_err(404, "This folder isn't a git repository."));
    }
    let paths = changed_only(&wanted, &st);
    if paths.is_empty() {
        return Err(api_err(409, "Nothing to commit: these files are the same as in the last commit."));
    }
    let failed = |r: &Run| {
        let text = format!("{}{}", r.out, r.err).trim().to_string();
        if git_sync::no_identity(&text) {
            return ApiError { detail: Some(text), ..api_err(409, git_sync::NO_IDENTITY) };
        }
        api_err(409, if text.is_empty() { "git refused.".to_string() } else { text })
    };
    let to_add = addable(root, &paths, &st);
    let mut added = String::new();
    if !to_add.is_empty() {
        let add = git(root, &add_args(&to_add), SLOW).await?.ok_or_else(|| api_err(404, "git isn't installed."))?;
        if !add.ok {
            return Err(failed(&add));
        }
        added = add.out;
    }
    let commit = git(root, &commit_args(&paths, message), SLOW).await?.ok_or_else(|| api_err(404, "git isn't installed."))?;
    if !commit.ok {
        return Err(failed(&commit));
    }
    let hash = git(root, &args(&["rev-parse", "--short", "HEAD"]), QUICK).await?.map(|r| r.out.trim().to_string()).unwrap_or_default();
    let output = format!("{}{}{}", added, commit.out, commit.err).trim().to_string();
    Ok(Committed { output, commit: hash })
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::{fs, path::PathBuf};

    struct Temp(PathBuf);
    impl Temp {
        fn new(name: &str) -> Self {
            let nanos = std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).unwrap().as_nanos();
            let dir = std::env::temp_dir().join(format!("altair-git-{name}-{}-{nanos}", std::process::id()));
            fs::create_dir_all(&dir).unwrap();
            Temp(dunce::canonicalize(&dir).unwrap())
        }
    }
    impl Drop for Temp {
        fn drop(&mut self) {
            let _ = fs::remove_dir_all(&self.0);
        }
    }

    #[test]
    fn parses_porcelain_status() {
        let st = parse_status("## main...origin/main [ahead 1]\0 M src/a.ts\0?? new file.txt\0R  b.txt\0old b.txt\0 D gone.md\0");
        assert_eq!(st.branch.as_deref(), Some("main"));
        assert_eq!(st.dirty, 4);
        assert_eq!(st.files[0], FileStatus { path: "src/a.ts".into(), status: " M".into() });
        assert_eq!(st.files[1].path, "new file.txt");
        assert_eq!(st.files[2], FileStatus { path: "b.txt".into(), status: "R ".into() });
        assert_eq!(st.files[3].path, "gone.md");
        assert_eq!(parse_status("## No commits yet on trunk\0").branch.as_deref(), Some("trunk"));
        assert_eq!(parse_status("## HEAD (no branch)\0").branch, None);
    }

    #[test]
    fn builds_commands_that_only_touch_the_given_files() {
        let paths = vec!["src/a.ts".to_string(), "-rf".to_string(), "*.js".to_string()];
        assert_eq!(add_args(&paths), ["add", "--", "src/a.ts", "-rf", "*.js"]);
        let c = commit_args(&paths, "--amend fix things");
        assert_eq!(c, ["commit", "--message=--amend fix things", "--", "src/a.ts", "-rf", "*.js"]);
        for a in [add_args(&paths), commit_args(&paths, "m"), diff_args(true, &paths)] {
            assert!(!a.iter().any(|x| x == "push" || x == "-a" || x == "--all" || x == "--amend"), "{a:?}");
            // Everything after `--` is a path.
            let sep = a.iter().position(|x| x == "--").unwrap();
            assert_eq!(&a[sep + 1..], &paths[..]);
        }
    }

    #[test]
    fn paths_stay_in_the_root() {
        let t = Temp::new("paths");
        fs::write(t.0.join("a.txt"), "x").unwrap();
        assert_eq!(clean_paths(&t.0, &["a.txt".into(), "A.TXT".into(), r".\a.txt".into()]).unwrap(), ["a.txt"]);
        for bad in ["../x.txt", r"C:\Windows\win.ini", ".git/config", ""] {
            assert!(clean_paths(&t.0, &[bad.to_string()]).is_err(), "{bad}");
        }
    }

    #[test]
    fn messages_are_checked() {
        assert!(check_message("  ").is_err());
        assert!(check_message(&"x".repeat(501)).is_err());
        assert_eq!(check_message("  Fix the header \n").unwrap(), "Fix the header");
    }

    #[test]
    fn only_changed_paths_are_committed() {
        let st = parse_status("## main\0 M Src/A.ts\0?? b.txt\0");
        assert_eq!(changed_only(&["src/a.ts".into(), "c.txt".into(), "b.txt".into()], &st), ["Src/A.ts", "b.txt"]);
    }

    #[test]
    fn trims_at_a_char_boundary() {
        let mut s = "aé".repeat(10);
        assert!(trim_to(&mut s, 4));
        assert_eq!(s, "aéa");
    }

    /// The real thing, when git is installed: status, diff, and a commit of only the chat's file.
    #[tokio::test]
    async fn commits_only_the_given_files() {
        let t = Temp::new("repo");
        let root = t.0.clone();
        let Some(init) = git(&root, &args(&["init", "-q", "-b", "main"]), QUICK).await.unwrap() else { return };
        assert!(init.ok, "{}", init.err);
        for a in [["config", "user.email", "test@example.invalid"], ["config", "user.name", "Test"]] {
            git(&root, &args(&a), QUICK).await.unwrap();
        }
        assert!(status_of(&root).await.unwrap().files.is_empty());
        fs::write(root.join("mine.txt"), "chat\n").unwrap();
        fs::write(root.join("other.txt"), "not mine\n").unwrap();
        let st = status_of(&root).await.unwrap();
        assert!(st.repo);
        assert_eq!(st.branch.as_deref(), Some("main"));
        assert_eq!(st.dirty, 2);

        let paths = changed_only(&clean_paths(&root, &["mine.txt".into()]).unwrap(), &st);
        assert!(git(&root, &add_args(&paths), SLOW).await.unwrap().unwrap().ok);
        let c = git(&root, &commit_args(&paths, "Add mine"), SLOW).await.unwrap().unwrap();
        assert!(c.ok, "{}{}", c.out, c.err);
        let st = status_of(&root).await.unwrap();
        assert_eq!(st.files, [FileStatus { path: "other.txt".into(), status: "??".into() }], "the other file is untouched");

        // A literal pathspec: "*.txt" is a file name, not a pattern.
        let add = git(&root, &add_args(&["*.txt".to_string()]), SLOW).await.unwrap().unwrap();
        assert!(!add.ok);
        assert_eq!(status_of(&root).await.unwrap().files.len(), 1);

        // Not a repository: no git section.
        let plain = Temp::new("plain");
        assert_eq!(status_of(&plain.0).await.unwrap(), Status::default());
    }
}

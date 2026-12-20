//! The `run_command` tool and background processes, as `docs/CONTRACT-workspace.md` (section 3) describes.
//!
//! Commands run in PowerShell with no window. A command's whole process tree is killed on
//! timeout, on cancel and when the app exits. Every shell also goes into a Job Object that
//! kills what is left in it when its last handle closes, so nothing outlives the app, even
//! when the app crashes or is killed.

use std::{
    collections::HashMap,
    path::{Path, PathBuf},
    process::Stdio,
    sync::{
        Arc, Mutex, OnceLock,
        atomic::{AtomicU64, Ordering},
    },
    time::{Duration, SystemTime, UNIX_EPOCH},
};

use serde::Serialize;
use tauri::{State, ipc::Channel};
use tokio::{
    io::{AsyncRead, AsyncReadExt},
    process::{Child, Command},
    sync::watch,
    task::JoinHandle,
};

use crate::{
    ApiResult, api_err,
    workspace::{self, Workspaces},
};

const CREATE_NO_WINDOW: u32 = 0x0800_0000;
/// UTF-8 output and no progress bars.
/// UTF-8 output, no progress bars, and no color codes (PowerShell 7 colors errors otherwise).
const PREFIX: &str = "[Console]::OutputEncoding=[Text.Encoding]::UTF8; $ProgressPreference='SilentlyContinue'; if ($PSStyle) { $PSStyle.OutputRendering='PlainText' }; ";
/// Output kept per process.
const LOG_CAP: usize = 256 * 1024;
/// Output returned per call.
const OUTPUT_CAP: usize = 50 * 1024;
const DEFAULT_TIMEOUT: f64 = 60.0;
const MAX_TIMEOUT: f64 = 600.0;
/// How long `run_command` waits for a background command before returning.
const BACKGROUND_WAIT: Duration = Duration::from_secs(8);
/// After the shell exits, how long to wait for output still in the pipes.
const DRAIN: Duration = Duration::from_secs(3);

/// What the UI gets while a command runs.
#[derive(Clone, Debug, PartialEq, Serialize)]
#[serde(tag = "type", rename_all = "lowercase")]
pub enum CmdEvent {
    Out { text: String },
    Exit { code: Option<i32> },
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CmdResult {
    id: String,
    output: String,
    code: Option<i32>,
    running: bool,
    timed_out: bool,
    truncated: bool,
}

#[derive(Debug, Serialize)]
pub struct Output {
    output: String,
    running: bool,
    code: Option<i32>,
    truncated: bool,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ProcessInfo {
    id: String,
    command: String,
    cwd: String,
    running: bool,
    code: Option<i32>,
    /// Milliseconds since 1970.
    started_at: u64,
}

#[derive(Debug, Serialize)]
pub struct ProcessLog {
    output: String,
    running: bool,
    code: Option<i32>,
}

/* ---------------------------------------------------------------- log --- */

/// The last [`LOG_CAP`] bytes of a process's output. Offsets count every byte ever written.
#[derive(Default)]
struct Log {
    text: String,
    /// Offset of `text`'s first byte.
    start: usize,
    /// Where the last `command_output` stopped.
    cursor: usize,
    running: bool,
    code: Option<i32>,
}

/// The end of `s`, at most `max` bytes, cut at a character boundary.
fn tail(s: &str, max: usize) -> &str {
    let mut cut = s.len().saturating_sub(max);
    while !s.is_char_boundary(cut) {
        cut += 1;
    }
    &s[cut..]
}

impl Log {
    fn push(&mut self, text: &str) {
        self.text.push_str(text);
        if self.text.len() > LOG_CAP {
            let cut = self.text.len() - tail(&self.text, LOG_CAP).len();
            self.text.drain(..cut);
            self.start += cut;
        }
    }

    /// Output since the cursor (the newest [`OUTPUT_CAP`] bytes of it), and whether any was lost.
    /// Moves the cursor to the end.
    fn take(&mut self) -> (String, bool) {
        let from = self.cursor.max(self.start) - self.start;
        let new = &self.text[from..];
        let out = tail(new, OUTPUT_CAP);
        let truncated = self.cursor < self.start || out.len() < new.len();
        self.cursor = self.start + self.text.len();
        (out.to_string(), truncated)
    }
}

/// Turns byte chunks into text without splitting a character between chunks.
#[derive(Default)]
struct Utf8Stream {
    pending: Vec<u8>,
}

impl Utf8Stream {
    fn push(&mut self, bytes: &[u8]) -> String {
        self.pending.extend_from_slice(bytes);
        let mut out = String::new();
        loop {
            match std::str::from_utf8(&self.pending) {
                Ok(s) => {
                    out.push_str(s);
                    self.pending.clear();
                    return out;
                }
                Err(e) => {
                    let valid = e.valid_up_to();
                    out.push_str(std::str::from_utf8(&self.pending[..valid]).unwrap_or_default());
                    match e.error_len() {
                        Some(bad) => {
                            out.push('\u{fffd}');
                            self.pending.drain(..valid + bad);
                        }
                        // An unfinished character: keep it for the next chunk.
                        None => {
                            self.pending.drain(..valid);
                            return out;
                        }
                    }
                }
            }
        }
    }

    fn finish(&mut self) -> String {
        let rest = String::from_utf8_lossy(&self.pending).into_owned();
        self.pending.clear();
        rest
    }
}

/* ---------------------------------------------------------------- job --- */

/// A Windows Job Object with `JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE`: when its handle closes (on drop,
/// or by the OS when the app ends in any way), every process still in it is terminated.
/// Children of a process in the job are in it too (breaking away isn't allowed).
struct Job(windows_sys::Win32::Foundation::HANDLE);

// SAFETY: a job handle is a kernel handle; the job functions may be called from any thread.
unsafe impl Send for Job {}
unsafe impl Sync for Job {}

impl Job {
    fn new() -> std::io::Result<Job> {
        use windows_sys::Win32::System::JobObjects::{
            CreateJobObjectW, JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE, JOBOBJECT_EXTENDED_LIMIT_INFORMATION,
            JobObjectExtendedLimitInformation, SetInformationJobObject,
        };
        // SAFETY: no security attributes and no name; the handle is checked before use.
        let handle = unsafe { CreateJobObjectW(std::ptr::null(), std::ptr::null()) };
        if handle.is_null() {
            return Err(std::io::Error::last_os_error());
        }
        let job = Job(handle);
        // SAFETY: an all-zero JOBOBJECT_EXTENDED_LIMIT_INFORMATION is valid (no limits).
        let mut info: JOBOBJECT_EXTENDED_LIMIT_INFORMATION = unsafe { std::mem::zeroed() };
        info.BasicLimitInformation.LimitFlags = JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE;
        // SAFETY: `info` is the struct this information class expects, with its size.
        let ok = unsafe {
            SetInformationJobObject(
                job.0,
                JobObjectExtendedLimitInformation,
                (&raw const info).cast(),
                size_of::<JOBOBJECT_EXTENDED_LIMIT_INFORMATION>() as u32,
            )
        };
        if ok == 0 {
            return Err(std::io::Error::last_os_error());
        }
        Ok(job)
    }

    /// Puts a process (and the children it starts from now on) in the job.
    fn assign(&self, process: std::os::windows::io::RawHandle) -> bool {
        // SAFETY: both handles are valid for the duration of the call.
        unsafe { windows_sys::Win32::System::JobObjects::AssignProcessToJobObject(self.0, process.cast()) != 0 }
    }

    /// Terminates every process in the job, then waits (up to `limit`) until they are gone.
    fn terminate(&self, limit: Duration) {
        // SAFETY: a valid job handle.
        unsafe { windows_sys::Win32::System::JobObjects::TerminateJobObject(self.0, 1) };
        let deadline = std::time::Instant::now() + limit;
        while self.active().is_some_and(|n| n > 0) && std::time::Instant::now() < deadline {
            std::thread::sleep(Duration::from_millis(20));
        }
    }

    /// How many processes in the job are still alive.
    fn active(&self) -> Option<u32> {
        use windows_sys::Win32::System::JobObjects::{
            JOBOBJECT_BASIC_ACCOUNTING_INFORMATION, JobObjectBasicAccountingInformation, QueryInformationJobObject,
        };
        // SAFETY: all-zero is a valid value of this plain struct, which the call fills in.
        let mut info: JOBOBJECT_BASIC_ACCOUNTING_INFORMATION = unsafe { std::mem::zeroed() };
        // SAFETY: `info` is the struct this information class expects, with its size.
        let ok = unsafe {
            QueryInformationJobObject(
                self.0,
                JobObjectBasicAccountingInformation,
                (&raw mut info).cast(),
                size_of::<JOBOBJECT_BASIC_ACCOUNTING_INFORMATION>() as u32,
                std::ptr::null_mut(),
            )
        };
        (ok != 0).then_some(info.ActiveProcesses)
    }
}

impl Drop for Job {
    fn drop(&mut self) {
        // SAFETY: the handle is ours and closed only here. Closing it kills what is left in the job.
        unsafe { windows_sys::Win32::Foundation::CloseHandle(self.0) };
    }
}

/* ---------------------------------------------------------- processes --- */

struct Proc {
    command: String,
    cwd: String,
    started_at: u64,
    /// For newest-first order when two start in the same millisecond.
    seq: u64,
    pid: Option<u32>,
    /// Whether the shell went into the app's job (then it dies with the app even if `kill_all` never runs).
    in_job: bool,
    background: bool,
    log: Mutex<Log>,
    done: watch::Sender<bool>,
}

impl Proc {
    fn running(&self) -> bool {
        self.log.lock().unwrap().running
    }

    async fn wait_done(&self, limit: Duration) -> bool {
        let mut done = self.done.subscribe();
        tokio::time::timeout(limit, async move {
            let _ = done.wait_for(|d| *d).await;
        })
        .await
        .is_ok()
    }
}

/// Every command that runs, by id. Foreground ones are forgotten when they finish.
pub struct Processes {
    procs: Mutex<HashMap<String, Arc<Proc>>>,
    seq: AtomicU64,
    /// Held for the app's lifetime: every shell goes in, and the OS kills them all when it closes.
    job: Option<Job>,
    /// Set by [`Processes::kill_all`], and held while it runs, so a second call waits for the first.
    closed: Mutex<bool>,
}

impl Default for Processes {
    fn default() -> Self {
        Processes { procs: Mutex::default(), seq: AtomicU64::default(), job: Job::new().ok(), closed: Mutex::new(false) }
    }
}

pub type Sink = Arc<dyn Fn(CmdEvent) + Send + Sync>;

pub struct Spec {
    pub id: String,
    pub command: String,
    pub cwd: PathBuf,
    pub background: bool,
    /// How long to wait before returning: the timeout, or [`BACKGROUND_WAIT`].
    pub wait: Duration,
}

/// `%SystemRoot%\System32\…`, so nothing in the workspace or on PATH can stand in for it.
fn system32(rel: &str) -> PathBuf {
    let root = std::env::var_os("SystemRoot").map_or_else(|| PathBuf::from(r"C:\Windows"), PathBuf::from);
    root.join("System32").join(rel)
}

/// `pwsh.exe` if it's on PATH, otherwise Windows PowerShell.
fn shell() -> &'static Path {
    static SHELL: OnceLock<PathBuf> = OnceLock::new();
    SHELL.get_or_init(|| {
        std::env::var_os("PATH")
            .and_then(|paths| std::env::split_paths(&paths).map(|dir| dir.join("pwsh.exe")).find(|p| p.is_absolute() && p.is_file()))
            .unwrap_or_else(|| system32(r"WindowsPowerShell\v1.0\powershell.exe"))
    })
}

fn now_ms() -> u64 {
    SystemTime::now().duration_since(UNIX_EPOCH).map(|d| d.as_millis() as u64).unwrap_or_default()
}

fn taskkill(pid: u32) -> std::process::Command {
    use std::os::windows::process::CommandExt;
    let mut cmd = std::process::Command::new(system32("taskkill.exe"));
    cmd.args(["/T", "/F", "/PID", &pid.to_string()])
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .creation_flags(CREATE_NO_WINDOW);
    cmd
}

async fn kill_tree(proc: &Proc) {
    if let Some(pid) = proc.pid.filter(|_| proc.running()) {
        let _ = Command::from(taskkill(pid)).status().await;
    }
}

/// Reads one pipe into the log and the UI until it closes.
async fn pump(mut pipe: impl AsyncRead + Unpin, proc: Arc<Proc>, sink: Sink) {
    let emit = |text: String| {
        if !text.is_empty() {
            proc.log.lock().unwrap().push(&text);
            sink(CmdEvent::Out { text });
        }
    };
    let mut buf = vec![0u8; 8192];
    let mut utf8 = Utf8Stream::default();
    let mut first = true;
    loop {
        let n = match pipe.read(&mut buf).await {
            Ok(0) | Err(_) => break,
            Ok(n) => n,
        };
        let mut text = utf8.push(&buf[..n]);
        // Windows PowerShell may start UTF-8 output with a byte order mark.
        if first && !text.is_empty() {
            first = false;
            if let Some(rest) = text.strip_prefix('\u{feff}') {
                text = rest.to_string();
            }
        }
        emit(text);
    }
    emit(utf8.finish());
}

/// Waits for the shell to exit and its output to be read, then reports the exit.
async fn watch_exit(mut child: Child, readers: Vec<JoinHandle<()>>, proc: Arc<Proc>, sink: Sink) {
    let code = child.wait().await.ok().and_then(|s| s.code());
    // A grandchild that kept the pipes open doesn't hold this up for long.
    let _ = tokio::time::timeout(DRAIN, futures_util::future::join_all(readers)).await;
    {
        let mut log = proc.log.lock().unwrap();
        log.running = false;
        log.code = code;
    }
    sink(CmdEvent::Exit { code });
    proc.done.send_replace(true);
}

impl Processes {
    fn get(&self, id: &str) -> Option<Arc<Proc>> {
        self.procs.lock().unwrap().get(id).cloned()
    }

    pub async fn run(&self, spec: Spec, sink: Sink) -> ApiResult<CmdResult> {
        if self.get(&spec.id).is_some_and(|p| p.running()) {
            return Err(api_err(409, format!("A command with id {} is already running.", spec.id)));
        }
        if *self.closed.lock().unwrap() {
            return Err(api_err(503, "Altair is closing."));
        }
        let mut child = Command::new(shell())
            .args(["-NoLogo", "-NoProfile", "-NonInteractive", "-Command"])
            .arg(format!("{PREFIX}{}", spec.command))
            .current_dir(&spec.cwd)
            // Tools like npm and git leave out color codes when this is set.
            .env("NO_COLOR", "1")
            .stdin(Stdio::null())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .creation_flags(CREATE_NO_WINDOW)
            .spawn()
            .map_err(|e| api_err(500, format!("Could not start PowerShell: {e}")))?;
        // Right after the spawn: PowerShell takes far longer to start up than this takes,
        // so whatever the command starts is created inside the job.
        let in_job = match (&self.job, child.raw_handle()) {
            (Some(job), Some(handle)) => job.assign(handle),
            _ => false,
        };

        let proc = Arc::new(Proc {
            command: spec.command,
            cwd: spec.cwd.display().to_string(),
            started_at: now_ms(),
            seq: self.seq.fetch_add(1, Ordering::Relaxed),
            pid: child.id(),
            in_job,
            background: spec.background,
            log: Mutex::new(Log { running: true, ..Log::default() }),
            done: watch::channel(false).0,
        });
        self.procs.lock().unwrap().insert(spec.id.clone(), proc.clone());
        let mut readers = Vec::new();
        if let Some(out) = child.stdout.take() {
            readers.push(tokio::spawn(pump(out, proc.clone(), sink.clone())));
        }
        if let Some(err) = child.stderr.take() {
            readers.push(tokio::spawn(pump(err, proc.clone(), sink.clone())));
        }
        tokio::spawn(watch_exit(child, readers, proc.clone(), sink));

        let finished = proc.wait_done(spec.wait).await;
        let timed_out = !finished && !spec.background;
        if timed_out {
            kill_tree(&proc).await;
            proc.wait_done(Duration::from_secs(5)).await;
        }
        let (output, truncated, running, code) = {
            let mut log = proc.log.lock().unwrap();
            let (output, truncated) = log.take();
            (output, truncated, log.running, log.code)
        };
        if !spec.background {
            let mut procs = self.procs.lock().unwrap();
            if procs.get(&spec.id).is_some_and(|p| Arc::ptr_eq(p, &proc)) {
                procs.remove(&spec.id);
            }
        }
        Ok(CmdResult { id: spec.id, output, code, running, timed_out, truncated })
    }

    pub async fn cancel(&self, id: &str) {
        if let Some(proc) = self.get(id) {
            kill_tree(&proc).await;
        }
    }

    pub fn output(&self, id: &str) -> ApiResult<Output> {
        let proc = self.get(id).ok_or_else(|| unknown(id))?;
        let mut log = proc.log.lock().unwrap();
        let (output, truncated) = log.take();
        Ok(Output { output, running: log.running, code: log.code, truncated })
    }

    pub fn list(&self) -> Vec<ProcessInfo> {
        let mut procs: Vec<(String, Arc<Proc>)> =
            self.procs.lock().unwrap().iter().filter(|(_, p)| p.background).map(|(id, p)| (id.clone(), p.clone())).collect();
        procs.sort_by_key(|(_, p)| std::cmp::Reverse((p.started_at, p.seq)));
        procs
            .into_iter()
            .map(|(id, p)| {
                let log = p.log.lock().unwrap();
                ProcessInfo { id, command: p.command.clone(), cwd: p.cwd.clone(), running: log.running, code: log.code, started_at: p.started_at }
            })
            .collect()
    }

    pub fn log(&self, id: &str) -> ApiResult<ProcessLog> {
        let proc = self.get(id).ok_or_else(|| unknown(id))?;
        let log = proc.log.lock().unwrap();
        Ok(ProcessLog { output: log.text.clone(), running: log.running, code: log.code })
    }

    pub async fn remove(&self, id: &str) {
        let proc = self.procs.lock().unwrap().remove(id);
        if let Some(proc) = proc {
            kill_tree(&proc).await;
        }
    }

    /// Kills every process tree still running (when the app exits) and returns once they are gone.
    /// A second call waits for the first and then does nothing; no command starts after it.
    pub fn kill_all(&self) {
        let mut closed = self.closed.lock().unwrap();
        if *closed {
            return;
        }
        *closed = true;
        // Everything in the job, including children whose parent already exited.
        if let Some(job) = &self.job {
            job.terminate(Duration::from_secs(3));
        }
        // Whatever couldn't be put in the job, one tree at a time (taskkill waits for its kills).
        let procs: Vec<Arc<Proc>> = self.procs.lock().unwrap().values().cloned().collect();
        for proc in procs.iter().filter(|p| !p.in_job) {
            if let Some(pid) = proc.pid.filter(|_| proc.running()) {
                let _ = taskkill(pid).status();
            }
        }
    }
}

fn unknown(id: &str) -> crate::ApiError {
    api_err(404, format!("No command with id {id}."))
}

/* ------------------------------------------------- shared with mcp/ --- */

impl Processes {
    /// Puts a process started elsewhere (a local MCP server) into the app's job, so it and
    /// everything it starts die with the app, even on a crash.
    pub fn adopt(&self, child: &Child) -> bool {
        match (&self.job, child.raw_handle()) {
            (Some(job), Some(handle)) => job.assign(handle),
            _ => false,
        }
    }
}

/// Kills a process and everything it started, and waits until taskkill is done.
pub async fn kill_pid_tree(pid: u32) {
    let _ = Command::from(taskkill(pid)).status().await;
}

/* ----------------------------------------------------------- commands --- */

#[tauri::command]
#[allow(clippy::too_many_arguments)]
pub async fn run_command(
    ws: State<'_, Workspaces>,
    procs: State<'_, Processes>,
    root: String,
    id: String,
    command: String,
    cwd: Option<String>,
    timeout: Option<f64>,
    background: Option<bool>,
    on_event: Channel<CmdEvent>,
) -> ApiResult<CmdResult> {
    let root = workspace::open_root(&ws.folders(), &root)?;
    let (dir, rel) = workspace::resolve(&root, cwd.as_deref().unwrap_or(""), false)?;
    if !dir.is_dir() {
        return Err(api_err(400, format!("{rel} is not a folder.")));
    }
    if command.trim().is_empty() {
        return Err(api_err(400, "The command is empty."));
    }
    let id = id.trim().to_string();
    if id.is_empty() {
        return Err(api_err(400, "The command needs an id."));
    }
    let background = background.unwrap_or(false);
    let secs = timeout.filter(|t| t.is_finite() && *t > 0.0).unwrap_or(DEFAULT_TIMEOUT).min(MAX_TIMEOUT);
    let wait = if background { BACKGROUND_WAIT } else { Duration::from_secs_f64(secs) };
    let sink: Sink = Arc::new(move |e| {
        let _ = on_event.send(e);
    });
    procs.run(Spec { id, command, cwd: dir, background, wait }, sink).await
}

#[tauri::command]
pub async fn cancel_command(procs: State<'_, Processes>, id: String) -> ApiResult<()> {
    procs.cancel(&id).await;
    Ok(())
}

#[tauri::command]
pub fn command_output(procs: State<'_, Processes>, id: String) -> ApiResult<Output> {
    procs.output(&id)
}

#[tauri::command]
pub fn list_processes(procs: State<'_, Processes>) -> Vec<ProcessInfo> {
    procs.list()
}

#[tauri::command]
pub fn process_log(procs: State<'_, Processes>, id: String) -> ApiResult<ProcessLog> {
    procs.log(&id)
}

#[tauri::command]
pub async fn remove_process(procs: State<'_, Processes>, id: String) -> ApiResult<()> {
    procs.remove(&id).await;
    Ok(())
}

#[cfg(test)]
mod tests {
    use std::time::Instant;

    use super::*;

    type Events = Arc<Mutex<Vec<CmdEvent>>>;

    fn collector() -> (Sink, Events) {
        let events: Events = Arc::default();
        let into = events.clone();
        (Arc::new(move |e| into.lock().unwrap().push(e)), events)
    }

    fn spec(id: &str, command: &str, background: bool, wait: Duration) -> Spec {
        Spec { id: id.into(), command: command.into(), cwd: std::env::temp_dir(), background, wait }
    }

    /// Polls `check` for up to 15 s.
    async fn eventually(mut check: impl FnMut() -> bool) -> bool {
        for _ in 0..150 {
            if check() {
                return true;
            }
            tokio::time::sleep(Duration::from_millis(100)).await;
        }
        false
    }

    fn alive(pid: u32) -> bool {
        let out = std::process::Command::new(system32("tasklist.exe"))
            .args(["/FI", &format!("PID eq {pid}"), "/FO", "CSV", "/NH"])
            .output()
            .unwrap();
        String::from_utf8_lossy(&out.stdout).contains(&format!("\"{pid}\""))
    }

    #[test]
    fn closing_the_job_kills_its_processes() {
        use std::os::windows::{io::AsRawHandle, process::CommandExt};
        let job = Job::new().unwrap();
        let mut child = std::process::Command::new(system32("PING.EXE"))
            .args(["-n", "30", "127.0.0.1"])
            .stdout(Stdio::null())
            .creation_flags(CREATE_NO_WINDOW)
            .spawn()
            .unwrap();
        assert!(job.assign(child.as_raw_handle()));
        assert_eq!(job.active(), Some(1));
        let pid = child.id();
        assert!(alive(pid));
        drop(job);
        let started = Instant::now();
        while child.try_wait().unwrap().is_none() {
            assert!(started.elapsed() < Duration::from_secs(2), "ping {pid} outlived its job");
            std::thread::sleep(Duration::from_millis(20));
        }
        drop(child);
        assert!(!alive(pid));
    }

    #[test]
    fn log_keeps_the_newest_output() {
        let mut log = Log::default();
        log.push("héllo ");
        assert_eq!(log.take(), ("héllo ".into(), false));
        assert_eq!(log.take(), (String::new(), false));
        log.push("world");
        assert_eq!(log.take(), ("world".into(), false));

        // Past the cap the start goes, cut at a character boundary, and the reader is told.
        log.push(&"é".repeat(LOG_CAP));
        assert_eq!(log.text.len(), LOG_CAP);
        let (out, truncated) = log.take();
        assert!(truncated);
        assert_eq!(out.len(), OUTPUT_CAP);
        assert!(out.chars().all(|c| c == 'é'));

        // Everything is still kept, but more than 50 KB came since the last call.
        log.push(&"a".repeat(OUTPUT_CAP + 10));
        let (out, truncated) = log.take();
        assert_eq!((out.len(), truncated), (OUTPUT_CAP, true));
        log.push("x");
        assert_eq!(log.take(), ("x".into(), false));
        assert_eq!(tail("aé", 1), "");
        assert_eq!(tail("aé", 2), "é");
    }

    #[test]
    fn decodes_characters_split_across_chunks() {
        let mut s = Utf8Stream::default();
        let mut out = String::new();
        for b in "aé€😀".as_bytes() {
            out.push_str(&s.push(&[*b]));
        }
        out.push_str(&s.finish());
        assert_eq!(out, "aé€😀");
        assert_eq!(s.push(b"a\xffb"), "a\u{fffd}b");
        assert_eq!(s.push(b"\xe2\x82"), "");
        assert_eq!(s.finish(), "\u{fffd}");
    }

    #[test]
    fn serializes_as_the_contract_says() {
        let out = serde_json::to_value(CmdEvent::Out { text: "hi".into() }).unwrap();
        assert_eq!(out, serde_json::json!({ "type": "out", "text": "hi" }));
        let exit = serde_json::to_value(CmdEvent::Exit { code: None }).unwrap();
        assert_eq!(exit, serde_json::json!({ "type": "exit", "code": null }));
        let result = CmdResult { id: "a".into(), output: String::new(), code: Some(0), running: false, timed_out: true, truncated: false };
        let mut keys: Vec<String> = serde_json::to_value(result).unwrap().as_object().unwrap().keys().cloned().collect();
        keys.sort();
        assert_eq!(keys, ["code", "id", "output", "running", "timedOut", "truncated"]);
        let info = ProcessInfo { id: "a".into(), command: "c".into(), cwd: "d".into(), running: true, code: None, started_at: 1 };
        assert!(serde_json::to_value(info).unwrap().get("startedAt").is_some());
    }

    #[tokio::test]
    async fn runs_a_command_and_reports_its_exit_code() {
        let procs = Processes::default();
        let (sink, events) = collector();
        let command = "Write-Output 'hi there'; [Console]::Error.WriteLine('to stderr'); Write-Output 'say \"héllo\"'; \
                       Write-Output (Get-Location).Path; exit 3";
        let r = procs.run(spec("fg", command, false, Duration::from_secs(60)), sink).await.unwrap();
        assert_eq!((r.id.as_str(), r.code, r.running, r.timed_out, r.truncated), ("fg", Some(3), false, false, false));
        for part in ["hi there", "to stderr", "say \"héllo\""] {
            assert!(r.output.contains(part), "{part:?} in {:?}", r.output);
        }
        let cwd = dunce::canonicalize(std::env::temp_dir()).unwrap().display().to_string().to_lowercase();
        assert!(r.output.to_lowercase().contains(cwd.trim_end_matches('\\')), "{:?}", r.output);

        // The events carry the same output, then the exit.
        let events = events.lock().unwrap().clone();
        assert_eq!(events.last(), Some(&CmdEvent::Exit { code: Some(3) }));
        let streamed: String = events.iter().filter_map(|e| if let CmdEvent::Out { text } = e { Some(text.as_str()) } else { None }).collect();
        assert_eq!(streamed.len(), r.output.len());

        // Foreground commands aren't kept.
        assert!(procs.list().is_empty());
        assert_eq!(procs.output("fg").unwrap_err().status, 404);
        let (sink, _) = collector();
        assert_eq!(procs.run(spec("ok", "Write-Output fine", false, Duration::from_secs(60)), sink).await.unwrap().code, Some(0));
    }

    #[tokio::test]
    async fn kills_the_whole_tree_on_timeout() {
        let procs = Processes::default();
        let (sink, events) = collector();
        let command = "$p = Start-Process ping.exe -ArgumentList '-n','60','127.0.0.1' -NoNewWindow -PassThru; \
                       Write-Output \"pid=$($p.Id)\"; Start-Sleep -Seconds 60";
        let started = Instant::now();
        let r = procs.run(spec("slow", command, false, Duration::from_secs(4)), sink).await.unwrap();
        assert!(started.elapsed() < Duration::from_secs(15), "{:?}", started.elapsed());
        assert!(r.timed_out && !r.running, "{r:?}");
        assert!(matches!(events.lock().unwrap().last(), Some(CmdEvent::Exit { .. })));
        let pid: u32 = r.output.split("pid=").nth(1).and_then(|s| s.split_whitespace().next()).and_then(|s| s.parse().ok()).expect("ping's pid");
        assert!(eventually(|| !alive(pid)).await, "ping {pid} is still running");
    }

    #[tokio::test]
    async fn runs_in_the_background() {
        let procs = Processes::default();
        let (sink, events) = collector();
        let command = "Write-Output first; Start-Sleep -Seconds 6; Write-Output second; Start-Sleep -Seconds 60";
        let r = procs.run(spec("bg", command, true, Duration::from_secs(4)), sink).await.unwrap();
        assert!(r.running && !r.timed_out && r.code.is_none(), "{r:?}");
        assert_eq!(r.output.trim(), "first");
        let list = procs.list();
        assert_eq!((list.len(), list[0].id.as_str(), list[0].running), (1, "bg", true));

        // command_output gives only what's new since the last call.
        let mut seen = String::new();
        assert!(
            eventually(|| {
                seen.push_str(&procs.output("bg").unwrap().output);
                seen.contains("second")
            })
            .await
        );
        assert_eq!(seen.trim(), "second");
        assert_eq!(procs.output("bg").unwrap().output, "");
        let log = procs.log("bg").unwrap();
        assert!(log.running && log.output.contains("first") && log.output.contains("second"));

        // The id is taken while it runs.
        let (other, _) = collector();
        assert_eq!(procs.run(spec("bg", "exit 0", true, Duration::from_secs(1)), other).await.unwrap_err().status, 409);

        procs.cancel("bg").await;
        assert!(eventually(|| !procs.output("bg").unwrap().running).await);
        let out = procs.output("bg").unwrap();
        assert_eq!((out.running, out.code), (false, Some(1)));
        assert_eq!(events.lock().unwrap().last(), Some(&CmdEvent::Exit { code: Some(1) }));
        // Finished ones stay listed until removed.
        assert_eq!(procs.list().len(), 1);
        procs.remove("bg").await;
        assert!(procs.list().is_empty());
        assert_eq!(procs.output("bg").unwrap_err().status, 404);
        assert_eq!(procs.log("bg").unwrap_err().status, 404);
        procs.cancel("nobody").await;
        procs.remove("nobody").await;
    }

    #[tokio::test]
    async fn background_commands_that_finish_quickly_report_their_code() {
        let procs = Processes::default();
        let (sink, _) = collector();
        let r = procs.run(spec("quick", "Write-Output done; exit 7", true, Duration::from_secs(30)), sink).await.unwrap();
        assert_eq!((r.output.trim(), r.running, r.code), ("done", false, Some(7)));
        let list = procs.list();
        assert_eq!((list.len(), list[0].running, list[0].code), (1, false, Some(7)));

        // Newest first, and kill_all stops whatever still runs.
        let (sink, _) = collector();
        procs.run(spec("sleepy", "Start-Sleep -Seconds 60", true, Duration::from_millis(500)), sink).await.unwrap();
        let ids: Vec<String> = procs.list().into_iter().map(|p| p.id).collect();
        assert_eq!(ids, ["sleepy", "quick"]);
        procs.kill_all();
        assert!(eventually(|| !procs.output("sleepy").unwrap().running).await);
        // A second call is harmless, and nothing starts after it.
        procs.kill_all();
        let (sink, _) = collector();
        assert_eq!(procs.run(spec("late", "exit 0", true, Duration::from_secs(1)), sink).await.unwrap_err().status, 503);
    }

    #[tokio::test]
    async fn kill_all_takes_down_children_whose_shell_is_gone() {
        let procs = Processes::default();
        let (sink, _) = collector();
        // The shell starts ping and exits; only the job still knows about ping.
        let command = "$p = Start-Process ping.exe -ArgumentList '-n','60','127.0.0.1' -NoNewWindow -PassThru; Write-Output \"pid=$($p.Id)\"";
        let r = procs.run(spec("orphan", command, true, Duration::from_secs(20)), sink).await.unwrap();
        let pid: u32 = r.output.split("pid=").nth(1).and_then(|s| s.split_whitespace().next()).and_then(|s| s.parse().ok()).expect("ping's pid");
        assert!(alive(pid));
        let started = Instant::now();
        procs.kill_all();
        assert!(started.elapsed() < Duration::from_secs(4), "{:?}", started.elapsed());
        assert!(!alive(pid), "ping {pid} is still running");
    }

    #[tokio::test]
    async fn dropping_the_processes_kills_what_still_runs() {
        let procs = Processes::default();
        let (sink, _) = collector();
        let command = "$p = Start-Process ping.exe -ArgumentList '-n','60','127.0.0.1' -NoNewWindow -PassThru; \
                       Write-Output \"pid=$($p.Id)\"; Start-Sleep -Seconds 60";
        let r = procs.run(spec("bg", command, true, Duration::from_secs(3)), sink).await.unwrap();
        assert!(r.running, "{r:?}");
        let pid: u32 = r.output.split("pid=").nth(1).and_then(|s| s.split_whitespace().next()).and_then(|s| s.parse().ok()).expect("ping's pid");
        // As when the app crashes: no kill_all, only the job's handle closing.
        drop(procs);
        assert!(eventually(|| !alive(pid)).await, "ping {pid} is still running");
    }
}

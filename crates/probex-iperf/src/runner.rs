//! The machine-facing half of app-server.js's iperf section: finding the
//! binary, describing the local end of the path, spawning iperf3, turning its
//! output into SSE events, probing the peer and writing reports.

use std::collections::HashMap;
use std::path::Path;
use std::process::Stdio;
use std::sync::Mutex;
use std::time::{Duration, Instant};

use once_cell::sync::Lazy;
use probex_domain::{ErrorCode, ProbeXError, Result};
use regex::Regex;
use serde::Serialize;
use serde_json::{json, Value};
use tokio::io::AsyncReadExt;
use tokio::process::{Child, Command};
use tokio::sync::mpsc;
pub use tokio_util::sync::CancellationToken;

use crate::js::{self, get, truthy};
use crate::model::{
    analyze_iperf_json, build_command_text, build_iperf_report, interval_series, iperf_args,
    iperf_capabilities_from_help, iperf_install_plan, iperf_peer_command, iperf_stream_timeout_ms,
    iperf_timeout_ms, iperf_version_info, node_platform, normalize_iperf_interval,
    parse_iperf3_text_output, parse_iperf_text_row, text_row_series, write_iperf_report,
    AnalyzeOptions, JsonStreamAssembler,
};

const NOT_FOUND_MESSAGE: &str = "iperf3 executable was not found in PATH. Install iperf3 first.";
const MAX_BUFFER: usize = 64 * 1024 * 1024;
/// How long a SIGTERM'd iperf3 gets to print its summary before SIGKILL.
const KILL_GRACE: Duration = Duration::from_secs(3);

/// app-server.js `HttpError(status, code, message)`. Codes without a
/// `ErrorCode` twin keep the legacy code and status in `details`.
fn legacy_error(
    code: ErrorCode,
    legacy: &str,
    status: u16,
    message: impl Into<String>,
) -> ProbeXError {
    ProbeXError::new(code, message)
        .with_details(json!({ "legacyCode": legacy, "httpStatus": status }))
}

fn not_found_error() -> ProbeXError {
    legacy_error(
        ErrorCode::ToolMissing,
        "IPERF3_NOT_FOUND",
        422,
        NOT_FOUND_MESSAGE,
    )
}

static ANSI_CSI: Lazy<Regex> = Lazy::new(|| Regex::new(r"\x1b\[[0-?]*[ -/]*[@-~]").unwrap());
static ANSI_OSC: Lazy<Regex> = Lazy::new(|| Regex::new(r"\x1b\][^\x07]*\x07").unwrap());

/// app-server.js `stripAnsi`.
pub fn strip_ansi(text: &str) -> String {
    let first = ANSI_CSI.replace_all(text, "");
    ANSI_OSC.replace_all(&first, "").into_owned()
}

// ── executable discovery ─────────────────────────────────────────────

/// `WINDOWS_EXTRA_BIN_DIRS`: where people unpack the iperf3 zip.
pub fn windows_extra_bin_dirs() -> Vec<String> {
    if !cfg!(windows) {
        return Vec::new();
    }
    let program_files =
        std::env::var("ProgramFiles").unwrap_or_else(|_| "C:\\Program Files".into());
    let program_files_x86 =
        std::env::var("ProgramFiles(x86)").unwrap_or_else(|_| "C:\\Program Files (x86)".into());
    vec![
        Path::new(&program_files)
            .join("iperf3")
            .to_string_lossy()
            .into_owned(),
        Path::new(&program_files_x86)
            .join("iperf3")
            .to_string_lossy()
            .into_owned(),
        "C:\\tools\\iperf3".into(),
        "C:\\iperf3".into(),
        "C:\\iperf".into(),
    ]
}

/// Node's `path.join` for POSIX paths (lexical, no filesystem access).
#[cfg(unix)]
fn node_join(dir: &str, name: &str) -> String {
    let joined = format!("{dir}/{name}");
    let absolute = joined.starts_with('/');
    let mut parts: Vec<&str> = Vec::new();
    for segment in joined.split('/') {
        match segment {
            "" | "." => {}
            ".." => {
                if parts.last().is_some_and(|p| *p != "..") {
                    parts.pop();
                } else if !absolute {
                    parts.push("..");
                }
            }
            other => parts.push(other),
        }
    }
    let body = parts.join("/");
    match (absolute, body.is_empty()) {
        (true, _) => format!("/{body}"),
        (false, true) => ".".into(),
        (false, false) => body,
    }
}

#[cfg(not(unix))]
fn node_join(dir: &str, name: &str) -> String {
    Path::new(dir).join(name).to_string_lossy().into_owned()
}

/// A regular file that can be executed. Directories never qualify: an unpacked
/// `iperf3\` folder sitting in a PATH directory used to be "found" and then
/// fail to spawn with "Access is denied (os error 5)".
fn is_executable(path: &str) -> bool {
    if !Path::new(path).is_file() {
        return false;
    }
    #[cfg(unix)]
    {
        let Ok(c_path) = std::ffi::CString::new(path) else {
            return false;
        };
        // SAFETY: `c_path` is a valid NUL-terminated string for the call.
        unsafe { libc::access(c_path.as_ptr(), libc::X_OK) == 0 }
    }
    #[cfg(not(unix))]
    {
        true
    }
}

fn executable_candidates(name: &str) -> Vec<String> {
    if cfg!(windows) {
        let lower = name.to_ascii_lowercase();
        if [".exe", ".cmd", ".bat"].iter().any(|ext| lower.ends_with(ext)) {
            vec![name.into()]
        } else {
            vec![
                format!("{name}.exe"),
                format!("{name}.cmd"),
                format!("{name}.bat"),
            ]
        }
    } else {
        vec![name.into()]
    }
}

/// `findExecutable(name, extraDirs)`; empty when not found.
pub fn find_executable(name: &str, extra_dirs: &[String]) -> String {
    let candidates = executable_candidates(name);
    let path_var = std::env::var("PATH").unwrap_or_default();
    let delimiter = if cfg!(windows) { ';' } else { ':' };
    let dirs = path_var
        .split(delimiter)
        .map(str::to_string)
        .chain(extra_dirs.iter().cloned())
        .filter(|d| !d.is_empty());
    for dir in dirs {
        for candidate in &candidates {
            let full = node_join(&dir, candidate);
            if is_executable(&full) {
                return full;
            }
        }
    }
    String::new()
}

/// Environment override: a full path to the iperf3 binary, or the folder it
/// was unpacked into.
pub const IPERF_PATH_ENV: &str = "PROBEX_IPERF3";

/// Resolves an explicit path (file or folder holding the binary).
fn executable_at(path: &str, name: &str) -> String {
    let path = path.trim().trim_matches('"');
    if path.is_empty() {
        return String::new();
    }
    if is_executable(path) {
        return path.to_string();
    }
    if Path::new(path).is_dir() {
        for candidate in executable_candidates(name) {
            let full = node_join(path, &candidate);
            if is_executable(&full) {
                return full;
            }
        }
    }
    String::new()
}

/// `iperfExecutable()`: `PROBEX_IPERF3`, then PATH and the usual unpack
/// folders, then an `iperf3` sub-folder of any of those (the Windows zip is
/// often unpacked next to other tools in a directory that is on PATH).
pub fn iperf_executable() -> String {
    if let Ok(explicit) = std::env::var(IPERF_PATH_ENV) {
        let found = executable_at(&explicit, "iperf3");
        if !found.is_empty() {
            return found;
        }
    }
    let extra = windows_extra_bin_dirs();
    let found = find_executable("iperf3", &extra);
    if !found.is_empty() {
        return found;
    }
    let path_var = std::env::var("PATH").unwrap_or_default();
    let delimiter = if cfg!(windows) { ';' } else { ':' };
    path_var
        .split(delimiter)
        .map(str::to_string)
        .chain(extra)
        .filter(|d| !d.is_empty())
        .map(|dir| executable_at(&node_join(&dir, "iperf3"), "iperf3"))
        .find(|found| !found.is_empty())
        .unwrap_or_default()
}

// ── environment ──────────────────────────────────────────────────────

/// `localAddressList()`: non-loopback IPv4 addresses with interface names.
pub fn local_address_list() -> Vec<Value> {
    let Ok(interfaces) = if_addrs::get_if_addrs() else {
        return Vec::new();
    };
    // os.networkInterfaces() groups entries by interface name, in the order
    // each name first appears.
    let mut groups: Vec<(String, Vec<Value>)> = Vec::new();
    for interface in interfaces {
        if interface.is_loopback() {
            continue;
        }
        let if_addrs::IfAddr::V4(v4) = &interface.addr else {
            continue;
        };
        let entry = json!({ "name": interface.name, "address": v4.ip.to_string(), "netmask": v4.netmask.to_string() });
        match groups.iter_mut().find(|(name, _)| *name == interface.name) {
            Some((_, list)) => list.push(entry),
            None => groups.push((interface.name.clone(), vec![entry])),
        }
    }
    groups.into_iter().flat_map(|(_, list)| list).collect()
}

/// `iperfHelperTools()`.
pub fn iperf_helper_tools() -> Value {
    json!({
        "ssh": !find_executable("ssh", &[]).is_empty(),
        "sshpass": !find_executable("sshpass", &[]).is_empty(),
        "adb": !find_executable("adb", &[]).is_empty(),
    })
}

struct Captured {
    status: Option<std::process::ExitStatus>,
    stdout: String,
    stderr: String,
    timed_out: bool,
}

/// A short synchronous-style probe (`--version`, `--help`).
async fn capture(executable: &str, args: &[&str], timeout: Duration) -> std::io::Result<Captured> {
    let mut command = Command::new(executable);
    command
        .args(args)
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .kill_on_drop(true);
    let child = command.spawn()?;
    match tokio::time::timeout(timeout, child.wait_with_output()).await {
        Ok(output) => {
            let output = output?;
            Ok(Captured {
                status: Some(output.status),
                stdout: String::from_utf8_lossy(&output.stdout).into_owned(),
                stderr: String::from_utf8_lossy(&output.stderr).into_owned(),
                timed_out: false,
            })
        }
        Err(_) => Ok(Captured {
            status: None,
            stdout: String::new(),
            stderr: String::new(),
            timed_out: true,
        }),
    }
}

async fn help_text(executable: &str) -> String {
    match capture(executable, &["--help"], Duration::from_secs(3)).await {
        Ok(c) if !c.stdout.is_empty() => c.stdout,
        Ok(c) => c.stderr,
        Err(_) => String::new(),
    }
}

async fn version_text(executable: &str) -> String {
    let command = format!("{executable} --version");
    match capture(executable, &["--version"], Duration::from_secs(3)).await {
        Ok(c) if c.status.is_some_and(|s| s.success()) => {
            let line = c.stdout.split('\n').next().unwrap_or("");
            js::trim(line.strip_suffix('\r').unwrap_or(line))
        }
        // execFileSync's error message, which the JS route reported verbatim.
        Ok(c) if c.timed_out => format!("spawnSync {executable} ETIMEDOUT"),
        Ok(c) => format!("Command failed: {command}\n{}", c.stderr),
        Err(e) => format!("spawnSync {executable} {e}"),
    }
}

/// `GET /api/iperf/status`.
pub async fn status() -> Value {
    let extra = windows_extra_bin_dirs();
    let has_command = |name: &str| {
        let dirs: &[String] = if name == "iperf3" { &extra } else { &[] };
        !find_executable(name, dirs).is_empty()
    };
    let executable = iperf_executable();
    let local_addresses = local_address_list();
    if executable.is_empty() {
        return json!({
            "available": false,
            "executable": "",
            "version": "",
            "versionInfo": iperf_version_info(""),
            "capabilities": iperf_capabilities_from_help(""),
            "message": "iperf3 executable was not found in PATH. Install iperf3 and retry.",
            "install": iperf_install_plan(node_platform(), has_command),
            "localAddresses": local_addresses,
            "helpers": iperf_helper_tools(),
        });
    }
    // Found is not the same as runnable: a blocked or broken binary must not
    // be reported as "ready" only to fail on the first test.
    if let Err(error) = capture(&executable, &["--version"], Duration::from_secs(3)).await {
        return json!({
            "available": false,
            "executable": executable,
            "version": "",
            "versionInfo": iperf_version_info(""),
            "capabilities": iperf_capabilities_from_help(""),
            "message": format!("Found {executable} but it could not be started: {error}. Point {IPERF_PATH_ENV} at iperf3.exe or reinstall iperf3."),
            "install": iperf_install_plan(node_platform(), has_command),
            "localAddresses": local_addresses,
            "helpers": iperf_helper_tools(),
        });
    }
    let version = version_text(&executable).await;
    let help = help_text(&executable).await;
    json!({
        "available": true,
        "executable": executable,
        "version": version,
        "versionInfo": iperf_version_info(&version),
        "capabilities": iperf_capabilities_from_help(&help),
        "message": "",
        "install": null,
        "localAddresses": local_addresses,
        "helpers": iperf_helper_tools(),
    })
}

static CAPS_CACHE: Lazy<Mutex<HashMap<String, (Instant, Value)>>> =
    Lazy::new(|| Mutex::new(HashMap::new()));

/// `iperfStreamCapabilities(executable)`: `--help` flags, cached for 60 s.
pub async fn iperf_stream_capabilities(executable: &str) -> Value {
    if let Ok(cache) = CAPS_CACHE.lock() {
        if let Some((at, caps)) = cache.get(executable) {
            if at.elapsed() < Duration::from_secs(60) {
                return caps.clone();
            }
        }
    }
    let caps = iperf_capabilities_from_help(&help_text(executable).await);
    if let Ok(mut cache) = CAPS_CACHE.lock() {
        cache.insert(executable.to_string(), (Instant::now(), caps.clone()));
    }
    caps
}

// ── data path / metadata ─────────────────────────────────────────────

fn first_local_address() -> String {
    local_address_list()
        .first()
        .and_then(|entry| entry["address"].as_str().map(str::to_string))
        .unwrap_or_default()
}

/// `iperfDirectionText({ mode, direction, protocol })`.
pub fn iperf_direction_text(mode: &str, direction: &str, protocol: Option<&Value>) -> String {
    let local = if mode == "server" {
        "this machine (server)"
    } else {
        "this machine (client)"
    };
    let peer = if mode == "server" {
        "the peer (client)"
    } else {
        "the peer (server)"
    };
    if direction == "bidir" {
        return format!("Both directions at once: {local} ↔ {peer}.");
    }
    if direction == "reverse" || mode == "server" {
        return format!("Peer → this machine: {peer} sends, {local} receives.");
    }
    if matches!(protocol, Some(Value::String(p)) if p == "udp") {
        return format!("This machine → peer: {local} sends UDP, {peer} measures loss and jitter.");
    }
    format!("This machine → peer: {local} sends, {peer} receives.")
}

/// `iperfDataPath(body)`.
pub fn iperf_data_path(body: &Value) -> Value {
    iperf_data_path_for(body, &first_local_address())
}

/// `iperfDataPath(body)` with `localAddressList()[0].address` supplied.
pub fn iperf_data_path_for(body: &Value, first_local_address: &str) -> Value {
    let b = Some(body);
    let mode = if js::string_or(get(b, "mode"), "client").to_lowercase() == "server" {
        "server"
    } else {
        "client"
    };
    let direction_raw = js::string_or(get(b, "direction"), "");
    let direction = match direction_raw.as_str() {
        "reverse" | "bidir" => direction_raw.as_str(),
        _ => "forward",
    };
    let local_address = first_local_address.to_string();
    let peer_command = iperf_peer_command(body, &local_address);
    let bind = js::trim(&js::string_or(get(b, "bind"), ""));
    let address = if !bind.is_empty() {
        bind
    } else if mode == "server" {
        local_address
    } else {
        String::new()
    };
    let label = js::trim(&js::string_or(get(b, "remoteLabel"), "Peer"));
    let port = js::to_number(get(b, "port"));
    json!({
        "local": { "label": "This machine", "address": address, "role": mode },
        "remote": {
            "label": if label.is_empty() { "Peer".to_string() } else { label },
            "address": js::trim(&js::string_or(get(b, "host"), "")),
            "role": if mode == "server" { "client" } else { "server" },
        },
        "link": js::trim(&js::string_or(get(b, "link"), "")),
        "direction": direction,
        "directionText": iperf_direction_text(mode, direction, get(b, "protocol")),
        "peerCommand": peer_command,
        "protocol": js::string_or(get(b, "protocol"), "tcp").to_lowercase(),
        "port": js::num(if js::truthy_num(port) { port } else { 5201.0 }),
    })
}

fn report_metadata(body: &Value, executable: &str, args: &[String], path: &Value) -> Value {
    let title = get(Some(body), "title");
    json!({
        "title": if truthy(title) { js::to_js_string(title) } else { String::new() },
        "command": build_command_text(executable, args),
        "path": path,
    })
}

/// `iperfReportMetadata(body, executable, args)`.
pub fn iperf_report_metadata(body: &Value, executable: &str, args: &[String]) -> Value {
    report_metadata(body, executable, args, &iperf_data_path(body))
}

// ── process control ──────────────────────────────────────────────────

fn spawn_iperf(
    executable: &str,
    args: &[String],
    extra_env: &[(&str, &str)],
) -> std::io::Result<Child> {
    let mut command = Command::new(executable);
    command
        .args(args)
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .kill_on_drop(true);
    for (key, value) in extra_env {
        command.env(key, value);
    }
    #[cfg(unix)]
    command.process_group(0);
    #[cfg(windows)]
    command.creation_flags(0x0800_0000); // CREATE_NO_WINDOW, like windowsHide
    command.spawn()
}

/// Signals the child's whole process tree. `force` is SIGKILL.
fn kill_tree(pid: Option<u32>, force: bool) {
    let Some(pid) = pid else {
        return;
    };
    #[cfg(unix)]
    {
        let signal = if force { libc::SIGKILL } else { libc::SIGTERM };
        // SAFETY: plain kill(2); the child leads its own process group.
        unsafe {
            libc::kill(-(pid as libc::pid_t), signal);
        }
    }
    #[cfg(windows)]
    {
        let _ = force;
        let _ = std::process::Command::new("taskkill")
            .args(["/PID", &pid.to_string(), "/T", "/F"])
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .status();
    }
}

#[cfg(unix)]
fn signal_name(status: &std::process::ExitStatus) -> Option<String> {
    use std::os::unix::process::ExitStatusExt;
    let signal = status.signal()?;
    let name = match signal {
        libc::SIGHUP => "SIGHUP",
        libc::SIGINT => "SIGINT",
        libc::SIGQUIT => "SIGQUIT",
        libc::SIGILL => "SIGILL",
        libc::SIGABRT => "SIGABRT",
        libc::SIGKILL => "SIGKILL",
        libc::SIGSEGV => "SIGSEGV",
        libc::SIGPIPE => "SIGPIPE",
        libc::SIGALRM => "SIGALRM",
        libc::SIGTERM => "SIGTERM",
        libc::SIGBUS => "SIGBUS",
        libc::SIGUSR1 => "SIGUSR1",
        libc::SIGUSR2 => "SIGUSR2",
        other => return Some(format!("signal {other}")),
    };
    Some(name.into())
}

#[cfg(not(unix))]
fn signal_name(_status: &std::process::ExitStatus) -> Option<String> {
    None
}

fn ms_duration(ms: f64, fallback: u64) -> Duration {
    if ms.is_finite() && ms > 0.0 {
        Duration::from_millis(ms as u64)
    } else {
        Duration::from_millis(fallback)
    }
}

/// Incremental UTF-8 decoding across chunk boundaries (`setEncoding('utf8')`).
#[derive(Default)]
struct Utf8Decoder {
    pending: Vec<u8>,
}

impl Utf8Decoder {
    fn decode(&mut self, chunk: &[u8]) -> String {
        self.pending.extend_from_slice(chunk);
        let mut out = String::new();
        loop {
            match std::str::from_utf8(&self.pending) {
                Ok(text) => {
                    out.push_str(text);
                    self.pending.clear();
                    break;
                }
                Err(error) => {
                    let valid = error.valid_up_to();
                    out.push_str(&String::from_utf8_lossy(&self.pending[..valid]));
                    match error.error_len() {
                        None => {
                            self.pending.drain(..valid);
                            break;
                        }
                        Some(len) => {
                            out.push('\u{FFFD}');
                            self.pending.drain(..valid + len);
                        }
                    }
                }
            }
        }
        out
    }
}

// ── /api/iperf/run ───────────────────────────────────────────────────

struct BufferedRun {
    stdout: String,
    stderr: String,
    /// `(numeric exit code if any, execFile's error message)`.
    error: Option<(Option<i32>, String)>,
}

async fn read_capped<R: tokio::io::AsyncRead + Unpin>(mut reader: R) -> (Vec<u8>, bool) {
    let mut out = Vec::new();
    let mut chunk = [0u8; 16384];
    loop {
        match reader.read(&mut chunk).await {
            Ok(0) | Err(_) => return (out, false),
            Ok(n) => {
                if out.len() + n > MAX_BUFFER {
                    out.extend_from_slice(&chunk[..MAX_BUFFER - out.len()]);
                    return (out, true);
                }
                out.extend_from_slice(&chunk[..n]);
            }
        }
    }
}

async fn exec_buffered(executable: &str, args: &[String], timeout: Duration) -> BufferedRun {
    let command_line = std::iter::once(executable.to_string())
        .chain(args.iter().cloned())
        .collect::<Vec<_>>()
        .join(" ");
    let mut child = match spawn_iperf(executable, args, &[("NO_COLOR", "1")]) {
        Ok(child) => child,
        Err(error) => {
            return BufferedRun {
                stdout: String::new(),
                stderr: String::new(),
                error: Some((None, format!("spawn {executable} {error}"))),
            }
        }
    };
    let pid = child.id();
    let stdout_task = tokio::spawn(read_capped(child.stdout.take().expect("piped stdout")));
    let stderr_task = tokio::spawn(read_capped(child.stderr.take().expect("piped stderr")));
    let deadline = tokio::time::sleep(timeout);
    tokio::pin!(deadline);
    let mut terminated_at: Option<Instant> = None;
    let mut overflow = false;
    let status = loop {
        let grace = async {
            match terminated_at {
                Some(at) => tokio::time::sleep(KILL_GRACE.saturating_sub(at.elapsed())).await,
                None => std::future::pending::<()>().await,
            }
        };
        tokio::select! {
            status = child.wait() => break status.ok(),
            _ = &mut deadline, if terminated_at.is_none() => {
                kill_tree(pid, false);
                terminated_at = Some(Instant::now());
            }
            _ = grace => kill_tree(pid, true),
        }
    };
    let (stdout, stdout_over) = stdout_task.await.unwrap_or_default();
    let (stderr, stderr_over) = stderr_task.await.unwrap_or_default();
    overflow |= stdout_over || stderr_over;
    let stdout = String::from_utf8_lossy(&stdout).into_owned();
    let stderr = String::from_utf8_lossy(&stderr).into_owned();
    let error = if overflow {
        Some((
            None,
            format!(
                "{} maxBuffer length exceeded",
                if stdout_over { "stdout" } else { "stderr" }
            ),
        ))
    } else {
        match status {
            Some(s) if s.success() => None,
            Some(s) => Some((
                s.code(),
                format!("Command failed: {command_line}\n{stderr}"),
            )),
            None => Some((None, format!("Command failed: {command_line}\n{stderr}"))),
        }
    };
    BufferedRun {
        stdout,
        stderr,
        error,
    }
}

/// `POST /api/iperf/run`: run iperf3 with `-J` and answer once.
pub async fn run(body: &Value) -> Result<Value> {
    let executable = iperf_executable();
    if executable.is_empty() {
        return Err(not_found_error());
    }
    run_with_executable(body, &executable).await
}

/// [`run`] with an explicit iperf3 binary (tests, custom installs).
pub async fn run_with_executable(body: &Value, executable: &str) -> Result<Value> {
    let args = iperf_args(body).map_err(ProbeXError::bad_request)?;
    let timeout = ms_duration(iperf_timeout_ms(body), 15000);
    let outcome = exec_buffered(executable, &args, timeout).await;
    let raw_output = js::trim(&outcome.stdout);
    let parsed: Value = if raw_output.is_empty() {
        Value::Null
    } else {
        let mut value: Value = serde_json::from_str(&raw_output).map_err(|e| {
            legacy_error(
                ErrorCode::AppError,
                "IPERF3_BAD_JSON",
                502,
                format!("iperf3 did not return valid JSON: {e}"),
            )
        })?;
        js::normalize_numbers(&mut value);
        value
    };
    let has_parsed = truthy(Some(&parsed));
    let b = Some(body);
    let analysis = has_parsed.then(|| {
        analyze_iperf_json(
            &parsed,
            &AnalyzeOptions::new(
                get(b, "role"),
                is_true(get(b, "reverse")),
                is_true(get(b, "bidir")),
            ),
        )
    });
    let path = iperf_data_path(body);
    let metadata = report_metadata(body, executable, &args, &path);
    let report = analysis
        .as_ref()
        .map(|a| build_iperf_report(a, &parsed, &metadata))
        .unwrap_or_default();
    if let (Some((_, message)), false) = (&outcome.error, has_parsed) {
        let text = if outcome.stderr.is_empty() {
            message.clone()
        } else {
            outcome.stderr.clone()
        };
        return Err(legacy_error(
            ErrorCode::AppError,
            "IPERF3_FAILED",
            502,
            strip_ansi(&text),
        ));
    }
    Ok(json!({
        "ok": outcome.error.is_none(),
        "command": executable,
        "commandText": build_command_text(executable, &args),
        "args": args,
        "exitCode": outcome.error.as_ref().and_then(|(code, _)| *code).unwrap_or(0),
        "stderr": strip_ansi(&outcome.stderr),
        "result": parsed,
        "analysis": analysis.as_ref().map_or(Value::Null, |a| a.to_value()),
        "report": report,
        "path": path,
    }))
}

fn is_true(value: Option<&Value>) -> bool {
    matches!(value, Some(Value::Bool(true)))
}

// ── /api/iperf/stream ────────────────────────────────────────────────

/// One SSE event of `/api/iperf/stream`.
#[derive(Debug, Clone, PartialEq, Serialize)]
pub struct StreamEvent {
    pub event: String,
    pub data: Value,
}

impl StreamEvent {
    pub fn new(event: &str, data: Value) -> Self {
        Self {
            event: event.into(),
            data,
        }
    }
}

/// The frame `beginSse`'s `emit(event, data)` wrote.
pub fn sse_frame(event: &StreamEvent) -> String {
    format!(
        "event: {}\ndata: {}\n\n",
        event.event,
        js::stringify(&event.data)
    )
}

/// `findJsonObjectEnd(text)`: byte index of the brace closing the first object.
pub fn find_json_object_end(text: &str) -> Option<usize> {
    let mut depth: i64 = 0;
    let mut in_string = false;
    let mut escaped = false;
    for (i, ch) in text.char_indices() {
        if in_string {
            if escaped {
                escaped = false;
            } else if ch == '\\' {
                escaped = true;
            } else if ch == '"' {
                in_string = false;
            }
            continue;
        }
        match ch {
            '"' => in_string = true,
            '{' => depth += 1,
            '}' => {
                depth -= 1;
                if depth == 0 {
                    return Some(i);
                }
            }
            _ => {}
        }
    }
    None
}

/// The buffer half of `pumpIperfJsonStream`: feed text, get `(event, payload)`
/// for every complete object. A truncated trailing object stays buffered.
#[derive(Debug, Default)]
pub struct JsonStreamPump {
    buffer: String,
}

impl JsonStreamPump {
    pub fn new() -> Self {
        Self::default()
    }

    pub fn push(&mut self, chunk: &str) -> Vec<(String, Value)> {
        self.buffer.push_str(chunk);
        let mut events = Vec::new();
        loop {
            let Some(start) = self.buffer.find('{') else {
                self.buffer.clear();
                return events;
            };
            if start > 0 {
                self.buffer.drain(..start);
            }
            let Some(end) = find_json_object_end(&self.buffer) else {
                return events;
            };
            let text: String = self.buffer.drain(..=end).collect();
            let Ok(mut payload) = serde_json::from_str::<Value>(&text) else {
                continue;
            };
            js::normalize_numbers(&mut payload);
            let p = Some(&payload);
            let event = if truthy(get(p, "event")) {
                js::to_js_string(get(p, "event"))
            } else if truthy(get(p, "end")) {
                "end".into()
            } else if truthy(get(p, "intervals")) {
                "interval".into()
            } else {
                "start".into()
            };
            events.push((event, payload));
        }
    }
}

/// `POST /api/iperf/stream`. Pre-flight failures (no binary, bad input) are
/// returned before any event, like the JS route threw before `beginSse`.
///
/// Cancelling `cancel` or dropping the receiver kills iperf3's process tree
/// (SIGTERM, then SIGKILL after a grace period); with `cancel` the partial
/// result and `done` events are still delivered.
pub async fn start_stream(
    body: Value,
    cancel: CancellationToken,
) -> Result<mpsc::Receiver<StreamEvent>> {
    let executable = iperf_executable();
    if executable.is_empty() {
        return Err(not_found_error());
    }
    start_stream_with_executable(body, &executable, cancel).await
}

/// [`start_stream`] with an explicit iperf3 binary.
pub async fn start_stream_with_executable(
    body: Value,
    executable: &str,
    cancel: CancellationToken,
) -> Result<mpsc::Receiver<StreamEvent>> {
    let caps = iperf_stream_capabilities(executable).await;
    let use_json_stream =
        is_true(get(Some(&body), "jsonStream")) && is_true(caps.get("jsonStream"));
    let use_forceflush = is_true(caps.get("forceflush"));
    let mut effective = body.clone();
    if let Value::Object(map) = &mut effective {
        map.insert("jsonStream".into(), Value::Bool(use_json_stream));
        map.insert("forceflush".into(), Value::Bool(use_forceflush));
    } else {
        effective = json!({ "jsonStream": use_json_stream, "forceflush": use_forceflush });
    }
    let mut args = iperf_args(&effective).map_err(ProbeXError::bad_request)?;
    if !use_json_stream {
        // The text reader needs iperf3's table. app-server.js left `-J` in
        // here, so iperf3 printed JSON and the text-mode stream never saw an
        // interval; dropping it is the behaviour its comments describe.
        if let Some(index) = args.iter().position(|a| a == "-J") {
            args.remove(index);
        }
    }
    let (tx, rx) = mpsc::channel(256);
    let job = StreamJob {
        body,
        executable: executable.to_string(),
        args,
        use_json_stream,
        use_forceflush,
        cancel,
        tx,
    };
    tokio::spawn(job.run());
    Ok(rx)
}

struct StreamJob {
    body: Value,
    executable: String,
    args: Vec<String>,
    use_json_stream: bool,
    use_forceflush: bool,
    cancel: CancellationToken,
    tx: mpsc::Sender<StreamEvent>,
}

struct StreamState {
    emitted_intervals: u64,
    last_error: String,
    cancelled: bool,
}

impl StreamJob {
    async fn emit(&self, event: &str, data: Value) {
        // A closed receiver is a closed response: writes are dropped, as in JS.
        let _ = self.tx.send(StreamEvent::new(event, data)).await;
    }

    async fn run(self) {
        let body = &self.body;
        let reverse = is_str(get(Some(body), "direction"), "reverse");
        let bidir = is_str(get(Some(body), "direction"), "bidir");
        let path_info = iperf_data_path(body);
        let started_at = Instant::now();
        let started_iso = chrono::Utc::now()
            .format("%Y-%m-%dT%H:%M:%S%.3fZ")
            .to_string();
        let mut state = StreamState {
            emitted_intervals: 0,
            last_error: String::new(),
            cancelled: false,
        };
        let spawned = spawn_iperf(
            &self.executable,
            &self.args,
            &[("NO_COLOR", "1"), ("LC_ALL", "C")],
        );
        let command_text = build_command_text(&self.executable, &self.args);
        self.emit(
            "started",
            json!({
                "command": self.executable,
                "commandText": command_text,
                "args": self.args,
                "path": path_info,
                "mode": if self.use_json_stream { "json-stream" } else { "text" },
                "live": self.use_json_stream || self.use_forceflush,
                "startedAt": started_iso,
            }),
        )
        .await;

        let mut assembler = JsonStreamAssembler::new();
        let mut text_all = String::new();
        let (code, signal) = match spawned {
            Err(error) => {
                state.last_error = format!("spawn {} {error}", self.executable);
                (Some(1), None)
            }
            Ok(mut child) => {
                self.pump(
                    &mut child,
                    &mut state,
                    &mut assembler,
                    &mut text_all,
                    &path_info,
                    reverse,
                    bidir,
                )
                .await
            }
        };

        let doc = if self.use_json_stream {
            assembler.document()
        } else {
            parse_iperf3_text_output(&text_all, get(Some(body), "direction"), None).document
        };
        let analysis = doc.as_ref().map(|d| {
            analyze_iperf_json(
                d,
                &AnalyzeOptions::new(get(Some(body), "role"), reverse, bidir),
            )
        });
        let exit_code = code.unwrap_or(if state.cancelled { 130 } else { 1 });
        match (&analysis, &doc) {
            (Some(analysis), Some(doc)) => {
                let metadata = report_metadata(body, &self.executable, &self.args, &path_info);
                let report = build_iperf_report(analysis, doc, &metadata);
                self.emit(
                    "result",
                    json!({
                        "ok": exit_code == 0 || analysis.primary.summary.bits_per_second > 0.0,
                        "command": self.executable,
                        "commandText": command_text,
                        "args": self.args,
                        "exitCode": exit_code,
                        "stderr": state.last_error,
                        "result": doc,
                        "analysis": analysis.to_value(),
                        "report": report,
                        "path": path_info,
                        "durationMs": started_at.elapsed().as_millis() as u64,
                        "intervals": state.emitted_intervals,
                        "cancelled": state.cancelled,
                    }),
                )
                .await;
            }
            _ => {
                let message = if !state.last_error.is_empty() {
                    state.last_error.clone()
                } else if let Some(signal) = &signal {
                    format!("iperf3 stopped by {signal}.")
                } else {
                    format!("iperf3 exited with code {exit_code} before reporting results.")
                };
                self.emit(
                    "error",
                    json!({ "message": message, "exitCode": exit_code, "cancelled": state.cancelled, "intervals": state.emitted_intervals }),
                )
                .await;
            }
        }
        self.emit(
            "done",
            json!({ "exitCode": exit_code, "cancelled": state.cancelled }),
        )
        .await;
    }

    #[allow(clippy::too_many_arguments)]
    async fn pump(
        &self,
        child: &mut Child,
        state: &mut StreamState,
        assembler: &mut JsonStreamAssembler,
        text_all: &mut String,
        path_info: &Value,
        reverse: bool,
        bidir: bool,
    ) -> (Option<i32>, Option<String>) {
        let pid = child.id();
        let mut stdout = child.stdout.take().expect("piped stdout");
        let mut stderr = child.stderr.take().expect("piped stderr");
        let mut out_buf = [0u8; 16384];
        let mut err_buf = [0u8; 8192];
        let (mut out_open, mut err_open) = (true, true);
        let mut out_decoder = Utf8Decoder::default();
        let mut pump = JsonStreamPump::new();
        let mut line_buffer = String::new();
        let deadline = tokio::time::sleep(ms_duration(iperf_stream_timeout_ms(&self.body), 120000));
        tokio::pin!(deadline);
        let mut terminated_at: Option<Instant> = None;
        let mut status: Option<std::process::ExitStatus> = None;
        while out_open || err_open || status.is_none() {
            let grace = async {
                match terminated_at {
                    Some(at) => tokio::time::sleep(KILL_GRACE.saturating_sub(at.elapsed())).await,
                    None => std::future::pending::<()>().await,
                }
            };
            let running = status.is_none();
            tokio::select! {
                read = stdout.read(&mut out_buf), if out_open => match read {
                    Ok(0) | Err(_) => out_open = false,
                    Ok(n) => {
                        let chunk = out_decoder.decode(&out_buf[..n]);
                        if self.use_json_stream {
                            for (event, payload) in pump.push(&chunk) {
                                self.on_json_event(&event, &payload, assembler, state, path_info, reverse, bidir).await;
                            }
                        } else {
                            text_all.push_str(&chunk);
                            line_buffer.push_str(&chunk);
                            self.on_text(&mut line_buffer, state, reverse, bidir).await;
                        }
                    }
                },
                read = stderr.read(&mut err_buf), if err_open => match read {
                    Ok(0) | Err(_) => err_open = false,
                    Ok(n) => {
                        let text = js::trim(&strip_ansi(&String::from_utf8_lossy(&err_buf[..n])));
                        if !text.is_empty() {
                            state.last_error = text.clone();
                            self.emit("stderr", json!({ "message": text })).await;
                        }
                    }
                },
                exit = child.wait(), if running => {
                    status = Some(exit.unwrap_or_else(|_| failed_status()));
                }
                _ = &mut deadline, if running && terminated_at.is_none() => {
                    state.last_error = "iperf3 timed out.".into();
                    kill_tree(pid, false);
                    terminated_at = Some(Instant::now());
                }
                _ = self.cancel.cancelled(), if running && terminated_at.is_none() => {
                    state.cancelled = true;
                    kill_tree(pid, false);
                    terminated_at = Some(Instant::now());
                }
                _ = self.tx.closed(), if running && terminated_at.is_none() => {
                    state.cancelled = true;
                    kill_tree(pid, false);
                    terminated_at = Some(Instant::now());
                }
                _ = grace, if running => kill_tree(pid, true),
            }
            if status.is_some() && terminated_at.is_some() {
                // The leader is gone; make sure nothing it started outlives it.
                kill_tree(pid, true);
            }
        }
        let status = status.unwrap_or_else(failed_status);
        (status.code(), signal_name(&status))
    }

    #[allow(clippy::too_many_arguments)]
    async fn on_json_event(
        &self,
        event: &str,
        payload: &Value,
        assembler: &mut JsonStreamAssembler,
        state: &mut StreamState,
        path_info: &Value,
        reverse: bool,
        bidir: bool,
    ) {
        match assembler.push(event, payload) {
            "start" => {
                let p = Some(payload);
                let data = if truthy(p) {
                    js::or(get(p, "data"), p)
                } else {
                    None
                };
                let test_start = get(data, "test_start");
                let empty = json!("");
                let remote = js::or(
                    js::or(
                        get(test_start, "remote_host"),
                        path_info.pointer("/remote/address"),
                    ),
                    Some(&empty),
                );
                let protocol = js::or(get(test_start, "protocol"), Some(&empty));
                self.emit(
                    "peer",
                    json!({ "remoteHost": remote, "protocol": protocol }),
                )
                .await;
            }
            "interval" => {
                let Some(point) = assembler.last_interval().and_then(normalize_iperf_interval)
                else {
                    return;
                };
                state.emitted_intervals += 1;
                let series =
                    interval_series(&point, reverse, bidir).map_or(Value::Null, |s| s.to_value());
                self.emit("interval", json!({ "index": state.emitted_intervals, "series": series, "raw": point.to_value() }))
                    .await;
            }
            _ => {}
        }
    }

    async fn on_text(
        &self,
        line_buffer: &mut String,
        state: &mut StreamState,
        reverse: bool,
        bidir: bool,
    ) {
        let mut lines: Vec<String> = line_buffer
            .split('\n')
            .map(|l| l.strip_suffix('\r').unwrap_or(l).to_string())
            .collect();
        *line_buffer = lines.pop().unwrap_or_default();
        for line in lines {
            let Some(point) = parse_iperf_text_row(&line) else {
                continue;
            };
            if point.sender || point.receiver {
                continue;
            }
            state.emitted_intervals += 1;
            let series =
                text_row_series(&point, reverse, bidir).map_or(Value::Null, |s| s.to_value());
            self.emit(
                "interval",
                json!({ "index": state.emitted_intervals, "series": series, "raw": point.to_value(), "text": true }),
            )
            .await;
        }
    }
}

fn failed_status() -> std::process::ExitStatus {
    #[cfg(unix)]
    {
        use std::os::unix::process::ExitStatusExt;
        std::process::ExitStatus::from_raw(1 << 8)
    }
    #[cfg(windows)]
    {
        use std::os::windows::process::ExitStatusExt;
        std::process::ExitStatus::from_raw(1)
    }
}

fn is_str(value: Option<&Value>, expected: &str) -> bool {
    matches!(value, Some(Value::String(s)) if s == expected)
}

// ── /api/iperf/probe ─────────────────────────────────────────────────

/// `POST /api/iperf/probe` with the route's own validation.
pub async fn probe_request(body: &Value) -> Result<Value> {
    let b = Some(body);
    let host = js::trim(&js::string_or(get(b, "host"), ""));
    if host.is_empty() {
        // app-server's requiredString threw a plain Error → 500 APP_ERROR.
        return Err(ProbeXError::app("Missing required field: host"));
    }
    let five_two = json!(5201);
    let port = js::to_number(js::or(get(b, "port"), Some(&five_two)));
    if !port.is_finite() || port.trunc() != port || !(1.0..=65535.0).contains(&port) {
        return Err(ProbeXError::bad_request(
            "Port must be an integer in [1, 65535]",
        ));
    }
    let timeout = js::to_number(get(b, "connectTimeoutMs"));
    let timeout = if js::truthy_num(timeout) {
        timeout
    } else {
        3000.0
    };
    Ok(probe(&host, port as u16, timeout).await)
}

/// `probeIperfPeer(host, port, timeoutMs)`: is something listening there?
pub async fn probe(host: &str, port: u16, timeout_ms: f64) -> Value {
    let started = Instant::now();
    let window = js::min(10000.0, js::max(500.0, timeout_ms));
    let window = Duration::from_millis(if window.is_finite() {
        window as u64
    } else {
        500
    });
    let attempt = async {
        let addrs: Vec<std::net::SocketAddr> = match tokio::net::lookup_host((host, port)).await {
            Ok(addrs) => addrs.collect(),
            Err(error) => {
                let code = if error
                    .to_string()
                    .to_lowercase()
                    .contains("temporary failure")
                {
                    "EAI_AGAIN"
                } else {
                    "ENOTFOUND"
                };
                return Err(ProbeFailure::Dns(code));
            }
        };
        if addrs.is_empty() {
            return Err(ProbeFailure::Dns("ENOTFOUND"));
        }
        tokio::net::TcpStream::connect(&addrs[..])
            .await
            .map(drop)
            .map_err(ProbeFailure::Io)
    };
    let (reachable, listening, message) = match tokio::time::timeout(window, attempt).await {
        Ok(Ok(())) => (
            true,
            true,
            "TCP connection accepted — an iperf3 server (or another listener) is on this port."
                .to_string(),
        ),
        Err(_) => (
            false,
            false,
            format!(
                "No answer within {}s. Check the address, routing and firewall.",
                js::num_to_string(js::round(timeout_ms / 1000.0))
            ),
        ),
        Ok(Err(ProbeFailure::Dns(code))) => {
            (false, false, format!("Host name did not resolve ({code})."))
        }
        Ok(Err(ProbeFailure::Io(error))) => match error.kind() {
            std::io::ErrorKind::ConnectionRefused => (
                true,
                false,
                "Host answered but refused the port. Start `iperf3 -s` on the peer.".to_string(),
            ),
            std::io::ErrorKind::HostUnreachable | std::io::ErrorKind::NetworkUnreachable => (
                false,
                false,
                "No route to the peer. Check the cable, interface and route table.".to_string(),
            ),
            _ => (false, false, error.to_string()),
        },
    };
    json!({
        "host": host,
        "port": port,
        "latencyMs": started.elapsed().as_millis() as u64,
        "reachable": reachable,
        "listening": listening,
        "message": message,
    })
}

enum ProbeFailure {
    Dns(&'static str),
    Io(std::io::Error),
}

// ── /api/iperf/report and /api/iperf/save-report ─────────────────────

/// `POST /api/iperf/report`: analyze pasted/previous JSON, optionally save.
pub fn report(body: &Value, user_data_dir: &Path) -> Result<Value> {
    let b = Some(body);
    let payload = match get(b, "rawJson") {
        Some(Value::String(raw)) if !js::trim(raw).is_empty() => {
            let mut value: Value =
                serde_json::from_str(raw).map_err(|e| ProbeXError::app(e.to_string()))?;
            js::normalize_numbers(&mut value);
            Some(value)
        }
        _ => get(b, "result").cloned(),
    };
    let payload = match payload {
        Some(p) if truthy(Some(&p)) && (p.is_object() || p.is_array()) => p,
        _ => return Err(ProbeXError::bad_request("result or rawJson is required")),
    };
    let analysis = analyze_iperf_json(
        &payload,
        &AnalyzeOptions::new(get(b, "role"), is_true(get(b, "reverse")), false),
    );
    let empty = json!({});
    let metadata = js::or(get(b, "metadata"), Some(&empty))
        .cloned()
        .unwrap_or_default();
    let report = build_iperf_report(&analysis, &payload, &metadata);
    let saved = if truthy(get(b, "outputPath")) || truthy(get(b, "outputDir")) {
        write_iperf_report(&report, body, user_data_dir)
            .map_err(|e| ProbeXError::app(e.to_string()))?
    } else {
        Value::Null
    };
    Ok(json!({ "ok": true, "analysis": analysis.to_value(), "report": report, "saved": saved }))
}

/// `POST /api/iperf/save-report`: write already-generated Markdown.
pub fn save_report(body: &Value, user_data_dir: &Path) -> Result<Value> {
    let report = js::string_or(get(Some(body), "report"), "");
    if js::trim(&report).is_empty() {
        return Err(ProbeXError::bad_request("report content is required"));
    }
    let saved = write_iperf_report(&report, body, user_data_dir)
        .map_err(|e| ProbeXError::app(e.to_string()))?;
    let mut out = json!({ "ok": true });
    if let (Value::Object(target), Value::Object(source)) = (&mut out, saved) {
        target.extend(source);
    }
    Ok(out)
}

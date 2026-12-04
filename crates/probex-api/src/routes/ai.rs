//! AI assistant: external CLIs (Claude Code, Codex, Copilot) and a loopback
//! Ollama. probeX hosts no model itself; it assembles context and relays.

use std::process::Stdio;
use std::sync::Mutex;
use std::time::{Duration, Instant};

use axum::extract::{Query, State};
use axum::response::Response;
use futures_util::StreamExt;
use once_cell::sync::Lazy;
use probex_domain::{ErrorCode, ProbeXError};
use probex_runtime::tasks::login_required_message;
use regex::Regex;
use serde::Deserialize;
use serde_json::{json, Value};
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::process::Command;

use crate::body::{ok, s, JsonBody};
use crate::error::{ApiError, ApiResult};
use crate::ApiState;

pub const DEFAULT_OLLAMA_BASE_URL: &str = "http://127.0.0.1:11434";
const TOOL_CACHE_TTL: Duration = Duration::from_secs(30);
const CLI_TIMEOUT: Duration = Duration::from_secs(60);

static TOOL_CACHE: Lazy<Mutex<Option<(Instant, Value)>>> = Lazy::new(|| Mutex::new(None));

pub fn invalidate_tool_cache() {
    *TOOL_CACHE.lock().unwrap() = None;
}

/// Resolve a CLI name the way a shell would, including Windows `.cmd` shims
/// (which must run through `cmd.exe`). Returns argv[0] plus prefix args.
pub fn resolve_cli(name: &str) -> Option<(String, Vec<String>)> {
    let path = std::env::var_os("PATH")?;
    let exts: &[&str] = if cfg!(windows) {
        &[".exe", ".cmd", ".bat", ""]
    } else {
        &[""]
    };
    for dir in std::env::split_paths(&path) {
        for ext in exts {
            let candidate = dir.join(format!("{name}{ext}"));
            if candidate.is_file() {
                let text = candidate.display().to_string();
                if cfg!(windows) && (ext == &".cmd" || ext == &".bat") {
                    let comspec = std::env::var("ComSpec").unwrap_or_else(|_| "cmd.exe".into());
                    return Some((comspec, vec!["/d".into(), "/s".into(), "/c".into(), text]));
                }
                return Some((text, Vec::new()));
            }
        }
    }
    None
}

fn command_for(name: &str) -> Result<Command, String> {
    let (program, prefix) =
        resolve_cli(name).ok_or_else(|| format!("Command failed: {name} (not found on PATH)"))?;
    let mut command = Command::new(program);
    command.args(prefix);
    #[cfg(windows)]
    command.creation_flags(0x0800_0000);
    Ok(command)
}

async fn run_text(name: &str, args: &[&str]) -> Result<String, String> {
    let mut command = command_for(name)?;
    command
        .args(args)
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .kill_on_drop(true);
    let output = tokio::time::timeout(Duration::from_secs(5), command.output())
        .await
        .map_err(|_| format!("Command timed out: {name} {}", args.join(" ")))?
        .map_err(|e| e.to_string())?;
    if !output.status.success() {
        let stderr = String::from_utf8_lossy(&output.stderr).trim().to_string();
        return Err(
            format!("Command failed: {name} {}\n{stderr}", args.join(" "))
                .trim()
                .to_string(),
        );
    }
    Ok(String::from_utf8_lossy(&output.stdout).trim().to_string())
}

pub async fn tool_status(force: bool) -> Value {
    if !force {
        if let Some((at, cached)) = TOOL_CACHE.lock().unwrap().clone() {
            if at.elapsed() < TOOL_CACHE_TTL {
                return cached;
            }
        }
    }
    let mut tools = Vec::new();
    match run_text("claude", &["--version"]).await {
        Ok(version) => {
            let auth = match run_text("claude", &["auth", "status"]).await {
                Ok(text) => serde_json::from_str::<Value>(&text)
                    .unwrap_or_else(|e| json!({ "loggedIn": false, "error": e.to_string() })),
                Err(err) => json!({ "loggedIn": false, "error": err }),
            };
            let logged_in = auth.get("loggedIn") == Some(&json!(true));
            tools.push(json!({
                "name": "claude",
                "version": version,
                "ready": logged_in,
                "error": if logged_in { Value::Null } else {
                    auth.get("error").cloned().filter(|e| !e.is_null())
                        .unwrap_or(json!("Claude Code is installed but not logged in. Run /login in Claude Code."))
                },
                "auth": auth,
            }));
        }
        Err(err) => {
            tools.push(json!({ "name": "claude", "version": "", "ready": false, "error": err }))
        }
    }
    match run_text("codex", &["--version"]).await {
        Ok(version) => {
            tools.push(json!({ "name": "codex", "version": version, "ready": true, "error": null }))
        }
        Err(err) => {
            tools.push(json!({ "name": "codex", "version": "", "ready": false, "error": err }))
        }
    }
    match run_text("copilot", &["--version"]).await {
        Ok(_) => tools.push(
            json!({ "name": "copilot", "version": "installed", "ready": true, "error": null }),
        ),
        Err(err) => {
            tools.push(json!({ "name": "copilot", "version": "", "ready": false, "error": err }))
        }
    }
    let available: Vec<Value> = tools
        .iter()
        .filter(|t| t["ready"] == true)
        .map(|t| t["name"].clone())
        .collect();
    let status = json!({
        "available": available,
        "default": available.first().cloned().unwrap_or(json!("claude")),
        "tools": tools,
    });
    *TOOL_CACHE.lock().unwrap() = Some((Instant::now(), status.clone()));
    status
}

/// Only loopback `http://` origins are accepted: the endpoint receives the
/// whole session log, so it must not point off the machine.
pub fn normalize_ollama_base_url(value: &str, fallback: &str) -> String {
    let text = if value.trim().is_empty() {
        fallback.trim()
    } else {
        value.trim()
    };
    static RE: Lazy<Regex> = Lazy::new(|| {
        Regex::new(r"(?i)^http://(localhost|127(?:\.\d{1,3}){3}|\[::1\])(:\d{1,5})?/?$").unwrap()
    });
    match RE.captures(text) {
        Some(caps) => format!(
            "http://{}{}",
            caps[1].to_lowercase(),
            caps.get(2).map_or("", |m| m.as_str())
        ),
        None => fallback.to_string(),
    }
}

fn ollama_base_url(settings: &Value) -> Result<String, ApiError> {
    let url = normalize_ollama_base_url(
        settings
            .get("localModelBaseUrl")
            .and_then(Value::as_str)
            .unwrap_or(""),
        "",
    );
    if url.is_empty() {
        return Err(crate::error::legacy(
            ErrorCode::BadRequest,
            "OLLAMA_ENDPOINT_INVALID",
            "Ollama endpoint must be a loopback HTTP URL.",
        ));
    }
    Ok(url)
}

pub fn sanitize_model_name(value: &str) -> String {
    static RE: Lazy<Regex> =
        Lazy::new(|| Regex::new(r"^[A-Za-z0-9][A-Za-z0-9._:/-]{0,199}$").unwrap());
    let name = value.trim();
    if RE.is_match(name) {
        name.to_string()
    } else {
        String::new()
    }
}

fn validate_model_name(value: &str) -> Result<String, ApiError> {
    let name = sanitize_model_name(value);
    if name.is_empty() {
        return Err(crate::error::legacy(
            ErrorCode::BadRequest,
            "INVALID_MODEL_NAME",
            "Provide a valid Ollama model name, such as qwen2.5:7b.",
        ));
    }
    Ok(name)
}

fn http() -> reqwest::Client {
    reqwest::Client::builder()
        .no_proxy()
        .build()
        .unwrap_or_default()
}

pub async fn ollama_status(settings: &Value) -> Value {
    let endpoint = normalize_ollama_base_url(
        settings
            .get("localModelBaseUrl")
            .and_then(Value::as_str)
            .unwrap_or(""),
        DEFAULT_OLLAMA_BASE_URL,
    );
    let client = http();
    let tags = client
        .get(format!("{endpoint}/api/tags"))
        .timeout(Duration::from_millis(1200))
        .send()
        .await;
    match tags {
        Ok(response) if response.status().is_success() => {
            let payload: Value = response.json().await.unwrap_or(json!({}));
            let version = match client
                .get(format!("{endpoint}/api/version"))
                .timeout(Duration::from_millis(800))
                .send()
                .await
            {
                Ok(r) if r.status().is_success() => r
                    .json::<Value>()
                    .await
                    .ok()
                    .and_then(|v| v.get("version").and_then(Value::as_str).map(str::to_string))
                    .unwrap_or_default(),
                _ => String::new(),
            };
            let models: Vec<Value> = payload
                .get("models")
                .and_then(Value::as_array)
                .cloned()
                .unwrap_or_default()
                .into_iter()
                .map(|m| json!({
                    "name": m.get("name").or_else(|| m.get("model")).and_then(Value::as_str).unwrap_or(""),
                    "size": m.get("size").and_then(Value::as_f64).unwrap_or(0.0),
                    "modifiedAt": m.get("modified_at").and_then(Value::as_str).unwrap_or(""),
                }))
                .filter(|m| m["name"] != "")
                .collect();
            json!({ "endpoint": endpoint, "connected": true, "models": models, "version": version, "availabilityError": null })
        }
        Ok(response) => {
            json!({ "endpoint": endpoint, "connected": false, "models": [], "version": "", "availabilityError": format!("Ollama returned {}.", response.status().as_u16()) })
        }
        Err(err) => {
            json!({ "endpoint": endpoint, "connected": false, "models": [], "version": "", "availabilityError": format!("Cannot reach Ollama at {endpoint}: {err}") })
        }
    }
}

fn settings(state: &ApiState) -> Value {
    probex_storage::profile::read_profile(&state.ctx.user_data_dir)
        .get("settings")
        .cloned()
        .unwrap_or_else(|| json!({}))
}

#[derive(Deserialize)]
pub struct ForceQuery {
    force: Option<String>,
}

pub async fn status(State(state): State<ApiState>, Query(query): Query<ForceQuery>) -> Response {
    let cli = tool_status(query.force.as_deref() == Some("1")).await;
    let settings = settings(&state);
    let local = ollama_status(&settings).await;
    let model_name = settings
        .get("localModelName")
        .and_then(Value::as_str)
        .unwrap_or("");
    let ready = local["connected"] == true
        && local["models"]
            .as_array()
            .is_some_and(|m| m.iter().any(|x| x["name"] == model_name));
    let local_error = if ready {
        Value::Null
    } else if !local["availabilityError"].is_null() {
        local["availabilityError"].clone()
    } else if local["connected"] == true {
        json!("Select or pull a local model in Settings.")
    } else {
        json!("Ollama is not available. Configure it in Settings.")
    };
    let mut tools = cli["tools"].as_array().cloned().unwrap_or_default();
    tools.push(json!({ "name": "ollama", "version": local["version"], "ready": ready, "error": local_error }));
    let available: Vec<Value> = tools
        .iter()
        .filter(|t| t["ready"] == true)
        .map(|t| t["name"].clone())
        .collect();
    let use_default = settings.get("useOllamaByDefault") == Some(&json!(true));
    let mut out = cli.clone();
    out["tools"] = json!(tools);
    out["available"] = json!(available);
    out["default"] = if use_default && ready {
        json!("ollama")
    } else {
        cli["default"].clone()
    };
    ok(out)
}

pub async fn local_status(State(state): State<ApiState>) -> Response {
    ok(ollama_status(&settings(&state)).await)
}

pub async fn local_delete(State(state): State<ApiState>, JsonBody(body): JsonBody) -> ApiResult {
    let name = validate_model_name(&s(&body, "name"))?;
    let base = ollama_base_url(&settings(&state))?;
    let response = http()
        .post(format!("{base}/api/delete"))
        .json(&json!({ "name": name }))
        .timeout(Duration::from_secs(30))
        .send()
        .await
        .map_err(|e| {
            crate::error::legacy(ErrorCode::AppError, "OLLAMA_DELETE_FAILED", e.to_string())
        })?;
    if !response.status().is_success() {
        let status = response.status().as_u16();
        let text: String = response
            .text()
            .await
            .unwrap_or_default()
            .chars()
            .take(1000)
            .collect();
        return Err(crate::error::legacy(
            ErrorCode::AppError,
            "OLLAMA_DELETE_FAILED",
            format!("Ollama returned {status}: {text}"),
        ));
    }
    Ok(ok(json!({ "ok": true, "name": name })))
}

pub async fn local_pull(State(state): State<ApiState>, JsonBody(body): JsonBody) -> ApiResult {
    let name = validate_model_name(&s(&body, "name"))?;
    let base = ollama_base_url(&settings(&state))?;
    let (emit, response) = crate::sse::channel();
    tokio::spawn(async move {
        let result: Result<(), String> = async {
            let response = http()
                .post(format!("{base}/api/pull"))
                .json(&json!({ "name": name, "stream": true }))
                .send()
                .await
                .map_err(|e| e.to_string())?;
            if !response.status().is_success() {
                let status = response.status().as_u16();
                let text: String = response
                    .text()
                    .await
                    .unwrap_or_default()
                    .chars()
                    .take(2000)
                    .collect();
                return Err(format!("Ollama returned {status}: {text}"));
            }
            let mut stream = response.bytes_stream();
            let mut buffer = String::new();
            while let Some(chunk) = stream.next().await {
                if emit.is_closed() {
                    return Err("aborted".into());
                }
                buffer.push_str(&String::from_utf8_lossy(&chunk.map_err(|e| e.to_string())?));
                while let Some(pos) = buffer.find('\n') {
                    let line: String = buffer.drain(..=pos).collect();
                    if line.trim().is_empty() {
                        continue;
                    }
                    let progress: Value =
                        serde_json::from_str(line.trim()).map_err(|e| e.to_string())?;
                    if let Some(err) = progress.get("error") {
                        return Err(probex_runtime::agent::value_string(err));
                    }
                    emit.emit("progress", progress).await;
                }
            }
            if !buffer.trim().is_empty() {
                let progress: Value =
                    serde_json::from_str(buffer.trim()).map_err(|e| e.to_string())?;
                if let Some(err) = progress.get("error") {
                    return Err(probex_runtime::agent::value_string(err));
                }
                emit.emit("progress", progress).await;
            }
            Ok(())
        }
        .await;
        match result {
            Ok(()) => {
                emit.emit("done", json!({ "ok": true, "name": name })).await;
            }
            Err(message) => {
                if message != "aborted" {
                    emit.emit("error", json!({ "message": message })).await;
                }
                emit.emit("done", json!({ "ok": false, "name": name }))
                    .await;
            }
        }
    });
    Ok(response)
}

pub fn normalize_ai_response(parsed: &Value) -> Value {
    let commands: Vec<Value> = parsed
        .get("commands")
        .and_then(Value::as_array)
        .cloned()
        .unwrap_or_default()
        .iter()
        .map(|c| {
            let risk = c.get("risk").and_then(Value::as_str).unwrap_or("");
            json!({
                "cmd": crate::body::s(c, "cmd"),
                "desc": crate::body::s(c, "desc"),
                "risk": if ["safe", "caution", "dangerous"].contains(&risk) { risk } else { "caution" },
            })
        })
        .collect();
    let refs: Vec<Value> = parsed
        .get("codeRefs")
        .and_then(Value::as_array)
        .cloned()
        .unwrap_or_default()
        .iter()
        .map(|r| json!({
            "file": crate::body::s(r, "file"),
            "line": r.get("line").and_then(probex_runtime::agent::value_f64).filter(|n| n.is_finite()).map(|n| n as i64).unwrap_or(0),
            "snippet": crate::body::s(r, "snippet"),
        }))
        .collect();
    json!({
        "answer": crate::body::s(parsed, "answer"),
        "commands": commands,
        "codeRefs": refs,
        "notes": crate::body::s(parsed, "notes"),
    })
}

pub fn parse_ai_response(raw: &str) -> Value {
    if let Ok(parsed) = serde_json::from_str::<Value>(raw) {
        if let (Some(result), None) = (
            parsed.get("result").and_then(Value::as_str),
            parsed.get("answer"),
        ) {
            return parse_ai_response(result);
        }
        if parsed.is_object() {
            return normalize_ai_response(&parsed);
        }
    }
    if let (Some(start), Some(end)) = (raw.find('{'), raw.rfind('}')) {
        if end > start {
            if let Ok(parsed) = serde_json::from_str::<Value>(&raw[start..=end]) {
                return normalize_ai_response(&parsed);
            }
        }
    }
    json!({ "answer": raw, "commands": [], "codeRefs": [], "notes": "" })
}

fn login_response(tool_label: &str, raw: &str) -> Value {
    let answer = [
        format!("{tool_label} 还没有完成登录，所以这次无法调用本地 AI。"),
        String::new(),
        "请在一个普通终端里启动对应的 AI CLI，并按提示执行 `/login` 完成认证；登录成功后回到 probeX Assistant 重新提问即可。".to_string(),
        String::new(),
        format!("原始提示：{raw}"),
    ]
    .join("\n");
    json!({
        "answer": answer,
        "commands": [],
        "codeRefs": [],
        "notes": "这不是 probeX 串口会话问题，而是本机 AI CLI 的账号状态。",
    })
}

pub struct PromptInput<'a> {
    pub question: &'a str,
    pub hwinfo_markdown: &'a str,
    pub session_meta: &'a Value,
    pub session_log_text: &'a str,
    pub log_lines: usize,
    pub workspace_paths: &'a [Value],
    pub extra_context: &'a str,
    pub previous_history: &'a [Value],
}

pub fn build_ai_prompt(opts: &PromptInput) -> String {
    let mut lines: Vec<String> = vec![
        "## Role".into(),
        "You are an embedded Linux debugging assistant. The user is debugging a module via a serial terminal. You have access to the local SDK source code.".into(),
        String::new(),
    ];
    if !opts.hwinfo_markdown.is_empty() {
        lines.push(opts.hwinfo_markdown.to_string());
        lines.push(String::new());
    }
    let m = opts.session_meta;
    let port = s(m, "port");
    if !port.is_empty() {
        let baud = s(m, "baudrate");
        let bytesize = s(m, "bytesize");
        let parity = s(m, "parity");
        let stopbits = s(m, "stopbits");
        lines.push("### Active Serial Session".into());
        lines.push(format!(
            "- Port: {port} @ {} {}{}{}",
            if baud.is_empty() { "?" } else { &baud },
            if bytesize.is_empty() { "8" } else { &bytesize },
            if parity.is_empty() { "N" } else { &parity },
            if stopbits.is_empty() { "1" } else { &stopbits },
        ));
        let kind = s(m, "type");
        let st = s(m, "state");
        lines.push(format!(
            "- Type: {}  State: {}",
            if kind.is_empty() { "serial" } else { &kind },
            if st.is_empty() { "unknown" } else { &st }
        ));
        let module = s(m, "module");
        if !module.is_empty() {
            lines.push(format!("- Module: {module}"));
        }
        let firmware = s(m, "firmware");
        if !firmware.is_empty() {
            lines.push(format!("- Firmware: {firmware}"));
        }
        lines.push(String::new());
    }
    if !opts.workspace_paths.is_empty() {
        lines.push("### Workspace / SDK Paths".into());
        for p in opts.workspace_paths {
            lines.push(format!("- {}", probex_runtime::agent::value_string(p)));
        }
        lines.push(String::new());
    }
    if !opts.session_log_text.is_empty() {
        let all: Vec<&str> = opts
            .session_log_text
            .split('\n')
            .map(|l| l.strip_suffix('\r').unwrap_or(l))
            .collect();
        let tail = &all[all.len().saturating_sub(opts.log_lines.max(1))..];
        lines.push(format!(
            "### Recent Terminal Output (last {} lines)",
            tail.len()
        ));
        lines.push("```text".into());
        let joined = tail.join("\n");
        let units: Vec<u16> = joined.encode_utf16().collect();
        let start = units.len().saturating_sub(80_000);
        lines.push(String::from_utf16_lossy(&units[start..]));
        lines.push("```".into());
        lines.push(String::new());
    }
    if !opts.previous_history.is_empty() {
        lines.push("### Conversation History".into());
        let start = opts.previous_history.len().saturating_sub(10);
        for (i, h) in opts.previous_history[start..].iter().enumerate() {
            lines.push(format!(
                "**Q{}:** {}",
                i + 1,
                probex_runtime::agent::value_string(h.get("question").unwrap_or(&Value::Null))
            ));
            let answer = String::from_utf16_lossy(
                &s(h, "answer")
                    .encode_utf16()
                    .take(200)
                    .collect::<Vec<u16>>(),
            );
            lines.push(format!("**A{}:** {answer}", i + 1));
            lines.push(String::new());
        }
    }
    if !opts.extra_context.is_empty() {
        lines.push("### Additional Context".into());
        lines.push(opts.extra_context.to_string());
        lines.push(String::new());
    }
    lines.extend([
        "## User Question".into(),
        opts.question.to_string(),
        String::new(),
        "## Response Format".into(),
        "Return a single JSON object with these fields (no markdown fences, no extra commentary):".into(),
        "```json".into(),
        "{".into(),
        "  \"answer\": \"Your analysis and answer in Markdown\",".into(),
        "  \"commands\": [".into(),
        "    {\"cmd\": \"shell command\", \"desc\": \"what it does\", \"risk\": \"safe|caution|dangerous\"}".into(),
        "  ],".into(),
        "  \"codeRefs\": [".into(),
        "    {\"file\": \"relative/path\", \"line\": 42, \"snippet\": \"relevant code\"}".into(),
        "  ],".into(),
        "  \"notes\": \"Additional caveats or follow-up suggestions\"".into(),
        "}".into(),
        "```".into(),
        String::new(),
        "Risk levels: \"safe\" = read-only, \"caution\" = may write config, \"dangerous\" = destructive (rm, reboot, flash, fw_setenv).".into(),
    ]);
    lines.join("\n")
}

/// Run an AI CLI with the prompt, streaming stdout chunks to `on_chunk`.
async fn invoke_cli(
    tool: &str,
    prompt: String,
    cwd: &std::path::Path,
    emit: &crate::sse::Emitter,
) -> Value {
    let label = if tool == "claude" {
        "Claude Code".to_string()
    } else {
        tool.to_string()
    };
    let mut command = match command_for(tool) {
        Ok(c) => c,
        Err(err) => {
            return json!({ "answer": if tool == "claude" { format!("Claude Code error: {err}") } else { format!("{tool} failed to start: {err}") }, "commands": [], "codeRefs": [], "notes": "" })
        }
    };
    let prompt_file = cwd.join(format!(
        "ai_prompt_{}.md",
        chrono::Utc::now().timestamp_millis()
    ));
    if tool == "claude" {
        command.args(["-p", "--input-format", "text", "--output-format", "json"]);
    } else {
        let _ = std::fs::write(&prompt_file, &prompt);
        command
            .args(["-p", "Analyze the context and respond.", "--input-file"])
            .arg(&prompt_file);
    }
    command
        .current_dir(cwd)
        .env("NO_COLOR", "1")
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .kill_on_drop(true);
    let mut child = match command.spawn() {
        Ok(child) => child,
        Err(err) => {
            let _ = std::fs::remove_file(&prompt_file);
            return json!({ "answer": if tool == "claude" { format!("Claude Code error: {err}") } else { format!("{tool} failed to start: {err}") }, "commands": [], "codeRefs": [], "notes": "" });
        }
    };
    let mut stdin = child.stdin.take().unwrap();
    let feed = if tool == "claude" {
        prompt.clone()
    } else {
        String::new()
    };
    tokio::spawn(async move {
        let _ = stdin.write_all(feed.as_bytes()).await;
        let _ = stdin.shutdown().await;
    });
    let mut stdout = child.stdout.take().unwrap();
    let mut stderr_pipe = child.stderr.take().unwrap();
    let err_task = tokio::spawn(async move {
        let mut text = String::new();
        let _ = stderr_pipe.read_to_string(&mut text).await;
        text
    });
    let mut out = Vec::new();
    let mut buf = vec![0u8; 8192];
    let deadline = tokio::time::Instant::now() + CLI_TIMEOUT;
    loop {
        match tokio::time::timeout_at(deadline, stdout.read(&mut buf)).await {
            Ok(Ok(0)) | Ok(Err(_)) => break,
            Ok(Ok(n)) => {
                out.extend_from_slice(&buf[..n]);
                emit.emit(
                    "answer_chunk",
                    json!({ "text": String::from_utf8_lossy(&buf[..n]) }),
                )
                .await;
            }
            Err(_) => {
                let _ = child.kill().await;
                break;
            }
        }
    }
    let status = child.wait().await.ok();
    let stderr = err_task.await.unwrap_or_default();
    let _ = std::fs::remove_file(&prompt_file);
    let stdout = String::from_utf8_lossy(&out).into_owned();
    let login = login_required_message(
        &[stdout.clone(), stderr.clone()]
            .into_iter()
            .filter(|s| !s.is_empty())
            .collect::<Vec<_>>()
            .join("\n"),
    );
    if !login.is_empty() {
        invalidate_tool_cache();
        return login_response(&label, &login);
    }
    let code = status.and_then(|s| s.code());
    if tool == "claude" && code != Some(0) && stdout.trim().is_empty() {
        return json!({
            "answer": format!("Claude Code exited with code {}. {}\n\nTry: which claude && claude --version", code.map(|c| c.to_string()).unwrap_or_else(|| "null".into()), if stderr.is_empty() { "No output." } else { &stderr }),
            "commands": [], "codeRefs": [], "notes": "",
        });
    }
    parse_ai_response(&stdout)
}

async fn invoke_ollama(prompt: &str, settings: &Value, model: &str) -> Result<Value, String> {
    let base = ollama_base_url(settings).map_err(|e| e.0.message)?;
    let response = http()
        .post(format!("{base}/api/chat"))
        .json(&json!({
            "model": model,
            "messages": [{ "role": "user", "content": prompt }],
            "format": "json",
            "stream": false,
            "options": { "temperature": 0.2 },
        }))
        .timeout(Duration::from_secs(180))
        .send()
        .await
        .map_err(|e| e.to_string())?;
    if !response.status().is_success() {
        let status = response.status().as_u16();
        let text: String = response
            .text()
            .await
            .unwrap_or_default()
            .chars()
            .take(2000)
            .collect();
        return Err(format!("Ollama returned {status}: {text}"));
    }
    let payload: Value = response.json().await.map_err(|e| e.to_string())?;
    let content = payload
        .pointer("/message/content")
        .and_then(Value::as_str)
        .unwrap_or("");
    if content.is_empty() {
        return Err("Ollama returned an empty response.".into());
    }
    Ok(parse_ai_response(content))
}

pub async fn ask(State(state): State<ApiState>, JsonBody(body): JsonBody) -> ApiResult {
    let question = s(&body, "question").trim().to_string();
    if question.is_empty() {
        return Err(ApiError(ProbeXError::bad_request("question is required")));
    }
    let (emit, response) = crate::sse::channel();
    tokio::spawn(async move {
        let result: Result<(), String> = async {
            emit.emit(
                "status",
                json!({ "phase": "collecting", "message": "Collecting hardware info…" }),
            )
            .await;
            let hwinfo = if body.get("includeHwinfo") != Some(&json!(false)) {
                crate::routes::devices::hwinfo_markdown()
                    .await
                    .unwrap_or_default()
            } else {
                String::new()
            };
            emit.emit(
                "status",
                json!({ "phase": "assembling", "message": "Assembling context…" }),
            )
            .await;
            let session = state.service.session(&s(&body, "sessionId"));
            let meta = session
                .as_ref()
                .map(|s| s.public())
                .unwrap_or_else(|| json!({}));
            let log_text = match (&session, body.get("includeLog") != Some(&json!(false))) {
                (Some(session), true) => {
                    String::from_utf8_lossy(&session.log_snapshot().1).into_owned()
                }
                _ => String::new(),
            };
            let empty = Vec::new();
            let prompt = build_ai_prompt(&PromptInput {
                question: &question,
                hwinfo_markdown: &hwinfo,
                session_meta: &meta,
                session_log_text: &log_text,
                log_lines: body
                    .get("logLines")
                    .and_then(Value::as_u64)
                    .filter(|n| *n > 0)
                    .unwrap_or(200) as usize,
                workspace_paths: body
                    .get("workspacePaths")
                    .and_then(Value::as_array)
                    .unwrap_or(&empty),
                extra_context: body
                    .get("extraContext")
                    .and_then(Value::as_str)
                    .unwrap_or(""),
                previous_history: body
                    .get("previousHistory")
                    .and_then(Value::as_array)
                    .unwrap_or(&empty),
            });
            let tool = {
                let t = s(&body, "tool");
                if t.is_empty() {
                    "claude".to_string()
                } else {
                    t
                }
            };
            if tool == "ollama" {
                let settings = settings(&state);
                let model = settings
                    .get("localModelName")
                    .and_then(Value::as_str)
                    .unwrap_or("")
                    .trim()
                    .to_string();
                if model.is_empty() {
                    return Err("Select a downloaded local model in Settings first.".into());
                }
                emit.emit(
                    "status",
                    json!({ "phase": "asking", "message": format!("Asking local model {model}…") }),
                )
                .await;
                let result = invoke_ollama(&prompt, &settings, &model).await?;
                emit.emit("result", result).await;
            } else if ["claude", "codex", "copilot"].contains(&tool.as_str()) {
                let message = if tool == "claude" {
                    "Asking Claude Code…".to_string()
                } else {
                    format!("Asking {tool}…")
                };
                emit.emit("status", json!({ "phase": "asking", "message": message }))
                    .await;
                let result = invoke_cli(&tool, prompt, &state.ctx.user_data_dir, &emit).await;
                emit.emit("result", result).await;
            } else {
                return Err(format!("Unknown AI tool: {tool}"));
            }
            emit.emit("done", json!({ "elapsed": 0 })).await;
            Ok(())
        }
        .await;
        if let Err(message) = result {
            emit.emit("error", json!({ "message": message })).await;
            emit.emit("done", json!({ "error": message })).await;
        }
    });
    Ok(response)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn ollama_url_is_loopback_only() {
        assert_eq!(
            normalize_ollama_base_url("http://127.0.0.1:11434/", ""),
            "http://127.0.0.1:11434"
        );
        assert_eq!(
            normalize_ollama_base_url("http://localhost:11434", ""),
            "http://localhost:11434"
        );
        assert_eq!(normalize_ollama_base_url("http://10.0.0.1:11434", ""), "");
        assert_eq!(normalize_ollama_base_url("https://127.0.0.1", "x"), "x");
        assert_eq!(normalize_ollama_base_url("http://127.0.0.1/api", "x"), "x");
    }

    #[test]
    fn ai_response_parsing() {
        let wrapped = r#"{"result":"{\"answer\":\"hi\",\"commands\":[{\"cmd\":\"ls\",\"risk\":\"bogus\"}]}"}"#;
        let parsed = parse_ai_response(wrapped);
        assert_eq!(parsed["answer"], "hi");
        assert_eq!(parsed["commands"][0]["risk"], "caution");
        let fallback = parse_ai_response("plain words");
        assert_eq!(fallback["answer"], "plain words");
        let embedded = parse_ai_response("noise {\"answer\":\"x\"} tail");
        assert_eq!(embedded["answer"], "x");
    }

    #[test]
    fn model_names() {
        assert_eq!(sanitize_model_name("qwen2.5:7b"), "qwen2.5:7b");
        assert_eq!(sanitize_model_name("../etc"), "");
    }
}

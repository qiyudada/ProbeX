//! Agent access to live sessions.
//!
//! An agent never owns a port. It reaches the device only through
//! [`agent_exec`], [`agent_capture`] and [`agent_session_info`], which sit on the
//! same serialized [`Session::write`] the human uses, so an AI-issued `top` and a
//! hand-typed `top` travel an identical path to the wire. Dangerous commands are
//! held for a human decision made by the core, never by the page.

use std::collections::HashMap;
use std::path::PathBuf;
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use base64::Engine;
use once_cell::sync::Lazy;
use probex_domain::{Actor, ErrorCode, ProbeXError};
use regex::Regex;
use serde_json::{json, Value};
use tokio::sync::oneshot;

use crate::bus::EventBus;
use crate::ids::new_id;
use crate::session::{split_lines, Session};

pub const APPROVAL_TIMEOUT: Duration = Duration::from_secs(120);
pub const ATTACH_DEFAULT_TTL_MIN: i64 = 120;
pub const ATTACH_MIN_TTL_MIN: i64 = 5;
pub const ATTACH_MAX_TTL_MIN: i64 = 24 * 60;
pub const TAIL_DEFAULT_BYTES: i64 = 16 * 1024;
pub const TAIL_MAX_BYTES: i64 = 1024 * 1024;
pub const TAIL_MAX_LINES: i64 = 5000;

pub struct DangerousCommand {
    pub pattern_id: &'static str,
    regex: Regex,
    pub hint: &'static str,
}

static DANGEROUS: Lazy<Vec<DangerousCommand>> = Lazy::new(|| {
    vec![
        DangerousCommand {
            pattern_id: "flash",
            regex: Regex::new(r"(?i)\bmtd\s+write\b|\bfw_setenv\b|\bflash_erase\b|\bsysupgrade\b|\bubiattach\b|\bmtdblock").unwrap(),
            hint: "写入 flash / 修改引导环境变量",
        },
        DangerousCommand {
            pattern_id: "reboot",
            regex: Regex::new(r"(?i)\breboot\b|\bpoweroff\b|\bhalt\b|\bshutdown\b|\breset\b").unwrap(),
            hint: "重启或断电",
        },
        DangerousCommand {
            pattern_id: "destructive",
            regex: Regex::new(r"(?i)\brm\s+-[a-z]*[rf]|\bmkfs\b|\bdd\s+if=|\bformat\b").unwrap(),
            hint: "不可逆的文件系统操作",
        },
    ]
});

pub fn classify_command(text: &str) -> Option<&'static DangerousCommand> {
    DANGEROUS.iter().find(|entry| entry.regex.is_match(text))
}

pub fn denial_hint(reason: &str) -> &'static str {
    match reason {
        "timeout" => "等待确认超时，命令没有发送到设备。",
        "stopped_by_user" => "任务已被手动停止，这条命令没有发送到设备。",
        "agent_stopped" | "agent_ended" => "任务已经结束，这条命令没有发送到设备。",
        "budget" => "任务已到预算上限，这条命令没有发送到设备。",
        "wall_clock" => "任务已到时间预算，这条命令没有发送到设备。",
        "tool_calls" => "任务已到工具调用预算，这条命令没有发送到设备。",
        "attachment_detached" => "外部接入已断开，这条命令没有发送到设备。",
        "attachment_expired" => "外部接入已过期，这条命令没有发送到设备。",
        "server_stopped" => "probeX 服务已关闭，这条命令没有发送到设备。",
        "spawn_failed" => "AI 任务没能启动，这条命令没有发送到设备。",
        _ => "未获批准，命令没有发送到设备。",
    }
}

/// `Math.min(max, Math.max(min, Math.round(n)))` with a fallback for NaN.
pub fn clamp_int(value: &Value, min: i64, max: i64, fallback: i64) -> i64 {
    let number = match value {
        Value::Number(n) => n.as_f64(),
        Value::String(s) => {
            let t = s.trim();
            if t.is_empty() {
                Some(0.0)
            } else {
                t.parse::<f64>().ok()
            }
        }
        Value::Bool(b) => Some(if *b { 1.0 } else { 0.0 }),
        Value::Null => Some(0.0),
        _ => None,
    };
    match number {
        Some(n) if n.is_finite() => (n.round() as i64).clamp(min, max),
        _ => fallback,
    }
}

// ── Approvals ────────────────────────────────────────────────────────────

struct PendingApproval {
    agent_id: String,
    session_id: String,
    tx: Option<oneshot::Sender<(bool, String)>>,
}

#[derive(Clone, Default)]
pub struct Approvals {
    inner: Arc<Mutex<HashMap<String, PendingApproval>>>,
}

impl Approvals {
    /// Ask the human. Resolves to `(allowed, reason)`; a timeout denies.
    pub async fn request(
        &self,
        bus: &EventBus,
        agent_id: &str,
        session_id: &str,
        command: &str,
        risk: &DangerousCommand,
    ) -> (bool, String) {
        let request_id = new_id("cfm");
        let (tx, rx) = oneshot::channel();
        self.inner.lock().unwrap().insert(
            request_id.clone(),
            PendingApproval {
                agent_id: agent_id.to_string(),
                session_id: session_id.to_string(),
                tx: Some(tx),
            },
        );
        bus.publish(json!({
            "type": "agent.confirm_request",
            "requestId": request_id,
            "agentId": agent_id,
            "sessionId": session_id,
            "command": command,
            "risk": risk.pattern_id,
            "hint": risk.hint,
            "expiresInMs": APPROVAL_TIMEOUT.as_millis() as u64,
        }));
        let verdict = tokio::time::timeout(APPROVAL_TIMEOUT, rx).await;
        self.inner.lock().unwrap().remove(&request_id);
        match verdict {
            Ok(Ok(answer)) => answer,
            Ok(Err(_)) => (false, "agent_ended".into()),
            Err(_) => (false, "timeout".into()),
        }
    }

    /// Answer from the UI. Returns `None` when unknown/expired, and refuses an
    /// answer posted under a different owner.
    pub fn answer(&self, request_id: &str, path_agent_id: &str, allow: bool) -> Value {
        let mut map = self.inner.lock().unwrap();
        let Some(entry) = map.get_mut(request_id) else {
            return json!({ "ok": false, "reason": "unknown_or_expired_request" });
        };
        if entry.agent_id != path_agent_id {
            return json!({ "ok": false, "reason": "agent_mismatch" });
        }
        let Some(tx) = entry.tx.take() else {
            return json!({ "ok": false, "reason": "unknown_or_expired_request" });
        };
        map.remove(request_id);
        let reason = if allow { "allowed" } else { "user_denied" };
        if tx.send((allow, reason.to_string())).is_err() {
            return json!({ "ok": false, "reason": "unknown_or_expired_request" });
        }
        json!({ "ok": true, "allowed": allow, "reason": reason })
    }

    /// Deny everything an owner still has pending (task ended, detached...).
    pub fn release(&self, bus: &EventBus, agent_id: &str, session_id: Option<&str>, reason: &str) {
        let pending: Vec<(String, PendingApproval)> = {
            let mut map = self.inner.lock().unwrap();
            let ids: Vec<String> = map
                .iter()
                .filter(|(_, e)| {
                    e.agent_id == agent_id && session_id.is_none_or(|s| e.session_id == s)
                })
                .map(|(k, _)| k.clone())
                .collect();
            ids.into_iter()
                .filter_map(|id| map.remove(&id).map(|e| (id, e)))
                .collect()
        };
        for (request_id, mut entry) in pending {
            if let Some(tx) = entry.tx.take() {
                let _ = tx.send((false, reason.to_string()));
            }
            bus.publish(json!({
                "type": "agent.confirm_closed",
                "agentId": agent_id,
                "sessionId": entry.session_id,
                "requestId": request_id,
                "reason": reason,
            }));
        }
    }

    pub fn release_all(&self, bus: &EventBus, reason: &str) {
        let owners: Vec<String> = self
            .inner
            .lock()
            .unwrap()
            .values()
            .map(|e| e.agent_id.clone())
            .collect();
        for owner in owners {
            self.release(bus, &owner, None, reason);
        }
    }
}

// ── Collectors ───────────────────────────────────────────────────────────

pub struct CollectOptions {
    pub quiet_ms: u64,
    pub duration_ms: u64,
    pub max_bytes: usize,
    pub until: Option<Regex>,
}

pub struct Collected {
    pub buffer: Vec<u8>,
    pub stopped_by: &'static str,
    pub started_at: chrono::DateTime<chrono::Utc>,
    pub ended_at: chrono::DateTime<chrono::Utc>,
}

/// A registered tap. Created *before* a write so no reply byte is missed.
pub struct Collector {
    session: Arc<Session>,
    tap_id: u64,
    rx: tokio::sync::mpsc::UnboundedReceiver<bytes::Bytes>,
    options: CollectOptions,
    started_at: chrono::DateTime<chrono::Utc>,
}

impl Collector {
    pub fn open(session: &Arc<Session>, options: CollectOptions) -> Self {
        let (tap_id, rx) = session.tap();
        Self {
            session: session.clone(),
            tap_id,
            rx,
            options,
            started_at: chrono::Utc::now(),
        }
    }

    pub fn release(self, stopped_by: &'static str) -> Collected {
        self.session.untap(self.tap_id);
        Collected {
            buffer: Vec::new(),
            stopped_by,
            started_at: self.started_at,
            ended_at: chrono::Utc::now(),
        }
    }

    pub async fn collect(mut self) -> Collected {
        let deadline = Instant::now() + Duration::from_millis(self.options.duration_ms);
        let quiet_enabled = self.options.quiet_ms > 0 && self.options.until.is_none();
        let mut quiet_deadline =
            quiet_enabled.then(|| Instant::now() + Duration::from_millis(self.options.quiet_ms));
        let mut buffer = Vec::new();
        let mut text_tail = String::new();
        let stopped_by = loop {
            let next_deadline = match quiet_deadline {
                Some(q) if q < deadline => q,
                _ => deadline,
            };
            let wait = next_deadline.saturating_duration_since(Instant::now());
            match tokio::time::timeout(wait, self.rx.recv()).await {
                Ok(Some(chunk)) => {
                    buffer.extend_from_slice(&chunk);
                    if buffer.len() >= self.options.max_bytes {
                        break "max_bytes";
                    }
                    if let Some(re) = &self.options.until {
                        text_tail.push_str(&String::from_utf8_lossy(&chunk));
                        if text_tail.len() > 65536 {
                            let mut cut = text_tail.len() - 65536;
                            while !text_tail.is_char_boundary(cut) {
                                cut += 1;
                            }
                            text_tail.drain(..cut);
                        }
                        if re.is_match(&text_tail) {
                            break "until_pattern";
                        }
                    }
                    if quiet_enabled {
                        quiet_deadline =
                            Some(Instant::now() + Duration::from_millis(self.options.quiet_ms));
                    }
                }
                Ok(None) => break "timeout",
                Err(_) => {
                    if Instant::now() >= deadline {
                        break "timeout";
                    }
                    break "quiet";
                }
            }
        };
        self.session.untap(self.tap_id);
        Collected {
            buffer,
            stopped_by,
            started_at: self.started_at,
            ended_at: chrono::Utc::now(),
        }
    }
}

fn iso(t: chrono::DateTime<chrono::Utc>) -> String {
    t.to_rfc3339_opts(chrono::SecondsFormat::Millis, true)
}

fn session_port(session: &Session) -> (Value, Value) {
    let info = session.info();
    (json!(info.port), json!(info.baudrate))
}

/// `POST /api/serial/:id/agent-exec`
pub async fn agent_exec(
    session: &Arc<Session>,
    body: &Value,
    bus: &EventBus,
    approvals: &Approvals,
) -> Result<Value, ProbeXError> {
    let text = body.get("text").map(value_string).unwrap_or_default();
    let agent_id = body.get("agentId").map(value_string).unwrap_or_default();
    let hex_payload = match body.get("hex").map(value_string).filter(|s| !s.is_empty()) {
        Some(hex) => Some(probex_device::serial::parse_hex_payload(&hex)?),
        None => None,
    };
    if text.is_empty() && hex_payload.is_none() {
        return Err(ProbeXError::bad_request("text or hex is required"));
    }
    let display = match &hex_payload {
        Some(bytes) => format!("[hex] {}", probex_device::serial::format_hex(bytes)),
        None => text.clone(),
    };
    let gate_text = match &hex_payload {
        Some(bytes) => format!(
            "{text}\n{}",
            bytes.iter().map(|b| *b as char).collect::<String>()
        ),
        None => text.clone(),
    };
    let risk = classify_command(&gate_text);
    if let Some(risk) = risk {
        let (allowed, reason) = approvals
            .request(bus, &agent_id, &session.id, &display, risk)
            .await;
        session.audit(
            &Actor::Agent(if agent_id.is_empty() {
                "api".into()
            } else {
                agent_id.clone()
            }),
            "agent.approval",
            json!({ "command": display, "risk": risk.pattern_id }),
            if allowed { "allowed" } else { &reason },
        );
        if !allowed {
            bus.publish(json!({
                "type": "agent.command_denied",
                "agentId": agent_id,
                "sessionId": session.id,
                "command": display,
                "risk": risk.pattern_id,
                "reason": reason,
            }));
            return Ok(json!({
                "ok": false,
                "denied": true,
                "denied_by": reason,
                "risk": risk.pattern_id,
                "text": display,
                "hint": format!("{}：{}", risk.hint, denial_hint(&reason)),
            }));
        }
    }
    let line_ending = body
        .get("lineEnding")
        .map(value_string)
        .unwrap_or_else(|| "crlf".into());
    let payload = hex_payload
        .unwrap_or_else(|| probex_device::serial::encode_text_payload(&text, &line_ending));
    let read_response = body.get("readResponse") != Some(&Value::Bool(false));
    let collector = read_response.then(|| {
        Collector::open(
            session,
            CollectOptions {
                quiet_ms: clamp_int(body.get("quietMs").unwrap_or(&Value::Null), 0, 10_000, 0)
                    as u64,
                duration_ms: clamp_int(
                    body.get("responseTimeoutMs").unwrap_or(&json!(2000)),
                    100,
                    60_000,
                    2000,
                ) as u64,
                max_bytes: clamp_int(
                    body.get("maxBytes").unwrap_or(&json!(262144)),
                    256,
                    4 * 1024 * 1024,
                    262_144,
                ) as usize,
                until: None,
            },
        )
    });
    let risk_id = risk.map(|r| r.pattern_id);
    bus.publish(json!({
        "type": "agent.command",
        "agentId": agent_id,
        "sessionId": session.id,
        "command": display,
        "origin": "agent",
        "risk": risk_id,
    }));
    let (port, baudrate) = session_port(session);
    let actor = Actor::Agent(if agent_id.is_empty() {
        "api".into()
    } else {
        agent_id.clone()
    });
    let written = match session.write(&actor, payload).await {
        Ok(n) => n,
        Err(err) => {
            if let Some(c) = collector {
                let _ = c.release("write_failed");
            }
            bus.publish(json!({
                "type": "agent.command_failed",
                "agentId": agent_id,
                "sessionId": session.id,
                "command": display,
                "message": err.message,
            }));
            return Ok(json!({
                "ok": false,
                "port": port,
                "baudrate": baudrate,
                "written_bytes": 0,
                "stopped_by": "write_failed",
                "error": err.message,
                "state": session.state(),
                "risk": risk_id,
            }));
        }
    };
    let Some(collector) = collector else {
        return Ok(json!({
            "ok": true,
            "port": port,
            "baudrate": baudrate,
            "written_bytes": written,
            "response": "",
            "response_bytes": 0,
            "elapsed_ms": 0,
            "stopped_by": "not_requested",
            "state": session.state(),
            "risk": risk_id,
        }));
    };
    let collected = collector.collect().await;
    Ok(json!({
        "ok": true,
        "port": port,
        "baudrate": baudrate,
        "written_bytes": written,
        "response": String::from_utf8_lossy(&collected.buffer),
        "response_bytes": collected.buffer.len(),
        "elapsed_ms": (collected.ended_at - collected.started_at).num_milliseconds(),
        "stopped_by": collected.stopped_by,
        "started_at": iso(collected.started_at),
        "ended_at": iso(collected.ended_at),
        "state": session.state(),
        "risk": risk_id,
    }))
}

/// `POST /api/serial/:id/agent-capture` — observe only, never writes.
pub async fn agent_capture(session: &Arc<Session>, body: &Value) -> Result<Value, ProbeXError> {
    let until = match body
        .get("untilPattern")
        .map(value_string)
        .filter(|s| !s.is_empty())
    {
        Some(pattern) => Some(Regex::new(&pattern).map_err(|e| {
            ProbeXError::new(
                ErrorCode::BadRequest,
                format!("untilPattern is not a valid regular expression: {e}"),
            )
            .with_details(json!({ "code": "INVALID_UNTIL_PATTERN" }))
        })?),
        None => None,
    };
    let duration_s = body.get("durationS").and_then(value_f64);
    let duration_value = match duration_s {
        Some(s) => json!(s * 1000.0),
        None => Value::String("x".into()),
    };
    let collected = Collector::open(
        session,
        CollectOptions {
            quiet_ms: clamp_int(body.get("quietMs").unwrap_or(&Value::Null), 0, 10_000, 0) as u64,
            duration_ms: clamp_int(&duration_value, 100, 600_000, 5000) as u64,
            max_bytes: clamp_int(
                body.get("maxBytes").unwrap_or(&json!(1024 * 1024)),
                256,
                8 * 1024 * 1024,
                1024 * 1024,
            ) as usize,
            until,
        },
    )
    .collect()
    .await;
    Ok(json!({
        "ok": true,
        "raw_base64": base64::engine::general_purpose::STANDARD.encode(&collected.buffer),
        "response_bytes": collected.buffer.len(),
        "elapsed_ms": (collected.ended_at - collected.started_at).num_milliseconds(),
        "stopped_by": collected.stopped_by,
        "started_at": iso(collected.started_at),
        "ended_at": iso(collected.ended_at),
        "state": session.state(),
    }))
}

/// `POST /api/serial/:id/agent-session` — what the session is plus a tail.
pub fn agent_session_info(session: &Session, body: &Value) -> Value {
    let (total, tail_bytes) = session.log_snapshot();
    let wanted_bytes = clamp_int(
        body.get("tailBytes").unwrap_or(&Value::String("x".into())),
        256,
        TAIL_MAX_BYTES,
        TAIL_DEFAULT_BYTES,
    ) as usize;
    let wanted_lines = match body.get("tailLines").and_then(value_f64) {
        Some(n) if n > 0.0 => clamp_int(&json!(n), 1, TAIL_MAX_LINES, 0) as usize,
        _ => 0,
    };
    let truncated_by_bytes = total as usize > wanted_bytes;
    let slice: &[u8] = if tail_bytes.len() > wanted_bytes {
        &tail_bytes[tail_bytes.len() - wanted_bytes..]
    } else {
        &tail_bytes[..]
    };
    let mut tail = String::from_utf8_lossy(slice).into_owned();
    if truncated_by_bytes && tail.starts_with('\u{FFFD}') {
        tail = tail.chars().skip(1).collect();
    }
    let mut truncated_by_lines = false;
    if wanted_lines > 0 {
        let pieces: Vec<&str> = tail.split_inclusive('\n').collect();
        if pieces.len() > wanted_lines {
            tail = pieces[pieces.len() - wanted_lines..].concat();
            truncated_by_lines = true;
        }
    }
    let info = session.info();
    json!({
        "ok": true,
        "session_id": session.id,
        "type": info.kind,
        "state": info.state,
        "port": info.port,
        "baudrate": info.baudrate,
        "bytesize": info.bytesize,
        "parity": info.parity,
        "stopbits": info.stopbits,
        "flow_control": info.flow_control,
        "started_at": if info.started_at.is_empty() { Value::Null } else { json!(info.started_at) },
        "last_error": info.last_error,
        "module_hint": info.module_hint,
        "log_bytes": total,
        "tail_bytes": tail.len(),
        "tail_lines": if tail.is_empty() { 0 } else { split_lines(&tail).len() },
        "truncated": truncated_by_bytes || truncated_by_lines,
        "tail": tail,
    })
}

pub fn value_string(value: &Value) -> String {
    match value {
        Value::String(s) => s.clone(),
        Value::Null => String::new(),
        Value::Bool(b) => b.to_string(),
        Value::Number(n) => n.to_string(),
        other => other.to_string(),
    }
}

pub fn value_f64(value: &Value) -> Option<f64> {
    match value {
        Value::Number(n) => n.as_f64(),
        Value::String(s) => s.trim().parse().ok(),
        _ => None,
    }
}

// ── External attachments ─────────────────────────────────────────────────

#[derive(Debug, Clone)]
pub struct Attachment {
    pub attach_id: String,
    pub session_id: String,
    pub session_ids: Vec<String>,
    pub mode: String,
    pub label: String,
    pub token: String,
    pub created_at: String,
    pub expires_at: chrono::DateTime<chrono::Utc>,
    pub last_used_at: Option<String>,
    pub tool_calls: u64,
    pub config_path: PathBuf,
}

pub fn attach_command(config_path: &std::path::Path) -> String {
    format!(
        "claude --mcp-config \"{}\" --strict-mcp-config --allowedTools \"mcp__probex__*\"",
        config_path.display()
    )
}

impl Attachment {
    pub fn public(&self) -> Value {
        json!({
            "attachId": self.attach_id,
            "sessionId": self.session_id,
            "sessionIds": self.session_ids,
            "mode": self.mode,
            "label": self.label,
            "createdAt": self.created_at,
            "expiresAt": self.expires_at.to_rfc3339_opts(chrono::SecondsFormat::Millis, true),
            "lastUsedAt": self.last_used_at,
            "toolCalls": self.tool_calls,
            "configPath": self.config_path.display().to_string(),
            "command": attach_command(&self.config_path),
        })
    }

    /// Only the three session routes, only for its own sessions, and only
    /// `agent-exec` for write attachments.
    pub fn allows_route(&self, method: &str, path: &str) -> bool {
        static ROUTE: Lazy<Regex> = Lazy::new(|| {
            Regex::new(r"^/api/serial/([^/]+)/(agent-exec|agent-capture|agent-session)$").unwrap()
        });
        if method != "POST" {
            return false;
        }
        let Some(caps) = ROUTE.captures(path) else {
            return false;
        };
        let session = percent_decode(&caps[1]);
        if !self.session_ids.contains(&session) {
            return false;
        }
        !(&caps[2] == "agent-exec" && self.mode != "write")
    }
}

pub fn percent_decode(value: &str) -> String {
    let bytes = value.as_bytes();
    let mut out = Vec::with_capacity(bytes.len());
    let mut i = 0;
    while i < bytes.len() {
        if bytes[i] == b'%' && i + 3 <= bytes.len() {
            if let Ok(b) = u8::from_str_radix(&value[i + 1..i + 3], 16) {
                out.push(b);
                i += 3;
                continue;
            }
        }
        out.push(bytes[i]);
        i += 1;
    }
    String::from_utf8_lossy(&out).into_owned()
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::session::SessionInfo;

    #[test]
    fn classifier_matches_legacy_patterns() {
        assert_eq!(classify_command("reboot").unwrap().pattern_id, "reboot");
        assert_eq!(classify_command("mtd write x").unwrap().pattern_id, "flash");
        assert_eq!(
            classify_command("rm -rf /").unwrap().pattern_id,
            "destructive"
        );
        assert!(classify_command("ls -la").is_none());
        assert!(classify_command("AT+CFUN=1").is_none());
    }

    #[test]
    fn clamp_matches_js() {
        assert_eq!(clamp_int(&json!(5.6), 0, 10, 3), 6);
        assert_eq!(clamp_int(&json!("abc"), 0, 10, 3), 3);
        assert_eq!(clamp_int(&Value::Null, 1, 10, 3), 1);
        assert_eq!(clamp_int(&json!(99), 0, 10, 3), 10);
    }

    #[test]
    fn attachment_scope() {
        let a = Attachment {
            attach_id: "atc".into(),
            session_id: "s1".into(),
            session_ids: vec!["s1".into()],
            mode: "read".into(),
            label: String::new(),
            token: String::new(),
            created_at: String::new(),
            expires_at: chrono::Utc::now(),
            last_used_at: None,
            tool_calls: 0,
            config_path: PathBuf::from("/tmp/x.json"),
        };
        assert!(a.allows_route("POST", "/api/serial/s1/agent-capture"));
        assert!(!a.allows_route("POST", "/api/serial/s1/agent-exec"));
        assert!(!a.allows_route("POST", "/api/serial/s2/agent-capture"));
        assert!(!a.allows_route("GET", "/api/sessions"));
    }

    #[tokio::test]
    async fn approvals_answer_and_release() {
        let bus = EventBus::default();
        let approvals = Approvals::default();
        let mut rx = bus.subscribe();
        let a2 = approvals.clone();
        let bus2 = bus.clone();
        let pending = tokio::spawn(async move {
            a2.request(
                &bus2,
                "agt",
                "s1",
                "reboot",
                classify_command("reboot").unwrap(),
            )
            .await
        });
        let request = loop {
            if let crate::bus::BusEvent::Json(v) = rx.recv().await.unwrap() {
                break v;
            }
        };
        let id = request["requestId"].as_str().unwrap().to_string();
        assert_eq!(
            approvals.answer(&id, "other", true)["reason"],
            "agent_mismatch"
        );
        assert_eq!(approvals.answer(&id, "agt", true)["allowed"], true);
        assert_eq!(pending.await.unwrap(), (true, "allowed".into()));
    }

    #[tokio::test]
    async fn capture_stops_on_pattern() {
        let session = Session::new(
            "s".into(),
            SessionInfo::default(),
            EventBus::default(),
            None,
            None,
        );
        let s2 = session.clone();
        tokio::spawn(async move {
            tokio::time::sleep(Duration::from_millis(20)).await;
            s2.ingest(b"booting...\r\n");
            s2.ingest(b"login: ");
        });
        let result = agent_capture(&session, &json!({"untilPattern": "login:", "durationS": 5}))
            .await
            .unwrap();
        assert_eq!(result["stopped_by"], "until_pattern");
    }

    #[test]
    fn session_info_tail_lines() {
        let session = Session::new(
            "s".into(),
            SessionInfo::default(),
            EventBus::default(),
            None,
            None,
        );
        session.ingest(b"a\nb\nc\n");
        let info = agent_session_info(&session, &json!({"tailLines": 2}));
        assert_eq!(info["tail"], "b\nc\n");
        assert_eq!(info["truncated"], true);
        assert_eq!(info["log_bytes"], 6);
    }
}

#[cfg(test)]
mod approval_audit_tests {
    use super::*;
    use crate::session::SessionInfo;
    use std::sync::{Arc as StdArc, Mutex as StdMutex};

    #[tokio::test]
    async fn denied_dangerous_command_is_audited_and_not_written() {
        let events: StdArc<StdMutex<Vec<probex_domain::AuditEvent>>> = StdArc::default();
        let sink_events = events.clone();
        let audit = crate::audit::AuditSink::new(move |e| sink_events.lock().unwrap().push(e));
        let bus = EventBus::default();
        let session = Session::new(
            "s1".into(),
            SessionInfo::default(),
            bus.clone(),
            None,
            Some(audit),
        );
        let approvals = Approvals::default();
        let mut rx = bus.subscribe();
        let answering = approvals.clone();
        tokio::spawn(async move {
            while let Ok(crate::bus::BusEvent::Json(v)) = rx.recv().await {
                if v["type"] == "agent.confirm_request" {
                    answering.answer(v["requestId"].as_str().unwrap(), "agt", false);
                }
            }
        });
        let result = agent_exec(
            &session,
            &json!({ "text": "reboot", "agentId": "agt" }),
            &bus,
            &approvals,
        )
        .await
        .unwrap();
        assert_eq!(result["denied"], true);
        assert_eq!(result["denied_by"], "user_denied");
        let recorded = events.lock().unwrap();
        assert_eq!(recorded.len(), 1, "only the decision, no write");
        assert_eq!(recorded[0].action, "agent.approval");
        assert_eq!(recorded[0].result, "user_denied");
        assert_eq!(recorded[0].actor, "agent:agt");
    }
}

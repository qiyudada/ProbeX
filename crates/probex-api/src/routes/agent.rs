use axum::extract::{Path, Query, State};
use axum::response::Response;
use axum::Extension;
use probex_domain::{ErrorCode, ProbeXError};
use probex_runtime::{agent as core_agent, tasks, Caller};
use serde_json::{json, Value};

use crate::body::{created, ok, s, JsonBody};
use crate::error::{ApiError, ApiResult};
use crate::ApiState;

pub async fn exec(
    State(state): State<ApiState>,
    Path(id): Path<String>,
    Extension(caller): Extension<Caller>,
    JsonBody(mut body): JsonBody,
) -> ApiResult {
    let session = state.service.session_or_err(&id)?;
    if let Caller::Attachment(attachment) = &caller {
        // The attachment's own id is the only agent id it may write under.
        let claimed = s(&body, "agentId");
        if !claimed.is_empty() && claimed != attachment.attach_id {
            return Err(ApiError(ProbeXError::legacy(
                ErrorCode::Forbidden,
                "ATTACH_AGENT_MISMATCH",
                format!(
                    "Attachment {} may only act as itself, not as {claimed}",
                    attachment.attach_id
                ),
            )));
        }
        body["agentId"] = json!(attachment.attach_id);
        state.service.touch_attachment(&attachment.attach_id);
    }
    let result = core_agent::agent_exec(
        &session,
        &body,
        state.service.bus(),
        state.service.approvals(),
    )
    .await?;
    Ok(ok(result))
}

/// The id an observation is recorded under: the attachment itself, or the id
/// a trusted caller states.
fn observer_id(caller: &Caller, body: &Value) -> String {
    match caller {
        Caller::Attachment(attachment) => attachment.attach_id.clone(),
        _ => s(body, "agentId"),
    }
}

pub async fn capture(
    State(state): State<ApiState>,
    Path(id): Path<String>,
    Extension(caller): Extension<Caller>,
    JsonBody(body): JsonBody,
) -> ApiResult {
    let session = state.service.session_or_err(&id)?;
    if let Caller::Attachment(attachment) = &caller {
        state.service.touch_attachment(&attachment.attach_id);
    }
    let result = core_agent::agent_capture(&session, &body).await?;
    state.service.bus().publish(json!({
        "type": "agent.capture",
        "agentId": observer_id(&caller, &body),
        "sessionId": session.id,
        "port": session.info().port,
        "bytes": result["response_bytes"],
        "elapsedMs": result["elapsed_ms"],
        "stoppedBy": result["stopped_by"],
        "untilPattern": s(&body, "untilPattern"),
    }));
    Ok(ok(result))
}

pub async fn session_info(
    State(state): State<ApiState>,
    Path(id): Path<String>,
    Extension(caller): Extension<Caller>,
    JsonBody(body): JsonBody,
) -> ApiResult {
    let session = state.service.session_or_err(&id)?;
    if let Caller::Attachment(attachment) = &caller {
        state.service.touch_attachment(&attachment.attach_id);
    }
    let result = core_agent::agent_session_info(&session, &body);
    state.service.bus().publish(json!({
        "type": "agent.session_read",
        "agentId": observer_id(&caller, &body),
        "sessionId": session.id,
        "port": session.info().port,
        "logBytes": result["log_bytes"],
        "tailBytes": result["tail_bytes"],
        "tailLines": result["tail_lines"],
    }));
    Ok(ok(result))
}

pub async fn run(State(state): State<ApiState>, JsonBody(body): JsonBody) -> ApiResult {
    Ok(ok(tasks::start_agent_task(&state.service, &body)?))
}

pub async fn stop(State(state): State<ApiState>, Path(id): Path<String>) -> Response {
    if state.service.agents().stop(&id, "user") {
        ok(json!({ "ok": true }))
    } else {
        ok(json!({ "ok": false, "reason": "not_running" }))
    }
}

pub async fn confirm(
    State(state): State<ApiState>,
    Path(id): Path<String>,
    JsonBody(body): JsonBody,
) -> Response {
    let request_id = s(&body, "requestId");
    let agent_id = core_agent::percent_decode(&id);
    let allow = body.get("allow") == Some(&Value::Bool(true));
    ok(state
        .service
        .approvals()
        .answer(&request_id, &agent_id, allow))
}

fn mcp_launch() -> (String, Vec<String>) {
    let exe = std::env::current_exe()
        .map(|p| p.display().to_string())
        .unwrap_or_else(|_| "probex".into());
    (exe, vec!["mcp".into()])
}

pub const MCP_TOOLS: &[&str] = &[
    "serial_list_ports",
    "serial_send",
    "serial_capture",
    "serial_read",
    "session_info",
    "ssh_exec",
    "scan_log",
    "log_grep",
    "log_slice",
    "skill_search",
    "usb_tree",
    "sms_decode",
];

fn mcp_snippet() -> Value {
    let (command, args) = mcp_launch();
    json!({ "mcpServers": { "probex": { "command": command, "args": args } } })
}

/// How to launch the bundled MCP server (this executable in `mcp` mode).
pub async fn mcp_info() -> Response {
    let (command, args) = mcp_launch();
    ok(json!({
        "available": true,
        "command": command,
        "args": args,
        "module": "",
        "source": "",
        "pythonPath": "",
        "runtime": "rust",
        "tools": MCP_TOOLS,
        "snippet": serde_json::to_string_pretty(&mcp_snippet()).unwrap(),
    }))
}

/// Merge our server into the project's `.mcp.json`.
pub async fn mcp_config(State(state): State<ApiState>) -> ApiResult {
    let target = state.ctx.project_dir.join(".mcp.json");
    let mut existing: Value = std::fs::read_to_string(&target)
        .ok()
        .and_then(|t| serde_json::from_str(&t).ok())
        .filter(Value::is_object)
        .unwrap_or_else(|| json!({}));
    let mut servers = existing
        .get("mcpServers")
        .cloned()
        .filter(Value::is_object)
        .unwrap_or_else(|| json!({}));
    for (k, v) in mcp_snippet()["mcpServers"].as_object().unwrap() {
        servers[k] = v.clone();
    }
    existing["mcpServers"] = servers;
    let text = serde_json::to_string_pretty(&existing).unwrap();
    std::fs::write(&target, format!("{text}\n"))?;
    Ok(ok(
        json!({ "ok": true, "path": target.display().to_string(), "snippet": text }),
    ))
}

pub async fn attachments(State(state): State<ApiState>) -> Response {
    let list: Vec<Value> = state
        .service
        .attachments()
        .iter()
        .map(|a| {
            let mut public = a.public();
            let session = state.service.session(&a.session_id);
            public["sessionState"] = json!(session
                .map(|s| s.state())
                .unwrap_or_else(|| "missing".into()));
            public["sessions"] = json!(a
                .session_ids
                .iter()
                .filter_map(|id| state.service.session(id))
                .map(|s| json!({ "sessionId": s.id, "port": s.info().port, "state": s.state(), "note": a.note_for(&s.id) }))
                .collect::<Vec<_>>());
            public
        })
        .collect();
    ok(json!({ "attachments": list }))
}

#[derive(serde::Deserialize)]
pub struct ActivityQuery {
    since: Option<u64>,
    limit: Option<usize>,
}

/// What agents did to ports, oldest first. `since` is the last `seq` the
/// caller already has; the reply's `latest` is the cursor for the next call.
pub async fn activity(
    State(state): State<ApiState>,
    Query(query): Query<ActivityQuery>,
) -> Response {
    let limit = query.limit.unwrap_or(500).clamp(1, 2000);
    let (entries, latest) = state
        .service
        .bus()
        .activity_since(query.since.unwrap_or(0), limit);
    ok(json!({ "entries": entries, "latest": latest }))
}

pub async fn attach(State(state): State<ApiState>, JsonBody(body): JsonBody) -> ApiResult {
    let ssh_id = body
        .get("remote")
        .and_then(|remote| remote.get("sshSessionId"))
        .map(core_agent::value_string)
        .map(|id| id.trim().to_string())
        .filter(|id| !id.is_empty());
    let Some(ssh_id) = ssh_id else {
        return Ok(created(state.service.attach(&body)?));
    };
    // One-click remote access: the reverse tunnel rides on an SSH session the
    // user already has open to the agent's host, so nothing has to be set up
    // on either side.
    let session = state.service.session_or_err(&ssh_id)?;
    let ssh = (session.kind() == "ssh")
        .then(|| super::remote::ssh_of(&session))
        .flatten()
        .filter(|ssh| ssh.is_connected())
        .ok_or_else(|| {
            ApiError(ProbeXError::new(
                ErrorCode::SessionNotConnected,
                format!("Session {ssh_id} is not a logged-in SSH session; connect to the agent's server over SSH first"),
            ))
        })?;
    let local_port = core_agent::endpoint_port(&state.service.endpoint())
        .filter(|port| *port != 0)
        .ok_or_else(|| ApiError(ProbeXError::app("The local API is not listening")))?;
    let preferred = core_agent::RemoteSpec::from_body(body.get("remote"), local_port)?
        .map(|spec| spec.port)
        .unwrap_or(local_port);
    let port = ssh.forward_remote(preferred, local_port).await?;
    let stopper = ssh.clone();
    let lease =
        core_agent::TunnelLease::new(ssh_id, ssh.host(), port, move || stopper.stop_forward(port));
    let mut result = state.service.attach_with_tunnel(&body, Some(lease))?;
    result["tunnelCheck"] = check_tunnel(&ssh, port).await;
    Ok(created(result))
}

/// Asks the agent's host itself whether the tunnel answers, with whichever of
/// `curl`/`wget` it has. `unknown` when neither exists or the check cannot run;
/// the links work regardless.
async fn check_tunnel(ssh: &probex_device::protocols::ssh::SshSession, port: u16) -> Value {
    let url = format!("http://127.0.0.1:{port}/api/health");
    let command = format!(
        "if command -v curl >/dev/null 2>&1; then curl -fsS -m 5 -o /dev/null {url} && echo PROBEX_TUNNEL_OK || echo PROBEX_TUNNEL_FAIL; \
         elif command -v wget >/dev/null 2>&1; then wget -q -T 5 -O /dev/null {url} && echo PROBEX_TUNNEL_OK || echo PROBEX_TUNNEL_FAIL; \
         else echo PROBEX_TUNNEL_NOTOOL; fi"
    );
    let output = tokio::time::timeout(std::time::Duration::from_secs(10), ssh.exec(&command)).await;
    let text = match output {
        Ok(Ok(output)) => output.stdout_text(),
        _ => String::new(),
    };
    let status = if text.contains("PROBEX_TUNNEL_OK") {
        "ok"
    } else if text.contains("PROBEX_TUNNEL_FAIL") {
        "failed"
    } else {
        "unknown"
    };
    json!({ "status": status, "url": url })
}

#[derive(serde::Deserialize)]
pub struct AttachmentConfigQuery {
    language: Option<String>,
}

pub async fn attach_config(
    State(state): State<ApiState>,
    Path(id): Path<String>,
    Query(query): Query<AttachmentConfigQuery>,
) -> ApiResult {
    let attachment = state.service.attachment(&id).ok_or_else(|| {
        ApiError(ProbeXError::new(
            ErrorCode::AttachNotFound,
            "Unknown or expired attachment",
        ))
    })?;
    let config = match std::fs::read_to_string(&attachment.config_path)
        .map_err(|e| e.to_string())
        .and_then(|t| serde_json::from_str::<Value>(&t).map_err(|e| e.to_string()))
    {
        Ok(config) => config,
        Err(err) => {
            state.service.remove_attachment(&id, "config_missing");
            return Err(ApiError(ProbeXError::new(
                ErrorCode::AttachConfigMissing,
                format!(
                    "Attachment config is no longer readable ({err}); the attachment was detached"
                ),
            )));
        }
    };
    let language = core_agent::GuideLanguage::from_code(query.language.as_deref().unwrap_or("en"));
    Ok(ok(json!({
        "ok": true,
        "attachment": attachment.public(),
        "config": config,
        "command": attachment.public()["command"],
        "links": state.service.links(&attachment, language),
        "remote": state.service.tunnel(&attachment),
    })))
}

/// `PATCH /api/mcp/attach/{id}` `{"mode": "read"|"write"}` and/or
/// `{"ttlMinutes": n}`: change access or renew for `n` minutes from now,
/// without handing the agent a new link.
pub async fn set_mode(
    State(state): State<ApiState>,
    Path(id): Path<String>,
    JsonBody(body): JsonBody,
) -> ApiResult {
    let mode = body.get("mode").and_then(Value::as_str);
    let ttl = body.get("ttlMinutes");
    if mode.is_none() && ttl.is_none() {
        return Err(ApiError(ProbeXError::bad_request(
            "expected \"mode\" or \"ttlMinutes\"",
        )));
    }
    let mut attachment = Value::Null;
    if let Some(ttl) = ttl {
        attachment = state.service.extend_attachment(&id, ttl)?;
    }
    if let Some(mode) = mode {
        attachment = state.service.set_attachment_mode(&id, mode)?;
    }
    Ok(ok(json!({ "attachment": attachment })))
}

pub async fn detach(State(state): State<ApiState>, Path(id): Path<String>) -> ApiResult {
    if !state.service.remove_attachment(&id, "detached") {
        return Err(ApiError(ProbeXError::new(
            ErrorCode::AttachNotFound,
            format!("Unknown attachment: {id}"),
        )));
    }
    Ok(ok(json!({ "ok": true })))
}

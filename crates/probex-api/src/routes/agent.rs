use axum::extract::{Path, State};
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
    Ok(ok(core_agent::agent_capture(&session, &body).await?))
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
    Ok(ok(core_agent::agent_session_info(&session, &body)))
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
                .map(|s| json!({ "sessionId": s.id, "port": s.info().port, "state": s.state() }))
                .collect::<Vec<_>>());
            public
        })
        .collect();
    ok(json!({ "attachments": list }))
}

pub async fn attach(State(state): State<ApiState>, JsonBody(body): JsonBody) -> ApiResult {
    Ok(created(state.service.attach(&body)?))
}

pub async fn attach_config(State(state): State<ApiState>, Path(id): Path<String>) -> ApiResult {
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
    Ok(ok(json!({
        "ok": true,
        "attachment": attachment.public(),
        "config": config,
        "command": core_agent::attach_command(&attachment.config_path),
    })))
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

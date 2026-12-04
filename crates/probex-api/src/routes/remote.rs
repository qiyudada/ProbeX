//! Remote protocols and editor (pending integration).
use axum::response::Response;
use probex_domain::{Actor, ErrorCode, ProbeXError};
use serde_json::Value;
use crate::error::ApiError;
use crate::ApiState;

fn pending() -> ApiError {
    ApiError(ProbeXError::new(ErrorCode::Unsupported, "pending"))
}
pub async fn serial_transfer(_s: ApiState, _a: Actor, _b: Value) -> Result<Response, ApiError> { Err(pending()) }
macro_rules! stub { ($($n:ident),*) => { $(pub async fn $n() -> Result<Response, ApiError> { Err(pending()) })* } }
stub!(ssh_connect, ssh_cwd, ssh_send_text, resize, ssh_disconnect, telnet_connect, telnet_send_text, telnet_disconnect, rdp_preview, ftp_op, sftp_op, editor_detect, editor_test, editor_open);

//! Serial port listing, USB topology and hardware info (pending integration).
use axum::response::Response;
use probex_domain::{ErrorCode, ProbeXError};
use crate::error::ApiError;

#[derive(Default)]
pub struct DeviceCaches;

fn pending() -> ApiError {
    ApiError(ProbeXError::new(ErrorCode::Unsupported, "pending"))
}
pub async fn serial_ports() -> Result<Response, ApiError> { Err(pending()) }
pub async fn usb_signature() -> Result<Response, ApiError> { Err(pending()) }
pub async fn usb_tree() -> Result<Response, ApiError> { Err(pending()) }
pub async fn hwinfo() -> Result<Response, ApiError> { Err(pending()) }
pub async fn hwinfo_markdown() -> Option<String> { None }

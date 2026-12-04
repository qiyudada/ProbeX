//! `/ws?token=` — the realtime event stream in the legacy vocabulary.

use axum::extract::ws::{Message, WebSocket, WebSocketUpgrade};
use axum::extract::{Query, State};
use axum::http::StatusCode;
use axum::response::{IntoResponse, Response};
use probex_runtime::{BusEvent, Caller};
use serde::Deserialize;
use tokio::sync::broadcast::error::RecvError;

use crate::ApiState;

#[derive(Deserialize)]
pub struct WsQuery {
    token: Option<String>,
}

pub async fn upgrade(
    State(state): State<ApiState>,
    Query(query): Query<WsQuery>,
    ws: WebSocketUpgrade,
) -> Response {
    // Master token only: an attachment cannot watch every session's traffic.
    if !matches!(
        state.service.authorize(query.token.as_deref()),
        Caller::Master
    ) {
        return StatusCode::UNAUTHORIZED.into_response();
    }
    ws.on_upgrade(move |socket| pump(socket, state))
}

async fn pump(mut socket: WebSocket, state: ApiState) {
    let mut rx = state.service.bus().subscribe();
    let hello = serde_json::json!({ "type": "app.ready", "appName": "probeX" });
    if socket
        .send(Message::Text(hello.to_string().into()))
        .await
        .is_err()
    {
        return;
    }
    loop {
        tokio::select! {
            event = rx.recv() => match event {
                Ok(event) => {
                    let text = legacy_text(&event);
                    if socket.send(Message::Text(text.into())).await.is_err() {
                        break;
                    }
                }
                // A slow socket loses display frames, never evidence; the
                // sequence numbers on serial.data let the client see the gap.
                Err(RecvError::Lagged(_)) => continue,
                Err(RecvError::Closed) => break,
            },
            incoming = socket.recv() => match incoming {
                Some(Ok(Message::Close(_))) | None | Some(Err(_)) => break,
                _ => {}
            },
        }
    }
}

pub fn legacy_text(event: &BusEvent) -> String {
    event.to_legacy_json().to_string()
}

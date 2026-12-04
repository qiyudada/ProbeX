//! Event bus.
//!
//! Two kinds of traffic share one broadcast channel:
//! * `Json` events in the legacy WebSocket vocabulary (`session.state`,
//!   `agent.*`, `failure.detected`, ...), forwarded verbatim.
//! * `Data` chunks with a per-session monotonically increasing sequence. A slow
//!   consumer lags and loses chunks (the broadcast channel drops the oldest);
//!   the sequence gap tells it so. Evidence never travels on this bus — the
//!   capture writer has its own lossless queue.

use bytes::Bytes;
use serde_json::Value;
use tokio::sync::broadcast;

pub const BUS_CAPACITY: usize = 8192;

#[derive(Debug, Clone)]
pub enum BusEvent {
    Json(Value),
    Data {
        session_id: String,
        sequence: u64,
        bytes: Bytes,
    },
}

impl BusEvent {
    /// The legacy WebSocket text frame for this event.
    pub fn to_legacy_json(&self) -> Value {
        match self {
            Self::Json(value) => value.clone(),
            Self::Data {
                session_id,
                sequence,
                bytes,
            } => {
                use base64::Engine;
                serde_json::json!({
                    "type": "serial.data",
                    "sessionId": session_id,
                    "encoding": "base64",
                    "sequence": sequence,
                    "data": base64::engine::general_purpose::STANDARD.encode(bytes),
                })
            }
        }
    }
}

#[derive(Clone)]
pub struct EventBus {
    tx: broadcast::Sender<BusEvent>,
}

impl Default for EventBus {
    fn default() -> Self {
        Self::new(BUS_CAPACITY)
    }
}

impl EventBus {
    pub fn new(capacity: usize) -> Self {
        let (tx, _) = broadcast::channel(capacity);
        Self { tx }
    }

    pub fn publish(&self, payload: Value) {
        let _ = self.tx.send(BusEvent::Json(payload));
    }

    pub fn publish_data(&self, session_id: &str, sequence: u64, bytes: Bytes) {
        let _ = self.tx.send(BusEvent::Data {
            session_id: session_id.to_string(),
            sequence,
            bytes,
        });
    }

    pub fn subscribe(&self) -> broadcast::Receiver<BusEvent> {
        self.tx.subscribe()
    }

    pub fn subscriber_count(&self) -> usize {
        self.tx.receiver_count()
    }
}

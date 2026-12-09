//! User-started recordings: every byte a session receives between Start and
//! Stop, written to one `.bin` file.
//!
//! A recording is independent of the terminal scrollback and of the
//! per-session evidence capture. It is owned by the service rather than by a
//! session, so a serial device that resets mid-test (the port drops and the
//! UI reconnects) keeps appending to the same file instead of ending it.

use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::Mutex;
use std::time::Instant;

use bytes::Bytes;
use serde_json::{json, Value};

use crate::capture::{CaptureHandle, RawFileBackend};

pub struct Recording {
    pub id: String,
    pub kind: String,
    /// The endpoint the recording follows (`/dev/ttyUSB0`, `COM3`, `host:22`).
    pub port: String,
    pub path: PathBuf,
    started_at: String,
    started: Instant,
    bytes: AtomicU64,
    lines: AtomicU64,
    reconnects: AtomicU64,
    session_id: Mutex<Option<String>>,
    ended: Mutex<Option<(String, u64)>>,
    events: Mutex<Vec<Value>>,
    writer: CaptureHandle,
}

impl Recording {
    pub fn start(
        id: String,
        kind: String,
        port: String,
        session_id: String,
        path: PathBuf,
        on_error: impl Fn(String) + Send + 'static,
    ) -> std::io::Result<Self> {
        let backend = RawFileBackend::create(&path)?;
        let dir = path.parent().map(Path::to_path_buf).unwrap_or_default();
        let started_at = crate::ids::now_iso();
        Ok(Self {
            id,
            kind,
            port,
            writer: CaptureHandle::start(dir, path.clone(), Box::new(backend), on_error),
            path,
            started: Instant::now(),
            bytes: AtomicU64::new(0),
            lines: AtomicU64::new(0),
            reconnects: AtomicU64::new(0),
            session_id: Mutex::new(Some(session_id.clone())),
            ended: Mutex::new(None),
            events: Mutex::new(vec![
                json!({ "at": started_at, "event": "start", "sessionId": session_id }),
            ]),
            started_at,
        })
    }

    pub fn write(&self, bytes: &Bytes) {
        self.bytes.fetch_add(bytes.len() as u64, Ordering::Relaxed);
        let newlines = bytes.iter().filter(|b| **b == b'\n').count() as u64;
        self.lines.fetch_add(newlines, Ordering::Relaxed);
        self.writer.write(bytes.clone());
    }

    pub fn session_id(&self) -> Option<String> {
        self.session_id.lock().unwrap().clone()
    }

    pub fn is_stopped(&self) -> bool {
        self.ended.lock().unwrap().is_some()
    }

    /// The session carrying the stream went away; keep the file open.
    pub fn detach(&self, reason: &str) {
        let mut sid = self.session_id.lock().unwrap();
        if let Some(previous) = sid.take() {
            self.events.lock().unwrap().push(json!({
                "at": crate::ids::now_iso(),
                "event": "detached",
                "sessionId": previous,
                "reason": reason,
            }));
        }
    }

    pub fn attach(&self, session_id: &str) {
        *self.session_id.lock().unwrap() = Some(session_id.to_string());
        self.reconnects.fetch_add(1, Ordering::Relaxed);
        self.events.lock().unwrap().push(json!({
            "at": crate::ids::now_iso(),
            "event": "attached",
            "sessionId": session_id,
        }));
    }

    /// Close the file and write `<name>.json` beside it. Idempotent.
    pub fn stop(&self) -> Value {
        {
            let mut ended = self.ended.lock().unwrap();
            if ended.is_none() {
                self.detach("stopped");
                self.writer.finish();
                *ended = Some((
                    crate::ids::now_iso(),
                    self.started.elapsed().as_millis() as u64,
                ));
                let meta = self.snapshot_locked(ended.as_ref());
                let mut meta = meta;
                meta["events"] = Value::Array(self.events.lock().unwrap().clone());
                let _ = std::fs::write(
                    self.path.with_extension("json"),
                    serde_json::to_vec_pretty(&meta).unwrap_or_default(),
                );
            }
        }
        self.snapshot()
    }

    pub fn snapshot(&self) -> Value {
        let ended = self.ended.lock().unwrap();
        self.snapshot_locked(ended.as_ref())
    }

    fn snapshot_locked(&self, ended: Option<&(String, u64)>) -> Value {
        let session_id = self.session_id();
        let state = match (ended, &session_id) {
            (Some(_), _) => "stopped",
            (None, Some(_)) => "recording",
            (None, None) => "waiting",
        };
        json!({
            "recordingId": self.id,
            "type": self.kind,
            "port": self.port,
            "sessionId": session_id,
            "state": state,
            "path": self.path.display().to_string(),
            "startedAt": self.started_at,
            "stoppedAt": ended.map(|e| e.0.clone()),
            "durationMs": ended.map(|e| e.1).unwrap_or_else(|| self.started.elapsed().as_millis() as u64),
            "bytes": self.bytes.load(Ordering::Relaxed),
            "lines": self.lines.load(Ordering::Relaxed),
            "reconnects": self.reconnects.load(Ordering::Relaxed),
        })
    }
}

/// `COM3` / `/dev/ttyUSB0` / `host:22` → a file-name-safe token.
pub fn file_token(port: &str) -> String {
    let base = port.rsplit(['/', '\\']).next().unwrap_or(port);
    let token: String = base
        .chars()
        .map(|c| {
            if c.is_ascii_alphanumeric() || c == '-' || c == '.' {
                c
            } else {
                '_'
            }
        })
        .collect();
    if token.trim_matches('_').is_empty() {
        "session".into()
    } else {
        token
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn counts_and_survives_a_reattach() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("rec").join("COM3.bin");
        let rec = Recording::start(
            "rec_1".into(),
            "serial".into(),
            "COM3".into(),
            "sess_a".into(),
            path.clone(),
            |_| {},
        )
        .unwrap();
        rec.write(&Bytes::from_static(b"boot\r\nline 2\n"));
        rec.detach("session_closed");
        assert_eq!(rec.snapshot()["state"], "waiting");
        rec.attach("sess_b");
        rec.write(&Bytes::from_static(b"\x00\xffafter reset\n"));
        let done = rec.stop();
        assert_eq!(done["state"], "stopped");
        assert_eq!(done["lines"], 3);
        assert_eq!(done["reconnects"], 1);
        assert_eq!(
            std::fs::read(&path).unwrap(),
            b"boot\r\nline 2\n\x00\xffafter reset\n"
        );
        let meta: Value =
            serde_json::from_slice(&std::fs::read(path.with_extension("json")).unwrap()).unwrap();
        assert_eq!(meta["events"].as_array().unwrap().len(), 4);
        assert_eq!(rec.stop()["bytes"], done["bytes"]);
    }

    #[test]
    fn file_token_keeps_names_readable() {
        assert_eq!(file_token("/dev/ttyUSB0"), "ttyUSB0");
        assert_eq!(file_token("COM299"), "COM299");
        assert_eq!(file_token("10.0.0.1:22"), "10.0.0.1_22");
    }
}

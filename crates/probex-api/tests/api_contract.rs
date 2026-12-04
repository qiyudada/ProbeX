//! The /api contract through the real router (the same path Tauri IPC uses).

use std::io::{Read, Write};
use std::process::{Child, Command, Stdio};
use std::time::{Duration, Instant};

use axum::body::Body;
use axum::http::{Request, StatusCode};
use http_body_util::BodyExt;
use serde_json::{json, Value};
use tower::ServiceExt;

const TOKEN: &str = "test-master-token";

struct Harness {
    router: axum::Router,
    state: probex_api::ApiState,
    _dir: tempfile::TempDir,
}

fn harness() -> Harness {
    let dir = tempfile::tempdir().unwrap();
    let state =
        probex_api::app::boot(probex_api::app::BootOptions::isolated(dir.path(), TOKEN)).unwrap();
    state.service.set_endpoint("http://127.0.0.1:1".into());
    Harness {
        router: probex_api::router(state.clone()),
        state,
        _dir: dir,
    }
}

async fn call(
    h: &Harness,
    method: &str,
    path: &str,
    token: Option<&str>,
    body: Option<Value>,
) -> (StatusCode, Value, String) {
    let mut builder = Request::builder().method(method).uri(path);
    if let Some(token) = token {
        builder = builder.header("x-probex-token", token);
    }
    let request = builder
        .body(
            body.map(|b| Body::from(b.to_string()))
                .unwrap_or_else(Body::empty),
        )
        .unwrap();
    let response = h.router.clone().oneshot(request).await.unwrap();
    let status = response.status();
    let bytes = response.into_body().collect().await.unwrap().to_bytes();
    let text = String::from_utf8_lossy(&bytes).into_owned();
    (
        status,
        serde_json::from_str(&text).unwrap_or(Value::Null),
        text,
    )
}

#[tokio::test]
async fn health_and_auth_gate() {
    let h = harness();
    let (status, body, _) = call(&h, "GET", "/api/health", None, None).await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(body["ok"], true);
    assert!(
        body.get("dataDir").is_none(),
        "anonymous health must not describe the machine"
    );
    let (_, body, _) = call(&h, "GET", "/api/health", Some(TOKEN), None).await;
    assert!(body["dataDir"].is_string());
    let (status, body, _) = call(&h, "GET", "/api/sessions", None, None).await;
    assert_eq!(status, StatusCode::UNAUTHORIZED);
    assert_eq!(body["error"]["code"], "UNAUTHORIZED");
    let (status, body, _) = call(&h, "GET", "/api/nope", Some(TOKEN), None).await;
    assert_eq!(status, StatusCode::NOT_FOUND);
    assert_eq!(body["error"]["message"], "No route for GET /api/nope");
}

#[tokio::test]
async fn profile_round_trip_and_config_bundle() {
    let h = harness();
    let (_, profile, _) = call(&h, "GET", "/api/profile", Some(TOKEN), None).await;
    assert!(profile["settings"].is_object());
    let mut changed = profile.clone();
    changed["settings"]["theme"] = json!("violet");
    let (status, saved, _) = call(&h, "POST", "/api/profile", Some(TOKEN), Some(changed)).await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(saved["settings"]["theme"], "violet");
    let (_, bundle, _) = call(&h, "GET", "/api/config/export", Some(TOKEN), None).await;
    assert_eq!(bundle["kind"], "probex-config");
    let (status, body, _) = call(
        &h,
        "POST",
        "/api/config/import",
        Some(TOKEN),
        Some(json!({"kind": "other"})),
    )
    .await;
    assert_eq!(status, StatusCode::BAD_REQUEST);
    assert_eq!(body["error"]["code"], "BAD_CONFIG");
}

#[tokio::test]
async fn analysis_and_sms_routes() {
    let h = harness();
    let (status, body, _) = call(
        &h,
        "POST",
        "/api/analysis/scan-log",
        Some(TOKEN),
        Some(json!({"logText": "ok\nKernel panic - not syncing"})),
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(body["scannedLines"], 2);
    let (status, encoded, _) = call(
        &h,
        "POST",
        "/api/sms/encode",
        Some(TOKEN),
        Some(json!({"da": "+8613800138000", "text": "hello"})),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{encoded}");
    assert!(encoded["pdu"]
        .as_str()
        .is_some_and(|p| p.starts_with("0001")));
    let deliver = "0D91683110325400F0000D91683108108300F000002607101430004005C8329BFD06";
    let (status, decoded, _) = call(
        &h,
        "POST",
        "/api/sms/decode",
        Some(TOKEN),
        Some(json!({"pduHex": deliver})),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{decoded}");
    assert_eq!(decoded["text"], "Hello");
}

struct Pty {
    child: Child,
    a: String,
    b: String,
    _dir: tempfile::TempDir,
}

impl Drop for Pty {
    fn drop(&mut self) {
        let _ = self.child.kill();
        let _ = self.child.wait();
    }
}

fn socat() -> Option<Pty> {
    if Command::new("socat")
        .arg("-V")
        .stdout(Stdio::null())
        .status()
        .is_err()
    {
        return None;
    }
    let dir = tempfile::tempdir().unwrap();
    let a = dir.path().join("a").display().to_string();
    let b = dir.path().join("b").display().to_string();
    let child = Command::new("socat")
        .args([
            format!("pty,raw,echo=0,link={a}"),
            format!("pty,raw,echo=0,link={b}"),
        ])
        .stderr(Stdio::null())
        .spawn()
        .ok()?;
    let deadline = Instant::now() + Duration::from_secs(5);
    while !(std::path::Path::new(&a).exists() && std::path::Path::new(&b).exists()) {
        if Instant::now() > deadline {
            return None;
        }
        std::thread::sleep(Duration::from_millis(20));
    }
    Some(Pty {
        child,
        a,
        b,
        _dir: dir,
    })
}

#[cfg(unix)]
#[tokio::test(flavor = "multi_thread")]
async fn serial_session_end_to_end() {
    let Some(pty) = socat() else { return };
    let h = harness();
    let mut events = h.state.service.bus().subscribe();
    let (status, session, _) = call(
        &h,
        "POST",
        "/api/serial/connect",
        Some(TOKEN),
        Some(json!({"port": pty.a, "baudrate": 115200})),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{session}");
    assert_eq!(session["state"], "connected");
    let id = session["sessionId"].as_str().unwrap().to_string();

    let mut peer = std::fs::OpenOptions::new()
        .read(true)
        .write(true)
        .open(&pty.b)
        .unwrap();
    let (status, sent, _) = call(
        &h,
        "POST",
        &format!("/api/serial/{id}/send-text"),
        Some(TOKEN),
        Some(json!({"text": "AT", "lineEnding": "crlf"})),
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(sent["bytes"], 4);
    let mut buf = [0u8; 4];
    peer.read_exact(&mut buf).unwrap();
    assert_eq!(&buf, b"AT\r\n");

    peer.write_all(b"OK\r\nKernel panic - not syncing\r\n")
        .unwrap();
    let deadline = Instant::now() + Duration::from_secs(3);
    let mut seen = Vec::new();
    while Instant::now() < deadline && seen.len() < 34 {
        if let Ok(Ok(probex_runtime::BusEvent::Data { bytes, .. })) =
            tokio::time::timeout(Duration::from_millis(200), events.recv()).await
        {
            seen.extend_from_slice(&bytes);
        }
    }
    assert!(String::from_utf8_lossy(&seen).contains("Kernel panic"));

    // Recent list records the connection and marks it active.
    let (_, recent, _) = call(&h, "GET", "/api/recent-sessions", Some(TOKEN), None).await;
    assert_eq!(recent["recentSessions"][0]["port"], pty.a);
    assert_eq!(recent["recentSessions"][0]["isActive"], true);

    // Attach: scoped read token reaches agent-session only for this session.
    let (status, attach, _) = call(
        &h,
        "POST",
        "/api/mcp/attach",
        Some(TOKEN),
        Some(json!({"sessionId": id})),
    )
    .await;
    assert_eq!(status, StatusCode::CREATED, "{attach}");
    let scoped = attach["token"].as_str().unwrap().to_string();
    let (status, info, _) = call(
        &h,
        "POST",
        &format!("/api/serial/{id}/agent-session"),
        Some(&scoped),
        Some(json!({})),
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    assert!(info["tail"].as_str().unwrap().contains("OK"));
    let (status, denied, _) = call(
        &h,
        "POST",
        &format!("/api/serial/{id}/agent-exec"),
        Some(&scoped),
        Some(json!({"text": "AT"})),
    )
    .await;
    assert_eq!(status, StatusCode::FORBIDDEN);
    assert_eq!(denied["error"]["code"], "ATTACH_SCOPE");
    let (status, _, _) = call(&h, "GET", "/api/profile", Some(&scoped), None).await;
    assert_eq!(status, StatusCode::FORBIDDEN);

    // Send-file streams SSE progress and the peer receives every byte.
    let file = tempfile::NamedTempFile::new().unwrap();
    std::fs::write(file.path(), vec![b'x'; 3000]).unwrap();
    let (status, _, sse) = call(
        &h,
        "POST",
        &format!("/api/serial/{id}/send-file"),
        Some(TOKEN),
        Some(json!({"path": file.path()})),
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    assert!(sse.starts_with("event: start\n"));
    assert!(
        sse.contains("event: done\ndata: {\"sent\":3000,\"total\":3000}"),
        "{sse}"
    );
    let mut received = vec![0u8; 3000];
    peer.read_exact(&mut received).unwrap();
    assert!(received.iter().all(|b| *b == b'x'));

    // Capture save writes the full stream.
    let (status, capture, _) = call(
        &h,
        "POST",
        &format!("/api/serial/{id}/capture"),
        Some(TOKEN),
        Some(json!({})),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{capture}");
    let saved = std::fs::read_to_string(capture["outputPath"].as_str().unwrap()).unwrap();
    assert!(saved.contains("Kernel panic"));

    let (status, _, _) = call(
        &h,
        "POST",
        &format!("/api/serial/{id}/disconnect"),
        Some(TOKEN),
        Some(json!({})),
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    let (status, _, _) = call(
        &h,
        "POST",
        &format!("/api/serial/{id}/agent-session"),
        Some(&scoped),
        Some(json!({})),
    )
    .await;
    assert_eq!(
        status,
        StatusCode::UNAUTHORIZED,
        "disconnect must revoke the attachment"
    );
    let (_, sessions, _) = call(&h, "GET", "/api/sessions", Some(TOKEN), None).await;
    assert_eq!(sessions["sessions"].as_array().unwrap().len(), 0);
}

#[tokio::test(flavor = "multi_thread")]
async fn telnet_session_through_router() {
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let port = listener.local_addr().unwrap().port();
    tokio::spawn(async move {
        use tokio::io::{AsyncReadExt, AsyncWriteExt};
        let (mut sock, _) = listener.accept().await.unwrap();
        sock.write_all(b"welcome\r\n# ").await.unwrap();
        let mut buf = [0u8; 256];
        loop {
            let n = match sock.read(&mut buf).await {
                Ok(0) | Err(_) => break,
                Ok(n) => n,
            };
            sock.write_all(&buf[..n]).await.unwrap();
        }
    });
    let h = harness();
    let mut events = h.state.service.bus().subscribe();
    let (status, session, _) = call(
        &h,
        "POST",
        "/api/telnet/connect",
        Some(TOKEN),
        Some(json!({"host": "127.0.0.1", "port": port, "command": "ls"})),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{session}");
    assert_eq!(session["type"], "telnet");
    assert!(session["sessionId"].as_str().unwrap().starts_with("tel_"));
    let id = session["sessionId"].as_str().unwrap().to_string();
    let (status, _, _) = call(
        &h,
        "POST",
        &format!("/api/telnet/{id}/send-text"),
        Some(TOKEN),
        Some(json!({"text": "hello\r\n"})),
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    let mut seen = String::new();
    let deadline = Instant::now() + Duration::from_secs(3);
    while Instant::now() < deadline && !seen.contains("hello") {
        if let Ok(Ok(probex_runtime::BusEvent::Data { bytes, .. })) =
            tokio::time::timeout(Duration::from_millis(200), events.recv()).await
        {
            seen.push_str(&String::from_utf8_lossy(&bytes));
        }
    }
    assert!(
        seen.contains("welcome") && seen.contains("hello"),
        "{seen:?}"
    );
    let (status, _, _) = call(
        &h,
        "POST",
        &format!("/api/telnet/{id}/disconnect"),
        Some(TOKEN),
        None,
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    let (_, recent, _) = call(&h, "GET", "/api/recent-sessions", Some(TOKEN), None).await;
    assert_eq!(recent["recentSessions"][0]["type"], "telnet");
}

#[cfg(unix)]
#[tokio::test(flavor = "multi_thread")]
async fn raw_transfer_runs_inside_held_session() {
    let Some(pty) = socat() else { return };
    let h = harness();
    let (status, session, _) = call(
        &h,
        "POST",
        "/api/serial/connect",
        Some(TOKEN),
        Some(json!({"port": pty.a})),
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    let id = session["sessionId"].as_str().unwrap().to_string();
    let mut peer = std::fs::OpenOptions::new()
        .read(true)
        .write(true)
        .open(&pty.b)
        .unwrap();
    let file = tempfile::NamedTempFile::new().unwrap();
    let payload: Vec<u8> = (0..5000u32).map(|i| (i % 251) as u8).collect();
    std::fs::write(file.path(), &payload).unwrap();
    let reader = std::thread::spawn(move || {
        let mut got = vec![0u8; 5000];
        peer.read_exact(&mut got).unwrap();
        got
    });
    let (status, _, sse) = call(
        &h,
        "POST",
        "/api/serial/transfer-file",
        Some(TOKEN),
        Some(json!({"port": pty.a, "path": file.path(), "protocol": "raw"})),
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    assert!(sse.contains("event: progress"), "{sse}");
    assert!(sse.contains("event: done\ndata: {\"code\":0}"), "{sse}");
    assert_eq!(reader.join().unwrap(), payload);
    // The session survived the transfer and still owns the port.
    let (_, sessions, _) = call(&h, "GET", "/api/sessions", Some(TOKEN), None).await;
    assert_eq!(sessions["sessions"][0]["sessionId"], id);
    assert_eq!(sessions["sessions"][0]["state"], "connected");
}

#[tokio::test(flavor = "multi_thread")]
async fn device_routes_answer_on_this_machine() {
    let h = harness();
    let (status, ports, _) = call(&h, "GET", "/api/serial/ports?enrich=0", Some(TOKEN), None).await;
    assert_eq!(status, StatusCode::OK, "{ports}");
    assert!(ports["ports"].is_array(), "{ports}");
    let (status, sig, _) = call(&h, "GET", "/api/usb/signature", Some(TOKEN), None).await;
    assert_eq!(status, StatusCode::OK);
    assert!(sig.get("supported").is_some());
    let (status, tree, raw) = call(&h, "GET", "/api/usb/tree", Some(TOKEN), None).await;
    assert!(
        status == StatusCode::OK || status == StatusCode::INTERNAL_SERVER_ERROR,
        "{raw}"
    );
    if status == StatusCode::OK {
        assert!(tree.is_object());
    }
    let (status, _, text) = call(&h, "GET", "/api/hwinfo?format=markdown", Some(TOKEN), None).await;
    assert_eq!(status, StatusCode::OK);
    assert!(!text.is_empty());
}

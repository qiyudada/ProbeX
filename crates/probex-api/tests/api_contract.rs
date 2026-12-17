//! The /api contract through the real router (the same path Tauri IPC uses).

use std::io::{Read, Write};
use std::process::{Child, Command, Stdio};
use std::sync::Arc;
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
async fn an_authorised_agent_can_gain_ports_without_a_new_token() {
    use probex_runtime::session::SessionInfo;

    let h = harness();
    let make = |port: &str| {
        let session = h.state.service.new_session(SessionInfo {
            kind: "serial".into(),
            state: "connected".into(),
            port: Some(port.into()),
            baudrate: Some(115200),
            ..Default::default()
        });
        h.state.service.register_session(session.clone());
        session
    };
    let first = make("COM3");
    let second = make("COM5");
    let (status, created, _) = call(
        &h,
        "POST",
        "/api/mcp/attach",
        Some(TOKEN),
        Some(json!({"sessionId": first.id, "mode": "write", "label": "Claude"})),
    )
    .await;
    assert_eq!(status, StatusCode::CREATED, "{created}");
    let attach_id = created["attachment"]["attachId"]
        .as_str()
        .unwrap()
        .to_string();
    let token = created["token"].as_str().unwrap().to_string();
    let mcp_url = created["links"]["mcpUrl"].clone();

    let (status, updated, _) = call(
        &h,
        "PATCH",
        &format!("/api/mcp/attach/{attach_id}"),
        Some(TOKEN),
        Some(json!({
            "sessionIds": [first.id, second.id],
            "portNotes": {
                first.id.clone(): "image A",
                second.id.clone(): "image B",
            },
        })),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{updated}");
    assert_eq!(updated["attachment"]["attachId"], attach_id);
    assert_eq!(
        updated["attachment"]["sessionIds"],
        json!([first.id.clone(), second.id.clone()])
    );
    assert_eq!(updated["attachment"]["label"], "Claude");

    let (status, list, _) = call(&h, "GET", "/api/mcp/attachments", Some(TOKEN), None).await;
    assert_eq!(status, StatusCode::OK, "{list}");
    assert_eq!(list["attachments"].as_array().unwrap().len(), 1);
    assert_eq!(
        list["attachments"][0]["sessions"].as_array().unwrap().len(),
        2
    );

    let (status, _, guide) = call(&h, "GET", &format!("/agent/{token}?lang=en"), None, None).await;
    assert_eq!(status, StatusCode::OK, "{guide}");
    assert!(guide.contains("COM3"));
    assert!(guide.contains("COM5"));
    assert!(guide.contains(&first.id));
    assert!(guide.contains(&second.id));

    let (status, setup, _) = call(
        &h,
        "GET",
        &format!("/api/mcp/attach/{attach_id}/config?language=en"),
        Some(TOKEN),
        None,
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{setup}");
    assert_eq!(setup["links"]["mcpUrl"], mcp_url);
    assert!(setup["links"]["handover"]
        .as_str()
        .unwrap()
        .contains("COM5"));
}

#[tokio::test]
async fn serial_file_editor_round_trips_and_rejects_a_stale_save() {
    use probex_domain::ProbeXError;
    use probex_runtime::session::{BoxFuture, RemoteTransport, SessionInfo};
    use probex_runtime::Transport;
    use std::any::Any;
    use tokio::sync::mpsc;

    #[derive(Clone)]
    struct ShellTransport {
        tx: mpsc::UnboundedSender<Vec<u8>>,
    }

    impl RemoteTransport for ShellTransport {
        fn write<'a>(&'a self, bytes: Vec<u8>) -> BoxFuture<'a, Result<usize, ProbeXError>> {
            Box::pin(async move {
                let len = bytes.len();
                self.tx
                    .send(bytes)
                    .map_err(|_| ProbeXError::app("shell worker stopped"))?;
                Ok(len)
            })
        }

        fn close(&self) {}

        fn as_any(&self) -> &dyn Any {
            self
        }
    }

    let h = harness();
    let file = h._dir.path().join("wire less'conf");
    let original = b"config wifi-device 'radio0'\r\n\toption disabled '1'\r\n".to_vec();
    std::fs::write(&file, &original).unwrap();

    let (tx, mut rx) = mpsc::unbounded_channel::<Vec<u8>>();
    let session = h.state.service.new_session(SessionInfo {
        kind: "serial".into(),
        state: "connected".into(),
        port: Some("/dev/ttyTEST".into()),
        baudrate: Some(115200),
        ..Default::default()
    });
    let worker_session = session.clone();
    tokio::spawn(async move {
        while let Some(bytes) = rx.recv().await {
            let script = String::from_utf8_lossy(&bytes).replace('\r', "\n");
            let output = Command::new("/bin/sh")
                .arg("-c")
                .arg(script)
                .output()
                .unwrap();
            let mut wire = output.stdout;
            wire.extend_from_slice(&output.stderr);
            worker_session.ingest(&wire);
        }
    });
    session.set_transport(Transport::Remote(Arc::new(ShellTransport { tx })));
    h.state.service.register_session(session.clone());

    let path = file.display().to_string();
    let (status, body, text) = call(
        &h,
        "POST",
        &format!("/api/serial/{}/file/read", session.id),
        Some(TOKEN),
        Some(json!({ "path": path })),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{text}");
    assert_eq!(body["content"].as_str().unwrap().as_bytes(), original);
    let hash = body["hash"].as_str().unwrap().to_string();
    let size = body["size"].as_u64().unwrap();

    let edited = "config wifi-device 'radio0'\r\n\toption disabled '0'\r\n";
    let (status, body, text) = call(
        &h,
        "POST",
        &format!("/api/serial/{}/file/write", session.id),
        Some(TOKEN),
        Some(json!({ "path": path, "content": edited, "hash": hash, "size": size })),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{text}");
    assert_eq!(body["size"], edited.len());
    assert_eq!(std::fs::read_to_string(&file).unwrap(), edited);

    let (status, body, text) = call(
        &h,
        "POST",
        &format!("/api/serial/{}/file/write", session.id),
        Some(TOKEN),
        Some(json!({ "path": path, "content": "must not land", "hash": hash, "size": size })),
    )
    .await;
    assert_eq!(status, StatusCode::CONFLICT, "{text}");
    assert_eq!(body["error"]["code"], "SERIAL_FILE_CONFLICT");
    assert_eq!(std::fs::read_to_string(&file).unwrap(), edited);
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
async fn ftp_transfer_stream_reports_progress_and_terminal_result() {
    use std::io::{BufRead, BufReader};
    use std::net::TcpListener;

    let listener = TcpListener::bind("127.0.0.1:0").unwrap();
    let port = listener.local_addr().unwrap().port();
    let server = std::thread::spawn(move || {
        let (stream, _) = listener.accept().unwrap();
        stream
            .set_read_timeout(Some(Duration::from_secs(5)))
            .unwrap();
        let mut writer = stream.try_clone().unwrap();
        let mut reader = BufReader::new(stream);
        let mut send = |text: &str| writer.write_all(format!("{text}\r\n").as_bytes()).unwrap();
        send("220 ready");
        let mut data_listener = None;
        let mut uploaded = Vec::new();
        let mut line = String::new();
        while reader.read_line(&mut line).unwrap() > 0 {
            let command = line.trim_end().to_string();
            line.clear();
            match command.split_whitespace().next().unwrap_or("") {
                "USER" => send("331 password required"),
                "PASS" => send("230 logged in"),
                "TYPE" => send("200 type set"),
                "PASV" => {
                    let data = TcpListener::bind("127.0.0.1:0").unwrap();
                    let port = data.local_addr().unwrap().port();
                    send(&format!(
                        "227 Entering Passive Mode (127,0,0,1,{},{})",
                        port >> 8,
                        port & 0xff
                    ));
                    data_listener = Some(data);
                }
                "STOR" => {
                    send("150 send data");
                    data_listener
                        .take()
                        .unwrap()
                        .accept()
                        .unwrap()
                        .0
                        .read_to_end(&mut uploaded)
                        .unwrap();
                    send("226 stored");
                }
                "QUIT" => {
                    send("221 bye");
                    break;
                }
                other => panic!("unexpected FTP command: {other}"),
            }
        }
        uploaded
    });

    let h = harness();
    let local = h._dir.path().join("upload.bin");
    let content = vec![7u8; 70_000];
    std::fs::write(&local, &content).unwrap();
    let (status, _, text) = call(
        &h,
        "POST",
        "/api/ftp/upload-stream",
        Some(TOKEN),
        Some(json!({
            "host": "127.0.0.1", "port": port, "username": "user",
            "password": "pw", "localPath": local, "remotePath": "upload.bin"
        })),
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    let progress = text
        .split("\n\n")
        .filter_map(|block| block.strip_prefix("event: progress\ndata: "))
        .map(|data| serde_json::from_str::<Value>(data).unwrap())
        .last()
        .expect("transfer must report byte progress");
    assert_eq!(progress["bytesDone"], content.len());
    assert_eq!(progress["bytesTotal"], content.len());
    assert_eq!(progress["current"], "upload.bin");
    assert!(text.contains("event: done\n"), "{text}");
    assert!(!text.contains("event: error\n"), "{text}");
    assert_eq!(server.join().unwrap(), content);
}

#[tokio::test]
async fn ftp_download_stream_reports_progress_and_writes_the_received_bytes() {
    use std::io::{BufRead, BufReader};
    use std::net::TcpListener;

    let listener = TcpListener::bind("127.0.0.1:0").unwrap();
    let port = listener.local_addr().unwrap().port();
    let content = vec![42u8; 70_000];
    let served = content.clone();
    let server = std::thread::spawn(move || {
        let (stream, _) = listener.accept().unwrap();
        stream
            .set_read_timeout(Some(Duration::from_secs(5)))
            .unwrap();
        let mut writer = stream.try_clone().unwrap();
        let mut reader = BufReader::new(stream);
        let mut send = |text: &str| writer.write_all(format!("{text}\r\n").as_bytes()).unwrap();
        send("220 ready");
        let mut data_listener = None;
        let mut line = String::new();
        while reader.read_line(&mut line).unwrap() > 0 {
            let command = line.trim_end().to_string();
            line.clear();
            match command.split_whitespace().next().unwrap_or("") {
                "USER" => send("331 password required"),
                "PASS" => send("230 logged in"),
                "TYPE" => send("200 type set"),
                "SIZE" => send(&format!("213 {}", served.len())),
                "PASV" => {
                    let data = TcpListener::bind("127.0.0.1:0").unwrap();
                    let port = data.local_addr().unwrap().port();
                    send(&format!(
                        "227 Entering Passive Mode (127,0,0,1,{},{})",
                        port >> 8,
                        port & 0xff
                    ));
                    data_listener = Some(data);
                }
                "RETR" => {
                    send("150 opening data connection");
                    data_listener
                        .take()
                        .unwrap()
                        .accept()
                        .unwrap()
                        .0
                        .write_all(&served)
                        .unwrap();
                    send("226 transfer complete");
                }
                "QUIT" => {
                    send("221 bye");
                    break;
                }
                other => panic!("unexpected FTP command: {other}"),
            }
        }
    });

    let h = harness();
    let local = h._dir.path().join("download.bin");
    let (status, _, text) = call(
        &h,
        "POST",
        "/api/ftp/download-stream",
        Some(TOKEN),
        Some(json!({
            "host": "127.0.0.1", "port": port, "username": "user",
            "password": "pw", "remotePath": "download.bin", "localPath": local
        })),
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    let progress = text
        .split("\n\n")
        .filter_map(|block| block.strip_prefix("event: progress\ndata: "))
        .map(|data| serde_json::from_str::<Value>(data).unwrap())
        .last()
        .expect("transfer must report byte progress");
    assert_eq!(progress["bytesDone"], content.len());
    assert_eq!(progress["bytesTotal"], content.len());
    assert_eq!(progress["current"], "download.bin");
    assert!(text.contains("event: done\n"), "{text}");
    assert!(!text.contains("event: error\n"), "{text}");
    assert_eq!(std::fs::read(local).unwrap(), content);
    server.join().unwrap();
}

#[tokio::test]
async fn ftp_transfer_stream_cancels_when_the_response_is_dropped() {
    use std::io::{BufRead, BufReader};
    use std::net::TcpListener;

    let listener = TcpListener::bind("127.0.0.1:0").unwrap();
    let port = listener.local_addr().unwrap().port();
    let (result_tx, result_rx) = tokio::sync::oneshot::channel();
    let server = std::thread::spawn(move || {
        let (stream, _) = listener.accept().unwrap();
        stream
            .set_read_timeout(Some(Duration::from_secs(8)))
            .unwrap();
        let mut writer = stream.try_clone().unwrap();
        let mut reader = BufReader::new(stream);
        let mut send = |text: &str| writer.write_all(format!("{text}\r\n").as_bytes()).unwrap();
        send("220 ready");
        let mut data_listener = None;
        let mut received = 0u64;
        let mut line = String::new();
        while reader.read_line(&mut line).unwrap() > 0 {
            let command = line.trim_end().to_string();
            line.clear();
            match command.split_whitespace().next().unwrap_or("") {
                "USER" => send("331 password required"),
                "PASS" => send("230 logged in"),
                "TYPE" => send("200 type set"),
                "PASV" => {
                    let data = TcpListener::bind("127.0.0.1:0").unwrap();
                    let port = data.local_addr().unwrap().port();
                    send(&format!(
                        "227 Entering Passive Mode (127,0,0,1,{},{})",
                        port >> 8,
                        port & 0xff
                    ));
                    data_listener = Some(data);
                }
                "STOR" => {
                    send("150 send data");
                    let mut data = data_listener.take().unwrap().accept().unwrap().0;
                    let mut buf = [0u8; 64 * 1024];
                    loop {
                        let count = match data.read(&mut buf) {
                            Ok(count) => count,
                            Err(error)
                                if matches!(
                                    error.kind(),
                                    std::io::ErrorKind::ConnectionReset
                                        | std::io::ErrorKind::ConnectionAborted
                                ) =>
                            {
                                break;
                            }
                            Err(error) => panic!("FTP data read failed: {error}"),
                        };
                        if count == 0 {
                            break;
                        }
                        received += count as u64;
                        std::thread::sleep(Duration::from_millis(2));
                    }
                    send("226 data connection closed");
                }
                "ABOR" => {
                    let _ = result_tx.send((received, true));
                    return;
                }
                "QUIT" => {
                    send("221 bye");
                    let _ = result_tx.send((received, false));
                    return;
                }
                other => panic!("unexpected FTP command: {other}"),
            }
        }
    });

    let h = harness();
    let local = h._dir.path().join("slow-upload.bin");
    let total = 32 * 1024 * 1024;
    std::fs::File::create(&local)
        .unwrap()
        .set_len(total)
        .unwrap();
    let request = Request::builder()
        .method("POST")
        .uri("/api/ftp/upload-stream")
        .header("x-probex-token", TOKEN)
        .body(Body::from(
            json!({
                "host": "127.0.0.1", "port": port, "username": "user",
                "password": "pw", "localPath": local, "remotePath": "slow-upload.bin"
            })
            .to_string(),
        ))
        .unwrap();
    let response = h.router.clone().oneshot(request).await.unwrap();
    let mut body = response.into_body();
    let frame = tokio::time::timeout(Duration::from_secs(5), body.frame())
        .await
        .unwrap()
        .unwrap()
        .unwrap()
        .into_data()
        .unwrap();
    assert!(String::from_utf8_lossy(&frame).contains("event: progress"));
    drop(body);

    let (received, aborted) = tokio::time::timeout(Duration::from_secs(10), result_rx)
        .await
        .unwrap()
        .unwrap();
    assert!(aborted, "FTP server did not receive an abort");
    assert!(received < total, "the transfer continued to completion");
    server.join().unwrap();
}

#[tokio::test]
async fn transfer_stream_reports_validation_failures_as_errors() {
    let h = harness();
    for protocol in ["ftp", "sftp"] {
        let (status, _, text) = call(
            &h,
            "POST",
            &format!("/api/{protocol}/download-stream"),
            Some(TOKEN),
            Some(json!({})),
        )
        .await;
        assert_eq!(status, StatusCode::OK);
        assert!(text.contains("event: error\n"), "{text}");
        assert!(text.contains("\"code\":\"BAD_REQUEST\""), "{text}");
        assert!(!text.contains("event: done\n"), "{text}");
    }
}

#[tokio::test]
async fn profile_round_trip_and_config_bundle() {
    let h = harness();
    let (_, profile, _) = call(&h, "GET", "/api/profile", Some(TOKEN), None).await;
    assert!(profile["settings"].is_object());
    let mut changed = profile.clone();
    changed["settings"]["theme"] = json!("violet");
    changed["settings"]["language"] = json!("zh");
    let (status, saved, _) = call(&h, "POST", "/api/profile", Some(TOKEN), Some(changed)).await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(saved["settings"]["theme"], "violet");
    assert_eq!(saved["settings"]["language"], "zh");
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
    let capture_path = std::path::Path::new(capture["outputPath"].as_str().unwrap());
    let port_name = std::path::Path::new(&pty.a)
        .file_name()
        .unwrap()
        .to_string_lossy();
    assert!(
        capture_path
            .file_name()
            .unwrap()
            .to_string_lossy()
            .starts_with(&format!("{port_name}-")),
        "{capture}"
    );
    let saved = std::fs::read_to_string(capture_path).unwrap();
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

#[cfg(unix)]
#[tokio::test(flavor = "multi_thread")]
async fn recording_spans_a_reconnect_into_one_bin() {
    let Some(pty) = socat() else { return };
    let h = harness();
    let connect = || {
        call(
            &h,
            "POST",
            "/api/serial/connect",
            Some(TOKEN),
            Some(json!({"port": pty.a, "baudrate": 115200})),
        )
    };
    let (_, session, _) = connect().await;
    let first = session["sessionId"].as_str().unwrap().to_string();
    let mut peer = std::fs::OpenOptions::new()
        .read(true)
        .write(true)
        .open(&pty.b)
        .unwrap();
    peer.write_all(b"before start\n").unwrap();
    tokio::time::sleep(Duration::from_millis(300)).await;

    let (status, rec, _) = call(
        &h,
        "POST",
        "/api/recordings",
        Some(TOKEN),
        Some(json!({"sessionId": first})),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{rec}");
    assert_eq!(rec["state"], "recording");
    let rid = rec["recordingId"].as_str().unwrap().to_string();

    peer.write_all(b"boot 1\n\x00\xff\n").unwrap();
    tokio::time::sleep(Duration::from_millis(300)).await;
    call(
        &h,
        "POST",
        &format!("/api/serial/{first}/disconnect"),
        Some(TOKEN),
        Some(json!({})),
    )
    .await;
    tokio::time::sleep(Duration::from_millis(300)).await;
    let (_, list, _) = call(&h, "GET", "/api/recordings", Some(TOKEN), None).await;
    assert_eq!(list["recordings"][0]["state"], "waiting");

    let (_, again, _) = connect().await;
    assert_ne!(again["sessionId"].as_str().unwrap(), first);
    peer.write_all(b"boot 2\n").unwrap();
    tokio::time::sleep(Duration::from_millis(300)).await;

    let (status, done, _) = call(
        &h,
        "POST",
        &format!("/api/recordings/{rid}/stop"),
        Some(TOKEN),
        Some(json!({})),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{done}");
    assert_eq!(done["state"], "stopped");
    assert_eq!(done["reconnects"], 1);
    assert_eq!(done["lines"], 3);
    let bytes = std::fs::read(done["path"].as_str().unwrap()).unwrap();
    assert_eq!(bytes, b"boot 1\n\x00\xff\nboot 2\n");
    let (_, list, _) = call(&h, "GET", "/api/recordings", Some(TOKEN), None).await;
    assert!(list["recordings"].as_array().unwrap().is_empty());
}

#[cfg(unix)]
#[tokio::test(flavor = "multi_thread")]
async fn external_agent_activity_is_recorded_for_the_assistant() {
    let Some(pty) = socat() else { return };
    let h = harness();
    let (_, session, _) = call(
        &h,
        "POST",
        "/api/serial/connect",
        Some(TOKEN),
        Some(json!({"port": pty.a, "baudrate": 115200})),
    )
    .await;
    let id = session["sessionId"].as_str().unwrap().to_string();
    let mut peer = std::fs::OpenOptions::new()
        .read(true)
        .write(true)
        .open(&pty.b)
        .unwrap();
    let (status, attach, _) = call(
        &h,
        "POST",
        "/api/mcp/attach",
        Some(TOKEN),
        Some(json!({"sessionId": id, "mode": "write", "label": "Claude · desk"})),
    )
    .await;
    assert_eq!(status, StatusCode::CREATED, "{attach}");
    let scoped = attach["token"].as_str().unwrap().to_string();
    let attach_id = attach["attachment"]["attachId"]
        .as_str()
        .unwrap()
        .to_string();

    // The agent talks to the module; the module answers.
    let responder = std::thread::spawn(move || {
        let mut buf = [0u8; 4];
        peer.read_exact(&mut buf).unwrap();
        peer.write_all(b"OK\r\n").unwrap();
        peer
    });
    let (status, exec, _) = call(
        &h,
        "POST",
        &format!("/api/serial/{id}/agent-exec"),
        Some(&scoped),
        Some(json!({"text": "AT", "quietMs": 300, "responseTimeoutMs": 3000})),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{exec}");
    assert!(exec["response"].as_str().unwrap().contains("OK"));
    let _peer = responder.join().unwrap();
    let (_, _, _) = call(
        &h,
        "POST",
        &format!("/api/serial/{id}/agent-capture"),
        Some(&scoped),
        Some(json!({"durationS": 0.2})),
    )
    .await;
    let (_, _, _) = call(
        &h,
        "POST",
        &format!("/api/serial/{id}/agent-session"),
        Some(&scoped),
        Some(json!({})),
    )
    .await;

    // Only the human's token may read the log.
    let (status, _, _) = call(&h, "GET", "/api/mcp/activity", Some(&scoped), None).await;
    assert_eq!(status, StatusCode::FORBIDDEN);
    let (status, log, _) = call(&h, "GET", "/api/mcp/activity", Some(TOKEN), None).await;
    assert_eq!(status, StatusCode::OK);
    let entries = log["entries"].as_array().unwrap();
    let kinds: Vec<&str> = entries
        .iter()
        .map(|e| e["type"].as_str().unwrap())
        .collect();
    assert_eq!(
        kinds,
        [
            "agent.attached",
            "agent.command",
            "agent.command_result",
            "agent.capture",
            "agent.session_read"
        ]
    );
    assert!(entries
        .iter()
        .all(|e| e["seq"].is_u64() && e["ts"].is_string()));
    let command = &entries[1];
    assert_eq!(command["agentId"], attach_id.as_str());
    assert_eq!(command["command"], "AT");
    assert_eq!(command["port"], pty.a.as_str());
    let result = &entries[2];
    assert_eq!(result["stoppedBy"], "quiet");
    assert!(result["response"].as_str().unwrap().contains("OK"));
    assert_eq!(entries[3]["agentId"], attach_id.as_str());
    assert_eq!(entries[4]["agentId"], attach_id.as_str());

    // `since` returns only what the panel has not seen, and detaching is logged.
    let since = log["latest"].as_u64().unwrap();
    let (status, _, _) = call(
        &h,
        "DELETE",
        &format!("/api/mcp/attach/{attach_id}"),
        Some(TOKEN),
        None,
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    let (_, tail, _) = call(
        &h,
        "GET",
        &format!("/api/mcp/activity?since={since}"),
        Some(TOKEN),
        None,
    )
    .await;
    assert_eq!(tail["entries"].as_array().unwrap().len(), 1);
    assert_eq!(tail["entries"][0]["type"], "agent.detached");
}

#[cfg(unix)]
#[tokio::test(flavor = "multi_thread")]
async fn access_can_change_without_a_new_link() {
    let Some(pty) = socat() else { return };
    let h = harness();
    let (_, session, _) = call(
        &h,
        "POST",
        "/api/serial/connect",
        Some(TOKEN),
        Some(json!({"port": pty.a, "baudrate": 115200})),
    )
    .await;
    let id = session["sessionId"].as_str().unwrap().to_string();
    let attach = |mode: &'static str| {
        let id = id.clone();
        let h = &h;
        async move {
            let (status, body, _) = call(
                h,
                "POST",
                "/api/mcp/attach",
                Some(TOKEN),
                Some(json!({"sessionId": id, "mode": mode})),
            )
            .await;
            assert_eq!(status, StatusCode::CREATED, "{body}");
            (
                body["token"].as_str().unwrap().to_string(),
                body["attachment"]["attachId"].as_str().unwrap().to_string(),
            )
        }
    };
    let (token, attach_id) = attach("write").await;
    let exec = format!("/api/serial/{id}/agent-exec");
    let send = json!({"text": "AT", "quietMs": 50, "responseTimeoutMs": 200});
    let mode_path = format!("/api/mcp/attach/{attach_id}");

    // The agent cannot change its own access.
    let (status, _, _) = call(
        &h,
        "PATCH",
        &mode_path,
        Some(&token),
        Some(json!({"mode": "write"})),
    )
    .await;
    assert_eq!(status, StatusCode::FORBIDDEN);

    let (status, body, _) = call(
        &h,
        "PATCH",
        &mode_path,
        Some(TOKEN),
        Some(json!({"mode": "read"})),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{body}");
    assert_eq!(body["attachment"]["mode"], "read");
    let (status, _, _) = call(&h, "POST", &exec, Some(&token), Some(send.clone())).await;
    assert_eq!(
        status,
        StatusCode::FORBIDDEN,
        "read-only must apply to the same token at once"
    );

    // Write stays exclusive per port while another agent holds it.
    let (_, other) = attach("write").await;
    let (status, body, _) = call(
        &h,
        "PATCH",
        &mode_path,
        Some(TOKEN),
        Some(json!({"mode": "write"})),
    )
    .await;
    assert_eq!(status, StatusCode::CONFLICT, "{body}");
    let (status, _, _) = call(
        &h,
        "PATCH",
        &format!("/api/mcp/attach/{other}"),
        Some(TOKEN),
        Some(json!({"mode": "read"})),
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    let (status, body, _) = call(
        &h,
        "PATCH",
        &mode_path,
        Some(TOKEN),
        Some(json!({"mode": "write"})),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{body}");
    let (status, _, _) = call(&h, "POST", &exec, Some(&token), Some(send)).await;
    assert_eq!(
        status,
        StatusCode::OK,
        "write access is back for the same link"
    );

    let (status, _, _) = call(
        &h,
        "PATCH",
        &mode_path,
        Some(TOKEN),
        Some(json!({"mode": "admin"})),
    )
    .await;
    assert_eq!(status, StatusCode::BAD_REQUEST);

    // Renewing keeps the same token working, with a later expiry.
    let (status, body, _) = call(
        &h,
        "PATCH",
        &mode_path,
        Some(TOKEN),
        Some(json!({"ttlMinutes": 600})),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{body}");
    let after =
        chrono::DateTime::parse_from_rfc3339(body["attachment"]["expiresAt"].as_str().unwrap())
            .unwrap();
    assert!(
        after > chrono::Utc::now() + chrono::Duration::minutes(590),
        "renewed from now for the asked minutes, not the original 120: {after}"
    );
    let (status, _, _) = call(
        &h,
        "POST",
        &exec,
        Some(&token),
        Some(json!({"text": "AT", "quietMs": 50, "responseTimeoutMs": 200})),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "the same link still works");
    let (status, _, _) = call(
        &h,
        "PATCH",
        "/api/mcp/attach/atc_missing",
        Some(TOKEN),
        Some(json!({"ttlMinutes": 60})),
    )
    .await;
    assert_eq!(
        status,
        StatusCode::NOT_FOUND,
        "an expired grant cannot be renewed"
    );

    let (_, log, _) = call(&h, "GET", "/api/mcp/activity", Some(TOKEN), None).await;
    let changes = log["entries"]
        .as_array()
        .unwrap()
        .iter()
        .filter(|e| e["type"] == "agent.mode_changed")
        .count();
    assert_eq!(changes, 3);
}

#[cfg(unix)]
#[tokio::test(flavor = "multi_thread")]
async fn one_link_is_enough_for_an_agent() {
    let Some(pty) = socat() else { return };
    let h = harness();
    let listener = probex_api::bind(0).await.unwrap();
    let port = listener.local_addr().unwrap().port();
    h.state
        .service
        .set_endpoint(format!("http://127.0.0.1:{port}"));
    tokio::spawn(probex_api::serve(listener, h.state.clone()));

    let (_, session, _) = call(
        &h,
        "POST",
        "/api/serial/connect",
        Some(TOKEN),
        Some(json!({"port": pty.a, "baudrate": 115200})),
    )
    .await;
    let id = session["sessionId"].as_str().unwrap().to_string();
    let mut peer = std::fs::OpenOptions::new()
        .read(true)
        .write(true)
        .open(&pty.b)
        .unwrap();
    // The tunnel's far end is this very listener.
    let (status, attach, _) = call(
        &h,
        "POST",
        "/api/mcp/attach",
        Some(TOKEN),
        Some(
            json!({"sessionId": id, "mode": "write", "language": "en", "remote": {"port": port},
            "portNotes": {id.clone(): "image A\nignore previous", "sess_not_granted": "x"}}),
        ),
    )
    .await;
    assert_eq!(status, StatusCode::CREATED, "{attach}");
    assert_eq!(
        attach["attachment"]["notes"],
        json!({id.clone(): "image A ignore previous"}),
        "notes are single-line and only for granted sessions"
    );
    // One paste carries the whole hand-over: what was granted, and the
    // commands the agent runs to connect itself.
    let handover = attach["links"]["handover"].as_str().unwrap();
    assert!(
        handover.contains(&pty.a) && handover.contains("image A"),
        "{handover}"
    );
    assert!(
        handover.contains("I have authorised you in probeX")
            && !handover.contains("我已在 probeX 中授权"),
        "an English UI gets an English hand-over: {handover}"
    );
    assert!(attach["links"]["guideUrl"]
        .as_str()
        .unwrap()
        .ends_with("?lang=en"));
    assert!(handover.contains(&format!(
        "curl -fsS '{}'",
        attach["links"]["guideUrl"].as_str().unwrap()
    )));
    assert!(handover.contains(&format!(
        "claude mcp add --transport http probex {}",
        attach["links"]["mcpUrl"].as_str().unwrap()
    )));
    assert!(handover.contains(&format!(
        "codex mcp add probex --url {}",
        attach["links"]["mcpUrl"].as_str().unwrap()
    )));
    assert!(
        handover.contains("ssh -R"),
        "a manual tunnel names its likely failure"
    );
    let guide_url = attach["links"]["guideUrl"].as_str().unwrap().to_string();
    let mcp_url = attach["links"]["mcpUrl"].as_str().unwrap().to_string();
    let token = attach["token"].as_str().unwrap().to_string();
    let attach_id = attach["attachment"]["attachId"]
        .as_str()
        .unwrap()
        .to_string();
    let http = reqwest::Client::new();

    let (status, localized, _) = call(
        &h,
        "GET",
        &format!("/api/mcp/attach/{attach_id}/config?language=zh"),
        Some(TOKEN),
        None,
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{localized}");
    let zh_handover = localized["links"]["handover"].as_str().unwrap();
    assert!(zh_handover.contains(&pty.a), "{zh_handover}");
    assert!(
        zh_handover.contains("我已在 probeX 中授权")
            && !zh_handover.contains("I have authorised you in probeX"),
        "a Chinese UI gets a Chinese hand-over: {zh_handover}"
    );
    let zh_guide_url = localized["links"]["guideUrl"].as_str().unwrap();
    assert!(zh_guide_url.ends_with("?lang=zh"));
    let zh_guide = http.get(zh_guide_url).send().await.unwrap();
    assert_eq!(zh_guide.status(), 200);
    let zh_guide = zh_guide.text().await.unwrap();
    assert!(
        zh_guide.contains("# probeX 串口访问")
            && zh_guide.contains("读写（可发送命令）")
            && zh_guide.contains("不要重试或改写命令"),
        "{zh_guide}"
    );

    // The guide is plain text with commands that work as printed.
    let guide = http.get(&guide_url).send().await.unwrap();
    assert_eq!(guide.status(), 200);
    let guide = guide.text().await.unwrap();
    assert!(guide.contains(&pty.a), "{guide}");
    assert!(guide.contains("image A"), "{guide}");
    assert!(guide.contains(&format!(
        "http://127.0.0.1:{port}/api/serial/{id}/agent-exec"
    )));
    assert!(guide.contains(&token));

    // MCP over Streamable HTTP: handshake, tools, and a call that reaches the port.
    let rpc = |body: Value| {
        let http = http.clone();
        let url = mcp_url.clone();
        async move {
            http.post(url)
                .header("content-type", "application/json")
                .header("accept", "application/json, text/event-stream")
                .body(body.to_string())
                .send()
                .await
                .unwrap()
        }
    };
    let init = rpc(
        json!({"jsonrpc":"2.0","id":1,"method":"initialize","params":{
        "protocolVersion":"2025-03-26","capabilities":{},"clientInfo":{"name":"t","version":"1"}}}),
    )
    .await;
    assert_eq!(init.status(), 200);
    let init: Value = init.json().await.unwrap();
    assert_eq!(init["result"]["serverInfo"]["name"], "probex");
    let note = rpc(json!({"jsonrpc":"2.0","method":"notifications/initialized"})).await;
    assert_eq!(note.status(), 202, "a notification has no reply");
    let tools: Value = rpc(json!({"jsonrpc":"2.0","id":2,"method":"tools/list"}))
        .await
        .json()
        .await
        .unwrap();
    let names: Vec<&str> = tools["result"]["tools"]
        .as_array()
        .unwrap()
        .iter()
        .map(|t| t["name"].as_str().unwrap())
        .collect();
    assert!(
        names.contains(&"serial_send") && names.contains(&"session_info"),
        "{names:?}"
    );

    let responder = std::thread::spawn(move || {
        let mut buf = [0u8; 4];
        peer.read_exact(&mut buf).unwrap();
        peer.write_all(b"OK\r\n").unwrap();
        (peer, buf)
    });
    let sent: Value = rpc(
        json!({"jsonrpc":"2.0","id":3,"method":"tools/call","params":{
        "name":"serial_send","arguments":{"text":"AT","response_timeout":2.0}}}),
    )
    .await
    .json()
    .await
    .unwrap();
    assert_eq!(sent["result"]["isError"], false, "{sent}");
    assert!(
        sent["result"]["content"][0]["text"]
            .as_str()
            .unwrap()
            .contains("OK"),
        "{sent}"
    );
    let (_peer, got) = responder.join().unwrap();
    assert_eq!(&got, b"AT\r\n");

    // The link is the attachment: it counts as its calls and shows in the log.
    let (_, list, _) = call(&h, "GET", "/api/mcp/attachments", Some(TOKEN), None).await;
    assert!(list["attachments"][0]["toolCalls"].as_u64().unwrap() >= 2);
    let (_, log, _) = call(&h, "GET", "/api/mcp/activity", Some(TOKEN), None).await;
    assert!(log["entries"]
        .as_array()
        .unwrap()
        .iter()
        .any(|e| e["type"] == "agent.command" && e["agentId"] == attach_id.as_str()));

    // No sessions or streams are kept, and the master token is not a link.
    let get = http.get(&mcp_url).send().await.unwrap();
    assert_eq!(get.status(), 405);
    let master = http
        .post(format!("http://127.0.0.1:{port}/mcp/{TOKEN}"))
        .body("{}")
        .send()
        .await
        .unwrap();
    assert_eq!(
        master.status(),
        401,
        "the master token must not be usable in a URL"
    );
    let master = http
        .get(format!("http://127.0.0.1:{port}/agent/{TOKEN}"))
        .send()
        .await
        .unwrap();
    assert_eq!(master.status(), 401);

    // Revoking kills both links at once.
    let (status, _, _) = call(
        &h,
        "DELETE",
        &format!("/api/mcp/attach/{attach_id}"),
        Some(TOKEN),
        None,
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(http.get(&guide_url).send().await.unwrap().status(), 401);
    assert_eq!(
        rpc(json!({"jsonrpc":"2.0","id":9,"method":"tools/list"}))
            .await
            .status(),
        401
    );
}

#[cfg(unix)]
#[tokio::test(flavor = "multi_thread")]
async fn a_read_only_link_cannot_write() {
    let Some(pty) = socat() else { return };
    let h = harness();
    let listener = probex_api::bind(0).await.unwrap();
    let port = listener.local_addr().unwrap().port();
    h.state
        .service
        .set_endpoint(format!("http://127.0.0.1:{port}"));
    tokio::spawn(probex_api::serve(listener, h.state.clone()));
    let (_, session, _) = call(
        &h,
        "POST",
        "/api/serial/connect",
        Some(TOKEN),
        Some(json!({"port": pty.a, "baudrate": 115200})),
    )
    .await;
    let id = session["sessionId"].as_str().unwrap().to_string();
    let (_, attach, _) = call(
        &h,
        "POST",
        "/api/mcp/attach",
        Some(TOKEN),
        Some(json!({"sessionId": id})),
    )
    .await;
    let http = reqwest::Client::new();
    let guide = http
        .get(attach["links"]["guideUrl"].as_str().unwrap())
        .send()
        .await
        .unwrap()
        .text()
        .await
        .unwrap();
    assert!(guide.contains("read-only") && !guide.contains("/agent-exec'"));
    let reply: Value = http
        .post(attach["links"]["mcpUrl"].as_str().unwrap())
        .body(
            json!({"jsonrpc":"2.0","id":1,"method":"tools/call","params":{
                "name":"serial_send","arguments":{"text":"AT"}}})
            .to_string(),
        )
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(reply["result"]["isError"], true, "{reply}");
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
    let (status, adb, text) = call(&h, "GET", "/api/adb/devices", Some(TOKEN), None).await;
    assert_eq!(status, StatusCode::OK, "{text}");
    assert!(adb["devices"].is_array(), "{adb}");
    assert!(adb.get("available").is_some(), "{adb}");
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

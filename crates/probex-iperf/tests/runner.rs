//! The machine-facing routes: report files, probe, run and the SSE stream.
//! Stream/run tests drive a fake `iperf3` shell script so they need no real
//! binary; `real_iperf3_loopback` (ignored) uses the installed one.

use std::path::{Path, PathBuf};
use std::time::Duration;

use probex_domain::ErrorCode;
use probex_iperf::*;
use serde_json::{json, Value};
use tokio::sync::mpsc;

/// Scratch space under `target/tmp`, never the system temp directory.
fn scratch() -> tempfile::TempDir {
    tempfile::tempdir_in(env!("CARGO_TARGET_TMPDIR")).unwrap()
}

// ── report / save-report ─────────────────────────────────────────────

#[test]
fn report_route_analyzes_raw_json_and_saves_into_output_dir() {
    let dir = scratch();
    let out_dir = dir.path().join("out");
    let raw = std::fs::read_to_string(
        Path::new(env!("CARGO_MANIFEST_DIR")).join("tests/fixtures/tcp-forward.json"),
    )
    .unwrap();
    let body = json!({ "rawJson": raw, "role": "client", "outputDir": out_dir.to_string_lossy() });
    let response = report(&body, dir.path()).unwrap();
    assert_eq!(response["ok"], true);
    assert_eq!(
        response["analysis"]["primary"]["direction"],
        "clientToServer"
    );
    let saved_path = PathBuf::from(response["saved"]["outputPath"].as_str().unwrap());
    assert_eq!(saved_path.parent().unwrap(), out_dir);
    let name = saved_path
        .file_name()
        .unwrap()
        .to_string_lossy()
        .into_owned();
    assert!(
        regex::Regex::new(r"^iperf3-report-\d{8}-\d{6}\.md$")
            .unwrap()
            .is_match(&name),
        "{name}"
    );
    let written = std::fs::read_to_string(&saved_path).unwrap();
    assert_eq!(written, response["report"].as_str().unwrap());
    assert_eq!(response["saved"]["bytes"], written.len());
}

#[test]
fn report_route_without_output_does_not_write_and_validates_input() {
    let dir = scratch();
    let response = report(&json!({ "result": { "end": {} } }), dir.path()).unwrap();
    assert_eq!(response["saved"], Value::Null);
    assert!(!dir.path().join("exports").exists());

    let missing = report(&json!({ "rawJson": "   ", "result": 5 }), dir.path()).unwrap_err();
    assert_eq!(missing.code, ErrorCode::BadRequest);
    assert_eq!(missing.message, "result or rawJson is required");
    // JSON.parse threw a plain Error → APP_ERROR.
    assert_eq!(
        report(&json!({ "rawJson": "{oops" }), dir.path())
            .unwrap_err()
            .code,
        ErrorCode::AppError
    );
}

#[test]
fn save_report_writes_to_user_data_exports_or_explicit_path() {
    let dir = scratch();
    let saved = save_report(&json!({ "report": "# r\n" }), dir.path()).unwrap();
    assert_eq!(saved["ok"], true);
    assert_eq!(saved["bytes"], 4);
    let path = PathBuf::from(saved["outputPath"].as_str().unwrap());
    assert_eq!(path.parent().unwrap(), dir.path().join("exports"));

    let explicit = dir.path().join("a/b/../c.md");
    let saved = save_report(
        &json!({ "report": "ü", "outputPath": explicit.to_string_lossy() }),
        dir.path(),
    )
    .unwrap();
    // path.resolve normalizes `..` lexically.
    assert_eq!(
        PathBuf::from(saved["outputPath"].as_str().unwrap()),
        dir.path().join("a/c.md")
    );
    assert_eq!(saved["bytes"], 2);

    let err = save_report(&json!({ "report": "  \n" }), dir.path()).unwrap_err();
    assert_eq!(
        (err.code, err.message.as_str()),
        (ErrorCode::BadRequest, "report content is required")
    );
}

// ── probe ────────────────────────────────────────────────────────────

#[tokio::test]
async fn probe_tells_listening_from_refused() {
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let port = listener.local_addr().unwrap().port();
    let open = probe("127.0.0.1", port, 3000.0).await;
    assert_eq!(
        (open["reachable"].clone(), open["listening"].clone()),
        (json!(true), json!(true))
    );
    assert_eq!(open["host"], "127.0.0.1");
    assert_eq!(open["port"], port);
    drop(listener);

    // Bound but not listening: the port stays reserved and connects are refused.
    let reserved = tokio::net::TcpSocket::new_v4().unwrap();
    reserved.bind("127.0.0.1:0".parse().unwrap()).unwrap();
    let port = reserved.local_addr().unwrap().port();
    let closed = probe("127.0.0.1", port, 3000.0).await;
    assert_eq!(closed["listening"], false);
    assert_eq!(closed["reachable"], true);
    assert_eq!(
        closed["message"],
        "Host answered but refused the port. Start `iperf3 -s` on the peer."
    );
    let keys: Vec<&str> = closed
        .as_object()
        .unwrap()
        .keys()
        .map(String::as_str)
        .collect();
    assert_eq!(
        keys,
        [
            "host",
            "port",
            "latencyMs",
            "reachable",
            "listening",
            "message"
        ]
    );
}

#[tokio::test]
async fn probe_request_validates_like_the_route() {
    let err = probe_request(&json!({})).await.unwrap_err();
    assert_eq!(
        (err.code, err.message.as_str()),
        (ErrorCode::AppError, "Missing required field: host")
    );
    let err = probe_request(&json!({ "host": "h", "port": 0.5 }))
        .await
        .unwrap_err();
    assert_eq!(
        (err.code, err.message.as_str()),
        (
            ErrorCode::BadRequest,
            "Port must be an integer in [1, 65535]"
        )
    );
    let resolved = probe_request(&json!({ "host": "no-such-host.invalid", "port": "5201" }))
        .await
        .unwrap();
    assert_eq!(resolved["reachable"], false);
    assert!(resolved["message"]
        .as_str()
        .unwrap()
        .starts_with("Host name did not resolve"));
}

// ── SSE / stream pump ────────────────────────────────────────────────

#[test]
fn sse_frame_matches_begin_sse() {
    let frame = sse_frame(&StreamEvent::new(
        "done",
        json!({ "exitCode": 0, "cancelled": false }),
    ));
    assert_eq!(
        frame,
        "event: done\ndata: {\"exitCode\":0,\"cancelled\":false}\n\n"
    );
}

#[test]
fn json_stream_pump_survives_split_objects_and_braces_in_strings() {
    let mut pump = JsonStreamPump::new();
    assert!(pump
        .push("noise {\"event\":\"start\",\"data\":{\"s\":\"a}")
        .is_empty());
    let events = pump.push("b\"}}{\"end\":{}}{\"partial\":");
    assert_eq!(events.len(), 2);
    assert_eq!(events[0].0, "start");
    assert_eq!(events[0].1["data"]["s"], "a}b");
    assert_eq!(events[1].0, "end");
    assert_eq!(find_json_object_end("{\"a\":\"\\\"}\"}"), Some(10));
    assert_eq!(find_json_object_end("{"), None);
}

// ── fake iperf3 ──────────────────────────────────────────────────────

#[cfg(unix)]
#[test]
fn executable_lookup_skips_directories_and_resolves_unpack_folders() {
    use std::os::unix::fs::PermissionsExt;
    let dir = scratch();
    let tool_dir = dir.path().join("iperf3");
    std::fs::create_dir(&tool_dir).unwrap();
    let extra = vec![dir.path().to_string_lossy().into_owned()];
    // A folder named like the tool is what made spawning fail with os error 5.
    assert_eq!(find_executable("iperf3-not-on-path", &extra), "");
    std::fs::create_dir(dir.path().join("iperf3-not-on-path")).unwrap();
    assert_eq!(find_executable("iperf3-not-on-path", &extra), "");

    let binary = tool_dir.join("iperf3");
    std::fs::write(&binary, "#!/bin/sh\necho 'iperf 3.17'\n").unwrap();
    std::fs::set_permissions(&binary, std::fs::Permissions::from_mode(0o755)).unwrap();
    std::env::set_var(IPERF_PATH_ENV, &tool_dir);
    let found = iperf_executable();
    std::env::remove_var(IPERF_PATH_ENV);
    assert_eq!(found, binary.to_string_lossy());
}

/// Writes a fake `iperf3` script. Each script gets a fresh file: rewriting one
/// that a concurrently forked test process still holds open fails with
/// ETXTBSY, and the short pause lets such forks reach exec.
#[cfg(unix)]
fn fake_iperf(dir: &Path, body: &str) -> String {
    use std::os::unix::fs::PermissionsExt;
    use std::sync::atomic::{AtomicUsize, Ordering};
    static NEXT: AtomicUsize = AtomicUsize::new(0);
    let path = dir.join(format!("iperf3-{}", NEXT.fetch_add(1, Ordering::Relaxed)));
    let script = format!(
        "#!/bin/sh\nfor a in \"$@\"; do if [ \"$a\" = --help ]; then echo '  -J, --json  --forceflush  --bidir -R'; exit 1; fi; done\n{body}\n"
    );
    std::fs::write(&path, script).unwrap();
    std::fs::set_permissions(&path, std::fs::Permissions::from_mode(0o755)).unwrap();
    std::thread::sleep(Duration::from_millis(50));
    path.to_string_lossy().into_owned()
}

async fn collect(mut rx: mpsc::Receiver<StreamEvent>) -> Vec<StreamEvent> {
    let mut events = Vec::new();
    while let Some(event) = tokio::time::timeout(Duration::from_secs(20), rx.recv())
        .await
        .expect("stream stalled")
    {
        events.push(event);
    }
    events
}

#[cfg(unix)]
const TEXT_RUN: &str = r#"echo 'Connecting to host 127.0.0.1, port 5201'
echo '[  5]   0.00-1.00   sec  11.2 MBytes  93.8 Mbits/sec    0    137 KBytes'
sleep 0.1
printf '[  5]   1.00-2.00   sec  11.1 MBytes  93.4 '
sleep 0.1
echo 'Mbits/sec    1    131 KBytes'
echo '- - - - - - - - - - - - - - - - - - - - - - - - -'
echo '[  5]   0.00-2.00   sec  22.3 MBytes  93.6 Mbits/sec    1             sender'
echo '[  5]   0.00-2.00   sec  22.2 MBytes  93.2 Mbits/sec                  receiver'
echo 'warn: something' >&2
exit 0"#;

#[cfg(unix)]
#[tokio::test]
async fn stream_emits_the_js_event_sequence_in_text_mode() {
    let dir = scratch();
    let exe = fake_iperf(dir.path(), TEXT_RUN);
    let body = json!({ "host": "127.0.0.1", "duration": 2, "jsonStream": true, "title": "t" });
    let rx = start_stream_with_executable(body, &exe, CancellationToken::new())
        .await
        .unwrap();
    let mut events = collect(rx).await;
    // stdout and stderr are separate pipes, so only stderr's position
    // relative to the final events is deterministic.
    let names: Vec<&str> = events
        .iter()
        .map(|e| e.event.as_str())
        .filter(|n| *n != "stderr")
        .collect();
    assert_eq!(names, ["started", "interval", "interval", "result", "done"]);
    let stderr_at = events
        .iter()
        .position(|e| e.event == "stderr")
        .expect("stderr event");
    assert!(stderr_at < events.len() - 2);
    let stderr = events.remove(stderr_at);
    assert_eq!(stderr.data, json!({ "message": "warn: something" }));

    let started = &events[0].data;
    assert_eq!(started["mode"], "text"); // help has no --json-stream
    assert_eq!(started["live"], true);
    assert_eq!(
        started["args"],
        json!(["-c", "127.0.0.1", "--forceflush", "-t", "2", "-T", "t"])
    );
    let keys: Vec<&str> = started
        .as_object()
        .unwrap()
        .keys()
        .map(String::as_str)
        .collect();
    assert_eq!(
        keys,
        [
            "command",
            "commandText",
            "args",
            "path",
            "mode",
            "live",
            "startedAt"
        ]
    );

    assert_eq!(events[1].data["index"], 1);
    assert_eq!(events[1].data["text"], true);
    assert_eq!(events[1].data["series"]["clientToServer"], 93_800_000);
    // The row split across two writes is still one interval.
    assert_eq!(events[2].data["raw"]["retransmits"], 1);
    let result = &events[3].data;
    assert_eq!(result["ok"], true);
    assert_eq!(result["exitCode"], 0);
    assert_eq!(result["cancelled"], false);
    assert_eq!(result["intervals"], 2);
    assert_eq!(result["stderr"], "warn: something");
    assert_eq!(result["analysis"]["primary"]["bitsPerSecond"], 93_200_000);
    assert!(result["report"].as_str().unwrap().starts_with("# t\n"));
    assert_eq!(events[4].data, json!({ "exitCode": 0, "cancelled": false }));
}

#[cfg(unix)]
fn alive(pid: i32) -> bool {
    // SAFETY: signal 0 only checks for existence.
    unsafe { libc::kill(pid, 0) == 0 }
}

#[cfg(unix)]
async fn wait_for_pid(file: &Path) -> i32 {
    for _ in 0..100 {
        if let Ok(text) = std::fs::read_to_string(file) {
            if let Ok(pid) = text.trim().parse() {
                return pid;
            }
        }
        tokio::time::sleep(Duration::from_millis(50)).await;
    }
    panic!("fake iperf3 never wrote its child pid");
}

#[cfg(unix)]
async fn assert_dies(pid: i32) {
    for _ in 0..100 {
        if !alive(pid) {
            return;
        }
        tokio::time::sleep(Duration::from_millis(50)).await;
    }
    panic!("process {pid} outlived the cancelled stream");
}

#[cfg(unix)]
fn long_run(pid_file: &Path) -> String {
    format!(
        "echo '[  5]   0.00-1.00   sec  11.2 MBytes  93.8 Mbits/sec    0    137 KBytes'\nsleep 300 &\necho $! > '{}'\nwait",
        pid_file.display()
    )
}

#[cfg(unix)]
#[tokio::test]
async fn cancel_kills_the_process_tree_and_still_reports_what_arrived() {
    let dir = scratch();
    let pid_file = dir.path().join("child.pid");
    let exe = fake_iperf(dir.path(), &long_run(&pid_file));
    let cancel = CancellationToken::new();
    let mut rx = start_stream_with_executable(json!({ "host": "h" }), &exe, cancel.clone())
        .await
        .unwrap();
    assert_eq!(rx.recv().await.unwrap().event, "started");
    assert_eq!(rx.recv().await.unwrap().event, "interval");
    let grandchild = wait_for_pid(&pid_file).await;
    assert!(alive(grandchild));
    cancel.cancel();
    let rest = collect(rx).await;
    let names: Vec<&str> = rest.iter().map(|e| e.event.as_str()).collect();
    assert_eq!(names, ["result", "done"]);
    assert_eq!(rest[0].data["cancelled"], true);
    assert_eq!(rest[0].data["exitCode"], 130);
    assert_eq!(rest[0].data["intervals"], 1);
    assert_eq!(rest[1].data, json!({ "exitCode": 130, "cancelled": true }));
    assert_dies(grandchild).await;
}

#[cfg(unix)]
#[tokio::test]
async fn dropping_the_receiver_kills_iperf() {
    let dir = scratch();
    let pid_file = dir.path().join("child.pid");
    let exe = fake_iperf(dir.path(), &long_run(&pid_file));
    let rx = start_stream_with_executable(json!({ "host": "h" }), &exe, CancellationToken::new())
        .await
        .unwrap();
    let grandchild = wait_for_pid(&pid_file).await;
    drop(rx);
    assert_dies(grandchild).await;
}

#[tokio::test]
async fn stream_spawn_failure_is_an_error_event() {
    let rx = start_stream_with_executable(
        json!({ "host": "h" }),
        "/nonexistent/iperf3",
        CancellationToken::new(),
    )
    .await
    .unwrap();
    let events = collect(rx).await;
    let names: Vec<&str> = events.iter().map(|e| e.event.as_str()).collect();
    assert_eq!(names, ["started", "error", "done"]);
    assert_eq!(events[0].data["live"], false);
    assert_eq!(events[1].data["exitCode"], 1);
    assert!(events[1].data["message"]
        .as_str()
        .unwrap()
        .starts_with("spawn /nonexistent/iperf3"));
    assert_eq!(events[2].data, json!({ "exitCode": 1, "cancelled": false }));
}

#[tokio::test]
async fn stream_and_run_reject_bad_input_before_starting() {
    let err = start_stream_with_executable(
        json!({ "host": "h", "port": 0 }),
        "/nonexistent/iperf3",
        CancellationToken::new(),
    )
    .await
    .unwrap_err();
    assert_eq!(
        (err.code, err.message.as_str()),
        (ErrorCode::BadRequest, "-p must be an integer in [1, 65535]")
    );
    let err = run_with_executable(&json!({}), "/nonexistent/iperf3")
        .await
        .unwrap_err();
    assert_eq!(
        (err.code, err.message.as_str()),
        (ErrorCode::BadRequest, "host is required")
    );
}

#[cfg(unix)]
#[tokio::test]
async fn run_returns_the_js_payload_and_legacy_errors() {
    let dir = scratch();
    let doc = std::fs::read_to_string(
        Path::new(env!("CARGO_MANIFEST_DIR")).join("tests/fixtures/tcp-forward.json"),
    )
    .unwrap();
    let doc_path = dir.path().join("doc.json");
    std::fs::write(&doc_path, &doc).unwrap();
    let exe = fake_iperf(
        dir.path(),
        &format!("cat '{}'; echo oops >&2; exit 1", doc_path.display()),
    );
    let response = run_with_executable(&json!({ "host": "127.0.0.1", "reverse": true }), &exe)
        .await
        .unwrap();
    let keys: Vec<&str> = response
        .as_object()
        .unwrap()
        .keys()
        .map(String::as_str)
        .collect();
    assert_eq!(
        keys,
        [
            "ok",
            "command",
            "commandText",
            "args",
            "exitCode",
            "stderr",
            "result",
            "analysis",
            "report",
            "path"
        ]
    );
    assert_eq!(response["ok"], false);
    assert_eq!(response["exitCode"], 1);
    assert_eq!(response["stderr"], "oops\n");
    assert_eq!(
        response["analysis"]["primary"]["direction"],
        "serverToClient"
    );
    assert_eq!(response["result"]["start"]["version"], "iperf 3.9");

    let exe = fake_iperf(
        dir.path(),
        "echo 'iperf3: error - \x1b[1mrefused' >&2; exit 1",
    );
    let err = run_with_executable(&json!({ "host": "h" }), &exe)
        .await
        .unwrap_err();
    assert_eq!(err.message, "iperf3: error - refused\n");
    assert_eq!(err.details.as_ref().unwrap()["legacyCode"], "IPERF3_FAILED");

    let exe = fake_iperf(dir.path(), "echo 'not json'");
    let err = run_with_executable(&json!({ "host": "h" }), &exe)
        .await
        .unwrap_err();
    assert!(err
        .message
        .starts_with("iperf3 did not return valid JSON: "));
    assert_eq!(err.details.as_ref().unwrap()["httpStatus"], 502);
}

#[test]
fn data_path_and_direction_text() {
    let path = iperf_data_path_for(&json!({ "mode": "server", "protocol": "udp" }), "10.0.0.7");
    assert_eq!(
        path["local"],
        json!({ "label": "This machine", "address": "10.0.0.7", "role": "server" })
    );
    assert_eq!(path["peerCommand"], "iperf3 -c 10.0.0.7 -p 5201 -u");
    assert_eq!(
        path["directionText"],
        "Peer → this machine: the peer (client) sends, this machine (server) receives."
    );
    assert_eq!(iperf_direction_text("client", "forward", Some(&json!("udp"))), "This machine → peer: this machine (client) sends UDP, the peer (server) measures loss and jitter.");
}

#[tokio::test]
async fn status_has_the_js_shape() {
    let status = status().await;
    let keys: Vec<&str> = status
        .as_object()
        .unwrap()
        .keys()
        .map(String::as_str)
        .collect();
    assert_eq!(
        keys,
        [
            "available",
            "executable",
            "version",
            "versionInfo",
            "capabilities",
            "message",
            "install",
            "localAddresses",
            "helpers"
        ]
    );
    for entry in status["localAddresses"].as_array().unwrap() {
        assert_ne!(entry["address"], "127.0.0.1");
        assert!(entry["netmask"].is_string());
    }
    if status["available"] == true {
        assert!(status["version"].as_str().unwrap().starts_with("iperf "));
        assert_eq!(status["capabilities"]["json"], true);
        assert_eq!(status["install"], Value::Null);
    } else {
        assert!(!status["install"]["commands"].as_array().unwrap().is_empty());
    }
}

// ── real iperf3 ──────────────────────────────────────────────────────

/// `cargo test -p probex-iperf -- --ignored real_iperf3_loopback`
#[tokio::test]
#[ignore = "needs iperf3 on PATH and a free loopback port"]
async fn real_iperf3_loopback() {
    assert!(!iperf_executable().is_empty(), "iperf3 not on PATH");
    let port = {
        let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        listener.local_addr().unwrap().port()
    };
    // Buffered: a one-off server and a client, both through `run`. A client
    // that raced the server's listen() is refused without consuming the
    // one-off test, so it is simply retried.
    let server = tokio::spawn(run_owned(
        json!({ "mode": "server", "port": port, "role": "server" }),
    ));
    wait_listening(port).await;
    let mut client = Value::Null;
    for _ in 0..30 {
        client = run(&json!({ "host": "127.0.0.1", "port": port, "duration": 1, "interval": 0.5 }))
            .await
            .unwrap_or(Value::Null);
        if client["ok"] == true {
            break;
        }
        tokio::time::sleep(Duration::from_millis(100)).await;
    }
    assert_eq!(client["ok"], true, "{}", client["stderr"]);
    assert!(
        client["analysis"]["primary"]["bitsPerSecond"]
            .as_f64()
            .unwrap()
            > 0.0
    );
    let server = server.await.unwrap().unwrap();
    assert_eq!(server["analysis"]["role"], "server");

    // Streamed: intervals arrive live, then result and done.
    let server = tokio::spawn(run_owned(json!({ "mode": "server", "port": port })));
    wait_listening(port).await;
    let mut events = Vec::new();
    for _ in 0..30 {
        let body = json!({ "host": "127.0.0.1", "port": port, "duration": 2, "interval": 0.5, "direction": "reverse", "reverse": true });
        events = collect(start_stream(body, CancellationToken::new()).await.unwrap()).await;
        if events.iter().any(|e| e.event == "result") {
            break;
        }
        tokio::time::sleep(Duration::from_millis(100)).await;
    }
    let names: Vec<&str> = events.iter().map(|e| e.event.as_str()).collect();
    assert_eq!(names.first(), Some(&"started"));
    assert!(
        names.iter().filter(|n| **n == "interval").count() >= 3,
        "{names:?}"
    );
    assert_eq!(&names[names.len() - 2..], ["result", "done"]);
    let result = &events[events.len() - 2].data;
    assert_eq!(result["ok"], true);
    assert_eq!(result["analysis"]["primary"]["direction"], "serverToClient");
    server.await.unwrap().unwrap();

    // Cancelling a waiting server kills it.
    let cancel = CancellationToken::new();
    let rx = start_stream(json!({ "mode": "server", "port": port }), cancel.clone())
        .await
        .unwrap();
    wait_listening(port).await;
    cancel.cancel();
    let events = collect(rx).await;
    assert_eq!(events.last().unwrap().data["cancelled"], true);
    assert!(probe("127.0.0.1", port, 1000.0).await["listening"] == false);
}

#[allow(clippy::result_large_err)]
async fn run_owned(body: Value) -> probex_domain::Result<Value> {
    run(&body).await
}

async fn wait_listening(port: u16) {
    // Connecting would consume a one-off server's only test, so "listening"
    // is detected by the port being taken instead.
    for _ in 0..100 {
        if std::net::TcpListener::bind(("127.0.0.1", port)).is_err() {
            return;
        }
        tokio::time::sleep(Duration::from_millis(50)).await;
    }
    panic!("iperf3 server did not start listening");
}

"""Tests for the MCP (Model Context Protocol) server."""

from __future__ import annotations

import base64
import json
import re
from typing import Any

import pytest

from src import mcp_server
from src.usb.roles import DIAG, InterfaceRole


def _request(method: str, params: dict | None = None, req_id: int = 1) -> dict:
    payload: dict = {"jsonrpc": "2.0", "id": req_id, "method": method}
    if params is not None:
        payload["params"] = params
    return payload


def _call(name: str, arguments: dict) -> dict:
    response = mcp_server.handle_request(
        _request("tools/call", {"name": name, "arguments": arguments})
    )
    return response["result"]


def _call_ok(name: str, arguments: dict) -> dict:
    result = _call(name, arguments)
    assert result["isError"] is False, result["content"][0]["text"]
    return json.loads(result["content"][0]["text"])


def _call_err(name: str, arguments: dict) -> str:
    result = _call(name, arguments)
    assert result["isError"] is True
    return result["content"][0]["text"]


@pytest.fixture(autouse=True)
def _isolated_capture_dir(tmp_path, monkeypatch):
    """Keep captures out of the repository."""
    monkeypatch.setenv("PROBEX_CAPTURE_DIR", str(tmp_path / "captures"))


@pytest.fixture()
def log_file(tmp_path):
    path = tmp_path / "module.log"
    path.write_text(
        "[10:00:00.000] modem boot\n"
        + "[10:00:01.000] retry\n" * 30
        + "[10:00:20.000] kernel panic - not syncing\n",
        encoding="utf-8",
    )
    return path


def test_initialize_returns_protocol_version_and_tools_capability() -> None:
    response = mcp_server.handle_request(
        _request("initialize", {"protocolVersion": "2024-11-05"})
    )

    assert response is not None
    assert response["result"]["protocolVersion"] == "2024-11-05"
    assert "tools" in response["result"]["capabilities"]
    assert response["result"]["serverInfo"]["name"] == "probex"


def test_notification_initialized_returns_none() -> None:
    request = {"jsonrpc": "2.0", "method": "notifications/initialized"}

    assert mcp_server.handle_request(request) is None


def test_tools_list_includes_all_tools() -> None:
    response = mcp_server.handle_request(_request("tools/list"))

    names = {tool["name"] for tool in response["result"]["tools"]}
    assert {
        "serial_list_ports",
        "usb_device_tree",
        "serial_send",
        "serial_capture",
        "log_digest",
        "log_slice",
        "log_grep",
        "observe_run",
        "ssh_exec",
        "scan_log",
        "skill_search",
    } <= names


def test_unknown_method_returns_method_not_found() -> None:
    response = mcp_server.handle_request(_request("no/such/method"))

    assert response["error"]["code"] == -32601


def test_unknown_notification_is_ignored() -> None:
    request = {"jsonrpc": "2.0", "method": "no/such/notification"}

    assert mcp_server.handle_request(request) is None


def test_tools_call_unknown_tool_is_error() -> None:
    response = mcp_server.handle_request(
        _request("tools/call", {"name": "nope", "arguments": {}})
    )

    assert response["result"]["isError"] is True
    assert "Unknown tool" in response["result"]["content"][0]["text"]


def test_serial_send_missing_port_is_error() -> None:
    response = mcp_server.handle_request(
        _request("tools/call", {"name": "serial_send", "arguments": {"text": "AT"}})
    )

    assert response["result"]["isError"] is True
    assert "port" in response["result"]["content"][0]["text"]


def test_scan_log_detects_kernel_panic(tmp_path) -> None:
    log_file = tmp_path / "panic.log"
    log_file.write_text("kernel panic - not syncing\n", encoding="utf-8")

    response = mcp_server.handle_request(
        _request("tools/call", {"name": "scan_log", "arguments": {"log_file": str(log_file)}})
    )

    events = json.loads(response["result"]["content"][0]["text"])
    assert events[0]["name"] == "Kernel Panic"


def test_scan_log_reports_no_match(tmp_path) -> None:
    log_file = tmp_path / "clean.log"
    log_file.write_text("all good\n", encoding="utf-8")

    response = mcp_server.handle_request(
        _request("tools/call", {"name": "scan_log", "arguments": {"log_file": str(log_file)}})
    )

    assert response["result"]["content"][0]["text"] == "No known failure pattern matched."


def test_skill_search_finds_matching_doc(tmp_path) -> None:
    root = tmp_path / "skills"
    docs = root / "api-docs"
    docs.mkdir(parents=True)
    (docs / "data.md").write_text("# data_Open\n\nOpen UART port.\n", encoding="utf-8")

    response = mcp_server.handle_request(
        _request(
            "tools/call",
            {"name": "skill_search", "arguments": {"query": "UART port", "root": str(root)}},
        )
    )

    results = json.loads(response["result"]["content"][0]["text"])
    assert results[0]["title"] == "data_Open"


# ---------------------------------------------------------------------------
# Log purification tools
# ---------------------------------------------------------------------------


def test_log_digest_accepts_a_plain_path_and_reports_provenance(log_file) -> None:
    payload = _call_ok("log_digest", {"capture": str(log_file), "level": "L2"})

    assert payload["provenance"]["source"]["kind"] == "file"
    assert payload["provenance"]["raw_sha256"]
    assert payload["capture_id"].startswith("imp-")


def test_log_digest_folds_the_repetition_away(log_file) -> None:
    payload = _call_ok("log_digest", {"capture": str(log_file), "level": "L2"})

    assert payload["stats"]["lines_total"] == 32
    assert payload["stats"]["lines_folded"] == 29
    assert "x30" in payload["body"]


def test_log_digest_levels_narrow_what_is_returned(log_file) -> None:
    folded = _call_ok("log_digest", {"capture": str(log_file), "level": "L2"})
    events_only = _call_ok("log_digest", {"capture": str(log_file), "level": "L4"})

    assert "body" in folded
    assert "body" not in events_only


def test_log_digest_detects_the_builtin_failure_pattern(log_file) -> None:
    payload = _call_ok("log_digest", {"capture": str(log_file)})

    assert payload["events"][0]["pattern_id"] == "kernel_panic"
    assert payload["events"][0]["line"] == 32


def test_log_digest_surfaces_undecodable_bytes_as_a_trust_warning(tmp_path) -> None:
    raw = tmp_path / "binary.log"
    raw.write_bytes(b"ok\n\xff\xfe bad bytes\n")

    payload = _call_ok("log_digest", {"capture": str(raw)})

    assert any("decoded" in warning for warning in payload["provenance"]["trust_warnings"])


def test_log_digest_reports_a_bad_focus_pattern_rather_than_ignoring_it(log_file) -> None:
    message = _call_err(
        "log_digest",
        {"capture": str(log_file), "focus": [{"name": "x", "pattern": "(", "is_regex": True}]},
    )

    assert "not valid regex" in message


def test_log_grep_returns_hits_without_the_body(log_file) -> None:
    payload = _call_ok("log_grep", {"capture": str(log_file), "pattern": "retry", "max_hits": 5})

    assert payload["stats"]["hits_total"] == 30
    assert payload["stats"]["truncated"] is True
    assert len(payload["hits"]) == 5
    assert payload["hits"][0]["line"] == 2
    assert "body" not in payload


def test_log_slice_returns_only_the_window_around_the_match(log_file) -> None:
    payload = _call_ok("log_slice", {"capture": str(log_file), "pattern": "kernel panic", "context": 2})

    assert payload["stats"]["anchors_found"] == 1
    assert payload["stats"]["lines_rendered"] == 3
    assert "kernel panic" in payload["body"]
    assert "modem boot" not in payload["body"]


def test_log_slice_reports_a_miss_instead_of_an_empty_body(log_file) -> None:
    payload = _call_ok("log_slice", {"capture": str(log_file), "pattern": "never printed"})

    assert payload["stats"]["anchors_found"] == 0
    assert payload["body"] == ""


def test_log_tools_accept_a_capture_id_from_an_earlier_call(tmp_path) -> None:
    source = tmp_path / "boot.log"
    source.write_text("[10:00:00.000] hello\n[10:00:00.100] world\n", encoding="utf-8")

    first = _call_ok("log_digest", {"capture": str(source)})
    second = _call_ok("log_grep", {"capture": first["capture_id"], "pattern": "world"})

    assert second["capture_id"] == first["capture_id"]
    assert second["stats"]["hits_total"] == 1


def test_importing_a_missing_file_reports_a_usable_error(tmp_path) -> None:
    message = _call_err("log_digest", {"capture": str(tmp_path / "no-such.log")})

    assert "No capture" in message
    assert "serial_capture" in message


# ---------------------------------------------------------------------------
# Capture and observe
# ---------------------------------------------------------------------------


def test_serial_capture_requires_a_stop_condition() -> None:
    message = _call_err("serial_capture", {"port": "/dev/ttyUSB0"})

    assert "stop condition" in message


def test_serial_capture_reports_a_bad_until_pattern() -> None:
    message = _call_err(
        "serial_capture",
        {"port": "/dev/ttyUSB0", "duration_s": 1, "until_pattern": "(", "until_is_regex": True},
    )

    assert "not valid regex" in message


def test_observe_run_requires_a_bounded_window() -> None:
    message = _call_err(
        "observe_run",
        {"spec": {"session": "s", "port": "/dev/ttyUSB0", "expect": [{"pattern": "OK"}]}},
    )

    assert "duration_s" in message


def test_observe_run_reports_a_malformed_spec_clearly() -> None:
    message = _call_err("observe_run", {"spec": {"port": "/dev/ttyUSB0"}})

    assert "'session' is required" in message


def test_observe_run_needs_a_spec_or_a_config_path() -> None:
    message = _call_err("observe_run", {"duration_s": 5})

    assert "config_path" in message


class _FakeEngine:
    """Stands in for a live port so the observe loop can be exercised."""

    def __init__(self, *_, chunks=None, **__) -> None:
        self._chunks = list(chunks or [])
        self.is_open = True
        self.closed = False

    def open(self) -> None:
        self.is_open = True

    def close(self) -> None:
        self.closed = True
        self.is_open = False

    def read_bytes(self, _size: int) -> bytes:
        return self._chunks.pop(0) if self._chunks else b""


def _patch_serial(monkeypatch, captured: bytes):
    """Feed fixed bytes through observe_run without touching hardware."""
    monkeypatch.setattr(
        mcp_server,
        "SerialEngine",
        lambda *_args, **_kwargs: _FakeEngine(chunks=[captured]),
    )


def _spec(**overrides) -> dict:
    spec = {
        "session": "fix-1234",
        "port": "/dev/ttyUSB0",
        "capture_duration": 4,
        "watch": [{"name": "creg", "pattern": "+CREG:"}],
        "expect": [{"pattern": "registered", "hint": "registration succeeded"}],
        "absence": [{"pattern": "kernel panic", "hint": "no crash"}],
    }
    spec.update(overrides)
    return spec


def test_observe_run_returns_a_pass_verdict_with_evidence(monkeypatch) -> None:
    _patch_serial(monkeypatch, b"boot ok\n+CREG: 1\nnetwork registered\n")

    payload = _call_ok("observe_run", {"spec": _spec()})

    assert payload["passed"] is True
    assert payload["session"] == "fix-1234"
    assert [item["pattern"] for item in payload["expect"]] == ["registered"]
    assert payload["watch_hits"]["default"][0]["watch"] == "creg"
    # The verdict has to name the capture an agent would cite as evidence.
    assert re.fullmatch(r"\d{8}-\d{6}-[0-9a-f]{6}", payload["capture_id"])


def test_observe_run_fails_when_an_expected_pattern_never_appears(monkeypatch) -> None:
    _patch_serial(monkeypatch, b"boot ok\nnever registers\n")

    payload = _call_ok("observe_run", {"spec": _spec()})

    assert payload["passed"] is False
    assert payload["expect"][0]["passed"] is False


def test_observe_run_fails_when_an_absence_assertion_is_violated(monkeypatch) -> None:
    _patch_serial(monkeypatch, b"network registered\nkernel panic - not syncing\n")

    payload = _call_ok("observe_run", {"spec": _spec()})

    assert payload["passed"] is False
    assert payload["absence"][0]["passed"] is False
    assert payload["absence"][0]["evidence"] == ["kernel panic - not syncing"]


def test_observe_run_scores_the_capture_it_asserted_against(monkeypatch) -> None:
    """A FAIL has to be traceable back to the bytes that produced it."""
    _patch_serial(monkeypatch, b"network registered\n")

    payload = _call_ok("observe_run", {"spec": _spec()})

    digest = _call_ok("log_digest", {"capture": payload["capture_id"], "level": "L4"})
    assert digest["provenance"]["source"]["port"] == "/dev/ttyUSB0"
    assert digest["provenance"]["source"]["kind"] == "live"
    # Read directly rather than through the app, so there is no session to name
    # and nobody to name as the holder. Silence here is the honest answer --
    # inventing "agent" would be the process claiming to know who invoked it.
    assert "session_id" not in digest["provenance"]["source"]
    assert "holder" not in digest["provenance"]["source"]


def test_observe_run_does_not_truncate_the_ground_truth_bytes(monkeypatch) -> None:
    """The report's own log must not overwrite raw.bin.

    ObserveEngine opens its full log in write mode, so pointing it at raw.bin
    would destroy the bytes raw_sha256 refers to.
    """
    _patch_serial(monkeypatch, b"network registered\n")

    payload = _call_ok("observe_run", {"spec": _spec()})

    capture = _call_ok("log_grep", {"capture": payload["capture_id"], "pattern": "registered"})
    assert capture["stats"]["hits_total"] == 1


# ---------------------------------------------------------------------------
# Session routing: the desktop app owns the port
# ---------------------------------------------------------------------------


class _FakeApp:
    """Stands in for the desktop app: records what was posted, replies with what it is told."""

    def __init__(self) -> None:
        self.posted: list[dict] = []
        self.reply: dict = {}
        self.failure: BaseException | None = None

    def urlopen(self, request, timeout=None):
        self.posted.append(
            {
                "url": request.full_url,
                "headers": {k.lower(): v for k, v in request.header_items()},
                "body": json.loads(request.data.decode("utf-8")),
                "timeout": timeout,
            }
        )
        if self.failure is not None:
            raise self.failure
        return _FakeResponse(self.reply)


class _FakeResponse:
    def __init__(self, payload: dict) -> None:
        self._body = json.dumps(payload).encode("utf-8")

    def read(self) -> bytes:
        return self._body

    def __enter__(self) -> _FakeResponse:
        return self

    def __exit__(self, *_exc) -> bool:
        return False


@pytest.fixture()
def routed(monkeypatch):
    """Put the server in session-routing mode with a fake desktop app behind it."""
    app = _FakeApp()
    monkeypatch.setattr(mcp_server.urllib.request, "urlopen", app.urlopen)
    mcp_server.configure_session_routing(
        mcp_server.SessionRouting(
            endpoint="http://127.0.0.1:38471",
            session_id="sess_abc",
            token="tok_secret",
            agent_id="agt_1",
            port="/dev/ttyUSB0",
            baudrate=921600,
            timeout_s=5.0,
        )
    )
    try:
        yield app
    finally:
        mcp_server.configure_session_routing(None)


def _reply(app: _FakeApp, payload: dict) -> None:
    app.reply = payload


def test_routing_is_off_by_default() -> None:
    """The default path must stay exactly as it was for external agents."""
    assert mcp_server.session_routing() is None


def test_serial_send_still_requires_a_port_without_routing() -> None:
    message = _call_err("serial_send", {"text": "AT"})

    assert "port" in message


def test_routed_send_posts_to_the_session_and_keeps_the_standalone_shape(routed) -> None:
    _reply(
        routed,
        {
            "ok": True,
            "port": "/dev/ttyUSB0",
            "baudrate": 921600,
            "written_bytes": 5,
            "response": "AT\r\nOK",
            "stopped_by": "quiet",
            "state": "connected",
        },
    )

    payload = _call_ok("serial_send", {"port": "/dev/ttyUSB0", "text": "AT"})

    assert routed.posted[0]["url"] == "http://127.0.0.1:38471/api/serial/sess_abc/agent-exec"
    assert routed.posted[0]["headers"]["x-probex-token"] == "tok_secret"
    assert routed.posted[0]["body"]["text"] == "AT"
    assert routed.posted[0]["body"]["agentId"] == "agt_1"
    # The keys an agent already parses must not change when the port moves.
    assert payload["port"] == "/dev/ttyUSB0"
    assert payload["baudrate"] == 921600
    assert payload["written_bytes"] == 5
    assert payload["response"] == "AT\r\nOK"
    assert payload["response_lines"] == 2
    assert payload["read_failed"] is False


def test_routed_send_names_no_port_and_still_works(routed) -> None:
    """Under routing the port is the session's, so the caller need not name it."""
    _reply(routed, {"ok": True, "port": "/dev/ttyUSB0", "baudrate": 921600, "written_bytes": 2})

    payload = _call_ok("serial_send", {"text": "AT"})

    assert routed.posted[0]["body"]["text"] == "AT"
    assert payload["port"] == "/dev/ttyUSB0"


def test_routed_send_defaults_the_baudrate_to_the_session_not_to_115200(routed) -> None:
    """The standalone default would refuse a 921600 session for a number nobody asked for."""
    _reply(routed, {"ok": True, "written_bytes": 2})

    _call_ok("serial_send", {"text": "AT"})

    assert routed.posted[0]["body"]["responseTimeoutMs"] == 2000


def test_routed_send_refuses_a_different_port(routed) -> None:
    _reply(routed, {"ok": True, "written_bytes": 2})

    message = _call_err("serial_send", {"port": "/dev/ttyUSB9", "text": "AT"})

    assert "/dev/ttyUSB9" in message
    assert "/dev/ttyUSB0" in message
    assert routed.posted == [], "a mismatched port must not reach the device"


def test_routed_send_refuses_a_different_baudrate(routed) -> None:
    _reply(routed, {"ok": True, "written_bytes": 2})

    message = _call_err("serial_send", {"port": "/dev/ttyUSB0", "text": "AT", "baudrate": 115200})

    assert "921600" in message
    assert routed.posted == []


def test_routed_send_selects_another_attached_session_by_port(routed) -> None:
    current = mcp_server.session_routing()
    assert current is not None
    mcp_server.configure_session_routing(
        mcp_server.SessionRouting(
            endpoint=current.endpoint,
            session_id=current.session_id,
            token=current.token,
            agent_id=current.agent_id,
            port=current.port,
            baudrate=current.baudrate,
            timeout_s=current.timeout_s,
            targets=(
                mcp_server.SessionTarget("sess_abc", "/dev/ttyUSB0", 921600),
                mcp_server.SessionTarget("sess_other", "/dev/ttyUSB1", 115200),
            ),
        )
    )
    _reply(
        routed,
        {
            "ok": True,
            "port": "/dev/ttyUSB1",
            "baudrate": 115200,
            "written_bytes": 4,
            "response": "OK",
            "state": "connected",
        },
    )

    payload = _call_ok("serial_send", {"port": "/dev/ttyUSB1", "text": "AT"})

    assert routed.posted[0]["url"].endswith("/api/serial/sess_other/agent-exec")
    assert payload["port"] == "/dev/ttyUSB1"

    _reply(
        routed,
        {
            "ok": True,
            "session_id": "sess_other",
            "port": "/dev/ttyUSB1",
            "state": "connected",
            "baudrate": 115200,
        },
    )
    info = _call_ok("session_info", {"port": "/dev/ttyUSB1"})
    assert routed.posted[1]["url"].endswith("/api/serial/sess_other/agent-session")
    assert [item["port"] for item in info["available_sessions"]] == [
        "/dev/ttyUSB0",
        "/dev/ttyUSB1",
    ]


def test_routed_send_surfaces_a_denied_dangerous_command(routed) -> None:
    _reply(
        routed,
        {
            "ok": False,
            "denied": True,
            "risk": "reboot",
            "hint": "重启或断电：未获批准，命令没有发送到设备。",
        },
    )

    message = _call_err("serial_send", {"text": "reboot"})

    assert "拒绝" in message
    # The agent has to be told not to hammer the same rejected command.
    assert "不要重复重试" in message


def test_routed_send_sends_hex_as_exact_bytes(routed) -> None:
    _reply(routed, {"ok": True, "written_bytes": 3})

    _call_ok("serial_send", {"text": "1b 5b 41", "hex": True})

    assert routed.posted[0]["body"]["hex"] == "1b5b41"
    # Hex is already the bytes; appending a line ending would corrupt it.
    assert "lineEnding" not in routed.posted[0]["body"]


def test_routed_send_calls_an_empty_reply_from_a_dead_link_a_failure(routed) -> None:
    """"The module said nothing" and "we lost the link" must not look alike."""
    _reply(routed, {"ok": True, "written_bytes": 5, "response": "", "state": "failed"})

    payload = _call_ok("serial_send", {"text": "AT"})

    assert payload["read_failed"] is True
    assert "failed" in payload["error"]


def test_routed_send_reports_a_failed_write_without_pretending_it_landed(routed) -> None:
    _reply(
        routed,
        {
            "ok": False,
            "written_bytes": 0,
            "stopped_by": "write_failed",
            "error": "Session sess_abc is not writable",
            "state": "failed",
        },
    )

    payload = _call_ok("serial_send", {"text": "AT"})

    assert payload["read_failed"] is True
    assert payload["written_bytes"] == 0
    assert "not writable" in payload["error"]


def test_a_bad_token_is_reported_as_its_own_problem(routed) -> None:
    routed.failure = mcp_server.urllib.error.HTTPError(
        "http://127.0.0.1:38471", 401, "Unauthorized", {}, None  # type: ignore[arg-type]
    )

    message = _call_err("serial_send", {"text": "AT"})

    assert "令牌无效" in message
    assert "重试" in message


def test_an_unreachable_app_says_so_instead_of_looking_like_silence(routed) -> None:
    routed.failure = mcp_server.urllib.error.URLError(
        ConnectionRefusedError(111, "Connection refused")
    )

    message = _call_err("serial_send", {"text": "AT"})

    assert "连不上" in message
    # Specifically warned off "just open the port myself instead".
    assert "不要改用其它方式打开串口" in message


def test_routed_capture_builds_a_real_capture_from_the_returned_bytes(routed, tmp_path) -> None:
    """The bytes arrive over HTTP but the provenance pipeline must be the same one."""
    body = b"[10:00:00] modem boot\n[10:00:01] retry\n[10:00:20] kernel panic - not syncing\n"
    _reply(
        routed,
        {
            "ok": True,
            "raw_base64": base64.b64encode(body).decode("ascii"),
            "response_bytes": len(body),
            "stopped_by": "timeout",
            "started_at": "2026-09-25T10:00:00.000+00:00",
            "ended_at": "2026-09-25T10:00:04.000+00:00",
            "state": "connected",
        },
    )

    digest = _call_ok("serial_capture", {"duration_s": 4})

    assert digest["capture_id"]
    assert digest["provenance"]["raw_sha256"]
    assert digest["provenance"]["raw_bytes"] == len(body)
    # The window is the app's, not a guess made from the requested duration.
    assert digest["provenance"]["duration_s"] == 4.0
    assert digest["provenance"]["stopped_by"] == "duration"
    assert digest["provenance"]["source"]["port"] == "/dev/ttyUSB0"
    assert digest["session_id"] == "sess_abc"
    # The session and the holder are in the stored envelope, not only in the
    # reply: two readings of the same port by different parties have to be
    # distinguishable after the fact, and the reply is gone by then.
    assert digest["provenance"]["source"]["session_id"] == "sess_abc"
    assert digest["provenance"]["source"]["holder"] == "agent"
    assert [event["name"] for event in digest["events"]] == ["Kernel Panic"]

    # And the capture is a first-class one afterwards: greppable by id.
    grep = _call_ok("log_grep", {"capture": digest["capture_id"], "pattern": "modem boot"})
    assert grep["hits"]


def test_routed_capture_flags_a_window_the_link_cut_short(routed) -> None:
    _reply(
        routed,
        {
            "ok": True,
            "raw_base64": base64.b64encode(b"half a line").decode("ascii"),
            "stopped_by": "quiet",
            "state": "closed",
        },
    )

    digest = _call_ok("serial_capture", {"duration_s": 4})

    assert digest["provenance"]["error"]
    assert "不完整" in digest["hint"]


def test_routed_capture_keeps_the_app_stop_reason_that_has_no_local_equivalent(routed) -> None:
    """`quiet` is not `duration`: one is silence, the other is a window running out."""
    _reply(
        routed,
        {
            "ok": True,
            "raw_base64": base64.b64encode(b"nothing\n").decode("ascii"),
            "stopped_by": "quiet",
            "state": "connected",
        },
    )

    digest = _call_ok("serial_capture", {"duration_s": 4})

    assert digest["provenance"]["stopped_by"] == "quiet"


def test_routed_capture_waits_as_long_as_a_local_one_would_for_a_pattern(routed) -> None:
    _reply(routed, {"ok": True, "raw_base64": "", "stopped_by": "until_timeout"})

    _call_ok("serial_capture", {"until_pattern": "login:"})

    assert routed.posted[0]["body"]["durationS"] == 30.0
    assert routed.posted[0]["body"]["untilPattern"] == "login:"


def test_routed_capture_still_requires_a_stop_condition(routed) -> None:
    message = _call_err("serial_capture", {})

    assert "stop condition" in message


def test_routed_tool_schemas_point_at_the_open_probe_x_session(routed) -> None:
    response = mcp_server.handle_request(_request("tools/list"))
    tools = {tool["name"]: tool for tool in response["result"]["tools"]}

    assert "port" not in tools["serial_send"]["inputSchema"]["required"]
    assert "/dev/ttyUSB0" in tools["serial_capture"]["inputSchema"]["properties"]["port"]["description"]
    assert "already open" in tools["serial_send"]["description"]
    assert "session_info first" in tools["serial_send"]["description"]
    assert "port" in tools["session_info"]["inputSchema"]["properties"]
    assert "currently selected session" in tools["serial_send"]["description"]
    assert "serial_list_ports" not in tools
    assert "usb_device_tree" not in tools


def test_tool_schemas_are_unchanged_without_routing() -> None:
    response = mcp_server.handle_request(_request("tools/list"))
    tools = {tool["name"]: tool for tool in response["result"]["tools"]}

    assert "port" in tools["serial_send"]["inputSchema"]["required"]


def test_routing_requires_a_session_id() -> None:
    with pytest.raises(SystemExit):
        mcp_server.main(["--session-endpoint", "http://127.0.0.1:38471"])


def test_session_targets_parse_for_one_mcp_server() -> None:
    targets = mcp_server._parse_session_targets(
        '[{"session_id":"sess_a","port":"COM3","baudrate":115200},'
        '{"session_id":"sess_b","port":"COM4","baudrate":921600}]'
    )

    assert [(target.session_id, target.port, target.baudrate) for target in targets] == [
        ("sess_a", "COM3", 115200),
        ("sess_b", "COM4", 921600),
    ]


# ── usb_device_tree ──────────────────────────────────────────────────────────
#
# The tree itself is covered by ``test_usb_*``; what is under test here is only what
# this tool does with it -- which arguments reach ``collect_usb_tree`` and what shape
# comes back. So the tree is built from model objects rather than from a fake sysfs.


def _sample_usb_tree(*, descriptors: bool) -> Any:
    from src.usb import descriptors as d
    from src.usb import model as m

    iface = m.UsbNode(
        id="1-2:1.2",
        kind=m.INTERFACE,
        label="接口 2（Marvell DIAG）",
        usb_path="1-2",
        interface_number=2,
        driver="option",
        tty=["ttyUSB1"],
        roles=[InterfaceRole(kind=DIAG, label="诊断口（DM）", confidence="high",
                             basis=['iInterface="Marvell DIAG"（设备自述的接口功能）'])],
        descriptors=d.parse_descriptors(bytes.fromhex("0904000001ff000000")) if descriptors else [],
    )
    device = m.UsbNode(id="1-2", kind=m.DEVICE, label="EC200A-CNAA", usb_path="1-2",
                       port_number=2, tty=["ttyUSB1"], children=[iface])
    hub = m.UsbNode(id="usb1", kind=m.HUB, label="根集线器 usb1", tty=["ttyUSB1"],
                    children=[device])
    return m.UsbTree(platform="linux", source="sysfs",
                     hosts=[m.UsbNode(id="host:usb1", kind=m.HOST, label="主机控制器 usb1",
                                      bus=1, children=[hub])])


@pytest.fixture
def usb_tree(monkeypatch: pytest.MonkeyPatch) -> list[dict]:
    """Record the arguments each tree build was asked for."""
    seen: list[dict] = []

    def build(*, include_descriptors: bool = True) -> Any:
        seen.append({"include_descriptors": include_descriptors})
        return _sample_usb_tree(descriptors=include_descriptors)

    monkeypatch.setattr(mcp_server, "collect_usb_tree", build)
    return seen


def test_usb_tree_omits_descriptors_unless_asked(usb_tree: list[dict]) -> None:
    """The default has to stay cheap: with descriptors this payload is 7x the size."""

    payload = _call_ok("usb_device_tree", {})

    assert usb_tree == [{"include_descriptors": False}]
    iface = payload["hosts"][0]["children"][0]["children"][0]["children"][0]
    assert "descriptors" not in iface


def test_usb_tree_includes_descriptors_when_asked(usb_tree: list[dict]) -> None:
    payload = _call_ok("usb_device_tree", {"descriptors": True})

    assert usb_tree == [{"include_descriptors": True}]
    iface = payload["hosts"][0]["children"][0]["children"][0]["children"][0]
    assert [item["type_name"] for item in iface["descriptors"]] == ["INTERFACE"]


def test_usb_tree_carries_the_role_evidence(usb_tree: list[dict]) -> None:
    """A label without its basis is the guess this feature replaced."""

    payload = _call_ok("usb_device_tree", {})
    iface = payload["hosts"][0]["children"][0]["children"][0]["children"][0]

    assert iface["roles"][0]["kind"] == DIAG
    assert iface["roles"][0]["confidence"] == "high"
    assert any("Marvell DIAG" in line for line in iface["roles"][0]["basis"])


def test_usb_tree_node_returns_that_node_alone_with_its_descriptors(usb_tree: list[dict]) -> None:
    payload = _call_ok("usb_device_tree", {"node": "1-2:1.2"})

    assert payload["id"] == "1-2:1.2"
    assert "hosts" not in payload
    assert [item["type_name"] for item in payload["descriptors"]] == ["INTERFACE"]


def test_usb_tree_names_the_jump_off_points_when_the_node_is_unknown(
    usb_tree: list[dict],
) -> None:
    """The id came from an earlier listing, so the useful reply is what it could be."""

    message = _call_err("usb_device_tree", {"node": "nope"})

    assert "未找到节点 nope" in message
    assert "1-2:1.2" in message


def test_main_leaves_routing_off_when_no_endpoint_is_given(monkeypatch) -> None:
    ran: list[bool] = []
    monkeypatch.setattr(mcp_server, "run_stdio", lambda: ran.append(True))

    mcp_server.main([])

    assert ran == [True]
    assert mcp_server.session_routing() is None


def test_main_reads_the_token_from_the_environment_only(monkeypatch) -> None:
    """argv is world-readable via `ps`; the token must never be passed as one."""
    monkeypatch.setenv("PROBEX_SESSION_TOKEN", "tok_from_env")
    monkeypatch.setattr(mcp_server, "run_stdio", lambda: None)

    mcp_server.main(
        [
            "--session-endpoint", "http://127.0.0.1:38471",
            "--session-id", "sess_abc",
            "--session-port", "/dev/ttyUSB0",
            "--session-baud", "921600",
        ]
    )
    routing = mcp_server.session_routing()

    assert routing is not None
    assert routing.token == "tok_from_env"
    assert routing.baudrate == 921600
    mcp_server.configure_session_routing(None)

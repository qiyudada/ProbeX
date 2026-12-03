"""MCP (Model Context Protocol) server exposing serial, SSH, and log tools.

This module implements the MCP stdio transport (line-delimited JSON-RPC 2.0) by
hand so an AI assistant (Claude Code, Copilot, ...) can drive the tool without a
heavyweight SDK dependency. It reuses the existing engines rather than shelling
out to the CLI:

    - collector.collect    -> ``serial_capture``
    - SerialEngine         -> ``serial_list_ports`` / ``serial_send``
    - SshEngine            -> ``ssh_exec``
    - purity               -> ``log_digest`` / ``log_slice`` / ``log_grep``
    - ObserveEngine        -> ``observe_run``
    - SkillKnowledgeBase   -> ``skill_search``

Two rules run through every tool here:

1. **A capture is evidence, not a string.**  Collection lands on disk first and
   every result carries its provenance, so a caller can deduplicate, cite and
   audit what it was told.
2. **Failure never masquerades as emptiness.**  An unreadable port, a timeout
   and a genuinely silent module are three different answers.

Run it directly::

    python -m src.mcp_server

or via the ``probex-mcp`` console script, then point your assistant at it.
"""

from __future__ import annotations

import argparse
import base64
import copy
import json
import os
import sys
import urllib.error
import urllib.parse
import urllib.request
from collections.abc import Callable
from dataclasses import dataclass
from datetime import datetime
from pathlib import Path
from typing import Any

from . import __version__, collector, purity
from .capture_store import CaptureNotFound, CaptureStore, decode_raw
from .failure_patterns import FailureMatcher
from .models import LogRecord, RemoteTarget, SerialConfig
from .observe import ObserveEngine, report_to_dict
from .observe_config import ObserveConfig, parse_observe_config, parse_observe_dict
from .provenance import CaptureSource
from .protocols.ssh_engine import SshEngine
from .serial_engine import SerialEngine, parse_hex_bytes
from .skill_kb import SkillKnowledgeBase
from .usb.tree import collect_usb_tree

PROTOCOL_VERSION = "2024-11-05"
SERVER_NAME = "probex"
SERVER_VERSION = __version__
JSONRPC_VERSION = "2.0"

#: A one-shot command read defaults to this long when the caller says nothing.
DEFAULT_RESPONSE_TIMEOUT_S = 2.0


class ToolError(Exception):
    """Raised by a tool handler to signal a tool-level error to the caller."""


# ---------------------------------------------------------------------------
# Session routing: let the desktop app own the port
# ---------------------------------------------------------------------------
#
# Standalone, every tool opens the port itself.  That is right for an external
# agent working alone, and wrong when probeX already holds the port: two owners
# of one UART means the app's WebSocket stream never sees the agent's writes, so
# the human watching the terminal cannot see what the agent did.
#
# In routed mode the port belongs to the desktop app, and these handlers reach
# the device by asking it to -- over the same ``agent-exec`` endpoint the app
# uses for its own agent traffic.  The point is not convenience, it is that
# *every write still passes through the app's single write primitive*, which is
# what keeps "the human can see it" from depending on the agent's cooperation.
#
# Nothing changes when no endpoint is configured: the routing is off by default
# and external agents keep opening ports directly, exactly as before.


@dataclass
class SessionTarget:
    """One already-open serial session owned by the desktop app."""

    session_id: str
    port: str
    baudrate: int | None = None


@dataclass
class SessionRouting:
    """The desktop app sessions this server is authorized to drive."""

    endpoint: str
    session_id: str
    token: str = ""
    agent_id: str = ""
    #: Reported by the app, used to reject requests aimed at a different port
    #: rather than silently redirecting them to the one we actually hold.
    port: str = ""
    baudrate: int | None = None
    timeout_s: float = 300.0
    targets: tuple[SessionTarget, ...] = ()


_routing: SessionRouting | None = None


def configure_session_routing(routing: SessionRouting | None) -> None:
    """Turn session routing on (or off with ``None``)."""
    global _routing
    _routing = routing


def session_routing() -> SessionRouting | None:
    return _routing


def _require_routing() -> SessionRouting:
    """The active routing config, for the branches that only run when routed."""
    if _routing is None:
        raise RuntimeError("session routing is not configured")
    return _routing


def _routed_post(path: str, payload: dict[str, Any]) -> dict[str, Any]:
    """POST to the desktop app API, translating transport failures into ToolError.

    Every failure mode here gets a distinct message on purpose.  "The app is not
    running", "the app answered with an error" and "the app never answered" are
    three different problems, and an agent that is told the wrong one will spend
    its budget working around a fault that does not exist.
    """
    routing = _require_routing()
    url = f"{routing.endpoint.rstrip('/')}{path}"
    body = json.dumps(payload).encode("utf-8")
    request = urllib.request.Request(url, data=body, method="POST")
    request.add_header("content-type", "application/json")
    request.add_header("x-probex-client", "mcp")
    if routing.token:
        request.add_header("x-probex-token", routing.token)

    try:
        with urllib.request.urlopen(request, timeout=routing.timeout_s) as response:
            raw = response.read()
    except urllib.error.HTTPError as exc:
        detail = exc.read().decode("utf-8", errors="replace").strip()
        if exc.code == 401:
            raise ToolError(
                "probeX 拒绝了这次调用：会话令牌无效。这里不是重试能解决的问题，"
                "请把这个错误原样报告给用户。"
            ) from exc
        raise ToolError(f"probeX 返回 HTTP {exc.code}：{detail or exc.reason}") from exc
    except urllib.error.URLError as exc:
        raise ToolError(
            f"连不上 probeX（{url}）：{exc.reason}。"
            "桌面应用可能已关闭或不再监听该端口；请报告给用户，不要改用其它方式打开串口。"
        ) from exc
    except TimeoutError as exc:
        raise ToolError(
            f"probeX 在 {routing.timeout_s:.0f}s 内没有响应（{url}）。命令可能已经发出，"
            "设备状态未知——不要重复发送同一条命令。"
        ) from exc

    try:
        decoded = json.loads(raw.decode("utf-8"))
    except (UnicodeDecodeError, json.JSONDecodeError) as exc:
        raise ToolError(f"probeX 的响应不是合法 JSON：{raw[:200]!r}") from exc
    if not isinstance(decoded, dict):
        raise ToolError(f"probeX 的响应不是对象：{decoded!r}")
    return decoded


def _default_routed_target() -> SessionTarget:
    routing = _require_routing()
    if routing.targets:
        return next(
            (target for target in routing.targets if target.session_id == routing.session_id),
            routing.targets[0],
        )
    return SessionTarget(routing.session_id, routing.port, routing.baudrate)


def _same_port(left: str, right: str) -> bool:
    if left == right:
        return True
    return (
        left[:3].casefold() == "com"
        and right[:3].casefold() == "com"
        and left[3:].isdigit()
        and right[3:].isdigit()
        and left[3:] == right[3:]
    )


def _routed_target(arguments: dict[str, Any]) -> SessionTarget:
    routing = _require_routing()
    requested = str(arguments.get("port") or "").strip()
    targets = routing.targets or (_default_routed_target(),)
    if not requested:
        return _default_routed_target()
    for target in targets:
        if target.port and _same_port(requested, target.port):
            return target
    available = ", ".join(target.port for target in targets if target.port) or "（无）"
    raise ToolError(
        f"probeX 附件当前只包含已打开的串口：{available}。"
        f"请求的端口 {requested} 不在附件范围内；请在 probeX 打开该会话后重新生成 MCP 配置。"
    )


def _routed_session_path(suffix: str, target: SessionTarget | None = None) -> str:
    selected = target or _default_routed_target()
    return f"/api/serial/{urllib.parse.quote(selected.session_id)}/{suffix}"


def _check_routed_target(port: str, baudrate: int | None, target: SessionTarget) -> None:
    """Reject ports and baud rates that do not match an authorized session."""
    if target.port and port and not _same_port(port, target.port):
        raise ToolError(
            f"选中的 probeX 会话持有的是 {target.port}，不是 {port}。"
            "端口必须与 probeX 已打开的会话完全匹配。"
        )
    if baudrate is not None and target.baudrate and baudrate != target.baudrate:
        raise ToolError(
            f"probeX 会话的波特率是 {target.baudrate}，不是 {baudrate}。"
            "路由模式下波特率由桌面端决定，无法在这里变更。"
        )


# ---------------------------------------------------------------------------
# Tool handlers
# ---------------------------------------------------------------------------


def _tool_serial_list_ports(arguments: dict[str, Any]) -> str:
    del arguments
    ports = SerialEngine.list_available_ports()
    return json.dumps({"ports": ports}, ensure_ascii=False, indent=2)


def _routed_port(arguments: dict[str, Any]) -> str:
    """The requested open port, or the selected session's port by default."""
    target = _routed_target(arguments)
    if not target.port:
        raise ToolError(
            "会话路由模式下端口由桌面端决定，但路由配置里没有带上端口；"
            "请让用户重新发起这次 AI 调试。"
        )
    return target.port


def _routed_baudrate(arguments: dict[str, Any]) -> int:
    """Likewise for the baud rate.

    The standalone default of 115200 must not survive into routed mode: a
    session running at 921600 would then be refused for "mismatching" a number
    the caller never actually asked for.
    """
    raw = arguments.get("baudrate")
    if raw not in (None, ""):
        return int(raw)
    target = _routed_target(arguments)
    return int(target.baudrate or 115200)


def _tool_serial_send(arguments: dict[str, Any]) -> str:
    if _routing is not None:
        port = _routed_port(arguments)
        baudrate = _routed_baudrate(arguments)
    else:
        port = _require(arguments, "port")
        baudrate = int(arguments.get("baudrate", 115200))
    text = _require(arguments, "text")
    line_ending = str(arguments.get("line_ending", "crlf"))
    read_response = bool(arguments.get("read_response", True))
    response_timeout = float(arguments.get("response_timeout", DEFAULT_RESPONSE_TIMEOUT_S))
    hex_payload = bool(arguments.get("hex", False))

    if _routing is not None:
        return _routed_serial_send(
            port=port,
            text=text,
            baudrate=baudrate,
            line_ending=line_ending,
            read_response=read_response,
            response_timeout=response_timeout,
            hex_payload=hex_payload,
        )

    engine = SerialEngine(_serial_config(port, baudrate, arguments))
    engine.open()
    try:
        if hex_payload:
            written = engine.write_bytes(parse_hex_bytes(text))
        else:
            written = engine.write(text, line_ending=line_ending)
        read = collector.read_for(engine, response_timeout) if read_response else None
    finally:
        engine.close()

    payload: dict[str, Any] = {"port": port, "baudrate": baudrate, "written_bytes": written}
    if read is not None:
        payload["response"] = "\n".join(line.text for line in read.lines)
        # Silence and breakage are different answers; say which one this was.
        payload["response_lines"] = len(read.lines)
        payload["read_failed"] = read.read_failed
        if read.read_failed:
            payload["error"] = read.error
            payload["hint"] = (
                "The port failed while waiting for a response. The module may be gone "
                "(cable, power) -- the empty response is NOT evidence the module ignored the command."
            )
    return json.dumps(payload, ensure_ascii=False, indent=2)


def _routed_serial_send(
    *,
    port: str,
    text: str,
    baudrate: int,
    line_ending: str,
    read_response: bool,
    response_timeout: float,
    hex_payload: bool,
) -> str:
    """Send through the desktop app's session, keeping the standalone reply shape.

    The keys below are deliberately the same ones the standalone path emits, so
    an agent's parsing does not change when the port moves out from under it.
    """
    routing = _require_routing()
    target = _routed_target({"port": port})
    _check_routed_target(port, baudrate, target)

    request_body: dict[str, Any] = {
        "agentId": routing.agent_id,
        "port": port,
        "readResponse": read_response,
        "responseTimeoutMs": int(max(0.1, response_timeout) * 1000),
    }
    if hex_payload:
        # Raw bytes cannot be smuggled through a UTF-8 string plus a line
        # ending, so they go as hex and the app assembles the payload itself --
        # the same route the human's `send-hex` takes.
        request_body["hex"] = parse_hex_bytes(text).hex()
        request_body["text"] = ""
    else:
        request_body["text"] = text
        request_body["lineEnding"] = line_ending

    result = _routed_post(_routed_session_path("agent-exec", target), request_body)

    if result.get("denied"):
        raise ToolError(
            f"危险命令被人工拒绝，没有发送到设备：{text}\n{result.get('hint') or ''}\n"
            "换一条安全的路径继续排查，不要重复重试同一条命令。"
        )

    # Port and baudrate come back from the app rather than from the request, so
    # the payload names the session the bytes actually went to.
    payload: dict[str, Any] = {
        "port": result.get("port") or target.port or port,
        "baudrate": result.get("baudrate") or target.baudrate or baudrate,
        "written_bytes": result.get("written_bytes", 0),
    }
    if read_response:
        response_text = str(result.get("response") or "")
        payload["response"] = response_text
        payload["response_lines"] = len(response_text.split("\n")) if response_text else 0
        payload["stopped_by"] = result.get("stopped_by")
        # Two different failures, checked most-specific first: the write never
        # landed, or it landed but the link died while we waited. The second is
        # the one that matters most -- an empty reply from a dead link is not
        # evidence of a silent module, and the standalone path draws the same
        # distinction.
        if result.get("stopped_by") == "write_failed":
            payload["read_failed"] = True
            payload["error"] = result.get("error") or "写入失败，命令没有到达设备。"
            payload["hint"] = "这条命令没有发出去，设备状态未改变。"
        elif response_text == "" and result.get("state") not in (None, "connected"):
            payload["read_failed"] = True
            payload["error"] = f"会话状态为 {result.get('state')}，链路可能已断开。"
            payload["hint"] = (
                "空响应不是「模组没有回应」的证据——链路本身可能已断。"
                "请先确认会话状态，不要据此下结论。"
            )
        else:
            payload["read_failed"] = False
    return json.dumps(payload, ensure_ascii=False, indent=2)


def _routed_serial_capture(
    *,
    port: str,
    baudrate: int,
    duration_s: float | None,
    until_pattern: str | None,
    until_timeout_s: float | None,
    max_bytes: int | None,
    level: str,
    focus: Any,
) -> str:
    """Capture through the desktop app, then purify it exactly as a local one.

    The bytes come back over HTTP but everything after that is the same code
    path as a standalone capture: same ``CaptureStore``, same ``purity``
    pipeline.  That is deliberate -- a routed capture must dedupe, cite and grep
    identically, or the provenance stops meaning anything.
    """
    target = _routed_target({"port": port})
    _check_routed_target(port, baudrate, target)

    # The app's collector always runs against a deadline, so one has to be sent
    # even when the caller only named a pattern. Falling back to the same value
    # the standalone collector uses keeps the two modes consistent.
    if duration_s is not None:
        window_s = duration_s
        deadline_stop = collector.STOP_DURATION
    elif until_timeout_s is not None:
        window_s = until_timeout_s
        deadline_stop = collector.STOP_UNTIL_TIMEOUT
    else:
        window_s = collector.DEFAULT_UNTIL_TIMEOUT_S
        deadline_stop = collector.STOP_UNTIL_TIMEOUT

    request_body: dict[str, Any] = {
        "port": port,
        "durationS": window_s,
        "untilPattern": until_pattern,
        "maxBytes": max_bytes,
    }
    result = _routed_post(_routed_session_path("agent-capture", target), request_body)

    raw = base64.b64decode(str(result.get("raw_base64") or ""))
    stopped_by = _routed_stop_reason(str(result.get("stopped_by") or ""), deadline_stop)
    state = result.get("state")

    error: str | None = None
    if state not in (None, "connected"):
        # The link dropped mid-window. The bytes collected before that are still
        # real, but the window is incomplete and the capture must say so.
        error = f"会话在采集期间结束（状态：{state}）"

    capture = CaptureStore().create_from_lines(
        decode_raw(raw),
        raw=raw,
        source=CaptureSource(
            kind="live",
            port=target.port or port,
            baudrate=target.baudrate or baudrate,
            # Named so this reading is a distinct event rather than "something
            # off ttyUSB0". The holder is not a guess: this endpoint is reached
            # only by the agent's MCP client, so the agent held the port.
            session_id=target.session_id,
            holder="agent",
        ),
        started_at=_parse_routed_time(result.get("started_at")),
        ended_at=_parse_routed_time(result.get("ended_at")),
        stopped_by=stopped_by,
        error=error,
    )

    digest = purity.build_digest(capture, level=level, focus=focus)
    payload = digest.to_dict()
    payload["session_id"] = target.session_id
    if error:
        payload["hint"] = (
            "采集窗口没有跑完：串口会话在期间结束。故障前的字节仍然有效，"
            "但这段日志是不完整的，不要当作完整窗口来分析。"
        )
    return json.dumps(payload, ensure_ascii=False, indent=2)


def _routed_stop_reason(reported: str, deadline_stop: str) -> str:
    """Translate the app's stop vocabulary into the collector's.

    Two of the app's reasons have no local counterpart and are passed through
    unchanged rather than flattened into a nearby one: ``quiet`` (the module
    fell silent before the deadline) is not the same claim as ``duration`` (the
    window ran out), and provenance that says otherwise is provenance that lies.
    """
    if reported == "until_pattern":
        return collector.STOP_UNTIL_PATTERN
    if reported == "max_bytes":
        return collector.STOP_MAX_BYTES
    if reported == "timeout":
        return deadline_stop
    if reported == "write_failed":
        return collector.STOP_ERROR
    return reported or collector.STOP_PORT_CLOSED


def _parse_routed_time(value: Any) -> datetime | None:
    """Parse the app's ISO-8601 timestamp, or None if it is missing or unusable."""
    if not value:
        return None
    try:
        return datetime.fromisoformat(str(value).replace("Z", "+00:00"))
    except ValueError:
        return None


def _tool_serial_capture(arguments: dict[str, Any]) -> str:
    if _routing is not None:
        port = _routed_port(arguments)
        baudrate = _routed_baudrate(arguments)
    else:
        port = _require(arguments, "port")
        baudrate = int(arguments.get("baudrate", 115200))
    duration_s = _opt_float(arguments, "duration_s")
    until_pattern = arguments.get("until_pattern") or None
    until_timeout_s = _opt_float(arguments, "until_timeout_s")
    max_bytes = _opt_int(arguments, "max_bytes")
    level = str(arguments.get("level") or purity.DEFAULT_LEVEL)
    focus = arguments.get("focus")

    if duration_s is None and not until_pattern and max_bytes is None:
        raise ToolError(
            "serial_capture needs a stop condition: pass duration_s, until_pattern or max_bytes."
        )

    if _routing is not None:
        return _routed_serial_capture(
            port=port,
            baudrate=baudrate,
            duration_s=duration_s,
            until_pattern=until_pattern,
            until_timeout_s=until_timeout_s,
            max_bytes=max_bytes,
            level=level,
            focus=focus,
        )

    engine = SerialEngine(_serial_config(port, baudrate, arguments))
    engine.open()
    try:
        result = collector.collect(
            engine,
            duration_s=duration_s,
            until_pattern=until_pattern,
            until_timeout_s=until_timeout_s,
            until_is_regex=bool(arguments.get("until_is_regex", False)),
            max_bytes=max_bytes,
        )
    except ValueError as exc:
        raise ToolError(str(exc)) from exc
    finally:
        engine.close()

    capture = CaptureStore().create_from_lines(
        result.lines,
        raw=result.raw,
        source=CaptureSource(kind="live", port=port, baudrate=baudrate),
        started_at=result.started_at,
        ended_at=result.ended_at,
        stopped_by=result.stopped_by,
        truncated=result.truncated,
        error=result.error,
    )

    digest = purity.build_digest(capture, level=level, focus=focus)
    payload = digest.to_dict()
    payload["read_errors"] = result.read_errors
    if result.read_failed:
        payload["hint"] = (
            "Collection aborted on a read error. The bytes captured before the failure are "
            "still valid, but the window is incomplete."
        )
    return json.dumps(payload, ensure_ascii=False, indent=2)


def _tool_session_info(arguments: dict[str, Any]) -> str:
    """Describe the selected or explicitly named live probeX session.

    Routed-only by design: there is no standalone equivalent, because without a
    desktop session there is nothing to describe. Called first, it tells an
    agent which port it is on and what state the link is in, so a later empty
    reading can be attributed to the module rather than to a dead link.
    """
    if _routing is None:
        raise ToolError(
            "session_info 只在会话路由模式下可用。当前 MCP 服务没有连接 probeX "
            "会话，请让用户在 probeX 中生成 attach 配置后重新启动。"
        )
    target = _routed_target(arguments)
    result = _routed_post(_routed_session_path("agent-session", target), {})
    payload = {
        "session_id": result.get("session_id") or target.session_id,
        "state": result.get("state"),
        "port": result.get("port"),
        "baudrate": result.get("baudrate"),
        "bytesize": result.get("bytesize"),
        "parity": result.get("parity"),
        "stopbits": result.get("stopbits"),
        "flow_control": result.get("flow_control"),
        "started_at": result.get("started_at"),
        "last_error": result.get("last_error") or "",
        "module_hint": result.get("module_hint") or "",
        "log_bytes": result.get("log_bytes", 0),
        "available_sessions": [
            {"port": item.port, "baudrate": item.baudrate}
            for item in (_routing.targets or (_default_routed_target(),))
        ],
    }
    return json.dumps(payload, ensure_ascii=False, indent=2)


def _tool_serial_read(arguments: dict[str, Any]) -> str:
    """Read the tail of the session log probeX has already collected.

    Unlike ``serial_capture`` this consumes nothing and waits for nothing: it
    reads the app's accumulated log, so an agent can catch up on output that
    arrived before it attached, or re-read a command's reply without sending
    the command again.
    """
    if _routing is None:
        raise ToolError(
            "serial_read 只在会话路由模式下可用：它读取的是 probeX 会话已经收集的日志。"
            "独立运行时请用 serial_capture 直接从串口采集。"
        )
    body: dict[str, Any] = {}
    target = _routed_target(arguments)
    tail_bytes = _opt_int(arguments, "tail_bytes")
    tail_lines = _opt_int(arguments, "tail_lines")
    if tail_bytes is not None:
        body["tailBytes"] = tail_bytes
    if tail_lines is not None:
        body["tailLines"] = tail_lines
    result = _routed_post(_routed_session_path("agent-session", target), body)

    payload = {
        "session_id": result.get("session_id") or target.session_id,
        "port": result.get("port"),
        "baudrate": result.get("baudrate"),
        "state": result.get("state"),
        "log_bytes": result.get("log_bytes", 0),
        "tail_bytes": result.get("tail_bytes", 0),
        "tail_lines": result.get("tail_lines", 0),
        "truncated": bool(result.get("truncated")),
        "tail": result.get("tail") or "",
    }
    if payload["state"] not in (None, "connected"):
        payload["hint"] = "会话当前不在 connected 状态；这段日志可能不是设备的最新输出。"
    return json.dumps(payload, ensure_ascii=False, indent=2)


def _tool_log_digest(arguments: dict[str, Any]) -> str:
    capture = _resolve_capture(arguments)
    digest = purity.build_digest(
        capture,
        level=str(arguments.get("level") or purity.DEFAULT_LEVEL),
        focus=arguments.get("focus"),
        since_line=_opt_int(arguments, "since_line"),
        until_line=_opt_int(arguments, "until_line"),
        context_lines=int(arguments.get("context_lines", purity.DEFAULT_CONTEXT_LINES)),
        max_events=int(arguments.get("max_events", purity.DEFAULT_MAX_EVENTS)),
    )
    return json.dumps(digest.to_dict(), ensure_ascii=False, indent=2)


def _tool_log_slice(arguments: dict[str, Any]) -> str:
    capture = _resolve_capture(arguments)
    body, stats = purity.slice_around(
        capture,
        pattern=arguments.get("pattern") or None,
        is_regex=bool(arguments.get("is_regex", False)),
        line_no=_opt_int(arguments, "line_no"),
        context=int(arguments.get("context", 5)),
        max_windows=int(arguments.get("max_windows", 10)),
    )
    return json.dumps(
        {
            "capture_id": capture.capture_id,
            "body": body,
            "stats": stats,
            "provenance": capture.provenance.to_dict(),
        },
        ensure_ascii=False,
        indent=2,
    )


def _tool_log_grep(arguments: dict[str, Any]) -> str:
    capture = _resolve_capture(arguments)
    hits, stats = purity.grep_lines(
        capture,
        _require(arguments, "pattern"),
        is_regex=bool(arguments.get("is_regex", False)),
        max_hits=int(arguments.get("max_hits", 100)),
    )
    return json.dumps(
        {
            "capture_id": capture.capture_id,
            "hits": hits,
            "stats": stats,
            "provenance": capture.provenance.to_dict(),
        },
        ensure_ascii=False,
        indent=2,
    )


def _tool_observe_run(arguments: dict[str, Any]) -> str:
    config = _load_observe_config(arguments)
    if arguments.get("port"):
        config.port = str(arguments["port"])
    if arguments.get("baudrate"):
        config.baudrate = int(arguments["baudrate"])
    if config.port.strip().lower() == "auto":
        ports = SerialEngine.list_available_ports()
        if not ports:
            raise ToolError("observe spec asked for port 'auto' but no serial ports were found")
        config.port = ports[0]["device"]

    duration_s = _opt_float(arguments, "duration_s") or config.capture_duration or 0.0
    if duration_s <= 0:
        raise ToolError(
            "observe_run needs a bounded window: pass duration_s, or set capture_duration "
            "in the observe spec. An unbounded run would hang the caller."
        )

    engine = SerialEngine(_serial_config(config.port, config.baudrate, arguments))
    engine.open()
    try:
        result = collector.collect(engine, duration_s=duration_s)
    finally:
        engine.close()

    capture = CaptureStore().create_from_lines(
        result.lines,
        raw=result.raw,
        source=CaptureSource(kind="live", port=config.port, baudrate=config.baudrate),
        started_at=result.started_at,
        ended_at=result.ended_at,
        stopped_by=result.stopped_by,
        truncated=result.truncated,
        error=result.error,
    )

    # Deliberately NOT capture.raw_path: ObserveEngine opens its full log in
    # write mode, which would truncate the ground-truth bytes the provenance
    # hash refers to. Sibling file inside the same capture directory instead.
    config.full_log = str(capture.directory / "observe.log")
    observer = ObserveEngine(config)
    observer.start()
    for line in result.lines:
        observer.on_line(LogRecord(timestamp=line.timestamp or result.ended_at, text=line.text))
    observer.stop()
    report = observer.generate_report()

    payload = report_to_dict(report)
    payload["capture_id"] = capture.capture_id
    payload["stopped_by"] = result.stopped_by
    payload["read_failed"] = result.read_failed
    payload["trust_warnings"] = capture.provenance.trust_warnings()
    return json.dumps(payload, ensure_ascii=False, indent=2)


def _tool_ssh_exec(arguments: dict[str, Any]) -> str:
    host = _require(arguments, "host")
    command = _require(arguments, "command")
    user = arguments.get("user") or os.environ.get("PROBEX_SSH_USER")
    password = arguments.get("password") or os.environ.get("PROBEX_SSH_PASSWORD")
    port = int(arguments.get("port") or int(os.environ.get("PROBEX_SSH_PORT", "22")))
    timeout = float(arguments.get("timeout", 10.0))
    key_file = arguments.get("key_file") or os.environ.get("PROBEX_SSH_KEY_FILE")

    result = SshEngine(
        target=RemoteTarget(protocol="ssh", host=host, port=port, username=user, timeout=timeout),
        password=password,
        key_filename=Path(key_file) if key_file else None,
    ).run(command)

    return json.dumps(
        {
            "command": result.command,
            "exit_code": result.exit_code,
            "stdout": result.stdout,
            "stderr": result.stderr,
        },
        ensure_ascii=False,
        indent=2,
    )


def _tool_scan_log(arguments: dict[str, Any]) -> str:
    log_file = Path(_require(arguments, "log_file"))
    events = FailureMatcher().scan_file(log_file)
    if not events:
        return "No known failure pattern matched."
    return json.dumps(
        [
            {
                "severity": event.severity,
                "name": event.name,
                "line": event.line_number,
                "text": event.line,
                "hint": event.hint,
            }
            for event in events
        ],
        ensure_ascii=False,
        indent=2,
    )


def _tool_skill_search(arguments: dict[str, Any]) -> str:
    query = _require(arguments, "query")
    root = arguments.get("root") or os.environ.get("PROBEX_SKILL_ROOT", "")
    limit = int(arguments.get("limit", 10))
    kb = SkillKnowledgeBase(root=Path(root)) if root else SkillKnowledgeBase.for_workspace()
    results = kb.search(query=query, limit=limit)
    if not results:
        return "No local knowledge result found."
    return json.dumps(
        [
            {"title": result.title, "path": str(result.path), "score": result.score, "snippet": result.snippet}
            for result in results
        ],
        ensure_ascii=False,
        indent=2,
    )


def _tool_usb_device_tree(arguments: dict[str, Any]) -> str:
    """The USB topology, or one node of it in full.

    Read-only, and that is a property of the feature rather than of this function: the
    tree is built from sysfs or the Windows PnP database, so nothing here opens a port,
    asserts DTR, or sends a byte to the module. An interface whose function cannot be
    told from its descriptors comes back as ``unknown`` with the evidence that was
    found, rather than as a guess.
    """

    node_id = str(arguments.get("node") or "").strip()
    if node_id:
        # One node is small, so descriptors are included rather than gated: the caller
        # asked about this node specifically, and the field tables are the answer.
        tree = collect_usb_tree()
        node = tree.find(node_id)
        if node is None:
            jump_offs = ", ".join(n.id for n in tree.tty_nodes())
            raise ToolError(
                f"未找到节点 {node_id}。可打开串口的节点有：{jump_offs or '（无）'}。"
                "不带 node 参数调用本工具可以拿到完整树和所有节点 id。"
            )
        return json.dumps(node.to_dict(), ensure_ascii=False, indent=2)

    include_descriptors = bool(arguments.get("descriptors", False))
    tree = collect_usb_tree(include_descriptors=include_descriptors)
    return json.dumps(
        tree.to_dict(include_descriptors=include_descriptors),
        ensure_ascii=False,
        indent=2,
    )


TOOL_HANDLERS: dict[str, Callable[[dict[str, Any]], str]] = {
    "serial_list_ports": _tool_serial_list_ports,
    "usb_device_tree": _tool_usb_device_tree,
    "serial_send": _tool_serial_send,
    "serial_capture": _tool_serial_capture,
    "session_info": _tool_session_info,
    "serial_read": _tool_serial_read,
    "log_digest": _tool_log_digest,
    "log_slice": _tool_log_slice,
    "log_grep": _tool_log_grep,
    "observe_run": _tool_observe_run,
    "ssh_exec": _tool_ssh_exec,
    "scan_log": _tool_scan_log,
    "skill_search": _tool_skill_search,
}


TOOL_DEFINITIONS: list[dict[str, Any]] = [
    {
        "name": "serial_list_ports",
        "description": "List serial ports available on this machine. Use this to discover the module's debug UART before sending AT commands.",
        "inputSchema": {"type": "object", "properties": {}},
    },
    {
        "name": "usb_device_tree",
        "description": (
            "The machine's USB topology: host controllers, hubs, ports, devices and interfaces, "
            "with each serial interface's role (AT port, diag port, data channel...) and the "
            "evidence behind that label. Use it to decide which tty to talk to before sending "
            "anything. Read-only: it never opens a port or probes the device. "
            "A role carries role_confidence (high/medium/low) and role_basis (the reasons) -- "
            "quote the basis when you tell the user what a port is, and do not treat a low "
            "confidence label as an established fact. Without 'node' it returns the whole tree "
            "(descriptors omitted unless 'descriptors' is true); with 'node' it returns that one "
            "node including its descriptor field tables. Ports with a tty are the jump-off points."
        ),
        "inputSchema": {
            "type": "object",
            "properties": {
                "node": {
                    "type": "string",
                    "description": (
                        "A node id from an earlier call: 3-4.2 for a device, 3-4.2:1.2 for one of "
                        "its interfaces, usb1-port1 for a port. Omit for the whole tree."
                    ),
                },
                "descriptors": {
                    "type": "boolean",
                    "default": False,
                    "description": (
                        "Include the parsed descriptor field tables for every node. Large; leave "
                        "false and use 'node' to inspect one node instead."
                    ),
                },
            },
        },
    },
    {
        "name": "serial_send",
        "description": (
            "Open a serial port, send one line (e.g. an AT command), optionally wait and return "
            "the response, then close the port. DTR/RTS are held low by default to avoid resetting "
            "the module."
        ),
        "inputSchema": {
            "type": "object",
            "properties": {
                "port": {"type": "string", "description": "Serial port, e.g. COM3 or /dev/ttyUSB0"},
                "text": {"type": "string", "description": "Text/AT command to send"},
                "baudrate": {"type": "integer", "default": 115200},
                "line_ending": {
                    "type": "string",
                    "enum": ["none", "cr", "lf", "crlf"],
                    "default": "crlf",
                },
                "read_response": {"type": "boolean", "default": True},
                "response_timeout": {"type": "number", "default": 2.0},
                "hex": {"type": "boolean", "default": False},
            },
            "required": ["port", "text"],
        },
    },
    {
        "name": "serial_capture",
        "description": (
            "Record the module's serial output for a bounded window and return a purified "
            "digest plus a capture_id. This is the primary way to get log evidence. "
            "Repeated lines are folded (text kept, count recorded), time gaps are marked "
            "inline, and the result carries provenance including raw_sha256 and "
            "trust_warnings -- read those before concluding anything from the log. "
            "Pass duration_s, until_pattern or max_bytes; without one of them the call is refused."
        ),
        "inputSchema": {
            "type": "object",
            "properties": {
                "port": {"type": "string", "description": "Serial port, e.g. /dev/ttyUSB0"},
                "baudrate": {"type": "integer", "default": 115200},
                "duration_s": {"type": "number", "description": "Record for this many seconds"},
                "until_pattern": {
                    "type": "string",
                    "description": "Stop as soon as a line matches this (e.g. 'login:')",
                },
                "until_is_regex": {"type": "boolean", "default": False},
                "until_timeout_s": {
                    "type": "number",
                    "description": "Give up waiting for until_pattern after this long (default 30s)",
                },
                "max_bytes": {"type": "integer", "description": "Stop after this many bytes"},
                "level": {
                    "type": "string",
                    "enum": list(purity.LEVELS),
                    "default": purity.DEFAULT_LEVEL,
                    "description": "L1 full, L2 folded (default), L3 event windows, L4 events only",
                },
                "focus": {
                    "type": "array",
                    "description": "Extra patterns to treat as events",
                    "items": {
                        "type": "object",
                        "properties": {
                            "name": {"type": "string"},
                            "pattern": {"type": "string"},
                            "is_regex": {"type": "boolean", "default": False},
                            "severity": {"type": "string"},
                        },
                        "required": ["name", "pattern"],
                    },
                },
                "dtr": {"type": "boolean", "default": False},
                "rts": {"type": "boolean", "default": False},
            },
            "required": ["port"],
        },
    },
    {
        "name": "session_info",
        "description": (
            "Describe the current or explicitly named live probeX session: port, baud rate, "
            "framing, connection state, when it started, and how many log bytes have been "
            "collected. Call this first to orient yourself; it is read-only and never touches "
            "the port. Only available when the server was started with --session-endpoint."
        ),
        "inputSchema": {
            "type": "object",
            "properties": {
                "port": {
                    "type": "string",
                    "description": "Optional. Omit for probeX's currently selected session; name another already-open port to select it.",
                },
            },
        },
    },
    {
        "name": "serial_read",
        "description": (
            "Read the tail of the log probeX has already collected for this session. Unlike "
            "serial_capture this waits for nothing and consumes nothing -- it is how you catch "
            "up on output that arrived before you attached, or re-read a reply without sending "
            "the command again. 'truncated' says whether earlier bytes were left out. "
            "Only available when the server was started with --session-endpoint."
        ),
        "inputSchema": {
            "type": "object",
            "properties": {
                "port": {
                    "type": "string",
                    "description": "Optional. Omit for the currently selected session; name another already-open probeX port to select it.",
                },
                "tail_bytes": {
                    "type": "integer",
                    "default": 16384,
                    "description": "How many trailing bytes to return (256..1048576)",
                },
                "tail_lines": {
                    "type": "integer",
                    "default": 0,
                    "description": "Return only the last N lines (1..5000); 0 means no line limit",
                },
            },
        },
    },
    {
        "name": "log_digest",
        "description": (
            "Summarise an existing capture without re-reading the port. Accepts a capture_id "
            "from serial_capture or observe_run, or a plain log file path (which is imported "
            "and content-addressed, so importing the same file twice is free). "
            "Levels are nested: L1 everything, L2 folded, L3 event windows, L4 events only. "
            "Start at L4 and step down only if the events are not enough."
        ),
        "inputSchema": {
            "type": "object",
            "properties": {
                "capture": {"type": "string", "description": "Capture id or log file path"},
                "level": {"type": "string", "enum": list(purity.LEVELS), "default": purity.DEFAULT_LEVEL},
                "focus": {
                    "type": "array",
                    "items": {
                        "type": "object",
                        "properties": {
                            "name": {"type": "string"},
                            "pattern": {"type": "string"},
                            "is_regex": {"type": "boolean", "default": False},
                            "severity": {"type": "string"},
                        },
                        "required": ["name", "pattern"],
                    },
                },
                "since_line": {"type": "integer"},
                "until_line": {"type": "integer"},
                "context_lines": {"type": "integer", "default": purity.DEFAULT_CONTEXT_LINES},
                "max_events": {"type": "integer", "default": purity.DEFAULT_MAX_EVENTS},
            },
            "required": ["capture"],
        },
    },
    {
        "name": "log_slice",
        "description": (
            "Return the exact lines around a pattern match or line number. Use this instead of "
            "pulling a whole capture into context once a digest has told you roughly where to "
            "look. Use the line numbers reported by log_digest or log_grep as the anchor."
        ),
        "inputSchema": {
            "type": "object",
            "properties": {
                "capture": {"type": "string"},
                "pattern": {"type": "string"},
                "is_regex": {"type": "boolean", "default": False},
                "line_no": {"type": "integer"},
                "context": {"type": "integer", "default": 5, "description": "Lines either side"},
                "max_windows": {"type": "integer", "default": 10},
            },
            "required": ["capture"],
        },
    },
    {
        "name": "log_grep",
        "description": (
            "Find matching lines in a capture and return them with line numbers only, no "
            "surrounding body. Cheapest way to count and locate occurrences."
        ),
        "inputSchema": {
            "type": "object",
            "properties": {
                "capture": {"type": "string"},
                "pattern": {"type": "string"},
                "is_regex": {"type": "boolean", "default": False},
                "max_hits": {"type": "integer", "default": 100},
            },
            "required": ["capture", "pattern"],
        },
    },
    {
        "name": "observe_run",
        "description": (
            "Run an assertion pass against live serial output and return a PASS/FAIL verdict "
            "with evidence. This is the objective oracle for the debugging loop: after applying "
            "a fix, re-run the same spec to check the fix actually landed. The spec follows the "
            "observe.yaml schema and can be passed inline via 'spec' or as a file via "
            "'config_path'. Needs a bounded window (duration_s or capture_duration)."
        ),
        "inputSchema": {
            "type": "object",
            "properties": {
                "config_path": {"type": "string", "description": "Path to an observe.yaml"},
                "spec": {
                    "type": "object",
                    "description": "Inline observe spec: session, port, baudrate, capture_duration, watch[], expect[], absence[], verify_script",
                },
                "port": {"type": "string", "description": "Override the spec's port"},
                "baudrate": {"type": "integer"},
                "duration_s": {"type": "number", "description": "Override the capture window"},
                "dtr": {"type": "boolean", "default": False},
                "rts": {"type": "boolean", "default": False},
            },
        },
    },
    {
        "name": "ssh_exec",
        "description": (
            "Run a one-shot command on a remote Linux host (e.g. the SDK build server) over SSH "
            "and return stdout/stderr/exit code."
        ),
        "inputSchema": {
            "type": "object",
            "properties": {
                "host": {"type": "string", "description": "SSH server hostname or IP"},
                "command": {"type": "string", "description": "Remote command to execute"},
                "user": {"type": "string", "description": "SSH username"},
                "password": {"type": "string", "description": "SSH password"},
                "port": {"type": "integer", "default": 22},
                "key_file": {"type": "string", "description": "Private key path"},
                "timeout": {"type": "number", "default": 10.0},
            },
            "required": ["host", "command"],
        },
    },
    {
        "name": "scan_log",
        "description": (
            "Scan a serial log file for built-in failure patterns (kernel panic, OOM, modem crash, "
            "network registration failure, AT timeout, etc.)."
        ),
        "inputSchema": {
            "type": "object",
            "properties": {
                "log_file": {"type": "string", "description": "Path to the serial log file"},
            },
            "required": ["log_file"],
        },
    },
    {
        "name": "skill_search",
        "description": (
            "Search the local knowledge corpus (SDK API docs, FAQ, AT error codes and command presets) "
            "for relevant Markdown docs. Defaults to the workspace knowledge/ and commands/ directories. "
            "Returns matching docs with title, path and snippet."
        ),
        "inputSchema": {
            "type": "object",
            "properties": {
                "query": {"type": "string", "description": "Keyword to search"},
                "root": {"type": "string", "description": "Search only this directory instead of the workspace corpus"},
                "limit": {"type": "integer", "default": 10},
            },
            "required": ["query"],
        },
    },
]


# ---------------------------------------------------------------------------
# Helpers
# ---------------------------------------------------------------------------


def _require(arguments: dict[str, Any], key: str) -> str:
    value = arguments.get(key)
    if value is None or str(value).strip() == "":
        raise ToolError(f"Missing required argument: {key}")
    return str(value)


def _opt_float(arguments: dict[str, Any], key: str) -> float | None:
    value = arguments.get(key)
    if value is None or value == "":
        return None
    try:
        return float(value)
    except (TypeError, ValueError) as exc:
        raise ToolError(f"Argument {key!r} must be a number, got {value!r}") from exc


def _opt_int(arguments: dict[str, Any], key: str) -> int | None:
    value = _opt_float(arguments, key)
    return None if value is None else int(value)


def _serial_config(port: str, baudrate: int, arguments: dict[str, Any]) -> SerialConfig:
    """Build a serial config, defaulting DTR/RTS low.

    Holding DTR/RTS low by default is deliberate: on an embedded Linux module's
    debug UART a level change resets the module, which would silently destroy
    the very boot sequence the caller is trying to capture.
    """
    return SerialConfig(
        port=port,
        baudrate=baudrate,
        timeout=float(arguments.get("read_timeout", 0.2)),
        dtr=arguments.get("dtr", False),
        rts=arguments.get("rts", False),
    )


def _resolve_capture(arguments: dict[str, Any]) -> Any:
    """Resolve ``capture`` from either a capture id or a log file path."""
    reference = arguments.get("capture") or arguments.get("capture_id") or arguments.get("path")
    if not reference:
        raise ToolError("Missing required argument: capture (a capture id or a log file path)")
    try:
        return CaptureStore().resolve(str(reference))
    except CaptureNotFound as exc:
        raise ToolError(str(exc)) from exc


def _load_observe_config(arguments: dict[str, Any]) -> ObserveConfig:
    """Accept an observe spec either as a file path or inline from the caller."""
    spec = arguments.get("spec")
    if spec is not None:
        if not isinstance(spec, dict):
            raise ToolError("'spec' must be an object matching the observe.yaml schema")
        try:
            return parse_observe_dict(spec)
        except ValueError as exc:
            raise ToolError(f"observe spec error: {exc}") from exc

    path = arguments.get("config_path")
    if not path:
        raise ToolError("Provide either 'config_path' or an inline 'spec'")
    config_path = Path(str(path))
    try:
        return parse_observe_config(config_path)
    except ValueError as exc:
        raise ToolError(f"observe config error: {exc}") from exc


def call_tool(name: str, arguments: dict[str, Any]) -> str:
    """Execute a tool by name and return its text result. Raises ToolError on unknown tool."""
    handler = TOOL_HANDLERS.get(name)
    if handler is None:
        raise ToolError(f"Unknown tool: {name}")
    return handler(arguments or {})


#: Tools whose ``port`` argument selects only among sessions already open in probeX.
_ROUTED_PORT_OPTIONAL = ("serial_send", "serial_capture")
_ROUTED_HIDDEN = ("serial_list_ports", "usb_device_tree")

#: Tools that only make sense against a live probeX session. Listing them when
#: standalone would advertise a capability every call then refuses, which is
#: worse than not listing it at all.
_ROUTED_ONLY = ("session_info", "serial_read")


def tool_definitions() -> list[dict[str, Any]]:
    """The tool schemas for the active mode.

    Under routing the port is not the caller's to pick, so the schema stops
    saying it is.  An agent that reads ``required: ["port", "text"]`` will go
    looking for a port to name -- which is exactly the behaviour this mode
    exists to prevent -- and then get refused for naming the one it found.

    The port argument is kept, not dropped: it still has to match, and a
    mismatch is a mistake worth reporting rather than silently redirecting.
    """
    if _routing is None:
        return [tool for tool in TOOL_DEFINITIONS if tool.get("name") not in _ROUTED_ONLY]
    routing = _routing
    targets = routing.targets or (_default_routed_target(),)
    target_ports = [target.port for target in targets if target.port]
    current_port = _default_routed_target().port
    current_session = (
        f"the currently selected session ({current_port})"
        if current_port
        else "the currently selected session"
    )
    available_ports = ", ".join(target_ports) or "the selected session"
    definitions: list[dict[str, Any]] = []
    for tool in TOOL_DEFINITIONS:
        if tool.get("name") in _ROUTED_HIDDEN:
            continue
        if tool.get("name") in ("session_info", "serial_read"):
            routed = copy.deepcopy(tool)
            routed["description"] = (
                f"{tool['description']} Open probeX ports available to this attachment: "
                f"{available_ports}. Omit port to use {current_session}; name another listed port "
                "to select that session."
            )
            definitions.append(routed)
            continue
        if tool.get("name") not in _ROUTED_PORT_OPTIONAL:
            definitions.append(tool)
            continue
        routed = copy.deepcopy(tool)
        schema = routed["inputSchema"]
        schema["required"] = [key for key in schema.get("required", []) if key != "port"]
        schema["properties"]["baudrate"] = {
            "type": "integer",
            "description": "Optional exact baud-rate assertion; omit to use probeX's existing session settings.",
        }
        if routed["name"] == "serial_send":
            routed["description"] = (
                f"Send a command through a probeX session already open on one of these ports: "
                f"{available_ports}. Omit port to use {current_session}; specify another listed "
                "port to select it. This does not open or close ports. Call session_info first."
            )
        else:
            routed["description"] = (
                f"Capture output from a probeX session already open on one of these ports: "
                f"{available_ports}. Omit port to use {current_session}; specify another listed "
                "port to select it. This does not open the port. Call session_info first."
            )
        schema["properties"]["port"] = {
            "type": "string",
            "description": (
                f"Optional target port. Omit to use {current_session}; otherwise choose one of "
                f"the already-open probeX ports: {available_ports}. Other ports are refused."
            ),
        }
        definitions.append(routed)
    return definitions


# ---------------------------------------------------------------------------
# JSON-RPC dispatch
# ---------------------------------------------------------------------------


def handle_request(request: dict[str, Any]) -> dict[str, Any] | None:
    """Dispatch one JSON-RPC request. Returns a response dict, or None for notifications."""
    method = request.get("method", "")
    params = request.get("params") or {}
    if not isinstance(params, dict):
        params = {}
    request_id = request.get("id")
    is_notification = "id" not in request

    if method == "initialize":
        return _jsonrpc_result(
            request_id,
            {
                "protocolVersion": PROTOCOL_VERSION,
                "capabilities": {"tools": {}},
                "serverInfo": {"name": SERVER_NAME, "version": SERVER_VERSION},
            },
        )
    if method == "notifications/initialized":
        return None
    if method == "ping":
        return _jsonrpc_result(request_id, {})
    if method == "tools/list":
        return _jsonrpc_result(request_id, {"tools": tool_definitions()})
    if method == "tools/call":
        name = params.get("name", "")
        arguments = params.get("arguments") or {}
        if not isinstance(arguments, dict):
            arguments = {}
        try:
            text = call_tool(name, arguments)
        except ToolError as exc:
            return _jsonrpc_result(
                request_id,
                {"content": [{"type": "text", "text": str(exc)}], "isError": True},
            )
        except Exception as exc:  # noqa: BLE001 - surface any engine error to the caller
            return _jsonrpc_result(
                request_id,
                {"content": [{"type": "text", "text": f"{type(exc).__name__}: {exc}"}], "isError": True},
            )
        return _jsonrpc_result(
            request_id,
            {"content": [{"type": "text", "text": text}], "isError": False},
        )

    if is_notification:
        return None
    return _jsonrpc_error(request_id, -32601, f"Method not found: {method}")


def _jsonrpc_result(request_id: Any, result: Any) -> dict[str, Any]:
    return {"jsonrpc": JSONRPC_VERSION, "id": request_id, "result": result}


def _jsonrpc_error(request_id: Any, code: int, message: str) -> dict[str, Any]:
    return {"jsonrpc": JSONRPC_VERSION, "id": request_id, "error": {"code": code, "message": message}}


# ---------------------------------------------------------------------------
# stdio transport
# ---------------------------------------------------------------------------


def run_stdio() -> None:
    """Read line-delimited JSON-RPC requests from stdin and write responses to stdout."""
    for line in sys.stdin:
        line = line.strip()
        if not line:
            continue
        try:
            request = json.loads(line)
        except json.JSONDecodeError:
            continue
        if not isinstance(request, dict):
            continue
        try:
            response = handle_request(request)
        except Exception as exc:  # noqa: BLE001 - keep the server alive on unexpected errors
            response = _jsonrpc_error(request.get("id"), -32603, f"Internal error: {exc}")
        if response is not None:
            sys.stdout.write(json.dumps(response, ensure_ascii=False) + "\n")
            sys.stdout.flush()


def build_arg_parser() -> argparse.ArgumentParser:
    parser = argparse.ArgumentParser(
        prog="probex mcp",
        description=(
            "Serve the probeX tools over MCP on stdio. With no options the tools open "
            "serial ports themselves; with --session-endpoint they drive serial sessions "
            "the probeX desktop app already holds, so the app can show every command."
        ),
    )
    parser.add_argument(
        "--session-endpoint",
        default=os.environ.get("PROBEX_SESSION_ENDPOINT", ""),
        help="Base URL of the probeX desktop app, e.g. http://127.0.0.1:38471",
    )
    parser.add_argument(
        "--session-id",
        default=os.environ.get("PROBEX_SESSION_ID", ""),
        help="Session id to drive. Required together with --session-endpoint.",
    )
    parser.add_argument("--agent-id", default=os.environ.get("PROBEX_AGENT_ID", ""))
    parser.add_argument(
        "--session-port",
        default=os.environ.get("PROBEX_SESSION_PORT", ""),
        help="The port this session holds; requests naming another are refused.",
    )
    parser.add_argument(
        "--session-baud",
        default=os.environ.get("PROBEX_SESSION_BAUD", ""),
        help="The session's baud rate; requests naming another are refused.",
    )
    parser.add_argument(
        "--session-targets",
        default=os.environ.get("PROBEX_SESSION_TARGETS", ""),
        help="JSON list of additional already-open probeX sessions this attachment may select.",
    )
    parser.add_argument(
        "--timeout",
        type=float,
        default=float(os.environ.get("PROBEX_SESSION_TIMEOUT", "300")),
        help="Seconds to wait for the desktop app before giving up (default 300).",
    )
    # The token is read from the environment only. An argument would be visible
    # to every other user on the machine through `ps`.
    parser.add_argument(
        "--token-env",
        default="PROBEX_SESSION_TOKEN",
        help="Environment variable holding the API token (default PROBEX_SESSION_TOKEN).",
    )
    return parser


def main(argv: list[str] | None = None) -> None:
    """Entry point for the ``probex-mcp`` console script and ``probex mcp``."""
    args = build_arg_parser().parse_args(argv)

    if args.session_endpoint:
        if not args.session_id:
            raise SystemExit("--session-endpoint requires --session-id")
        targets = _parse_session_targets(args.session_targets)
        default_target = SessionTarget(
            session_id=str(args.session_id),
            port=str(args.session_port or ""),
            baudrate=int(args.session_baud) if str(args.session_baud or "").strip() else None,
        )
        if targets and not any(target.session_id == default_target.session_id for target in targets):
            raise SystemExit("--session-targets must include --session-id")
        if not targets:
            targets = (default_target,)
        configure_session_routing(
            SessionRouting(
                endpoint=str(args.session_endpoint),
                session_id=str(args.session_id),
                token=os.environ.get(args.token_env, ""),
                agent_id=str(args.agent_id or ""),
                port=default_target.port,
                baudrate=default_target.baudrate,
                timeout_s=float(args.timeout),
                targets=targets,
            )
        )
    elif args.session_id or args.agent_id or args.session_targets:
        raise SystemExit("--session-id/--agent-id/--session-targets are only meaningful with --session-endpoint")
    run_stdio()


def _parse_session_targets(value: str) -> tuple[SessionTarget, ...]:
    if not value:
        return ()
    try:
        parsed = json.loads(value)
    except json.JSONDecodeError as exc:
        raise SystemExit("--session-targets must be valid JSON") from exc
    if not isinstance(parsed, list):
        raise SystemExit("--session-targets must be a JSON list")

    targets: list[SessionTarget] = []
    seen_ids: set[str] = set()
    for item in parsed:
        if not isinstance(item, dict):
            raise SystemExit("--session-targets entries must be objects")
        session_id = str(item.get("session_id") or "").strip()
        port = str(item.get("port") or "").strip()
        if not session_id or not port:
            raise SystemExit("--session-targets entries need session_id and port")
        if session_id in seen_ids:
            raise SystemExit(f"--session-targets contains duplicate session_id: {session_id}")
        seen_ids.add(session_id)
        raw_baudrate = item.get("baudrate")
        try:
            baudrate = int(raw_baudrate) if raw_baudrate not in (None, "") else None
        except (TypeError, ValueError) as exc:
            raise SystemExit(f"--session-targets has invalid baudrate for {port}") from exc
        targets.append(SessionTarget(session_id=session_id, port=port, baudrate=baudrate))
    return tuple(targets)


if __name__ == "__main__":
    main()

"""Bounded serial collection.

``SerialEngine.iter_records`` is an unbounded generator: it yields only when
bytes arrive.  A capture loop built on it can therefore never notice that time
has passed while the module is silent -- the ``duration`` check sits *inside*
the loop body and never runs.  On a wedged module that means hanging forever,
which is the worst possible failure mode for something an agent calls
unattended.

This module polls instead, so every stop condition is evaluated on every tick
regardless of whether data arrived.  It also refuses to run without a stop
condition, and it keeps read failures distinct from silence: an empty result
must never be indistinguishable from a broken one.
"""

from __future__ import annotations

import re
import time
from dataclasses import dataclass, field
from datetime import datetime

import serial

from .capture_store import RawLine, decode_raw
from .serial_engine import SerialEngine

DEFAULT_CHUNK_SIZE = 4096
DEFAULT_UNTIL_TIMEOUT_S = 30.0

#: Stop conditions, in the order they are reported.
STOP_DURATION = "duration"
STOP_UNTIL_PATTERN = "until_pattern"
STOP_UNTIL_TIMEOUT = "until_timeout"
STOP_MAX_BYTES = "max_bytes"
STOP_ERROR = "error"
STOP_PORT_CLOSED = "port_closed"


@dataclass
class CollectResult:
    """Everything a capture produced, including how it went wrong."""

    raw: bytes = b""
    lines: list[RawLine] = field(default_factory=list)
    stopped_by: str = STOP_PORT_CLOSED
    truncated: bool = False
    error: str | None = None
    read_errors: int = 0
    started_at: datetime | None = None
    ended_at: datetime | None = None

    @property
    def duration_s(self) -> float:
        if self.started_at is None or self.ended_at is None:
            return 0.0
        return max(0.0, (self.ended_at - self.started_at).total_seconds())

    @property
    def read_failed(self) -> bool:
        """True when the port failed mid-capture rather than simply falling quiet."""
        return self.error is not None


def collect(
    engine: SerialEngine,
    *,
    duration_s: float | None = None,
    until_pattern: str | None = None,
    until_timeout_s: float | None = None,
    until_is_regex: bool = False,
    max_bytes: int | None = None,
    chunk_size: int = DEFAULT_CHUNK_SIZE,
) -> CollectResult:
    """Read from an open engine until one of the stop conditions fires.

    At least one of ``duration_s``, ``until_pattern`` or ``max_bytes`` is
    required.  A capture with no stop condition would run until the process is
    killed, and this tool is meant to be called unattended.
    """
    if duration_s is None and until_pattern is None and max_bytes is None:
        raise ValueError(
            "A capture needs at least one stop condition: duration_s, until_pattern or max_bytes."
        )

    until_re = None
    if until_pattern:
        try:
            until_re = re.compile(until_pattern, re.IGNORECASE if until_is_regex else 0)
        except re.error as exc:
            raise ValueError(f"until_pattern {until_pattern!r} is not valid regex: {exc}") from exc
        if not until_is_regex:
            until_re = re.compile(re.escape(until_pattern), re.IGNORECASE)

    result = CollectResult(started_at=datetime.now())
    start = time.monotonic()
    duration_deadline = start + duration_s if duration_s is not None else None
    # An until_pattern that never appears must still give up, otherwise a
    # pattern typo turns into an unattended hang.
    until_deadline = None
    if until_re is not None:
        budget = until_timeout_s if until_timeout_s is not None else duration_s
        until_deadline = start + (budget if budget is not None else DEFAULT_UNTIL_TIMEOUT_S)

    raw_parts: list[bytes] = []
    buffer = b""
    total = 0
    line_no = 0

    def emit(chunk: bytes) -> None:
        nonlocal line_no
        # Goes through the same splitter as file import so that a live capture
        # and an imported log of the same bytes yield identical lines -- e.g.
        # both drop the \r of a CRLF pair. Two definitions of "a line" would
        # make log_grep answers depend on how the bytes arrived.
        for raw_line in decode_raw(chunk):
            line_no += 1
            result.lines.append(
                RawLine(
                    line_no=line_no,
                    text=raw_line.text,
                    timestamp=datetime.now(),
                    raw_bytes=raw_line.raw_bytes,
                )
            )

    try:
        while True:
            now = time.monotonic()

            if duration_deadline is not None and now >= duration_deadline:
                result.stopped_by = STOP_DURATION
                break
            if until_deadline is not None and now >= until_deadline:
                result.stopped_by = STOP_UNTIL_TIMEOUT
                result.truncated = True
                break

            try:
                chunk = engine.read_bytes(chunk_size)
            except (serial.SerialException, OSError, RuntimeError) as exc:
                result.read_errors += 1
                result.error = f"{type(exc).__name__}: {exc}"
                result.stopped_by = STOP_ERROR
                break

            if not engine.is_open:
                result.stopped_by = STOP_PORT_CLOSED
                break

            if not chunk:
                continue

            raw_parts.append(chunk)
            total += len(chunk)
            buffer += chunk

            matched = False
            while True:
                index = buffer.find(b"\n")
                if index < 0:
                    break
                emit(buffer[:index])
                buffer = buffer[index + 1 :]
                if until_re is not None and until_re.search(result.lines[-1].text):
                    matched = True
                    break

            if matched:
                result.stopped_by = STOP_UNTIL_PATTERN
                break
            if max_bytes is not None and total >= max_bytes:
                result.stopped_by = STOP_MAX_BYTES
                result.truncated = True
                break
    finally:
        # A partial line at the end is still real output from the module.
        if buffer:
            emit(buffer)
        result.raw = b"".join(raw_parts)
        result.ended_at = datetime.now()

    return result


def read_for(
    engine: SerialEngine,
    seconds: float,
    *,
    chunk_size: int = DEFAULT_CHUNK_SIZE,
) -> CollectResult:
    """Read for a fixed window, tolerating a read error without losing data.

    Used by one-shot commands that expect a response.  ``read_failed`` tells
    the caller the difference between "the module said nothing" and "we could
    not read it", which the previous implementation collapsed into one value.
    """
    return collect(engine, duration_s=max(0.0, seconds), chunk_size=chunk_size)

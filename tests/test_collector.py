"""Tests for bounded serial collection.

These run against a fake engine on purpose: the behaviours that matter here --
stopping on a silent port, telling a read error apart from silence, flushing a
partial line -- are exactly the ones that are painful to reproduce with real
hardware and were previously wrong.
"""

from __future__ import annotations

import time

import serial

from src import collector


class FakeEngine:
    """Replays queued chunks, then goes quiet (or starts failing)."""

    def __init__(
        self,
        chunks: list[bytes] | None = None,
        *,
        failure: Exception | None = None,
        poll_interval: float = 0.002,
        fail_after: int | None = None,
    ) -> None:
        self._chunks = list(chunks or [])
        self._failure = failure
        self._poll_interval = poll_interval
        self._fail_after = fail_after
        self._reads = 0
        self.is_open = True

    def read_bytes(self, size: int) -> bytes:
        self._reads += 1
        time.sleep(self._poll_interval)
        if self._fail_after is not None and self._reads > self._fail_after:
            raise serial.SerialException("device disconnected")
        if self._failure is not None and not self._chunks:
            raise self._failure
        if self._chunks:
            return self._chunks.pop(0)
        return b""


# ---------------------------------------------------------------------------
# Stop conditions
# ---------------------------------------------------------------------------


def test_collect_refuses_to_run_without_a_stop_condition() -> None:
    """An unattended caller with no stop condition would hang until killed."""
    engine = FakeEngine()

    try:
        collector.collect(engine)
    except ValueError as exc:
        assert "stop condition" in str(exc)
    else:  # pragma: no cover - the assertion above must fire
        raise AssertionError("collect() should have refused")


def test_collect_stops_on_duration_even_while_the_port_is_silent() -> None:
    engine = FakeEngine(chunks=[b"hello\n"])

    started = time.monotonic()
    result = collector.collect(engine, duration_s=0.05)
    elapsed = time.monotonic() - started

    assert result.stopped_by == collector.STOP_DURATION
    assert elapsed < 2.0, "a silent port must not block until data arrives"
    assert [line.text for line in result.lines] == ["hello"]


def test_collect_stops_at_the_until_pattern() -> None:
    engine = FakeEngine(chunks=[b"booting\n", b"login: \n", b"never read\n"])

    result = collector.collect(engine, until_pattern="login:", duration_s=5.0)

    assert result.stopped_by == collector.STOP_UNTIL_PATTERN
    assert [line.text for line in result.lines] == ["booting", "login: "]


def test_collect_gives_up_when_the_until_pattern_never_appears() -> None:
    """A typo in a pattern must not turn into an unattended hang."""
    engine = FakeEngine(chunks=[b"nothing interesting\n"])

    result = collector.collect(engine, until_pattern="never-printed", until_timeout_s=0.05)

    assert result.stopped_by == collector.STOP_UNTIL_TIMEOUT
    assert result.truncated is True


def test_collect_stops_at_max_bytes() -> None:
    engine = FakeEngine(chunks=[b"a" * 40 + b"\n", b"b" * 40 + b"\n"])

    result = collector.collect(engine, max_bytes=45, duration_s=5.0)

    assert result.stopped_by == collector.STOP_MAX_BYTES
    assert result.truncated is True
    assert len(result.raw) == 82


# ---------------------------------------------------------------------------
# Failure vs silence
# ---------------------------------------------------------------------------


def test_a_read_error_is_not_reported_as_an_empty_capture() -> None:
    engine = FakeEngine(chunks=[b"partial\n"], failure=serial.SerialException("boom"))

    result = collector.collect(engine, duration_s=0.05)

    assert result.stopped_by == collector.STOP_ERROR
    assert result.read_failed is True
    assert result.error is not None
    assert "boom" in result.error


def test_a_read_error_keeps_the_bytes_collected_before_it() -> None:
    engine = FakeEngine(chunks=[b"first\n", b"second\n"], failure=serial.SerialException("boom"))

    result = collector.collect(engine, duration_s=5.0)

    assert [line.text for line in result.lines] == ["first", "second"]
    assert result.raw == b"first\nsecond\n"
    assert result.read_failed is True


def test_a_silent_port_is_not_reported_as_a_read_failure() -> None:
    result = collector.collect(FakeEngine(), duration_s=0.02)

    assert result.read_failed is False
    assert result.error is None
    assert result.lines == []


# ---------------------------------------------------------------------------
# Line assembly
# ---------------------------------------------------------------------------


def test_lines_are_reassembled_across_chunk_boundaries() -> None:
    engine = FakeEngine(chunks=[b"fir", b"st li", b"ne\nsec", b"ond line\n"])

    result = collector.collect(engine, duration_s=0.05)

    assert [line.text for line in result.lines] == ["first line", "second line"]


def test_a_partial_final_line_is_kept() -> None:
    """A module cut off mid-line still emitted those bytes."""
    engine = FakeEngine(chunks=[b"complete\n", b"cut off here"])

    result = collector.collect(engine, duration_s=0.05)

    assert [line.text for line in result.lines] == ["complete", "cut off here"]


def test_lines_are_numbered_from_one_with_byte_counts() -> None:
    engine = FakeEngine(chunks=[b"alpha\nbeta\n"])

    result = collector.collect(engine, duration_s=0.05)

    assert [line.line_no for line in result.lines] == [1, 2]
    assert [line.raw_bytes for line in result.lines] == [5, 4]


def test_carriage_returns_are_trimmed_from_line_text() -> None:
    engine = FakeEngine(chunks=[b"crlf line\r\n"])

    result = collector.collect(engine, duration_s=0.05)

    assert [line.text for line in result.lines] == ["crlf line"]


# ---------------------------------------------------------------------------
# read_for
# ---------------------------------------------------------------------------


def test_read_for_reports_a_failure_rather_than_an_empty_response() -> None:
    engine = FakeEngine(failure=serial.SerialException("gone"))

    result = collector.read_for(engine, 0.02)

    assert result.read_failed is True


def test_read_for_returns_the_response_text() -> None:
    engine = FakeEngine(chunks=[b"OK\n"])

    result = collector.read_for(engine, 0.05)

    assert [line.text for line in result.lines] == ["OK"]

from __future__ import annotations

from datetime import datetime, timedelta
from pathlib import Path
import tempfile

from src.log_tracker import LogTracker
from src.models import LogRecord, SessionMetadata, TrackedEvent, TrackingReport
from src.tracking_report import TrackingReportFormatter, save_report


_BASE_TIME = datetime(2026, 7, 15, 14, 30, 0)


def _make_record(text: str, offset_seconds: float = 0) -> LogRecord:
    return LogRecord(
        timestamp=_BASE_TIME + timedelta(seconds=offset_seconds),
        text=text,
    )


class TestLogTracker:
    """Tests for LogTracker keyword/regex matching and context capture."""

    def test_picks_up_keyword_match(self):
        tracker = LogTracker("ERROR", window_size=3)
        for i, line in enumerate(["line one", "line two", "FATAL ERROR detected", "line four"], start=1):
            rec = _make_record(line, i)
            tracker.on_line(rec)
        assert tracker.hit_count == 1

    def test_no_match_without_keyword(self):
        tracker = LogTracker("PANIC", window_size=3)
        for line in ["INFO start", "DEBUG ready", "INFO done"]:
            rec = _make_record(line)
            tracker.on_line(rec)
        assert tracker.hit_count == 0

    def test_case_insensitive_match(self):
        tracker = LogTracker("error", window_size=3)
        assert tracker._matches("FATAL ERROR")
        assert tracker._matches("minor error")
        assert tracker._matches("Error: timeout")

    def test_regex_match(self):
        tracker = LogTracker(r"\+CME ERROR: \d+", window_size=2, use_regex=True)
        assert tracker._matches("+CME ERROR: 50")
        assert tracker._matches("prefix +CME ERROR: 514 suffix")
        assert not tracker._matches("+CME ERROR:")
        assert not tracker._matches("OK")

    def test_context_window_full(self):
        tracker = LogTracker("HIT", window_size=2)
        for i in range(1, 11):
            rec = _make_record(f"line-{i:02d}", i)
            if i == 5:
                rec = _make_record("HIT HERE", i)
            tracker.on_line(rec)
        assert tracker.hit_count == 1
        event = tracker._events[0]
        assert event.match_line_number == 5
        assert event.match_line == "HIT HERE"
        context_line_numbers = [ln for ln, _ in event.context_lines]
        # window_size=2 -> buffer_size=5, recording lines 1-5 at match time
        assert context_line_numbers == [1, 2, 3, 4, 5]

    def test_context_window_at_start(self):
        tracker = LogTracker("START", window_size=10)
        rec = _make_record("START here", 3)
        tracker.on_line(_make_record("line1", 1))
        tracker.on_line(_make_record("line2", 2))
        tracker.on_line(rec)
        assert tracker.hit_count == 1
        event = tracker._events[0]
        context_line_numbers = [ln for ln, _ in event.context_lines]
        assert min(context_line_numbers) == 1
        assert 3 in context_line_numbers

    def test_multiple_hits(self):
        tracker = LogTracker("ERR", window_size=1)
        lines = [
            "line 1", "ERR at 2", "line 3",
            "line 4", "ERR at 5", "line 6",
        ]
        for i, line in enumerate(lines, start=1):
            tracker.on_line(_make_record(line, i))
        assert tracker.hit_count == 2
        assert tracker._events[0].match_line_number == 2
        assert tracker._events[1].match_line_number == 5

    def test_event_limit_eviction(self):
        tracker = LogTracker("X", window_size=1, max_events=3)
        for i in range(1, 8):
            tracker.on_line(_make_record(f"X-{i}", i))
        assert tracker.hit_count == 3
        assert tracker.events_discarded == 4
        # Oldest events should be evicted
        assert tracker._events[0].match_line_number == 5
        assert tracker._events[-1].match_line_number == 7

    def test_generate_report_structure(self):
        tracker = LogTracker("MATCH", window_size=2)
        for i in range(1, 7):
            text = f"MATCH at {i}" if i % 2 == 0 else f"plain {i}"
            tracker.on_line(_make_record(text, i))
        report = tracker.generate_report()
        assert isinstance(report, TrackingReport)
        assert report.keyword == "MATCH"
        assert report.window_size == 2
        assert report.total_lines == 6
        assert len(report.events) == 3
        assert report.events_discarded == 0
        assert report.is_regex is False

    def test_tracker_line_count_accurate(self):
        tracker = LogTracker("ANY", window_size=2)
        for i in range(1, 101):
            tracker.on_line(_make_record(f"data {i}"))
        assert tracker.line_count == 100

    def test_on_line_returns_match_status(self):
        tracker = LogTracker("TARGET", window_size=2)
        assert tracker.on_line(_make_record("no match")) is False
        assert tracker.on_line(_make_record("TARGET found")) is True


class TestTrackingReportFormatter:
    """Tests for report Markdown generation."""

    def _make_report(self, events: list[TrackedEvent] | None = None) -> TrackingReport:
        return TrackingReport(
            metadata=SessionMetadata(module="RG255AA", port="/dev/ttyUSB0", baudrate=115200),
            events=events or [],
            session_start=datetime(2026, 7, 15, 14, 0, 0),
            session_end=datetime(2026, 7, 15, 14, 5, 30),
            keyword="ERROR",
            window_size=50,
            total_lines=1000,
            events_discarded=0,
        )

    def _make_event(self, line_no: int, match_text: str, context_count: int = 5) -> TrackedEvent:
        ts = datetime(2026, 7, 15, 14, 1, line_no % 60)
        start = max(1, line_no - context_count // 2)
        context = [(ln, f"log line {ln}") for ln in range(start, start + context_count)]
        return TrackedEvent(
            match_line_number=line_no,
            timestamp=ts,
            match_line=match_text,
            context_lines=context,
        )

    def test_empty_report(self):
        report = self._make_report()
        md = TrackingReportFormatter.to_markdown(report)
        assert "# Serial Log Tracking Report" in md
        assert "No keyword matches found" in md

    def test_report_metadata_section(self):
        report = self._make_report()
        md = TrackingReportFormatter.to_markdown(report)
        assert "**Keyword**: `ERROR`" in md
        assert "**Window size**: +/-50 lines" in md
        assert "**Module**: RG255AA" in md
        assert "**Port**: /dev/ttyUSB0 @ 115200" in md
        assert "**Total lines processed**: 1000" in md

    def test_report_statistics(self):
        event = self._make_event(100, "ERROR: something failed")
        report = self._make_report([event])
        md = TrackingReportFormatter.to_markdown(report)
        assert "**Total hits**: 1" in md
        assert "**First hit**:" in md
        assert "**Last hit**:" in md
        assert "**Average hit rate**:" in md

    def test_report_timeline_table(self):
        events = [
            self._make_event(100, "ERROR: first"),
            self._make_event(200, "ERROR: second"),
        ]
        report = self._make_report(events)
        md = TrackingReportFormatter.to_markdown(report)
        assert "## Match Timeline" in md
        assert "| 1 | 100 |" in md
        assert "| 2 | 200 |" in md

    def test_context_window_rendering(self):
        event = self._make_event(100, "ERROR: target match")
        report = self._make_report([event])
        md = TrackingReportFormatter.to_markdown(report)
        assert "### Match #1" in md
        assert ">>> L100:" in md
        assert "```text" in md
        assert "    L" in md  # context lines are indented

    def test_dropped_events_warning(self):
        report = self._make_report()
        report.events_discarded = 100
        md = TrackingReportFormatter.to_markdown(report)
        assert "Event limit exceeded" in md
        assert "100 events discarded" in md

    def test_save_report_writes_file(self):
        report = self._make_report()
        with tempfile.TemporaryDirectory() as tmpdir:
            output = Path(tmpdir) / "test-report.md"
            result = save_report(report, output)
            assert result.exists()
            content = result.read_text()
            assert "# Serial Log Tracking Report" in content

    def test_report_with_regex_keyword(self):
        report = self._make_report()
        report.is_regex = True
        report.keyword = r"\+CME ERROR: \d+"
        md = TrackingReportFormatter.to_markdown(report)
        assert "(regex)" in md
        assert r"\+CME ERROR: \d+" in md


class TestTrackingIntegration:
    """Integration-style tests for tracking workflow."""

    def test_full_pipeline(self):
        tracker = LogTracker("ERR", window_size=5)
        lines = []
        for i in range(1, 201):
            if i % 25 == 0:
                text = f"[2026-07-15 14:30:{i:02d}] ERR: something failed at step {i}"
            else:
                text = f"[2026-07-15 14:30:{i:02d}] INFO: processing step {i}"
            lines.append(text)
            tracker.on_line(_make_record(text, i * 0.01))

        assert tracker.hit_count == 8  # 25, 50, 75, 100, 125, 150, 175, 200
        report = tracker.generate_report()
        md = TrackingReportFormatter.to_markdown(report)

        # Verify report structure
        assert "**Total hits**: 8" in md
        for i in range(1, 9):
            assert f"Match #{i}" in md

        # Verify context windows
        assert ">>> L25:" in md
        assert ">>> L200:" in md

        # Verify statistics
        assert "**Average hit rate**:" in md
        assert "**Total lines processed**: 200" in md

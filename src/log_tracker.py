from __future__ import annotations

import re
from collections import deque
from datetime import datetime

from .models import LogRecord, SessionMetadata, TrackedEvent, TrackingReport

DEFAULT_MAX_EVENTS = 5000


class LogTracker:
    """Real-time keyword/regex tracker for serial log streams.

    Maintains a ring buffer of recent lines and captures context windows
    whenever the keyword matches an incoming line.
    """

    def __init__(
        self,
        keyword: str,
        window_size: int = 50,
        *,
        use_regex: bool = False,
        max_events: int = DEFAULT_MAX_EVENTS,
        metadata: SessionMetadata | None = None,
    ) -> None:
        self.keyword = keyword
        self.window_size = window_size
        self.use_regex = use_regex
        self.max_events = max_events

        self._regex: re.Pattern[str] | None = None
        if use_regex:
            self._regex = re.compile(keyword)

        # Ring buffer: window_size lines before + match line + window_size after
        buffer_size = window_size * 2 + 1
        self._buffer: deque[tuple[int, LogRecord]] = deque(maxlen=buffer_size)

        self._events: list[TrackedEvent] = []
        self._events_discarded = 0
        self._line_count = 0
        self._session_start = datetime.now()
        self._metadata = metadata or SessionMetadata()
        self._limit_warned = False

    @property
    def hit_count(self) -> int:
        return len(self._events)

    @property
    def events_discarded(self) -> int:
        return self._events_discarded

    @property
    def line_count(self) -> int:
        return self._line_count

    def on_line(self, record: LogRecord) -> bool:
        """Feed one log line to the tracker.

        Returns True if the line matched the keyword.
        """
        self._line_count += 1
        self._buffer.append((self._line_count, record))

        matched = self._matches(record.text)
        if matched:
            self._capture_event(record)
            return True
        return False

    def generate_report(self) -> TrackingReport:
        """Build a TrackingReport from accumulated events."""
        return TrackingReport(
            metadata=self._metadata,
            events=list(self._events),
            session_start=self._session_start,
            session_end=datetime.now(),
            keyword=self.keyword,
            window_size=self.window_size,
            total_lines=self._line_count,
            events_discarded=self._events_discarded,
            is_regex=self.use_regex,
        )

    def _matches(self, text: str) -> bool:
        if self._regex is not None:
            return bool(self._regex.search(text))
        return self.keyword.lower() in text.lower()

    def _capture_event(self, record: LogRecord) -> None:
        match_line = self._line_count
        # Build context from ring buffer relative to match position
        buffer_list = list(self._buffer)
        context_lines: list[tuple[int, str]] = []
        for idx, (line_no, buf_record) in enumerate(buffer_list):
            context_lines.append((line_no, buf_record.text))

        event = TrackedEvent(
            match_line_number=match_line,
            timestamp=record.timestamp,
            match_line=record.text,
            context_lines=context_lines,
        )

        if len(self._events) >= self.max_events:
            self._events.pop(0)
            self._events_discarded += 1
            if not self._limit_warned:
                self._limit_warned = True

        self._events.append(event)

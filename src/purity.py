"""Log purity pipeline: raw bytes in, evidence out.

Four levels, each a strict subset of the one before:

    L1  normalize   strip ANSI/control noise, canonicalize timestamps, measure gaps
    L2  fold        collapse runs of identical consecutive lines to one ``text xN``
    L3  events      keep only pattern matches plus their context windows
    L4  digest      keep only the event table

The whole point is to spend fewer tokens without spending *trust*.  Two rules
make that safe:

* **Folding never destroys text.**  A run keeps its text, its count and the line
  range it covered, so any consumer can ask for the original lines back.  What
  is lost is only "how many times in a row", which is recorded explicitly.
* **Degradation is always visible.**  Time gaps, undecodable bytes, clock
  resets and early stops are rendered *inline* in the body, not tucked away in
  metadata a caller may never read.  A digest that quietly dropped 30 seconds
  of a boot log is worse than no digest at all.

Levels are monotone: L4 <= L3 <= L2 <= L1 in characters, so a caller can always
step back up without re-reading the port.
"""

from __future__ import annotations

import re
from dataclasses import dataclass, field
from datetime import datetime
from typing import Any, Sequence

from .capture_store import Capture, RawLine
from .failure_patterns import DEFAULT_PATTERNS, FailureMatcher, FailurePattern
from .models import FailureEvent
from .provenance import DEFAULT_GAP_THRESHOLD_S, DecodeStats, Gap

LEVELS = ("L1", "L2", "L3", "L4")
DEFAULT_LEVEL = "L2"

#: A line must repeat at least this many times in a row before folding pays for
#: itself -- the fold marker is roughly as long as two raw lines.
MIN_REPEAT = 3
DEFAULT_CONTEXT_LINES = 8
DEFAULT_MAX_EVENTS = 200
MAX_GAPS_REPORTED = 50
REPLACEMENT_CHAR = "�"


# ---------------------------------------------------------------------------
# Noise stripping
# ---------------------------------------------------------------------------

_ANSI_RE = re.compile(
    r"\x1b\[[0-?]*[ -/]*[@-~]"  # CSI ... final byte
    r"|\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)"  # OSC ... BEL or ST
    r"|\x1b[()][A-Za-z0-9]"  # charset designation
    r"|\x1b[@-Z\\-_]"  # two-character escapes
)

#: Control bytes that carry no log content.  Tab is preserved on purpose.
_CONTROL_RE = re.compile(r"[\x00-\x08\x0b-\x1f\x7f]")


def strip_noise(text: str) -> tuple[str, int]:
    """Remove ANSI escapes and non-printable control bytes.

    Returns the cleaned text and how many control bytes were dropped, so a
    stream carrying binary payloads can be reported rather than hidden.
    """
    cleaned = _ANSI_RE.sub("", text)
    without_controls, removed = _CONTROL_RE.subn("", cleaned)
    return without_controls, removed


# ---------------------------------------------------------------------------
# Timestamps
# ---------------------------------------------------------------------------

_TS_WALL_RE = re.compile(r"^\[(\d{4}-\d{2}-\d{2}[ T]\d{2}:\d{2}:\d{2}(?:\.\d{1,6})?)\]")
_TS_CLOCK_RE = re.compile(r"^\[(\d{2}):(\d{2}):(\d{2})(?:\.(\d{1,6}))?\]")


@dataclass(frozen=True)
class Stamp:
    """A timestamp reduced to something comparable.

    ``kind`` matters: deltas are only meaningful between stamps of the same
    kind, and mixing a host clock with a module's own clock would invent gaps
    that never happened.
    """

    kind: str  # "host" | "wall" | "clock" | "none"
    value: float | None = None
    text: str = ""

    @property
    def usable(self) -> bool:
        return self.kind != "none" and self.value is not None


_NO_STAMP = Stamp(kind="none")


def stamp_from_host(moment: datetime | None) -> Stamp:
    return Stamp(kind="host", value=moment.timestamp(), text=moment.isoformat()) if moment else _NO_STAMP


def parse_leading_stamp(text: str) -> tuple[Stamp, str]:
    """Split a leading timestamp token off a line.

    Returns the stamp and the line with the token removed.  The remainder is
    what the folder compares: in a real module log every line carries its own
    timestamp, so comparing raw text would make ``[10:00:01] retry`` and
    ``[10:00:02] retry`` look like different lines and folding would never fire.
    """
    wall = _TS_WALL_RE.match(text)
    if wall:
        token = wall.group(1)
        try:
            parsed = datetime.fromisoformat(token)
        except ValueError:
            return _NO_STAMP, text
        return Stamp(kind="wall", value=parsed.timestamp(), text=token), text[wall.end() :].lstrip()

    clock = _TS_CLOCK_RE.match(text)
    if clock:
        hours, minutes, seconds = (int(clock.group(i)) for i in (1, 2, 3))
        fraction = float(f"0.{clock.group(4)}") if clock.group(4) else 0.0
        return (
            Stamp(
                kind="clock",
                value=hours * 3600 + minutes * 60 + seconds + fraction,
                text=clock.group(0)[1:-1],
            ),
            text[clock.end() :].lstrip(),
        )

    return _NO_STAMP, text


def stamp_from_text(text: str) -> Stamp:
    return parse_leading_stamp(text)[0]


# ---------------------------------------------------------------------------
# L1 -- normalize
# ---------------------------------------------------------------------------


@dataclass(frozen=True)
class NormalizedLine:
    line_no: int
    text: str
    stamp: Stamp = _NO_STAMP
    gap_s: float | None = None
    """Seconds since the previous comparable line, when a gap was large enough
    to report.  ``None`` means "continuous", not "unknown"."""
    raw_bytes: int = 0
    body: str = ""
    """The line with its leading timestamp token removed. Equal bodies with
    differing timestamps are a repeat; equal raw text is only a special case."""

    def __post_init__(self) -> None:
        if not self.body:
            object.__setattr__(self, "body", self.text)


@dataclass
class Normalized:
    lines: list[NormalizedLine]
    decode: DecodeStats
    gaps: list[Gap]
    timeline: dict[str, Any]


def normalize(
    lines: Sequence[RawLine],
    *,
    gap_threshold_s: float = DEFAULT_GAP_THRESHOLD_S,
) -> Normalized:
    """L1: make a decoded line stream comparable and measurable.

    Prefers the recorder's own clock (host time) when present, because the
    module's embedded clock resets on reboot and would report a bogus gap at
    every restart.
    """
    prefer_host = any(line.timestamp is not None for line in lines)

    normalized: list[NormalizedLine] = []
    gaps: list[Gap] = []
    replacements = 0
    nonprintable = 0
    timestamped = 0
    clock_resets = 0

    previous: Stamp = _NO_STAMP
    previous_line_no = 0

    for line in lines:
        text, removed = strip_noise(line.text)
        nonprintable += removed
        replacements += line.text.count(REPLACEMENT_CHAR)

        embedded, body = parse_leading_stamp(text)
        stamp = stamp_from_host(line.timestamp) if prefer_host else embedded
        if not stamp.usable:
            stamp = embedded
        if stamp.usable:
            timestamped += 1

        gap_s: float | None = None
        if stamp.usable:
            if previous.usable and stamp.kind == previous.kind:
                delta = stamp.value - previous.value  # type: ignore[operator]
                if delta < 0:
                    # The module rebooted, or midnight passed on a time-only
                    # stamp.  Either way this is not a gap in collection.
                    clock_resets += 1
                elif delta >= gap_threshold_s:
                    gap_s = delta
                    if len(gaps) < MAX_GAPS_REPORTED:
                        gaps.append(
                            Gap(
                                after_line=previous_line_no,
                                duration_s=delta,
                                at=previous.text or None,
                            )
                        )
            previous = stamp
            previous_line_no = line.line_no

        normalized.append(
            NormalizedLine(
                line_no=line.line_no,
                text=text,
                stamp=stamp,
                gap_s=gap_s,
                raw_bytes=line.raw_bytes,
                body=body,
            )
        )

    timeline = {
        "timestamps_present": timestamped,
        "timestamps_total": len(normalized),
        "gap_threshold_s": gap_threshold_s,
        "clock_resets": clock_resets,
        "gaps_reported": len(gaps),
    }
    if len(gaps) >= MAX_GAPS_REPORTED:
        timeline["gaps_truncated"] = True

    decode = DecodeStats(replacements=replacements, nonprintable=nonprintable)
    return Normalized(lines=normalized, decode=decode, gaps=gaps, timeline=timeline)


# ---------------------------------------------------------------------------
# L2 -- fold repeats
# ---------------------------------------------------------------------------


@dataclass(frozen=True)
class Run:
    """One renderable unit: a single line, or a repeated block folded to one."""

    first_line: int
    last_line: int
    count: int
    text: str
    """Full original text of the first line, timestamp included."""
    first_stamp: Stamp = _NO_STAMP
    last_stamp: Stamp = _NO_STAMP
    gap_s: float | None = None
    body: str = ""
    """Text with the leading timestamp stripped; what the folder compared."""

    @property
    def folded(self) -> bool:
        return self.count > 1


def fold_runs(lines: Sequence[NormalizedLine], *, min_repeat: int = MIN_REPEAT) -> list[Run]:
    """L2: collapse consecutive lines that say the same thing.

    Comparison is on the timestamp-stripped body, because in a real module log
    *every* line carries its own timestamp -- ``[10:00:01] retry`` and
    ``[10:00:02] retry`` are the same event twice, not two events.  Comparing
    raw text there would fold nothing at all.

    Nothing else is folded.  Anything that alternates, or that differs by a
    single character (a changing counter, an incrementing address) is left
    alone -- an over-eager fold would erase exactly the drift that makes a retry
    loop interesting.
    """
    runs: list[Run] = []
    pending: list[NormalizedLine] = []

    def flush() -> None:
        if not pending:
            return
        if len(pending) >= min_repeat:
            first, last = pending[0], pending[-1]
            runs.append(
                Run(
                    first_line=first.line_no,
                    last_line=last.line_no,
                    count=len(pending),
                    text=first.text,
                    body=first.body,
                    first_stamp=first.stamp,
                    last_stamp=last.stamp,
                    gap_s=next((item.gap_s for item in pending if item.gap_s), None),
                )
            )
        else:
            # Too short to be worth a fold marker.  Emit the lines as-is rather
            # than reconstructing them, so each keeps its own timestamp.
            for item in pending:
                runs.append(
                    Run(
                        first_line=item.line_no,
                        last_line=item.line_no,
                        count=1,
                        text=item.text,
                        body=item.body,
                        first_stamp=item.stamp,
                        last_stamp=item.stamp,
                        gap_s=item.gap_s,
                    )
                )
        pending.clear()

    for line in lines:
        # A gap breaks a run: folding across it would hide the silence, which
        # is usually the single most interesting thing in a module log.
        if pending and (line.body != pending[0].body or line.gap_s):
            flush()
        pending.append(line)

    flush()
    return runs


# ---------------------------------------------------------------------------
# L3 -- events
# ---------------------------------------------------------------------------


def compile_focus(focus: Sequence[dict[str, Any]] | None) -> list[FailurePattern]:
    """Turn agent-supplied watch specs into patterns the matcher understands.

    Each spec is ``{"name", "pattern", "is_regex"?, "severity"?, "hint"?}``.
    An invalid regex raises ``ValueError`` rather than being silently dropped:
    a focus the caller believes is active but is not would make a clean digest
    look like proof of absence.
    """
    patterns: list[FailurePattern] = []
    for index, spec in enumerate(focus or []):
        if isinstance(spec, str):
            spec = {"name": spec, "pattern": spec}
        name = str(spec.get("name") or spec.get("pattern") or "").strip()
        raw_pattern = str(spec.get("pattern") or "").strip()
        if not name or not raw_pattern:
            raise ValueError(f"focus[{index}] needs both 'name' and 'pattern'")
        is_regex = bool(spec.get("is_regex", False))
        try:
            compiled = re.compile(raw_pattern, re.IGNORECASE if is_regex else 0)
        except re.error as exc:
            raise ValueError(f"focus[{index}] pattern {raw_pattern!r} is not valid regex: {exc}") from exc
        if not is_regex:
            compiled = re.compile(re.escape(raw_pattern), re.IGNORECASE)
        patterns.append(
            FailurePattern(
                id=f"focus:{name}",
                name=name,
                severity=str(spec.get("severity") or "info"),
                regex=compiled,
                hint=str(spec.get("hint") or ""),
            )
        )
    return patterns


def find_events(
    lines: Sequence[NormalizedLine],
    focus: Sequence[dict[str, Any]] | None = None,
    *,
    max_events: int = DEFAULT_MAX_EVENTS,
) -> tuple[list[FailureEvent], bool]:
    """L3: match built-in failure patterns plus any agent-supplied focus.

    Returns the events and whether the list was cut short.  Callers must
    surface the truncation flag -- a silently clipped event list reads as
    "these are all the problems".
    """
    matcher = FailureMatcher(DEFAULT_PATTERNS + tuple(compile_focus(focus)))
    events: list[FailureEvent] = []
    for line in lines:
        for pattern in matcher.patterns:
            if pattern.regex.search(line.text):
                events.append(
                    FailureEvent(
                        pattern_id=pattern.id,
                        name=pattern.name,
                        severity=pattern.severity,
                        line_number=line.line_no,
                        line=line.text,
                        hint=pattern.hint,
                        timestamp=line.stamp.text or None,
                    )
                )
                if len(events) >= max_events:
                    return events, True
    return events, False


# ---------------------------------------------------------------------------
# Rendering
# ---------------------------------------------------------------------------


def render_stamp(stamp: Stamp) -> str:
    return f"[{stamp.text}]" if stamp.text else ""


def render_line(line_no: int, stamp: Stamp, text: str, body: str) -> str:
    """Render one log line as ``<n> [<time>] <body>``.

    The body rather than the raw text, always: when the timestamp was parsed
    out of the line, the raw text still contains it, and printing both yields
    ``[10:00:10.000] [10:00:10.000] link down``.  When no timestamp was parsed
    the body is the untouched text, so nothing is dropped.
    """
    parts = [str(line_no), render_stamp(stamp), body if body else text]
    return " ".join(part for part in parts if part)


def render_run(run: Run) -> str:
    if not run.folded:
        return render_line(run.first_line, run.first_stamp, run.text, run.body)

    # The run already carries the time range, so the per-line timestamp would
    # be repeated N times over.
    first = run.first_stamp.text or "?"
    last = run.last_stamp.text or "?"
    span = f"{first}..{last}" if first != last else first
    return f"{run.first_line}..{run.last_line} x{run.count} [{span}] {run.body}"


def render_body(runs: Sequence[Run]) -> str:
    """Render folded runs, with a visible marker wherever the log went quiet."""
    out: list[str] = []
    for run in runs:
        if run.gap_s:
            out.append(f"--- gap {run.gap_s:.1f}s ---")
        out.append(render_run(run))
    return "\n".join(out)


def select_windows(
    lines: Sequence[NormalizedLine],
    events: Sequence[FailureEvent],
    context_lines: int,
) -> list[NormalizedLine]:
    """Lines around each event, merged so overlapping windows are not repeated.

    Returned lines are fed through the folder rather than rendered raw: the
    window around an event is usually the *noisiest* part of the log (retry
    storms, repeated register attempts), so folding them is where most of the
    saving lives.
    """
    if not events:
        return []

    by_number = {line.line_no: line for line in lines}
    ordered = sorted(by_number)
    if not ordered:
        return []

    positions = {number: index for index, number in enumerate(ordered)}
    selected: set[int] = set()
    for event in events:
        index = positions.get(event.line_number)
        if index is None:
            continue
        selected.update(ordered[max(0, index - context_lines) : index + context_lines + 1])

    return [by_number[number] for number in sorted(selected)]


def render_omitted(runs: Sequence[Run]) -> str:
    """Render folded runs, marking stretches the caller chose not to include."""
    out: list[str] = []
    previous: int | None = None
    for run in runs:
        if previous is not None and run.first_line != previous + 1:
            out.append("--- omitted ---")
        if run.gap_s:
            out.append(f"--- gap {run.gap_s:.1f}s ---")
        out.append(render_run(run))
        previous = run.last_line
    return "\n".join(out)


def _event_table(events: Sequence[FailureEvent], truncated: bool) -> str:
    if not events:
        return "_No failure pattern matched._"
    rows = [
        f"- [{event.severity}] {event.name} @ line {event.line_number}: {event.line}"
        for event in events
    ]
    if truncated:
        rows.append("- _(event list truncated; more matches exist)_")
    return "\n".join(rows)


# ---------------------------------------------------------------------------
# L4 -- digest
# ---------------------------------------------------------------------------


@dataclass
class Digest:
    """A view of one capture at one purity level, with its own cost accounting."""

    capture_id: str
    level: str
    events: list[FailureEvent]
    body: str
    stats: dict[str, Any] = field(default_factory=dict)
    provenance: Any = None

    def to_dict(self) -> dict[str, Any]:
        payload: dict[str, Any] = {
            "capture_id": self.capture_id,
            "level": self.level,
            "stats": self.stats,
            "events": [
                {
                    "pattern_id": event.pattern_id,
                    "name": event.name,
                    "severity": event.severity,
                    "line": event.line_number,
                    "timestamp": event.timestamp,
                    "text": event.line,
                    "hint": event.hint,
                }
                for event in self.events
            ],
        }
        if self.provenance is not None:
            payload["provenance"] = self.provenance.to_dict()
        if self.body:
            payload["body"] = self.body
        return payload

    def to_markdown(self) -> str:
        lines = [f"## Log Digest ({self.level})", ""]
        if self.provenance is not None:
            meta = self.provenance
            source = meta.source
            lines.extend(
                [
                    f"- **Capture**: `{self.capture_id}`",
                    f"- **Source**: {source.kind}"
                    + (f" on `{source.port}` @ {source.baudrate}" if source.port else ""),
                    f"- **Window**: {meta.started_at} → {meta.ended_at} ({meta.duration_s:.1f}s)",
                    f"- **Lines**: {meta.lines_total} captured, "
                    f"{self.stats.get('body_lines', 0)} rendered",
                    f"- **Compression**: {self.stats.get('ratio_pct', 0.0):.2f}% of raw bytes",
                    f"- **Stopped by**: {meta.stopped_by or 'unknown'}",
                ]
            )
            warnings = meta.trust_warnings()
            if warnings:
                lines.extend(["", "### Trust Warnings", ""])
                lines.extend(f"- {warning}" for warning in warnings)
            else:
                lines.extend(["", "_No trust warnings: capture is complete and continuous._"])

        lines.extend(["", "### Events", "", _event_table(self.events, bool(self.stats.get("events_truncated")))])
        if self.body:
            lines.extend(["", "### Log", "", "```text", self.body, "```"])
        return "\n".join(lines) + "\n"


def build_digest(
    capture: Capture,
    *,
    level: str = DEFAULT_LEVEL,
    focus: Sequence[dict[str, Any]] | None = None,
    since_line: int | None = None,
    until_line: int | None = None,
    context_lines: int = DEFAULT_CONTEXT_LINES,
    max_events: int = DEFAULT_MAX_EVENTS,
    gap_threshold_s: float = DEFAULT_GAP_THRESHOLD_S,
) -> Digest:
    """Build the requested view of *capture*.

    Everything is derived from ``raw.bin`` via the line cache, so a digest is
    reproducible: the same capture and the same arguments always yield the same
    bytes, and ``raw_sha256`` is the receipt.
    """
    level = (level or DEFAULT_LEVEL).upper()
    if level not in LEVELS:
        raise ValueError(f"Unknown level {level!r}; expected one of {', '.join(LEVELS)}")

    raw_lines = capture.read_lines()
    normalized = normalize(raw_lines, gap_threshold_s=gap_threshold_s)
    lines = normalized.lines

    if since_line is not None or until_line is not None:
        lower = since_line or 1
        upper = until_line or 10**9
        lines = [line for line in lines if lower <= line.line_no <= upper]

    events, events_truncated = find_events(lines, focus, max_events=max_events)
    runs = fold_runs(lines)

    body = ""
    if level == "L1":
        body = render_body(
            [
                Run(
                    first_line=line.line_no,
                    last_line=line.line_no,
                    count=1,
                    text=line.text,
                    body=line.body,
                    first_stamp=line.stamp,
                    gap_s=line.gap_s,
                )
                for line in lines
            ]
        )
    elif level == "L2":
        body = render_body(runs)
    elif level == "L3":
        body = render_omitted(fold_runs(select_windows(lines, events, context_lines)))

    l1_chars = sum(len(line.text) for line in normalized.lines)
    body_chars = len(body)

    stats: dict[str, Any] = {
        "body_lines": body.count("\n") + 1 if body else 0,
        "runs_rendered": len(runs) if level in ("L1", "L2") else 0,
        "lines_folded": sum(run.count - 1 for run in runs if run.folded),
        "events_total": len(events),
        "events_truncated": events_truncated,
        "lines_total": len(lines),
        "l0_bytes": capture.provenance.raw_bytes,
        "l1_chars": l1_chars,
        "body_chars": body_chars,
        "ratio_pct": round(100.0 * body_chars / capture.provenance.raw_bytes, 3)
        if capture.provenance.raw_bytes
        else 0.0,
    }

    # Fold the level-independent measurements back into the persisted record so
    # later readers inherit them without re-normalizing.
    if capture.provenance.decode != normalized.decode:
        capture.provenance.decode = normalized.decode
    capture.provenance.gaps = normalized.gaps
    capture.provenance.timeline = normalized.timeline
    capture.provenance.lines_total = capture.provenance.lines_total or len(normalized.lines)
    capture.save()

    return Digest(
        capture_id=capture.capture_id,
        level=level,
        events=events,
        body=body,
        stats=stats,
        provenance=capture.provenance,
    )


# ---------------------------------------------------------------------------
# Targeted reads (used by log_slice / log_grep)
# ---------------------------------------------------------------------------


def slice_around(
    capture: Capture,
    *,
    pattern: str | None = None,
    is_regex: bool = False,
    line_no: int | None = None,
    context: int = 5,
    max_windows: int = 10,
    gap_threshold_s: float = DEFAULT_GAP_THRESHOLD_S,
) -> tuple[str, dict[str, Any]]:
    """Return raw normalized text around a pattern or line number.

    This is the "targeted log" primitive: an agent that knows what it is
    looking for should never have to pull the whole capture into context.
    """
    normalized = normalize(capture.read_lines(), gap_threshold_s=gap_threshold_s)
    lines = normalized.lines
    if not lines:
        return "", {"error": "capture holds no lines"}

    if pattern:
        try:
            regex = re.compile(pattern, re.IGNORECASE) if is_regex else re.compile(re.escape(pattern), re.IGNORECASE)
        except re.error as exc:
            raise ValueError(f"pattern {pattern!r} is not valid regex: {exc}") from exc
        anchors = [index for index, line in enumerate(lines) if regex.search(line.text)]
    elif line_no is not None:
        anchors = [index for index, line in enumerate(lines) if line.line_no == line_no]
    else:
        raise ValueError("Provide either 'pattern' or 'line_no'")

    if not anchors:
        return "", {
            "anchors_found": 0,
            "hint": "No matching line in this capture.",
            "lines_total": len(lines),
        }

    selected: set[int] = set()
    for anchor in anchors[:max_windows]:
        selected.update(range(max(0, anchor - context), min(len(lines), anchor + context + 1)))

    out: list[str] = []
    previous: int | None = None
    for index in sorted(selected):
        if previous is not None and index != previous + 1:
            out.append("--- omitted ---")
        line = lines[index]
        out.append(render_line(line.line_no, line.stamp, line.text, line.body))
        previous = index

    stats = {
        "anchors_found": len(anchors),
        "windows_rendered": min(len(anchors), max_windows),
        "lines_total": len(lines),
        "lines_rendered": len(selected),
        "truncated": len(anchors) > max_windows,
    }
    return "\n".join(out), stats


def grep_lines(
    capture: Capture,
    pattern: str,
    *,
    is_regex: bool = False,
    max_hits: int = 100,
    gap_threshold_s: float = DEFAULT_GAP_THRESHOLD_S,
) -> tuple[list[dict[str, Any]], dict[str, Any]]:
    """Return matching lines with their numbers, never the surrounding body."""
    try:
        regex = re.compile(pattern, re.IGNORECASE) if is_regex else re.compile(re.escape(pattern), re.IGNORECASE)
    except re.error as exc:
        raise ValueError(f"pattern {pattern!r} is not valid regex: {exc}") from exc

    normalized = normalize(capture.read_lines(), gap_threshold_s=gap_threshold_s)
    hits: list[dict[str, Any]] = []
    total = 0
    for line in normalized.lines:
        if not regex.search(line.text):
            continue
        total += 1
        if len(hits) < max_hits:
            hits.append(
                {
                    "line": line.line_no,
                    "timestamp": line.stamp.text or None,
                    "text": line.text,
                }
            )

    stats = {
        "hits_total": total,
        "hits_returned": len(hits),
        "lines_total": len(normalized.lines),
        "truncated": total > len(hits),
    }
    return hits, stats

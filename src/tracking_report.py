from __future__ import annotations

from datetime import datetime
from pathlib import Path

from .models import TrackingReport


class TrackingReportFormatter:
    """Format a TrackingReport as a structured Markdown document."""

    @staticmethod
    def to_markdown(report: TrackingReport) -> str:
        lines: list[str] = [
            "# Serial Log Tracking Report",
            "",
            "## Session Metadata",
            "",
            f"- **Keyword**: `{report.keyword}`"
            + (" (regex)" if report.is_regex else ""),
            f"- **Window size**: +/-{report.window_size} lines",
            f"- **Module**: {report.metadata.module or 'Not specified'}",
            f"- **Port**: {report.metadata.port or 'Not specified'}"
            + (f" @ {report.metadata.baudrate}" if report.metadata.baudrate else ""),
            f"- **Session start**: {report.session_start.isoformat(timespec='seconds')}",
            f"- **Session end**: {report.session_end.isoformat(timespec='seconds')}",
            f"- **Duration**: {_format_duration(report.session_start, report.session_end)}",
            f"- **Total lines processed**: {report.total_lines}",
            "",
        ]

        # Warning for dropped events
        if report.events_discarded > 0:
            lines.extend([
                "> **Warning**: Event limit exceeded. "
                f"{len(report.events)} events captured, "
                f"{report.events_discarded} events discarded.",
                "",
            ])

        # Statistics
        lines.extend([
            "## Statistics",
            "",
            f"- **Total hits**: {len(report.events)}",
        ])

        if report.events:
            first_hit = report.events[0]
            last_hit = report.events[-1]
            lines.append(
                f"- **First hit**: line {first_hit.match_line_number}"
                f" @ {first_hit.timestamp.isoformat(timespec='seconds')}"
            )
            lines.append(
                f"- **Last hit**: line {last_hit.match_line_number}"
                f" @ {last_hit.timestamp.isoformat(timespec='seconds')}"
            )
            duration_minutes = max(
                0.0167,
                (report.session_end - report.session_start).total_seconds() / 60.0,
            )
            hits_per_minute = len(report.events) / duration_minutes
            lines.append(f"- **Average hit rate**: {hits_per_minute:.1f} hits/minute")
        else:
            lines.append("- No keyword matches found during this session.")

        lines.append("")

        # Timeline
        if report.events:
            lines.extend([
                "## Match Timeline",
                "",
                "| # | Line | Timestamp | Match Preview |",
                "|---|------|-----------|---------------|",
            ])
            for idx, event in enumerate(report.events, start=1):
                preview = event.match_line.strip()[:80]
                if len(event.match_line.strip()) > 80:
                    preview += "..."
                lines.append(
                    f"| {idx} | {event.match_line_number} "
                    f"| {event.timestamp.isoformat(timespec='seconds')} "
                    f"| `{_escape_markdown(preview)}` |"
                )
            lines.append("")

            # Context windows
            lines.append("## Context Windows")
            lines.append("")
            for idx, event in enumerate(report.events, start=1):
                lines.extend([
                    f"### Match #{idx} — Line {event.match_line_number}"
                    f" @ {event.timestamp.isoformat(timespec='seconds')}",
                    "",
                    "```text",
                ])
                for line_no, text in event.context_lines:
                    if line_no == event.match_line_number:
                        lines.append(f">>> L{line_no}: {text}")
                    else:
                        lines.append(f"    L{line_no}: {text}")
                lines.extend(["```", ""])
        else:
            lines.extend([
                "## Result",
                "",
                "No keyword matches found during this session.",
                "",
            ])

        return "\n".join(lines) + "\n"


def save_report(report: TrackingReport, output_path: Path) -> Path:
    """Write a tracking report to disk and return the resolved path."""
    formatter = TrackingReportFormatter()
    markdown = formatter.to_markdown(report)
    output_path.parent.mkdir(parents=True, exist_ok=True)
    output_path.write_text(markdown, encoding="utf-8")
    return output_path.resolve()


def _format_duration(start: datetime, end: datetime) -> str:
    seconds = int((end - start).total_seconds())
    if seconds < 60:
        return f"{seconds}s"
    minutes, secs = divmod(seconds, 60)
    if minutes < 60:
        return f"{minutes}m {secs}s"
    hours, mins = divmod(minutes, 60)
    return f"{hours}h {mins}m {secs}s"


def _escape_markdown(text: str) -> str:
    return text.replace("|", "\\|").replace("`", "\\`")

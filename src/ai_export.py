from __future__ import annotations

import re
from dataclasses import dataclass, field
from datetime import datetime
from pathlib import Path
from typing import TYPE_CHECKING

from .context_packer import ContextPacker
from .failure_patterns import FailureMatcher
from .models import FailureEvent, SessionMetadata

if TYPE_CHECKING:
    from .models import ObserveReport


MAX_LOG_CHARS = 80000
LARGE_LOG_LINE_WARNING = 10000


@dataclass(frozen=True)
class TrackingMeta:
    keyword: str = ""
    hit_count: int = 0
    window_size: int = 0
    duration: str = ""


_TRACKING_REPORT_HEADER = re.compile(r"^# Serial Log Tracking Report$")
_TRACKING_KEYWORD = re.compile(r"^\*\*Keyword\*\*: `(.+?)`")
_TRACKING_HITS = re.compile(r"^\*\*Total hits\*\*: (\d+)")
_TRACKING_WINDOW = re.compile(r"^\*\*Window size\*\*: \+/-(\d+)")
_TRACKING_DURATION = re.compile(r"^\*\*Duration\*\*: (.+)$")


def _extract_tracking_meta(log_content: str) -> TrackingMeta | None:
    """Detect and extract metadata from a tracking report file."""
    first_line = log_content.split("\n", 1)[0].strip()
    if not _TRACKING_REPORT_HEADER.match(first_line):
        return None

    keyword = ""
    hit_count = 0
    window_size = 0
    duration = ""

    for line in log_content.splitlines():
        m = _TRACKING_KEYWORD.search(line)
        if m:
            keyword = m.group(1)
            continue
        m = _TRACKING_HITS.search(line)
        if m:
            hit_count = int(m.group(1))
            continue
        m = _TRACKING_WINDOW.search(line)
        if m:
            window_size = int(m.group(1))
            continue
        m = _TRACKING_DURATION.search(line)
        if m:
            duration = m.group(1)
            continue

    return TrackingMeta(
        keyword=keyword,
        hit_count=hit_count,
        window_size=window_size,
        duration=duration,
    )


@dataclass(frozen=True)
class AiPromptPackage:
    prompt: str
    events: list[FailureEvent]
    line_count: int
    truncated: bool
    warnings: list[str] = field(default_factory=list)


def build_ai_prompt_from_log(
    log_file: Path,
    metadata: SessionMetadata | None = None,
    workspace_paths: list[Path] | None = None,
    matcher: FailureMatcher | None = None,
    max_log_chars: int = MAX_LOG_CHARS,
) -> AiPromptPackage:
    log_content = log_file.read_text(encoding="utf-8", errors="replace")
    tracking_meta = _extract_tracking_meta(log_content)
    packer = ContextPacker(matcher=matcher or FailureMatcher())
    context_package = packer.build_from_log(log_file, metadata=metadata or SessionMetadata())
    prompt, truncated = build_ai_prompt(
        log_content=log_content,
        log_file=log_file,
        metadata=context_package.metadata,
        workspace_paths=workspace_paths or [Path.cwd()],
        events=context_package.events,
        max_log_chars=max_log_chars,
        tracking_meta=tracking_meta,
    )
    warnings: list[str] = []
    if context_package.full_log_line_count > LARGE_LOG_LINE_WARNING:
        warnings.append(
            f"Input log has {context_package.full_log_line_count} lines; "
            f"prompt includes the tail portion if size exceeds {max_log_chars} chars."
        )
    return AiPromptPackage(
        prompt=prompt,
        events=context_package.events,
        line_count=context_package.full_log_line_count,
        truncated=truncated,
        warnings=warnings,
    )


def build_ai_prompt(
    log_content: str,
    log_file: Path | None,
    metadata: SessionMetadata,
    workspace_paths: list[Path],
    events: list[FailureEvent],
    max_log_chars: int = MAX_LOG_CHARS,
    tracking_meta: TrackingMeta | None = None,
) -> tuple[str, bool]:
    log_text, truncated = _truncate_log(log_content, max_log_chars)
    lines: list[str] = [
        "## Module Log Analysis Request",
        "",
        "Please analyze the serial/module log below together with the workspace SDK source paths. "
        "Identify the likely root cause, relevant source areas to inspect, and concrete fix or next-debug steps.",
        "",
        "### Environment",
        f"- Module: {metadata.module or 'Not provided'}",
        f"- SDK version: {metadata.sdk_version or 'Not provided'}",
        f"- Firmware: {metadata.firmware or 'Not provided'}",
        f"- Port: {metadata.port or 'Not provided'}"
        + (f" @ {metadata.baudrate}" if metadata.baudrate else ""),
        f"- Log file: {log_file if log_file else 'Not saved to file'}",
        f"- Exported: {datetime.now().isoformat(timespec='seconds')}",
    ]

    if tracking_meta:
        lines.extend([
            "",
            "### Tracking Session Info",
            f"- Tracked keyword: `{tracking_meta.keyword}`",
            f"- Total keyword hits: {tracking_meta.hit_count}",
            f"- Context window: +/-{tracking_meta.window_size} lines",
            f"- Session duration: {tracking_meta.duration}",
        ])

    lines.extend([
        "",
        "### Workspace SDK Source Paths",
    ])

    if workspace_paths:
        lines.extend(f"- {path}" for path in workspace_paths)
    else:
        lines.append("- Not provided")

    lines.extend(["", "### Detected Failure Signals"])
    if events:
        for event in events[:50]:
            lines.append(f"- [{event.severity}] {event.name} at line {event.line_number}: {event.hint}")
            lines.append(f"  - {event.line}")
        if len(events) > 50:
            lines.append(f"- {len(events) - 50} additional matching events omitted from this summary.")
    else:
        lines.append("- No built-in failure pattern matched. Please still inspect timing, repeated errors, and command responses.")

    lines.extend(
        [
            "",
            "### Log Content",
            f"The log was truncated to the last {max_log_chars} characters to fit AI chat context."
            if truncated
            else "Full exported log content is included below.",
            "",
            "```text",
            log_text.rstrip(),
            "```",
            "",
            "### Requested Output",
            "- Summarize the failure symptoms and timeline.",
            "- Point to likely SDK/source areas to inspect based on the workspace paths.",
            "- Explain the most likely root cause and confidence level.",
            "- Provide concrete next commands, AT checks, patches, or instrumentation steps.",
        ]
    )
    return "\n".join(lines) + "\n", truncated


def build_ai_prompt_from_observe_report(report: "ObserveReport") -> str:
    """Build an AI-ready Markdown prompt from an ObserveReport.

    This produces a concise prompt that the user can paste directly into an AI
    chat.  It summarises assertion results and watch hits so the Agent does not
    need to re-parse the full report.
    """
    lines: list[str] = [
        "## Observe Session Results",
        "",
        f"**Session:** {report.session_name}",
        f"**Overall:** {'PASS' if report.passed else 'FAIL'}",
        f"**Port:** {report.port} @ {report.baudrate}",
        f"**Lines captured:** {report.total_lines}",
        "",
        "### Assertion Summary",
    ]
    if report.expect_results:
        lines.append("| Pattern | Result | Hint |")
        lines.append("|---------|--------|------|")
        for r in report.expect_results:
            status = "PASS" if r.passed else "FAIL"
            lines.append(f"| `{r.pattern}` | {status} | {r.hint} |")

    if report.absence_results:
        lines.extend(["", "### Absence Checks"])
        lines.append("| Pattern | Result | Hint |")
        lines.append("|---------|--------|------|")
        for r in report.absence_results:
            status = "PASS" if r.passed else "FAIL"
            lines.append(f"| `{r.pattern}` | {status} | {r.hint} |")
            if not r.passed and r.evidence:
                lines.append("")
                lines.append(f"Evidence for FAIL `{r.pattern}`:")
                lines.append("```text")
                lines.extend(r.evidence[:5])
                lines.append("```")

    if report.verify_result is not None:
        vr = report.verify_result
        status = "PASS" if vr.passed else f"FAIL (exit {vr.exit_code})"
        lines.extend([
            "",
            "### Verify Script",
            f"**{vr.script_path}** — {status}",
        ])
        if vr.stdout:
            lines.extend(["", "```text", vr.stdout, "```"])

    lines.extend([
        "",
        "### Requested Actions",
        "- If any assertion failed, analyze the evidence above and the connected log",
        "- Propose code changes or configuration adjustments",
        "- Produce an updated observe.yaml for the next verification round",
    ])

    return "\n".join(lines) + "\n"


def _truncate_log(content: str, max_log_chars: int) -> tuple[str, bool]:
    if len(content) <= max_log_chars:
        return content, False
    return content[-max_log_chars:], True

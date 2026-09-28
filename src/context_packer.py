from __future__ import annotations

from pathlib import Path

from .failure_patterns import FailureMatcher
from .models import ContextPackage, FailureEvent, SessionMetadata


class ContextPacker:
    """Build structured Markdown/JSON-like context from logs and metadata."""

    def __init__(self, matcher: FailureMatcher | None = None, window_radius: int = 20) -> None:
        self.matcher = matcher or FailureMatcher()
        self.window_radius = window_radius

    def build_from_log(
        self,
        log_path: Path,
        metadata: SessionMetadata | None = None,
    ) -> ContextPackage:
        lines = log_path.read_text(encoding="utf-8", errors="replace").splitlines()
        events = self.matcher.scan_lines(lines)
        window_lines = _collect_window(lines, events, radius=self.window_radius)
        return ContextPackage(
            metadata=metadata or SessionMetadata(),
            log_path=log_path,
            events=events,
            window_lines=window_lines,
            full_log_line_count=len(lines),
        )

    def to_markdown(self, package: ContextPackage) -> str:
        meta = package.metadata
        lines: list[str] = [
            "## 环境信息",
            f"- 模组: {meta.module or '未填写'}",
            f"- SDK: {meta.sdk_version or '未填写'}",
            f"- 固件: {meta.firmware or '未填写'}",
            f"- 协议: {meta.extra.get('protocol') or '未填写'}",
            f"- 目标: {meta.extra.get('target') or '未填写'}",
            f"- 端口: {meta.port or '未填写'}",
            f"- 波特率: {meta.baudrate or '未填写'}",
            f"- 会话开始时间: {meta.started_at.isoformat(timespec='seconds')}",
            "",
            "## 检测到的异常",
        ]

        if package.events:
            for event in package.events:
                timestamp = f" @ {event.timestamp}" if event.timestamp else ""
                lines.append(
                    f"- [{event.severity}] {event.name}{timestamp} "
                    f"(line {event.line_number}) — {event.hint}"
                )
        else:
            lines.append("- 未命中已知失败模式")

        lines.extend(["", "## 问题时间窗日志"])
        if package.window_lines:
            lines.extend(["```text", *package.window_lines, "```"])
        else:
            lines.append("未生成问题时间窗；请补充关键日志片段。")

        lines.extend(
            [
                "",
                "## 全量日志文件",
                f"- 路径: {package.log_path or '未生成'}",
                f"- 总行数: {package.full_log_line_count}",
            ]
        )
        return "\n".join(lines) + "\n"


def _collect_window(lines: list[str], events: list[FailureEvent], radius: int) -> list[str]:
    if not events:
        return lines[: min(len(lines), radius * 2)]

    selected_indexes: set[int] = set()
    for event in events:
        index = event.line_number - 1
        start = max(0, index - radius)
        end = min(len(lines), index + radius + 1)
        selected_indexes.update(range(start, end))

    return [lines[index] for index in sorted(selected_indexes)]

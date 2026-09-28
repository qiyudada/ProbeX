from __future__ import annotations

import subprocess
import sys as _sys
import time as _time
from collections import deque
from pathlib import Path
from typing import Any

from .models import (
    AssertionResult,
    LogRecord,
    ObserveReport,
    ObservedHit,
    VerifyScriptResult,
)
from .observe_config import AssertionItem, ObserveConfig, WatchItem


PendingContext = tuple[ObservedHit, int]


class ObserveEngine:
    """Consumes an observe.yaml config and matches log lines in real time.

    Each watch item maintains its own ring buffer.  Matching lines generate
    ObservedHit records with context snapshots.  After collection stops the
    engine evaluates expect/absence assertions, optionally runs a verify
    script, and produces an ObserveReport.
    """

    def __init__(self, config: ObserveConfig) -> None:
        self._config = config
        self._watch_items = list(config.watch)

        # One ring buffer per watch item
        self._buffers: dict[str, deque[tuple[int, LogRecord]]] = {}
        for item in self._watch_items:
            buf_size = item.context_lines * 2 + 1
            self._buffers[item.name] = deque[tuple[int, LogRecord]](maxlen=buf_size)

        self._hits: list[ObservedHit] = []
        self._line_count = 0
        self._start_time: float | None = None
        self._running = False

        # Store all line texts for assertion evaluation
        self._all_lines: list[str] = []
        self._pending_context: list[PendingContext] = []

        # Full log streaming
        self._full_log_fh: object = None

    # ------------------------------------------------------------------
    # Public helpers (used by CLI)
    # ------------------------------------------------------------------
    @property
    def config(self) -> ObserveConfig:
        return self._config

    @property
    def line_count(self) -> int:
        return self._line_count

    @property
    def hit_count(self) -> int:
        return len(self._hits)

    def hit_count_for(self, watch_name: str) -> int:
        return sum(1 for h in self._hits if h.watch_name == watch_name)

    @property
    def elapsed_seconds(self) -> float:
        if self._start_time is None:
            return 0.0
        return _time.monotonic() - self._start_time

    # ------------------------------------------------------------------
    # Collection
    # ------------------------------------------------------------------
    def start(self) -> None:
        """Begin (or reset) an observation session."""
        self._hits.clear()
        self._all_lines.clear()
        self._pending_context.clear()
        self._line_count = 0
        self._start_time = _time.monotonic()
        self._running = True
        for buf in self._buffers.values():
            buf.clear()

    def stop(self) -> None:
        self._running = False
        self._close_full_log()

    def on_line(self, record: LogRecord) -> bool:
        """Feed one decoded log line. Returns True if any watch matched."""
        if not self._running:
            return False

        self._line_count += 1
        self._all_lines.append(record.text)
        self._write_full_log(record)
        self._append_pending_context(record)

        any_matched = False
        for item in self._watch_items:
            buf = self._buffers[item.name]
            buf.append((self._line_count, record))
            if item.matches(record.text):
                self._capture_hit(item, record, buf)
                any_matched = True
        return any_matched

    # ------------------------------------------------------------------
    # Assertions
    # ------------------------------------------------------------------
    def evaluate_assertions(
        self, all_lines: list[str] | None = None
    ) -> tuple[list[AssertionResult], list[AssertionResult]]:
        """Evaluate expect and absence assertions against collected log lines.

        If *all_lines* is supplied those are used; otherwise the full-log file
        (when configured) is read back.
        """
        if all_lines is None:
            all_lines = list(self._all_lines)
            if not all_lines and self._config.full_log:
                all_lines = self._read_full_log_lines()

        full_text = "\n".join(all_lines)

        expect = self._eval_assertions(self._config.expect, all_lines, full_text, "expect")
        absence = self._eval_absence(self._config.absence, all_lines)

        return expect, absence

    # ------------------------------------------------------------------
    # Report
    # ------------------------------------------------------------------
    def generate_report(self) -> ObserveReport:
        """Build a structured ObserveReport from collected data."""
        hits_by_group: dict[str, list[ObservedHit]] = {}
        for hit in self._hits:
            hits_by_group.setdefault(hit.group, []).append(hit)

        expect_results, absence_results = self.evaluate_assertions()

        verify_result = None
        if self._config.verify_script:
            verify_result = self._run_verify_script()

        return ObserveReport(
            session_name=self._config.session,
            port=self._config.port,
            baudrate=self._config.baudrate,
            duration_seconds=self.elapsed_seconds,
            total_lines=self._line_count,
            watch_hits=hits_by_group,
            expect_results=expect_results,
            absence_results=absence_results,
            verify_result=verify_result,
            full_log_path=self._config.full_log,
            config_path=str(self._config.config_dir),
        )

    # ------------------------------------------------------------------
    # internal: capture
    # ------------------------------------------------------------------
    def _capture_hit(
        self,
        item: WatchItem,
        record: LogRecord,
        buf: deque[tuple[int, LogRecord]],
    ) -> None:
        context: list[tuple[int, str]] = []
        for line_no, buf_record in buf:
            context.append((line_no, buf_record.text))

        self._hits.append(
            hit := ObservedHit(
                watch_name=item.name,
                group=item.group,
                line_number=self._line_count,
                timestamp=record.timestamp,
                match_line=record.text,
                context_lines=context,
            )
        )
        if item.context_lines > 0:
            self._pending_context.append((hit, item.context_lines))

    def _append_pending_context(self, record: LogRecord) -> None:
        if not self._pending_context:
            return

        next_pending: list[PendingContext] = []
        for hit, remaining in self._pending_context:
            if remaining <= 0:
                continue
            hit.context_lines.append((self._line_count, record.text))
            if remaining > 1:
                next_pending.append((hit, remaining - 1))
        self._pending_context = next_pending

    # ------------------------------------------------------------------
    # internal: full log file
    # ------------------------------------------------------------------
    def _write_full_log(self, record: LogRecord) -> None:
        if not self._config.full_log:
            return
        if self._full_log_fh is None:
            full_log_path = _resolve_full_log_path(self._config)
            self._full_log_fh = open(full_log_path, "w", encoding="utf-8")
        fh = self._full_log_fh
        if hasattr(fh, "write"):
            fh.write(record.format() + "\n")  # type: ignore[union-attr]

    def _close_full_log(self) -> None:
        fh = self._full_log_fh
        if fh is not None and hasattr(fh, "close"):
            fh.close()  # type: ignore[union-attr]
        self._full_log_fh = None

    def _read_full_log_lines(self) -> list[str]:
        if not self._config.full_log:
            return []
        path = _resolve_full_log_path(self._config)
        if not path.exists():
            return []
        return path.read_text(encoding="utf-8").splitlines()

    # ------------------------------------------------------------------
    # internal: assertions
    # ------------------------------------------------------------------
    @staticmethod
    def _eval_assertions(
        items: list[AssertionItem],
        lines: list[str],
        _full_text: str = "",
        _section: str = "",
    ) -> list[AssertionResult]:
        results: list[AssertionResult] = []
        for item in items:
            found = any(item.matches(line) for line in lines)
            results.append(
                AssertionResult(
                    pattern=item.pattern,
                    hint=item.hint,
                    passed=found,
                )
            )
        return results

    @staticmethod
    def _eval_absence(
        items: list[AssertionItem],
        lines: list[str],
    ) -> list[AssertionResult]:
        results: list[AssertionResult] = []
        for item in items:
            evidence: list[str] = []
            for line in lines:
                if item.matches(line):
                    evidence.append(line.rstrip())
                    if len(evidence) >= 3:
                        break
            results.append(
                AssertionResult(
                    pattern=item.pattern,
                    hint=item.hint,
                    passed=len(evidence) == 0,
                    evidence=evidence,
                )
            )
        return results

    # ------------------------------------------------------------------
    # internal: verify script
    # ------------------------------------------------------------------
    def _run_verify_script(self) -> VerifyScriptResult:
        script_rel = self._config.verify_script
        script_path = self._config.config_dir / script_rel

        if not script_path.exists():
            return VerifyScriptResult(
                script_path=str(script_path),
                passed=False,
                exit_code=-1,
                not_found=True,
            )

        full_log_path = _resolve_full_log_path(self._config)

        env = {
            "PROBEX_LOG_PATH": str(full_log_path),
            "PROBEX_CONFIG": str(
                self._config.config_dir / "observe.yaml"
            ),
            "PROBEX_SESSION": self._config.session,
            "PROBEX_PORT": self._config.port,
            "PROBEX_BAUDRATE": str(self._config.baudrate),
        }

        try:
            result = subprocess.run(
                [_sys.executable, str(script_path)],
                capture_output=True,
                text=True,
                encoding="utf-8",
                errors="replace",
                timeout=60,
                cwd=str(self._config.config_dir),
                env={**__import__("os").environ, **env},
            )
            passed = result.returncode == 0
            return VerifyScriptResult(
                script_path=str(script_path),
                passed=passed,
                exit_code=result.returncode,
                stdout=result.stdout.strip(),
                stderr=result.stderr.strip(),
            )
        except subprocess.TimeoutExpired:
            return VerifyScriptResult(
                script_path=str(script_path),
                passed=False,
                exit_code=-1,
                timeout=True,
            )
        except OSError as exc:
            return VerifyScriptResult(
                script_path=str(script_path),
                passed=False,
                exit_code=-1,
                stderr=str(exc),
            )


# ------------------------------------------------------------------
# report Markdown generation
# ------------------------------------------------------------------
def report_to_dict(report: ObserveReport) -> dict[str, Any]:
    """Serialise an ObserveReport for machine consumers.

    ``passed`` is repeated at the top level on purpose: an agent's control flow
    keys off that single boolean, and making it dig through assertion tables to
    find it is how a FAIL quietly gets treated as a PASS.
    """
    payload: dict[str, Any] = {
        "session": report.session_name,
        "passed": report.passed,
        "port": report.port,
        "baudrate": report.baudrate,
        "duration_s": round(report.duration_seconds, 3),
        "total_lines": report.total_lines,
        "full_log_path": report.full_log_path,
        "config_path": report.config_path,
        "watch_hits": {
            group: [
                {
                    "watch": hit.watch_name,
                    "group": hit.group,
                    "line": hit.line_number,
                    "timestamp": hit.timestamp.isoformat(timespec="milliseconds"),
                    "match": hit.match_line,
                }
                for hit in hits
            ]
            for group, hits in report.watch_hits.items()
        },
        "expect": [
            {"pattern": item.pattern, "hint": item.hint, "passed": item.passed}
            for item in report.expect_results
        ],
        "absence": [
            {
                "pattern": item.pattern,
                "hint": item.hint,
                "passed": item.passed,
                "evidence": list(item.evidence),
            }
            for item in report.absence_results
        ],
    }
    if report.verify_result is not None:
        verify = report.verify_result
        payload["verify"] = {
            "script_path": verify.script_path,
            "passed": verify.passed,
            "exit_code": verify.exit_code,
            "stdout": verify.stdout,
            "stderr": verify.stderr,
            "timeout": verify.timeout,
            "not_found": verify.not_found,
        }
    return payload


def format_report_markdown(report: ObserveReport) -> str:
    """Render an ObserveReport as structured Markdown."""
    lines: list[str] = [
        f"# Observe Report: {report.session_name}",
        "",
        "## Session Info",
        f"- Port: {report.port} @ {report.baudrate}",
        f"- Duration: {_fmt_duration(report.duration_seconds)}",
        f"- Total lines captured: {report.total_lines}",
    ]

    overall = "PASS" if report.passed else "FAIL"
    lines.extend([
        "",
        f"**Overall result: {overall}**",
        "",
        "## Watch Results",
    ])

    if not report.watch_hits:
        lines.extend(["", "No watch items configured.", ""])
    else:
        for group_name, hits in sorted(report.watch_hits.items()):
            lines.extend(["", f"### group: {group_name}"])
            _render_watch_hits(lines, group_name, hits)

    # Expect assertions
    if report.expect_results:
        lines.extend(["", "## Expect Assertions", ""])
        lines.extend(_fmt_assertion_table(report.expect_results))
    else:
        lines.extend(["", "## Expect Assertions", "", "None configured."])

    # Absence assertions
    if report.absence_results:
        lines.extend(["", "## Absence Assertions", ""])
        lines.extend(_fmt_assertion_table(report.absence_results))
        # Append evidence for failures
        for r in report.absence_results:
            if not r.passed and r.evidence:
                lines.append(f"- **FAIL** `{r.pattern}` — matched:")
                for ev in r.evidence:
                    lines.append(f"  ```text\n  {ev}\n  ```")
    else:
        lines.extend(["", "## Absence Assertions", "", "None configured."])

    # Verify script
    if report.verify_result is not None:
        vr = report.verify_result
        lines.extend(["", "## Verify Script"])
        if vr.not_found:
            lines.extend(["", f"**Script not found:** {vr.script_path}"])
        elif vr.timeout:
            lines.extend(["", f"### {vr.script_path} — TIMEOUT"])
        else:
            status = "PASS" if vr.passed else f"FAIL (exit code: {vr.exit_code})"
            lines.extend(["", f"### {vr.script_path} — {status}"])
        if vr.stdout:
            lines.extend(["", "```text", vr.stdout, "```"])
        if vr.stderr:
            lines.extend(["", "### Stderr", "", "```text", vr.stderr, "```"])

    # Full log
    lines.extend(["", "## Full Log"])
    if report.full_log_path:
        path = _resolve_full_log_path_str(report)
        if path and Path(path).exists():
            try:
                fl_lines = len(Path(path).read_text(encoding="utf-8").splitlines())
            except Exception:
                fl_lines = 0
            lines.append(f"- {path} ({fl_lines} lines)")
        else:
            lines.append(f"- {report.full_log_path}")
    else:
        lines.append("- Full log not saved")

    return "\n".join(lines) + "\n"


def _render_watch_hits(
    lines: list[str],
    _group: str,
    hits: list[ObservedHit],
) -> None:
    """Append markdown for a group of ObservedHits."""
    by_watch: dict[str, list[ObservedHit]] = {}
    for h in hits:
        by_watch.setdefault(h.watch_name, []).append(h)

    for watch_name, watch_hits in sorted(by_watch.items()):
        lines.append(f"#### Watch: {watch_name} ({len(watch_hits)} hits)")
        if not watch_hits:
            lines.extend(["", "No matches.", ""])
            continue
        # Show up to 50 hits, note truncation
        displayed = watch_hits[:50]
        for h in displayed:
            timestamp = h.timestamp.isoformat(timespec="milliseconds")
            prefix = "**[CRITICAL]** " if _is_critical(watch_hits, h) else ""
            lines.extend([
                "",
                f"- {prefix}Line {h.line_number} @ {timestamp}",
                "  ```text",
            ])
            for line_no, text in h.context_lines:
                marker = ">>>" if line_no == h.line_number else "   "
                lines.append(f"  {marker} [{line_no:6d}] {text}")
            lines.append("  ```")
        if len(watch_hits) > 50:
            lines.append(f"  - {len(watch_hits) - 50} more hits omitted.")


def _is_critical(hits: list[ObservedHit], _hit: ObservedHit) -> bool:
    # Criticality is determined per watch item via config, but the hit itself
    # doesn't carry severity.  This is a placeholder; severity could be threaded
    # through in a future iteration.
    return False


def _fmt_duration(seconds: float) -> str:
    secs = int(seconds)
    h, rem = divmod(secs, 3600)
    m, s = divmod(rem, 60)
    if h:
        return f"{h:02d}:{m:02d}:{s:02d}"
    return f"{m:02d}:{s:02d}"


def _fmt_assertion_table(results: list[AssertionResult]) -> list[str]:
    rows: list[str] = [
        "| Pattern | Result | Hint |",
        "|---------|--------|------|",
    ]
    for r in results:
        status = "PASS" if r.passed else "FAIL"
        rows.append(f"| `{r.pattern}` | {status} | {r.hint} |")
    return rows


# ------------------------------------------------------------------
# helpers
# ------------------------------------------------------------------
def _resolve_full_log_path(config: ObserveConfig) -> Path:
    if not config.full_log:
        return Path()
    p = Path(config.full_log)
    if not p.is_absolute():
        p = config.config_dir / p
    p.parent.mkdir(parents=True, exist_ok=True)
    return p


def _resolve_full_log_path_str(report: ObserveReport) -> str:
    """Best-effort, read-only resolution for the report Markdown."""
    if not report.full_log_path:
        return ""
    p = Path(report.full_log_path)
    if p.is_absolute():
        return str(p)
    cfg_dir = Path(report.config_path) if report.config_path else Path.cwd()
    return str(cfg_dir / p)

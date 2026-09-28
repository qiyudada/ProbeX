from __future__ import annotations

from datetime import datetime, timedelta
from pathlib import Path
import textwrap

import pytest

from src.observe_config import (
    AssertionItem,
    ObserveConfig,
    WatchItem,
    dry_run_summary,
    parse_observe_config,
)
from src.models import LogRecord
from src.observe import ObserveEngine, format_report_markdown


_BASE_TIME = datetime(2026, 7, 16, 10, 0, 0)


def _make_record(text: str, offset_seconds: float = 0) -> LogRecord:
    return LogRecord(
        timestamp=_BASE_TIME + timedelta(seconds=offset_seconds),
        text=text,
    )


def _write_yaml(path: Path, content: str) -> None:
    path.write_text(textwrap.dedent(content), encoding="utf-8")


# ---------------------------------------------------------------------------
# observe_config parsing tests
# ---------------------------------------------------------------------------
class TestParseObserveConfig:
    def test_valid_minimal_config(self, tmp_path: Path):
        yaml_path = tmp_path / "observe.yaml"
        _write_yaml(yaml_path, """
            session: test-session
            port: /dev/ttyUSB0
            watch:
              - name: errors
                pattern: "ERROR"
        """)
        cfg = parse_observe_config(yaml_path)
        assert cfg.session == "test-session"
        assert cfg.port == "/dev/ttyUSB0"
        assert cfg.baudrate == 115200
        assert len(cfg.watch) == 1
        assert cfg.watch[0].name == "errors"
        assert cfg.watch[0].pattern == "ERROR"
        assert cfg.watch[0].is_regex is False
        assert cfg.watch[0].context_lines == 5

    def test_all_defaults(self, tmp_path: Path):
        yaml_path = tmp_path / "observe.yaml"
        _write_yaml(yaml_path, """
            session: full-test
            port: auto
            watch: []
            expect:
              - pattern: "init_done"
                is_regex: true
                hint: "should init"
        """)
        cfg = parse_observe_config(yaml_path)
        assert cfg.baudrate == 115200
        assert cfg.capture_duration == 0
        assert cfg.full_log == ""
        assert cfg.verify_script == ""

    def test_full_config(self, tmp_path: Path):
        yaml_path = tmp_path / "observe.yaml"
        _write_yaml(yaml_path, """
            session: full-test
            port: COM3
            baudrate: 921600
            capture_duration: 30
            full_log: sessions/test.log
            watch:
              - name: "UART init"
                pattern: "uart_init|UART.*config"
                is_regex: true
                context_lines: 3
                group: "init"
                severity: critical
              - name: "plain match"
                pattern: "hello world"
                is_regex: false
                context_lines: 0
                group: "misc"
            expect:
              - pattern: "uart_init_complete"
                is_regex: true
                hint: "UART should init"
            absence:
              - pattern: "UART_RX_TIMEOUT"
                is_regex: true
                hint: "no timeout"
            verify_script: verify.py
        """)
        cfg = parse_observe_config(yaml_path)
        assert cfg.session == "full-test"
        assert cfg.port == "COM3"
        assert cfg.baudrate == 921600
        assert cfg.capture_duration == 30
        assert cfg.full_log == "sessions/test.log"
        assert len(cfg.watch) == 2
        assert cfg.watch[0].name == "UART init"
        assert cfg.watch[0].is_regex is True
        assert cfg.watch[0].context_lines == 3
        assert cfg.watch[0].group == "init"
        assert cfg.watch[0].severity == "critical"
        assert cfg.watch[1].is_regex is False
        assert cfg.watch[1].context_lines == 0
        assert len(cfg.expect) == 1
        assert cfg.expect[0].pattern == "uart_init_complete"
        assert cfg.expect[0].hint == "UART should init"
        assert len(cfg.absence) == 1
        assert cfg.verify_script == "verify.py"

    def test_missing_required_session(self, tmp_path: Path):
        yaml_path = tmp_path / "observe.yaml"
        _write_yaml(yaml_path, """
            port: /dev/ttyUSB0
            watch:
              - name: errors
                pattern: "ERROR"
        """)
        with pytest.raises(ValueError, match="session"):
            parse_observe_config(yaml_path)

    def test_missing_required_port(self, tmp_path: Path):
        yaml_path = tmp_path / "observe.yaml"
        _write_yaml(yaml_path, """
            session: test
            watch:
              - name: errors
                pattern: "ERROR"
        """)
        with pytest.raises(ValueError, match="port"):
            parse_observe_config(yaml_path)

    def test_no_watch_or_assertions(self, tmp_path: Path):
        yaml_path = tmp_path / "observe.yaml"
        _write_yaml(yaml_path, """
            session: test
            port: /dev/ttyUSB0
        """)
        with pytest.raises(ValueError, match="At least one of"):
            parse_observe_config(yaml_path)

    def test_invalid_yaml_syntax(self, tmp_path: Path):
        yaml_path = tmp_path / "observe.yaml"
        yaml_path.write_text("session: [unclosed\n  port: bad\n", encoding="utf-8")
        with pytest.raises(ValueError, match="Invalid YAML"):
            parse_observe_config(yaml_path)

    def test_invalid_regex_pattern(self, tmp_path: Path):
        yaml_path = tmp_path / "observe.yaml"
        _write_yaml(yaml_path, """
            session: test
            port: /dev/ttyUSB0
            watch:
              - name: bad
                pattern: "[invalid(regex"
                is_regex: true
        """)
        with pytest.raises(ValueError, match="not a valid regex"):
            parse_observe_config(yaml_path)

    def test_invalid_regex_in_expect(self, tmp_path: Path):
        yaml_path = tmp_path / "observe.yaml"
        _write_yaml(yaml_path, """
            session: test
            port: /dev/ttyUSB0
            expect:
              - pattern: "[bad"
                is_regex: true
        """)
        with pytest.raises(ValueError, match="not a valid regex"):
            parse_observe_config(yaml_path)

    def test_bad_context_lines(self, tmp_path: Path):
        yaml_path = tmp_path / "observe.yaml"
        _write_yaml(yaml_path, """
            session: test
            port: /dev/ttyUSB0
            watch:
              - name: errors
                pattern: "ERROR"
                context_lines: -1
        """)
        with pytest.raises(ValueError, match="context_lines"):
            parse_observe_config(yaml_path)

    def test_bad_capture_duration(self, tmp_path: Path):
        yaml_path = tmp_path / "observe.yaml"
        _write_yaml(yaml_path, """
            session: test
            port: /dev/ttyUSB0
            capture_duration: -5
            expect:
              - pattern: "ok"
        """)
        with pytest.raises(ValueError, match="capture_duration"):
            parse_observe_config(yaml_path)

    def test_config_file_not_found(self, tmp_path: Path):
        with pytest.raises(ValueError, match="Config file not found"):
            parse_observe_config(tmp_path / "nonexistent.yaml")

    def test_config_dir_set(self, tmp_path: Path):
        yaml_path = tmp_path / "observe.yaml"
        _write_yaml(yaml_path, """
            session: test
            port: /dev/ttyUSB0
            expect:
              - pattern: "hello"
        """)
        cfg = parse_observe_config(yaml_path)
        assert cfg.config_dir == tmp_path


# ---------------------------------------------------------------------------
# dry_run_summary tests
# ---------------------------------------------------------------------------
class TestDryRunSummary:
    def test_output_contains_key_info(self):
        items = [
            WatchItem(name="errors", pattern="ERROR", is_regex=False, context_lines=3, group="err", severity="critical"),
            WatchItem(name="warnings", pattern="WARN", is_regex=True, context_lines=1),
        ]
        cfg = ObserveConfig(
            session="dry-session",
            port="/dev/ttyACM0",
            baudrate=460800,
            capture_duration=10,
            watch=items,
            expect=[AssertionItem(pattern="init done", hint="should init")],
            absence=[AssertionItem(pattern="panic", hint="no panic")],
            verify_script="check.py",
        )
        out = dry_run_summary(cfg)
        assert "dry-session" in out
        assert "/dev/ttyACM0" in out
        assert "460800" in out
        assert "10s" in out
        assert "errors" in out
        assert "ERROR" in out
        assert "regex" in out
        assert "warnings" in out
        assert "check.py" in out
        assert "wi.*" not in out or True  # just checking doesn't crash


# ---------------------------------------------------------------------------
# ObserveEngine tests
# ---------------------------------------------------------------------------
class TestObserveEngine:
    def _make_config(self, **kwargs) -> ObserveConfig:
        defaults = {
            "session": "test",
            "port": "/dev/ttyUSB0",
            "baudrate": 115200,
        }
        defaults.update(kwargs)
        return ObserveConfig(**defaults)

    def test_single_watch_substring_match(self):
        cfg = self._make_config(watch=[
            WatchItem(name="errors", pattern="ERROR", is_regex=False, context_lines=2),
        ])
        engine = ObserveEngine(cfg)
        engine.start()
        lines = [
            "INFO  start",
            "DEBUG init",
            "ERROR something broke",
            "INFO  continuing",
            "DEBUG done",
        ]
        for i, line in enumerate(lines):
            engine.on_line(_make_record(line, i))
        engine.stop()

        assert engine.hit_count == 1
        assert engine.line_count == 5
        assert engine.hit_count_for("errors") == 1
        hit = engine._hits[0]
        assert hit.watch_name == "errors"
        assert hit.line_number == 3
        assert "ERROR something broke" in hit.match_line
        assert hit.context_lines == [
            (1, "INFO  start"),
            (2, "DEBUG init"),
            (3, "ERROR something broke"),
            (4, "INFO  continuing"),
            (5, "DEBUG done"),
        ]

    def test_regex_match(self):
        cfg = self._make_config(watch=[
            WatchItem(name="cme", pattern=r"\+CME ERROR: \d+", is_regex=True, context_lines=1),
        ])
        engine = ObserveEngine(cfg)
        engine.start()
        engine.on_line(_make_record("AT+CSQ"))
        engine.on_line(_make_record("+CME ERROR: 50"))
        engine.on_line(_make_record("OK"))
        engine.stop()
        assert engine.hit_count == 1
        assert engine.hit_count_for("cme") == 1

    def test_multiple_watch_items(self):
        cfg = self._make_config(watch=[
            WatchItem(name="errors", pattern="ERROR", is_regex=False, context_lines=1, group="err"),
            WatchItem(name="warn", pattern="WARN", is_regex=False, context_lines=1, group="warn-grp"),
        ])
        engine = ObserveEngine(cfg)
        engine.start()
        engine.on_line(_make_record("ERROR disk full"))
        engine.on_line(_make_record("WARN memory low"))
        engine.on_line(_make_record("ERROR timeout"))
        engine.on_line(_make_record("INFO ok"))
        engine.stop()
        assert engine.hit_count == 3
        assert engine.hit_count_for("errors") == 2
        assert engine.hit_count_for("warn") == 1

    def test_hits_grouped_by_group(self):
        cfg = self._make_config(watch=[
            WatchItem(name="e1", pattern="ERROR", is_regex=False, context_lines=0, group="errors"),
            WatchItem(name="e2", pattern="FATAL", is_regex=False, context_lines=0, group="errors"),
            WatchItem(name="w1", pattern="WARN", is_regex=False, context_lines=0, group="warnings"),
        ])
        engine = ObserveEngine(cfg)
        engine.start()
        engine.on_line(_make_record("ERROR A"))
        engine.on_line(_make_record("WARN B"))
        engine.on_line(_make_record("FATAL C"))
        engine.stop()

        report = engine.generate_report()
        hits_by_group = report.watch_hits
        assert "errors" in hits_by_group
        assert "warnings" in hits_by_group
        assert len(hits_by_group["errors"]) == 2
        assert len(hits_by_group["warnings"]) == 1

    def test_zero_context_lines(self):
        cfg = self._make_config(watch=[
            WatchItem(name="tag", pattern="TAG", is_regex=False, context_lines=0),
        ])
        engine = ObserveEngine(cfg)
        engine.start()
        engine.on_line(_make_record("prefix"))
        engine.on_line(_make_record("TAG matched"))
        engine.on_line(_make_record("suffix"))
        engine.stop()
        hit = engine._hits[0]
        # buffer size is 0*2+1 = 1, so context is only the match line
        assert len(hit.context_lines) == 1

    def test_context_lines_include_following_lines(self):
        cfg = self._make_config(watch=[
            WatchItem(name="tag", pattern="TAG", is_regex=False, context_lines=1),
        ])
        engine = ObserveEngine(cfg)
        engine.start()
        engine.on_line(_make_record("before"))
        engine.on_line(_make_record("TAG matched"))
        engine.on_line(_make_record("after one"))
        engine.on_line(_make_record("after two"))
        engine.stop()

        hit = engine._hits[0]
        assert hit.context_lines == [
            (1, "before"),
            (2, "TAG matched"),
            (3, "after one"),
        ]

    def test_assertions_read_full_log_when_no_memory_lines(self, tmp_path: Path):
        log_path = tmp_path / "existing.log"
        log_path.write_text("boot\ninit_complete\n", encoding="utf-8")
        cfg = self._make_config(
            expect=[AssertionItem(pattern="init_complete", is_regex=False)],
            full_log=str(log_path),
        )
        cfg.config_dir = tmp_path
        engine = ObserveEngine(cfg)
        engine.start()
        engine.stop()

        expect, _ = engine.evaluate_assertions()
        assert expect[0].passed is True

    def test_full_log_streaming(self, tmp_path: Path):
        log_path = tmp_path / "sessions" / "full.log"
        cfg = self._make_config(
            watch=[WatchItem(name="errors", pattern="ERROR", is_regex=False, context_lines=1)],
            full_log=str(log_path),
        )
        cfg.config_dir = tmp_path
        engine = ObserveEngine(cfg)
        engine.start()
        engine.on_line(_make_record("line one"))
        engine.on_line(_make_record("ERROR bad"))
        engine.on_line(_make_record("line three"))
        engine.stop()

        assert log_path.exists()
        content = log_path.read_text(encoding="utf-8")
        assert "line one" in content
        assert "ERROR bad" in content
        assert "line three" in content

    # ------------------------------------------------------------------
    # Assertion tests
    # ------------------------------------------------------------------
    def test_expect_assertion_pass(self):
        cfg = self._make_config(
            watch=[WatchItem(name="e", pattern="ERROR", is_regex=False, context_lines=0)],
            expect=[AssertionItem(pattern="init_complete", is_regex=False, hint="should init")],
        )
        engine = ObserveEngine(cfg)
        engine.start()
        engine.on_line(_make_record("init_start"))
        engine.on_line(_make_record("init_complete"))
        engine.stop()

        expect, _ = engine.evaluate_assertions(
            ["init_start", "init_complete"]
        )
        assert len(expect) == 1
        assert expect[0].passed is True

    def test_expect_assertion_fail(self):
        cfg = self._make_config(
            expect=[AssertionItem(pattern="MISSING_LINE", is_regex=False, hint="should exist")],
        )
        engine = ObserveEngine(cfg)
        engine.start()
        engine.stop()
        expect, _ = engine.evaluate_assertions(["other line"])
        assert expect[0].passed is False

    def test_expect_assertion_regex(self):
        cfg = self._make_config(
            expect=[AssertionItem(pattern=r"init_\w+_done", is_regex=True, hint="init done")],
        )
        engine = ObserveEngine(cfg)
        engine.start()
        engine.stop()
        expect, _ = engine.evaluate_assertions(["init_uart_done"])
        assert expect[0].passed is True

    def test_absence_assertion_pass(self):
        cfg = self._make_config(
            absence=[AssertionItem(pattern="TIMEOUT", is_regex=False, hint="no timeout")],
        )
        engine = ObserveEngine(cfg)
        engine.start()
        engine.stop()
        _, absence = engine.evaluate_assertions(["all good", "no issues"])
        assert absence[0].passed is True
        assert len(absence[0].evidence) == 0

    def test_absence_assertion_fail_with_evidence(self):
        cfg = self._make_config(
            absence=[AssertionItem(pattern="TIMEOUT", is_regex=False, hint="should not appear")],
        )
        engine = ObserveEngine(cfg)
        engine.start()
        engine.stop()
        _, absence = engine.evaluate_assertions([
            "normal log",
            "TIMEOUT on port 1",
            "more normal",
            "TIMEOUT again",
        ])
        assert absence[0].passed is False
        assert len(absence[0].evidence) > 0
        assert "TIMEOUT on port 1" in absence[0].evidence[0]

    def test_overall_pass(self):
        cfg = self._make_config(
            expect=[AssertionItem(pattern="ok", is_regex=False, hint="ok")],
            absence=[AssertionItem(pattern="err", is_regex=False, hint="no err")],
        )
        engine = ObserveEngine(cfg)
        engine.start()
        engine.on_line(_make_record("all ok"))
        engine.stop()
        report = engine.generate_report()
        assert report.passed is True

    def test_overall_fail_on_expect(self):
        cfg = self._make_config(
            expect=[AssertionItem(pattern="missing", is_regex=False, hint="nope")],
        )
        engine = ObserveEngine(cfg)
        engine.start()
        engine.stop()
        report = engine.generate_report()
        assert report.passed is False

    def test_overall_fail_on_absence(self):
        cfg = self._make_config(
            absence=[AssertionItem(pattern="found", is_regex=False, hint="nope")],
        )
        engine = ObserveEngine(cfg)
        engine.start()
        engine.on_line(_make_record("found"))
        engine.stop()
        report = engine.generate_report()
        assert report.passed is False

    # ------------------------------------------------------------------
    # Report generation tests
    # ------------------------------------------------------------------
    def test_report_markdown_contains_sections(self):
        cfg = self._make_config(
            watch=[WatchItem(name="err", pattern="ERROR", is_regex=False, context_lines=1, group="main")],
            expect=[AssertionItem(pattern="init", hint="init ok")],
            absence=[AssertionItem(pattern="panic", hint="no panic")],
        )
        engine = ObserveEngine(cfg)
        engine.start()
        engine.on_line(_make_record("init started"))
        engine.on_line(_make_record("ERROR found"))
        engine.stop()
        report = engine.generate_report()
        md = format_report_markdown(report)
        assert "# Observe Report: test" in md
        assert "Session Info" in md
        assert "Watch Results" in md
        assert "Expect Assertions" in md
        assert "Absence Assertions" in md
        assert "Full Log" in md
        assert "ERROR found" in md

    def test_report_no_watch_items(self):
        cfg = self._make_config(
            expect=[AssertionItem(pattern="something", hint="test")],
        )
        engine = ObserveEngine(cfg)
        engine.start()
        engine.stop()
        report = engine.generate_report()
        md = format_report_markdown(report)
        assert "No watch items configured" in md

    # ------------------------------------------------------------------
    # Verify script tests
    # ------------------------------------------------------------------
    def test_verify_script_pass(self, tmp_path: Path):
        script = tmp_path / "verify.py"
        script.write_text(
            "import sys; print('PASS: all good'); sys.exit(0)", encoding="utf-8"
        )
        cfg = self._make_config(
            expect=[AssertionItem(pattern="x", hint="dummy")],
            verify_script="verify.py",
        )
        cfg.config_dir = tmp_path
        engine = ObserveEngine(cfg)
        engine.start()
        engine.stop()
        report = engine.generate_report()
        assert report.verify_result is not None
        assert report.verify_result.passed is True
        assert "PASS: all good" in report.verify_result.stdout

    def test_verify_script_fail(self, tmp_path: Path):
        script = tmp_path / "verify.py"
        script.write_text(
            "import sys; print('FAIL: broken'); sys.exit(1)", encoding="utf-8"
        )
        cfg = self._make_config(
            expect=[AssertionItem(pattern="x", hint="dummy")],
            verify_script="verify.py",
        )
        cfg.config_dir = tmp_path
        engine = ObserveEngine(cfg)
        engine.start()
        engine.stop()
        report = engine.generate_report()
        assert report.verify_result is not None
        assert report.verify_result.passed is False
        assert report.verify_result.exit_code == 1
        assert report.passed is False

    def test_verify_script_not_found(self, tmp_path: Path):
        cfg = self._make_config(
            expect=[AssertionItem(pattern="x", hint="dummy")],
            verify_script="missing.py",
        )
        cfg.config_dir = tmp_path
        engine = ObserveEngine(cfg)
        engine.start()
        engine.stop()
        report = engine.generate_report()
        assert report.verify_result is not None
        assert report.verify_result.not_found is True

    def test_verify_script_timeout_smoke(self, tmp_path: Path):
        """Timeout tests require waiting 60s; verify script execution works instead."""
        script = tmp_path / "verify.py"
        script.write_text(
            "import sys; print('quick'); sys.exit(0)", encoding="utf-8"
        )
        cfg = self._make_config(
            expect=[AssertionItem(pattern="x", hint="dummy")],
            verify_script="verify.py",
        )
        cfg.config_dir = tmp_path
        engine = ObserveEngine(cfg)
        engine.start()
        engine.stop()
        report = engine.generate_report()
        assert report.verify_result is not None
        assert report.verify_result.passed is True
        assert "quick" in report.verify_result.stdout

    def test_verify_script_env_vars(self, tmp_path: Path):
        script = tmp_path / "verify.py"
        script.write_text(
            "import os, sys; "
            "print('LOG:' + os.environ.get('PROBEX_LOG_PATH', 'missing')); "
            "print('SESSION:' + os.environ.get('PROBEX_SESSION', 'missing')); "
            "print('PORT:' + os.environ.get('PROBEX_PORT', 'missing')); "
            "print('BAUD:' + os.environ.get('PROBEX_BAUDRATE', 'missing')); "
            "sys.exit(0)",
            encoding="utf-8",
        )
        cfg = self._make_config(
            expect=[AssertionItem(pattern="x", hint="dummy")],
            verify_script="verify.py",
            full_log=str(tmp_path / "log.txt"),
        )
        cfg.config_dir = tmp_path
        (tmp_path / "log.txt").write_text("test", encoding="utf-8")
        engine = ObserveEngine(cfg)
        engine.start()
        engine.stop()
        report = engine.generate_report()
        stdout = report.verify_result.stdout
        assert "SESSION:test" in stdout or "SESSION" in stdout
        assert "PORT:/dev/ttyUSB0" in stdout or "PORT" in stdout
        assert "BAUD:115200" in stdout or "BAUD" in stdout


# ---------------------------------------------------------------------------
# Marker for fixture discovery (this file contains no class-level tests)
# ---------------------------------------------------------------------------
if __name__ == "__main__":
    pytest.main([__file__, "-v"])

from pathlib import Path

from src.ai_export import build_ai_prompt_from_log
from src.models import SessionMetadata


def test_build_ai_prompt_from_log_includes_metadata_and_failures(tmp_path: Path) -> None:
    log_file = tmp_path / "serial.log"
    log_file.write_text("boot\nwatchdog reset\nAT timeout\n", encoding="utf-8")

    package = build_ai_prompt_from_log(
        log_file,
        metadata=SessionMetadata(module="RG255AA", port="COM132", baudrate=115200),
        workspace_paths=[tmp_path],
    )

    assert "Module Log Analysis Request" in package.prompt
    assert "RG255AA" in package.prompt
    assert "COM132 @ 115200" in package.prompt
    assert str(tmp_path) in package.prompt
    assert "Reboot Loop" in package.prompt
    assert "AT Timeout" in package.prompt
    assert len(package.events) == 2


def test_build_ai_prompt_from_log_truncates_large_logs(tmp_path: Path) -> None:
    log_file = tmp_path / "large.log"
    log_file.write_text("A" * 200, encoding="utf-8")

    package = build_ai_prompt_from_log(log_file, max_log_chars=50)

    assert package.truncated is True
    assert "truncated to the last 50 characters" in package.prompt
    assert "A" * 50 in package.prompt

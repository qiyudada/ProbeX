from src.context_packer import ContextPacker
from src.models import SessionMetadata


def test_context_markdown_contains_failure_and_metadata(tmp_path) -> None:
    log_file = tmp_path / "session.log"
    log_file.write_text("boot ok\nKernel panic - not syncing\n", encoding="utf-8")

    packer = ContextPacker(window_radius=1)
    package = packer.build_from_log(
        log_file,
        metadata=SessionMetadata(module="RG255AA", sdk_version="v2.1"),
    )
    markdown = packer.to_markdown(package)

    assert "RG255AA" in markdown
    assert "Kernel Panic" in markdown
    assert "Kernel panic - not syncing" in markdown

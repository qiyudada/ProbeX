from datetime import datetime

from src.logging_utils import SessionLogger
from src.models import LogRecord


def test_session_logger_writes_direction_and_rotates(tmp_path) -> None:
    logger = SessionLogger(tmp_path, prefix="test", max_bytes=80)
    try:
        logger.write(LogRecord(datetime.now(), "hello"), direction="RX")
        logger.write_line("x" * 100)
    finally:
        logger.close()

    assert len(logger.paths) >= 2
    assert "[RX]" in logger.paths[0].read_text(encoding="utf-8")

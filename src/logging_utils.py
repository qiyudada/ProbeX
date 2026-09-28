from __future__ import annotations

from datetime import datetime
from pathlib import Path

from .models import LogRecord


class SessionLogger:
    """Append-only session logger for serial output."""

    def __init__(self, log_dir: Path, prefix: str = "session", max_bytes: int = 0) -> None:
        log_dir.mkdir(parents=True, exist_ok=True)
        stamp = datetime.now().strftime("%Y%m%d_%H%M%S")
        self._log_dir = log_dir
        self._prefix = prefix
        self._stamp = stamp
        self._index = 0
        self._max_bytes = max_bytes
        self.path = self._build_path()
        self.paths = [self.path]
        self._file = self.path.open("a", encoding="utf-8", buffering=1)

    def write(self, record: LogRecord, with_timestamp: bool = True, direction: str = "RX") -> None:
        line = record.format(with_timestamp=with_timestamp).rstrip("\r\n")
        if with_timestamp:
            line = line.replace("] ", f"] [{direction}] ", 1)
        else:
            line = f"[{direction}] {line}"
        self.write_line(line)

    def write_line(self, line: str) -> None:
        self._rotate_if_needed(len(line.encode("utf-8")) + 1)
        self._file.write(line.rstrip("\r\n") + "\n")

    def close(self) -> None:
        self._file.close()

    def _build_path(self) -> Path:
        suffix = f".{self._index}" if self._index else ""
        return self._log_dir / f"{self._prefix}_{self._stamp}{suffix}.log"

    def _rotate_if_needed(self, incoming_bytes: int) -> None:
        if self._max_bytes <= 0:
            return
        self._file.flush()
        current_size = self.path.stat().st_size if self.path.exists() else 0
        if current_size + incoming_bytes <= self._max_bytes:
            return

        self._file.close()
        self._index += 1
        self.path = self._build_path()
        self.paths.append(self.path)
        self._file = self.path.open("a", encoding="utf-8", buffering=1)

    def __enter__(self) -> "SessionLogger":
        return self

    def __exit__(self, *_: object) -> None:
        self.close()

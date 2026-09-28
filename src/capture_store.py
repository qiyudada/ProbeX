"""Capture bundles: raw bytes on disk, plus the metadata needed to trust them.

Every capture is a directory under :func:`provenance.capture_root`:

    captures/<capture_id>/raw.bin      the bytes exactly as they arrived
    captures/<capture_id>/lines.jsonl  decoded text + timestamp, one JSON per line
    captures/<capture_id>/meta.json    the Provenance record

``raw.bin`` is the ground truth and is never rewritten.  ``lines.jsonl`` is a
cache that can be rebuilt from it, so normalizing differently later (new ANSI
stripping rules, new timestamp formats) never requires re-running the capture.

Imports are content-addressed: the same log file imported twice resolves to the
same capture, so an agent calling ``log_grep`` in a loop does not accumulate
duplicate copies of a 50 MB log.
"""

from __future__ import annotations

import json
import shutil
from dataclasses import dataclass
from datetime import datetime
from pathlib import Path
from typing import Any, Iterable

from .provenance import (
    CaptureSource,
    DecodeStats,
    Gap,
    Provenance,
    capture_root,
    new_capture_id,
    sha256_bytes,
    sha256_file,
)

META_NAME = "meta.json"
RAW_NAME = "raw.bin"
LINES_NAME = "lines.jsonl"

IMPORT_ID_PREFIX = "imp-"
_HASH_PREFIX_CHARS = 16

#: In-process cache of decoded lines, keyed by capture id.  Bounded so a long
#: debugging session cannot pin every log it ever looked at in memory.
_LINES_CACHE: dict[str, tuple[float, list[RawLine]]] = {}
_LINES_CACHE_LIMIT = 4


class CaptureNotFound(LookupError):
    """Raised when a capture reference matches neither a capture nor a file."""


@dataclass(frozen=True)
class RawLine:
    """One decoded log line as stored on disk, before normalization."""

    line_no: int
    text: str
    timestamp: datetime | None = None
    raw_bytes: int = 0


class Capture:
    """A capture bundle on disk."""

    def __init__(self, capture_id: str, directory: Path, provenance: Provenance) -> None:
        self.capture_id = capture_id
        self.directory = directory
        self.provenance = provenance

    # ------------------------------------------------------------------
    # Paths
    # ------------------------------------------------------------------
    @property
    def raw_path(self) -> Path:
        return self.directory / RAW_NAME

    @property
    def lines_path(self) -> Path:
        return self.directory / LINES_NAME

    @property
    def meta_path(self) -> Path:
        return self.directory / META_NAME

    # ------------------------------------------------------------------
    # Reading
    # ------------------------------------------------------------------
    def read_raw(self) -> bytes:
        return self.raw_path.read_bytes() if self.raw_path.exists() else b""

    def read_lines(self) -> list[RawLine]:
        """Load the decoded lines cache, rebuilding it from raw bytes if absent.

        Cached in-process because an agent typically asks several questions
        (digest, then grep, then a slice) about the same capture in a row, and
        the MCP server is long-lived.
        """
        if not self.lines_path.exists():
            self.write_lines(decode_raw(self.read_raw()))

        try:
            stamp = self.lines_path.stat().st_mtime
        except OSError:
            return _read_jsonl(self.lines_path)

        cached = _LINES_CACHE.get(self.capture_id)
        if cached is not None and cached[0] == stamp:
            return cached[1]

        lines = _read_jsonl(self.lines_path)
        _LINES_CACHE[self.capture_id] = (stamp, lines)
        while len(_LINES_CACHE) > _LINES_CACHE_LIMIT:
            _LINES_CACHE.pop(next(iter(_LINES_CACHE)))
        return lines

    # ------------------------------------------------------------------
    # Writing
    # ------------------------------------------------------------------
    def write_lines(self, lines: Iterable[RawLine]) -> None:
        self.directory.mkdir(parents=True, exist_ok=True)
        with open(self.lines_path, "w", encoding="utf-8") as handle:
            for line in lines:
                handle.write(
                    json.dumps(
                        {
                            "line": line.line_no,
                            "ts": line.timestamp.isoformat(timespec="milliseconds")
                            if line.timestamp
                            else None,
                            "text": line.text,
                            "raw_bytes": line.raw_bytes,
                        },
                        ensure_ascii=False,
                    )
                    + "\n"
                )

    def save(self) -> None:
        self.directory.mkdir(parents=True, exist_ok=True)
        self.meta_path.write_text(
            json.dumps(self.provenance.to_dict(), ensure_ascii=False, indent=2),
            encoding="utf-8",
        )

    def delete(self) -> None:
        shutil.rmtree(self.directory, ignore_errors=True)

    def to_dict(self) -> dict[str, Any]:
        return {
            "capture_id": self.capture_id,
            "directory": str(self.directory),
            "provenance": self.provenance.to_dict(),
        }


class CaptureStore:
    """Read/write access to capture bundles under a root directory."""

    def __init__(self, root: Path | None = None) -> None:
        self.root = Path(root) if root is not None else capture_root()

    # ------------------------------------------------------------------
    # Creating
    # ------------------------------------------------------------------
    def create(
        self,
        *,
        raw: bytes,
        lines: list[RawLine],
        source: CaptureSource,
        started_at: datetime | None = None,
        ended_at: datetime | None = None,
        stopped_by: str = "eof",
        truncated: bool = False,
        error: str | None = None,
        decode: DecodeStats | None = None,
        gaps: list[Gap] | None = None,
        timeline: dict[str, Any] | None = None,
        capture_id: str | None = None,
    ) -> Capture:
        """Persist a new capture bundle and return it."""
        capture_id = capture_id or new_capture_id()
        directory = self.root / capture_id
        directory.mkdir(parents=True, exist_ok=True)

        raw_path = directory / RAW_NAME
        raw_path.write_bytes(raw)

        duration = 0.0
        if started_at is not None and ended_at is not None:
            duration = max(0.0, (ended_at - started_at).total_seconds())

        provenance = Provenance(
            capture_id=capture_id,
            source=source,
            started_at=started_at.isoformat(timespec="milliseconds") if started_at else None,
            ended_at=ended_at.isoformat(timespec="milliseconds") if ended_at else None,
            duration_s=duration,
            raw_path=str(raw_path.resolve()),
            raw_bytes=len(raw),
            raw_sha256=sha256_bytes(raw),
            lines_total=len(lines),
            truncated=truncated,
            stopped_by=stopped_by,
            decode=decode or DecodeStats(),
            gaps=gaps or [],
            timeline=timeline or {},
            error=error,
        )
        capture = Capture(capture_id, directory, provenance)
        capture.write_lines(lines)
        capture.save()
        return capture

    def import_file(
        self,
        path: Path,
        *,
        source: CaptureSource | None = None,
        capture_id: str | None = None,
    ) -> Capture:
        """Import an existing log file, reusing a previous import when identical.

        Content addressing is what keeps repeated ``log_*`` calls cheap: the
        same bytes always resolve to the same capture directory.
        """
        path = Path(path)
        if not path.exists():
            raise CaptureNotFound(f"Log file not found: {path}")

        digest = sha256_file(path)
        resolved_id = capture_id or f"{IMPORT_ID_PREFIX}{digest[:_HASH_PREFIX_CHARS]}"
        existing = self.get(resolved_id)
        if existing is not None:
            return existing

        raw = path.read_bytes()
        resolved_source = source or CaptureSource(kind="file")
        resolved_source.original_path = str(path.resolve())
        return self.create(
            raw=raw,
            lines=decode_raw(raw),
            source=resolved_source,
            started_at=datetime.fromtimestamp(path.stat().st_mtime),
            ended_at=datetime.fromtimestamp(path.stat().st_mtime),
            stopped_by="eof",
            capture_id=resolved_id,
        )

    def create_from_lines(
        self,
        lines: list[RawLine],
        *,
        source: CaptureSource,
        raw: bytes | None = None,
        **kwargs: Any,
    ) -> Capture:
        """Create a capture from already-decoded live records."""
        raw_bytes = raw if raw is not None else b"".join(
            line.text.encode("utf-8", errors="replace") + b"\n" for line in lines
        )
        return self.create(raw=raw_bytes, lines=lines, source=source, **kwargs)

    # ------------------------------------------------------------------
    # Reading
    # ------------------------------------------------------------------
    def get(self, capture_id: str) -> Capture | None:
        directory = self.root / capture_id
        meta_path = directory / META_NAME
        if not meta_path.exists():
            return None
        try:
            payload = json.loads(meta_path.read_text(encoding="utf-8"))
        except (OSError, json.JSONDecodeError):
            return None
        return Capture(capture_id, directory, Provenance.from_dict(payload))

    def list_captures(self, limit: int = 20) -> list[Capture]:
        if not self.root.exists():
            return []
        captures = [
            capture
            for entry in self.root.iterdir()
            if entry.is_dir() and (capture := self.get(entry.name)) is not None
        ]
        captures.sort(key=lambda item: item.provenance.started_at or "", reverse=True)
        return captures[: max(1, limit)]

    def resolve(self, ref: str) -> Capture:
        """Resolve a capture id *or* a log file path to a capture.

        Accepting both is deliberate: an agent that already has a log on disk
        should not have to import it by hand before asking questions about it,
        and a plain path still comes back wrapped in full provenance.
        """
        ref = str(ref).strip()
        if not ref:
            raise CaptureNotFound("Empty capture reference")

        direct = self.get(ref)
        if direct is not None:
            return direct

        candidate = Path(ref)
        if candidate.exists() and candidate.is_file():
            return self.import_file(candidate)

        raise CaptureNotFound(
            f"No capture {ref!r} in {self.root} and no such file. "
            "Use serial_capture to create one, or pass an existing log path."
        )


# ---------------------------------------------------------------------------
# Decoding
# ---------------------------------------------------------------------------


def decode_raw(raw: bytes, *, encoding: str = "utf-8") -> list[RawLine]:
    """Split raw bytes into lines, tolerating bad bytes and mixed line endings.

    Splitting on the *bytes* rather than on decoded text matters twice over:
    a UTF-8 newline can never appear inside a multi-byte character, so this is
    safe, and it keeps ``raw_bytes`` exact rather than recomputed from text
    that may already have lost information.

    Decoding failures are counted (see :func:`purity.normalize`), never
    silently swallowed -- the caller needs to know the text it is about to
    reason over is lossy.
    """
    lines: list[RawLine] = []
    for index, chunk in enumerate(raw.split(b"\n"), start=1):
        body = chunk[:-1] if chunk.endswith(b"\r") else chunk
        lines.append(
            RawLine(
                line_no=index,
                text=body.decode(encoding, errors="replace"),
                # Bytes of the line itself, excluding the terminator: this is
                # "how big is this line", not "how much did it cost on the wire".
                raw_bytes=len(body),
            )
        )
    # ``a\nb\n`` splits into ["a", "b", ""] -- the trailing piece is an
    # artifact of the final newline, not a line the module ever sent.
    if lines and lines[-1].raw_bytes == 0 and not lines[-1].text:
        lines.pop()
    return lines


def _read_jsonl(path: Path) -> list[RawLine]:
    lines: list[RawLine] = []
    with open(path, encoding="utf-8") as handle:
        for index, raw_line in enumerate(handle, start=1):
            raw_line = raw_line.strip()
            if not raw_line:
                continue
            try:
                payload = json.loads(raw_line)
            except json.JSONDecodeError:
                continue
            timestamp = payload.get("ts")
            lines.append(
                RawLine(
                    line_no=int(payload.get("line", index)),
                    text=str(payload.get("text", "")),
                    timestamp=datetime.fromisoformat(timestamp) if timestamp else None,
                    raw_bytes=int(payload.get("raw_bytes", 0)),
                )
            )
    return lines

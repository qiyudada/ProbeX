"""Capture provenance -- the trust envelope carried by every tool output.

Downstream consumers (Claude, OpenViking, ...) must be able to tell *what* was
captured, *where* it came from, and *what was lost* along the way.  A digest
without provenance is just a plausible-looking string; with provenance it is
evidence that can be deduplicated, cited and audited.

The rule this module exists to enforce: never let a degraded capture look like
a clean one.  Lost bytes, unanswered reads and silent time gaps all have to be
visible in the payload, not hidden in a log file nobody reads.
"""

from __future__ import annotations

import hashlib
import os
from dataclasses import asdict, dataclass, field
from datetime import datetime
from pathlib import Path
from typing import Any

from .workspace_paths import resolve_captures_dir

CAPTURE_DIR_ENV = "PROBEX_CAPTURE_DIR"
#: 2 added the session/holder fields to CaptureSource.  Older metas load fine --
#: the new fields default to None and ``to_dict`` drops them -- but a reader
#: comparing schema versions deserves to know the envelope grew.
SCHEMA_VERSION = 2
_HASH_CHUNK = 1 << 20

#: A gap at least this long is reported as a capture gap rather than jitter.
DEFAULT_GAP_THRESHOLD_S = 1.0


def capture_root() -> Path:
    """Directory holding capture bundles: raw bytes, normalized lines, meta."""

    override = os.environ.get(CAPTURE_DIR_ENV, "").strip()
    if override:
        return Path(override).expanduser()
    return resolve_captures_dir()


def new_capture_id() -> str:
    return f"{datetime.now():%Y%m%d-%H%M%S}-{os.urandom(3).hex()}"


def iso(moment: datetime | None) -> str | None:
    return moment.isoformat(timespec="milliseconds") if moment is not None else None


def sha256_bytes(data: bytes) -> str:
    return hashlib.sha256(data).hexdigest()


def sha256_file(path: Path) -> str:
    digest = hashlib.sha256()
    with open(path, "rb") as handle:
        for block in iter(lambda: handle.read(_HASH_CHUNK), b""):
            digest.update(block)
    return digest.hexdigest()


@dataclass
class CaptureSource:
    """Where the captured bytes physically came from."""

    kind: str = "file"
    """``live`` (read off a serial port) or ``file`` (imported from disk)."""

    port: str | None = None
    baudrate: int | None = None
    session_id: str | None = None
    """The desktop app session these bytes were read from, when there was one.

    A port alone does not identify a reading: the same ``/dev/ttyUSB0`` opened
    twice, at different times and by different parties, produces two captures
    that a provenance record could not tell apart.  Naming the session makes
    each reading a distinct, citable event.
    """

    holder: str | None = None
    """Who held the port while these bytes arrived: ``human`` or ``agent``.

    Set only where the answer is known rather than assumed.  A capture taken
    through the app's agent endpoint was by definition driven by the agent; a
    capture read directly by this process carries no claim either way, because
    whether a person or a script invoked the tool is not something it can see.
    """

    serial_number: str | None = None
    usb_path: str | None = None
    module_hint: str | None = None
    original_path: str | None = None
    """Set when ``kind == "file"``, so the origin is still traceable."""

    def to_dict(self) -> dict[str, Any]:
        return {key: value for key, value in asdict(self).items() if value is not None}

    @classmethod
    def from_dict(cls, raw: dict[str, Any]) -> CaptureSource:
        return cls(**{key: raw.get(key) for key in cls.__dataclass_fields__})


@dataclass
class DecodeStats:
    """How well the raw bytes decoded.  A high ratio means the text is lossy."""

    encoding: str = "utf-8"
    replacements: int = 0
    nonprintable: int = 0

    def to_dict(self) -> dict[str, Any]:
        return asdict(self)

    @classmethod
    def from_dict(cls, raw: dict[str, Any]) -> DecodeStats:
        return cls(**{key: raw.get(key, default) for key, default in _DECODE_DEFAULTS.items()})


_DECODE_DEFAULTS: dict[str, Any] = {"encoding": "utf-8", "replacements": 0, "nonprintable": 0}


@dataclass
class Gap:
    """A stretch of wall-clock time with no bytes on the wire."""

    after_line: int
    duration_s: float
    at: str | None = None

    def to_dict(self) -> dict[str, Any]:
        return {"after_line": self.after_line, "duration_s": round(self.duration_s, 3), "at": self.at}

    @classmethod
    def from_dict(cls, raw: dict[str, Any]) -> Gap:
        return cls(
            after_line=int(raw.get("after_line", 0)),
            duration_s=float(raw.get("duration_s", 0.0)),
            at=raw.get("at"),
        )


@dataclass
class Provenance:
    """Everything a consumer needs to decide whether to trust a capture."""

    capture_id: str
    source: CaptureSource
    started_at: str | None
    ended_at: str | None
    duration_s: float
    raw_path: str
    raw_bytes: int
    raw_sha256: str
    lines_total: int
    schema_version: int = SCHEMA_VERSION
    truncated: bool = False
    stopped_by: str = ""
    """Why collection ended: ``duration``, ``until_pattern``, ``max_bytes``,
    ``eof``, ``signal`` or ``error``."""

    gaps: list[Gap] = field(default_factory=list)
    decode: DecodeStats = field(default_factory=DecodeStats)
    timeline: dict[str, Any] = field(default_factory=dict)
    """``timestamps_present`` / ``timestamps_total`` / ``gap_threshold_s``.

    Without timestamps there is no way to tell a quiet module from a stalled
    capture, so a low ratio here is itself a trust signal.
    """

    error: str | None = None
    """Set when collection failed part-way; the capture may still hold bytes."""

    def trust_warnings(self) -> list[str]:
        """Reasons a consumer should treat this capture as incomplete.

        Empty list means: the bytes on the wire were fully decoded, the
        timeline is continuous, and nothing was dropped.
        """
        warnings: list[str] = []
        if self.error:
            warnings.append(f"Collection ended with an error: {self.error}")
        if self.decode.replacements:
            warnings.append(
                f"{self.decode.replacements} byte(s) could not be decoded and were replaced; "
                "the text is lossy at those positions."
            )
        if self.decode.nonprintable:
            warnings.append(
                f"{self.decode.nonprintable} non-printable byte(s) were dropped during line "
                "normalization (binary payloads in the stream)."
            )
        if self.gaps:
            longest = max(self.gaps, key=lambda gap: gap.duration_s)
            warnings.append(
                f"{len(self.gaps)} gap(s) in the capture timeline; longest "
                f"{longest.duration_s:.1f}s after line {longest.after_line}. "
                "The log is NOT continuous across those points."
            )
        if self.truncated:
            warnings.append("Capture stopped early and does not cover the full window requested.")
        if not self.lines_total:
            warnings.append("Capture holds no log lines; absence of a pattern proves nothing.")
        elif self.timeline and not self.timeline.get("timestamps_present"):
            warnings.append(
                "No line carried a usable timestamp, so a stalled capture cannot be told apart "
                "from a quiet module. Treat timing conclusions as unverified."
            )
        return warnings

    def to_dict(self, *, with_warnings: bool = True) -> dict[str, Any]:
        payload: dict[str, Any] = {
            "schema_version": self.schema_version,
            "capture_id": self.capture_id,
            "source": self.source.to_dict(),
            "started_at": self.started_at,
            "ended_at": self.ended_at,
            "duration_s": round(self.duration_s, 3),
            "raw_path": self.raw_path,
            "raw_bytes": self.raw_bytes,
            "raw_sha256": self.raw_sha256,
            "lines_total": self.lines_total,
            "truncated": self.truncated,
            "stopped_by": self.stopped_by,
            "gaps": [gap.to_dict() for gap in self.gaps],
            "decode": self.decode.to_dict(),
            "timeline": self.timeline,
            "error": self.error,
        }
        if with_warnings:
            payload["trust_warnings"] = self.trust_warnings()
        return payload

    @classmethod
    def from_dict(cls, raw: dict[str, Any]) -> Provenance:
        return cls(
            capture_id=str(raw.get("capture_id", "")),
            source=CaptureSource.from_dict(raw.get("source") or {}),
            started_at=raw.get("started_at"),
            ended_at=raw.get("ended_at"),
            duration_s=float(raw.get("duration_s", 0.0)),
            raw_path=str(raw.get("raw_path", "")),
            raw_bytes=int(raw.get("raw_bytes", 0)),
            raw_sha256=str(raw.get("raw_sha256", "")),
            lines_total=int(raw.get("lines_total", 0)),
            schema_version=int(raw.get("schema_version", SCHEMA_VERSION)),
            truncated=bool(raw.get("truncated", False)),
            stopped_by=str(raw.get("stopped_by", "")),
            gaps=[Gap.from_dict(item) for item in raw.get("gaps") or []],
            decode=DecodeStats.from_dict(raw.get("decode") or {}),
            timeline=dict(raw.get("timeline") or {}),
            error=raw.get("error"),
        )

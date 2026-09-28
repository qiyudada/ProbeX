from __future__ import annotations

from dataclasses import dataclass, field
from datetime import datetime
from pathlib import Path
from typing import Any


@dataclass(frozen=True)
class SerialConfig:
    """Runtime configuration for a serial connection."""

    port: str
    baudrate: int = 115200
    bytesize: int = 8
    parity: str = "N"
    stopbits: float = 1
    timeout: float = 0.2
    xonxoff: bool = False
    rtscts: bool = False
    dsrdtr: bool = False
    dtr: bool | None = None
    rts: bool | None = None


@dataclass(frozen=True)
class LogRecord:
    """One decoded serial log line with collection timestamp."""

    timestamp: datetime
    text: str
    raw: bytes = b""

    def format(self, with_timestamp: bool = True) -> str:
        if not with_timestamp:
            return self.text
        return f"[{self.timestamp.isoformat(timespec='milliseconds')}] {self.text}"


@dataclass(frozen=True)
class FailureEvent:
    """A matched failure pattern in a log stream."""

    pattern_id: str
    name: str
    severity: str
    line_number: int
    line: str
    hint: str
    timestamp: str | None = None


@dataclass
class SessionMetadata:
    """Metadata attached to one debugging session."""

    module: str | None = None
    sdk_version: str | None = None
    firmware: str | None = None
    port: str | None = None
    baudrate: int | None = None
    started_at: datetime = field(default_factory=datetime.now)
    extra: dict[str, Any] = field(default_factory=dict)


@dataclass(frozen=True)
class ContextPackage:
    """Structured context generated for an AI Agent or ticket."""

    metadata: SessionMetadata
    log_path: Path | None
    events: list[FailureEvent]
    window_lines: list[str]
    full_log_line_count: int


@dataclass(frozen=True)
class TrackedEvent:
    """One keyword match captured during real-time log tracking."""

    match_line_number: int
    timestamp: datetime
    match_line: str
    context_lines: list[tuple[int, str]]
    """List of (line_number, text) tuples for context window around match."""


@dataclass
class TrackingReport:
    """Structured report from a keyword tracking session."""

    metadata: SessionMetadata
    events: list[TrackedEvent]
    session_start: datetime
    session_end: datetime
    keyword: str
    window_size: int
    total_lines: int
    events_discarded: int = 0
    is_regex: bool = False


@dataclass(frozen=True)
class RemoteTarget:
    """Connection details for a remote protocol endpoint."""

    protocol: str
    host: str
    port: int
    username: str | None = None
    timeout: float = 10.0

    @property
    def address(self) -> str:
        return f"{self.host}:{self.port}"


@dataclass(frozen=True)
class RemoteCommandResult:
    """Structured result of one remote command execution."""

    command: str
    stdout: str
    stderr: str
    exit_code: int = 0

    @property
    def succeeded(self) -> bool:
        return self.exit_code == 0


@dataclass(frozen=True)
class RemotePathEntry:
    """One remote file-system entry returned by FTP/SFTP listing."""

    path: str
    is_dir: bool
    size: int | None = None
    modified_at: datetime | None = None


@dataclass(frozen=True)
class ObservedHit:
    """One pattern match captured during an observe session."""

    watch_name: str
    group: str
    line_number: int
    timestamp: datetime
    match_line: str
    context_lines: list[tuple[int, str]]
    """List of (line_number, text) tuples for the context window."""


@dataclass
class AssertionResult:
    """Result of one expect or absence assertion check."""

    pattern: str
    hint: str
    passed: bool
    evidence: list[str] = field(default_factory=list)
    """First few matching lines (for absence failures)."""


@dataclass
class VerifyScriptResult:
    """Result of running a verify script."""

    script_path: str
    passed: bool
    exit_code: int
    stdout: str = ""
    stderr: str = ""
    timeout: bool = False
    not_found: bool = False


@dataclass
class ObserveReport:
    """Structured report from an observe session."""

    session_name: str
    port: str
    baudrate: int
    duration_seconds: float
    total_lines: int
    watch_hits: dict[str, list[ObservedHit]]
    """Group name -> list of ObservedHit."""
    expect_results: list[AssertionResult] = field(default_factory=list)
    absence_results: list[AssertionResult] = field(default_factory=list)
    verify_result: VerifyScriptResult | None = None
    full_log_path: str = ""
    config_path: str = ""

    @property
    def passed(self) -> bool:
        if any(not r.passed for r in self.expect_results):
            return False
        if any(not r.passed for r in self.absence_results):
            return False
        if self.verify_result is not None and not self.verify_result.passed:
            return False
        return True

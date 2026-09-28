from __future__ import annotations

import re
from dataclasses import dataclass
from pathlib import Path

from .models import FailureEvent


@dataclass(frozen=True)
class FailurePattern:
    id: str
    name: str
    severity: str
    regex: re.Pattern[str]
    hint: str


DEFAULT_PATTERNS: tuple[FailurePattern, ...] = (
    FailurePattern(
        id="kernel_panic",
        name="Kernel Panic",
        severity="Critical",
        regex=re.compile(r"kernel panic|panic\s*:\s*|oops:", re.IGNORECASE),
        hint="保留 panic 前后日志、确认复现步骤，并提交完整串口日志。",
    ),
    FailurePattern(
        id="reboot_loop",
        name="Reboot Loop",
        severity="High",
        regex=re.compile(r"rebooting|resetting system|watchdog", re.IGNORECASE),
        hint="检查供电、看门狗、启动阶段重复位置，并截取连续两次重启日志。",
    ),
    FailurePattern(
        id="out_of_memory",
        name="Out Of Memory",
        severity="High",
        regex=re.compile(r"out of memory|oom-killer|allocation failed", re.IGNORECASE),
        hint="记录内存水位、进程列表和触发操作，必要时扩大问题时间窗。",
    ),
    FailurePattern(
        id="modem_crash",
        name="MODEM Crash",
        severity="Critical",
        regex=re.compile(r"modem crash|cp crash|subsys.*restart", re.IGNORECASE),
        hint="保留 crash 前后日志，确认 SIM/网络状态和最近 AT/API 操作。",
    ),
    FailurePattern(
        id="registration_fail",
        name="Network Registration Failure",
        severity="Medium",
        regex=re.compile(r"\+creg:\s*\d,\s*(0|2|3)|\+cgreg:\s*\d,\s*(0|2|3)", re.IGNORECASE),
        hint="检查 SIM、天线、信号强度、运营商和 APN 配置。",
    ),
    FailurePattern(
        id="at_timeout",
        name="AT Timeout",
        severity="Medium",
        regex=re.compile(r"at.*timeout|command timeout|no response", re.IGNORECASE),
        hint="确认命令发送换行、端口是否正确、模块是否忙或处于异常状态。",
    ),
    FailurePattern(
        id="ssh_auth_failed",
        name="SSH Authentication Failed",
        severity="High",
        regex=re.compile(r"authentication failed|permission denied \(publickey|password\)", re.IGNORECASE),
        hint="确认 SSH 用户名、密码/私钥、目标主机开放端口，以及主机指纹策略。",
    ),
    FailurePattern(
        id="telnet_login_failed",
        name="Telnet Login Failed",
        severity="High",
        regex=re.compile(r"login incorrect|authentication failed|telnet.*timeout", re.IGNORECASE),
        hint="确认 Telnet 账号密码、提示符配置以及服务端是否启用 Telnet 登录。",
    ),
    FailurePattern(
        id="ftp_permission_denied",
        name="FTP Permission Denied",
        severity="Medium",
        # The bare ``\b550\b`` this used to carry matched any number that
        # happened to equal 550 -- on a modem log that means retry counters,
        # addresses and signal levels all raise a spurious FTP failure.  An FTP
        # reply code is a whole line, so anchor it like one.
        regex=re.compile(
            r"^\s*550[ -]|(?:ftp|sftp).*(?:permission denied|login incorrect)|"
            r"(?:permission denied|login incorrect).*(?:ftp|sftp)",
            re.IGNORECASE | re.MULTILINE,
        ),
        hint="确认 FTP/SFTP 账号目录权限、目标路径是否存在，以及服务端是否允许对应操作。",
    ),
    FailurePattern(
        id="rdp_connection_failed",
        name="RDP Connection Failed",
        severity="High",
        regex=re.compile(r"rdp.*failed|nla.*failed|credssp|required|mstsc.*error", re.IGNORECASE),
        hint="确认 RDP 端口连通性、NLA/CredSSP 配置、账号权限以及本地客户端是否已安装。",
    ),
)


class FailureMatcher:
    """Offline matcher for known serial failure patterns."""

    def __init__(self, patterns: tuple[FailurePattern, ...] = DEFAULT_PATTERNS) -> None:
        self.patterns = patterns

    def scan_lines(self, lines: list[str]) -> list[FailureEvent]:
        events: list[FailureEvent] = []
        for line_number, line in enumerate(lines, start=1):
            for pattern in self.patterns:
                if pattern.regex.search(line):
                    events.append(
                        FailureEvent(
                            pattern_id=pattern.id,
                            name=pattern.name,
                            severity=pattern.severity,
                            line_number=line_number,
                            line=line.rstrip("\n"),
                            hint=pattern.hint,
                            timestamp=_extract_timestamp(line),
                        )
                    )
        return events

    def scan_file(self, path: Path) -> list[FailureEvent]:
        return self.scan_lines(path.read_text(encoding="utf-8", errors="replace").splitlines())


def _extract_timestamp(line: str) -> str | None:
    match = re.match(r"\[([^\]]+)\]", line)
    return match.group(1) if match else None

"""Hardware information collector for embedded debugging contexts.

Produces a structured snapshot of the host environment — serial devices,
USB modules, kernel modules, recent kernel messages — suitable for injection
into an AI prompt so that a local AI tool (Claude Code, etc.) understands the
hardware picture without needing to run commands itself.
"""

from __future__ import annotations

import json
import os
import re
import subprocess
import time
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any


# ── timeouts (seconds) ──────────────────────────────────────────────────────
_CMD_TIMEOUT = 5.0


# ── data model ───────────────────────────────────────────────────────────────


@dataclass
class HwinfoReport:
    """Collected hardware/environment information for a debugging session."""

    # system
    uname: str = ""
    os_release: str = ""
    hostname: str = ""

    # cpu / memory
    cpu_model: str = ""
    memory_total: str = ""

    # serial / tty devices
    tty_devices: list[str] = field(default_factory=list)

    # USB devices relevant to serial / modem debugging
    usb_serial: list[str] = field(default_factory=list)

    # PCI devices relevant to serial / UART
    pci_serial: list[str] = field(default_factory=list)

    # loaded kernel modules relevant to serial
    kernel_modules: list[str] = field(default_factory=list)

    # tail of dmesg filtered for serial / USB / modem keywords
    dmesg_serial: str = ""

    # disk usage
    disk_usage: str = ""

    # dmidecode system info (best-effort, may be empty on permission error)
    dmidecode_system: str = ""

    # metadata
    collected_at: str = ""
    errors: list[str] = field(default_factory=list)


# ── helpers ──────────────────────────────────────────────────────────────────


def _run(cmd: list[str], timeout: float = _CMD_TIMEOUT) -> tuple[str, str, int]:
    """Run *cmd*, return (stdout, stderr, exit_code).  Never raises."""
    try:
        p = subprocess.run(
            cmd,
            capture_output=True,
            text=True,
            timeout=timeout,
            env={**os.environ, "LC_ALL": "C"},
        )
        return p.stdout.strip(), p.stderr.strip(), p.returncode
    except FileNotFoundError:
        return "", f"command not found: {cmd[0]}", 127
    except subprocess.TimeoutExpired:
        return "", f"timeout after {timeout}s", 124
    except Exception as exc:
        return "", str(exc), 1


def _read_file(path: str) -> str:
    """Read a file, return its content or empty string on any error."""
    try:
        return Path(path).read_text(encoding="utf-8", errors="replace").strip()
    except Exception:
        return ""


def _lines(text: str) -> list[str]:
    """Split text into non-empty lines."""
    return [line for line in text.splitlines() if line.strip()]


# ── collectors ───────────────────────────────────────────────────────────────


def _collect_uname(report: HwinfoReport) -> None:
    stdout, stderr, code = _run(["uname", "-a"])
    if code == 0:
        report.uname = stdout


def _collect_os_release(report: HwinfoReport) -> None:
    text = _read_file("/etc/os-release")
    if text:
        # Extract the human-readable bits
        pretty = ""
        for line in text.splitlines():
            if line.startswith("PRETTY_NAME="):
                pretty = line.split("=", 1)[1].strip().strip('"')
            elif line.startswith("VERSION_ID="):
                pretty += (" " + line.split("=", 1)[1].strip().strip('"')) if pretty else ""
        report.os_release = pretty or text[:200]


def _collect_hostname(report: HwinfoReport) -> None:
    stdout, _, code = _run(["hostname"])
    if code == 0:
        report.hostname = stdout


def _collect_cpu(report: HwinfoReport) -> None:
    text = _read_file("/proc/cpuinfo")
    for line in text.splitlines():
        if line.startswith("model name"):
            report.cpu_model = line.split(":", 1)[1].strip()
            break
    # Also count cores
    cores = text.count("processor\t:")
    if cores and report.cpu_model:
        report.cpu_model = f"{report.cpu_model} ({cores} cores)"


def _collect_memory(report: HwinfoReport) -> None:
    text = _read_file("/proc/meminfo")
    for line in text.splitlines():
        if line.startswith("MemTotal:"):
            report.memory_total = line.split(":", 1)[1].strip()


def _collect_tty_devices(report: HwinfoReport) -> None:
    devices: list[str] = []

    # /dev/ttyUSB* and /dev/ttyACM*
    for pattern in ["/dev/ttyUSB*", "/dev/ttyACM*"]:
        stdout, _, code = _run(["sh", "-c", f"ls -la {pattern} 2>/dev/null"])
        if code == 0 and stdout.strip():
            for line in stdout.splitlines():
                devices.append(line.strip())

    # /dev/serial/by-id/ — more descriptive
    stdout, _, code = _run(["sh", "-c", "ls -la /dev/serial/by-id/ 2>/dev/null"])
    if code == 0 and stdout.strip():
        devices.append("--- by-id ---")
        for line in stdout.splitlines():
            devices.append(line.strip())

    report.tty_devices = devices


def _collect_usb_serial(report: HwinfoReport) -> None:
    stdout, _, code = _run(["lsusb"])
    if code != 0:
        return
    keywords = re.compile(
        r"serial|modem|quectel|sierra|telit|fibocom|simcom|u-blox|ftdi|cp210|ch341|pl2303|cdc.?acm",
        re.IGNORECASE,
    )
    matched = [line for line in _lines(stdout) if keywords.search(line)]
    if not matched:
        # If no match, at least try to list everything for the AI to see
        matched = _lines(stdout)[:30]
    report.usb_serial = matched


def _collect_pci_serial(report: HwinfoReport) -> None:
    stdout, _, code = _run(["lspci"])
    if code != 0:
        return
    keywords = re.compile(r"serial|uart|modem", re.IGNORECASE)
    report.pci_serial = [line for line in _lines(stdout) if keywords.search(line)]


def _collect_kernel_modules(report: HwinfoReport) -> None:
    stdout, _, code = _run(["lsmod"])
    if code != 0:
        return
    keywords = re.compile(
        r"usb_serial|cp210x|ch341|pl2303|option|qcserial|cdc_acm|ftdi_sio|usbserial",
        re.IGNORECASE,
    )
    report.kernel_modules = [line for line in _lines(stdout) if keywords.search(line)]


def _collect_dmesg(report: HwinfoReport) -> None:
    stdout, _, code = _run(
        ["sh", "-c", "dmesg 2>/dev/null | grep -iE 'tty|usb|serial|modem|cp210|ch341|pl2303|ftdi|qcserial|cdc.acm|option' | tail -50"]
    )
    if code == 0 and stdout.strip():
        report.dmesg_serial = stdout


def _collect_disk(report: HwinfoReport) -> None:
    stdout, _, code = _run(["df", "-h", "/"])
    if code == 0:
        report.disk_usage = stdout


def _collect_dmidecode(report: HwinfoReport) -> None:
    """Best-effort dmidecode — needs root, so failure is expected."""
    stdout, stderr, code = _run(["dmidecode", "-t", "system"])
    if code == 0:
        report.dmidecode_system = stdout
    elif "permission denied" in stderr.lower() or "root" in stderr.lower():
        report.errors.append("dmidecode requires root privileges — skipped")
    elif stderr:
        report.errors.append(f"dmidecode: {stderr[:120]}")


# ── public API ───────────────────────────────────────────────────────────────

_COLLECTORS = [
    _collect_uname,
    _collect_os_release,
    _collect_hostname,
    _collect_cpu,
    _collect_memory,
    _collect_tty_devices,
    _collect_usb_serial,
    _collect_pci_serial,
    _collect_kernel_modules,
    _collect_dmesg,
    _collect_disk,
    _collect_dmidecode,
]

# Simple in-process cache
_cache: dict[str, tuple[float, HwinfoReport]] = {}


def collect_hwinfo(*, cache_seconds: float = 120.0, cache_key: str = "default") -> HwinfoReport:
    """Collect hardware information.

    Results are cached for *cache_seconds* to avoid repeated subprocess spawns.
    Pass a distinct *cache_key* if you need separate cache slots.
    """
    now = time.time()
    if cache_key in _cache:
        cached_at, cached_report = _cache[cache_key]
        if now - cached_at < cache_seconds:
            return cached_report

    report = HwinfoReport(collected_at=time.strftime("%Y-%m-%dT%H:%M:%S%z"))
    for collector in _COLLECTORS:
        try:
            collector(report)
        except Exception as exc:
            report.errors.append(f"{collector.__name__}: {exc}")

    _cache[cache_key] = (now, report)
    return report


def format_hwinfo(report: HwinfoReport, fmt: str = "markdown") -> str:
    """Format a *HwinfoReport* as ``markdown``, ``json``, or ``text``."""
    if fmt == "json":
        return _format_json(report)
    if fmt == "markdown":
        return _format_markdown(report)
    return _format_text(report)


def format_hwinfo_markdown(report: HwinfoReport) -> str:
    """Convenience: format as Markdown for AI prompt injection."""
    return _format_markdown(report)


# ── formatters ───────────────────────────────────────────────────────────────


def _format_json(report: HwinfoReport) -> str:
    return json.dumps(_report_dict(report), indent=2, ensure_ascii=False)


def _report_dict(report: HwinfoReport) -> dict[str, Any]:
    return {
        "system": {
            "uname": report.uname,
            "os_release": report.os_release,
            "hostname": report.hostname,
        },
        "cpu": report.cpu_model,
        "memory": report.memory_total,
        "tty_devices": report.tty_devices,
        "usb_serial_devices": report.usb_serial,
        "pci_serial_devices": report.pci_serial,
        "kernel_modules": report.kernel_modules,
        "dmesg_serial": report.dmesg_serial,
        "disk_usage": report.disk_usage,
        "dmidecode_system": report.dmidecode_system,
        "collected_at": report.collected_at,
        "errors": report.errors,
    }


def _format_markdown(report: HwinfoReport) -> str:
    lines: list[str] = [
        "### Hardware / Environment",
        "",
        f"- **System**: {report.uname or 'N/A'}",
        f"- **OS**: {report.os_release or 'N/A'}",
        f"- **Hostname**: {report.hostname or 'N/A'}",
        f"- **CPU**: {report.cpu_model or 'N/A'}",
        f"- **Memory**: {report.memory_total or 'N/A'}",
    ]

    if report.tty_devices:
        lines.extend(["", "#### TTY / Serial Devices", "```text"])
        lines.extend(report.tty_devices)
        lines.append("```")

    if report.usb_serial:
        lines.extend(["", "#### USB Serial / Modem Devices", "```text"])
        lines.extend(report.usb_serial)
        lines.append("```")

    if report.pci_serial:
        lines.extend(["", "#### PCI Serial / UART Devices", "```text"])
        lines.extend(report.pci_serial)
        lines.append("```")

    if report.kernel_modules:
        lines.extend(["", "#### Kernel Modules (serial-related)", "```text"])
        lines.extend(report.kernel_modules)
        lines.append("```")

    if report.dmesg_serial:
        lines.extend(["", "#### Recent Kernel Messages (serial/USB)", "```text"])
        lines.append(report.dmesg_serial)
        lines.append("```")

    if report.disk_usage:
        lines.extend(["", "#### Disk Usage", "```text"])
        lines.append(report.disk_usage)
        lines.append("```")

    if report.dmidecode_system:
        lines.extend(["", "#### DMI / System Info", "```text"])
        lines.append(report.dmidecode_system)
        lines.append("```")

    if report.errors:
        lines.extend(["", "#### Collection Warnings"])
        for err in report.errors:
            lines.append(f"- ⚠ {err}")

    return "\n".join(lines)


def _format_text(report: HwinfoReport) -> str:
    """Plain-text tabular format for terminal display."""
    lines: list[str] = [
        "══════════════════════════════════════════════════════",
        "  Hardware / Environment Snapshot",
        f"  Collected: {report.collected_at or 'N/A'}",
        "══════════════════════════════════════════════════════",
        "",
        f"  System    : {report.uname or 'N/A'}",
        f"  OS        : {report.os_release or 'N/A'}",
        f"  Hostname  : {report.hostname or 'N/A'}",
        f"  CPU       : {report.cpu_model or 'N/A'}",
        f"  Memory    : {report.memory_total or 'N/A'}",
    ]

    for title, items in [
        ("TTY / Serial Devices", report.tty_devices),
        ("USB Serial / Modem Devices", report.usb_serial),
        ("PCI Serial / UART Devices", report.pci_serial),
        ("Kernel Modules (serial)", report.kernel_modules),
    ]:
        if items:
            lines.extend(["", f"  ── {title} ──"])
            for item in items:
                lines.append(f"  {item}")

    if report.dmesg_serial:
        lines.extend(["", "  ── Recent dmesg (serial/USB) ──"])
        lines.append(report.dmesg_serial)

    if report.disk_usage:
        lines.extend(["", "  ── Disk Usage ──"])
        lines.append(report.disk_usage)

    if report.errors:
        lines.extend(["", "  ⚠ Warnings:"])
        for e in report.errors:
            lines.append(f"    - {e}")

    return "\n".join(lines)

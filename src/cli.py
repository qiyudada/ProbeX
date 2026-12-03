from __future__ import annotations

import getpass
import base64
import binascii
import json
import os
import platform
import re
import select
import signal
import subprocess
import sys
import threading
import time
import ctypes

try:
    import grp  # type: ignore[import-not-found]
except ImportError:  # pragma: no cover - Windows does not ship this module.
    grp = None
try:
    import msvcrt  # type: ignore[import-not-found]
except ImportError:  # pragma: no cover - POSIX does not ship this module.
    msvcrt = None
try:
    import termios  # type: ignore[import-not-found]
    import tty  # type: ignore[import-not-found]
except ImportError:  # pragma: no cover - Windows does not ship these modules.
    termios = None  # type: ignore[assignment]
    tty = None  # type: ignore[assignment]
from collections import deque
from contextlib import nullcontext
from dataclasses import asdict, dataclass, field
from datetime import datetime
from pathlib import Path
from typing import Annotated, Any, Callable

from serial import SerialException
import typer
from rich.console import Console
from rich.layout import Layout
from rich.live import Live
from rich.markup import escape
from rich.panel import Panel
from rich.table import Table
from rich.text import Text

from . import __version__
from .ai_export import build_ai_prompt_from_log
from .context_packer import ContextPacker
from .hwinfo import collect_hwinfo, format_hwinfo
from .usb.descriptors import UsbDescriptor
from .usb.model import UsbNode, UsbTree
from .usb.roles import confidence_label
from .usb.tree import collect_usb_tree, devices_without_serial, format_tree_text, usb_device_summaries
from .failure_patterns import FailureMatcher
from .log_tracker import LogTracker
from .logging_utils import SessionLogger
from .models import RemoteCommandResult, RemotePathEntry, RemoteTarget, SerialConfig, SessionMetadata
from .observe import ObserveEngine, format_report_markdown
from .observe_config import dry_run_summary, parse_observe_config
from .tracking_report import save_report
from .protocols import FtpEngine, RdpEngine, SftpEngine, SshEngine, TelnetEngine
from .quick_commands import QuickCommandError, load_quick_commands
from .tools import skipped_manifests, tool_report
from .workspace_paths import (
    resolve_logs_dir,
    resolve_quick_command_file,
    resolve_sessions_dir,
    tool_manifest_roots,
)
from .serial_engine import SerialEngine, format_hex, parse_hex_bytes, usb_tree_or_none
from .serial_transfer import SerialTransferError, send_file as transfer_serial_file
from .skill_kb import SkillKnowledgeBase
from .sms_pdu_codec import decode_pdu, encode_pdu
from .settings import SETTING_META, AppSettings, find_env_path


def _configure_stdio_for_unicode() -> None:
    """Prefer UTF-8 stdio on Windows terminals to reduce Chinese mojibake."""

    if os.name != "nt":
        return

    for stream_name in ("stdin", "stdout", "stderr"):
        stream = getattr(sys, stream_name, None)
        reconfigure = getattr(stream, "reconfigure", None)
        if callable(reconfigure):
            try:
                reconfigure(encoding="utf-8", errors="replace")
            except ValueError:
                continue


_configure_stdio_for_unicode()

app = typer.Typer(
    help="probeX: serial collector and context packer.",
    no_args_is_help=True,
)
tool_app = typer.Typer(help="Remote protocol tools: SSH, Telnet, RDP, FTP, SFTP.")
ftp_app = typer.Typer(help="FTP file operations.")
sftp_app = typer.Typer(help="SFTP file operations.")
sms_app = typer.Typer(help="SMS utilities.")
sms_pdu_app = typer.Typer(help="SMS PDU encode/decode utilities.")
tool_app.add_typer(ftp_app, name="ftp")
tool_app.add_typer(sftp_app, name="sftp")
app.add_typer(tool_app, name="tool")
sms_app.add_typer(sms_pdu_app, name="pdu")
app.add_typer(sms_app, name="sms")
console = Console()


def default_quick_command_file() -> Path | None:
    """The workspace quick-command file, or None when it has not been created yet.

    ``monitor`` only reads: seeding the file is the VS Code extension's job, so a
    plain CLI run never writes to the workspace as a side effect.
    """

    candidate = resolve_quick_command_file()
    return candidate if candidate.exists() else None


def _resolve_log_dir(log_dir: Path | None, settings: AppSettings | None = None) -> Path:
    """Where protocol and session logs are written.

    An explicit ``--log-dir`` — or ``LOG_DIR`` in ``.env`` — is honoured as given.
    Only when neither is set does the path fall back to the workspace ``output/logs``.
    """

    if log_dir is not None:
        return log_dir
    if settings is not None and (configured := settings.get_str("LOG_DIR").strip()):
        return Path(configured).expanduser()
    return resolve_logs_dir()


LineEnding = Annotated[str, typer.Option(help="Line ending: none, cr, lf, crlf")]


def _version_callback(value: bool) -> None:
    if value:
        console.print(f"probex {__version__}")
        raise typer.Exit()


@app.callback()
def main(
    version: Annotated[
        bool,
        typer.Option(
            "--version",
            help="Show version and exit.",
            callback=_version_callback,
            is_eager=True,
        ),
    ] = False,
) -> None:
    _ = version


@app.command("list")
def list_ports(
    json_output: Annotated[bool, typer.Option("--json", help="Output machine-readable JSON")] = False,
    device_tree: Annotated[
        bool,
        typer.Option("--device-tree", help="Group serial ports by USB device tree/module instance"),
    ] = False,
    no_enrich: Annotated[
        bool,
        typer.Option("--no-enrich", help="Skip slow WMI module-name enrichment (fast listing)"),
    ] = False,
) -> None:
    """List available serial ports."""

    tree = usb_tree_or_none()
    ports = SerialEngine.list_available_ports(enrich=not no_enrich, usb_tree=tree)
    # Modules that are on the bus but expose no tty. Without these, a module in a
    # network-only USB composition (or one no driver claimed) is simply absent from
    # the listing, which reads as "not plugged in".
    portless = devices_without_serial(tree) if tree is not None else []
    if json_output:
        payload: object = (
            {
                "ports": ports,
                "groups": _build_device_tree_groups(ports),
                "devices_without_ports": portless,
            }
            if device_tree
            else ports
        )
        sys.stdout.write(json.dumps(payload, ensure_ascii=False, indent=2))
        sys.stdout.write("\n")
        return

    if not ports:
        console.print("[yellow]No serial ports found.[/yellow]")
        _print_portless_devices(portless)
        return

    if device_tree:
        for group in _build_device_tree_groups(ports):
            table = Table(title=f"Serial Ports - {group['name']}")
            table.add_column("Device", style="cyan")
            table.add_column("Name")
            table.add_column("Role")
            table.add_column("Description")
            table.add_column("VID:PID")
            table.add_column("Location")
            for item in group["ports"]:
                vid_pid = ":".join(part for part in [item.get("vid", ""), item.get("pid", "")] if part)
                table.add_row(
                    item["device"],
                    item.get("friendly_name", ""),
                    _role_cell(item),
                    item.get("description", ""),
                    vid_pid,
                    item.get("location_path", ""),
                )
            console.print(table)
        _print_portless_devices(portless)
        return

    table = Table(title="Available Serial Ports")
    table.add_column("Device", style="cyan")
    table.add_column("Name")
    table.add_column("Role")
    table.add_column("Description")
    table.add_column("VID:PID")
    table.add_column("Manufacturer")
    table.add_column("Product")
    table.add_column("Serial")
    table.add_column("HWID")
    for item in ports:
        vid_pid = ":".join(part for part in [item.get("vid", ""), item.get("pid", "")] if part)
        table.add_row(
            item["device"],
            item.get("friendly_name", ""),
            _role_cell(item),
            item["description"],
            vid_pid,
            item.get("manufacturer", ""),
            item.get("product", ""),
            item.get("serial_number", ""),
            item["hwid"],
        )
    console.print(table)


def _role_cell(port: dict[str, Any]) -> str:
    """The role as one cell: the label, and how sure the label is.

    The confidence is only spelled out when it is not ``high``, because a column where
    every row repeats "高" is a column the reader stops seeing. ``probex usb`` is where
    the full evidence lives; this is the index into it. The ``·`` separator is the one
    the tree's own label line already uses, so the two read the same.
    """

    label = str(port.get("role_label") or "")
    if not label:
        return ""
    confidence = str(port.get("role_confidence") or "")
    return label if confidence in ("", "high") else f"{label}·{confidence_label(confidence)}"


@app.command()
def doctor(
    port: Annotated[str | None, typer.Argument(help="Optional serial port to diagnose")] = None,
) -> None:
    """Diagnose local serial-port permissions."""

    console.print(f"Current user: [cyan]{_current_user()}[/cyan]")
    console.print(f"Groups: [cyan]{', '.join(_current_group_names())}[/cyan]")

    if port is None:
        console.print("\n[yellow]No port specified. Use `probex doctor /dev/ttyUSB0` for details.[/yellow]")
        return

    console.print(_port_permission_report(port))


@app.command()
def tools(
    json_output: Annotated[bool, typer.Option("--json", help="Output machine-readable JSON")] = False,
) -> None:
    """Show the external programs features delegate to, and whether they are installed.

    Several capabilities are not implemented in-process: ZMODEM sending, the SSH/SFTP
    transports, RDP launch, and Windows device enumeration all run a third-party program.
    Each is declared by a manifest, so a project can point one at a vendor build without
    patching this tool. This command reports what is declared, where it resolved from, and
    what to install when it is missing.
    """

    report = tool_report()
    skipped = skipped_manifests()

    if json_output:
        payload = {
            "roots": [str(root) for root in tool_manifest_roots()],
            "tools": [
                {
                    "name": item.manifest.name,
                    "provides": list(item.manifest.provides),
                    "description": item.manifest.description,
                    "feature": item.manifest.feature,
                    "available": item.available,
                    "executable": item.executable,
                    "missing_reason": None if item.available else item.missing_reason(),
                    "install_hint": item.manifest.install_hint,
                    "manifest_path": str(item.manifest.manifest_path),
                }
                for item in report
            ],
            "skipped_manifests": [str(path) for path in skipped],
        }
        sys.stdout.write(json.dumps(payload, ensure_ascii=False, indent=2))
        sys.stdout.write("\n")
        return

    if not report:
        console.print("[yellow]No tool manifests found.[/yellow]")
    else:
        table = Table(title="External tools")
        table.add_column("Tool", style="cyan")
        table.add_column("Provides")
        table.add_column("Status")
        table.add_column("Used by")
        missing: list[str] = []
        for item in report:
            if item.available:
                status = f"[green]ok[/green] {item.executable}"
            else:
                status = f"[red]missing[/red] {item.missing_reason()}"
                missing.append(item.manifest.name)
            table.add_row(
                item.manifest.name,
                ", ".join(item.manifest.provides),
                status,
                item.manifest.feature or item.manifest.description,
            )
        console.print(table)

        if missing:
            console.print("\n[bold]To install the missing ones:[/bold]")
            for item in report:
                if item.manifest.install_hint and item.manifest.name in missing:
                    console.print(f"  [cyan]{item.manifest.name}[/cyan]: {item.manifest.install_hint}")

        console.print(
            "\n[yellow]Override any entry by creating a manifest of the same name in the "
            "workspace tools/ directory.[/yellow]"
        )

    # Paths are printed unwrapped: a wrapped path cannot be copied out of the terminal,
    # which is the only thing a user wants to do with it.
    for path in skipped:
        console.print(f"Skipped (not valid TOML): {path}", style="red", soft_wrap=True)

    console.print("\nManifest search path:")
    for index, root in enumerate(tool_manifest_roots(), start=1):
        if root.is_dir():
            console.print(f"  {index}. {root}", soft_wrap=True)
        else:
            console.print(f"  {index}. {root} (absent)", style="dim", soft_wrap=True)


@tool_app.command("ssh")
def tool_ssh(
    host: Annotated[str, typer.Argument(help="SSH server hostname or IP")],
    command: Annotated[str, typer.Option("--command", "-c", help="Remote command to execute")],
    user: Annotated[str | None, typer.Option("--user", "-u", help="SSH username")] = None,
    password: Annotated[str | None, typer.Option("--password", help="SSH password")] = None,
    port: Annotated[int, typer.Option(help="SSH port")] = 22,
    timeout: Annotated[float, typer.Option(help="Connection timeout in seconds")] = 10.0,
    key_file: Annotated[Path | None, typer.Option(help="Private key path")] = None,
    strict_host_key_checking: Annotated[
        bool,
        typer.Option(
            "--strict-host-key-checking/--no-strict-host-key-checking",
            help="Enforce known-host verification.",
        ),
    ] = False,
    get_pty: Annotated[bool, typer.Option(help="Request a PTY before running the command")] = False,
    log_dir: Annotated[
        Path | None,
        typer.Option(help="Directory for protocol logs (default: output/logs in the workspace)"),
    ] = None,
    log_enabled: Annotated[bool, typer.Option("--log/--no-log", help="Enable/disable command log file")] = True,
) -> None:
    """Run a one-shot SSH command and save the transcript."""

    logger = _open_protocol_logger(_resolve_log_dir(log_dir, _load_settings_defaults()), "ssh", host, log_enabled)
    try:
        result = SshEngine(
            target=_build_remote_target("ssh", host, port, user, timeout),
            password=password,
            key_filename=key_file,
            strict_host_key_checking=strict_host_key_checking,
        ).run(command, get_pty=get_pty)
    except RuntimeError as exc:
        _close_logger(logger)
        console.print(f"[red]{exc}[/red]")
        raise typer.Exit(code=1) from exc

    _write_remote_result_log(logger, protocol="ssh", target=f"{host}:{port}", result=result)
    _close_logger(logger)
    _print_remote_result(result)


@tool_app.command("telnet")
def tool_telnet(
    host: Annotated[str, typer.Argument(help="Telnet server hostname or IP")],
    command: Annotated[str, typer.Option("--command", "-c", help="Remote command to execute")],
    user: Annotated[str | None, typer.Option("--user", "-u", help="Telnet username")] = None,
    password: Annotated[str | None, typer.Option("--password", help="Telnet password")] = None,
    port: Annotated[int, typer.Option(help="Telnet port")] = 23,
    timeout: Annotated[float, typer.Option(help="Connection/read timeout in seconds")] = 10.0,
    prompt: Annotated[str, typer.Option(help="Shell prompt used to know when command output ends")] = "# ",
    login_prompt: Annotated[str, typer.Option(help="Login prompt text")] = "login: ",
    password_prompt: Annotated[str, typer.Option(help="Password prompt text")] = "Password: ",
    encoding: Annotated[str, typer.Option(help="Text encoding for remote output")] = "utf-8",
    log_dir: Annotated[
        Path | None,
        typer.Option(help="Directory for protocol logs (default: output/logs in the workspace)"),
    ] = None,
    log_enabled: Annotated[bool, typer.Option("--log/--no-log", help="Enable/disable command log file")] = True,
) -> None:
    """Run a one-shot Telnet command and save the transcript."""

    logger = _open_protocol_logger(_resolve_log_dir(log_dir, _load_settings_defaults()), "telnet", host, log_enabled)
    try:
        result = TelnetEngine(
            target=_build_remote_target("telnet", host, port, user, timeout),
            password=password,
            prompt=prompt,
            login_prompt=login_prompt,
            password_prompt=password_prompt,
            encoding=encoding,
        ).run(command)
    except (ConnectionError, TimeoutError, RuntimeError) as exc:
        _close_logger(logger)
        console.print(f"[red]{exc}[/red]")
        raise typer.Exit(code=1) from exc

    _write_remote_result_log(logger, protocol="telnet", target=f"{host}:{port}", result=result)
    _close_logger(logger)
    _print_remote_result(result)


@tool_app.command("rdp")
def tool_rdp(
    host: Annotated[str, typer.Argument(help="RDP server hostname or IP")],
    user: Annotated[str | None, typer.Option("--user", "-u", help="RDP username")] = None,
    password: Annotated[str | None, typer.Option("--password", help="RDP password (xfreerdp only)")] = None,
    port: Annotated[int, typer.Option(help="RDP port")] = 3389,
    fullscreen: Annotated[bool, typer.Option("--fullscreen/--windowed", help="Launch in fullscreen mode")] = False,
    print_command: Annotated[
        bool,
        typer.Option("--print-command", help="Only print the underlying native client command."),
    ] = False,
) -> None:
    """Launch a native RDP client command for the target host."""

    engine = RdpEngine(
        target=_build_remote_target("rdp", host, port, user, timeout=10.0),
        password=password,
        fullscreen=fullscreen,
    )
    command = engine.build_command()
    console.print(f"[cyan]Native client:[/cyan] {_format_subprocess_command(command)}")

    if print_command:
        return

    try:
        process = engine.launch()
    except FileNotFoundError as exc:
        console.print(
            "[red]No native RDP client found.[/red] "
            f"Expected command: {_format_subprocess_command(command)}"
        )
        raise typer.Exit(code=1) from exc

    console.print(
        f"[green]RDP client launched for {host}:{port}[/green] "
        f"(pid={getattr(process, 'pid', 'unknown')})"
    )


@ftp_app.command("ls")
def ftp_ls(
    host: Annotated[str, typer.Argument(help="FTP server hostname or IP")],
    user: Annotated[str | None, typer.Option("--user", "-u", help="FTP username")] = None,
    password: Annotated[str | None, typer.Option("--password", help="FTP password")] = None,
    port: Annotated[int, typer.Option(help="FTP port")] = 21,
    timeout: Annotated[float, typer.Option(help="Connection timeout in seconds")] = 10.0,
    remote_path: Annotated[str, typer.Option("--path", help="Remote directory path")] = ".",
    passive: Annotated[bool, typer.Option("--passive/--active", help="Use passive FTP mode")] = True,
    output_json: bool = typer.Option(False, "--json", help="Print machine-readable JSON"),
) -> None:
    """List a remote FTP directory."""

    entries = FtpEngine(
        target=_build_remote_target("ftp", host, port, user, timeout),
        password=password,
        passive=passive,
    ).list_dir(remote_path)
    if output_json:
        _print_remote_entries_json(entries, remote_path, protocol="FTP")
        return
    _print_remote_entries(entries, remote_path, protocol="FTP")


@ftp_app.command("upload")
def ftp_upload(
    host: Annotated[str, typer.Argument(help="FTP server hostname or IP")],
    local_path: Annotated[Path, typer.Argument(help="Local file to upload")],
    remote_path: Annotated[str, typer.Argument(help="Remote file path")],
    user: Annotated[str | None, typer.Option("--user", "-u", help="FTP username")] = None,
    password: Annotated[str | None, typer.Option("--password", help="FTP password")] = None,
    port: Annotated[int, typer.Option(help="FTP port")] = 21,
    timeout: Annotated[float, typer.Option(help="Connection timeout in seconds")] = 10.0,
    passive: Annotated[bool, typer.Option("--passive/--active", help="Use passive FTP mode")] = True,
) -> None:
    """Upload a local file via FTP."""

    FtpEngine(
        target=_build_remote_target("ftp", host, port, user, timeout),
        password=password,
        passive=passive,
    ).upload(local_path, remote_path)
    console.print(f"[green]Uploaded[/green] {local_path} -> ftp://{host}:{port}/{remote_path}")


@ftp_app.command("download")
def ftp_download(
    host: Annotated[str, typer.Argument(help="FTP server hostname or IP")],
    remote_path: Annotated[str, typer.Argument(help="Remote file path")],
    local_path: Annotated[Path, typer.Argument(help="Local file path")],
    user: Annotated[str | None, typer.Option("--user", "-u", help="FTP username")] = None,
    password: Annotated[str | None, typer.Option("--password", help="FTP password")] = None,
    port: Annotated[int, typer.Option(help="FTP port")] = 21,
    timeout: Annotated[float, typer.Option(help="Connection timeout in seconds")] = 10.0,
    passive: Annotated[bool, typer.Option("--passive/--active", help="Use passive FTP mode")] = True,
) -> None:
    """Download a remote file via FTP."""

    FtpEngine(
        target=_build_remote_target("ftp", host, port, user, timeout),
        password=password,
        passive=passive,
    ).download(remote_path, local_path)
    console.print(f"[green]Downloaded[/green] ftp://{host}:{port}/{remote_path} -> {local_path}")


@ftp_app.command("delete")
def ftp_delete(
    host: Annotated[str, typer.Argument(help="FTP server hostname or IP")],
    remote_path: Annotated[str, typer.Argument(help="Remote file path to delete")],
    user: Annotated[str | None, typer.Option("--user", "-u", help="FTP username")] = None,
    password: Annotated[str | None, typer.Option("--password", help="FTP password")] = None,
    port: Annotated[int, typer.Option(help="FTP port")] = 21,
    timeout: Annotated[float, typer.Option(help="Connection timeout in seconds")] = 10.0,
    passive: Annotated[bool, typer.Option("--passive/--active", help="Use passive FTP mode")] = True,
) -> None:
    """Delete a remote file via FTP."""

    FtpEngine(
        target=_build_remote_target("ftp", host, port, user, timeout),
        password=password,
        passive=passive,
    ).delete(remote_path)
    console.print(f"[green]Deleted[/green] ftp://{host}:{port}/{remote_path}")


@sftp_app.command("ls")
def sftp_ls(
    host: Annotated[str, typer.Argument(help="SFTP server hostname or IP")],
    user: Annotated[str | None, typer.Option("--user", "-u", help="SFTP username")] = None,
    password: Annotated[str | None, typer.Option("--password", help="SFTP password")] = None,
    port: Annotated[int, typer.Option(help="SFTP port")] = 22,
    timeout: Annotated[float, typer.Option(help="Connection timeout in seconds")] = 10.0,
    remote_path: Annotated[str, typer.Option("--path", help="Remote directory path")] = ".",
    key_file: Annotated[Path | None, typer.Option(help="Private key path")] = None,
    control_path: Annotated[Path | None, typer.Option("--control-path", help="OpenSSH control socket path")] = None,
    strict_host_key_checking: Annotated[
        bool,
        typer.Option(
            "--strict-host-key-checking/--no-strict-host-key-checking",
            help="Enforce known-host verification.",
        ),
    ] = False,
    output_json: bool = typer.Option(False, "--json", help="Print machine-readable JSON"),
) -> None:
    """List a remote SFTP directory."""

    entries = SftpEngine(
        target=_build_remote_target("sftp", host, port, user, timeout),
        password=password,
        key_filename=key_file,
        control_path=control_path,
        strict_host_key_checking=strict_host_key_checking,
    ).list_dir(remote_path)
    if output_json:
        _print_remote_entries_json(entries, remote_path, protocol="SFTP")
        return
    _print_remote_entries(entries, remote_path, protocol="SFTP")


@sftp_app.command("upload")
def sftp_upload(
    host: Annotated[str, typer.Argument(help="SFTP server hostname or IP")],
    local_path: Annotated[Path, typer.Argument(help="Local file or directory to upload")],
    remote_path: Annotated[str, typer.Argument(help="Remote destination path")],
    user: Annotated[str | None, typer.Option("--user", "-u", help="SFTP username")] = None,
    password: Annotated[str | None, typer.Option("--password", help="SFTP password")] = None,
    port: Annotated[int, typer.Option(help="SFTP port")] = 22,
    timeout: Annotated[float, typer.Option(help="Connection timeout in seconds")] = 10.0,
    key_file: Annotated[Path | None, typer.Option(help="Private key path")] = None,
    control_path: Annotated[Path | None, typer.Option("--control-path", help="OpenSSH control socket path")] = None,
    strict_host_key_checking: Annotated[
        bool,
        typer.Option(
            "--strict-host-key-checking/--no-strict-host-key-checking",
            help="Enforce known-host verification.",
        ),
    ] = False,
    recursive: Annotated[
        bool,
        typer.Option("--recursive", "-r", help="Upload a directory's contents into REMOTE_PATH"),
    ] = False,
    output_json: bool = typer.Option(False, "--json", help="Print machine-readable JSON"),
) -> None:
    """Upload a local file via SFTP."""

    SftpEngine(
        target=_build_remote_target("sftp", host, port, user, timeout),
        password=password,
        key_filename=key_file,
        control_path=control_path,
        strict_host_key_checking=strict_host_key_checking,
    ).upload(local_path, remote_path, recursive=recursive)
    if output_json:
        console.print_json(
            data={
                "ok": True,
                "protocol": "sftp",
                "localPath": str(local_path),
                "remotePath": remote_path,
                "recursive": recursive,
            }
        )
        return
    console.print(f"[green]Uploaded[/green] {local_path} -> sftp://{host}:{port}/{remote_path}")


@sftp_app.command("download")
def sftp_download(
    host: Annotated[str, typer.Argument(help="SFTP server hostname or IP")],
    remote_path: Annotated[str, typer.Argument(help="Remote file or directory path")],
    local_path: Annotated[Path, typer.Argument(help="Local destination path")],
    user: Annotated[str | None, typer.Option("--user", "-u", help="SFTP username")] = None,
    password: Annotated[str | None, typer.Option("--password", help="SFTP password")] = None,
    port: Annotated[int, typer.Option(help="SFTP port")] = 22,
    timeout: Annotated[float, typer.Option(help="Connection timeout in seconds")] = 10.0,
    key_file: Annotated[Path | None, typer.Option(help="Private key path")] = None,
    control_path: Annotated[Path | None, typer.Option("--control-path", help="OpenSSH control socket path")] = None,
    strict_host_key_checking: Annotated[
        bool,
        typer.Option(
            "--strict-host-key-checking/--no-strict-host-key-checking",
            help="Enforce known-host verification.",
        ),
    ] = False,
    recursive: Annotated[
        bool,
        typer.Option("--recursive", "-r", help="Download a directory's contents into LOCAL_PATH"),
    ] = False,
    output_json: bool = typer.Option(False, "--json", help="Print machine-readable JSON"),
) -> None:
    """Download a remote file via SFTP."""

    SftpEngine(
        target=_build_remote_target("sftp", host, port, user, timeout),
        password=password,
        key_filename=key_file,
        control_path=control_path,
        strict_host_key_checking=strict_host_key_checking,
    ).download(remote_path, local_path, recursive=recursive)
    if output_json:
        console.print_json(
            data={
                "ok": True,
                "protocol": "sftp",
                "remotePath": remote_path,
                "localPath": str(local_path),
                "recursive": recursive,
            }
        )
        return
    console.print(f"[green]Downloaded[/green] sftp://{host}:{port}/{remote_path} -> {local_path}")


@sftp_app.command("delete")
def sftp_delete(
    host: Annotated[str, typer.Argument(help="SFTP server hostname or IP")],
    remote_path: Annotated[str, typer.Argument(help="Remote file path to delete")],
    user: Annotated[str | None, typer.Option("--user", "-u", help="SFTP username")] = None,
    password: Annotated[str | None, typer.Option("--password", help="SFTP password")] = None,
    port: Annotated[int, typer.Option(help="SFTP port")] = 22,
    timeout: Annotated[float, typer.Option(help="Connection timeout in seconds")] = 10.0,
    key_file: Annotated[Path | None, typer.Option(help="Private key path")] = None,
    control_path: Annotated[Path | None, typer.Option("--control-path", help="OpenSSH control socket path")] = None,
    strict_host_key_checking: Annotated[
        bool,
        typer.Option(
            "--strict-host-key-checking/--no-strict-host-key-checking",
            help="Enforce known-host verification.",
        ),
    ] = False,
    recursive: Annotated[
        bool,
        typer.Option("--recursive", "-r", help="Delete a directory and everything in it"),
    ] = False,
    output_json: bool = typer.Option(False, "--json", help="Print machine-readable JSON"),
) -> None:
    """Delete a remote file via SFTP."""

    SftpEngine(
        target=_build_remote_target("sftp", host, port, user, timeout),
        password=password,
        key_filename=key_file,
        control_path=control_path,
        strict_host_key_checking=strict_host_key_checking,
    ).delete(remote_path, recursive=recursive)
    if output_json:
        console.print_json(
            data={"ok": True, "remotePath": remote_path, "recursive": recursive}
        )
        return
    console.print(f"[green]Deleted[/green] sftp://{host}:{port}/{remote_path}")


@sftp_app.command("mkdir")
def sftp_mkdir(
    host: Annotated[str, typer.Argument(help="SFTP server hostname or IP")],
    remote_path: Annotated[str, typer.Argument(help="Remote directory path to create")],
    user: Annotated[str | None, typer.Option("--user", "-u", help="SFTP username")] = None,
    password: Annotated[str | None, typer.Option("--password", help="SFTP password")] = None,
    port: Annotated[int, typer.Option(help="SFTP port")] = 22,
    timeout: Annotated[float, typer.Option(help="Connection timeout in seconds")] = 10.0,
    key_file: Annotated[Path | None, typer.Option(help="Private key path")] = None,
    control_path: Annotated[Path | None, typer.Option("--control-path", help="OpenSSH control socket path")] = None,
    strict_host_key_checking: Annotated[
        bool,
        typer.Option(
            "--strict-host-key-checking/--no-strict-host-key-checking",
            help="Enforce known-host verification.",
        ),
    ] = False,
    parents: Annotated[
        bool,
        typer.Option("--parents", "-p", help="Create missing parents and keep existing directories"),
    ] = False,
    output_json: bool = typer.Option(False, "--json", help="Print machine-readable JSON"),
) -> None:
    """Create a remote directory via SFTP."""

    SftpEngine(
        target=_build_remote_target("sftp", host, port, user, timeout),
        password=password,
        key_filename=key_file,
        control_path=control_path,
        strict_host_key_checking=strict_host_key_checking,
    ).mkdir(remote_path, parents=parents)
    if output_json:
        console.print_json(data={"ok": True, "path": remote_path, "parents": parents})
        return
    console.print(f"[green]Created[/green] sftp://{host}:{port}/{remote_path}")


@sftp_app.command("rename")
def sftp_rename(
    host: Annotated[str, typer.Argument(help="SFTP server hostname or IP")],
    remote_path: Annotated[str, typer.Argument(help="Remote path to rename")],
    new_path: Annotated[str, typer.Argument(help="New remote path")],
    user: Annotated[str | None, typer.Option("--user", "-u", help="SFTP username")] = None,
    password: Annotated[str | None, typer.Option("--password", help="SFTP password")] = None,
    port: Annotated[int, typer.Option(help="SFTP port")] = 22,
    timeout: Annotated[float, typer.Option(help="Connection timeout in seconds")] = 10.0,
    key_file: Annotated[Path | None, typer.Option(help="Private key path")] = None,
    control_path: Annotated[Path | None, typer.Option("--control-path", help="OpenSSH control socket path")] = None,
    strict_host_key_checking: Annotated[
        bool,
        typer.Option(
            "--strict-host-key-checking/--no-strict-host-key-checking",
            help="Enforce known-host verification.",
        ),
    ] = False,
    output_json: bool = typer.Option(False, "--json", help="Print machine-readable JSON"),
) -> None:
    """Rename a remote entry via SFTP (same directory, same filesystem)."""

    SftpEngine(
        target=_build_remote_target("sftp", host, port, user, timeout),
        password=password,
        key_filename=key_file,
        control_path=control_path,
        strict_host_key_checking=strict_host_key_checking,
    ).rename(remote_path, new_path)
    if output_json:
        console.print_json(data={"ok": True, "fromPath": remote_path, "toPath": new_path})
        return
    console.print(f"[green]Renamed[/green] sftp://{host}:{port}/{remote_path} -> {new_path}")


@sftp_app.command("move")
def sftp_move(
    host: Annotated[str, typer.Argument(help="SFTP server hostname or IP")],
    remote_path: Annotated[str, typer.Argument(help="Remote path to move")],
    new_path: Annotated[str, typer.Argument(help="Destination remote path")],
    user: Annotated[str | None, typer.Option("--user", "-u", help="SFTP username")] = None,
    password: Annotated[str | None, typer.Option("--password", help="SFTP password")] = None,
    port: Annotated[int, typer.Option(help="SFTP port")] = 22,
    timeout: Annotated[float, typer.Option(help="Connection timeout in seconds")] = 10.0,
    key_file: Annotated[Path | None, typer.Option(help="Private key path")] = None,
    control_path: Annotated[Path | None, typer.Option("--control-path", help="OpenSSH control socket path")] = None,
    strict_host_key_checking: Annotated[
        bool,
        typer.Option(
            "--strict-host-key-checking/--no-strict-host-key-checking",
            help="Enforce known-host verification.",
        ),
    ] = False,
    recursive: Annotated[
        bool,
        typer.Option("--recursive", "-r", help="Move a directory, not just a file"),
    ] = False,
    output_json: bool = typer.Option(False, "--json", help="Print machine-readable JSON"),
) -> None:
    """Move a remote entry, including across filesystems."""

    SftpEngine(
        target=_build_remote_target("sftp", host, port, user, timeout),
        password=password,
        key_filename=key_file,
        control_path=control_path,
        strict_host_key_checking=strict_host_key_checking,
    ).move(remote_path, new_path, recursive=recursive)
    if output_json:
        console.print_json(
            data={"ok": True, "fromPath": remote_path, "toPath": new_path, "recursive": recursive}
        )
        return
    console.print(f"[green]Moved[/green] sftp://{host}:{port}/{remote_path} -> {new_path}")


@sftp_app.command("copy")
def sftp_copy(
    host: Annotated[str, typer.Argument(help="SFTP server hostname or IP")],
    remote_path: Annotated[str, typer.Argument(help="Remote path to copy")],
    new_path: Annotated[str, typer.Argument(help="Destination remote path (not a directory)")],
    user: Annotated[str | None, typer.Option("--user", "-u", help="SFTP username")] = None,
    password: Annotated[str | None, typer.Option("--password", help="SFTP password")] = None,
    port: Annotated[int, typer.Option(help="SFTP port")] = 22,
    timeout: Annotated[float, typer.Option(help="Connection timeout in seconds")] = 10.0,
    key_file: Annotated[Path | None, typer.Option(help="Private key path")] = None,
    control_path: Annotated[Path | None, typer.Option("--control-path", help="OpenSSH control socket path")] = None,
    strict_host_key_checking: Annotated[
        bool,
        typer.Option(
            "--strict-host-key-checking/--no-strict-host-key-checking",
            help="Enforce known-host verification.",
        ),
    ] = False,
    recursive: Annotated[
        bool,
        typer.Option("--recursive", "-r", help="Copy a directory, not just a file"),
    ] = False,
    output_json: bool = typer.Option(False, "--json", help="Print machine-readable JSON"),
) -> None:
    """Copy a remote entry to another remote path."""

    SftpEngine(
        target=_build_remote_target("sftp", host, port, user, timeout),
        password=password,
        key_filename=key_file,
        control_path=control_path,
        strict_host_key_checking=strict_host_key_checking,
    ).copy(remote_path, new_path, recursive=recursive)
    if output_json:
        console.print_json(
            data={"ok": True, "fromPath": remote_path, "toPath": new_path, "recursive": recursive}
        )
        return
    console.print(f"[green]Copied[/green] sftp://{host}:{port}/{remote_path} -> {new_path}")


@sftp_app.command("cat")
def sftp_cat(
    host: Annotated[str, typer.Argument(help="SFTP server hostname or IP")],
    remote_path: Annotated[str, typer.Argument(help="Remote file path to read")],
    user: Annotated[str | None, typer.Option("--user", "-u", help="SFTP username")] = None,
    password: Annotated[str | None, typer.Option("--password", help="SFTP password")] = None,
    port: Annotated[int, typer.Option(help="SFTP port")] = 22,
    timeout: Annotated[float, typer.Option(help="Connection timeout in seconds")] = 10.0,
    key_file: Annotated[Path | None, typer.Option(help="Private key path")] = None,
    control_path: Annotated[Path | None, typer.Option("--control-path", help="OpenSSH control socket path")] = None,
    strict_host_key_checking: Annotated[
        bool,
        typer.Option(
            "--strict-host-key-checking/--no-strict-host-key-checking",
            help="Enforce known-host verification.",
        ),
    ] = False,
    output_json: bool = typer.Option(False, "--json", help="Print machine-readable JSON"),
) -> None:
    """Read a remote file's contents via SFTP/SSH."""

    content = SftpEngine(
        target=_build_remote_target("sftp", host, port, user, timeout),
        password=password,
        key_filename=key_file,
        control_path=control_path,
        strict_host_key_checking=strict_host_key_checking,
    ).read_text(remote_path)
    if output_json:
        sys.stdout.write(
            json.dumps({"path": remote_path, "content": content}, ensure_ascii=False)
        )
        sys.stdout.write("\n")
        return
    sys.stdout.write(content)


@sftp_app.command("write")
def sftp_write(
    host: Annotated[str, typer.Argument(help="SFTP server hostname or IP")],
    remote_path: Annotated[str, typer.Argument(help="Remote file path to write")],
    user: Annotated[str | None, typer.Option("--user", "-u", help="SFTP username")] = None,
    password: Annotated[str | None, typer.Option("--password", help="SFTP password")] = None,
    port: Annotated[int, typer.Option(help="SFTP port")] = 22,
    timeout: Annotated[float, typer.Option(help="Connection timeout in seconds")] = 10.0,
    key_file: Annotated[Path | None, typer.Option(help="Private key path")] = None,
    control_path: Annotated[Path | None, typer.Option("--control-path", help="OpenSSH control socket path")] = None,
    strict_host_key_checking: Annotated[
        bool,
        typer.Option(
            "--strict-host-key-checking/--no-strict-host-key-checking",
            help="Enforce known-host verification.",
        ),
    ] = False,
    content: Annotated[
        str | None,
        typer.Option("--content", help="Content to write (overrides stdin)"),
    ] = None,
) -> None:
    """Write text content to a remote file via SFTP."""

    if content is None:
        content = sys.stdin.read()
    SftpEngine(
        target=_build_remote_target("sftp", host, port, user, timeout),
        password=password,
        key_filename=key_file,
        control_path=control_path,
        strict_host_key_checking=strict_host_key_checking,
    ).write_text(remote_path, content)
    console.print(f"[green]Wrote[/green] {len(content)} bytes -> sftp://{host}:{port}/{remote_path}")


@sms_pdu_app.command("encode")
def sms_pdu_encode(
    da: Annotated[str, typer.Argument(help="Destination phone number")],
    text: Annotated[str, typer.Argument(help="SMS text content")],
    smsc: Annotated[str, typer.Option("--smsc", help="Optional SMSC phone number")] = "",
    dcs: Annotated[str | None, typer.Option("--dcs", help="DCS value, e.g. 0x00 or 0x08")] = None,
    json_output: Annotated[bool, typer.Option("--json", help="Output metadata as JSON")] = False,
) -> None:
    """Encode an SMS-SUBMIT PDU for AT+CMGS."""

    try:
        result = encode_pdu(da=da, text=text, smsc=smsc, dcs=_parse_optional_int(dcs))
    except ValueError as exc:
        console.print(f"[red]{exc}[/red]")
        raise typer.Exit(code=1) from exc

    if json_output:
        sys.stdout.write(json.dumps(asdict(result), ensure_ascii=False, indent=2))
        sys.stdout.write("\n")
        return

    console.print(result.pdu)


@sms_pdu_app.command("decode")
def sms_pdu_decode(
    pdu_hex: Annotated[str | None, typer.Argument(help="PDU hex string, or stdin when omitted")] = None,
    json_output: Annotated[bool, typer.Option("--json/--text", help="Output structured JSON")] = True,
) -> None:
    """Decode an SMS-DELIVER PDU from AT+CMGL/AT+CMGR output."""

    source = pdu_hex if pdu_hex is not None else sys.stdin.read()
    try:
        result = decode_pdu(source)
    except ValueError as exc:
        console.print(f"[red]{exc}[/red]")
        raise typer.Exit(code=1) from exc

    payload = asdict(result)
    payload["scts"] = result.scts.isoformat()
    if json_output:
        sys.stdout.write(json.dumps(payload, ensure_ascii=False, indent=2))
        sys.stdout.write("\n")
        return

    table = Table(title="SMS PDU")
    table.add_column("Field", style="cyan")
    table.add_column("Value")
    for key in ["smsc", "sender", "scts", "tp_dcs", "tp_dcs_label", "text"]:
        table.add_row(key, str(payload.get(key, "")))
    console.print(table)


def _print_portless_devices(devices: list[dict[str, Any]]) -> None:
    for entry in devices:
        net = ", ".join(entry.get("net", []))
        console.print(
            f"[yellow]! {entry.get('label', entry.get('id'))}[/yellow] "
            f"({entry.get('vid_pid', '')} @ USB {entry.get('usb_path', entry.get('id'))})"
            f"{f' net={net}' if net else ''}: 无串口"
        )
        if entry.get("hint"):
            console.print(f"  {entry['hint']}", markup=False)


def _build_device_tree_groups(ports: list[dict[str, str]]) -> list[dict[str, object]]:
    grouped: dict[str, list[dict[str, str]]] = {}
    for port in ports:
        group_name = port.get("tree_group") or "Uncategorized"
        grouped.setdefault(group_name, []).append(port)

    groups: list[dict[str, object]] = []
    for group_name in sorted(grouped):
        group_ports = sorted(grouped[group_name], key=lambda item: item.get("sort_key", item.get("device", "")))
        groups.append({"name": group_name, "ports": group_ports})
    return groups


def _parse_optional_int(value: str | None) -> int | None:
    if value is None or value.strip() == "":
        return None
    try:
        return int(value, 0)
    except ValueError as exc:
        raise ValueError(f"Invalid integer value: {value}") from exc


@app.command()
def monitor(
    port: Annotated[str, typer.Argument(help="Serial port, e.g. /dev/ttyUSB0 or COM3")],
    baudrate: Annotated[int, typer.Option("--baud", "-b", help="Baud rate")] = 115200,
    bytesize: Annotated[int, typer.Option(help="Data bits: 5, 6, 7, 8")] = 8,
    parity: Annotated[str, typer.Option(help="Parity: N, E, O, M, S")] = "N",
    stopbits: Annotated[float, typer.Option(help="Stop bits: 1, 1.5, 2")] = 1,
    timeout: Annotated[float, typer.Option(help="Read timeout in seconds")] = 0.2,
    xonxoff: Annotated[bool, typer.Option(help="Enable software flow control")] = False,
    rtscts: Annotated[bool, typer.Option(help="Enable RTS/CTS hardware flow control")] = False,
    dsrdtr: Annotated[bool, typer.Option(help="Enable DSR/DTR hardware flow control")] = False,
    dtr: Annotated[bool | None, typer.Option("--dtr/--no-dtr", help="Set DTR line after open")] = None,
    rts: Annotated[bool | None, typer.Option("--rts/--no-rts", help="Set RTS line after open")] = None,
    log_dir: Annotated[
        Path | None,
        typer.Option(help="Directory for session logs (default: output/logs in the workspace)"),
    ] = None,
    log_max_bytes: Annotated[int, typer.Option(help="Rotate log after N bytes; 0 disables rotation")] = 0,
    line_ending: LineEnding = "crlf",
    no_timestamp: Annotated[bool, typer.Option(help="Do not prepend timestamps to saved logs")] = False,
    display_timestamp: Annotated[
        bool,
        typer.Option("--rx-timestamp/--no-rx-timestamp", help="Show timestamps in terminal RX output"),
    ] = False,
    hex_display: Annotated[bool, typer.Option("--hex", help="Display received bytes as hex")] = False,
    quick_file: Annotated[
        Path | None,
        typer.Option(help="Quick command file: Markdown list items or name=command lines"),
    ] = None,
    reconnect: Annotated[bool, typer.Option(help="Auto reconnect after disconnect")] = False,
    reconnect_interval: Annotated[float, typer.Option(help="Reconnect interval in seconds")] = 2.0,
    tui: Annotated[bool, typer.Option(help="Use terminal UI mode with live status and logs")] = False,
    local_echo: Annotated[
        bool,
        typer.Option("--local-echo/--no-local-echo", help="Show typed/sent TX text in the terminal log"),
    ] = False,
    show_tx: Annotated[
        bool,
        typer.Option("--show-tx/--hide-tx", help="Print explicit TX records after sending"),
    ] = False,
    color_commands: Annotated[
        bool,
        typer.Option("--color-commands/--no-color-commands", help="Highlight common Linux commands in RX output"),
    ] = True,
    alt_screen: Annotated[
        bool,
        typer.Option("--alt-screen/--no-alt-screen", help="Use terminal alternate screen in TUI mode"),
    ] = False,
    raw_input: Annotated[
        bool,
        typer.Option("--raw-input/--line-input", help="Send each key immediately instead of waiting for Enter"),
    ] = False,
    force_line_input: Annotated[
        bool,
        typer.Option(
            "--force-line-input",
            help="Keep buffered line input even in VS Code terminal (disables auto raw-input fallback).",
        ),
    ] = False,
    log_enabled: Annotated[
        bool,
        typer.Option("--log/--no-log", help="Enable/disable session log file generation"),
    ] = True,
) -> None:
    """Open an interactive serial terminal and save all received logs."""

    # Load .env settings as fallback defaults
    _settings = _load_settings_defaults()
    if _settings is not None:
        _locals = _apply_settings_to_locals(_settings, {}, ["baudrate", "bytesize", "parity", "stopbits", "timeout", "xonxoff", "rtscts", "dsrdtr", "dtr", "rts", "line_ending", "log_enabled"])
        baudrate = _locals.get("baudrate", baudrate)  # type: ignore[assignment]
        bytesize = _locals.get("bytesize", bytesize)  # type: ignore[assignment]
        parity = _locals.get("parity", parity)  # type: ignore[assignment]
        stopbits = _locals.get("stopbits", stopbits)  # type: ignore[assignment]
        timeout = _locals.get("timeout", timeout)  # type: ignore[assignment]
        xonxoff = _locals.get("xonxoff", xonxoff)  # type: ignore[assignment]
        rtscts = _locals.get("rtscts", rtscts)  # type: ignore[assignment]
        dsrdtr = _locals.get("dsrdtr", dsrdtr)  # type: ignore[assignment]
        dtr = _locals.get("dtr", dtr)  # type: ignore[assignment]
        rts = _locals.get("rts", rts)  # type: ignore[assignment]
        line_ending = _locals.get("line_ending", line_ending)  # type: ignore[assignment]
        log_enabled = _locals.get("log_enabled", log_enabled)  # type: ignore[assignment]

    log_dir = _resolve_log_dir(log_dir, _settings)

    config = _build_serial_config(
        port=port,
        baudrate=baudrate,
        bytesize=bytesize,
        parity=parity,
        stopbits=stopbits,
        timeout=timeout,
        xonxoff=xonxoff,
        rtscts=rtscts,
        dsrdtr=dsrdtr,
        dtr=dtr,
        rts=rts,
    )
    resolved_quick_file = quick_file if quick_file is not None else default_quick_command_file()
    try:
        quick_commands = load_quick_commands(resolved_quick_file)
    except QuickCommandError as exc:
        console.print(f"[red]{exc}[/red]")
        console.print(f"Example file is available at: [cyan]{resolve_quick_command_file()}[/cyan]")
        console.print("Retry with: [bold]probex monitor /dev/ttyUSB0 --quick-file quick-at.md[/bold]")
        raise typer.Exit(code=1) from exc
    state = _TerminalState(
        hex_display=hex_display,
        quick_command_count=len(quick_commands),
        port=port,
        baudrate=baudrate,
        reconnect=reconnect,
        reconnect_interval=reconnect_interval,
        local_echo=local_echo,
    )
    logger: SessionLogger | None = None
    stop_event = threading.Event()
    effective_raw_input = raw_input

    def output(message: object) -> None:
        if isinstance(message, _NativeRawText):
            console.file.write(message.text)
            console.file.flush()
            return
        if isinstance(message, _NativeText):
            console.print(message.text, end="")
            console.file.flush()
            return
        if tui:
            if isinstance(message, str):
                state.append_line(message)
            else:
                console.print(message)
            if state.live is not None:
                state.live.update(_build_monitor_layout(state))
        else:
            console.print(message)

    def reader(engine: SerialEngine) -> None:
        while not stop_event.is_set():
            try:
                if not engine.is_open:
                    engine.open()
                    state.connected = True
                    output(f"[green]Connected to {port}[/green]")
                for record in engine.iter_records(split_lines=True):
                    if stop_event.is_set():
                        break
                    if tui:
                        display_text = _record_to_display_text(
                            raw=record.raw,
                            text=record.format(display_timestamp),
                            hex_display=state.hex_display,
                            color_commands=color_commands and not effective_raw_input,
                        )
                        _display_rx_line(
                            display_text=display_text,
                            state=state,
                            tui=tui,
                            output=output,
                        )
                    else:
                        text = record.text
                        if effective_raw_input and state.local_echo:
                            text = _consume_pending_local_echo(text, state)
                            if not text:
                                if logger:
                                    logger.write(record, with_timestamp=not no_timestamp, direction="RX")
                                continue
                        display_text = _record_to_native_display_text(
                            raw=record.raw,
                            text=text,
                            timestamp=record.timestamp,
                            display_timestamp=display_timestamp,
                            hex_display=state.hex_display,
                            color_commands=color_commands,
                            strip_ansi=True,
                        )
                        _display_rx_native(
                            display_text=display_text,
                            state=state,
                            output=output,
                            raw_passthrough=False,
                        )
                    if logger:
                        logger.write(record, with_timestamp=not no_timestamp, direction="RX")
            except SerialException as exc:
                if stop_event.is_set():
                    break
                state.connected = False
                output(f"[red]Serial disconnected:[/red] {exc}")
                engine.close()
                if not reconnect:
                    stop_event.set()
                    break
                output(f"[yellow]Reconnecting in {reconnect_interval:.1f}s...[/yellow]")
                time.sleep(reconnect_interval)
            except Exception as exc:  # noqa: BLE001 - CLI should show runtime errors directly
                if not stop_event.is_set():
                    output(f"[red]Serial reader stopped:[/red] {exc}")
                    stop_event.set()

    try:
        with SerialEngine(config) as engine:
            effective_raw_input = raw_input
            if _should_auto_enable_raw_input(raw_input=raw_input, force_line_input=force_line_input):
                effective_raw_input = True
                output(
                    "[yellow]Detected VS Code terminal with --line-input.[/yellow] "
                    "Auto-switching to [bold]--raw-input[/bold] so Tab completion and Ctrl+C "
                    "work as expected. Use --force-line-input to keep buffered mode."
                )
            logger = SessionLogger(
                log_dir=log_dir,
                prefix=Path(port).name.replace("/", "_"),
                max_bytes=log_max_bytes,
            ) if log_enabled else None
            log_path_str = f"Logs: {logger.path}" if logger else "Logging: disabled"
            output(
                f"[green]Opening {port} @ {baudrate},{bytesize},{parity},{stopbits}. "
                f"{log_path_str}[/green]\n"
                f"{_monitor_input_hint(raw_input=effective_raw_input, tui=tui)}"
            )
            if quick_commands:
                output(f"[green]Loaded {len(quick_commands)} quick commands from {quick_file}[/green]")

            if tui:
                with Live(
                    _build_monitor_layout(state),
                    console=console,
                    refresh_per_second=4,
                    screen=alt_screen,
                ) as live:
                    state.live = live
                    thread = threading.Thread(target=reader, args=(engine,), daemon=True)
                    thread.start()
                    while not stop_event.is_set():
                        line = console.input(">> ")
                        _warn_buffered_tab_input(line, output)
                        action = _handle_terminal_command(
                            line=line,
                            engine=engine,
                            state=state,
                            logger=logger,
                            quick_commands=quick_commands,
                            line_ending=line_ending,
                            no_timestamp=no_timestamp,
                            show_tx=show_tx,
                            output=output,
                        )
                        if action == "quit":
                            break
                        if action == "handled":
                            continue

                        try:
                            written = engine.write(line, line_ending=line_ending)
                            if state.local_echo and show_tx:
                                output(_format_tx_display(line, written))
                            if logger:
                                logger.write_line(_format_tx_line(line, written, no_timestamp))
                        except SerialException as exc:
                            output(f"[red]Send failed:[/red] {exc}")
                            if not reconnect:
                                stop_event.set()
            else:
                thread = threading.Thread(target=reader, args=(engine,), daemon=True)
                thread.start()
                if effective_raw_input and _raw_keyboard_supported():
                    _run_raw_input_loop(
                        engine=engine,
                        state=state,
                        logger=logger,
                        line_ending=line_ending,
                        no_timestamp=no_timestamp,
                        show_tx=show_tx,
                        stop_event=stop_event,
                        output=output,
                    )
                else:
                    if effective_raw_input and not _raw_keyboard_supported():
                        output("[yellow]Raw keyboard mode is not available in this terminal. Falling back to line input.[/yellow]")
                    _last_ctrl_c: float = 0.0
                    while not stop_event.is_set():
                        try:
                            line = input("")
                        except KeyboardInterrupt:
                            now = time.monotonic()
                            if now - _last_ctrl_c < 1.0:
                                output("[yellow]Double Ctrl+C - quitting monitor.[/yellow]")
                                stop_event.set()
                                break
                            _last_ctrl_c = now
                            written = engine.write_bytes(b"\x03")
                            if show_tx:
                                output("[TX Ctrl+C] (0x03)")
                            if logger:
                                logger.write_line(_format_tx_line("Ctrl+C (0x03)", written, no_timestamp))
                            continue
                        except EOFError:
                            output("[yellow]EOF - quitting monitor.[/yellow]")
                            stop_event.set()
                            break
                        _warn_buffered_tab_input(line, output)
                        action = _handle_terminal_command(
                            line=line,
                            engine=engine,
                            state=state,
                            logger=logger,
                            quick_commands=quick_commands,
                            line_ending=line_ending,
                            no_timestamp=no_timestamp,
                            show_tx=show_tx,
                            output=output,
                        )
                        if action == "quit":
                            break
                        if action == "handled":
                            continue

                        try:
                            written = engine.write(line, line_ending=line_ending)
                            if state.local_echo and show_tx:
                                output(_format_tx_display(line, written))
                            if logger:
                                logger.write_line(_format_tx_line(line, written, no_timestamp))
                        except SerialException as exc:
                            output(f"[red]Send failed:[/red] {exc}")
                            if not reconnect:
                                stop_event.set()
    except SerialException as exc:
        console.print(_format_serial_open_error(port, exc))
        raise typer.Exit(code=1) from exc
    except (KeyboardInterrupt, EOFError):
        console.print("\n[yellow]Stopping monitor...[/yellow]")
    finally:
        stop_event.set()
        if logger:
            logger.close()
            console.print("[green]Session saved:[/green]")
            for path in logger.paths:
                console.print(f"  {path}")
        else:
            console.print("[dim]Logging was disabled (--no-log). No session file saved.[/dim]")


@app.command()
def send(
    port: Annotated[str, typer.Argument(help="Serial port, e.g. /dev/ttyUSB0 or COM3")],
    text: Annotated[str, typer.Argument(help="Text/AT command to send")],
    baudrate: Annotated[int, typer.Option("--baud", "-b", help="Baud rate")] = 115200,
    bytesize: Annotated[int, typer.Option(help="Data bits: 5, 6, 7, 8")] = 8,
    parity: Annotated[str, typer.Option(help="Parity: N, E, O, M, S")] = "N",
    stopbits: Annotated[float, typer.Option(help="Stop bits: 1, 1.5, 2")] = 1,
    timeout: Annotated[float, typer.Option(help="Read timeout in seconds")] = 0.2,
    xonxoff: Annotated[bool, typer.Option(help="Enable software flow control")] = False,
    rtscts: Annotated[bool, typer.Option(help="Enable RTS/CTS hardware flow control")] = False,
    dsrdtr: Annotated[bool, typer.Option(help="Enable DSR/DTR hardware flow control")] = False,
    dtr: Annotated[bool | None, typer.Option("--dtr/--no-dtr", help="Set DTR line after open")] = None,
    rts: Annotated[bool | None, typer.Option("--rts/--no-rts", help="Set RTS line after open")] = None,
    line_ending: LineEnding = "crlf",
    hex_payload: Annotated[bool, typer.Option("--hex", help="Treat text as hex bytes")] = False,
) -> None:
    """Send one line to a serial port."""

    _settings = _load_settings_defaults()
    if _settings is not None:
        _locals = _apply_settings_to_locals(_settings, {}, ["baudrate", "bytesize", "parity", "stopbits", "timeout", "xonxoff", "rtscts", "dsrdtr", "dtr", "rts", "line_ending"])
        baudrate = _locals.get("baudrate", baudrate)  # type: ignore[assignment]
        bytesize = _locals.get("bytesize", bytesize)  # type: ignore[assignment]
        parity = _locals.get("parity", parity)  # type: ignore[assignment]
        stopbits = _locals.get("stopbits", stopbits)  # type: ignore[assignment]
        timeout = _locals.get("timeout", timeout)  # type: ignore[assignment]
        xonxoff = _locals.get("xonxoff", xonxoff)  # type: ignore[assignment]
        rtscts = _locals.get("rtscts", rtscts)  # type: ignore[assignment]
        dsrdtr = _locals.get("dsrdtr", dsrdtr)  # type: ignore[assignment]
        dtr = _locals.get("dtr", dtr)  # type: ignore[assignment]
        rts = _locals.get("rts", rts)  # type: ignore[assignment]
        line_ending = _locals.get("line_ending", line_ending)  # type: ignore[assignment]

    config = _build_serial_config(
        port,
        baudrate,
        bytesize,
        parity,
        stopbits,
        timeout,
        xonxoff=xonxoff,
        rtscts=rtscts,
        dsrdtr=dsrdtr,
        dtr=dtr,
        rts=rts,
    )
    try:
        with SerialEngine(config) as engine:
            if hex_payload:
                written = engine.write_bytes(parse_hex_bytes(text))
            else:
                written = engine.write(text, line_ending=line_ending)
    except SerialException as exc:
        console.print(_format_serial_open_error(port, exc))
        raise typer.Exit(code=1) from exc
    console.print(f"[green]Sent {written} bytes to {port}[/green]")


@app.command("send-file")
def send_file(
    port: Annotated[str, typer.Argument(help="Serial port, e.g. /dev/ttyUSB0 or COM3")],
    command_file: Annotated[Path, typer.Argument(help="Text file; one command per line")],
    baudrate: Annotated[int, typer.Option("--baud", "-b", help="Baud rate")] = 115200,
    bytesize: Annotated[int, typer.Option(help="Data bits: 5, 6, 7, 8")] = 8,
    parity: Annotated[str, typer.Option(help="Parity: N, E, O, M, S")] = "N",
    stopbits: Annotated[float, typer.Option(help="Stop bits: 1, 1.5, 2")] = 1,
    timeout: Annotated[float, typer.Option(help="Read timeout in seconds")] = 0.2,
    xonxoff: Annotated[bool, typer.Option(help="Enable software flow control")] = False,
    rtscts: Annotated[bool, typer.Option(help="Enable RTS/CTS hardware flow control")] = False,
    dsrdtr: Annotated[bool, typer.Option(help="Enable DSR/DTR hardware flow control")] = False,
    dtr: Annotated[bool | None, typer.Option("--dtr/--no-dtr", help="Set DTR line after open")] = None,
    rts: Annotated[bool | None, typer.Option("--rts/--no-rts", help="Set RTS line after open")] = None,
    delay: Annotated[float, typer.Option(help="Delay between commands in seconds")] = 0.2,
    line_ending: LineEnding = "crlf",
    skip_comments: Annotated[bool, typer.Option(help="Skip empty lines and # comments")] = True,
) -> None:
    """Send commands from a text file."""

    _settings = _load_settings_defaults()
    if _settings is not None:
        _locals = _apply_settings_to_locals(_settings, {}, ["baudrate", "bytesize", "parity", "stopbits", "timeout", "xonxoff", "rtscts", "dsrdtr", "dtr", "rts", "line_ending"])
        baudrate = _locals.get("baudrate", baudrate)  # type: ignore[assignment]
        bytesize = _locals.get("bytesize", bytesize)  # type: ignore[assignment]
        parity = _locals.get("parity", parity)  # type: ignore[assignment]
        stopbits = _locals.get("stopbits", stopbits)  # type: ignore[assignment]
        timeout = _locals.get("timeout", timeout)  # type: ignore[assignment]
        xonxoff = _locals.get("xonxoff", xonxoff)  # type: ignore[assignment]
        rtscts = _locals.get("rtscts", rtscts)  # type: ignore[assignment]
        dsrdtr = _locals.get("dsrdtr", dsrdtr)  # type: ignore[assignment]
        dtr = _locals.get("dtr", dtr)  # type: ignore[assignment]
        rts = _locals.get("rts", rts)  # type: ignore[assignment]
        line_ending = _locals.get("line_ending", line_ending)  # type: ignore[assignment]

    commands = _load_command_lines(command_file, skip_comments=skip_comments)
    config = _build_serial_config(
        port,
        baudrate,
        bytesize,
        parity,
        stopbits,
        timeout,
        xonxoff=xonxoff,
        rtscts=rtscts,
        dsrdtr=dsrdtr,
        dtr=dtr,
        rts=rts,
    )
    try:
        with SerialEngine(config) as engine:
            for command in commands:
                written = engine.write(command, line_ending=line_ending)
                console.print(f"[cyan]TX[/cyan] {command} ({written} bytes)")
                time.sleep(delay)
    except SerialException as exc:
        console.print(_format_serial_open_error(port, exc))
        raise typer.Exit(code=1) from exc
    console.print(f"[green]Sent {len(commands)} commands from {command_file}[/green]")


@app.command("transfer-file")
def transfer_file(
    port: Annotated[str, typer.Argument(help="Serial port, e.g. /dev/ttyUSB0 or COM3")],
    local_file: Annotated[Path, typer.Argument(help="Local file to transfer over serial")],
    baudrate: Annotated[int, typer.Option("--baud", "-b", help="Baud rate")] = 115200,
    bytesize: Annotated[int, typer.Option(help="Data bits: 5, 6, 7, 8")] = 8,
    parity: Annotated[str, typer.Option(help="Parity: N, E, O, M, S")] = "N",
    stopbits: Annotated[float, typer.Option(help="Stop bits: 1, 1.5, 2")] = 1,
    timeout: Annotated[float, typer.Option(help="Serial read timeout in seconds")] = 0.2,
    xonxoff: Annotated[bool, typer.Option(help="Enable software flow control")] = False,
    rtscts: Annotated[bool, typer.Option(help="Enable RTS/CTS hardware flow control")] = False,
    dsrdtr: Annotated[bool, typer.Option(help="Enable DSR/DTR hardware flow control")] = False,
    dtr: Annotated[bool | None, typer.Option("--dtr/--no-dtr", help="Set DTR line after open")] = None,
    rts: Annotated[bool | None, typer.Option("--rts/--no-rts", help="Set RTS line after open")] = None,
    protocol: Annotated[
        str,
        typer.Option("--protocol", "-p", help="Transfer protocol: raw, xmodem, ymodem, zmodem"),
    ] = "raw",
    chunk_size: Annotated[int, typer.Option(help="Raw transfer chunk size in bytes")] = 1024,
    inter_chunk_delay: Annotated[float, typer.Option(help="Raw transfer delay between chunks in seconds")] = 0.0,
    packet_size: Annotated[int, typer.Option(help="X/YMODEM packet size: 128 or 1024")] = 1024,
    handshake_timeout: Annotated[float, typer.Option(help="X/Y/ZMODEM handshake timeout in seconds")] = 60.0,
    retry_limit: Annotated[int, typer.Option(help="X/YMODEM packet retry limit")] = 10,
    reset_input: Annotated[bool, typer.Option("--reset-input/--keep-input", help="Clear pending RX before starting transfer")] = True,
) -> None:
    """Transfer a local file over serial as raw bytes or modem protocol packets."""

    normalized_protocol = protocol.lower().strip()
    if normalized_protocol not in {"raw", "xmodem", "ymodem", "zmodem"}:
        console.print("[red]Unsupported protocol.[/red] Use raw, xmodem, ymodem, or zmodem.")
        raise typer.Exit(code=2)

    _settings = _load_settings_defaults()
    if _settings is not None:
        _locals = _apply_settings_to_locals(_settings, {}, ["baudrate", "bytesize", "parity", "stopbits", "timeout", "xonxoff", "rtscts", "dsrdtr", "dtr", "rts"])
        baudrate = _locals.get("baudrate", baudrate)  # type: ignore[assignment]
        bytesize = _locals.get("bytesize", bytesize)  # type: ignore[assignment]
        parity = _locals.get("parity", parity)  # type: ignore[assignment]
        stopbits = _locals.get("stopbits", stopbits)  # type: ignore[assignment]
        timeout = _locals.get("timeout", timeout)  # type: ignore[assignment]
        xonxoff = _locals.get("xonxoff", xonxoff)  # type: ignore[assignment]
        rtscts = _locals.get("rtscts", rtscts)  # type: ignore[assignment]
        dsrdtr = _locals.get("dsrdtr", dsrdtr)  # type: ignore[assignment]
        dtr = _locals.get("dtr", dtr)  # type: ignore[assignment]
        rts = _locals.get("rts", rts)  # type: ignore[assignment]

    config = _build_serial_config(
        port,
        baudrate,
        bytesize,
        parity,
        stopbits,
        timeout,
        xonxoff=xonxoff,
        rtscts=rtscts,
        dsrdtr=dsrdtr,
        dtr=dtr,
        rts=rts,
    )

    last_percent = -1

    def progress(sent: int, total: int, stage: str) -> None:
        nonlocal last_percent
        percent = int((sent / total) * 100) if total else 100
        if percent == last_percent and sent < total:
            return
        last_percent = percent
        console.print(f"[cyan]{stage}[/cyan] {sent}/{total} bytes ({percent}%)")

    try:
        with SerialEngine(config) as engine:
            if reset_input:
                engine.reset_input_buffer()
            result = transfer_serial_file(
                engine,
                local_file,
                protocol=normalized_protocol,  # type: ignore[arg-type]
                chunk_size=chunk_size,
                inter_chunk_delay=inter_chunk_delay,
                packet_size=packet_size,
                handshake_timeout=handshake_timeout,
                retry_limit=retry_limit,
                progress=progress,
            )
    except SerialException as exc:
        console.print(_format_serial_open_error(port, exc))
        raise typer.Exit(code=1) from exc
    except SerialTransferError as exc:
        console.print(f"[red]Transfer failed:[/red] {exc}")
        raise typer.Exit(code=1) from exc

    rate = result.bytes_sent / result.elapsed_seconds if result.elapsed_seconds > 0 else result.bytes_sent
    console.print(
        f"[green]Transferred {result.bytes_sent} bytes via {result.protocol} to {port} "
        f"in {result.elapsed_seconds:.1f}s ({rate:.0f} B/s)[/green]"
    )


@app.command()
def capture(
    port: Annotated[str, typer.Argument(help="Serial port, e.g. /dev/ttyUSB0 or COM3")],
    baudrate: Annotated[int, typer.Option("--baud", "-b", help="Baud rate")] = 115200,
    bytesize: Annotated[int, typer.Option(help="Data bits: 5, 6, 7, 8")] = 8,
    parity: Annotated[str, typer.Option(help="Parity: N, E, O, M, S")] = "N",
    stopbits: Annotated[float, typer.Option(help="Stop bits: 1, 1.5, 2")] = 1,
    timeout: Annotated[float, typer.Option(help="Read timeout in seconds")] = 0.2,
    xonxoff: Annotated[bool, typer.Option(help="Enable software flow control")] = False,
    rtscts: Annotated[bool, typer.Option(help="Enable RTS/CTS hardware flow control")] = False,
    dsrdtr: Annotated[bool, typer.Option(help="Enable DSR/DTR hardware flow control")] = False,
    dtr: Annotated[bool | None, typer.Option("--dtr/--no-dtr", help="Set DTR line after open")] = None,
    rts: Annotated[bool | None, typer.Option("--rts/--no-rts", help="Set RTS line after open")] = None,
    duration: Annotated[float | None, typer.Option(help="Capture duration in seconds")] = None,
    lines: Annotated[int | None, typer.Option(help="Stop after N received lines")] = None,
    output: Annotated[Path | None, typer.Option("--output", "-o", help="Output log file path")] = None,
    hex_display: Annotated[bool, typer.Option("--hex", help="Display received bytes as hex")] = False,
    log_enabled: Annotated[
        bool,
        typer.Option("--log/--no-log", help="Enable/disable capture log file generation"),
    ] = True,
) -> None:
    """Capture serial output without interactive input."""

    _settings = _load_settings_defaults()
    if _settings is not None:
        _locals = _apply_settings_to_locals(_settings, {}, ["baudrate", "bytesize", "parity", "stopbits", "timeout", "xonxoff", "rtscts", "dsrdtr", "dtr", "rts", "log_enabled"])
        baudrate = _locals.get("baudrate", baudrate)  # type: ignore[assignment]
        bytesize = _locals.get("bytesize", bytesize)  # type: ignore[assignment]
        parity = _locals.get("parity", parity)  # type: ignore[assignment]
        stopbits = _locals.get("stopbits", stopbits)  # type: ignore[assignment]
        timeout = _locals.get("timeout", timeout)  # type: ignore[assignment]
        xonxoff = _locals.get("xonxoff", xonxoff)  # type: ignore[assignment]
        rtscts = _locals.get("rtscts", rtscts)  # type: ignore[assignment]
        dsrdtr = _locals.get("dsrdtr", dsrdtr)  # type: ignore[assignment]
        dtr = _locals.get("dtr", dtr)  # type: ignore[assignment]
        rts = _locals.get("rts", rts)  # type: ignore[assignment]
        log_enabled = _locals.get("log_enabled", log_enabled)  # type: ignore[assignment]

    config = _build_serial_config(
        port,
        baudrate,
        bytesize,
        parity,
        stopbits,
        timeout,
        xonxoff=xonxoff,
        rtscts=rtscts,
        dsrdtr=dsrdtr,
        dtr=dtr,
        rts=rts,
    )
    output_path = output or resolve_logs_dir() / f"capture_{Path(port).name}_{int(time.time())}.log"
    if not log_enabled and output is None:
        output_path = None

    if output_path:
        output_path.parent.mkdir(parents=True, exist_ok=True)
    start = time.monotonic()
    count = 0
    try:
        with SerialEngine(config) as engine:
            file_ctx = output_path.open("a", encoding="utf-8", buffering=1) if output_path else nullcontext()
            if output_path:
                console.print(f"[green]Capturing {port} @ {baudrate} -> {output_path}[/green]")
            else:
                console.print(f"[green]Capturing {port} @ {baudrate} (no log file)[/green]")
            with file_ctx as file:
                for record in engine.iter_records():
                    text = _record_to_display_text(record.raw, record.format(True), hex_display)
                    console.print(text)
                    if file:
                        file.write(record.format(True) + "\n")
                    count += 1
                    if lines is not None and count >= lines:
                        break
                    if duration is not None and time.monotonic() - start >= duration:
                        break
    except SerialException as exc:
        console.print(_format_serial_open_error(port, exc))
        raise typer.Exit(code=1) from exc
    except KeyboardInterrupt:
        console.print("\n[yellow]Capture stopped.[/yellow]")
    if output_path:
        console.print(f"[green]Captured {count} lines to {output_path}[/green]")
    else:
        console.print(f"[green]Captured {count} lines (no log file)[/green]")


@app.command("bridge")
def bridge(
    port: Annotated[str, typer.Argument(help="Serial port, e.g. /dev/ttyUSB0 or COM3")],
    baudrate: Annotated[int, typer.Option("--baud", "-b", help="Baud rate")] = 115200,
    bytesize: Annotated[int, typer.Option(help="Data bits: 5, 6, 7, 8")] = 8,
    parity: Annotated[str, typer.Option(help="Parity: N, E, O, M, S")] = "N",
    stopbits: Annotated[float, typer.Option(help="Stop bits: 1, 1.5, 2")] = 1,
    timeout: Annotated[float, typer.Option(help="Read timeout in seconds")] = 0.05,
    xonxoff: Annotated[bool, typer.Option(help="Enable software flow control")] = False,
    rtscts: Annotated[bool, typer.Option(help="Enable RTS/CTS hardware flow control")] = False,
    dsrdtr: Annotated[bool, typer.Option(help="Enable DSR/DTR hardware flow control")] = False,
    dtr: Annotated[bool | None, typer.Option("--dtr/--no-dtr", help="Set DTR line after open")] = None,
    rts: Annotated[bool | None, typer.Option("--rts/--no-rts", help="Set RTS line after open")] = None,
) -> None:
    """Bridge raw serial bytes to stdin/stdout for a dedicated terminal frontend."""

    config = _build_serial_config(
        port=port,
        baudrate=baudrate,
        bytesize=bytesize,
        parity=parity,
        stopbits=stopbits,
        timeout=timeout,
        xonxoff=xonxoff,
        rtscts=rtscts,
        dsrdtr=dsrdtr,
        dtr=dtr,
        rts=rts,
    )
    stop_event = threading.Event()
    reader_errors: list[BaseException] = []
    bridge_threads: list[threading.Thread] = []
    bridge_stdin_fd: int | None = None

    try:
        with SerialEngine(config) as engine:
            bridge_stdin_fd = sys.stdin.fileno()
            reader = threading.Thread(
                target=_bridge_serial_to_stdout,
                args=(engine, stop_event, reader_errors),
            )
            writer = threading.Thread(target=_bridge_stdin_to_serial, args=(engine, stop_event))
            line_monitor = threading.Thread(
                target=_bridge_monitor_modem_lines,
                args=(engine, stop_event),
            )
            baud_guard = threading.Thread(
                target=_bridge_guard_baudrate,
                args=(engine, stop_event),
                daemon=True,
            )
            bridge_threads.extend([reader, writer, line_monitor, baud_guard])
            reader.start()
            writer.start()
            line_monitor.start()
            baud_guard.start()
            while not stop_event.is_set():
                if not reader.is_alive() or not writer.is_alive():
                    stop_event.set()
                    break
                time.sleep(0.05)
    except SerialException as exc:
        sys.stderr.write(_plain(_format_serial_open_error(port, exc)) + "\n")
        raise typer.Exit(code=1) from exc
    finally:
        stop_event.set()
        if os.name == "nt" and bridge_stdin_fd is not None:
            try:
                os.close(bridge_stdin_fd)
            except OSError:
                pass
        # Wait briefly for helper threads to wind down before interpreter
        # finalization. On Windows, closing stdin above breaks the pipe read
        # when the serial reader stops first.
        for thread in bridge_threads:
            if thread.is_alive():
                thread.join(timeout=2.0)

    if reader_errors:
        # The reader already wrote a clean one-line reason to stderr.
        raise typer.Exit(code=2)


def _bridge_serial_to_stdout(
    engine: SerialEngine,
    stop_event: threading.Event,
    errors: list[BaseException],
) -> None:
    stdout = sys.stdout.buffer
    try:
        # For SSH connections, ensure we're in raw mode to avoid terminal processing
        if hasattr(sys.stdout, 'fileno') and hasattr(sys, 'tty'):
            import tty
            import termios
            old_settings = termios.tcgetattr(stdout.fileno())
            tty.setraw(stdout.fileno())

        try:
            for raw in engine.iter_raw_chunks():
                if stop_event.is_set():
                    break
                stdout.write(raw)
                stdout.flush()
        finally:
            # Restore terminal settings if we changed them
            if hasattr(sys.stdout, 'fileno') and hasattr(sys, 'tty'):
                termios.tcsetattr(stdout.fileno(), termios.TCSADRAIN, old_settings)
    except SerialException as exc:
        sys.stderr.write(_plain(_format_serial_bridge_error(engine.config.port, exc)) + "\n")
        errors.append(exc)
        stop_event.set()
    except OSError as exc:
        sys.stderr.write(f"Serial bridge reader stopped: {exc}\n")
        errors.append(exc)
        stop_event.set()
    except Exception as exc:  # noqa: BLE001 - surface unexpected reader failures cleanly
        sys.stderr.write(f"Serial bridge reader stopped: {exc}\n")
        errors.append(exc)
        stop_event.set()


def _drain_bridge_stdin(
    engine: SerialEngine,
    pending: bytes,
    control_prefix: bytes,
    write_prefix: bytes,
) -> bytes:
    """Consume a buffered stdin chunk, writing raw bytes and honoring control/write frames."""
    while pending:
        if pending[0:1] != b"\x1d":
            escape_index = pending.find(b"\x1d")
            if escape_index < 0:
                engine.write_bytes(pending)
                return b""
            engine.write_bytes(pending[:escape_index])
            pending = pending[escape_index:]
            continue
        newline_index = pending.find(b"\n", 1)
        if newline_index < 0:
            if len(pending) > 4096:
                engine.write_bytes(pending)
                return b""
            return pending
        frame = pending[:newline_index + 1]
        pending = pending[newline_index + 1:]
        payload = frame[1:]
        if payload.startswith(control_prefix):
            _handle_bridge_control_frame(engine, payload[len(control_prefix):])
        elif payload.startswith(write_prefix):
            _handle_bridge_write_frame(engine, payload[len(write_prefix):])
        else:
            engine.write_bytes(frame)
    return pending


def _bridge_stdin_to_serial(engine: SerialEngine, stop_event: threading.Event) -> None:
    stdin_fd = sys.stdin.fileno()
    control_prefix = b"PROBEX_CONTROL "
    write_prefix = b"PROBEX_WRITE "

    def wait_windows_pipe_readable(timeout: float) -> bool:
        if msvcrt is None:
            return True
        try:
            handle = msvcrt.get_osfhandle(stdin_fd)
            available = ctypes.c_ulong(0)
            ok = ctypes.windll.kernel32.PeekNamedPipe(
                ctypes.c_void_p(handle),
                None,
                0,
                None,
                ctypes.byref(available),
                None,
            )
            if ok:
                if available.value > 0:
                    return True
                time.sleep(timeout)
                return False
        except (OSError, AttributeError):
            return True
        return True

    def wait_readable(timeout: float) -> bool:
        if os.name == "nt":
            return wait_windows_pipe_readable(timeout)
        ready, _, _ = select.select([stdin_fd], [], [], timeout)
        return bool(ready)

    try:
        # For SSH connections, ensure we're in raw mode to avoid terminal processing
        old_settings = None
        if hasattr(sys.stdin, 'fileno') and hasattr(sys, 'tty'):
            import tty
            import termios
            old_settings = termios.tcgetattr(stdin_fd)
            tty.setraw(stdin_fd)

        try:
            pending = b""
            while not stop_event.is_set():
                if not wait_readable(0.1):
                    continue
                try:
                    chunk = os.read(stdin_fd, 4096)
                except (BlockingIOError, InterruptedError):
                    continue
                if not chunk:
                    stop_event.set()
                    break
                pending += chunk
                pending = _drain_bridge_stdin(engine, pending, control_prefix, write_prefix)
        finally:
            # Restore terminal settings if we changed them
            if hasattr(sys.stdin, 'fileno') and hasattr(sys, 'tty'):
                import termios
                termios.tcsetattr(stdin_fd, termios.TCSADRAIN, old_settings)
    except (OSError, RuntimeError, SerialException) as exc:
        sys.stderr.write(f"Serial bridge writer stopped: {exc}\n")
        stop_event.set()


def _handle_bridge_write_frame(engine: SerialEngine, payload: bytes) -> None:
    try:
        raw = base64.b64decode(payload.strip(), validate=True)
    except (ValueError, binascii.Error) as exc:
        sys.stderr.write(f"Serial bridge write ignored: {exc}\n")
        return
    if raw:
        engine.write_bytes(raw)


def _handle_bridge_control_frame(engine: SerialEngine, payload: bytes) -> None:
    try:
        command = json.loads(payload.decode("utf-8", errors="strict").strip())
    except (UnicodeDecodeError, json.JSONDecodeError) as exc:
        sys.stderr.write(f"Serial bridge control ignored: {exc}\n")
        return
    if not isinstance(command, dict):
        sys.stderr.write("Serial bridge control ignored: expected object\n")
        return
    dtr = command.get("dtr")
    rts = command.get("rts")
    engine.set_modem_lines(
        dtr=dtr if isinstance(dtr, bool) else None,
        rts=rts if isinstance(rts, bool) else None,
    )


def _bridge_guard_baudrate(engine: SerialEngine, stop_event: threading.Event) -> None:
    while not stop_event.wait(1.0):
        try:
            if engine.restore_baudrate_if_drifted():
                sys.stderr.write(
                    f"Serial bridge: baud rate was changed externally; restored to {engine.config.baudrate}.\n"
                )
                sys.stderr.flush()
        except (OSError, SerialException):
            return


def _bridge_monitor_modem_lines(engine: SerialEngine, stop_event: threading.Event) -> None:
    baseline = engine.modem_status()
    watched = [name for name in ("dsr", "cd") if baseline.get(name) is True]
    if not watched:
        return

    inactive_since: float | None = None
    while not stop_event.is_set():
        time.sleep(0.25)
        status = engine.modem_status()
        if not status:
            sys.stderr.write("Serial bridge stopped: serial port closed.\n")
            stop_event.set()
            return
        inactive = all(status.get(name) is False for name in watched)
        if inactive:
            inactive_since = inactive_since or time.monotonic()
            if time.monotonic() - inactive_since >= 1.5:
                lines = ", ".join(f"{name.upper()}={status.get(name)}" for name in watched)
                sys.stderr.write(
                    f"Serial bridge stopped: modem control lines inactive ({lines}). Device may be powered off.\n"
                )
                stop_event.set()
                return
        else:
            inactive_since = None


@app.command()
def track(
    port: Annotated[str, typer.Argument(help="Serial port, e.g. /dev/ttyUSB0 or COM3")],
    keyword: Annotated[str, typer.Option("--keyword", "-k", help="Keyword or regex pattern to track")],
    baudrate: Annotated[int, typer.Option("--baud", "-b", help="Baud rate")] = 115200,
    window: Annotated[int, typer.Option("--window", "-w", help="Context window lines around each match")] = 50,
    regex: Annotated[bool, typer.Option("--regex", help="Treat keyword as a regex pattern")] = False,
    output: Annotated[Path | None, typer.Option("--output", "-o", help="Report output path")] = None,
    max_events: Annotated[int, typer.Option("--max-events", help="Maximum tracked events before eviction")] = 5000,
    module: Annotated[str | None, typer.Option("--module", "-m", help="Module model, e.g. RG255AA")] = None,
    bytesize: Annotated[int, typer.Option(help="Data bits: 5, 6, 7, 8")] = 8,
    parity: Annotated[str, typer.Option(help="Parity: N, E, O, M, S")] = "N",
    stopbits: Annotated[float, typer.Option(help="Stop bits: 1, 1.5, 2")] = 1,
    timeout: Annotated[float, typer.Option(help="Read timeout in seconds")] = 0.2,
    xonxoff: Annotated[bool, typer.Option(help="Enable software flow control")] = False,
    rtscts: Annotated[bool, typer.Option(help="Enable RTS/CTS hardware flow control")] = False,
    dsrdtr: Annotated[bool, typer.Option(help="Enable DSR/DTR hardware flow control")] = False,
    dtr: Annotated[bool | None, typer.Option("--dtr/--no-dtr", help="Set DTR line after open")] = None,
    rts: Annotated[bool | None, typer.Option("--rts/--no-rts", help="Set RTS line after open")] = None,
) -> None:
    """Track a keyword/pattern on a serial port and generate a context report.

    Connects to a serial port, monitors incoming data for the given keyword,
    captures context windows (+/- N lines) around each match, and generates
    a Markdown report on Ctrl+C.
    """
    if not keyword:
        console.print("[red]--keyword is required[/red]")
        raise typer.Exit(code=1)

    config = _build_serial_config(
        port=port,
        baudrate=baudrate,
        bytesize=bytesize,
        parity=parity,
        stopbits=stopbits,
        timeout=timeout,
        xonxoff=xonxoff,
        rtscts=rtscts,
        dsrdtr=dsrdtr,
        dtr=dtr,
        rts=rts,
    )
    metadata = SessionMetadata(
        module=module,
        port=port,
        baudrate=baudrate,
    )
    tracker = LogTracker(
        keyword=keyword,
        window_size=window,
        use_regex=regex,
        max_events=max_events,
        metadata=metadata,
    )

    engine = SerialEngine(config)
    running = True

    def on_signal(signum: int, frame: object) -> None:
        nonlocal running
        running = False

    signal.signal(signal.SIGINT, on_signal)
    signal.signal(signal.SIGTERM, on_signal)

    console.print(
        f"[bold cyan]Tracking '{keyword}'[/bold cyan]"
        + (" (regex)" if regex else "")
        + f" on [green]{port}[/green] @ {baudrate}"
        f" — window: +/-{window} lines"
    )
    console.print("[dim]Press Ctrl+C to stop and generate report.[/dim]")
    console.print()

    try:
        with engine:
            for record in engine.iter_records():
                if not running:
                    break
                matched = tracker.on_line(record)
                if matched:
                    _print_track_status(tracker)
    except (SerialException, OSError) as exc:
        console.print(f"[red]Serial error: {exc}[/red]")
        raise typer.Exit(code=1)

    console.print()
    console.print("[green]Tracking stopped.[/green]")
    console.print(
        f"Hits: {tracker.hit_count} | Lines processed: {tracker.line_count}"
    )

    if tracker.events_discarded > 0:
        console.print(
            f"[yellow]Event limit ({max_events}) exceeded; "
            f"{tracker.events_discarded} oldest events discarded.[/yellow]"
        )

    report = tracker.generate_report()
    if output is None:
        ts = datetime.now().strftime("%Y%m%d-%H%M%S")
        output = resolve_sessions_dir() / f"track-{ts}.md"
    saved_path = save_report(report, output)
    console.print(f"[green]Report saved to: {saved_path}[/green]")


def _print_track_status(tracker: LogTracker) -> None:
    last = tracker._events[-1] if tracker._events else None
    preview = ""
    if last:
        text = last.match_line.strip()
        preview = text[:80] + ("..." if len(text) > 80 else "")
    sys.stdout.write(
        f"\rHits: {tracker.hit_count} | "
        f"Last: L{last.match_line_number if last else '-'} "
        f"'{preview}'"
        + " " * 20
    )
    sys.stdout.flush()

    if tracker._limit_warned and tracker.hit_count == tracker.max_events:
        sys.stderr.write(
            f"\n[WARNING] Event limit ({tracker.max_events}) reached; "
            "oldest events are being discarded.\n"
        )
        sys.stderr.flush()


@app.command()
def observe(
    config: Annotated[Path, typer.Option("--config", "-c", help="Path to observe.yaml")],
    port_override: Annotated[str | None, typer.Option("--port", "-p", help="Override serial port from config")] = None,
    baudrate_override: Annotated[int | None, typer.Option("--baud", "-b", help="Override baudrate from config")] = None,
    output: Annotated[Path | None, typer.Option("--output", "-o", help="Report output path")] = None,
    dry_run: Annotated[bool, typer.Option("--dry-run", help="Validate config and exit without connecting")] = False,
    verify_only: Annotated[str | None, typer.Option("--verify-only", help="Re-run verify script against an existing log file")] = None,
) -> None:
    """Observe serial logs according to an observe.yaml config written by an AI Agent.

    The observe.yaml defines what patterns to watch, context windows, assertions,
    and an optional verify script.  The tool executes mechanically -- no AI logic.
    """
    if not config.exists():
        console.print(f"[red]Config file not found: {config}[/red]")
        raise typer.Exit(code=1)

    try:
        obs_config = parse_observe_config(config)
    except ValueError as exc:
        console.print(f"[red]Config error: {exc}[/red]")
        raise typer.Exit(code=1)

    # Apply CLI overrides
    if port_override:
        obs_config.port = port_override
    if baudrate_override:
        obs_config.baudrate = baudrate_override
    if obs_config.port.strip().lower() == "auto" and not dry_run and not verify_only:
        ports = SerialEngine.list_available_ports()
        if not ports:
            console.print("[red]No serial ports found for observe port:auto[/red]")
            raise typer.Exit(code=1)
        obs_config.port = ports[0]["device"]
        console.print(f"[dim]Resolved observe port:auto -> {obs_config.port}[/dim]")

    # --dry-run
    if dry_run:
        console.print(dry_run_summary(obs_config))
        return

    # --verify-only
    if verify_only:
        _run_verify_only(obs_config, Path(verify_only), output)
        return

    # Build serial config
    serial_config = _build_serial_config(
        port=obs_config.port,
        baudrate=obs_config.baudrate,
    )

    engine = ObserveEngine(obs_config)
    serial = SerialEngine(serial_config)

    running = True

    def on_signal(signum: int, frame: object) -> None:
        nonlocal running
        running = False

    signal.signal(signal.SIGINT, on_signal)
    signal.signal(signal.SIGTERM, on_signal)

    console.print(
        f"[bold cyan]Observing[/bold cyan] on [green]{obs_config.port}[/green]"
        f" @ {obs_config.baudrate}"
        f" — {len(obs_config.watch)} watch item(s)"
    )
    if obs_config.capture_duration > 0:
        console.print(
            f"[dim]Auto-stop after {obs_config.capture_duration}s[/dim]"
        )
    else:
        console.print("[dim]Press Ctrl+C to stop and generate report.[/dim]")
    console.print()

    engine.start()

    try:
        with serial:
            start_time = time.monotonic()
            for record in serial.iter_records():
                if not running:
                    break
                if (
                    obs_config.capture_duration > 0
                    and (time.monotonic() - start_time) >= obs_config.capture_duration
                ):
                    console.print()
                    console.print("[dim]Capture duration reached, stopping...[/dim]")
                    break
                engine.on_line(record)
                _print_observe_status(engine, obs_config)
    except (SerialException, OSError) as exc:
        console.print(f"[red]Serial error: {exc}[/red]")
        raise typer.Exit(code=1)
    finally:
        engine.stop()

    console.print()
    console.print("[green]Observation stopped.[/green]")
    console.print(
        f"Hits: {engine.hit_count} | Lines: {engine.line_count}"
    )

    report = engine.generate_report()
    markdown = format_report_markdown(report)

    if output is None:
        ts = datetime.now().strftime("%Y%m%d-%H%M%S")
        output = resolve_sessions_dir() / f"{obs_config.session}-{ts}.md"

    output.parent.mkdir(parents=True, exist_ok=True)
    output.write_text(markdown, encoding="utf-8")
    console.print(f"[green]Report saved to: {output}[/green]")

    overall = "PASS" if report.passed else "FAIL"
    color = "green" if report.passed else "red"
    console.print(f"[bold {color}]Overall: {overall}[/bold {color}]")


def _print_observe_status(engine: ObserveEngine, obs_config) -> None:  # type: ignore[no-untyped-def]
    elapsed = engine.elapsed_seconds
    parts = [
        f"Lines: {engine.line_count}",
        f"Elapsed: {int(elapsed)}s",
    ]
    for item in obs_config.watch:
        count = engine.hit_count_for(item.name)
        parts.append(f"[{item.name[:12]}]: {count}")
    status = " | ".join(parts)
    sys.stdout.write(f"\r{status}" + " " * 30)
    sys.stdout.flush()


def _run_verify_only(
    obs_config,  # type: ignore[no-untyped-def]
    log_path: Path,
    output: Path | None,
) -> None:
    """Run only the verify script from a config against an existing log."""
    if not log_path.exists():
        console.print(f"[red]Log file not found: {log_path}[/red]")
        raise typer.Exit(code=1)

    obs_config.full_log = str(log_path.resolve())
    engine = ObserveEngine(obs_config)
    engine.start()
    engine.stop()

    report = engine.generate_report()
    markdown = format_report_markdown(report)

    if output is None:
        ts = datetime.now().strftime("%Y%m%d-%H%M%S")
        output = resolve_sessions_dir() / f"{obs_config.session}-verify-{ts}.md"

    output.parent.mkdir(parents=True, exist_ok=True)
    output.write_text(markdown, encoding="utf-8")
    console.print(f"[green]Verify report saved to: {output}[/green]")

    overall = "PASS" if report.passed else "FAIL"
    color = "green" if report.passed else "red"
    console.print(f"[bold {color}]Overall: {overall}[/bold {color}]")


@app.command()
def scan(
    log_file: Annotated[Path, typer.Argument(help="Serial log file to scan")],
) -> None:
    """Scan a log file with built-in failure patterns."""

    matcher = FailureMatcher()
    events = matcher.scan_file(log_file)
    if not events:
        console.print("[green]No known failure pattern matched.[/green]")
        return

    table = Table(title="Failure Events")
    table.add_column("Severity")
    table.add_column("Name")
    table.add_column("Line")
    table.add_column("Hint")
    for event in events:
        table.add_row(event.severity, event.name, str(event.line_number), event.hint)
    console.print(table)


@app.command("pack-context")
def pack_context(
    log_file: Annotated[Path, typer.Argument(help="Serial log file to package")],
    output: Annotated[Path | None, typer.Option("--output", "-o", help="Markdown output path")] = None,
    module: Annotated[str | None, typer.Option(help="Module model, e.g. RG255AA")] = None,
    sdk_version: Annotated[str | None, typer.Option(help="SDK version")] = None,
    firmware: Annotated[str | None, typer.Option(help="Firmware version")] = None,
    port: Annotated[str | None, typer.Option(help="Serial port used during capture")] = None,
    baudrate: Annotated[int | None, typer.Option(help="Baud rate used during capture")] = None,
) -> None:
    """Build a Markdown context package from a log file."""

    metadata = SessionMetadata(
        module=module,
        sdk_version=sdk_version,
        firmware=firmware,
        port=port,
        baudrate=baudrate,
    )
    packer = ContextPacker()
    package = packer.build_from_log(log_file, metadata=metadata)
    markdown = packer.to_markdown(package)

    if output:
        output.parent.mkdir(parents=True, exist_ok=True)
        output.write_text(markdown, encoding="utf-8")
        console.print(f"[green]Context written to {output}[/green]")
    else:
        sys.stdout.write(markdown)


@app.command("export-to-ai")
def export_to_ai(
    log_file: Annotated[Path, typer.Argument(help="Serial log file to export as an AI prompt")],
    output: Annotated[Path | None, typer.Option("--output", "-o", help="Markdown prompt output path")] = None,
    module: Annotated[str | None, typer.Option(help="Module model, e.g. RG255AA")] = None,
    sdk_version: Annotated[str | None, typer.Option(help="SDK version")] = None,
    firmware: Annotated[str | None, typer.Option(help="Firmware version")] = None,
    port: Annotated[str | None, typer.Option(help="Serial port used during capture")] = None,
    baudrate: Annotated[int | None, typer.Option(help="Baud rate used during capture")] = None,
) -> None:
    """Build an AI-chat-ready Markdown prompt from a serial log."""

    metadata = SessionMetadata(
        module=module,
        sdk_version=sdk_version,
        firmware=firmware,
        port=port,
        baudrate=baudrate,
    )
    workspace_paths = [Path.cwd()]
    package = build_ai_prompt_from_log(
        log_file,
        metadata=metadata,
        workspace_paths=workspace_paths,
    )
    if output is None:
        output = resolve_sessions_dir() / f"ai_prompt_{int(time.time())}.md"
    output.parent.mkdir(parents=True, exist_ok=True)
    output.write_text(package.prompt, encoding="utf-8")

    console.print(f"[green]AI prompt written to {output}[/green]")
    console.print(f"[cyan]Scanned {package.line_count} log lines; matched {len(package.events)} failure event(s).[/cyan]")
    if package.truncated:
        console.print("[yellow]Log content was truncated to fit AI chat context.[/yellow]")
    for warning in package.warnings:
        console.print(f"[yellow]{warning}[/yellow]")


@app.command("skill-search")
def skill_search(
    query: Annotated[str, typer.Argument(help="Keyword to search in the local knowledge corpus")],
    root: Annotated[
        Path | None,
        typer.Option(help="Search only this directory instead of the workspace corpus"),
    ] = None,
    limit: Annotated[int, typer.Option(help="Maximum results")] = 10,
) -> None:
    """Search the local Markdown knowledge corpus without using tokens.

    Defaults to the workspace ``knowledge/`` and ``commands/`` directories, so the
    error-code reference, the SDK docs and the AT command presets are all covered.
    """

    kb = SkillKnowledgeBase(root=root) if root is not None else SkillKnowledgeBase.for_workspace()
    results = kb.search(query=query, limit=limit)
    if not results:
        console.print("[yellow]No local knowledge result found.[/yellow]")
        return

    table = Table(title="Skill Search Results")
    table.add_column("Score")
    table.add_column("Title")
    table.add_column("Path")
    table.add_column("Snippet")
    for result in results:
        table.add_row(str(result.score), result.title, str(result.path), result.snippet)
    console.print(table)


# ---------------------------------------------------------------------------
# Settings management
# ---------------------------------------------------------------------------
@app.command()
def settings(
    ctx: typer.Context,
    env_file: Annotated[
        Path | None,
        typer.Option("--env-file", "-e", help="Path to .env file (default: auto-discover)"),
    ] = None,
) -> None:
    """View and manage tool settings stored in a .env file.

    Use subcommands to get, set, or list configuration values.
    """
    settings_obj = AppSettings.load(env_file)
    show_all = ctx.invoked_subcommand is None

    if show_all:
        all_values = settings_obj.all()
        env_path = settings_obj.env_path

        console.print(f"[bold]Settings file:[/bold] {env_path}")
        if not env_path.exists():
            console.print("[yellow]File does not exist yet. Use 'probex settings init' to create it.[/yellow]")
        console.print("")

        table = Table(title="probeX Settings", title_style="bold cyan")
        table.add_column("Key", style="cyan", no_wrap=True)
        table.add_column("Type", style="dim")
        table.add_column("Current Value", style="green")
        table.add_column("Default", style="white")
        table.add_column("Description")
        for key, (typ, default, desc) in SETTING_META.items():
            current = all_values.get(key, default)
            table.add_row(
                key,
                typ.__name__,
                str(current),
                str(default),
                desc,
            )
        console.print(table)


@app.command()
def settings_get(
    key: Annotated[str, typer.Argument(help="Setting key, e.g. SERIAL_DEFAULT_BAUDRATE")],
    env_file: Annotated[
        Path | None,
        typer.Option("--env-file", "-e", help="Path to .env file (default: auto-discover)"),
    ] = None,
) -> None:
    """Show the current value of a single setting."""
    settings_obj = AppSettings.load(env_file)

    if key not in SETTING_META:
        console.print(f"[red]Unknown setting key:[/red] {key}")
        console.print("Use [cyan]probex settings[/cyan] to see all available keys.")
        raise typer.Exit(code=1)

    typ, default, desc = SETTING_META[key]
    value = settings_obj.get(key, typ)
    env_path = settings_obj.env_path

    console.print(f"[bold]Key:[/bold]          {key}")
    console.print(f"[bold]Type:[/bold]         {typ.__name__}")
    console.print(f"[bold]Current value:[/bold] {value}")
    console.print(f"[bold]Default:[/bold]      {default}")
    console.print(f"[bold]Description:[/bold]  {desc}")
    console.print(f"[bold]From file:[/bold]    {env_path}")


@app.command()
def settings_set(
    kv: Annotated[str, typer.Argument(help="KEY=VALUE pair, e.g. SERIAL_DEFAULT_BAUDRATE=921600")],
    env_file: Annotated[
        Path | None,
        typer.Option("--env-file", "-e", help="Path to .env file (default: auto-discover)"),
    ] = None,
) -> None:
    """Set a setting value and persist to .env."""
    if "=" not in kv:
        console.print("[red]Invalid format. Use KEY=VALUE, e.g. SERIAL_DEFAULT_BAUDRATE=921600[/red]")
        raise typer.Exit(code=1)

    key, raw_value = kv.split("=", 1)
    key = key.strip()
    raw_value = raw_value.strip()

    if key not in SETTING_META:
        console.print(f"[red]Unknown setting key:[/red] {key}")
        console.print("Use [cyan]probex settings[/cyan] to see all available keys.")
        raise typer.Exit(code=1)

    settings_obj = AppSettings.load(env_file)
    typ, default, desc = SETTING_META[key]

    try:
        from .settings import _parse_env_value
        parsed = _parse_env_value(raw_value, typ)
    except ValueError as exc:
        console.print(f"[red]Invalid value for {key} ({typ.__name__}):[/red] {exc}")
        raise typer.Exit(code=1) from exc

    old_value = settings_obj.get(key, typ)
    settings_obj.set(key, parsed)
    console.print(f"[green]Set[/green] {key} = {_format_env_value_for_display(parsed)}")
    console.print(f"  [dim]Old: {old_value}  |  Type: {typ.__name__}  |  Description: {desc}[/dim]")
    console.print(f"  [dim]File: {settings_obj.env_path}[/dim]")

    # If the setting affects serial defaults, show a hint
    if key.startswith("SERIAL_DEFAULT_"):
        console.print("  [yellow]Hint:[/yellow] Serial commands will use this new default unless overridden by CLI flags.")


@app.command()
def settings_init(
    env_file: Annotated[
        Path | None,
        typer.Option("--env-file", "-e", help="Path to .env file (default: .env in project root)"),
    ] = None,
    force: Annotated[
        bool,
        typer.Option("--force", "-f", help="Overwrite existing .env file"),
    ] = False,
) -> None:
    """Create a .env file with all default settings as a starting point."""
    output_path = find_env_path(env_file)

    if output_path.exists() and not force:
        console.print(f"[yellow]{output_path} already exists. Use --force to overwrite.[/yellow]")
        raise typer.Exit(code=0)

    output_path.parent.mkdir(parents=True, exist_ok=True)

    lines = [
        "# probeX - Settings",
        f"# Generated by probex v{__version__}",
        f"# {datetime.now().strftime('%Y-%m-%d %H:%M:%S')}",
        "#",
        "# Uncomment and modify any line to override the default value.",
        "# Run 'probex settings' to see current values.",
        "",
    ]
    for key, (typ, default, desc) in SETTING_META.items():
        lines.append(f"# {desc}")
        lines.append(f"# Type: {typ.__name__}  |  Default: {default}")
        lines.append(f"# {key}=")
        lines.append("")

    output_path.write_text("\n".join(lines), encoding="utf-8")
    console.print(f"[green]Created[/green] {output_path}")
    console.print("\nEdit the file, then run [cyan]probex settings[/cyan] to see your changes.")
    console.print("Use [cyan]probex settings set KEY=VALUE[/cyan] to change values from the CLI.")


def _format_env_value_for_display(value: object) -> str:
    """Format a value for user-friendly display."""
    if isinstance(value, bool):
        return "true" if value else "false"
    return str(value)


def _load_settings_defaults() -> AppSettings | None:
    """Load settings from .env if available, returning None if no .env found."""
    try:
        settings = AppSettings.load()
        if settings.env_path.exists():
            return settings
    except Exception:
        pass
    return None


def _apply_settings_kwargs(settings: AppSettings | None, kwargs: dict[str, object]) -> dict[str, object]:
    """Merge .env settings into *kwargs* for keys that still have their default value.

    Only applies settings for serial config, log dir, and display preferences.
    """
    if settings is None:
        return kwargs

    merged = dict(kwargs)

    # Serial config keys
    serial_overrides: dict[str, str] = {
        "baudrate": "SERIAL_DEFAULT_BAUDRATE",
        "bytesize": "SERIAL_DEFAULT_BYTESIZE",
        "parity": "SERIAL_DEFAULT_PARITY",
        "stopbits": "SERIAL_DEFAULT_STOPBITS",
        "timeout": "SERIAL_DEFAULT_TIMEOUT",
        "xonxoff": "SERIAL_DEFAULT_XONXOFF",
        "rtscts": "SERIAL_DEFAULT_RTSCTS",
        "dsrdtr": "SERIAL_DEFAULT_DSRDTR",
        "dtr": "SERIAL_DEFAULT_DTR",
        "rts": "SERIAL_DEFAULT_RTS",
    }
    for arg_key, env_key in serial_overrides.items():
        if arg_key not in merged:
            meta = SETTING_META[env_key]
            merged[arg_key] = settings.get(env_key, meta[0])

    # Display / log settings
    display_overrides: dict[str, str] = {
        "log_dir": "LOG_DIR",
        "log_max_bytes": "LOG_MAX_BYTES",
        "display_timestamp": "DISPLAY_TIMESTAMP",
        "show_tx": "SHOW_TX",
        "color_commands": "COLOR_COMMANDS",
        "local_echo": "LOCAL_ECHO",
        "raw_input": "RAW_INPUT",
        "line_ending": "SERIAL_DEFAULT_LINE_ENDING",
    }
    for arg_key, env_key in display_overrides.items():
        if arg_key not in merged:
            meta = SETTING_META[env_key]
            merged[arg_key] = settings.get(env_key, meta[0])

    return merged


def _apply_settings_to_locals(
    settings: AppSettings | None,
    local_vars: dict[str, object],
    keys: list[str],
) -> dict[str, object]:
    """Update *local_vars* with .env settings for the requested *keys*.

    Only applies settings that have been set in the .env file (not just defaults).
    """
    if settings is None:
        return local_vars

    updated = dict(local_vars)
    env_map: dict[str, str] = {
        "baudrate": "SERIAL_DEFAULT_BAUDRATE",
        "bytesize": "SERIAL_DEFAULT_BYTESIZE",
        "parity": "SERIAL_DEFAULT_PARITY",
        "stopbits": "SERIAL_DEFAULT_STOPBITS",
        "timeout": "SERIAL_DEFAULT_TIMEOUT",
        "xonxoff": "SERIAL_DEFAULT_XONXOFF",
        "rtscts": "SERIAL_DEFAULT_RTSCTS",
        "dsrdtr": "SERIAL_DEFAULT_DSRDTR",
        "dtr": "SERIAL_DEFAULT_DTR",
        "rts": "SERIAL_DEFAULT_RTS",
        "line_ending": "SERIAL_DEFAULT_LINE_ENDING",
        "log_dir": "LOG_DIR",
        "log_max_bytes": "LOG_MAX_BYTES",
        "display_timestamp": "DISPLAY_TIMESTAMP",
        "show_tx": "SHOW_TX",
        "color_commands": "COLOR_COMMANDS",
        "local_echo": "LOCAL_ECHO",
        "raw_input": "RAW_INPUT",
        "log_enabled": "LOG_ENABLED",
    }
    for key in keys:
        env_key = env_map.get(key)
        if env_key is None:
            continue
        meta = SETTING_META.get(env_key)
        if meta is None:
            continue
        env_val = settings._raw.get(env_key)
        if env_val is not None:
            from .settings import _parse_env_value
            try:
                updated[key] = _parse_env_value(env_val, meta[0])
            except (ValueError, TypeError):
                pass  # ignore invalid .env values silently

    return updated


def _build_serial_config(
    port: str,
    baudrate: int = 115200,
    bytesize: int = 8,
    parity: str = "N",
    stopbits: float = 1,
    timeout: float = 0.2,
    xonxoff: bool = False,
    rtscts: bool = False,
    dsrdtr: bool = False,
    dtr: bool | None = None,
    rts: bool | None = None,
) -> SerialConfig:
    return SerialConfig(
        port=port,
        baudrate=baudrate,
        bytesize=bytesize,
        parity=parity.upper(),
        stopbits=stopbits,
        timeout=timeout,
        xonxoff=xonxoff,
        rtscts=rtscts,
        dsrdtr=dsrdtr,
        dtr=dtr,
        rts=rts,
    )


def _build_remote_target(
    protocol: str,
    host: str,
    port: int,
    username: str | None,
    timeout: float,
) -> "RemoteTarget":
    return RemoteTarget(protocol=protocol, host=host, port=port, username=username, timeout=timeout)


def _sanitize_log_name(text: str) -> str:
    return re.sub(r"[^A-Za-z0-9_.-]+", "_", text).strip("_") or "session"


def _open_protocol_logger(
    log_dir: Path,
    protocol: str,
    host: str,
    log_enabled: bool,
) -> SessionLogger | None:
    if not log_enabled:
        return None
    return SessionLogger(log_dir=log_dir, prefix=f"{protocol}_{_sanitize_log_name(host)}")


def _close_logger(logger: SessionLogger | None) -> None:
    if logger is not None:
        logger.close()


def _write_remote_result_log(
    logger: SessionLogger | None,
    protocol: str,
    target: str,
    result: "RemoteCommandResult",
) -> None:
    if logger is None:
        return
    logger.write_line(f"[META] protocol={protocol} target={target} exit_code={result.exit_code}")
    logger.write_line(f"[TX] {result.command}")
    if result.stdout:
        for line in result.stdout.rstrip("\n").splitlines():
            logger.write_line(f"[RX] {line}")
    if result.stderr:
        for line in result.stderr.rstrip("\n").splitlines():
            logger.write_line(f"[ERR] {line}")


def _print_remote_result(result: "RemoteCommandResult") -> None:
    if result.stdout:
        console.print(result.stdout, markup=False, end="" if result.stdout.endswith("\n") else "\n")
    if result.stderr:
        console.print(
            result.stderr,
            markup=False,
            style="yellow",
            end="" if result.stderr.endswith("\n") else "\n",
        )
    if result.succeeded:
        console.print(f"[green]Command finished with exit code {result.exit_code}[/green]")
        return
    console.print(f"[red]Command finished with exit code {result.exit_code}[/red]")
    raise typer.Exit(code=result.exit_code or 1)


def _print_remote_entries(entries: list[RemotePathEntry], remote_path: str, protocol: str) -> None:
    table = Table(title=f"{protocol} Listing: {remote_path}")
    table.add_column("Type")
    table.add_column("Path", style="cyan")
    table.add_column("Size", justify="right")
    table.add_column("Modified")
    for entry in entries:
        table.add_row(
            "dir" if entry.is_dir else "file",
            entry.path,
            "" if entry.size is None else str(entry.size),
            "" if entry.modified_at is None else entry.modified_at.isoformat(timespec="seconds"),
        )
    console.print(table)


def _print_remote_entries_json(entries: list[RemotePathEntry], remote_path: str, protocol: str) -> None:
    payload = {
        "protocol": protocol.lower(),
        "path": remote_path,
        "entries": [
            {
                "path": entry.path,
                "type": "dir" if entry.is_dir else "file",
                "isDir": entry.is_dir,
                "size": entry.size,
                "modifiedAt": None
                if entry.modified_at is None
                else entry.modified_at.isoformat(timespec="seconds"),
            }
            for entry in entries
        ],
    }
    console.print_json(data=payload)


def _format_subprocess_command(command: list[str]) -> str:
    if platform.system().lower() == "windows":
        return subprocess.list2cmdline(command)
    return " ".join(command)


def _record_to_display_text(
    raw: bytes,
    text: str,
    hex_display: bool,
    color_commands: bool = True,
) -> str:
    clean = _strip_ansi(text)
    display = _highlight_terminal_text(clean) if color_commands else escape(clean)
    if not hex_display:
        return display
    return f"{display}  [dim]HEX:{format_hex(raw)}[/dim]"


def _record_to_native_display_text(
    raw: bytes,
    text: str,
    timestamp: datetime,
    display_timestamp: bool,
    hex_display: bool,
    color_commands: bool = True,
    strip_ansi: bool = True,
) -> str:
    line_suffix = _raw_line_suffix(raw)
    clean = _strip_ansi(text) if strip_ansi else text
    if display_timestamp:
        clean = f"[{timestamp.isoformat(timespec='milliseconds')}] {clean}"
    if not strip_ansi:
        display = clean
        if not hex_display:
            return display + line_suffix
        suffix = f"  HEX:{format_hex(raw)}"
    else:
        display = _highlight_terminal_text(clean) if color_commands else escape(clean)
        if not hex_display:
            return display + line_suffix
        suffix = f"  [dim]HEX:{format_hex(raw)}[/dim]"
    return display + suffix + line_suffix


LINUX_COMMANDS = {
    "ifconfig", "reboot", "logread", "dmesg", "ls", "cd", "pwd", "cat", "grep",
    "ps", "top", "ping", "route", "ip", "netstat", "df", "free", "uname", "mount",
    "umount", "kill", "vi", "vim", "nano", "echo", "export", "chmod", "chown",
    "cp", "mv", "rm", "mkdir", "rmdir", "tar", "scp", "ssh", "iwconfig", "tcpdump",
}

ATTENTION_KEYWORDS = {
    "error",
    "fail",
    "failed",
    "panic",
    "warning",
    "warn",
    "critical",
    "fatal",
    "exception",
    "timeout",
    "abort",
    "denied",
    "not found",
    "unable",
    "invalid",
    "oom",
    "killed",
    "dead",
    "crash",
}

# Regex to strip ANSI escape sequences (colors, cursor movement, etc.)
# The ? and ! are intermediate characters in private CSI sequences (e.g. ESC[?1049h, ESC[!p).
_ANSI_ESCAPE_RE = re.compile(r"""
    \x1b\[[0-9;?!=]*[a-zA-Z]    # CSI sequences:  ESC[<params><letter>
    |\x1b\][0-9;]*\x07          # OSC sequences:  ESC]<params>BEL
    |\x1b\][0-9;]*\x1b\\        # OSC sequences:  ESC]<params>ESC\
    |\x1b[PX^_]                  # Other escape sequences
    |\x1b[\\()\[\]{}#%()<>]     # Two-character escapes
""", re.VERBOSE)


def _strip_ansi(text: str) -> str:
    """Remove ANSI escape sequences from *text*, returning clean visible text."""
    return _ANSI_ESCAPE_RE.sub("", text)


def _highlight_linux_commands(text: str) -> str:
    """Wrap common Linux commands in Rich markup for highlighting."""
    escaped = escape(text)
    command_pattern = "|".join(re.escape(command) for command in sorted(LINUX_COMMANDS, key=len, reverse=True))
    return re.sub(
        rf"(?<![\w./-])({command_pattern})(?![\w./-])",
        r"[bold magenta]\1[/bold magenta]",
        escaped,
    )


def _highlight_attention_keywords(text: str) -> str:
    """Highlight warning/error-like keywords in terminal output."""

    keyword_pattern = "|".join(re.escape(keyword) for keyword in sorted(ATTENTION_KEYWORDS, key=len, reverse=True))
    return re.sub(
        rf"(?<![\w/-])({keyword_pattern})(?![\w/-])",
        lambda match: f"[bold white on red]{match.group(0)}[/bold white on red]",
        text,
        flags=re.IGNORECASE,
    )


def _highlight_terminal_text(text: str) -> str:
    """Apply command and attention keyword highlighting to terminal text."""

    return _highlight_attention_keywords(_highlight_linux_commands(text))


def _raw_line_suffix(raw: bytes) -> str:
    if raw.endswith(b"\r\n"):
        return "\r\n"
    if raw.endswith(b"\n"):
        return "\n"
    if raw.endswith(b"\r"):
        return "\r"
    return ""


def _display_rx_line(
    display_text: str,
    state: _TerminalState,
    tui: bool,
    output: Callable[[object], None],
) -> None:
    if state.paused:
        state.pending_lines.append(display_text)
        return

    state.append_line(display_text)
    if not tui:
        output(display_text)


def _display_rx_native(
    display_text: str,
    state: _TerminalState,
    output: Callable[[object], None],
    raw_passthrough: bool = False,
) -> None:
    if state.paused:
        state.pending_lines.append(display_text)
        return

    state.append_line(display_text.rstrip("\r\n"))
    if raw_passthrough:
        output(_NativeRawText(display_text))
        return
    output(_NativeText(display_text))


@dataclass(frozen=True)
class _NativeRawText:
    text: str


@dataclass(frozen=True)
class _NativeText:
    text: str


def _monitor_input_hint(raw_input: bool, tui: bool) -> str:
    if tui:
        return "Type text and press Enter to send. Type :help for commands. Ctrl+C to quit."
    if raw_input and _raw_keyboard_supported():
        return "Raw input: every key sent immediately. Tab=0x09 | Ctrl+C=0x03(SIGINT) | Ctrl+]=quit | Backspace=0x7F."
    return (
        "Line input: type + Enter to send. Physical Tab is buffered locally here; "
        "use --raw-input for live shell completion or :tab <prefix> to send Tab once. "
        ":q to quit | Ctrl+C sends SIGINT(0x03) | double Ctrl+C quits. "
        "Unknown :commands (e.g. vim :w) are sent to device."
    )


def _warn_buffered_tab_input(line: str, output: Callable[[object], None]) -> None:
    if "\t" not in line:
        return
    output(
        "[yellow]Detected a literal Tab in line-input mode.[/yellow] "
        "VS Code buffers physical Tab locally, so you cannot see live shell completion. "
        "Use [bold]--raw-input[/bold] (or set [bold]probex.rawInput=true[/bold]) "
        "for visible device-side completion, or use [bold]:tab <prefix>[/bold]."
    )


def _raw_keyboard_supported() -> bool:
    return msvcrt is not None or (termios is not None and tty is not None and sys.stdin.isatty())


def _should_auto_enable_raw_input(raw_input: bool, force_line_input: bool) -> bool:
    if raw_input or force_line_input:
        return False
    if os.name == "nt":
        return False
    term_program = (os.environ.get("TERM_PROGRAM") or "").strip().lower()
    if term_program != "vscode":
        return False
    return _raw_keyboard_supported()


def _run_raw_input_loop(
    engine: SerialEngine,
    state: _TerminalState,
    logger: SessionLogger | None,
    line_ending: str,
    no_timestamp: bool,
    show_tx: bool,
    stop_event: threading.Event,
    output: Callable[[object], None],
) -> None:
    output("[dim]Raw shortcuts: Tab send 0x09 | Ctrl+] quit | Ctrl+C sends 0x03 (SIGINT) | Enter send configured line ending | Backspace send 0x7F[/dim]")
    old_attrs: Any | None = None
    old_windows_console_mode: int | None = None
    if msvcrt is None and termios is not None and tty is not None and sys.stdin.isatty():
        old_attrs = termios.tcgetattr(sys.stdin)
        tty.setraw(sys.stdin.fileno())
    if msvcrt is not None:
        old_windows_console_mode = _enable_windows_raw_console_mode()
    old_sigint_handler: signal.Handlers | Callable[[int, object], object] | int | None = None

    def forward_sigint_to_device(_signum: int, _frame: object) -> None:
        try:
            written = engine.write_bytes(b"\x03")
            _echo_raw_tx(state, "<Ctrl+C>", written, logger, no_timestamp, show_tx)
        except SerialException as exc:
            output(f"[red]Send failed:[/red] {exc}")
            stop_event.set()

    if msvcrt is not None:
        old_sigint_handler = signal.getsignal(signal.SIGINT)
        signal.signal(signal.SIGINT, forward_sigint_to_device)

    try:
        while not stop_event.is_set():
            key = _read_raw_key(stop_event)
            if key is None:
                continue
            if key == "\x03":
                written = engine.write_bytes(b"\x03")
                _echo_raw_tx(state, "<Ctrl+C>", written, logger, no_timestamp, show_tx)
                continue
            if key == "\x1d":
                output("[yellow]Raw input quit shortcut received.[/yellow]")
                stop_event.set()
                break
            if key in {"\x00", "\xe0", "\x1b"}:
                _discard_special_key_tail(stop_event)
                continue

            try:
                if key in {"\r", "\n"}:
                    written = engine.write("", line_ending=line_ending)
                    _echo_raw_tx(state, _line_ending_label(line_ending), written, logger, no_timestamp, show_tx)
                    continue
                if key in {"\b", "\x7f"}:
                    payload = b"\x7f"
                    written = engine.write_bytes(payload)
                    _echo_raw_tx(state, "<DEL>", written, logger, no_timestamp, show_tx)
                    continue
                if key == "\t":
                    written = engine.write_bytes(b"\x09")
                    _echo_raw_tx(state, "<TAB>", written, logger, no_timestamp, show_tx)
                    continue

                payload = key.encode("utf-8", errors="replace")
                written = engine.write_bytes(payload)
                _echo_raw_tx(state, _printable_key_label(key), written, logger, no_timestamp, show_tx)
            except SerialException as exc:
                output(f"[red]Send failed:[/red] {exc}")
                stop_event.set()
    finally:
        if old_sigint_handler is not None:
            signal.signal(signal.SIGINT, old_sigint_handler)
        if old_windows_console_mode is not None:
            _restore_windows_console_mode(old_windows_console_mode)
        if old_attrs is not None and termios is not None:
            termios.tcsetattr(sys.stdin, termios.TCSADRAIN, old_attrs)


def _read_raw_key(stop_event: threading.Event) -> str | None:
    while not stop_event.is_set():
        if msvcrt is not None:
            if msvcrt.kbhit():
                return msvcrt.getwch()
            time.sleep(0.005)
            continue

        readable, _, _ = select.select([sys.stdin], [], [], 0.01)
        if readable:
            return sys.stdin.read(1)
    return None


def _discard_special_key_tail(stop_event: threading.Event) -> None:
    if msvcrt is not None:
        if msvcrt.kbhit():
            _ = msvcrt.getwch()
        return
    if not sys.stdin.isatty():
        return
    readable, _, _ = select.select([sys.stdin], [], [], 0.001)
    if readable and not stop_event.is_set():
        _ = sys.stdin.read(1)


def _enable_windows_raw_console_mode() -> int | None:
    if os.name != "nt":
        return None
    windll = getattr(ctypes, "windll", None)
    if windll is None:
        return None

    kernel32 = windll.kernel32
    handle = kernel32.GetStdHandle(-10)
    if handle in (0, -1):
        return None

    current_mode = ctypes.c_uint()
    if kernel32.GetConsoleMode(handle, ctypes.byref(current_mode)) == 0:
        return None

    old_mode = int(current_mode.value)
    enable_echo_input = 0x0004
    enable_line_input = 0x0002
    new_mode = old_mode & ~enable_echo_input & ~enable_line_input
    if kernel32.SetConsoleMode(handle, new_mode) == 0:
        return None
    return old_mode


def _restore_windows_console_mode(mode: int) -> None:
    if os.name != "nt":
        return
    windll = getattr(ctypes, "windll", None)
    if windll is None:
        return

    kernel32 = windll.kernel32
    handle = kernel32.GetStdHandle(-10)
    if handle in (0, -1):
        return
    _ = kernel32.SetConsoleMode(handle, mode)


def _consume_pending_local_echo(text: str, state: _TerminalState) -> str:
    pending = state.pending_local_echo
    if not pending or not text:
        return text

    prefix_consume = 0
    prefix_limit = min(len(pending), len(text))
    while prefix_consume < prefix_limit and pending[prefix_consume] == text[prefix_consume]:
        prefix_consume += 1
    if prefix_consume > 0:
        state.pending_local_echo = pending[prefix_consume:]
        return text[prefix_consume:]

    suffix_consume = 0
    suffix_limit = min(len(pending), len(text))
    for size in range(suffix_limit, 0, -1):
        if text.endswith(pending[:size]):
            suffix_consume = size
            break
    if suffix_consume > 0:
        state.pending_local_echo = pending[suffix_consume:]
        return text[:-suffix_consume]

    return text


def _echo_raw_tx(
    state: _TerminalState,
    text: str,
    written: int,
    logger: SessionLogger | None,
    no_timestamp: bool,
    show_tx: bool,
) -> None:
    if state.local_echo:
        _apply_local_echo_feedback(state, text)
    if show_tx:
        sys.stdout.write(_format_tx_display(text, written) + "\n")
        sys.stdout.flush()
    if logger:
        logger.write_line(_format_tx_line(text, written, no_timestamp))


def _apply_local_echo_feedback(state: _TerminalState, text: str) -> None:
    if text == "<TAB>":
        return
    if text == "<DEL>":
        if state.local_input_buffer:
            state.local_input_buffer = state.local_input_buffer[:-1]
            if state.pending_local_echo:
                state.pending_local_echo = state.pending_local_echo[:-1]
            sys.stdout.write("\b \b")
            sys.stdout.flush()
        return
    if text == "<Ctrl+C>":
        state.local_input_buffer = ""
        state.pending_local_echo = ""
        return
    if text in {"\r", "\n", "\r\n"}:
        state.pending_local_echo += text
        state.local_input_buffer = ""
        sys.stdout.write(text)
        sys.stdout.flush()
        return
    if text.startswith("<") and text.endswith(">"):
        return

    state.local_input_buffer += text
    state.pending_local_echo += text
    sys.stdout.write(text)
    sys.stdout.flush()


def _line_ending_label(line_ending: str) -> str:
    normalized = line_ending.lower()
    if normalized == "none":
        return ""
    if normalized == "cr":
        return "\r"
    if normalized == "lf":
        return "\n"
    if normalized == "crlf":
        return "\r\n"
    return f"<{line_ending}>"


def _printable_key_label(key: str) -> str:
    if key.isprintable():
        return key
    return f"<0x{ord(key):02X}>"


def _handle_terminal_command(
    line: str,
    engine: SerialEngine,
    state: _TerminalState,
    logger: SessionLogger | None,
    quick_commands: dict[str, str],
    line_ending: str,
    no_timestamp: bool,
    show_tx: bool,
    output: Callable[[object], None],
) -> str:
    stripped = line.strip()
    lowered = stripped.lower()
    if not stripped.startswith(":") and lowered != "exit":
        return "send"

    if lowered in {":q", ":quit", "exit"}:
        return "quit"
    if lowered == ":help":
        _print_terminal_help(output)
        return "handled"
    if lowered == ":pause":
        state.paused = True
        output("[yellow]Display paused. Logs are still being saved. Use :resume.[/yellow]")
        return "handled"
    if lowered == ":resume":
        state.paused = False
        if state.pending_lines:
            output(f"[green]Display resumed. {len(state.pending_lines)} lines were buffered while paused.[/green]")
            for pending in state.pending_lines:
                state.append_line(pending)
            state.pending_lines.clear()
        else:
            output("[green]Display resumed.[/green]")
        return "handled"
    if lowered == ":clear":
        state.clear()
        return "handled"
    if lowered in {":up", ":scrollup"}:
        state.scroll_up(1)
        output("[green]Scrolled up 1 line. Use :end to return to live tail.[/green]")
        return "handled"
    if lowered in {":down", ":scrolldown"}:
        state.scroll_down(1)
        output("[green]Scrolled down 1 line.[/green]")
        return "handled"
    if lowered in {":pageup", ":pgup"}:
        state.page_up()
        output("[green]Page up. Use :pagedown or :end to return.[/green]")
        return "handled"
    if lowered in {":pagedown", ":pgdn"}:
        state.page_down()
        output("[green]Page down.[/green]")
        return "handled"
    if lowered in {":home", ":top"}:
        state.jump_top()
        output("[green]Jumped to oldest buffered line.[/green]")
        return "handled"
    if lowered in {":end", ":bottom", ":tail"}:
        state.jump_bottom()
        output("[green]Returned to live tail.[/green]")
        return "handled"
    if lowered == ":hex":
        state.hex_display = True
        output("[green]HEX display enabled.[/green]")
        return "handled"
    if lowered == ":text":
        state.hex_display = False
        output("[green]Text display enabled.[/green]")
        return "handled"
    if lowered == ":status":
        output(
            f"Connected: [cyan]{engine.is_open}[/cyan], "
            f"paused: [cyan]{state.paused}[/cyan], hex: [cyan]{state.hex_display}[/cyan], "
            f"scroll offset: [cyan]{state.scroll_offset}[/cyan]"
        )
        return "handled"
    if lowered == ":quick":
        _print_quick_commands(quick_commands, output)
        return "handled"
    if lowered.startswith(":quick "):
        name = stripped.split(maxsplit=1)[1]
        if name.lower() == "list":
            _print_quick_commands(quick_commands, output)
            return "handled"
        command = quick_commands.get(name)
        if command is None:
            output(f"[red]Unknown quick command:[/red] {name}")
            _print_quick_commands(quick_commands, output)
            return "handled"
        written = engine.write(command, line_ending=line_ending)
        if show_tx:
            output(f"[TX quick {name}] {command} ({written} bytes)")
        if logger:
            logger.write_line(_format_tx_line(command, written, no_timestamp))
        return "handled"
    if lowered.startswith(":send-hex "):
        payload = parse_hex_bytes(stripped.split(maxsplit=1)[1])
        written = engine.write_bytes(payload)
        if show_tx:
            output(f"[TX HEX] {format_hex(payload)} ({written} bytes)")
        if logger:
            logger.write_line(_format_tx_line(f"HEX {format_hex(payload)}", written, no_timestamp))
        return "handled"
    if lowered == ":tab":
        written = engine.write_bytes(b"\x09")
        if show_tx:
            output(f"[TX TAB] ({written} bytes)")
        if logger:
            logger.write_line(_format_tx_line("TAB", written, no_timestamp))
        return "handled"
    if lowered.startswith(":tab "):
        prefix = line.split(maxsplit=1)[1]
        written = engine.write(prefix, line_ending="none")
        written += engine.write_bytes(b"\x09")
        # Always show TX echo for :tab even when show_tx is off,
        # so the user can see what prefix was sent for completion.
        output(f"[TX] {prefix}<TAB> ({written} bytes)")
        if logger:
            logger.write_line(_format_tx_line(f"{prefix}<TAB>", written, no_timestamp))
        return "handled"

    # Lines starting with ':' that are not recognized local commands
    # (e.g. vim's :q!, :w, :s/foo/bar) are sent to the serial device.
    output(f"[dim]Sending to device: {escape(stripped)}[/dim]")
    written = engine.write(line, line_ending=line_ending)
    if show_tx:
        output(_format_tx_display(line, written))
    if logger:
        logger.write_line(_format_tx_line(line, written, no_timestamp))
    return "handled"


def _print_terminal_help(output: Callable[[object], None]) -> None:
    help_text = "\n".join([
        ":help - Show this help",
        ":q / :quit / exit - Quit monitor",
        ":pause - Pause screen output; keep logging",
        ":resume - Resume screen output",
        ":clear - Clear terminal screen",
        ":tab - Send a Tab (0x09) for shell auto-completion",
        ":tab <prefix> - Send <prefix> then Tab, e.g. :tab ql_at",
        ":up / :down - Scroll history by one line",
        ":pageup / :pagedown - Scroll history by one page",
        ":home / :end - Jump to oldest line / live tail",
        ":hex - Show RX bytes as HEX alongside text",
        ":text - Switch back to text display",
        ":send-hex 41 54 0D 0A - Send raw HEX bytes",
        ":quick / :quick list - List loaded quick commands",
        ":quick NAME - Send quick command by name",
        ":status - Show terminal state",
        "",
        "Ctrl+C sends SIGINT (0x03) to the device - use to interrupt running programs.",
        "Double Ctrl+C within 1 second quits the monitor.",
        "",
        "Note: Unknown :commands (e.g. vim :w, :q!) are automatically sent to the serial device.",
    ])
    output(help_text)


def _print_quick_commands(commands: dict[str, str], output: Callable[[object], None]) -> None:
    if not commands:
        output("[yellow]No quick commands loaded. Use --quick-file name=command file.[/yellow]")
        return
    lines = ["Quick Commands (use :quick NAME or :quick list):"]
    for name, command in commands.items():
        lines.append(f"  {name}: {command}")
    output("\n".join(lines))


def _format_tx_line(text: str, written: int, no_timestamp: bool) -> str:
    prefix = "[TX]" if no_timestamp else f"[{datetime.now().isoformat(timespec='milliseconds')}] [TX]"
    return f"{prefix} {text} ({written} bytes)"


def _format_tx_display(text: str, written: int) -> str:
    return f"[TX] {text} ({written} bytes)"


def _build_monitor_layout(state: _TerminalState) -> Layout:
    state.page_size = max(5, console.size.height - 7)
    visible_lines = state.visible_lines()
    body = Text.from_markup("\n".join(visible_lines)) if visible_lines else Text.from_markup("[dim]Waiting for serial data...[/dim]")
    scroll = "live tail" if state.scroll_offset == 0 else f"-{state.scroll_offset} lines"
    status = " | ".join(
        [
            f"Port: [cyan]{state.port}[/cyan]",
            f"Baud: [cyan]{state.baudrate}[/cyan]",
            f"Connected: [cyan]{state.connected}[/cyan]",
            f"Paused: [cyan]{state.paused}[/cyan]",
            f"HEX: [cyan]{state.hex_display}[/cyan]",
            f"Echo: [cyan]{state.local_echo}[/cyan]",
            f"View: [cyan]{scroll}[/cyan]",
            f"Quick commands: [cyan]{state.quick_command_count}[/cyan]",
        ]
    )
    layout = Layout()
    layout.split_column(
        Layout(Panel(Text(status), title="probeX Monitor", style="bold green"), size=3),
        Layout(Panel(body, title="Recent RX / system messages", border_style="cyan")),
        Layout(Panel(
            Text(
                "Commands: :help | :pause | :resume | :clear | :pageup | :pagedown | :home | :end | :hex | :text | :quick | :quick NAME | :status | :send-hex 41 54 0D 0A\n"
                f"Auto reconnect: [cyan]{state.reconnect}[/cyan] ({state.reconnect_interval}s)"
            ),
            title="Controls",
            style="dim",
        ), size=4),
    )
    return layout


def _load_command_lines(path: Path, skip_comments: bool) -> list[str]:
    commands: list[str] = []
    for raw_line in path.read_text(encoding="utf-8").splitlines():
        line = raw_line.strip()
        if skip_comments and (not line or line.startswith("#")):
            continue
        commands.append(line)
    return commands


def _current_user() -> str:
    return os.environ.get("USER") or os.environ.get("USERNAME") or getpass.getuser() or "unknown"


@dataclass
class _TerminalState:
    paused: bool = False
    hex_display: bool = False
    connected: bool = False
    port: str = ""
    baudrate: int = 0
    reconnect: bool = False
    reconnect_interval: float = 0.0
    local_echo: bool = True
    local_input_buffer: str = ""
    pending_local_echo: str = ""
    lines: deque[str] = field(default_factory=lambda: deque(maxlen=2000))
    pending_lines: list[str] = field(default_factory=list)
    quick_command_count: int = 0
    scroll_offset: int = 0
    page_size: int = 24
    live: Live | None = None

    def append_line(self, text: str) -> None:
        new_lines = text.splitlines() or [""]
        if self.scroll_offset > 0:
            self.scroll_offset += len(new_lines)
        for line in new_lines:
            self.lines.append(line)
        self._clamp_scroll()
        if self.live is not None:
            self.live.update(_build_monitor_layout(self))

    def clear(self) -> None:
        self.lines.clear()
        self.pending_lines.clear()
        self.scroll_offset = 0
        if self.live is not None:
            self.live.update(_build_monitor_layout(self))

    def visible_lines(self) -> list[str]:
        if not self.lines:
            return []
        self._clamp_scroll()
        all_lines = list(self.lines)
        end = len(all_lines) - self.scroll_offset
        start = max(0, end - self.page_size)
        return all_lines[start:end]

    def max_scroll_offset(self) -> int:
        return max(0, len(self.lines) - self.page_size)

    def scroll_up(self, count: int = 1) -> None:
        self.scroll_offset += max(1, count)
        self._clamp_scroll()
        self._refresh()

    def scroll_down(self, count: int = 1) -> None:
        self.scroll_offset -= max(1, count)
        self._clamp_scroll()
        self._refresh()

    def page_up(self) -> None:
        self.scroll_up(self.page_size)

    def page_down(self) -> None:
        self.scroll_down(self.page_size)

    def jump_top(self) -> None:
        self.scroll_offset = self.max_scroll_offset()
        self._refresh()

    def jump_bottom(self) -> None:
        self.scroll_offset = 0
        self._refresh()

    def _clamp_scroll(self) -> None:
        self.scroll_offset = max(0, min(self.scroll_offset, self.max_scroll_offset()))

    def _refresh(self) -> None:
        if self.live is not None:
            self.live.update(_build_monitor_layout(self))


def _current_group_names() -> list[str]:
    if grp is None:
        return []

    names: list[str] = []
    for gid in os.getgroups():
        try:
            names.append(grp.getgrgid(gid).gr_name)
        except KeyError:
            names.append(str(gid))
    return names


def _port_permission_report(port: str) -> str:
    path = Path(port)
    if not path.exists():
        return f"[red]Port does not exist:[/red] {port}"

    if grp is None:
        return (
            f"\nPort: [cyan]{port}[/cyan]\n"
            "Permission checks are not available on this platform.\n"
            f"{_permission_fix_hint(port, 'unknown')}"
        )

    stat_result = path.stat()
    owner_group = grp.getgrgid(stat_result.st_gid).gr_name
    mode = oct(stat_result.st_mode & 0o777)
    can_read = os.access(path, os.R_OK)
    can_write = os.access(path, os.W_OK)
    status = "[green]OK[/green]" if can_read and can_write else "[red]Permission problem[/red]"

    return (
        f"\nPort: [cyan]{port}[/cyan]\n"
        f"Owner group: [cyan]{owner_group}[/cyan]\n"
        f"Mode: [cyan]{mode}[/cyan]\n"
        f"Readable/Writable by current user: [cyan]{can_read}/{can_write}[/cyan]\n"
        f"Status: {status}\n"
        f"{_permission_fix_hint(port, owner_group)}"
    )


def _plain(text: str) -> str:
    """Strip rich markup tags so plain-text sinks (bridge stderr) never show [red]...[/red]."""
    try:
        return Text.from_markup(text).plain
    except Exception:
        return text


def _serial_open_error_kind(message: str) -> str:
    lowered = message.lower()
    if (
        "filenotfound" in lowered
        or "no such file" in lowered
        or "系统找不到" in message
        or "errno 2" in lowered
        or "winerror 2" in message
    ):
        return "missing"
    if (
        "permission" in lowered
        or "access is denied" in lowered
        or "拒绝访问" in message
        or "访问被拒绝" in message
        or "errno 13" in lowered
        or "winerror 5" in message
    ):
        return "access"
    if (
        "busy" in lowered
        or "device or resource busy" in lowered
        or "errno 16" in lowered
        or "被占用" in message
        or "occupied" in lowered
    ):
        return "busy"
    return "other"


def _format_serial_open_error(port: str, exc: SerialException) -> str:
    message = str(exc)
    kind = _serial_open_error_kind(message)
    label = f"[red]Failed to open serial port {escape(port)}:[/red]"

    if kind == "missing":
        return f"{label} port not found. Check the connection and the port name."
    if kind == "busy":
        return f"{label} port is in use by another program. Close it and retry."
    if kind == "access":
        if grp is not None and Path(port).exists():
            return (
                f"[red]Permission denied when opening {escape(port)}.[/red]\n\n"
                f"{_port_permission_report(port)}\n\n"
                "After applying the fix, close and reopen VS Code/terminal, then retry."
            )
        return (
            f"{label} access denied — the port is in use by another program or you lack "
            "permission. Close other apps using the port and retry."
        )
    return f"{label} {escape(message)}"


def _format_serial_bridge_error(port: str, exc: BaseException) -> str:
    """Format a read-time bridge failure (as opposed to an open-time failure).

    pyserial raises "device reports readiness to read but returned no data
    (device disconnected or multiple access on port?)" when another program holds
    the port on Linux, which reads as a confusing wall of text; translate it into a
    single actionable message.
    """
    message = str(exc)
    lowered = message.lower()
    if (
        "multiple access" in lowered
        or "returned no data" in lowered
        or "device disconnected" in lowered
    ):
        return (
            f"[red]Serial port {escape(port)} is in use by another program "
            f"(or the device was disconnected).[/red] Close the other program and retry."
        )
    return f"[red]Serial bridge reader stopped:[/red] {escape(message)}"


def _permission_fix_hint(port: str, owner_group: str) -> str:
    if grp is None:
        return (
            "\nSuggested fix on Windows:\n"
            "  [bold]Open Device Manager to verify the COM port exists and close any other app using it.[/bold]\n"
            f"Then retry:\n  [bold]probex monitor {port} --baud 115200[/bold]"
        )

    groups = set(_current_group_names())
    user = _current_user()
    if owner_group in groups:
        return (
            "\n[yellow]You are already in the device group. The process may need a fresh login "
            "session, or another program may be holding the port.[/yellow]"
        )

    return (
        "\nSuggested fix on Linux:\n"
        f"  [bold]sudo usermod -aG {owner_group} {user}[/bold]\n"
        "Then log out and log back in, or reboot. For a temporary shell-only refresh:\n"
        f"  [bold]newgrp {owner_group}[/bold]\n"
        f"Then retry:\n  [bold]probex monitor {port} --baud 115200[/bold]"
    )


@app.command("mcp")
def mcp(
    session_endpoint: Annotated[
        str,
        typer.Option(
            "--session-endpoint",
            help="Base URL of a running probeX desktop app, e.g. http://127.0.0.1:38471. "
            "Without it the tools open serial ports themselves.",
        ),
    ] = "",
    session_id: Annotated[str, typer.Option("--session-id", help="Session to drive")] = "",
    agent_id: Annotated[str, typer.Option("--agent-id", help="Calling agent's id")] = "",
    session_port: Annotated[
        str, typer.Option("--session-port", help="The port the session holds")
    ] = "",
    session_baud: Annotated[
        int | None, typer.Option("--session-baud", help="The session's baud rate")
    ] = None,
    timeout: Annotated[
        float, typer.Option("--timeout", help="Seconds to wait for the desktop app")
    ] = 300.0,
    token_env: Annotated[
        str,
        typer.Option("--token-env", help="Env var holding the API token"),
    ] = "PROBEX_SESSION_TOKEN",
) -> None:
    """Serve the probeX tools over MCP on stdio (for Claude Code, Copilot, ...)."""
    # Imported here rather than at module scope: `mcp_server` pulls in the
    # engines and the knowledge base, and every other subcommand would pay for
    # that on startup for a mode only this one uses.
    from . import mcp_server

    argv: list[str] = []
    if session_endpoint:
        argv += ["--session-endpoint", session_endpoint]
    if session_id:
        argv += ["--session-id", session_id]
    if agent_id:
        argv += ["--agent-id", agent_id]
    if session_port:
        argv += ["--session-port", session_port]
    if session_baud is not None:
        argv += ["--session-baud", str(session_baud)]
    if timeout:
        argv += ["--timeout", str(timeout)]
    argv += ["--token-env", token_env]

    mcp_server.main(argv)


@app.command("usb")
def usb_tree(
    json_output: Annotated[bool, typer.Option("--json", help="Output the tree as JSON")] = False,
    all_ports: Annotated[
        bool,
        typer.Option("--all-ports", help="Show ports with nothing attached"),
    ] = False,
    details: Annotated[
        str | None,
        typer.Option("--details", help="Show one node in full, by its id (see the tree output)"),
    ] = None,
    no_descriptors: Annotated[
        bool,
        typer.Option("--no-descriptors", help="Skip descriptor parsing (faster, no field tables)"),
    ] = False,
) -> None:
    """Show the USB device tree, with each interface's role and the evidence behind it."""
    tree = collect_usb_tree(include_descriptors=not no_descriptors)

    if details:
        node = tree.find(details)
        if node is None:
            # Not an error worth a traceback: the id came from a previous listing.
            console.print(f"[red]未找到节点 {details}[/red]")
            seen = ", ".join(item.id for item in tree.walk())
            if seen:
                console.print(f"可用的节点 id：{seen}")
            raise typer.Exit(code=1)
        if json_output:
            sys.stdout.write(json.dumps(node.to_dict(), ensure_ascii=False, indent=2) + "\n")
            return
        _print_usb_node(node, tree)
        return

    if json_output:
        payload = tree.to_dict(include_descriptors=not no_descriptors)
        payload["devices"] = usb_device_summaries(tree)
        sys.stdout.write(json.dumps(payload, ensure_ascii=False, indent=2) + "\n")
        return

    console.print(format_tree_text(tree, show_empty_ports=all_ports))


def _print_usb_node(node: UsbNode, tree: UsbTree) -> None:
    """One node in full: its facts, its roles with their basis, then its descriptors."""

    console.print(f"[bold]{node.label}[/bold]  [dim]{node.id}[/dim]")
    facts = [
        ("kind", node.kind),
        ("usb_path", node.usb_path),
        ("bus", node.bus),
        ("address", node.address),
        ("port_number", node.port_number),
        ("interface_number", node.interface_number),
        ("state", node.state),
        ("speed", node.speed),
        ("vendor", f"{node.vid:04x}" if node.vid is not None else ""),
        ("product_id", f"{node.pid:04x}" if node.pid is not None else ""),
        ("class", node.class_triple),
        ("manufacturer", node.manufacturer),
        ("product", node.product),
        ("serial", node.serial),
        ("driver", node.driver),
        ("tty", ", ".join(node.tty)),
    ]
    table = Table(show_header=False, box=None, padding=(0, 2))
    table.add_column(style="cyan")
    table.add_column()
    for name, value in facts:
        if value not in ("", None, []):
            table.add_row(name, str(value))
    console.print(table)

    for role in node.roles:
        console.print(f"\n[bold]角色：{role.label}[/bold]  [dim]{role.confidence}[/dim]")
        for line in role.basis:
            console.print(f"  依据: {line}")
        if role.note:
            console.print(f"  [yellow]! {role.note}[/yellow]")

    for note in node.notes:
        console.print(f"[yellow]! {note}[/yellow]")

    # The caveats apply either way: with no descriptors the note explains why, and with
    # descriptors the configuration note is exactly what keeps the field tables below
    # from being read as every descriptor the device has.
    caveats = tree.caveats()
    if caveats:
        console.print()
        for line in caveats:
            console.print(f"[dim]{line}[/dim]")

    if not node.descriptors:
        return

    console.print()
    for descriptor in node.descriptors:
        _print_descriptor(descriptor)


def _print_descriptor(descriptor: UsbDescriptor, indent: int = 0) -> None:
    """A descriptor's field table, then its children.

    Rendered from ``fields`` alone: nothing here branches on the descriptor's type, so a
    new or unknown type renders as well as a known one.
    """

    title = f"{'  ' * indent}{descriptor.type_name} ({descriptor.length} 字节)"
    if descriptor.note:
        title += "  [yellow]![/yellow]"
    table = Table(title=title, title_justify="left")
    table.add_column("字段", style="cyan")
    table.add_column("值")
    table.add_column("原始", style="dim")
    for item in descriptor.fields:
        label = item.name + (f"  [dim]{item.note}[/dim]" if item.note else "")
        table.add_row(label, item.value, item.hex)
    console.print(table)
    if descriptor.note:
        console.print(f"{'  ' * indent}[yellow]! {descriptor.note}[/yellow]")
    for child in descriptor.children:
        _print_descriptor(child, indent + 1)


@app.command("hwinfo")
def hwinfo(
    format: Annotated[
        str, typer.Option("--format", "-f", help="Output format: text, markdown, or json")
    ] = "text",
) -> None:
    """Collect hardware/environment info for AI debugging context."""
    report = collect_hwinfo()
    if format == "json":
        output = format_hwinfo(report, "json")
        sys.stdout.write(output + "\n")
    elif format == "markdown":
        output = format_hwinfo(report, "markdown")
        sys.stdout.write(output + "\n")
    else:
        console.print(format_hwinfo(report, "text"))


if __name__ == "__main__":
    app()

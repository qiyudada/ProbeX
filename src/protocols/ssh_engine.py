from __future__ import annotations

import os
import subprocess
import sys
import tempfile
from importlib import import_module
from pathlib import Path
from typing import Any

from ..models import RemoteCommandResult, RemoteTarget
from ..tools import require_tool


class SshEngine:
    """Thin wrapper around the native OpenSSH client for one-shot commands."""

    def __init__(
        self,
        target: RemoteTarget,
        password: str | None = None,
        key_filename: Path | None = None,
        strict_host_key_checking: bool = False,
        look_for_keys: bool = True,
        allow_agent: bool = True,
    ) -> None:
        self.target = target
        self.password = password
        self.key_filename = str(key_filename) if key_filename is not None else None
        self.strict_host_key_checking = strict_host_key_checking
        self.look_for_keys = look_for_keys
        self.allow_agent = allow_agent

    def run(self, command: str, get_pty: bool = False) -> RemoteCommandResult:
        if self.password:
            try:
                return self._run_with_paramiko(command, get_pty=get_pty)
            except ImportError:
                return self._run_with_askpass(command, get_pty=get_pty)

        completed = subprocess.run(
            self.build_command(command, get_pty=get_pty),
            text=True,
            capture_output=True,
            encoding="utf-8",
            errors="replace",
            check=False,
        )
        return RemoteCommandResult(
            command=command,
            stdout=completed.stdout,
            stderr=completed.stderr,
            exit_code=int(completed.returncode),
        )

    def build_command(self, command: str, get_pty: bool = False) -> list[str]:
        ssh_binary = require_tool("ssh.session")

        target = self.target.host
        if self.target.username:
            target = f"{self.target.username}@{target}"

        argv = [ssh_binary]
        argv.extend(["-p", str(self.target.port)])
        argv.extend(["-o", f"ConnectTimeout={max(1, int(self.target.timeout))}"])
        argv.extend(
            ["-o", f"StrictHostKeyChecking={'yes' if self.strict_host_key_checking else 'no'}"]
        )
        if not self.strict_host_key_checking:
            argv.extend(["-o", f"UserKnownHostsFile={os.devnull}"])
            argv.extend(["-o", f"GlobalKnownHostsFile={os.devnull}"])
        if self.password:
            argv.extend(["-o", "NumberOfPasswordPrompts=1"])
        if self.password and self.key_filename is None:
            argv.extend(["-o", "PreferredAuthentications=password,keyboard-interactive"])
            argv.extend(["-o", "PubkeyAuthentication=no"])
            argv.extend(["-o", "IdentityAgent=none"])
        elif not self.look_for_keys:
            argv.extend(["-o", "PubkeyAuthentication=no"])
        if not self.allow_agent and not (self.password and self.key_filename is None):
            argv.extend(["-o", "IdentityAgent=none"])
        if self.key_filename is not None:
            argv.extend(["-i", self.key_filename])
        if get_pty:
            argv.append("-tt")
        argv.extend([target, command])
        return argv

    def _run_with_paramiko(self, command: str, get_pty: bool = False) -> RemoteCommandResult:
        paramiko = import_module("paramiko")

        client = paramiko.SSHClient()
        if self.strict_host_key_checking:
            client.load_system_host_keys()
            client.set_missing_host_key_policy(paramiko.RejectPolicy())
        else:
            client.set_missing_host_key_policy(paramiko.AutoAddPolicy())

        try:
            client.connect(
                hostname=self.target.host,
                port=self.target.port,
                username=self.target.username,
                password=self.password,
                key_filename=self.key_filename,
                timeout=self.target.timeout,
                auth_timeout=self.target.timeout,
                banner_timeout=self.target.timeout,
                look_for_keys=self.look_for_keys if self.key_filename else False,
                allow_agent=self.allow_agent if self.key_filename else False,
            )
            _, stdout_file, stderr_file = client.exec_command(
                command,
                timeout=self.target.timeout,
                get_pty=get_pty,
            )
            stdout = _decode_channel_output(stdout_file.read())
            stderr = _decode_channel_output(stderr_file.read())
            exit_code = int(stdout_file.channel.recv_exit_status())
            return RemoteCommandResult(
                command=command,
                stdout=stdout,
                stderr=stderr,
                exit_code=exit_code,
            )
        except Exception as exc:
            raise RuntimeError(f"SSH command failed: {exc}") from exc
        finally:
            client.close()

    def _run_with_askpass(self, command: str, get_pty: bool = False) -> RemoteCommandResult:
        with tempfile.TemporaryDirectory(prefix="probex_ssh_") as temp_dir:
            askpass_script = Path(temp_dir) / "askpass.py"
            askpass_command = Path(temp_dir) / "askpass.cmd"
            askpass_script.write_text(
                "import os\n"
                "print(os.environ.get('PROBEX_SSH_PASSWORD', ''))\n",
                encoding="utf-8",
            )
            askpass_command.write_text(
                f'@echo off\r\n"{sys.executable}" "{askpass_script}"\r\n',
                encoding="utf-8",
            )

            env = os.environ.copy()
            env["PROBEX_SSH_PASSWORD"] = self.password or ""
            env["SSH_ASKPASS"] = str(askpass_command)
            env["SSH_ASKPASS_REQUIRE"] = "force"
            env.setdefault("DISPLAY", "probex")

            completed = subprocess.run(
                self.build_command(command, get_pty=get_pty),
                stdin=subprocess.DEVNULL,
                text=True,
                capture_output=True,
                encoding="utf-8",
                errors="replace",
                check=False,
                env=env,
            )
            return RemoteCommandResult(
                command=command,
                stdout=completed.stdout,
                stderr=completed.stderr,
                exit_code=int(completed.returncode),
            )


def _decode_channel_output(value: Any) -> str:
    if isinstance(value, bytes):
        return value.decode("utf-8", errors="replace")
    return str(value)

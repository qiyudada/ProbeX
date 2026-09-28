from __future__ import annotations

import re
import shlex
import subprocess
import tempfile
from datetime import datetime
from importlib import import_module
from pathlib import Path
from stat import S_ISDIR
from typing import Any

from ..models import RemotePathEntry, RemoteTarget
from ..tools import ToolNotFoundError, require_tool


class SftpEngine:
    """SFTP helper backed by native `sftp` and `ssh` commands."""

    def __init__(
        self,
        target: RemoteTarget,
        password: str | None = None,
        key_filename: Path | None = None,
        control_path: Path | None = None,
        strict_host_key_checking: bool = False,
    ) -> None:
        self.target = target
        self.password = password
        self.key_filename = str(key_filename) if key_filename is not None else None
        self.control_path = str(control_path) if control_path is not None else None
        self.strict_host_key_checking = strict_host_key_checking

    def list_dir(self, remote_path: str = ".") -> list[RemotePathEntry]:
        if self.password and not self.control_path:
            try:
                return self._list_dir_with_paramiko(remote_path)
            except ImportError:
                pass
        completed = self._run_batch([f"ls -l {remote_path}"])
        if completed.returncode != 0:
            raise RuntimeError(completed.stderr.strip() or completed.stdout.strip() or "sftp ls failed")
        return _parse_sftp_listing(completed.stdout, base_path=remote_path)

    def upload(self, local_path: Path, remote_path: str) -> None:
        if self.password and not self.control_path:
            try:
                self._upload_with_paramiko(local_path, remote_path)
                return
            except ImportError:
                pass
        completed = self._run_batch([f'put "{local_path}" "{remote_path}"'])
        if completed.returncode != 0:
            raise RuntimeError(completed.stderr.strip() or completed.stdout.strip() or "sftp upload failed")

    def download(self, remote_path: str, local_path: Path) -> None:
        local_path.parent.mkdir(parents=True, exist_ok=True)
        if self.password and not self.control_path:
            try:
                self._download_with_paramiko(remote_path, local_path)
                return
            except ImportError:
                pass
        completed = self._run_batch([f'get "{remote_path}" "{local_path}"'])
        if completed.returncode != 0:
            raise RuntimeError(completed.stderr.strip() or completed.stdout.strip() or "sftp download failed")

    def delete(self, remote_path: str) -> None:
        if self.password and not self.control_path:
            try:
                self._delete_with_paramiko(remote_path)
                return
            except ImportError:
                pass
        completed = self._run_batch([f'rm "{remote_path}"'])
        if completed.returncode != 0:
            raise RuntimeError(completed.stderr.strip() or completed.stdout.strip() or "sftp delete failed")

    def read_text(self, remote_path: str) -> str:
        """Read a remote text file's contents.

        Prefers the active SSH ControlMaster socket when available; otherwise
        falls back to paramiko (password auth) and finally to a temporary-file
        download through the native ``sftp`` client.
        """
        if self.control_path and Path(self.control_path).exists():
            return self._read_via_ssh(remote_path)
        if self.password and not self.control_path:
            try:
                return self._read_with_paramiko(remote_path)
            except ImportError:
                pass
        with tempfile.TemporaryDirectory(prefix="probex_read_") as temp_dir:
            local_path = Path(temp_dir) / "remote_file"
            self.download(remote_path, local_path)
            return local_path.read_text(encoding="utf-8", errors="replace")

    def write_text(self, remote_path: str, content: str) -> None:
        """Write text content to a remote file via SFTP."""
        with tempfile.TemporaryDirectory(prefix="probex_write_") as temp_dir:
            local_path = Path(temp_dir) / "remote_file"
            local_path.write_text(content, encoding="utf-8")
            self.upload(local_path, remote_path)

    def _read_via_ssh(self, remote_path: str) -> str:
        ssh_binary = require_tool("ssh.session")

        target = self.target.host
        if self.target.username:
            target = f"{self.target.username}@{target}"

        argv = [
            ssh_binary,
            "-p",
            str(self.target.port),
            "-S",
            str(self.control_path),
            "-o",
            "BatchMode=yes",
            "-o",
            "StrictHostKeyChecking=no",
            "-o",
            "ConnectTimeout=5",
            target,
            f"cat {shlex.quote(remote_path)}",
        ]
        completed = subprocess.run(
            argv,
            text=True,
            capture_output=True,
            encoding="utf-8",
            errors="replace",
            check=False,
        )
        if completed.returncode != 0:
            raise RuntimeError(
                completed.stderr.strip() or completed.stdout.strip() or "sftp read failed"
            )
        return completed.stdout

    def _read_with_paramiko(self, remote_path: str) -> str:
        client, sftp = self._open_paramiko_sftp()
        try:
            with sftp.open(remote_path, "r") as remote_file:
                data = remote_file.read()
            if isinstance(data, bytes):
                return data.decode("utf-8", errors="replace")
            return str(data)
        except Exception as exc:
            raise RuntimeError(f"sftp read failed: {exc}") from exc
        finally:
            sftp.close()
            client.close()

    def _open_paramiko_sftp(self) -> tuple[Any, Any]:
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
                look_for_keys=bool(self.key_filename),
                allow_agent=bool(self.key_filename),
            )
            return client, client.open_sftp()
        except Exception:
            client.close()
            raise

    def _list_dir_with_paramiko(self, remote_path: str) -> list[RemotePathEntry]:
        client, sftp = self._open_paramiko_sftp()
        try:
            entries: list[RemotePathEntry] = []
            for attr in sftp.listdir_attr(remote_path):
                filename = str(attr.filename)
                if filename in {".", ".."}:
                    continue
                entries.append(
                    RemotePathEntry(
                        path=_join_remote_path(remote_path, filename),
                        is_dir=S_ISDIR(int(attr.st_mode or 0)),
                        size=int(attr.st_size) if attr.st_size is not None else None,
                        modified_at=datetime.fromtimestamp(attr.st_mtime)
                        if attr.st_mtime is not None
                        else None,
                    )
                )
            return sorted(entries, key=lambda entry: (not entry.is_dir, entry.path.lower()))
        except Exception as exc:
            raise RuntimeError(f"sftp ls failed: {exc}") from exc
        finally:
            sftp.close()
            client.close()

    def _upload_with_paramiko(self, local_path: Path, remote_path: str) -> None:
        client, sftp = self._open_paramiko_sftp()
        try:
            sftp.put(str(local_path), remote_path)
        except Exception as exc:
            raise RuntimeError(f"sftp upload failed: {exc}") from exc
        finally:
            sftp.close()
            client.close()

    def _download_with_paramiko(self, remote_path: str, local_path: Path) -> None:
        client, sftp = self._open_paramiko_sftp()
        try:
            sftp.get(remote_path, str(local_path))
        except Exception as exc:
            raise RuntimeError(f"sftp download failed: {exc}") from exc
        finally:
            sftp.close()
            client.close()

    def _delete_with_paramiko(self, remote_path: str) -> None:
        client, sftp = self._open_paramiko_sftp()
        try:
            sftp.remove(remote_path)
        except Exception as exc:
            raise RuntimeError(f"sftp delete failed: {exc}") from exc
        finally:
            sftp.close()
            client.close()

    def _run_batch(self, commands: list[str]) -> subprocess.CompletedProcess[str]:
        sftp_binary = require_tool("sftp.transfer")

        target = self.target.host
        if self.target.username:
            target = f"{self.target.username}@{target}"

        argv = _password_prefix(None if self.control_path else self.password)
        argv.extend([sftp_binary, "-P", str(self.target.port)])
        argv.extend(["-o", f"ConnectTimeout={max(1, int(self.target.timeout))}"])
        argv.extend(
            ["-o", f"StrictHostKeyChecking={'yes' if self.strict_host_key_checking else 'no'}"]
        )
        if not self.password:
            argv.extend(["-o", "BatchMode=yes"])
        if self.control_path:
            argv.extend(["-o", f"ControlPath={self.control_path}"])
        if self.key_filename is not None:
            argv.extend(["-i", self.key_filename])
        argv.append(target)
        return subprocess.run(
            argv,
            input="\n".join([*commands, "quit"]) + "\n",
            text=True,
            capture_output=True,
            encoding="utf-8",
            errors="replace",
            check=False,
            timeout=max(3, int(self.target.timeout) + 2),
        )


def _password_prefix(password: str | None) -> list[str]:
    if not password:
        return []
    try:
        sshpass = require_tool("ssh.password")
    except ToolNotFoundError as exc:
        raise ToolNotFoundError(
            exc.name,
            "password automation requires it, or omit --password and let sftp prompt interactively",
            exc.install_hint,
        ) from None
    return [sshpass, "-p", password]


_SFTP_LISTING_RE = re.compile(
    r"^(?P<kind>[dl-])[\w-]{9}\s+\d+\s+\S+\s+\S+\s+(?P<size>\d+)\s+"
    r"(?P<month>[A-Z][a-z]{2})\s+(?P<day>\d{1,2})\s+(?P<time_or_year>\d{2}:\d{2}|\d{4})\s+"
    r"(?P<name>.+)$"
)


def _parse_sftp_listing(output: str, base_path: str = ".") -> list[RemotePathEntry]:
    entries: list[RemotePathEntry] = []
    for raw_line in output.splitlines():
        line = raw_line.strip()
        if not line or line.startswith("sftp>") or line.startswith("Fetching "):
            continue
        match = _SFTP_LISTING_RE.match(line)
        if match is None:
            continue
        entries.append(
            RemotePathEntry(
                path=_join_remote_path(base_path, match.group("name")),
                is_dir=match.group("kind") == "d",
                size=int(match.group("size")),
                modified_at=_parse_sftp_timestamp(
                    match.group("month"),
                    match.group("day"),
                    match.group("time_or_year"),
                ),
            )
        )
    return entries


def _parse_sftp_timestamp(month: str, day: str, time_or_year: str) -> datetime | None:
    current_year = datetime.now().year
    if ":" in time_or_year:
        stamp = f"{month} {day} {current_year} {time_or_year}"
        try:
            return datetime.strptime(stamp, "%b %d %Y %H:%M")
        except ValueError:
            return None
    stamp = f"{month} {day} {time_or_year}"
    try:
        return datetime.strptime(stamp, "%b %d %Y")
    except ValueError:
        return None


def _join_remote_path(base: str, name: str) -> str:
    if name.startswith("/"):
        return name
    if base in {"", "."}:
        return name
    if base == "/":
        return f"/{name}"
    return f"{base.rstrip('/')}/{name}"

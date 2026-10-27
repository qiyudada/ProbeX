from __future__ import annotations

import os
import posixpath
import re
import shlex
import subprocess
import tempfile
from datetime import datetime
from importlib import import_module
from pathlib import Path
from stat import S_ISDIR
from typing import Any, Iterable, Iterator, TypeVar

from ..models import RemotePathEntry, RemoteTarget
from ..tools import ToolNotFoundError, require_tool

# Native `sftp` batch mode stops at the first failing command, so a batch that
# fails says nothing about the commands queued behind the failure. Chunking
# bounds both the blast radius of one bad path and the size of the error we
# have to explain to the user.
_BATCH_CHUNK = 64

_T = TypeVar("_T")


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

    def upload(self, local_path: Path, remote_path: str, recursive: bool = False) -> None:
        if recursive and local_path.is_dir():
            self._upload_tree(local_path, remote_path)
            return
        if self.password and not self.control_path:
            try:
                self._upload_with_paramiko(local_path, remote_path)
                return
            except ImportError:
                pass
        completed = self._run_batch([f'put "{local_path}" "{remote_path}"'])
        if completed.returncode != 0:
            raise RuntimeError(completed.stderr.strip() or completed.stdout.strip() or "sftp upload failed")

    def download(self, remote_path: str, local_path: Path, recursive: bool = False) -> None:
        if recursive and self._remote_is_dir(remote_path):
            self._download_tree(remote_path, local_path)
            return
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

    def delete(self, remote_path: str, recursive: bool = False) -> None:
        if recursive and self._control_socket_ready():
            # One round trip, and `rm -rf` is the behaviour a user reaches for
            # when they delete a directory in a terminal. The SFTP walk below
            # exists for the password-only case, where there is no session.
            self._run_ssh_command(f"rm -rf -- {shlex.quote(remote_path)}")
            return
        if self.password and not self.control_path:
            try:
                self._delete_with_paramiko(remote_path, recursive=recursive)
                return
            except ImportError:
                pass
        if recursive:
            self._delete_tree_batch(remote_path)
            return
        completed = self._run_batch([f'rm "{remote_path}"'])
        if completed.returncode != 0:
            raise RuntimeError(completed.stderr.strip() or completed.stdout.strip() or "sftp delete failed")

    def mkdir(self, remote_path: str, parents: bool = False) -> None:
        """Create a remote directory.

        ``parents`` makes it idempotent: existing directories along the way are
        left alone, the way ``mkdir -p`` behaves.
        """
        if self._control_socket_ready():
            flag = "-p " if parents else ""
            self._run_ssh_command(f"mkdir {flag}-- {shlex.quote(remote_path)}")
            return
        if not parents:
            self._mkdir_single(remote_path)
            return
        chain = _directory_chain(remote_path)
        self._create_remote_dirs(chain)

    def rename(self, old_path: str, new_path: str) -> None:
        """Rename a single remote entry, without crossing filesystems."""
        if self.password and not self.control_path:
            try:
                self._rename_with_paramiko(old_path, new_path)
                return
            except ImportError:
                pass
        completed = self._run_batch([f'rename "{old_path}" "{new_path}"'])
        if completed.returncode != 0:
            raise RuntimeError(completed.stderr.strip() or completed.stdout.strip() or "sftp rename failed")

    def move(self, old_path: str, new_path: str, recursive: bool = False) -> None:
        """Move a remote entry, including across mount points.

        The SFTP verb cannot cross filesystems, so a session runs `mv` (which
        handles that itself) and a session-less move falls back to a staged
        copy followed by a delete.
        """
        if self._control_socket_ready():
            self._run_ssh_command(f"mv -f -- {shlex.quote(old_path)} {shlex.quote(new_path)}")
            return
        try:
            self.rename(old_path, new_path)
            return
        except RuntimeError as rename_error:
            try:
                self.copy(old_path, new_path, recursive=recursive)
                self.delete(old_path, recursive=recursive)
            except RuntimeError as copy_error:
                raise RuntimeError(
                    f"sftp move failed: {copy_error} (and rename failed: {rename_error})"
                ) from copy_error

    def copy(self, src_path: str, dst_path: str, recursive: bool = False) -> None:
        """Copy a remote entry to another remote path.

        ``dst_path`` is the destination itself, not the directory to copy
        into — the caller resolves conflicts, because a copy onto an existing
        directory would otherwise nest the source inside it.
        """
        if self._control_socket_ready():
            flag = "-r " if recursive else ""
            self._run_ssh_command(f"cp {flag}-- {shlex.quote(src_path)} {shlex.quote(dst_path)}")
            return
        with tempfile.TemporaryDirectory(prefix="probex_copy_") as temp_dir:
            staged = Path(temp_dir) / (posixpath.basename(src_path.rstrip("/")) or "item")
            if recursive:
                self.download(src_path, staged, recursive=True)
                self.upload(staged, dst_path, recursive=True)
                return
            self.download(src_path, staged)
            self.upload(staged, dst_path)

    def _remote_is_dir(self, remote_path: str) -> bool:
        """Report whether a remote path is a directory, by listing its parent.

        Listing the path itself cannot answer this for a directory, since a
        successful listing also comes from the directory's *contents*.
        """
        parent, name = posixpath.split(remote_path.rstrip("/"))
        if not name:
            return True
        for entry in self.list_dir(parent or "."):
            if posixpath.basename(entry.path.rstrip("/")) == name:
                return entry.is_dir
        raise RuntimeError(f"sftp: {remote_path} not found")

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

    def _control_socket_ready(self) -> bool:
        """Whether an OpenSSH ControlMaster socket can carry commands.

        Operations that need shell semantics (recursive delete, cross-device
        move, copy) are one `ssh` call over the session the app already holds,
        and fall back to SFTP verbs when there is no socket to multiplex over.
        """
        return bool(self.control_path) and Path(self.control_path).exists()

    def _run_ssh_command(self, command: str) -> str:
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
            f"ConnectTimeout={max(1, int(self.target.timeout))}",
            target,
            command,
        ]
        completed = subprocess.run(
            argv,
            text=True,
            capture_output=True,
            encoding="utf-8",
            errors="replace",
            check=False,
            timeout=max(3, int(self.target.timeout) + 2),
        )
        if completed.returncode != 0:
            raise RuntimeError(
                completed.stderr.strip() or completed.stdout.strip() or "sftp command failed"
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

    def _delete_with_paramiko(self, remote_path: str, recursive: bool = False) -> None:
        client, sftp = self._open_paramiko_sftp()
        try:
            if recursive:
                for kind, path in reversed(_paramiko_tree(sftp, remote_path)):
                    if kind == "d":
                        sftp.rmdir(path)
                    else:
                        sftp.remove(path)
            else:
                sftp.remove(remote_path)
        except Exception as exc:
            raise RuntimeError(f"sftp delete failed: {exc}") from exc
        finally:
            sftp.close()
            client.close()

    def _mkdir_with_paramiko(self, remote_path: str) -> None:
        client, sftp = self._open_paramiko_sftp()
        try:
            sftp.mkdir(remote_path)
        except Exception as exc:
            raise RuntimeError(f"sftp mkdir failed: {exc}") from exc
        finally:
            sftp.close()
            client.close()

    def _rename_with_paramiko(self, old_path: str, new_path: str) -> None:
        client, sftp = self._open_paramiko_sftp()
        try:
            sftp.rename(old_path, new_path)
        except Exception as exc:
            raise RuntimeError(f"sftp rename failed: {exc}") from exc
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


    # ── Recursive transfers ────────────────────────────────────────────
    #
    # SFTP has no recursive primitive, so trees are walked here and carried by
    # batched `put`/`get` commands -- one client process per chunk instead of
    # one per file. Directory creation is decided against a listing of each
    # parent, so a wide tree costs one round trip per level rather than one per
    # directory.

    def _mkdir_single(self, remote_path: str) -> None:
        if self.password and not self.control_path:
            try:
                self._mkdir_with_paramiko(remote_path)
                return
            except ImportError:
                pass
        completed = self._run_batch([f'mkdir "{remote_path}"'])
        if completed.returncode != 0:
            raise RuntimeError(completed.stderr.strip() or completed.stdout.strip() or "sftp mkdir failed")

    def _create_remote_dirs(self, remote_dirs: Iterable[str]) -> None:
        known: dict[str, set[str]] = {}
        for remote_dir in remote_dirs:
            parent, name = posixpath.split(remote_dir.rstrip("/"))
            if not name:
                continue
            if parent not in known:
                try:
                    known[parent] = {
                        posixpath.basename(entry.path.rstrip("/"))
                        for entry in self.list_dir(parent or ".")
                    }
                except RuntimeError:
                    known[parent] = set()
            if name in known[parent]:
                continue
            self._mkdir_single(remote_dir)
            known[parent].add(name)

    def _upload_tree(self, local_root: Path, remote_root: str) -> None:
        """Copy a local directory's contents into `remote_root`, creating it."""
        remote_dirs = [remote_root]
        file_pairs: list[tuple[Path, str]] = []
        for current_dir, _dir_names, file_names in os.walk(local_root):
            relative_parts = Path(current_dir).relative_to(local_root).parts
            remote_dir = _join_remote_child(remote_root, *relative_parts)
            if remote_dir != remote_root:
                remote_dirs.append(remote_dir)
            for name in file_names:
                file_pairs.append((Path(current_dir) / name, _join_remote_child(remote_dir, name)))
        self._create_remote_dirs(remote_dirs)
        self._put_files(file_pairs)

    def _download_tree(self, remote_root: str, local_root: Path) -> None:
        """Copy a remote directory's contents into `local_root`, creating it."""
        directories = [local_root]
        file_pairs: list[tuple[str, Path]] = []
        stack = [remote_root]
        while stack:
            current = stack.pop()
            for entry in self.list_dir(current):
                target = _local_mirror_path(local_root, remote_root, entry.path)
                if entry.is_dir:
                    stack.append(entry.path)
                    directories.append(target)
                else:
                    file_pairs.append((entry.path, target))
        for directory in directories:
            directory.mkdir(parents=True, exist_ok=True)
        self._get_files(file_pairs)

    def _delete_tree_batch(self, remote_root: str) -> None:
        """Delete a tree with the SFTP client alone, deepest entries first."""
        directories = [remote_root]
        files_by_dir: dict[str, list[str]] = {}
        stack = [remote_root]
        while stack:
            current = stack.pop()
            files: list[str] = []
            for entry in self.list_dir(current):
                if entry.is_dir:
                    stack.append(entry.path)
                    directories.append(entry.path)
                else:
                    files.append(entry.path)
            files_by_dir[current] = files
        for current in directories:
            for chunk in _chunks(files_by_dir.get(current) or [], _BATCH_CHUNK):
                completed = self._run_batch([f'rm "{path}"' for path in chunk])
                if completed.returncode != 0:
                    raise RuntimeError(
                        completed.stderr.strip() or completed.stdout.strip() or "sftp delete failed"
                    )
        for current in reversed(directories):
            completed = self._run_batch([f'rmdir "{current}"'])
            if completed.returncode != 0:
                raise RuntimeError(
                    completed.stderr.strip() or completed.stdout.strip() or "sftp delete failed"
                )

    def _put_files(self, file_pairs: list[tuple[Path, str]]) -> None:
        if not file_pairs:
            return
        if self.password and not self.control_path:
            try:
                self._transfer_with_paramiko(file_pairs, upload=True)
                return
            except ImportError:
                pass
        for chunk in _chunks(file_pairs, _BATCH_CHUNK):
            completed = self._run_batch([
                f'put "{local_file}" "{remote_file}"' for local_file, remote_file in chunk
            ])
            if completed.returncode != 0:
                raise RuntimeError(
                    completed.stderr.strip() or completed.stdout.strip() or "sftp upload failed"
                )

    def _get_files(self, file_pairs: list[tuple[str, Path]]) -> None:
        if not file_pairs:
            return
        if self.password and not self.control_path:
            try:
                self._transfer_with_paramiko(file_pairs, upload=False)
                return
            except ImportError:
                pass
        for chunk in _chunks(file_pairs, _BATCH_CHUNK):
            completed = self._run_batch([
                f'get "{remote_file}" "{local_file}"' for remote_file, local_file in chunk
            ])
            if completed.returncode != 0:
                raise RuntimeError(
                    completed.stderr.strip() or completed.stdout.strip() or "sftp download failed"
                )

    def _transfer_with_paramiko(
        self,
        file_pairs: list[tuple[Any, Any]],
        upload: bool,
    ) -> None:
        """Carry a whole tree over one paramiko connection, not one per file."""
        client, sftp = self._open_paramiko_sftp()
        try:
            for first, second in file_pairs:
                if upload:
                    sftp.put(str(first), str(second))
                else:
                    sftp.get(str(first), str(second))
        except Exception as exc:
            verb = "upload" if upload else "download"
            raise RuntimeError(f"sftp {verb} failed: {exc}") from exc
        finally:
            sftp.close()
            client.close()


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


def _join_remote_child(base: str, *parts: str) -> str:
    """Join path parts onto a remote base, keeping an absolute base absolute."""
    result = base.rstrip("/") if base not in {"", ".", "/"} else base
    for part in parts:
        if not part:
            continue
        result = _join_remote_path(result, part)
    return result


def _directory_chain(remote_path: str) -> list[str]:
    """`/a/b/c` -> ['/a', '/a/b', '/a/b/c'], parents first."""
    normalized = remote_path.rstrip("/") or "/"
    parts = [part for part in normalized.split("/") if part]
    prefix = "/" if normalized.startswith("/") else ""
    return [prefix + "/".join(parts[: index + 1]) for index in range(len(parts))]


def _local_mirror_path(local_root: Path, remote_root: str, remote_path: str) -> Path:
    """Where a remote path lands under the local root of a download."""
    relative = posixpath.relpath(remote_path, remote_root)
    if relative in {".", ""}:
        return local_root
    return local_root / Path(*relative.split("/"))


def _paramiko_tree(sftp: Any, remote_root: str) -> list[tuple[str, str]]:
    """Parent-first `(kind, path)` walk, where kind is `d` or `f`.

    Reversing the result deletes children before their parent, which is the
    only order `rmdir` accepts.
    """
    order: list[tuple[str, str]] = []
    stack = [remote_root]
    while stack:
        current = stack.pop()
        order.append(("d", current))
        for attr in sftp.listdir_attr(current):
            filename = str(attr.filename)
            if filename in {".", ".."}:
                continue
            path = _join_remote_path(current, filename)
            if S_ISDIR(int(attr.st_mode or 0)):
                stack.append(path)
            else:
                order.append(("f", path))
    return order


def _chunks(items: list[_T], size: int) -> Iterator[list[_T]]:
    for index in range(0, len(items), size):
        yield items[index : index + size]

from __future__ import annotations

from datetime import datetime
from ftplib import FTP
from pathlib import Path

from ..models import RemotePathEntry, RemoteTarget


class FtpEngine:
    """Thin wrapper around stdlib ftplib for basic FTP operations."""

    def __init__(
        self,
        target: RemoteTarget,
        password: str | None = None,
        passive: bool = True,
    ) -> None:
        self.target = target
        self.password = password or ""
        self.passive = passive

    def _open(self) -> FTP:
        ftp = FTP()
        ftp.connect(self.target.host, self.target.port, timeout=self.target.timeout)
        ftp.login(user=self.target.username or "anonymous", passwd=self.password)
        ftp.set_pasv(self.passive)
        return ftp

    def list_dir(self, remote_path: str = ".") -> list[RemotePathEntry]:
        ftp = self._open()
        try:
            try:
                entries: list[RemotePathEntry] = []
                for name, facts in ftp.mlsd(remote_path):
                    size = facts.get("size")
                    modified = facts.get("modify")
                    entries.append(
                        RemotePathEntry(
                            path=_join_remote_path(remote_path, name),
                            is_dir=facts.get("type") == "dir",
                            size=int(size) if size is not None else None,
                            modified_at=_parse_ftp_modify_timestamp(modified),
                        )
                    )
                return entries
            except (AttributeError, NotImplementedError):
                return [
                    RemotePathEntry(
                        path=_join_remote_path(remote_path, name),
                        is_dir=False,
                    )
                    for name in ftp.nlst(remote_path)
                ]
        finally:
            ftp.quit()

    def upload(self, local_path: Path, remote_path: str) -> None:
        ftp = self._open()
        try:
            with local_path.open("rb") as handle:
                ftp.storbinary(f"STOR {remote_path}", handle)
        finally:
            ftp.quit()

    def download(self, remote_path: str, local_path: Path) -> None:
        local_path.parent.mkdir(parents=True, exist_ok=True)
        ftp = self._open()
        try:
            with local_path.open("wb") as handle:
                ftp.retrbinary(f"RETR {remote_path}", handle.write)
        finally:
            ftp.quit()

    def delete(self, remote_path: str) -> None:
        ftp = self._open()
        try:
            ftp.delete(remote_path)
        finally:
            ftp.quit()


def _parse_ftp_modify_timestamp(value: str | None) -> datetime | None:
    if not value:
        return None
    try:
        return datetime.strptime(value, "%Y%m%d%H%M%S")
    except ValueError:
        return None


def _join_remote_path(base: str, name: str) -> str:
    if base in {"", "."}:
        return name
    if base.endswith("/"):
        return f"{base}{name}"
    return f"{base}/{name}"

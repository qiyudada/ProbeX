from __future__ import annotations

import platform
import subprocess

from ..models import RemoteTarget
from ..tools import require_tool


class RdpEngine:
    """Build and launch a native RDP client command."""

    def __init__(
        self,
        target: RemoteTarget,
        password: str | None = None,
        fullscreen: bool = False,
    ) -> None:
        self.target = target
        self.password = password
        self.fullscreen = fullscreen

    def build_command(self) -> list[str]:
        # Which client to run comes from the manifest, so a vendor build can be
        # pinned in .probeX/tools/rdp.toml. The flags below stay here: mstsc and
        # freerdp take genuinely different ones.
        binary = require_tool("rdp.launch")
        if platform.system().lower() == "windows":
            command = [binary, f"/v:{self.target.host}:{self.target.port}"]
            if self.fullscreen:
                command.append("/f")
            return command

        command = [binary, f"/v:{self.target.host}:{self.target.port}"]
        if self.target.username:
            command.append(f"/u:{self.target.username}")
        if self.password:
            command.append(f"/p:{self.password}")
        command.append("/cert:ignore")
        if self.fullscreen:
            command.append("/f")
        return command

    def launch(self) -> subprocess.Popen[bytes]:
        return subprocess.Popen(self.build_command())

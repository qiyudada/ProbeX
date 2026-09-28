from __future__ import annotations

import os
import subprocess
import sys
from types import SimpleNamespace

from typer.testing import CliRunner

from src.cli import app
from src.context_packer import ContextPacker
from src.failure_patterns import FailureMatcher
from src.models import RemoteTarget, SessionMetadata
from src.protocols.rdp_engine import RdpEngine
from src.protocols.sftp_engine import SftpEngine, _parse_sftp_listing
from src.protocols.ssh_engine import SshEngine
from src.protocols.telnet_engine import _strip_telnet_output


runner = CliRunner()


def test_tool_group_help_lists_protocol_commands() -> None:
    result = runner.invoke(app, ["tool", "--help"])

    assert result.exit_code == 0
    assert "ssh" in result.stdout
    assert "telnet" in result.stdout
    assert "rdp" in result.stdout
    assert "ftp" in result.stdout
    assert "sftp" in result.stdout


def test_nested_ftp_group_help_is_registered() -> None:
    result = runner.invoke(app, ["tool", "ftp", "--help"])

    assert result.exit_code == 0
    assert "upload" in result.stdout
    assert "download" in result.stdout
    assert "delete" in result.stdout


def test_context_markdown_includes_protocol_metadata(tmp_path) -> None:
    log_file = tmp_path / "ssh.log"
    log_file.write_text("Permission denied (publickey,password)\n", encoding="utf-8")

    package = ContextPacker().build_from_log(
        log_file,
        metadata=SessionMetadata(extra={"protocol": "ssh", "target": "192.168.1.10:22"}),
    )
    markdown = ContextPacker().to_markdown(package)

    assert "协议: ssh" in markdown
    assert "目标: 192.168.1.10:22" in markdown


def test_failure_matcher_detects_ssh_auth_failure() -> None:
    events = FailureMatcher().scan_lines(["Permission denied (publickey,password)"])

    assert len(events) == 1
    assert events[0].pattern_id == "ssh_auth_failed"


def test_ssh_engine_password_uses_paramiko(monkeypatch) -> None:
    class FakePolicy:
        pass

    class FakeChannel:
        def recv_exit_status(self) -> int:
            return 0

    class FakeFile:
        channel = FakeChannel()

        def __init__(self, payload: bytes) -> None:
            self.payload = payload

        def read(self) -> bytes:
            return self.payload

    class FakeClient:
        def __init__(self) -> None:
            self.connect_kwargs = {}
            self.exec_kwargs = {}
            self.closed = False
            self.loaded_system_host_keys = False

        def load_system_host_keys(self) -> None:
            self.loaded_system_host_keys = True

        def set_missing_host_key_policy(self, policy: FakePolicy) -> None:
            self.policy = policy

        def connect(self, **kwargs) -> None:
            self.connect_kwargs = kwargs

        def exec_command(self, command: str, **kwargs):
            self.command = command
            self.exec_kwargs = kwargs
            return None, FakeFile(b"Linux test\n"), FakeFile(b"")

        def close(self) -> None:
            self.closed = True

    client = FakeClient()
    fake_paramiko = SimpleNamespace(
        SSHClient=lambda: client,
        AutoAddPolicy=FakePolicy,
        RejectPolicy=FakePolicy,
    )
    monkeypatch.setitem(sys.modules, "paramiko", fake_paramiko)

    result = SshEngine(
        target=RemoteTarget(protocol="ssh", host="192.168.0.1", port=22, username="root"),
        password="secret",
    ).run("uname -a", get_pty=True)

    assert result.stdout == "Linux test\n"
    assert result.stderr == ""
    assert result.exit_code == 0
    assert client.connect_kwargs["hostname"] == "192.168.0.1"
    assert client.connect_kwargs["username"] == "root"
    assert client.connect_kwargs["password"] == "secret"
    assert client.connect_kwargs["look_for_keys"] is False
    assert client.connect_kwargs["allow_agent"] is False
    assert client.command == "uname -a"
    assert client.exec_kwargs["get_pty"] is True
    assert client.loaded_system_host_keys is False
    assert client.closed is True


def test_ssh_engine_password_falls_back_to_askpass(monkeypatch) -> None:
    captured = {}

    def fake_import_module(name: str):
        if name == "paramiko":
            raise ImportError(name)
        raise AssertionError(name)

    def fake_run(argv, **kwargs):
        captured["argv"] = argv
        captured["kwargs"] = kwargs
        return SimpleNamespace(stdout="ok\n", stderr="", returncode=0)

    monkeypatch.setattr(
        "src.protocols.ssh_engine.import_module",
        fake_import_module,
    )
    # The binary is now resolved by src.tools from the tool manifest, so the
    # lookup is patched there rather than in the engine.
    monkeypatch.setattr(
        "src.tools.shutil.which",
        lambda name: "ssh.exe" if name == "ssh" else None,
    )
    monkeypatch.setattr(
        "src.protocols.ssh_engine.subprocess.run",
        fake_run,
    )

    result = SshEngine(
        target=RemoteTarget(protocol="ssh", host="192.168.0.1", port=22, username="root"),
        password="secret",
    ).run("uname -a")

    assert result.stdout == "ok\n"
    assert captured["argv"][0] == "ssh.exe"
    assert "NumberOfPasswordPrompts=1" in captured["argv"]
    assert f"UserKnownHostsFile={os.devnull}" in captured["argv"]
    assert f"GlobalKnownHostsFile={os.devnull}" in captured["argv"]
    assert "PreferredAuthentications=password,keyboard-interactive" in captured["argv"]
    assert "PubkeyAuthentication=no" in captured["argv"]
    assert captured["kwargs"]["stdin"] is subprocess.DEVNULL
    assert captured["kwargs"]["env"]["PROBEX_SSH_PASSWORD"] == "secret"
    assert captured["kwargs"]["env"]["SSH_ASKPASS_REQUIRE"] == "force"
    assert captured["kwargs"]["env"]["SSH_ASKPASS"].endswith("askpass.cmd")


def test_strip_telnet_output_removes_echo_and_prompt() -> None:
    cleaned = _strip_telnet_output("ifconfig\r\neth0 up\r\n# ", command="ifconfig", prompt="# ")

    assert cleaned == "eth0 up\n"


def test_rdp_engine_builds_windows_command(monkeypatch) -> None:
    monkeypatch.setattr("src.protocols.rdp_engine.platform.system", lambda: "Windows")
    # src.tools picks the per-platform command from the manifest and looks it up, so
    # both the platform and the lookup are patched there.
    monkeypatch.setattr("src.tools.platform.system", lambda: "Windows")
    monkeypatch.setattr("src.tools.shutil.which", lambda name: name)

    command = RdpEngine(
        target=RemoteTarget(protocol="rdp", host="10.0.0.8", port=3389, username="Administrator"),
        fullscreen=True,
    ).build_command()

    assert command == ["mstsc", "/v:10.0.0.8:3389", "/f"]


def test_parse_sftp_listing_extracts_file_entry() -> None:
    entries = _parse_sftp_listing("-rw-r--r--    1 root root        128 Jul  8 12:30 diag.log\n")

    assert len(entries) == 1
    assert entries[0].path == "diag.log"
    assert entries[0].size == 128
    assert entries[0].is_dir is False


def test_parse_sftp_listing_joins_base_path() -> None:
    entries = _parse_sftp_listing("drwxr-xr-x    1 root root       4096 Jul  8 12:30 logs\n", base_path="/var")

    assert len(entries) == 1
    assert entries[0].path == "/var/logs"
    assert entries[0].is_dir is True


def test_sftp_engine_password_uses_paramiko(monkeypatch, tmp_path) -> None:
    class FakePolicy:
        pass

    class FakeSftp:
        def __init__(self) -> None:
            self.closed = False
            self.put_args = None

        def listdir_attr(self, path: str):
            self.listdir_path = path
            return [
                SimpleNamespace(filename="etc", st_mode=0o040755, st_size=4096, st_mtime=1000),
                SimpleNamespace(filename="diag.log", st_mode=0o100644, st_size=128, st_mtime=1001),
            ]

        def put(self, local: str, remote: str) -> None:
            self.put_args = (local, remote)

        def close(self) -> None:
            self.closed = True

    class FakeClient:
        def __init__(self) -> None:
            self.sftp = FakeSftp()
            self.connect_kwargs = {}
            self.closed = False

        def set_missing_host_key_policy(self, policy: FakePolicy) -> None:
            self.policy = policy

        def connect(self, **kwargs) -> None:
            self.connect_kwargs = kwargs

        def open_sftp(self) -> FakeSftp:
            return self.sftp

        def close(self) -> None:
            self.closed = True

    client = FakeClient()
    fake_paramiko = SimpleNamespace(
        SSHClient=lambda: client,
        AutoAddPolicy=FakePolicy,
        RejectPolicy=FakePolicy,
    )
    monkeypatch.setitem(sys.modules, "paramiko", fake_paramiko)

    entries = SftpEngine(
        target=RemoteTarget(protocol="sftp", host="server.example", port=22, username="alice"),
        password="secret",
    ).list_dir("/home/alice")

    assert [entry.path for entry in entries] == ["/home/alice/etc", "/home/alice/diag.log"]
    assert entries[0].is_dir is True
    assert entries[1].size == 128
    assert client.connect_kwargs["hostname"] == "server.example"
    assert client.connect_kwargs["username"] == "alice"
    assert client.connect_kwargs["password"] == "secret"
    assert client.sftp.closed is True
    assert client.closed is True


def test_sftp_read_text_via_control_path(monkeypatch, tmp_path) -> None:
    import src.protocols.sftp_engine as mod

    control_path = tmp_path / "control.sock"
    control_path.write_text("", encoding="utf-8")

    captured: dict = {}

    def fake_run(argv, **kwargs):
        captured["argv"] = argv
        return SimpleNamespace(stdout="hello\nworld", stderr="", returncode=0)

    monkeypatch.setattr(mod.subprocess, "run", fake_run)
    # Resolution moved into src.tools, which is where the lookup is patched now.
    monkeypatch.setattr("src.tools.shutil.which", lambda name: "ssh" if name == "ssh" else None)

    content = mod.SftpEngine(
        target=RemoteTarget(protocol="sftp", host="host", port=22, username="user"),
        control_path=control_path,
    ).read_text("/etc/hostname")

    assert content == "hello\nworld"
    assert captured["argv"][-1] == "cat /etc/hostname"


def test_sftp_write_text_uploads_temp_file(monkeypatch) -> None:
    import src.protocols.sftp_engine as mod

    uploaded: dict = {}

    def fake_upload(self, local_path, remote_path):
        uploaded["local_path"] = local_path
        uploaded["remote_path"] = remote_path
        uploaded["content"] = local_path.read_text(encoding="utf-8")

    monkeypatch.setattr(mod.SftpEngine, "upload", fake_upload)

    engine = mod.SftpEngine(
        target=RemoteTarget(protocol="sftp", host="host", port=22, username="user"),
    )
    engine.write_text("/etc/motd", "hello motd\n")

    assert uploaded["remote_path"] == "/etc/motd"
    assert uploaded["content"] == "hello motd\n"

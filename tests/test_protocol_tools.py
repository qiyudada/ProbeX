from __future__ import annotations

import json
import os
import re
import subprocess
import sys
from types import SimpleNamespace

from typer.testing import CliRunner

from src.cli import app
from src.context_packer import ContextPacker
from src.failure_patterns import FailureMatcher
from src.models import RemotePathEntry, RemoteTarget, SessionMetadata
from src.protocols.rdp_engine import RdpEngine
from src.protocols.sftp_engine import SftpEngine, _directory_chain, _parse_sftp_listing
from src.protocols.ssh_engine import SshEngine
from src.protocols.telnet_engine import _strip_telnet_output


runner = CliRunner()

ANSI_RE = re.compile(r"\x1b\[[0-9;]*m")

# `console.print_json` styles its output, and the app strips ANSI before
# `JSON.parse`, so the tests have to read it the same way.
def cli_json(text: str) -> dict:
    return json.loads(ANSI_RE.sub("", text))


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


# ── SFTP directory / recursive operations ─────────────────────────────
#
# These exist because the SFTP protocol has no recursive or cross-directory
# primitive: the engine has to choose between one `ssh` call over the session
# socket and a walk built out of batched SFTP verbs, and the two paths have to
# land on the same result.


def _session_engine(monkeypatch, tmp_path, captured: dict):
    """An engine whose session socket exists and whose ssh calls are recorded."""
    import src.protocols.sftp_engine as mod

    control_path = tmp_path / "control.sock"
    control_path.write_text("", encoding="utf-8")

    def fake_run(argv, **kwargs):
        captured["argv"] = argv
        captured.setdefault("commands", []).append(argv[-1])
        return SimpleNamespace(stdout="", stderr="", returncode=0)

    monkeypatch.setattr(mod.subprocess, "run", fake_run)
    # Resolution lives in src.tools, which is where the lookup is patched.
    monkeypatch.setattr("src.tools.shutil.which", lambda name: "ssh" if name == "ssh" else None)

    return mod.SftpEngine(
        target=RemoteTarget(protocol="sftp", host="host", port=22, username="user"),
        control_path=control_path,
    )


def test_directory_chain_lists_parents_first() -> None:
    assert _directory_chain("/var/tmp/logs") == ["/var", "/var/tmp", "/var/tmp/logs"]
    assert _directory_chain("logs/deep/") == ["logs", "logs/deep"]


def test_sftp_mkdir_parents_uses_session_socket(monkeypatch, tmp_path) -> None:
    captured: dict = {}
    engine = _session_engine(monkeypatch, tmp_path, captured)

    engine.mkdir("/var/tmp/logs", parents=True)

    assert captured["commands"] == ["mkdir -p -- /var/tmp/logs"]


def test_sftp_mkdir_parents_skips_existing_directories(monkeypatch) -> None:
    import src.protocols.sftp_engine as mod

    listings = {
        "/": [RemotePathEntry(path="/var", is_dir=True)],
        "/var": [RemotePathEntry(path="/var/tmp", is_dir=True)],
        "/var/tmp": [],
    }
    created: list[str] = []

    monkeypatch.setattr(
        mod.SftpEngine, "list_dir", lambda self, remote_path=".": listings.get(remote_path, [])
    )
    monkeypatch.setattr(mod.SftpEngine, "_mkdir_single", lambda self, path: created.append(path))

    mod.SftpEngine(
        target=RemoteTarget(protocol="sftp", host="host", port=22, username="user")
    ).mkdir("/var/tmp/logs/deep", parents=True)

    # `/var` and `/var/tmp` already exist, so only the two new levels are made.
    assert created == ["/var/tmp/logs", "/var/tmp/logs/deep"]


def test_sftp_rename_batches_the_sftp_verb(monkeypatch) -> None:
    import src.protocols.sftp_engine as mod

    batches: list[list[str]] = []
    monkeypatch.setattr(
        mod.SftpEngine,
        "_run_batch",
        lambda self, commands: (
            batches.append(commands) or SimpleNamespace(stdout="", stderr="", returncode=0)
        ),
    )

    mod.SftpEngine(
        target=RemoteTarget(protocol="sftp", host="host", port=22, username="user")
    ).rename("/tmp/a.log", "/tmp/b.log")

    assert batches == [['rename "/tmp/a.log" "/tmp/b.log"']]


def test_sftp_move_uses_mv_over_the_session_socket(monkeypatch, tmp_path) -> None:
    captured: dict = {}
    engine = _session_engine(monkeypatch, tmp_path, captured)

    engine.move("/srv/a", "/mnt/b", recursive=True)

    assert captured["commands"] == ["mv -f -- /srv/a /mnt/b"]


def test_sftp_move_falls_back_to_copy_and_delete(monkeypatch) -> None:
    import src.protocols.sftp_engine as mod

    calls: list[tuple] = []

    def fake_rename(self, old_path, new_path):
        calls.append(("rename", old_path, new_path))
        raise RuntimeError("sftp rename failed: Failure")

    monkeypatch.setattr(mod.SftpEngine, "rename", fake_rename)
    monkeypatch.setattr(
        mod.SftpEngine, "copy", lambda self, src, dst, recursive=False: calls.append(("copy", src, dst))
    )
    monkeypatch.setattr(
        mod.SftpEngine, "delete", lambda self, path, recursive=False: calls.append(("delete", path))
    )

    mod.SftpEngine(
        target=RemoteTarget(protocol="sftp", host="host", port=22, username="user")
    ).move("/srv/a", "/mnt/b", recursive=True)

    # A cross-device rename is what this fallback is for: stage, then remove.
    assert calls == [("rename", "/srv/a", "/mnt/b"), ("copy", "/srv/a", "/mnt/b"), ("delete", "/srv/a")]


def test_sftp_copy_recursive_uses_cp_over_the_session_socket(monkeypatch, tmp_path) -> None:
    captured: dict = {}
    engine = _session_engine(monkeypatch, tmp_path, captured)

    engine.copy("/srv/logs", "/mnt/logs", recursive=True)

    assert captured["commands"] == ["cp -r -- /srv/logs /mnt/logs"]


def test_sftp_delete_recursive_uses_rm_over_the_session_socket(monkeypatch, tmp_path) -> None:
    captured: dict = {}
    engine = _session_engine(monkeypatch, tmp_path, captured)

    engine.delete("/srv/logs", recursive=True)

    assert captured["commands"] == ["rm -rf -- /srv/logs"]


def test_sftp_delete_recursive_without_session_walks_deepest_first(monkeypatch) -> None:
    import src.protocols.sftp_engine as mod

    listings = {
        "/root": [
            RemotePathEntry(path="/root/a.log", is_dir=False),
            RemotePathEntry(path="/root/sub", is_dir=True),
        ],
        "/root/sub": [RemotePathEntry(path="/root/sub/b.log", is_dir=False)],
    }
    batches: list[list[str]] = []
    monkeypatch.setattr(
        mod.SftpEngine, "list_dir", lambda self, remote_path=".": listings.get(remote_path, [])
    )
    monkeypatch.setattr(
        mod.SftpEngine,
        "_run_batch",
        lambda self, commands: (
            batches.append(commands) or SimpleNamespace(stdout="", stderr="", returncode=0)
        ),
    )

    mod.SftpEngine(
        target=RemoteTarget(protocol="sftp", host="host", port=22, username="user")
    ).delete("/root", recursive=True)

    assert batches == [
        ['rm "/root/a.log"'],
        ['rm "/root/sub/b.log"'],
        ['rmdir "/root/sub"'],
        ['rmdir "/root"'],
    ]


def test_sftp_upload_recursive_mirrors_the_local_tree(monkeypatch, tmp_path) -> None:
    import src.protocols.sftp_engine as mod

    local_root = tmp_path / "logs"
    (local_root / "sub").mkdir(parents=True)
    (local_root / "a.txt").write_text("a", encoding="utf-8")
    (local_root / "sub" / "b.txt").write_text("b", encoding="utf-8")

    batches: list[list[str]] = []
    monkeypatch.setattr(mod.SftpEngine, "list_dir", lambda self, remote_path=".": [])
    monkeypatch.setattr(
        mod.SftpEngine,
        "_run_batch",
        lambda self, commands: (
            batches.append(commands) or SimpleNamespace(stdout="", stderr="", returncode=0)
        ),
    )

    mod.SftpEngine(
        target=RemoteTarget(protocol="sftp", host="host", port=22, username="user")
    ).upload(local_root, "/srv/up", recursive=True)

    # Directories before the files that land in them: `put` cannot create one.
    assert batches == [
        ['mkdir "/srv/up"'],
        ['mkdir "/srv/up/sub"'],
        [
            f'put "{local_root / "a.txt"}" "/srv/up/a.txt"',
            f'put "{local_root / "sub" / "b.txt"}" "/srv/up/sub/b.txt"',
        ],
    ]


def test_sftp_download_recursive_mirrors_the_remote_tree(monkeypatch, tmp_path) -> None:
    import src.protocols.sftp_engine as mod

    # `_remote_is_dir` lists the parent, so the target's parent has to answer.
    listings = {
        "/srv": [RemotePathEntry(path="/srv/logs", is_dir=True)],
        "/srv/logs": [
            RemotePathEntry(path="/srv/logs/a.log", is_dir=False),
            RemotePathEntry(path="/srv/logs/empty", is_dir=True),
        ],
        "/srv/logs/empty": [],
    }
    batches: list[list[str]] = []
    monkeypatch.setattr(
        mod.SftpEngine, "list_dir", lambda self, remote_path=".": listings.get(remote_path, [])
    )
    monkeypatch.setattr(
        mod.SftpEngine,
        "_run_batch",
        lambda self, commands: (
            batches.append(commands) or SimpleNamespace(stdout="", stderr="", returncode=0)
        ),
    )

    local_root = tmp_path / "mirror"
    mod.SftpEngine(
        target=RemoteTarget(protocol="sftp", host="host", port=22, username="user")
    ).download("/srv/logs", local_root, recursive=True)

    assert batches == [[f'get "/srv/logs/a.log" "{local_root / "a.log"}"']]
    # Empty remote directories still exist locally after a mirror.
    assert (local_root / "empty").is_dir()


def test_sftp_mkdir_cli_prints_json(monkeypatch) -> None:
    import src.protocols.sftp_engine as mod

    calls: dict = {}
    monkeypatch.setattr(
        mod.SftpEngine,
        "mkdir",
        lambda self, remote_path, parents=False: calls.update(path=remote_path, parents=parents),
    )

    result = runner.invoke(app, ["tool", "sftp", "mkdir", "host", "/var/tmp/logs", "--parents", "--json"])

    assert result.exit_code == 0
    assert cli_json(result.stdout) == {"ok": True, "path": "/var/tmp/logs", "parents": True}
    assert calls == {"path": "/var/tmp/logs", "parents": True}


def test_sftp_delete_cli_passes_recursive(monkeypatch) -> None:
    import src.protocols.sftp_engine as mod

    calls: dict = {}
    monkeypatch.setattr(
        mod.SftpEngine,
        "delete",
        lambda self, remote_path, recursive=False: calls.update(path=remote_path, recursive=recursive),
    )

    result = runner.invoke(app, ["tool", "sftp", "delete", "host", "/srv/logs", "--recursive", "--json"])

    assert result.exit_code == 0
    assert cli_json(result.stdout) == {"ok": True, "remotePath": "/srv/logs", "recursive": True}
    assert calls == {"path": "/srv/logs", "recursive": True}

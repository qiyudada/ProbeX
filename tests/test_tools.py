import json
from pathlib import Path

import pytest
from typer.testing import CliRunner

from src import tools
from src import workspace_paths
from src.cli import app


runner = CliRunner()


BUNDLED = workspace_paths.resolve_builtin_tools_dir()


@pytest.fixture
def workspace(tmp_path):
    """A workspace whose tools/ directory is the only manifest root in play."""

    workspace_dir = tmp_path / ".probeX"
    (workspace_dir / workspace_paths.TOOLS_DIR_NAME).mkdir(parents=True)
    return workspace_dir


def _write_manifest(workspace_dir: Path, name: str, body: str) -> Path:
    path = workspace_paths.resolve_tools_dir(workspace_dir) / f"{name}.toml"
    path.write_text(body, encoding="utf-8")
    return path


# --- the shipped corpus ------------------------------------------------------

def test_shipped_manifests_are_valid() -> None:
    """Every manifest that ships with the tool parses and declares a capability."""

    manifests = {manifest.name: manifest for manifest in tools.load_tool_manifests()}
    shipped = {path.stem for path in BUNDLED.glob("*.toml")}

    assert shipped, "expected the packaged corpus to contain manifests"
    assert set(manifests) >= shipped
    for name in shipped:
        manifest = manifests[name]
        assert manifest.provides, f"{name} declares no capability"
        assert manifest.description, f"{name} has no description"
        assert manifest.command_for_platform("linux") or manifest.command_for_platform("windows")


def test_platform_specific_manifest_is_skipped_elsewhere() -> None:
    """powershell ships for Windows and must not resolve on Linux."""

    manifests = {item.name: item for item in tools.load_tool_manifests()}

    assert manifests["powershell"].applies_here("windows") is True
    assert manifests["powershell"].applies_here("linux") is False
    # An empty platforms list means every platform, which is the common case.
    assert manifests["ssh"].applies_here("linux") is True


def test_rdp_command_is_selected_per_platform() -> None:
    rdp = next(item for item in tools.load_tool_manifests() if item.name == "rdp")

    assert rdp.command_for_platform("windows") == "mstsc"
    assert rdp.command_for_platform("linux") == "xfreerdp"
    assert rdp.command_for_platform("darwin") == "xfreerdp"


# --- resolution --------------------------------------------------------------

def test_require_tool_returns_the_resolved_path(monkeypatch) -> None:
    monkeypatch.setattr(tools.shutil, "which", lambda name: f"/usr/bin/{name}")

    assert tools.require_tool("zmodem.send") == "/usr/bin/sz"


def test_missing_tool_reports_the_install_hint(monkeypatch) -> None:
    monkeypatch.setattr(tools.shutil, "which", lambda name: None)

    with pytest.raises(tools.ToolNotFoundError) as excinfo:
        tools.require_tool("zmodem.send")

    assert "sz" in str(excinfo.value)
    assert "lrzsz" in str(excinfo.value)
    assert excinfo.value.install_hint


def test_tool_not_found_error_stays_a_runtime_error(monkeypatch) -> None:
    """Existing ``except RuntimeError`` handlers must keep catching this."""

    monkeypatch.setattr(tools.shutil, "which", lambda name: None)

    with pytest.raises(RuntimeError):
        tools.require_tool("ssh.session")


def test_unknown_capability_says_so(monkeypatch) -> None:
    with pytest.raises(tools.ToolNotFoundError) as excinfo:
        tools.require_tool("no.such.capability")

    assert "no.such.capability" in str(excinfo.value)


def test_resolve_tool_returns_none_instead_of_raising(monkeypatch) -> None:
    """The degrade-friendly entry point used by best-effort probes."""

    monkeypatch.setattr(tools.shutil, "which", lambda name: None)

    assert tools.resolve_tool("ssh.session") is None
    assert tools.resolve_tool("no.such.capability") is None


def test_resolve_tool_reports_the_manifest(monkeypatch) -> None:
    monkeypatch.setattr(tools.shutil, "which", lambda name: "/usr/bin/ssh")

    resolved = tools.resolve_tool("ssh.session")

    assert resolved is not None
    assert resolved.available is True
    assert resolved.manifest.name == "ssh"
    assert resolved.manifest.feature


# --- the workspace layer -----------------------------------------------------

def test_workspace_manifest_overrides_the_shipped_one(workspace, monkeypatch) -> None:
    """Same file name in .probeX/tools/ replaces the shipped manifest."""

    monkeypatch.setattr(tools.shutil, "which", lambda name: "/usr/bin/sz")
    manifest_path = _write_manifest(
        workspace,
        "sz",
        'name = "sz"\nprovides = ["zmodem.send"]\ncommand = "vendor-sz"\n',
    )

    manifests = tools.load_tool_manifests(workspace)
    collected = {item.name: item for item in manifests}

    assert collected["sz"].manifest_path == manifest_path
    assert collected["sz"].command_for_platform() == "vendor-sz"  # not the shipped "sz"
    assert len([item for item in manifests if item.name == "sz"]) == 1


def test_configured_path_wins_over_path_lookup(workspace, monkeypatch) -> None:
    executable = workspace / "bin" / "vendor-sz"
    executable.parent.mkdir(parents=True)
    executable.write_text("", encoding="utf-8")
    _write_manifest(
        workspace,
        "sz",
        f'name = "sz"\nprovides = ["zmodem.send"]\ncommand = "sz"\npath = "{executable}"\n',
    )
    monkeypatch.setattr(tools.shutil, "which", lambda name: "/usr/bin/sz")

    assert tools.resolve_tool("zmodem.send", workspace).executable == str(executable)


def test_a_bad_configured_path_is_reported_not_worked_around(workspace, monkeypatch) -> None:
    """A pinned path that does not exist must not silently fall back to PATH."""

    _write_manifest(
        workspace,
        "sz",
        'name = "sz"\nprovides = ["zmodem.send"]\ncommand = "sz"\npath = "/opt/typo/sz"\n',
    )
    monkeypatch.setattr(tools.shutil, "which", lambda name: "/usr/bin/sz")

    # A PATH lookup would have found sz here; the pinned path must win and fail loudly.
    assert tools.resolve_tool("zmodem.send", workspace) is None
    with pytest.raises(tools.ToolNotFoundError) as excinfo:
        tools.require_tool("zmodem.send", workspace)
    assert "/opt/typo/sz" in str(excinfo.value)

    # tool_report is the entry point that still shows the manifest and why it failed.
    reported = {item.manifest.name: item for item in tools.tool_report(workspace)}
    assert reported["sz"].available is False
    assert "/opt/typo/sz" in reported["sz"].missing_reason()


def test_workspace_manifest_can_add_a_new_capability(workspace, monkeypatch) -> None:
    """This is how a third-party tool gets declared without touching the repo."""

    monkeypatch.setattr(tools.shutil, "which", lambda name: f"/opt/{name}")
    _write_manifest(
        workspace,
        "vendor-flasher",
        'name = "vendor-flasher"\n'
        'description = "Internal flashing utility"\n'
        'provides = ["vendor.flash"]\n'
        'feature = "a future flash command"\n'
        'command = "vendor-flasher"\n',
    )

    assert tools.require_tool("vendor.flash", workspace) == "/opt/vendor-flasher"


def test_a_malformed_manifest_does_not_disable_the_shipped_tool(workspace) -> None:
    """One broken override should not make every other tool unusable."""

    _write_manifest(workspace, "sz", "this is not valid toml = = =\n")

    manifests = {manifest.name: manifest for manifest in tools.load_tool_manifests(workspace)}

    assert "sz" in manifests
    assert manifests["sz"].manifest_path.is_relative_to(BUNDLED)


def test_manifests_are_sorted_by_name(workspace) -> None:
    names = [manifest.name for manifest in tools.load_tool_manifests(workspace)]

    assert names == sorted(names)


# --- reporting ---------------------------------------------------------------

def test_report_only_covers_the_current_platform(workspace, monkeypatch) -> None:
    monkeypatch.setattr(tools.shutil, "which", lambda name: f"/usr/bin/{name}")
    monkeypatch.setattr(tools.platform, "system", lambda: "Linux")

    names = [item.manifest.name for item in tools.tool_report(workspace)]

    assert names
    assert "powershell" not in names


def test_report_marks_missing_tools(workspace, monkeypatch) -> None:
    monkeypatch.setattr(tools.shutil, "which", lambda name: None if name == "sshpass" else name)

    report = {item.manifest.name: item for item in tools.tool_report(workspace)}

    assert report["ssh"].available is True
    assert report["sshpass"].available is False
    assert "PATH" in report["sshpass"].missing_reason()


# --- the probex tools command ---------------------------------------------

def test_tools_command_lists_every_manifest(monkeypatch) -> None:
    monkeypatch.setattr(tools.shutil, "which", lambda name: f"/usr/bin/{name}")

    result = runner.invoke(app, ["tools"])

    assert result.exit_code == 0
    for name in ("ssh", "sftp", "sshpass", "sz", "rdp"):
        assert name in result.output


def test_tools_command_hides_tools_for_other_platforms(monkeypatch) -> None:
    monkeypatch.setattr(tools.platform, "system", lambda: "Linux")

    result = runner.invoke(app, ["tools"])

    assert "powershell" not in result.output


def test_tools_command_points_at_the_install_hint(monkeypatch) -> None:
    monkeypatch.setattr(tools.shutil, "which", lambda name: None)

    result = runner.invoke(app, ["tools"])

    assert "lrzsz" in result.output


def test_tools_command_prints_both_manifest_roots(monkeypatch) -> None:
    result = runner.invoke(app, ["tools"])

    assert str(workspace_paths.resolve_builtin_tools_dir()) in result.output
    assert workspace_paths.TOOLS_DIR_NAME in result.output


def test_tools_command_json_is_parseable(monkeypatch) -> None:
    monkeypatch.setattr(tools.shutil, "which", lambda name: f"/usr/bin/{name}")

    result = runner.invoke(app, ["tools", "--json"])
    payload = json.loads(result.output)

    assert payload["skipped_manifests"] == []
    assert len(payload["roots"]) == 2
    ssh = next(item for item in payload["tools"] if item["name"] == "ssh")
    assert ssh["available"] is True
    assert ssh["executable"] == "/usr/bin/ssh"
    assert ssh["provides"] == ["ssh.session"]


def test_tools_command_surfaces_a_broken_manifest(workspace, monkeypatch) -> None:
    """A typo the user just made must not disappear silently."""

    broken = _write_manifest(workspace, "sz", "provides = [unclosed\n")
    monkeypatch.setattr(workspace_paths, "resolve_workspace_dir", lambda *_: workspace)

    result = runner.invoke(app, ["tools"])

    assert str(broken) in result.output
    assert "Skipped" in result.output

"""External executables the tool delegates to, declared as manifests.

Some capabilities are not implemented in-process: ZMODEM sending, the SSH/SFTP
transports, RDP launch, and Windows device enumeration all shell out to a program
that must already be on the machine. Those programs are third-party, sometimes
platform-specific, and occasionally live at a non-standard path, so their names
belong in data rather than in the call sites.

Manifests are TOML files searched in two layers:

    .probeX/tools/<name>.toml           workspace, committed and editable by the user
    src/data/tools/<name>.toml          shipped with the tool, read-only

A workspace manifest with the same file name replaces the shipped one, which is how
a project pins a vendor build without forking the repository. This mirrors the
knowledge corpus exactly; see ``workspace_paths.tool_manifest_roots``.

Call sites ask for a *capability*, not a program name, so swapping the program that
provides it is a manifest change::

    from .tools import require_tool
    argv = [require_tool("zmodem.send"), "-b", str(path)]

Whether a missing program is fatal stays with the caller, not the manifest. A
capability a feature genuinely cannot work without uses :func:`require_tool`; a
best-effort probe uses :func:`resolve_tool` and degrades. Declaring that in the
manifest instead would make the field lie about at least one of the two callers.
"""

from __future__ import annotations

import platform
import shutil
from dataclasses import dataclass
from pathlib import Path
from typing import Any

from .workspace_paths import tool_manifest_roots

try:  # Python 3.11+
    import tomllib as _toml
except ModuleNotFoundError:  # pragma: no cover - exercised on 3.10 only
    import tomli as _toml  # type: ignore[no-redef]

MANIFEST_SUFFIX = ".toml"


class ToolNotFoundError(RuntimeError):
    """An external program that a feature needs is not usable.

    Subclasses RuntimeError so existing ``except RuntimeError`` handlers keep
    working while callers gain the structured fields.
    """

    def __init__(self, name: str, reason: str, install_hint: str = "") -> None:
        self.name = name
        self.reason = reason
        self.install_hint = install_hint
        hint = f" {install_hint}" if install_hint else ""
        super().__init__(f"{name}: {reason}.{hint}")


@dataclass(frozen=True)
class ToolManifest:
    """One external program, as declared by a manifest file."""

    name: str
    provides: tuple[str, ...]
    description: str
    feature: str
    command: str | dict[str, str] | None
    path: str | None
    platforms: tuple[str, ...]
    install_hint: str
    manifest_path: Path

    def applies_here(self, system: str | None = None) -> bool:
        """Whether this manifest describes the given platform.

        An empty or absent ``platforms`` list means every platform, the common case.
        """

        if not self.platforms:
            return True
        return (system or platform.system()).lower() in self.platforms

    def command_for_platform(self, system: str | None = None) -> str | None:
        """The program name to look up, or None when none is declared for the platform."""

        if isinstance(self.command, str):
            return self.command
        if not self.command:
            return None
        system = (system or platform.system()).lower()
        selected = self.command.get(system) or self.command.get("default")
        return str(selected) if selected else None


@dataclass(frozen=True)
class ResolvedTool:
    """A manifest paired with what was actually found on this machine."""

    manifest: ToolManifest
    executable: str | None

    @property
    def available(self) -> bool:
        return self.executable is not None

    def missing_reason(self) -> str:
        """Why nothing was found, phrased for a user who has to fix it."""

        if self.manifest.path:
            return f"configured path does not exist: {self.manifest.path}"
        command = self.manifest.command_for_platform()
        if command:
            return f"`{command}` was not found in PATH"
        return "no command is declared for this platform"


def load_tool_manifests(workspace_dir: Path | None = None) -> list[ToolManifest]:
    """Read every manifest, workspace copies replacing shipped ones by file name.

    Sorted by name so output and tests are stable. A malformed manifest is skipped
    rather than raised: one bad file should not make every other tool unusable.
    """

    return _load(workspace_dir)[0]


def skipped_manifests(workspace_dir: Path | None = None) -> list[Path]:
    """Manifest files that were reached but could not be parsed.

    Silently skipping a broken file keeps every other tool usable, but it also hides a
    typo in a manifest the user just wrote. This is how a caller surfaces that without
    making the skip fatal. A broken file that a higher-priority root shadows is not
    listed, because it was never in play.
    """

    return _load(workspace_dir)[1]


def _load(workspace_dir: Path | None) -> tuple[list[ToolManifest], list[Path]]:
    """Read all manifests, returning the usable ones and the files that failed."""

    by_name: dict[str, ToolManifest] = {}
    skipped: list[Path] = []
    for root in tool_manifest_roots(workspace_dir):
        if not root.is_dir():
            continue
        for manifest_path in sorted(root.glob(f"*{MANIFEST_SUFFIX}")):
            # Roots are priority ordered, so the first file claiming a name wins.
            if manifest_path.stem in by_name:
                continue
            parsed = _read_manifest(manifest_path)
            if parsed is None:
                # A malformed file does not claim the name, so the shipped manifest
                # for that tool still applies rather than the tool disappearing.
                skipped.append(manifest_path)
                continue
            by_name[manifest_path.stem] = parsed
    return [by_name[name] for name in sorted(by_name)], skipped


def resolve_tool(capability: str, workspace_dir: Path | None = None) -> ResolvedTool | None:
    """Find the program providing *capability*, or None when it is unusable.

    Returns None both when no manifest declares the capability on this platform and
    when one does but the program is absent — a caller that can degrade treats the
    two the same. Use :func:`tool_report` when the distinction matters for reporting.
    """

    manifest = _find_manifest(capability, workspace_dir)
    if manifest is None:
        return None
    executable = _locate(manifest)
    if executable is None:
        return None
    return ResolvedTool(manifest=manifest, executable=executable)


def require_tool(capability: str, workspace_dir: Path | None = None) -> str:
    """The path to the program providing *capability*, or raise.

    For call sites where the feature cannot work at all without the program.
    """

    manifest = _find_manifest(capability, workspace_dir)
    if manifest is None:
        raise ToolNotFoundError(
            capability,
            f"no tool manifest declares `{capability}` on this platform",
        )
    executable = _locate(manifest)
    if executable is None:
        resolved = ResolvedTool(manifest=manifest, executable=None)
        raise ToolNotFoundError(
            manifest.name,
            resolved.missing_reason(),
            manifest.install_hint,
        )
    return executable


def tool_report(workspace_dir: Path | None = None) -> list[ResolvedTool]:
    """Every manifest that applies to this platform, with its resolution."""

    return [
        ResolvedTool(manifest=manifest, executable=_locate(manifest))
        for manifest in load_tool_manifests(workspace_dir)
        if manifest.applies_here()
    ]


def _find_manifest(capability: str, workspace_dir: Path | None) -> ToolManifest | None:
    for manifest in load_tool_manifests(workspace_dir):
        if capability in manifest.provides and manifest.applies_here():
            return manifest
    return None


def _locate(manifest: ToolManifest) -> str | None:
    """Resolve a manifest to a runnable path.

    An explicit ``path`` is authoritative: when it is set but missing the tool counts
    as missing rather than falling back to PATH, because quietly running a different
    binary would hide a typo in the very field meant to pin it.
    """

    if manifest.path:
        candidate = Path(manifest.path).expanduser()
        return str(candidate) if candidate.exists() else None
    command = manifest.command_for_platform()
    if not command:
        return None
    return shutil.which(command)


def _read_manifest(manifest_path: Path) -> ToolManifest | None:
    """Parse one manifest file, or None when it is unreadable or malformed."""

    try:
        raw: dict[str, Any] = _toml.loads(manifest_path.read_text(encoding="utf-8"))
    except (OSError, ValueError):
        # A broken TOML file (ValueError covers tomllib.TOMLDecodeError) is reported
        # by the tools command as a skip; the remaining manifests stay usable.
        return None
    if not isinstance(raw, dict):
        return None
    return ToolManifest(
        name=str(raw.get("name") or manifest_path.stem),
        provides=_as_tuple(raw.get("provides")),
        description=str(raw.get("description") or ""),
        feature=str(raw.get("feature") or ""),
        command=_as_command(raw.get("command")),
        path=str(raw["path"]) if raw.get("path") else None,
        platforms=tuple(str(item).lower() for item in _as_tuple(raw.get("platforms"))),
        install_hint=str(raw.get("install_hint") or ""),
        manifest_path=manifest_path,
    )


def _as_tuple(value: Any) -> tuple[str, ...]:
    if value is None:
        return ()
    if isinstance(value, str):
        return (value,)
    return tuple(str(item) for item in value)


def _as_command(value: Any) -> str | dict[str, str] | None:
    """``command`` is a program name, or a table of names keyed by platform."""

    if value is None:
        return None
    if isinstance(value, str):
        return value
    if isinstance(value, dict):
        return {str(key): str(item) for key, item in value.items()}
    return None

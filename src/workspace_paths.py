"""Single place that decides where the tool keeps its data.

Two sibling directories under the project root, split by whether the contents are
worth keeping:

    <project>/.probeX/       configuration and reference material (tracked in git)
        commands/quick-at.md
        knowledge/error-codes.md
        knowledge/skills/...

    <project>/output/        runtime artifacts (regenerated on every run)
        logs/  sessions/  captures/  backups/  reports/

Both are resolved the same way: an explicit override wins, then the project root,
then a per-user directory. ``PROBEX_WORKSPACE_DIR`` overrides the configuration
root and ``PROBEX_OUTPUT_DIR`` the output root.

The workspace corpus is layered. Generic reference material ships inside the
package under ``data/knowledge`` (see :data:`BUILTIN_KNOWLEDGE_DIR`) and is searched
first-class but read-only, so every install has the SDK docs and the error-code
reference without copying anything. A file in the workspace with the same relative
path overrides the packaged one, which is how a user keeps local edits across
upgrades. See :func:`knowledge_corpus_roots` for the ordering.

The project root is detected by the CLI source marker, matching the VS Code
extension. When the tool is installed and run outside its own source tree there is
no project root, so both roots fall back to ``~/.probeX``.

Keeping every runtime path behind :func:`resolve_output_dir` is also what will let
output format constraints be applied in one place later.
"""

from __future__ import annotations

import os
import shutil
from pathlib import Path

WORKSPACE_DIR_NAME = ".probeX"
OUTPUT_DIR_NAME = "output"
#: Deliberately the same name as ``WORKSPACE_DIR_NAME``: the workspace is always
#: ``.probeX``, whether it sits under a project root or under the home directory. The
#: two constants stay separate because they answer different questions and only one of
#: them is overridable.
GLOBAL_WORKSPACE_DIR_NAME = ".probeX"
WORKSPACE_DIR_ENV = "PROBEX_WORKSPACE_DIR"
OUTPUT_DIR_ENV = "PROBEX_OUTPUT_DIR"

#: Per-user workspace directories used before the rename. Read only as migration
#: sources, so an upgrade carries the user's own quick commands, error-code overrides
#: and tool manifests across instead of stranding them under the old name.
LEGACY_GLOBAL_WORKSPACE_DIR_NAMES: tuple[str, ...] = (".ai-serial-debug-tool",)

COMMANDS_DIR_NAME = "commands"
KNOWLEDGE_DIR_NAME = "knowledge"
TOOLS_DIR_NAME = "tools"
LOGS_DIR_NAME = "logs"
SESSIONS_DIR_NAME = "sessions"
CAPTURES_DIR_NAME = "captures"
BACKUPS_DIR_NAME = "backups"
REPORTS_DIR_NAME = "reports"
SKILLS_DIR_NAME = "skills"

#: Subdirectories of the output root, in the order they are created.
OUTPUT_DIR_NAMES: tuple[str, ...] = (
    LOGS_DIR_NAME,
    SESSIONS_DIR_NAME,
    CAPTURES_DIR_NAME,
    BACKUPS_DIR_NAME,
    REPORTS_DIR_NAME,
)

DEFAULT_QUICK_COMMAND_FILE = "quick-at.md"
DEFAULT_ERROR_CODES_FILE = "error-codes.md"

#: Generic reference material shipped inside the package. Read-only: it is never
#: copied into the workspace, so upgrading the tool upgrades the corpus. Paths are
#: relative to the package root, matching the workspace layout so a user file at the
#: same relative path overrides it.
BUILTIN_KNOWLEDGE_DIR = Path(__file__).resolve().parent / "data" / KNOWLEDGE_DIR_NAME

#: Manifests for the external programs the tool delegates to, layered the same way
#: and overridden by file name. See ``tools.load_tool_manifests``.
BUILTIN_TOOLS_DIR = Path(__file__).resolve().parent / "data" / TOOLS_DIR_NAME

PROJECT_MARKER = Path("src") / "cli.py"

# Files an older release kept in the project root, as (relative path, destination under the workspace).
LEGACY_ROOT_ENTRIES: tuple[tuple[str, Path], ...] = (
    (DEFAULT_QUICK_COMMAND_FILE, Path(COMMANDS_DIR_NAME) / DEFAULT_QUICK_COMMAND_FILE),
    ("quick-at.txt", Path(COMMANDS_DIR_NAME) / DEFAULT_QUICK_COMMAND_FILE),
    (DEFAULT_ERROR_CODES_FILE, Path(KNOWLEDGE_DIR_NAME) / DEFAULT_ERROR_CODES_FILE),
    (SKILLS_DIR_NAME, Path(KNOWLEDGE_DIR_NAME) / SKILLS_DIR_NAME),
)

# Layout of the workspace dir itself before it was reorganised into subdirectories.
LEGACY_WORKSPACE_ENTRIES: tuple[tuple[str, Path], ...] = (
    (DEFAULT_QUICK_COMMAND_FILE, Path(COMMANDS_DIR_NAME) / DEFAULT_QUICK_COMMAND_FILE),
    ("quick-at.txt", Path(COMMANDS_DIR_NAME) / DEFAULT_QUICK_COMMAND_FILE),
)


def resolve_project_root(start: Path | None = None) -> Path | None:
    """Return the enclosing CLI source tree, or None when running outside it."""

    current = (start or Path.cwd()).resolve()
    for candidate in (current, *current.parents):
        if (candidate / PROJECT_MARKER).exists():
            return candidate
    return None


def resolve_global_workspace_dir() -> Path:
    """Workspace used when no project root is available."""

    return Path.home() / GLOBAL_WORKSPACE_DIR_NAME


def resolve_workspace_dir(project_root: Path | None = None) -> Path:
    """Resolve the workspace directory without creating anything."""

    override = os.environ.get(WORKSPACE_DIR_ENV, "").strip()
    if override:
        return Path(override).expanduser()

    root = project_root if project_root is not None else resolve_project_root()
    if root is not None:
        return Path(root) / WORKSPACE_DIR_NAME

    return resolve_global_workspace_dir()


def resolve_output_dir(project_root: Path | None = None) -> Path:
    """Resolve the runtime output directory without creating anything.

    Every default output path — logs, session reports, capture bundles, backups —
    hangs off this directory, so a future output format constraint has one place
    to hook into.
    """

    override = os.environ.get(OUTPUT_DIR_ENV, "").strip()
    if override:
        return Path(override).expanduser()

    root = project_root if project_root is not None else resolve_project_root()
    if root is not None:
        return Path(root) / OUTPUT_DIR_NAME

    return resolve_global_workspace_dir() / OUTPUT_DIR_NAME


def resolve_output_subdir(name: str, output_dir: Path | None = None) -> Path:
    return (output_dir or resolve_output_dir()) / name


def resolve_logs_dir(output_dir: Path | None = None) -> Path:
    return resolve_output_subdir(LOGS_DIR_NAME, output_dir)


def resolve_sessions_dir(output_dir: Path | None = None) -> Path:
    return resolve_output_subdir(SESSIONS_DIR_NAME, output_dir)


def resolve_captures_dir(output_dir: Path | None = None) -> Path:
    return resolve_output_subdir(CAPTURES_DIR_NAME, output_dir)


def resolve_backups_dir(output_dir: Path | None = None) -> Path:
    return resolve_output_subdir(BACKUPS_DIR_NAME, output_dir)


def resolve_reports_dir(output_dir: Path | None = None) -> Path:
    return resolve_output_subdir(REPORTS_DIR_NAME, output_dir)


def resolve_commands_dir(workspace_dir: Path | None = None) -> Path:
    return (workspace_dir or resolve_workspace_dir()) / COMMANDS_DIR_NAME


def resolve_knowledge_dir(workspace_dir: Path | None = None) -> Path:
    return (workspace_dir or resolve_workspace_dir()) / KNOWLEDGE_DIR_NAME


def resolve_quick_command_file(workspace_dir: Path | None = None) -> Path:
    return resolve_commands_dir(workspace_dir) / DEFAULT_QUICK_COMMAND_FILE


def resolve_error_codes_file(workspace_dir: Path | None = None) -> Path:
    """Where a workspace-local error-code reference would live.

    This is the workspace path only, whether or not the file exists, because it is
    the place a caller would write an override to. Reading should go through
    :func:`resolve_corpus_file`, which falls back to the packaged copy.
    """

    return resolve_knowledge_dir(workspace_dir) / DEFAULT_ERROR_CODES_FILE


def resolve_skills_dir(workspace_dir: Path | None = None) -> Path:
    return resolve_knowledge_dir(workspace_dir) / SKILLS_DIR_NAME


def resolve_tools_dir(workspace_dir: Path | None = None) -> Path:
    return (workspace_dir or resolve_workspace_dir()) / TOOLS_DIR_NAME


def resolve_builtin_tools_dir() -> Path:
    """The packaged, read-only tool manifests that ship with the tool."""

    return BUILTIN_TOOLS_DIR


def tool_manifest_roots(workspace_dir: Path | None = None) -> list[Path]:
    """Directories searched for external-tool manifests, in priority order.

    Same shape and same override rule as :func:`knowledge_corpus_roots`: the
    workspace directory is consulted first, so a manifest here replaces the shipped
    one with the same file name. The packaged root is listed even when absent, which
    is the case in a source checkout that has not been packaged.
    """

    workspace = workspace_dir or resolve_workspace_dir()
    return [workspace / TOOLS_DIR_NAME, BUILTIN_TOOLS_DIR]


def resolve_builtin_knowledge_dir() -> Path:
    """The packaged, read-only corpus that ships with the tool."""

    return BUILTIN_KNOWLEDGE_DIR


def knowledge_corpus_roots(workspace_dir: Path | None = None) -> list[Path]:
    """Directories that make up the locally searchable knowledge corpus.

    Keeping this list in one function is what lets the lightweight keyword search
    and a future embedding index cover exactly the same files.

    Order is priority order: a file's relative path is taken from the first root
    that provides it, so the workspace ``knowledge/`` overrides the packaged corpus
    and the workspace ``commands/`` is searched alongside both. The packaged root
    is listed even when it is absent, which is the case in a source checkout that
    has not been packaged.
    """

    workspace = workspace_dir or resolve_workspace_dir()
    return [
        workspace / KNOWLEDGE_DIR_NAME,
        workspace / COMMANDS_DIR_NAME,
        BUILTIN_KNOWLEDGE_DIR,
    ]


def resolve_corpus_file(relative: Path, workspace_dir: Path | None = None) -> Path | None:
    """Find one reference file, preferring the workspace copy over the packaged one.

    Returns ``None`` when neither location has the file, so callers can fall back to
    empty content instead of inventing a path.
    """

    for root in knowledge_corpus_roots(workspace_dir):
        candidate = root / relative
        if candidate.is_file():
            return candidate
    return None


def ensure_workspace_layout(project_root: Path | None = None) -> Path:
    """Create the workspace and output directories, seeding them from older locations.

    Returns the workspace directory. Copying is one-way and only happens when the
    destination is missing, so an existing workspace is never overwritten and
    repeated calls are safe.
    """

    workspace = resolve_workspace_dir(project_root)
    output = resolve_output_dir(project_root)

    for name in (COMMANDS_DIR_NAME, KNOWLEDGE_DIR_NAME, TOOLS_DIR_NAME):
        (workspace / name).mkdir(parents=True, exist_ok=True)

    # Runtime output used to sit inside the workspace; move it out before the
    # destination directories exist, since migration never overwrites.
    if output != workspace:
        for name in OUTPUT_DIR_NAMES:
            _migrate_entry(workspace / name, output / name)

    for name in OUTPUT_DIR_NAMES:
        (output / name).mkdir(parents=True, exist_ok=True)

    # Searched in order, so the most specific source wins. Each entry is looked up as
    # either a project-root file or a top-level file in a data directory, since the
    # workspace itself used to be flat before the subdirectories were introduced.
    sources: list[tuple[Path, tuple[tuple[str, Path], ...]]] = [
        (workspace, LEGACY_WORKSPACE_ENTRIES),
    ]
    root = project_root if project_root is not None else resolve_project_root()
    if root is not None and Path(root) != workspace:
        sources.append((Path(root), LEGACY_ROOT_ENTRIES))
    global_dir = resolve_global_workspace_dir()
    if global_dir != workspace:
        sources.append((global_dir, LEGACY_ROOT_ENTRIES))

    for source_root, entries in sources:
        for legacy_name, destination in entries:
            _migrate_entry(source_root / legacy_name, workspace / destination)

    # Lowest priority, hence last: the per-user workspace directory was renamed, and its
    # contents are user data (custom quick commands, error-code overrides, tool manifests)
    # rather than regenerated output, so copy whatever is still missing. Both layouts are
    # checked, because the old directory may predate the move into subdirectories and hold
    # `quick-at.txt` and friends at its top level. The old directory is left in place, so a
    # wrong guess here costs nothing.
    for legacy_name in LEGACY_GLOBAL_WORKSPACE_DIR_NAMES:
        legacy_root = Path.home() / legacy_name
        if legacy_root == workspace:
            continue
        for legacy_entry, destination in LEGACY_ROOT_ENTRIES:
            _migrate_entry(legacy_root / legacy_entry, workspace / destination)
        for name in (COMMANDS_DIR_NAME, KNOWLEDGE_DIR_NAME, TOOLS_DIR_NAME):
            _migrate_entry(legacy_root / name, workspace / name, merge=True)

    return workspace


def _migrate_entry(source: Path, destination: Path, *, merge: bool = False) -> bool:
    """Copy a legacy file or directory into place when it is still missing.

    With ``merge``, a destination directory that already exists is filled in entry by
    entry instead of skipped. The renamed per-user workspace needs that: the layout is
    created before migration runs, so its ``commands/``, ``knowledge/`` and ``tools/``
    directories are always already there while their contents are not, and a plain
    skip would carry nothing across.
    """

    if not source.exists():
        return False
    if destination.exists():
        if not (merge and source.is_dir() and destination.is_dir()):
            return False
        copied = False
        for child in source.iterdir():
            copied = _migrate_entry(child, destination / child.name, merge=True) or copied
        return copied
    try:
        destination.parent.mkdir(parents=True, exist_ok=True)
        if source.is_dir():
            shutil.copytree(source, destination)
        else:
            shutil.copy2(source, destination)
    except OSError:
        return False
    return True

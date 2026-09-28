from pathlib import Path

import pytest

from src import workspace_paths


@pytest.fixture(autouse=True)
def _isolate_env(monkeypatch):
    """Keep the developer's own workspace/output overrides out of these tests."""

    monkeypatch.delenv(workspace_paths.WORKSPACE_DIR_ENV, raising=False)
    monkeypatch.delenv(workspace_paths.OUTPUT_DIR_ENV, raising=False)


def _make_project(root: Path) -> Path:
    (root / workspace_paths.PROJECT_MARKER).parent.mkdir(parents=True)
    (root / workspace_paths.PROJECT_MARKER).write_text("", encoding="utf-8")
    return root


def test_workspace_dir_sits_under_the_project_root(tmp_path) -> None:
    project = _make_project(tmp_path / "proj")

    assert workspace_paths.resolve_workspace_dir(project) == project / ".probeX"


def test_project_root_is_discovered_by_walking_up(tmp_path) -> None:
    project = _make_project(tmp_path / "proj")
    nested = project / "app" / "vscode-extension"
    nested.mkdir(parents=True)

    assert workspace_paths.resolve_project_root(nested) == project


def test_env_override_wins(tmp_path, monkeypatch) -> None:
    override = tmp_path / "elsewhere"
    monkeypatch.setenv(workspace_paths.WORKSPACE_DIR_ENV, str(override))

    assert workspace_paths.resolve_workspace_dir(_make_project(tmp_path / "proj")) == override


def test_falls_back_to_the_global_dir_without_a_project_root(tmp_path, monkeypatch) -> None:
    monkeypatch.chdir(tmp_path)

    assert workspace_paths.resolve_project_root() is None
    assert workspace_paths.resolve_workspace_dir() == workspace_paths.resolve_global_workspace_dir()


def test_subdirectory_helpers_share_one_root(tmp_path) -> None:
    project = _make_project(tmp_path / "proj")
    workspace = workspace_paths.resolve_workspace_dir(project)

    assert workspace_paths.resolve_quick_command_file(workspace) == workspace / "commands" / "quick-at.md"
    assert workspace_paths.resolve_error_codes_file(workspace) == workspace / "knowledge" / "error-codes.md"
    assert workspace_paths.resolve_skills_dir(workspace) == workspace / "knowledge" / "skills"


def test_corpus_roots_cover_knowledge_and_commands(tmp_path) -> None:
    project = _make_project(tmp_path / "proj")
    workspace = workspace_paths.resolve_workspace_dir(project)

    assert workspace_paths.knowledge_corpus_roots(workspace) == [
        workspace / "knowledge",
        workspace / "commands",
        workspace_paths.resolve_builtin_knowledge_dir(),
    ]


def test_workspace_corpus_outranks_the_bundled_one(tmp_path) -> None:
    """The bundled corpus is appended last, which is what makes it overridable."""

    workspace = workspace_paths.resolve_workspace_dir(_make_project(tmp_path / "proj"))
    roots = workspace_paths.knowledge_corpus_roots(workspace)

    assert roots[-1] == workspace_paths.resolve_builtin_knowledge_dir()
    assert roots.index(workspace / "knowledge") < roots.index(roots[-1])


def test_builtin_corpus_ships_the_generic_reference(tmp_path) -> None:
    """The packaged corpus is real content, not an empty directory."""

    builtin = workspace_paths.resolve_builtin_knowledge_dir()

    assert (builtin / workspace_paths.DEFAULT_ERROR_CODES_FILE).is_file()
    assert (builtin / workspace_paths.SKILLS_DIR_NAME).is_dir()


def test_tool_manifest_roots_are_layered_like_the_corpus(tmp_path) -> None:
    workspace = workspace_paths.resolve_workspace_dir(_make_project(tmp_path / "proj"))

    assert workspace_paths.tool_manifest_roots(workspace) == [
        workspace / workspace_paths.TOOLS_DIR_NAME,
        workspace_paths.resolve_builtin_tools_dir(),
    ]


def test_builtin_tools_ship_manifests() -> None:
    """The packaged manifests are real content, not an empty directory."""

    builtin = workspace_paths.resolve_builtin_tools_dir()

    assert list(builtin.glob("*.toml"))


def test_resolve_tools_dir_sits_beside_the_corpus(tmp_path) -> None:
    workspace = workspace_paths.resolve_workspace_dir(_make_project(tmp_path / "proj"))

    assert workspace_paths.resolve_tools_dir(workspace) == workspace / "tools"


def test_resolve_corpus_file_prefers_the_workspace_copy(tmp_path) -> None:
    workspace = workspace_paths.resolve_workspace_dir(_make_project(tmp_path / "proj"))
    knowledge = workspace_paths.resolve_knowledge_dir(workspace)
    knowledge.mkdir(parents=True)
    (knowledge / workspace_paths.DEFAULT_ERROR_CODES_FILE).write_text("# mine\n", encoding="utf-8")

    resolved = workspace_paths.resolve_corpus_file(
        Path(workspace_paths.DEFAULT_ERROR_CODES_FILE), workspace
    )

    assert resolved == knowledge / workspace_paths.DEFAULT_ERROR_CODES_FILE


def test_resolve_corpus_file_falls_back_to_the_bundled_copy(tmp_path) -> None:
    workspace = workspace_paths.resolve_workspace_dir(_make_project(tmp_path / "proj"))

    resolved = workspace_paths.resolve_corpus_file(
        Path(workspace_paths.DEFAULT_ERROR_CODES_FILE), workspace
    )

    assert resolved == workspace_paths.resolve_builtin_knowledge_dir() / workspace_paths.DEFAULT_ERROR_CODES_FILE


def test_resolve_corpus_file_returns_none_when_absent(tmp_path) -> None:
    workspace = workspace_paths.resolve_workspace_dir(_make_project(tmp_path / "proj"))

    assert workspace_paths.resolve_corpus_file(Path("nope.md"), workspace) is None


def test_output_dir_sits_beside_the_workspace(tmp_path) -> None:
    project = _make_project(tmp_path / "proj")

    assert workspace_paths.resolve_output_dir(project) == project / "output"


def test_output_dir_follows_the_env_override(tmp_path, monkeypatch) -> None:
    override = tmp_path / "elsewhere"
    monkeypatch.setenv(workspace_paths.OUTPUT_DIR_ENV, str(override))

    assert workspace_paths.resolve_output_dir(_make_project(tmp_path / "proj")) == override


def test_output_dir_falls_back_to_the_global_dir(tmp_path, monkeypatch) -> None:
    monkeypatch.chdir(tmp_path)

    assert workspace_paths.resolve_output_dir() == workspace_paths.resolve_global_workspace_dir() / "output"


def test_runtime_subdirectories_share_one_output_root(tmp_path) -> None:
    project = _make_project(tmp_path / "proj")
    output = workspace_paths.resolve_output_dir(project)

    assert workspace_paths.resolve_logs_dir(output) == output / "logs"
    assert workspace_paths.resolve_sessions_dir(output) == output / "sessions"
    assert workspace_paths.resolve_captures_dir(output) == output / "captures"
    assert workspace_paths.resolve_backups_dir(output) == output / "backups"
    assert workspace_paths.resolve_reports_dir(output) == output / "reports"


def test_ensure_layout_creates_directories(tmp_path) -> None:
    project = _make_project(tmp_path / "proj")

    workspace = workspace_paths.ensure_workspace_layout(project)
    output = workspace_paths.resolve_output_dir(project)

    for name in ("commands", "knowledge", "tools"):
        assert (workspace / name).is_dir()
    for name in ("logs", "sessions", "captures", "backups", "reports"):
        assert (output / name).is_dir()


def test_ensure_layout_moves_runtime_dirs_out_of_the_workspace(tmp_path) -> None:
    """A workspace from the previous release kept logs/ and sessions/ next to commands/."""

    project = _make_project(tmp_path / "proj")
    workspace = workspace_paths.resolve_workspace_dir(project)
    (workspace / "logs").mkdir(parents=True)
    (workspace / "logs" / "session_1.log").write_text("boot\n", encoding="utf-8")

    workspace_paths.ensure_workspace_layout(project)

    output = workspace_paths.resolve_output_dir(project)
    assert (output / "logs" / "session_1.log").read_text(encoding="utf-8") == "boot\n"
    # The source is left in place for the user to review.
    assert (workspace / "logs" / "session_1.log").is_file()


def test_ensure_layout_migrates_files_from_the_project_root(tmp_path) -> None:
    project = _make_project(tmp_path / "proj")
    (project / "quick-at.md").write_text("csq=AT+CSQ\n", encoding="utf-8")
    (project / "error-codes.md").write_text("| 1 | No connection |\n", encoding="utf-8")
    skill_docs = project / "skills" / "sdk"
    skill_docs.mkdir(parents=True)
    (skill_docs / "api.md").write_text("# data_Open\n", encoding="utf-8")

    workspace = workspace_paths.ensure_workspace_layout(project)

    assert (workspace / "commands" / "quick-at.md").read_text(encoding="utf-8") == "csq=AT+CSQ\n"
    assert (workspace / "knowledge" / "error-codes.md").is_file()
    assert (workspace / "knowledge" / "skills" / "sdk" / "api.md").is_file()
    # The originals stay put for the user to review.
    assert (project / "quick-at.md").is_file()


def test_ensure_layout_never_overwrites_an_existing_workspace(tmp_path) -> None:
    project = _make_project(tmp_path / "proj")
    (project / "quick-at.md").write_text("old=AT+OLD\n", encoding="utf-8")
    workspace = workspace_paths.resolve_workspace_dir(project)
    (workspace / "commands").mkdir(parents=True)
    (workspace / "commands" / "quick-at.md").write_text("current=AT+CURRENT\n", encoding="utf-8")

    workspace_paths.ensure_workspace_layout(project)

    assert (workspace / "commands" / "quick-at.md").read_text(encoding="utf-8") == "current=AT+CURRENT\n"


def test_ensure_layout_migrates_a_flat_workspace_file(tmp_path) -> None:
    """A workspace from the previous release kept quick-at.md directly in the root."""

    project = _make_project(tmp_path / "proj")
    workspace = workspace_paths.resolve_workspace_dir(project)
    workspace.mkdir(parents=True)
    (workspace / "quick-at.md").write_text("csq=AT+CSQ\n", encoding="utf-8")

    workspace_paths.ensure_workspace_layout(project)

    assert (workspace / "commands" / "quick-at.md").read_text(encoding="utf-8") == "csq=AT+CSQ\n"


def test_ensure_layout_migrates_the_renamed_per_user_workspace(tmp_path, monkeypatch) -> None:
    """The per-user workspace was renamed, and it holds hand-written user data.

    Subdirectory contents are the case that matters: the layout is created before
    migration runs, so `commands/` always exists by the time the copy is attempted.
    """

    home = tmp_path / "home"
    legacy = home / workspace_paths.LEGACY_GLOBAL_WORKSPACE_DIR_NAMES[0]
    (legacy / "commands").mkdir(parents=True)
    (legacy / "commands" / "mine.md").write_text("csq=AT+CSQ\n", encoding="utf-8")
    # A release before the subdirectories kept the file at the directory's top level.
    (legacy / "quick-at.txt").write_text("flat=AT+FLAT\n", encoding="utf-8")
    monkeypatch.setattr(Path, "home", staticmethod(lambda: home))

    project = _make_project(tmp_path / "proj")
    workspace = workspace_paths.ensure_workspace_layout(project)

    assert (workspace / "commands" / "mine.md").read_text(encoding="utf-8") == "csq=AT+CSQ\n"
    assert (workspace / "commands" / "quick-at.md").read_text(encoding="utf-8") == "flat=AT+FLAT\n"
    # The originals stay put for the user to review.
    assert (legacy / "quick-at.txt").is_file()

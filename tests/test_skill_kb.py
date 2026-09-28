from src.skill_kb import SkillKnowledgeBase


def test_skill_search_returns_markdown_match(tmp_path) -> None:
    doc = tmp_path / "Ql_UART_Open.md"
    doc.write_text("# Ql_UART_Open\n\nOpen UART port.\n", encoding="utf-8")

    results = SkillKnowledgeBase(tmp_path).search("UART")

    assert results
    assert results[0].title == "Ql_UART_Open"


def test_same_relative_path_prefers_the_earlier_root(tmp_path) -> None:
    """Roots are priority ordered, so a workspace file overrides the bundled one."""

    override = tmp_path / "workspace"
    bundled = tmp_path / "bundled"
    for root, title in ((override, "Local UART notes"), (bundled, "Bundled UART notes")):
        doc = root / "skills" / "uart.md"
        doc.parent.mkdir(parents=True)
        doc.write_text(f"# {title}\n\nUART details.\n", encoding="utf-8")

    results = SkillKnowledgeBase([override, bundled]).search("UART")

    assert [item.title for item in results] == ["Local UART notes"]
    assert results[0].path == override / "skills" / "uart.md"


def test_unique_files_from_every_root_are_kept(tmp_path) -> None:
    """Shadowing is per file, not per directory, so unrelated docs still surface."""

    override = tmp_path / "workspace"
    bundled = tmp_path / "bundled"
    (override / "commands").mkdir(parents=True)
    (override / "commands" / "quick-at.md").write_text("# Quick\n\nAT+UART\n", encoding="utf-8")
    (bundled / "skills").mkdir(parents=True)
    (bundled / "skills" / "uart.md").write_text("# SDK UART\n\nUART docs.\n", encoding="utf-8")

    results = SkillKnowledgeBase([override, bundled]).search("UART")

    assert sorted(item.title for item in results) == ["Quick", "SDK UART"]


def test_workspace_corpus_includes_the_bundled_reference(tmp_path, monkeypatch) -> None:
    """for_workspace() searches the generic corpus with no workspace copy present."""

    project = tmp_path / "proj"
    (project / "src").mkdir(parents=True)
    (project / "src" / "cli.py").write_text("", encoding="utf-8")
    monkeypatch.chdir(project)

    results = SkillKnowledgeBase.for_workspace().search("Quectel")

    paths = {item.path for item in results}
    assert paths
    assert all("data" in item.path.parts for item in results)

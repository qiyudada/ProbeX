from __future__ import annotations

from dataclasses import dataclass
from pathlib import Path

from .workspace_paths import knowledge_corpus_roots


@dataclass(frozen=True)
class SkillSearchResult:
    path: Path
    title: str
    score: int
    snippet: str


class SkillKnowledgeBase:
    """Simple local Markdown knowledge search over the workspace corpus.

    The corpus is the workspace ``knowledge/`` and ``commands/`` directories, so the
    AT command presets and the error-code reference are searchable alongside the SDK
    docs, followed by the read-only corpus packaged with the tool. See
    ``workspace_paths.knowledge_corpus_roots`` for the exact list.

    Roots are in priority order and a file's relative path decides precedence: the
    first root that provides ``skills/sdk-demo/index.toml`` wins, so a workspace copy
    overrides the packaged one even though both are present on disk.

    This is intentionally lightweight for the first skeleton: no embedding service,
    no remote API, and no token usage. Later we can expose it to MCP/VS Code.
    """

    def __init__(self, root: Path | list[Path]) -> None:
        self.roots = list(root) if isinstance(root, list) else [root]

    @classmethod
    def for_workspace(cls, workspace_dir: Path | None = None) -> SkillKnowledgeBase:
        """Search the current workspace's whole knowledge corpus."""

        return cls(knowledge_corpus_roots(workspace_dir))

    def search(self, query: str, limit: int = 10) -> list[SkillSearchResult]:
        tokens = [token.lower() for token in query.split() if token.strip()]
        if not tokens:
            return []

        results: list[SkillSearchResult] = []
        claimed: set[str] = set()
        for root in self.roots:
            if not root.exists():
                continue
            for path in sorted(root.rglob("*.md")):
                relative = path.relative_to(root).as_posix()
                if relative in claimed:
                    continue
                claimed.add(relative)
                text = path.read_text(encoding="utf-8", errors="replace")
                lower_text = text.lower()
                score = sum(lower_text.count(token) for token in tokens)
                if score <= 0:
                    continue
                results.append(
                    SkillSearchResult(
                        path=path,
                        title=_first_heading(text) or path.stem,
                        score=score,
                        snippet=_snippet(text, tokens),
                    )
                )
        return sorted(results, key=lambda item: (-item.score, str(item.path)))[:limit]


def _first_heading(text: str) -> str | None:
    for line in text.splitlines():
        if line.startswith("#"):
            return line.lstrip("#").strip()
    return None


def _snippet(text: str, tokens: list[str]) -> str:
    lines = text.splitlines()
    for line in lines:
        lower = line.lower()
        if any(token in lower for token in tokens):
            return line.strip()[:240]
    return "\n".join(lines[:3])[:240]

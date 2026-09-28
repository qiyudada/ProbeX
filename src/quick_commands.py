from __future__ import annotations

import re
from pathlib import Path

_HEADING_RE = re.compile(r"^#{1,6}\s")
_FENCE_RE = re.compile(r"^(?:```|~~~)")
_LIST_MARKER_RE = re.compile(r"^(?:[-*+]\s+|\d+[.)]\s+)")
_HTML_COMMENT_RE = re.compile(r"^<!--.*?-->\s*$")
_WHITESPACE_RE = re.compile(r"\s")


class QuickCommandError(ValueError):
    """Raised when a quick-command file cannot be loaded."""


def load_quick_commands(path: Path | None) -> dict[str, str]:
    """Load quick commands from a Markdown document or a plain key=value file.

    Markdown form (``quick-at.md``):
        ## Basic

        - csq=AT+CSQ
        - reg=AT+CREG?

    Plain form (legacy ``.txt``):
        csq=AT+CSQ
        reg=AT+CREG?

    In a Markdown file, commands are list items or lines inside a code fence; the
    line counts only when it reads as ``name=command`` with a single-token name.
    Headings, blank lines, HTML comments, prose and example shell sessions are all
    ignored, so the document can carry documentation between the commands and one
    stray line never hides the rest of the file. Markdown files that use no list
    items and no fences fall back to the plain form, which keeps a renamed
    ``quick-at.txt`` working. In any other file every non-comment line must be
    ``name=command``, so typos there are not silently dropped.
    """

    if path is None:
        return {}
    if not path.exists():
        raise QuickCommandError(
            f"Quick command file not found: {path}. "
            "Create it first, or use the provided quick-at.md example."
        )
    if not path.is_file():
        raise QuickCommandError(f"Quick command path is not a file: {path}")

    lines = path.read_text(encoding="utf-8").splitlines()
    if path.suffix.lower() == ".md":
        commands, saw_structure = _parse_markdown(lines, path)
        if not commands and not saw_structure:
            commands = _parse_plain(lines, path)
        return commands
    return _parse_plain(lines, path)


def _parse_markdown(lines: list[str], path: Path) -> tuple[dict[str, str], bool]:
    """Parse the Markdown form; also reports whether any list item or fence was seen."""

    commands: dict[str, str] = {}
    saw_structure = False
    in_fence = False
    for line_number, raw_line in enumerate(lines, start=1):
        line = raw_line.strip()
        if not line:
            continue
        if _FENCE_RE.match(line):
            in_fence = not in_fence
            saw_structure = True
            continue
        if in_fence:
            parsed = _split_inline_command(line)
            if parsed:
                commands[parsed[0]] = parsed[1]
            continue
        if _HEADING_RE.match(line) or _HTML_COMMENT_RE.match(line):
            continue
        if _LIST_MARKER_RE.match(line):
            saw_structure = True
            parsed = _split_inline_command(_LIST_MARKER_RE.sub("", line, count=1).strip())
            if parsed:
                commands[parsed[0]] = parsed[1]
        # Anything else is prose; it documents the commands instead of defining one.
    return commands, saw_structure


def _parse_plain(lines: list[str], path: Path) -> dict[str, str]:
    """Parse the legacy form: every non-comment line is a command."""

    commands: dict[str, str] = {}
    for line_number, raw_line in enumerate(lines, start=1):
        line = raw_line.strip()
        if not line or line.startswith("#"):
            continue
        name, command = _require_command(line, path, line_number)
        commands[name] = command
    return commands


def _require_command(line: str, path: Path, line_number: int) -> tuple[str, str]:
    if "=" not in line:
        raise QuickCommandError(f"Invalid quick command at {path}:{line_number}; expected name=command")
    parsed = _split_inline_command(line)
    if not parsed:
        raise QuickCommandError(f"Invalid quick command at {path}:{line_number}; empty name or command")
    return parsed


def _split_inline_command(line: str) -> tuple[str, str] | None:
    """Split a Markdown line into `name=command`, or return None when it is documentation.

    The name has to be a single token so that prose such as
    ``probex monitor --baudrate=115200`` is not mistaken for a command.
    """

    if "=" not in line:
        return None
    name, command = line.split("=", 1)
    name = name.strip()
    command = command.strip()
    if not name or not command or _WHITESPACE_RE.search(name):
        return None
    return name, command

from __future__ import annotations

import re
from dataclasses import dataclass, field
from pathlib import Path

import yaml


@dataclass
class WatchItem:
    """A single watch pattern within an observe.yaml configuration."""

    name: str
    pattern: str
    is_regex: bool = False
    context_lines: int = 5
    group: str = "default"
    severity: str = "info"

    _compiled: re.Pattern[str] | None = field(default=None, repr=False, compare=False)

    def compiled(self) -> re.Pattern[str]:
        if self._compiled is None:
            self._compiled = re.compile(self.pattern, re.IGNORECASE)
        return self._compiled

    def matches(self, text: str) -> bool:
        if self.is_regex:
            return bool(self.compiled().search(text))
        return self.pattern in text


@dataclass
class AssertionItem:
    """A single expect or absence assertion."""

    pattern: str
    is_regex: bool = False
    hint: str = ""

    _compiled: re.Pattern[str] | None = field(default=None, repr=False, compare=False)

    def compiled(self) -> re.Pattern[str]:
        if self._compiled is None:
            self._compiled = re.compile(self.pattern, re.IGNORECASE)
        return self._compiled

    def matches(self, text: str) -> bool:
        if self.is_regex:
            return bool(self.compiled().search(text))
        return self.pattern in text


@dataclass
class ObserveConfig:
    """Parsed observe.yaml configuration."""

    session: str
    port: str
    baudrate: int = 115200
    capture_duration: int = 0
    full_log: str = ""
    watch: list[WatchItem] = field(default_factory=list)
    expect: list[AssertionItem] = field(default_factory=list)
    absence: list[AssertionItem] = field(default_factory=list)
    verify_script: str = ""

    config_dir: Path = field(default_factory=Path.cwd)


def parse_observe_config(path: Path) -> ObserveConfig:
    """Load and validate an observe.yaml file.

    Returns an ObserveConfig on success.  Raises ValueError with a
    human-readable message when the file is missing, the YAML is invalid,
    or a required field is absent.
    """
    if not path.exists():
        raise ValueError(f"Config file not found: {path}")

    try:
        with open(path, encoding="utf-8") as fh:
            raw = yaml.safe_load(fh)
    except yaml.YAMLError as exc:
        raise ValueError(f"Invalid YAML in {path}: {exc}") from exc

    if not isinstance(raw, dict):
        raise ValueError("observe.yaml must be a YAML mapping at the top level")

    return _parse_dict(raw, config_dir=path.resolve().parent)


def parse_observe_dict(raw: dict, config_dir: Path | None = None) -> ObserveConfig:
    """Parse an observe spec that never lived in a file.

    An agent that has already read the module log is the natural author of the
    next round's assertions, and making it write a temp file first is friction
    with no upside.  Interface and error messages match
    :func:`parse_observe_config` exactly.
    """
    if not isinstance(raw, dict):
        raise ValueError("observe spec must be a mapping at the top level")
    return _parse_dict(raw, config_dir or Path.cwd())


def _parse_dict(raw: dict, config_dir: Path) -> ObserveConfig:
    _check_required(raw, "session")
    _check_required(raw, "port")

    watch_raw = raw.get("watch", [])
    if not isinstance(watch_raw, list):
        raise ValueError("'watch' must be a list")

    watch_items: list[WatchItem] = []
    for idx, item in enumerate(watch_raw):
        if not isinstance(item, dict):
            raise ValueError(f"watch[{idx}] must be a mapping")
        watch_items.append(_parse_watch_item(item, idx))

    expect_items = _parse_assertions(raw.get("expect", []), "expect")
    absence_items = _parse_assertions(raw.get("absence", []), "absence")

    if not watch_items and not expect_items and not absence_items:
        raise ValueError(
            "At least one of 'watch', 'expect', or 'absence' must be present"
        )

    verify_script = raw.get("verify_script", "")
    if verify_script and not isinstance(verify_script, str):
        raise ValueError("'verify_script' must be a string path")

    full_log = raw.get("full_log", "")
    if full_log and not isinstance(full_log, str):
        raise ValueError("'full_log' must be a string path")

    capture_duration = raw.get("capture_duration", 0)
    if not isinstance(capture_duration, int) or capture_duration < 0:
        raise ValueError("'capture_duration' must be a non-negative integer")

    baudrate = raw.get("baudrate", 115200)
    if not isinstance(baudrate, int) or baudrate <= 0:
        raise ValueError("'baudrate' must be a positive integer")

    return ObserveConfig(
        session=str(raw["session"]),
        port=str(raw["port"]),
        baudrate=baudrate,
        capture_duration=capture_duration,
        full_log=str(full_log),
        watch=watch_items,
        expect=expect_items,
        absence=absence_items,
        verify_script=str(verify_script),
        config_dir=config_dir,
    )


def _check_required(raw: dict, field: str) -> None:
    if field not in raw or raw[field] is None or str(raw[field]).strip() == "":
        raise ValueError(f"'{field}' is required in observe.yaml")


def _parse_watch_item(raw: dict, idx: int) -> WatchItem:
    name = raw.get("name", "")
    if not isinstance(name, str) or not name.strip():
        raise ValueError(f"watch[{idx}].name is required")
    pattern = raw.get("pattern", "")
    if not isinstance(pattern, str) or not pattern.strip():
        raise ValueError(f"watch[{idx}].pattern is required")
    context_lines = raw.get("context_lines", 5)
    if not isinstance(context_lines, int) or context_lines < 0:
        raise ValueError(f"watch[{idx}].context_lines must be a non-negative integer")
    is_regex = raw.get("is_regex", False)
    if not isinstance(is_regex, bool):
        raise ValueError(f"watch[{idx}].is_regex must be a boolean")
    group = raw.get("group", "default")
    if not isinstance(group, str):
        raise ValueError(f"watch[{idx}].group must be a string")
    severity = raw.get("severity", "info")
    if not isinstance(severity, str):
        raise ValueError(f"watch[{idx}].severity must be a string")
    item = WatchItem(
        name=str(name).strip(),
        pattern=str(pattern).strip(),
        is_regex=is_regex,
        context_lines=context_lines,
        group=str(group).strip(),
        severity=str(severity).strip(),
    )
    # Pre-compile regex to catch syntax errors early
    if item.is_regex:
        try:
            item.compiled()
        except re.error as exc:
            raise ValueError(
                f"watch[{idx}] pattern '{item.pattern}' is not a valid regex: {exc}"
            ) from exc
    return item


def _parse_assertions(raw: list, section: str) -> list[AssertionItem]:
    items: list[AssertionItem] = []
    for idx, item in enumerate(raw):
        if not isinstance(item, dict):
            raise ValueError(f"{section}[{idx}] must be a mapping")
        pattern = item.get("pattern", "")
        if not isinstance(pattern, str) or not pattern.strip():
            raise ValueError(f"{section}[{idx}].pattern is required")
        is_regex = item.get("is_regex", False)
        if not isinstance(is_regex, bool):
            raise ValueError(f"{section}[{idx}].is_regex must be a boolean")
        hint = item.get("hint", "")
        if not isinstance(hint, str):
            raise ValueError(f"{section}[{idx}].hint must be a string")
        assertion = AssertionItem(
            pattern=str(pattern).strip(),
            is_regex=is_regex,
            hint=str(hint).strip(),
        )
        if assertion.is_regex:
            try:
                assertion.compiled()
            except re.error as exc:
                raise ValueError(
                    f"{section}[{idx}] pattern '{assertion.pattern}' is not a valid regex: {exc}"
                ) from exc
        items.append(assertion)
    return items


def dry_run_summary(config: ObserveConfig) -> str:
    """Return a human-readable summary of a parsed ObserveConfig for --dry-run mode."""
    lines: list[str] = [
        "=== observe.yaml dry-run ===",
        "",
        f"Session:     {config.session}",
        f"Port:        {config.port}",
        f"Baudrate:    {config.baudrate}",
        f"Duration:    {'manual (Ctrl+C)' if config.capture_duration == 0 else f'{config.capture_duration}s'}",
        f"Full log:    {config.full_log or '(not saved)'}",
        f"Verify:      {config.verify_script or '(none)'}",
        f"Config dir:  {config.config_dir}",
        "",
        f"Watch items: {len(config.watch)}",
    ]
    for item in config.watch:
        type_label = "regex" if item.is_regex else "text"
        lines.append(
            f"  - [{item.group}] {item.name}  ({type_label}, "
            f"window=±{item.context_lines}, severity={item.severity})"
        )
        lines.append(f"    pattern: {item.pattern}")

    lines.extend(["", f"Expect assertions: {len(config.expect)}"])
    for a in config.expect:
        type_label = "regex" if a.is_regex else "text"
        lines.append(f"  - [{type_label}] {a.pattern}  ({a.hint})")

    lines.extend(["", f"Absence assertions: {len(config.absence)}"])
    for a in config.absence:
        type_label = "regex" if a.is_regex else "text"
        lines.append(f"  - [{type_label}] {a.pattern}  ({a.hint})")

    return "\n".join(lines) + "\n"

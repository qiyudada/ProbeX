"""Per-module interface layouts: which interface number does what.

This is the **last resort** in role identification, not the first. A device that names
its own interfaces (the iInterface string descriptor, read from sysfs as the
``interface`` attribute) or that uses standard class codes has already told us what it
is, and that testimony outranks any table. What is left over is the genuinely
undecidable case: a vendor-specific interface (``0xFF/0x00/0x00``) whose iInterface is
empty, where nothing on the wire says whether it is the AT port or the diagnostic port.

Why the shipped table is empty
------------------------------

Two ways to fill a table like this: copy the layouts out of vendor documentation, or
write down what a device was observed to do. Both produce a table that *looks*
authoritative while resting on something the reader cannot check, and the label it
produces would then appear in the UI as though it were read off the device -- exactly
the fabrication the rest of this package is built to avoid. A wrong "AT 口" label on
the diagnostic port costs a field engineer more than an honest "功能未知".

So nothing ships as a built-in claim. What ships is the mechanism: a user who knows
their hardware -- from the module's manual, or from having watched the ports work --
drops ``usb-compositions.json`` into ``.probeX/knowledge/`` and gets their layout
labelled everywhere the tool shows it, with their own ``source`` string carried into
every ``basis`` line that used it. See ``docs/usb-device-tree.md`` for the file format.

Layering reuses :func:`workspace_paths.resolve_corpus_file`, so a workspace file
overrides the packaged one by name, the same rule as the rest of the corpus.
"""

from __future__ import annotations

import json
from dataclasses import dataclass, field
from pathlib import Path

from src.workspace_paths import resolve_corpus_file

#: Relative path of the user-extensible table, resolved against the knowledge corpus.
COMPOSITIONS_FILE = Path("usb-compositions.json")

#: Built-in module layouts. Deliberately empty -- see the module docstring. Entries
#: added here must carry a ``source`` naming something a reader can go and check.
BUILTIN_COMPOSITIONS: dict[str, dict[str, object]] = {}


@dataclass(frozen=True)
class InterfaceComposition:
    """What one interface of a known module is for."""

    role: str
    label: str
    note: str = ""


@dataclass(frozen=True)
class ModuleComposition:
    """One ``VID:PID`` and the layout of its interfaces."""

    vid_pid: str
    name: str
    interfaces: dict[int, InterfaceComposition] = field(default_factory=dict)
    #: Where this layout came from. Every label derived from this entry repeats it,
    #: so the user can always see whether a claim came from them, a manual or a probe.
    source: str = ""


def lookup_composition(
    vid: int,
    pid: int,
    *,
    table: dict[str, ModuleComposition] | None = None,
) -> ModuleComposition | None:
    """The layout for a ``VID:PID``, or None when nothing is known about it."""

    resolved = load_compositions() if table is None else table
    return resolved.get(format_vid_pid(vid, pid))


def format_vid_pid(vid: int, pid: int) -> str:
    return f"{vid:04x}:{pid:04x}"


def load_compositions(
    *,
    builtin: dict[str, dict[str, object]] | None = None,
    override_path: Path | None = None,
) -> dict[str, ModuleComposition]:
    """Merge the built-in table with the user's, key by key.

    Both arguments exist for tests; production callers pass neither and get the
    shipped table layered under the workspace file.
    """

    merged: dict[str, ModuleComposition] = {}

    for key, entry in (BUILTIN_COMPOSITIONS if builtin is None else builtin).items():
        parsed = _parse_entry(key, entry)
        if parsed is not None:
            merged[parsed.vid_pid] = parsed

    path = override_path if override_path is not None else resolve_corpus_file(COMPOSITIONS_FILE)
    if path is not None and path.is_file():
        for key, entry in _read_override_file(path).items():
            parsed = _parse_entry(key, entry)
            if parsed is not None:
                merged[parsed.vid_pid] = parsed

    return merged


def _read_override_file(path: Path) -> dict[str, object]:
    """Read the user's table, returning nothing at all if it will not parse.

    A malformed override must not take down a device-tree listing -- the tree is still
    correct without it, and reporting the parse failure is the caller's job, not this
    function's.
    """

    try:
        raw = json.loads(path.read_text(encoding="utf-8"))
    except (OSError, ValueError):
        return {}
    if not isinstance(raw, dict):
        return {}
    # The whole file may be wrapped in one "modules" key, which reads more clearly in a
    # file a user is expected to hand-edit.
    nested = raw.get("modules")
    if isinstance(nested, dict):
        return nested
    return raw


def _parse_entry(key: str, entry: object) -> ModuleComposition | None:
    vid_pid = _normalise_vid_pid(key)
    if vid_pid is None or not isinstance(entry, dict):
        return None

    name = str(entry.get("name", "")).strip() or vid_pid
    source = str(entry.get("source", "")).strip()

    # Accept both the documented shape (interfaces under their own key) and the
    # shorthand where the interface numbers sit at the top level, since a hand-written
    # file is easier to get wrong than to get right.
    raw_interfaces = entry.get("interfaces")
    if not isinstance(raw_interfaces, dict):
        raw_interfaces = {
            name_key: value
            for name_key, value in entry.items()
            if isinstance(value, dict) and _interface_number(name_key) is not None
        }

    interfaces: dict[int, InterfaceComposition] = {}
    for number_key, value in raw_interfaces.items():
        number = _interface_number(number_key)
        if number is None or not isinstance(value, dict):
            continue
        role = str(value.get("role", "")).strip()
        if not role:
            continue
        interfaces[number] = InterfaceComposition(
            role=role,
            label=str(value.get("label", "")).strip() or role,
            note=str(value.get("note", "")).strip(),
        )

    if not interfaces:
        return None
    return ModuleComposition(vid_pid=vid_pid, name=name, interfaces=interfaces, source=source)


def _interface_number(key: object) -> int | None:
    if isinstance(key, int):
        return key
    text = str(key).strip()
    if not text.isdigit():
        return None
    return int(text)


def _normalise_vid_pid(key: str) -> str | None:
    """Accept ``2c7c:6005``, ``0x2c7c:0x6005``, ``2C7C:6005`` or ``2c7c-6005``."""

    text = str(key).strip().lower().replace("0x", "").replace("-", ":")
    parts = text.split(":")
    if len(parts) != 2:
        return None
    try:
        vid = int(parts[0], 16)
        pid = int(parts[1], 16)
    except ValueError:
        return None
    if not (0 <= vid <= 0xFFFF and 0 <= pid <= 0xFFFF):
        return None
    return format_vid_pid(vid, pid)

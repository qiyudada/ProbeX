"""The user-extensible per-module interface table.

Nothing ships in the built-in table on purpose -- see the module docstring -- so these
test the mechanism: what a hand-written file is allowed to look like, and how it layers.
"""

from __future__ import annotations

import json
from pathlib import Path

from src.usb import compositions as c


def write_table(path: Path, payload: object) -> Path:
    path.write_text(json.dumps(payload, ensure_ascii=False), encoding="utf-8")
    return path


def test_the_shipped_table_makes_no_unverifiable_claims() -> None:
    assert c.BUILTIN_COMPOSITIONS == {}


def test_lookup_returns_none_for_an_unknown_device() -> None:
    assert c.lookup_composition(0x1234, 0x5678, table={}) is None


def test_documented_file_shape(tmp_path: Path) -> None:
    path = write_table(tmp_path / "usb-compositions.json", {
        "2c7c:6005": {
            "name": "Quectel EC200A",
            "source": "模块手册 3.2 节",
            "interfaces": {
                "3": {"role": "diag", "label": "诊断口（DM）", "note": "ttyUSB2"},
                "4": {"role": "at", "label": "AT 命令口"},
            },
        }
    })

    table = c.load_compositions(override_path=path)
    module = table["2c7c:6005"]

    assert module.name == "Quectel EC200A"
    assert module.source == "模块手册 3.2 节"
    assert module.interfaces[3] == c.InterfaceComposition("diag", "诊断口（DM）", "ttyUSB2")
    assert module.interfaces[4].label == "AT 命令口"


def test_shorthand_shape_with_interface_numbers_at_the_top_level(tmp_path: Path) -> None:
    """A hand-edited file is easier to get right without the extra nesting."""

    path = write_table(tmp_path / "usb-compositions.json", {
        "2c7c:6005": {
            "0": {"role": "data"},
            "3": {"role": "diag"},
        }
    })

    module = c.load_compositions(override_path=path)["2c7c:6005"]

    assert module.interfaces[0].role == "data"
    assert module.interfaces[3].role == "diag"
    # With no label given, the role name stands in rather than leaving it blank.
    assert module.interfaces[3].label == "diag"


def test_a_modules_wrapper_key_is_accepted(tmp_path: Path) -> None:
    path = write_table(tmp_path / "usb-compositions.json", {
        "modules": {"2c7c:6005": {"3": {"role": "diag"}}}
    })

    assert "2c7c:6005" in c.load_compositions(override_path=path)


def test_the_workspace_file_overrides_the_builtin_entry_key_by_key(tmp_path: Path) -> None:
    builtin = {
        "2c7c:6005": {"name": "builtin name", "3": {"role": "diag"}},
        "1a86:55d4": {"name": "kept", "0": {"role": "at"}},
    }
    path = write_table(tmp_path / "usb-compositions.json", {
        "2c7c:6005": {"name": "user name", "3": {"role": "at"}},
    })

    table = c.load_compositions(builtin=builtin, override_path=path)

    assert table["2c7c:6005"].name == "user name"
    assert table["2c7c:6005"].interfaces[3].role == "at"
    assert table["1a86:55d4"].name == "kept"


def test_vid_pid_keys_are_accepted_in_several_spellings(tmp_path: Path) -> None:
    path = write_table(tmp_path / "usb-compositions.json", {
        "0x2C7C:0x6005": {"3": {"role": "diag"}},
        "1A86-55D4": {"0": {"role": "at"}},
    })

    table = c.load_compositions(override_path=path)

    assert "2c7c:6005" in table
    assert "1a86:55d4" in table


def test_a_malformed_file_yields_an_empty_table_instead_of_raising(tmp_path: Path) -> None:
    broken = tmp_path / "usb-compositions.json"
    broken.write_text("{ this is not json", encoding="utf-8")

    assert c.load_compositions(override_path=broken) == {}


def test_a_json_array_at_the_top_level_is_ignored(tmp_path: Path) -> None:
    path = write_table(tmp_path / "usb-compositions.json", [{"2c7c:6005": {}}])

    assert c.load_compositions(override_path=path) == {}


def test_entries_that_say_nothing_useful_are_dropped(tmp_path: Path) -> None:
    path = write_table(tmp_path / "usb-compositions.json", {
        "2c7c:6005": {"name": "no interfaces here"},
        "1a86:55d4": {"0": {"label": "no role given"}},
        "067b:23a3": "not even an object",
        "nonsense-key": {"0": {"role": "at"}},
    })

    assert c.load_compositions(override_path=path) == {}


def test_a_missing_file_is_not_an_error(tmp_path: Path) -> None:
    assert c.load_compositions(override_path=tmp_path / "nope.json") == {}


def test_format_vid_pid_is_lowercase_and_zero_padded() -> None:
    assert c.format_vid_pid(0x2C7C, 0x6005) == "2c7c:6005"
    assert c.format_vid_pid(0x1, 0x2) == "0001:0002"

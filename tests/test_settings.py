"""Tests for the settings module (.env config management)."""

from __future__ import annotations

from pathlib import Path

import pytest

from src.settings import (
    SETTING_META,
    AppSettings,
    _parse_env_value,
    _format_env_value,
    load_env_file,
    write_env_file,
    find_env_path,
)


# ---------------------------------------------------------------------------
# .env file parsing / writing
# ---------------------------------------------------------------------------


def test_load_env_file_returns_empty_dict_when_missing(tmp_path: Path) -> None:
    env = tmp_path / ".env"
    assert load_env_file(env) == {}


def test_load_env_file_parses_key_value_pairs(tmp_path: Path) -> None:
    env = tmp_path / ".env"
    env.write_text("SERIAL_DEFAULT_BAUDRATE=921600\nLOG_DIR=custom_logs\n", encoding="utf-8")
    raw = load_env_file(env)
    assert raw == {"SERIAL_DEFAULT_BAUDRATE": "921600", "LOG_DIR": "custom_logs"}


def test_load_env_file_skips_comments_and_blanks(tmp_path: Path) -> None:
    env = tmp_path / ".env"
    env.write_text(
        "# This is a comment\n\nSERIAL_DEFAULT_BAUDRATE=115200\n# Another comment\n\n",
        encoding="utf-8",
    )
    raw = load_env_file(env)
    assert raw == {"SERIAL_DEFAULT_BAUDRATE": "115200"}


def test_load_env_file_trims_whitespace(tmp_path: Path) -> None:
    env = tmp_path / ".env"
    env.write_text("  SERIAL_DEFAULT_PORT = COM10  \n", encoding="utf-8")
    raw = load_env_file(env)
    assert raw == {"SERIAL_DEFAULT_PORT": "COM10"}


def test_load_env_file_handles_quoted_values(tmp_path: Path) -> None:
    env = tmp_path / ".env"
    env.write_text('SERIAL_DEFAULT_PORT="COM3"\n', encoding="utf-8")
    raw = load_env_file(env)
    assert raw == {"SERIAL_DEFAULT_PORT": '"COM3"'}


def test_write_env_file_creates_new_file(tmp_path: Path) -> None:
    env = tmp_path / ".env"
    write_env_file(env, {"SERIAL_DEFAULT_BAUDRATE": 921600, "SHOW_TX": True})
    content = env.read_text(encoding="utf-8")
    assert "SERIAL_DEFAULT_BAUDRATE=921600" in content
    assert "SHOW_TX=true" in content


def test_write_env_file_updates_existing_key(tmp_path: Path) -> None:
    env = tmp_path / ".env"
    env.write_text("SERIAL_DEFAULT_BAUDRATE=115200\nLOG_DIR=logs\n", encoding="utf-8")
    write_env_file(env, {"SERIAL_DEFAULT_BAUDRATE": 921600})
    content = env.read_text(encoding="utf-8")
    assert "SERIAL_DEFAULT_BAUDRATE=921600" in content
    assert "LOG_DIR=logs" in content  # unknown key preserved


def test_write_env_file_appends_new_keys(tmp_path: Path) -> None:
    env = tmp_path / ".env"
    env.write_text("SERIAL_DEFAULT_BAUDRATE=115200\n", encoding="utf-8")
    write_env_file(env, {"SHOW_TX": True})
    content = env.read_text(encoding="utf-8")
    assert "SERIAL_DEFAULT_BAUDRATE=115200" in content
    assert "SHOW_TX=true" in content


# ---------------------------------------------------------------------------
# _parse_env_value / _format_env_value
# ---------------------------------------------------------------------------


def test_parse_env_value_bool_true() -> None:
    for val in ("true", "True", "TRUE", "1", "yes", "Yes", "on"):
        assert _parse_env_value(val, bool) is True


def test_parse_env_value_bool_false() -> None:
    for val in ("false", "False", "FALSE", "0", "no", "off"):
        assert _parse_env_value(val, bool) is False


def test_parse_env_value_int() -> None:
    assert _parse_env_value("115200", int) == 115200
    assert _parse_env_value("0", int) == 0


def test_parse_env_value_float() -> None:
    assert _parse_env_value("1.5", float) == 1.5
    assert _parse_env_value("0.2", float) == 0.2


def test_parse_env_value_str() -> None:
    assert _parse_env_value("COM3", str) == "COM3"
    assert _parse_env_value("/dev/ttyUSB0", str) == "/dev/ttyUSB0"


def test_parse_env_value_strips_quotes() -> None:
    assert _parse_env_value('"COM3"', str) == "COM3"
    assert _parse_env_value("'COM3'", str) == "COM3"


def test_format_env_value_bool() -> None:
    assert _format_env_value(True) == "true"
    assert _format_env_value(False) == "false"


def test_format_env_value_numeric() -> None:
    assert _format_env_value(115200) == "115200"
    assert _format_env_value(1.5) == "1.5"


# ---------------------------------------------------------------------------
# AppSettings
# ---------------------------------------------------------------------------


def test_appsettings_load_returns_defaults_for_missing_file(tmp_path: Path) -> None:
    env = tmp_path / ".env"
    settings = AppSettings.load(env)
    assert settings.get("SERIAL_DEFAULT_BAUDRATE", int) == 115200
    assert settings.get("SHOW_TX", bool) is False


def test_appsettings_load_reads_from_file(tmp_path: Path) -> None:
    env = tmp_path / ".env"
    env.write_text("SERIAL_DEFAULT_BAUDRATE=921600\nSHOW_TX=true\n", encoding="utf-8")
    settings = AppSettings.load(env)
    assert settings.get("SERIAL_DEFAULT_BAUDRATE", int) == 921600
    assert settings.get("SHOW_TX", bool) is True


def test_appsettings_get_returns_default_when_not_in_file(tmp_path: Path) -> None:
    env = tmp_path / ".env"
    env.write_text("SERIAL_DEFAULT_BAUDRATE=921600\n", encoding="utf-8")
    settings = AppSettings.load(env)
    # SHOW_TX not in file, should return default
    assert settings.get("SHOW_TX", bool) is False


def test_appsettings_get_raises_on_unknown_key(tmp_path: Path) -> None:
    settings = AppSettings.load(tmp_path / ".env")
    with pytest.raises(KeyError):
        settings.get("UNKNOWN_KEY", str)  # type: ignore[arg-type]


def test_appsettings_get_raises_on_type_mismatch(tmp_path: Path) -> None:
    settings = AppSettings.load(tmp_path / ".env")
    with pytest.raises(TypeError):
        settings.get("SERIAL_DEFAULT_BAUDRATE", str)  # type: ignore[arg-type]


def test_appsettings_typed_getters(tmp_path: Path) -> None:
    env = tmp_path / ".env"
    env.write_text(
        "SERIAL_DEFAULT_BAUDRATE=921600\nSERIAL_DEFAULT_TIMEOUT=0.5\nSHOW_TX=true\n",
        encoding="utf-8",
    )
    settings = AppSettings.load(env)
    assert settings.get_int("SERIAL_DEFAULT_BAUDRATE") == 921600
    assert settings.get_float("SERIAL_DEFAULT_TIMEOUT") == 0.5
    assert settings.get_bool("SHOW_TX") is True
    assert settings.get_str("SERIAL_DEFAULT_PORT") == ""


def test_appsettings_set_updates_and_persists(tmp_path: Path) -> None:
    env = tmp_path / ".env"
    settings = AppSettings.load(env)
    assert settings.get_int("SERIAL_DEFAULT_BAUDRATE") == 115200

    settings.set("SERIAL_DEFAULT_BAUDRATE", 921600)

    # Verify in-memory
    assert settings.get_int("SERIAL_DEFAULT_BAUDRATE") == 921600
    # Verify persisted
    raw = env.read_text(encoding="utf-8")
    assert "SERIAL_DEFAULT_BAUDRATE=921600" in raw


def test_appsettings_set_raises_on_unknown_key(tmp_path: Path) -> None:
    settings = AppSettings.load(tmp_path / ".env")
    with pytest.raises(KeyError):
        settings.set("UNKNOWN_KEY", "value")  # type: ignore[arg-type]


def test_appsettings_set_raises_on_type_mismatch(tmp_path: Path) -> None:
    settings = AppSettings.load(tmp_path / ".env")
    with pytest.raises(TypeError):
        settings.set("SERIAL_DEFAULT_BAUDRATE", "not_an_int")  # type: ignore[arg-type]


def test_appsettings_set_many(tmp_path: Path) -> None:
    env = tmp_path / ".env"
    settings = AppSettings.load(env)
    settings.set_many({"SERIAL_DEFAULT_BAUDRATE": 921600, "SHOW_TX": True})

    assert settings.get_int("SERIAL_DEFAULT_BAUDRATE") == 921600
    assert settings.get_bool("SHOW_TX") is True
    content = env.read_text(encoding="utf-8")
    assert "SERIAL_DEFAULT_BAUDRATE=921600" in content
    assert "SHOW_TX=true" in content


def test_appsettings_all_returns_all_keys(tmp_path: Path) -> None:
    env = tmp_path / ".env"
    env.write_text("SERIAL_DEFAULT_BAUDRATE=921600\nSHOW_TX=true\n", encoding="utf-8")
    settings = AppSettings.load(env)
    all_vals = settings.all()

    assert all_vals["SERIAL_DEFAULT_BAUDRATE"] == 921600
    assert all_vals["SHOW_TX"] is True
    # Keys not in .env should still appear with defaults
    assert all_vals["COLOR_COMMANDS"] is True
    # Empty means "unset": the CLI then falls back to the workspace output/logs.
    assert all_vals["LOG_DIR"] == ""

    # All SETTING_META keys are present
    for key in SETTING_META:
        assert key in all_vals, f"Missing key: {key}"


def test_appsettings_describe_returns_description(tmp_path: Path) -> None:
    settings = AppSettings.load(tmp_path / ".env")
    desc = settings.describe("SERIAL_DEFAULT_BAUDRATE")
    assert isinstance(desc, str)
    assert len(desc) > 0


def test_to_serial_config_kwargs(tmp_path: Path) -> None:
    env = tmp_path / ".env"
    env.write_text(
        "SERIAL_DEFAULT_PORT=COM3\nSERIAL_DEFAULT_BAUDRATE=921600\nSERIAL_DEFAULT_DTR=true\n",
        encoding="utf-8",
    )
    settings = AppSettings.load(env)
    kwargs = settings.to_serial_config_kwargs()

    assert kwargs["port"] == "COM3"
    assert kwargs["baudrate"] == 921600
    assert kwargs["dtr"] is True
    assert "stopbits" in kwargs  # default
    assert "rtscts" in kwargs  # default


# ---------------------------------------------------------------------------
# find_env_path
# ---------------------------------------------------------------------------


def test_find_env_path_returns_hint_path(tmp_path: Path) -> None:
    result = find_env_path(tmp_path / ".env")
    assert result == tmp_path / ".env"


def test_find_env_path_resolves_directory(tmp_path: Path) -> None:
    result = find_env_path(tmp_path)
    assert result == tmp_path / ".env"


def test_find_env_path_returns_cwd_when_no_env(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.chdir(tmp_path)
    result = find_env_path()
    assert result == tmp_path / ".env"
    assert not result.exists()


# ---------------------------------------------------------------------------
# SETTING_META completeness
# ---------------------------------------------------------------------------


def test_setting_meta_has_expected_keys() -> None:
    assert "SERIAL_DEFAULT_BAUDRATE" in SETTING_META
    assert "SERIAL_DEFAULT_PORT" in SETTING_META
    assert "LOG_DIR" in SETTING_META
    assert "LOG_ENABLED" in SETTING_META
    assert "SHOW_TX" in SETTING_META
    assert "COLOR_COMMANDS" in SETTING_META
    assert "LOCAL_ECHO" in SETTING_META
    assert "RAW_INPUT" in SETTING_META


def test_setting_meta_values_have_correct_structure() -> None:
    for key, (typ, default, desc) in SETTING_META.items():
        assert isinstance(key, str), f"{key}: key not str"
        assert isinstance(typ, type), f"{key}: type not a type"
        assert isinstance(desc, str) and len(desc) > 0, f"{key}: invalid description"
        assert isinstance(default, typ) or default == "", (
            f"{key}: default {default!r} does not match type {typ.__name__}"
        )


def test_log_enabled_default_is_true(tmp_path: Path) -> None:
    settings = AppSettings.load(tmp_path / ".env")
    assert settings.get_bool("LOG_ENABLED") is True


def test_log_enabled_can_be_disabled(tmp_path: Path) -> None:
    env = tmp_path / ".env"
    env.write_text("LOG_ENABLED=false\n", encoding="utf-8")
    settings = AppSettings.load(env)
    assert settings.get_bool("LOG_ENABLED") is False


def test_log_enabled_persists(tmp_path: Path) -> None:
    env = tmp_path / ".env"
    settings = AppSettings.load(env)
    settings.set("LOG_ENABLED", False)
    assert settings.get_bool("LOG_ENABLED") is False
    content = env.read_text(encoding="utf-8")
    assert "LOG_ENABLED=false" in content

"""Centralized settings management via .env file.

Provides a single source of truth for tool configuration:
- Reads/writes a ``.env`` file at the project root.
- Every CLI default can be overridden via the environment file.
- Exposes typed properties for each setting.
"""

from __future__ import annotations

import re
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any


# ---------------------------------------------------------------------------
# Setting key definitions – name → (type, default, description)
# ---------------------------------------------------------------------------

SETTING_META: dict[str, tuple[type, object, str]] = {
    # Serial defaults
    "SERIAL_DEFAULT_PORT": (str, "", "Default serial port (e.g. COM3 or /dev/ttyUSB0)"),
    "SERIAL_DEFAULT_BAUDRATE": (int, 115200, "Default baud rate"),
    "SERIAL_DEFAULT_BYTESIZE": (int, 8, "Default data bits (5/6/7/8)"),
    "SERIAL_DEFAULT_PARITY": (str, "N", "Default parity (N/E/O/M/S)"),
    "SERIAL_DEFAULT_STOPBITS": (float, 1.0, "Default stop bits (1/1.5/2)"),
    "SERIAL_DEFAULT_TIMEOUT": (float, 0.2, "Default read timeout in seconds"),
    "SERIAL_DEFAULT_LINE_ENDING": (str, "crlf", "Default line ending (none/cr/lf/crlf)"),
    "SERIAL_DEFAULT_XONXOFF": (bool, False, "Enable software flow control by default"),
    "SERIAL_DEFAULT_RTSCTS": (bool, False, "Enable RTS/CTS flow control by default"),
    "SERIAL_DEFAULT_DSRDTR": (bool, False, "Enable DSR/DTR flow control by default"),
    "SERIAL_DEFAULT_DTR": (bool, False, "Default DTR line state after open"),
    "SERIAL_DEFAULT_RTS": (bool, False, "Default RTS line state after open"),
    # Logging
    "LOG_DIR": (str, "", "Default log directory (empty = output/logs in the project workspace)"),
    "LOG_MAX_BYTES": (int, 0, "Rotate log after N bytes (0 = no rotation)"),
    "LOG_ENABLED": (bool, True, "Enable/disable session log file generation"),
    # Display
    "DISPLAY_TIMESTAMP": (bool, False, "Show timestamps in terminal RX output"),
    "SHOW_TX": (bool, False, "Print [TX] records after sending"),
    "COLOR_COMMANDS": (bool, True, "Highlight common Linux commands in RX output"),
    "LOCAL_ECHO": (bool, True, "Show typed/sent TX text in monitor terminal"),
    "RAW_INPUT": (bool, False, "Send every key immediately instead of waiting for Enter"),
    # AI
    "AI_API_KEY": (str, "", "AI service API key for AI-powered features"),
}

# Keys that map to serial.SerialConfig fields
SERIAL_CONFIG_KEYS: dict[str, str] = {
    "SERIAL_DEFAULT_PORT": "port",
    "SERIAL_DEFAULT_BAUDRATE": "baudrate",
    "SERIAL_DEFAULT_BYTESIZE": "bytesize",
    "SERIAL_DEFAULT_PARITY": "parity",
    "SERIAL_DEFAULT_STOPBITS": "stopbits",
    "SERIAL_DEFAULT_TIMEOUT": "timeout",
    "SERIAL_DEFAULT_XONXOFF": "xonxoff",
    "SERIAL_DEFAULT_RTSCTS": "rtscts",
    "SERIAL_DEFAULT_DSRDTR": "dsrdtr",
    "SERIAL_DEFAULT_DTR": "dtr",
    "SERIAL_DEFAULT_RTS": "rts",
}


# ---------------------------------------------------------------------------
# .env file parser / writer
# ---------------------------------------------------------------------------

_ENV_LINE_RE = re.compile(r"^\s*(?P<key>[A-Z][A-Z0-9_]+)\s*=\s*(?P<value>.*?)\s*$")
_BOOL_TRUE = {"1", "true", "yes", "on"}
_BOOL_FALSE = {"0", "false", "no", "off"}


def _parse_env_value(text: str, target_type: type) -> object:
    """Convert a raw .env string to the target Python type."""
    text = text.strip().strip("\"'")
    if target_type is bool:
        if text.lower() in _BOOL_TRUE:
            return True
        if text.lower() in _BOOL_FALSE:
            return False
        msg = f"Cannot parse boolean from '{text}'"
        raise ValueError(msg)
    if target_type is int:
        return int(text)
    if target_type is float:
        return float(text)
    return text


def _format_env_value(value: object) -> str:
    """Format a Python value for writing into .env."""
    if isinstance(value, bool):
        return "true" if value else "false"
    return str(value)


def load_env_file(path: Path) -> dict[str, str]:
    """Load a .env file and return a key→raw-value dict."""
    if not path.exists():
        return {}
    raw: dict[str, str] = {}
    for line in path.read_text(encoding="utf-8").splitlines():
        m = _ENV_LINE_RE.match(line)
        if m:
            raw[m.group("key")] = m.group("value").strip()
    return raw


def write_env_file(path: Path, overrides: dict[str, object]) -> None:
    """Write (or update) a .env file preserving unknown keys and comments."""
    existing_lines: list[str] = []
    if path.exists():
        existing_lines = path.read_text(encoding="utf-8").splitlines()
    known_keys = set(overrides)

    new_lines: list[str] = []
    written_keys: set[str] = set()

    for line in existing_lines:
        m = _ENV_LINE_RE.match(line)
        if m and m.group("key") in known_keys:
            key = m.group("key")
            new_lines.append(f"{key}={_format_env_value(overrides[key])}")
            written_keys.add(key)
        else:
            new_lines.append(line)

    for key in overrides:
        if key not in written_keys:
            new_lines.append(f"{key}={_format_env_value(overrides[key])}")
            written_keys.add(key)

    path.write_text("\n".join(new_lines) + "\n", encoding="utf-8")


# ---------------------------------------------------------------------------
# Settings class
# ---------------------------------------------------------------------------


@dataclass
class AppSettings:
    """Application settings backed by a ``.env`` file.

    Usage::

        settings = AppSettings.load(Path(".env"))
        port = settings.get("SERIAL_DEFAULT_PORT", str)
        baud = settings.get_int("SERIAL_DEFAULT_BAUDRATE")
    """

    env_path: Path
    _raw: dict[str, str] = field(default_factory=dict)

    # ------------------------------------------------------------------ load

    @classmethod
    def load(cls, env_path: Path | str | None = None) -> AppSettings:
        """Load settings from ``.env`` at *env_path* (default: project root).

        Searches upward from CWD for a ``.env`` file if *env_path* is ``None``.
        """
        resolved: Path | None = None

        if env_path is not None:
            resolved = Path(env_path)
        else:
            resolved = _discover_env()

        if resolved is None:
            resolved = Path.cwd() / ".env"

        raw = load_env_file(resolved)
        return cls(env_path=resolved, _raw=raw)

    # ------------------------------------------------------------------ getters

    def get(self, key: str, target_type: type) -> object:
        """Return the typed value for *key*, falling back to the built-in default."""
        meta = SETTING_META.get(key)
        if meta is None:
            msg = f"Unknown setting key: {key}"
            raise KeyError(msg)
        default_type, default_value, _ = meta
        if target_type is not default_type:
            msg = f"Type mismatch for {key}: expected {default_type.__name__}, got {target_type.__name__}"
            raise TypeError(msg)
        raw = self._raw.get(key)
        if raw is None:
            return default_value
        return _parse_env_value(raw, target_type)

    def get_str(self, key: str) -> str:
        val = self.get(key, str)
        assert isinstance(val, str)
        return val

    def get_int(self, key: str) -> int:
        val = self.get(key, int)
        assert isinstance(val, int)
        return val

    def get_float(self, key: str) -> float:
        val = self.get(key, float)
        assert isinstance(val, float)
        return val

    def get_bool(self, key: str) -> bool:
        val = self.get(key, bool)
        assert isinstance(val, bool)
        return val

    # ------------------------------------------------------------------ serial config helper

    def to_serial_config_kwargs(self) -> dict[str, Any]:
        """Build a keyword-argument dict suitable for ``SerialConfig(...)``.

        Only keys listed in ``SERIAL_CONFIG_KEYS`` are included.
        """
        kwargs: dict[str, Any] = {}
        for env_key, config_field in SERIAL_CONFIG_KEYS.items():
            meta = SETTING_META[env_key]
            val = self.get(env_key, meta[0])
            if config_field == "port" and not val:
                continue  # skip empty port
            kwargs[config_field] = val
        return kwargs

    # ------------------------------------------------------------------ mutation

    def set(self, key: str, value: object) -> None:
        """Update *key* with *value* in memory and persist to ``.env``."""
        meta = SETTING_META.get(key)
        if meta is None:
            msg = f"Unknown setting key: {key}"
            raise KeyError(msg)
        expected_type, _, _ = meta
        if not isinstance(value, expected_type):
            msg = f"Invalid type for {key}: expected {expected_type.__name__}, got {type(value).__name__}"
            raise TypeError(msg)
        self._raw[key] = _format_env_value(value)
        write_env_file(self.env_path, {key: value})

    def set_many(self, pairs: dict[str, object]) -> None:
        """Update multiple settings at once and persist."""
        for key, value in pairs.items():
            meta = SETTING_META.get(key)
            if meta is None:
                msg = f"Unknown setting key: {key}"
                raise KeyError(msg)
            expected_type, _, _ = meta
            if not isinstance(value, expected_type):
                msg = f"Invalid type for {key}: expected {expected_type.__name__}, got {type(value).__name__}"
                raise TypeError(msg)
            self._raw[key] = _format_env_value(value)
        write_env_file(self.env_path, dict(pairs))

    # ------------------------------------------------------------------ listing

    def all(self) -> dict[str, object]:
        """Return all settings as a flat key→typed-value dict."""
        result: dict[str, object] = {}
        for key, (typ, default, _) in SETTING_META.items():
            result[key] = self.get(key, typ)
        return result

    def describe(self, key: str) -> str:
        """Return the human-readable description for *key*."""
        meta = SETTING_META.get(key)
        if meta is None:
            msg = f"Unknown setting key: {key}"
            raise KeyError(msg)
        _, _, desc = meta
        return desc


# ---------------------------------------------------------------------------
# Helpers
# ---------------------------------------------------------------------------


def _discover_env() -> Path | None:
    """Walk up from CWD looking for a ``.env`` file (max 5 levels)."""
    cwd = Path.cwd().resolve()
    for parent in [cwd, *cwd.parents]:
        candidate = parent / ".env"
        if candidate.exists():
            return candidate
        if len(parent.parents) > 5:
            break
    return None


def find_env_path(hint: Path | str | None = None) -> Path:
    """Return the resolved path for a ``.env`` file.

    If *hint* is given, it is treated as the directory or file path.
    Otherwise searches upward from CWD.
    """
    if hint is not None:
        p = Path(hint)
        if p.is_dir():
            return p / ".env"
        return p
    found = _discover_env()
    return found or (Path.cwd() / ".env")

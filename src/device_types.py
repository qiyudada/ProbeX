"""USB VID/PID → friendly device name mapping for serial port identification."""

from __future__ import annotations

import json
import os
from functools import lru_cache

# ---------------------------------------------------------------------------
# Built-in VID/PID mappings
# ---------------------------------------------------------------------------

_QUECTEL_MODULES: dict[str, str] = {
    "0x2C7C:0x0125": "Quectel EC20/EC25/EG25-G",
    "0x2C7C:0x0121": "Quectel EC21",
    "0x2C7C:0x0296": "Quectel BG96",
    "0x2C7C:0x0435": "Quectel EC25-AF",
    "0x2C7C:0x0512": "Quectel EG12/EP06",
    "0x2C7C:0x0620": "Quectel EG91",
    "0x2C7C:0x0700": "Quectel BG95-M3",
    "0x2C7C:0x0800": "Quectel RM500Q-GL / BG95",
    "0x2C7C:0x0801": "Quectel RM520N-GL",
    "0x2C7C:0x0900": "Quectel RM502Q-AE",
    "0x2C7C:0x6001": "Quectel EC200A",
    "0x2C7C:0x6004": "Quectel EG060W-EAAA",
    "0x2C7C:0x6005": "Quectel EC200A series (PID 6005)",
    "0x2C7C:0x600C": "Quectel RG220AB-EU (PID 600C)",
    "0x2C7C:0x0306": "Quectel EM06",
    "0x2C7C:0x030b": "Quectel EM12",
    "0x2C7C:0x0316": "Quectel EM160R-GL",
    "0x2C7C:0x0802": "Quectel RM521F",
    "0x2C7C:0x9215": "Quectel EC20 (R2.1)",
}

_USB_UART_BRIDGES: dict[str, str] = {
    "0x10C4:0xEA60": "Silicon Labs CP210x UART Bridge",
    "0x10C4:0xEA70": "Silicon Labs CP2105 UART Bridge",
    "0x10C4:0xEA71": "Silicon Labs CP2108 UART Bridge",
    "0x0403:0x6001": "FTDI FT232 UART Bridge",
    "0x0403:0x6010": "FTDI FT2232 UART Bridge",
    "0x0403:0x6011": "FTDI FT4232 UART Bridge",
    "0x0403:0x6014": "FTDI FT232H UART Bridge",
    "0x1A86:0x7523": "WCH CH340 UART Bridge",
    "0x1A86:0x5523": "WCH CH341 UART Bridge",
    "0x1A86:0x55D3": "WCH CH343 UART Bridge",
    "0x067B:0x2303": "Prolific PL2303 UART Bridge",
    "0x067B:0x23A3": "Prolific PL2303TA UART Bridge",
    "0x067B:0x23C3": "Prolific PL2303RA UART Bridge",
    "0x2E8A:0x0005": "Raspberry Pi Pico UART Bridge",
    "0x2341:0x0043": "Arduino Uno (ATmega16U2)",
    "0x2341:0x0001": "Arduino Mega 2560",
}


def _build_builtin_map() -> dict[str, str]:
    """Merge both built-in mapping tables into a single lookup dict."""
    merged: dict[str, str] = {}
    merged.update(_USB_UART_BRIDGES)
    merged.update(_QUECTEL_MODULES)
    return merged


_BUILTIN_MAP = _build_builtin_map()


# ---------------------------------------------------------------------------
# External user mapping (serial-device-map.json)
# ---------------------------------------------------------------------------

def _try_find_project_root() -> str | None:
    """Heuristic: walk up from CWD looking for a serial-device-map.json file."""
    cwd = os.getcwd()
    for _ in range(10):
        if os.path.isfile(os.path.join(cwd, "serial-device-map.json")):
            return cwd
        parent = os.path.dirname(cwd)
        if parent == cwd:
            break
        cwd = parent
    return None


@lru_cache(maxsize=1)
def _load_external_map() -> dict[str, str]:
    """Load user-defined VID/PID mappings from ``serial-device-map.json``.

    Expected JSON format:

    .. code-block:: json

       {
         "0x2C7C:0x0125": "My Custom Device Name",
         "0x1234:0x5678": "Another Device"
       }

    Errors are silently ignored; the built-in map remains as fallback.
    """
    root = _try_find_project_root()
    if root is None:
        return {}
    map_path = os.path.join(root, "serial-device-map.json")
    try:
        with open(map_path, "r", encoding="utf-8") as fh:
            data = json.load(fh)
        if not isinstance(data, dict):
            return {}
        return {
            str(k).strip(): str(v).strip()
            for k, v in data.items()
            if isinstance(k, str) and isinstance(v, str) and k.strip() and v.strip()
        }
    except (OSError, json.JSONDecodeError):
        return {}


def lookup_device_name(vid: str, pid: str) -> str:
    """Return a friendly device name for the given VID:PID pair, or ``""``.

    Lookup priority:
    1. External ``serial-device-map.json`` (user override)
    2. Built-in mapping table
    3. ``""`` (unknown device)
    """
    # Normalize to uppercase hex digits but keep "0x" prefix lowercase
    def _norm(s: str) -> str:
        s = s.strip().lower()
        if s.startswith("0x"):
            s = "0x" + s[2:].upper()
        else:
            s = s.upper()
        return s
    key = f"{_norm(vid)}:{_norm(pid)}"
    external = _load_external_map().get(key)
    if external:
        return external
    return _BUILTIN_MAP.get(key, "")


def reload_external_map() -> None:
    """Clear the cached external mapping so it's re-read on next lookup."""
    _load_external_map.cache_clear()

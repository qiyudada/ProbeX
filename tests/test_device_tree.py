"""Tests for USB device tree port discovery and device identification."""

import pytest

from src.serial_engine import (
    _lookup_windows_usb_module_name,
    _parse_usb_instance_location,
    _parse_usb_location,
    _parse_windows_location_information,
    _port_info,
)
from src.device_types import lookup_device_name, reload_external_map
from src.cli import _build_device_tree_groups


# ---------------------------------------------------------------------------
# _parse_usb_location tests
# ---------------------------------------------------------------------------

@pytest.mark.parametrize("location,expected", [
    ("Port_#0001.Hub_#0003", "Hub_#3 > Port_#1"),
    ("Port_#0005.Hub_#0008", "Hub_#8 > Port_#5"),
    ("Port_#0002.Hub_#0002.Port_#0001.Hub_#0001", "Hub_#1 > Port_#1 > Hub_#2 > Port_#2"),
    ("", None),
])
def test_parse_usb_location_windows_format(location: str, expected: str | None) -> None:
    assert _parse_usb_location(location) == expected


def test_parse_usb_location_no_usb_tokens() -> None:
    assert _parse_usb_location("some-unknown-string") is None
    assert _parse_usb_location("1-2.3:1.0") is None


@pytest.mark.parametrize("location,expected", [
    ("1-9.4.x.2", "1-9.4"),
    ("1-9.4.x.3", "1-9.4"),
    ("1-9.3.1:x.4", "1-9.3.1"),
    ("1-9.3.1", "1-9.3.1"),
    ("1-2.3:1.0", "1-2.3"),
    ("Port_#0001.Hub_#0003", None),
])
def test_parse_usb_instance_location_compact_topology(location: str, expected: str | None) -> None:
    assert _parse_usb_instance_location(location) == expected


@pytest.mark.parametrize("location_info,expected", [
    ("0000.0014.0000.009.004.000.000.000.000", "1-9.4"),
    ("0000.0014.0000.009.003.001.000.000.000", "1-9.3.1"),
    ("", None),
])
def test_parse_windows_location_information(location_info: str, expected: str | None) -> None:
    assert _parse_windows_location_information(location_info) == expected


# ---------------------------------------------------------------------------
# lookup_device_name tests
# ---------------------------------------------------------------------------

def test_lookup_known_quectel_module() -> None:
    assert lookup_device_name("0x2C7C", "0x0800") == "Quectel RM500Q-GL / BG95"
    assert lookup_device_name("0x2C7C", "0x0125") == "Quectel EC20/EC25/EG25-G"
    assert lookup_device_name("0x2C7C", "0x0296") == "Quectel BG96"
    assert lookup_device_name("0x2C7C", "0x6005") == "Quectel EC200A series (PID 6005)"
    assert lookup_device_name("0x2C7C", "0x600C") == "Quectel RG255AA-CN (PID 600C)"


def test_lookup_known_uart_bridge() -> None:
    assert lookup_device_name("0x10C4", "0xEA60") == "Silicon Labs CP210x UART Bridge"
    assert lookup_device_name("0x1A86", "0x7523") == "WCH CH340 UART Bridge"
    assert lookup_device_name("0x0403", "0x6001") == "FTDI FT232 UART Bridge"


def test_lookup_unknown_vid_pid() -> None:
    assert lookup_device_name("0xFFFF", "0x0000") == ""
    assert lookup_device_name("", "") == ""


def test_lookup_vid_pid_case_insensitive() -> None:
    result = lookup_device_name("0x2c7c", "0x0800")
    assert result == "Quectel RM500Q-GL / BG95"


def test_lookup_windows_usb_module_name_prefers_specific_pnp_model(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setattr("src.serial_engine.platform.system", lambda: "Windows")
    monkeypatch.setattr(
        "src.serial_engine._load_windows_quectel_usb_devices",
        lambda: (
            {
                "name": "Quectel USB AT Port (COM83)",
                "instance_id": "USB\\VID_2C7C&PID_6005&MI_03\\7&AAAA&0&0003",
                "class": "Ports",
            },
            {
                "name": "EC200A-EUAB",
                "instance_id": "USB\\VID_2C7C&PID_6005&MI_05\\7&AAAA&0&0005",
                "class": "USBDevice",
            },
        ),
    )

    assert _lookup_windows_usb_module_name(
        "1-9.4",
        "0x2C7C",
        "0x6005",
        serial_number="7&AAAA&0&0003",
    ) == "EC200A-EUAB"


def test_external_map_override(tmp_path, monkeypatch) -> None:
    import json
    map_file = tmp_path / "serial-device-map.json"
    map_file.write_text(json.dumps({
        "0x2C7C:0x0800": "My Custom BG95 Module",
    }), encoding="utf-8")
    monkeypatch.chdir(tmp_path)
    reload_external_map()
    try:
        assert lookup_device_name("0x2C7C", "0x0800") == "My Custom BG95 Module"
        # Other entries still use built-in
        assert lookup_device_name("0x2C7C", "0x0125") == "Quectel EC20/EC25/EG25-G"
    finally:
        reload_external_map()


# ---------------------------------------------------------------------------
# _build_device_tree_groups tests
# ---------------------------------------------------------------------------

def _make_port(device: str, tree_group: str = "", friendly: str = "") -> dict[str, str]:
    return {
        "device": device,
        "description": "",
        "hwid": "",
        "manufacturer": "",
        "product": "",
        "serial_number": "",
        "vid": "",
        "pid": "",
        "location_path": "",
        "tree_group": tree_group,
        "friendly_name": friendly,
        "sort_key": device,
    }


class _FakeSerialPort:
    def __init__(
        self,
        device: str,
        location: str,
        pid: int,
        description: str = "Quectel USB AT Port",
    ) -> None:
        self.device = device
        self.description = description
        self.hwid = f"USB VID:PID=2C7C:{pid:04X} LOCATION={location}"
        self.manufacturer = "Quectel Incorporated"
        self.product = ""
        self.serial_number = ""
        self.vid = 0x2C7C
        self.pid = pid
        self.location = location


def test_quectel_composite_ports_group_by_usb_module_instance(monkeypatch: pytest.MonkeyPatch) -> None:
    module_names = {
        "1-9.4": "EC200A-EUAB",
        "1-9.3.1": "RG255AA-CN",
    }
    monkeypatch.setattr(
        "src.serial_engine._lookup_windows_usb_module_name",
        lambda usb_path, vid="", pid="", **_: module_names.get(usb_path or "", ""),
    )

    ports = [
        _port_info(_FakeSerialPort("COM79", "1-9.4.x.4", 0x6005, "Quectel USB Modem Port #3")),
        _port_info(_FakeSerialPort("COM82", "1-9.4.x.2", 0x6005, "Quectel USB DIAG Port")),
        _port_info(_FakeSerialPort("COM83", "1-9.4.x.3", 0x6005, "Quectel USB AT Port")),
        _port_info(_FakeSerialPort("COM130", "1-9.3.1:x.2", 0x600C, "Quectel USB DIAG Port")),
        _port_info(_FakeSerialPort("COM131", "1-9.3.1:x.4", 0x600C, "Quectel USB Modem Port #8")),
        _port_info(_FakeSerialPort("COM132", "1-9.3.1:x.3", 0x600C, "Quectel USB AT Port")),
    ]

    groups = _build_device_tree_groups(ports)

    assert len(groups) == 2
    assert {group["name"] for group in groups} == {
        "EC200A-EUAB @ USB 1-9.4",
        "RG255AA-CN @ USB 1-9.3.1",
    }
    first_module = next(group for group in groups if group["name"].endswith("1-9.4"))
    second_module = next(group for group in groups if group["name"].endswith("1-9.3.1"))
    assert {port["device"] for port in first_module["ports"]} == {"COM79", "COM82", "COM83"}
    assert {port["device"] for port in second_module["ports"]} == {"COM130", "COM131", "COM132"}
    assert all(port["tree_group"] != "Quectel Incorporated" for port in ports)


def test_build_device_tree_groups_single_group() -> None:
    ports = [
        _make_port("COM3", "Hub_#0001"),
        _make_port("COM5", "Hub_#0001"),
    ]
    groups = _build_device_tree_groups(ports)
    assert len(groups) == 1
    assert groups[0]["name"] == "Hub_#0001"
    assert len(groups[0]["ports"]) == 2


def test_build_device_tree_groups_multiple_groups() -> None:
    ports = [
        _make_port("COM3", "Hub_#0001"),
        _make_port("COM4", "Hub_#0002"),
        _make_port("COM5", "Hub_#0001"),
    ]
    groups = _build_device_tree_groups(ports)
    assert len(groups) == 2
    assert {g["name"] for g in groups} == {"Hub_#0001", "Hub_#0002"}
    hub1 = next(g for g in groups if g["name"] == "Hub_#0001")
    assert [p["device"] for p in hub1["ports"]] == ["COM3", "COM5"]


def test_build_device_tree_groups_uncategorized() -> None:
    ports = [
        _make_port("COM3", ""),
        _make_port("COM4", ""),
    ]
    groups = _build_device_tree_groups(ports)
    assert len(groups) == 1
    assert groups[0]["name"] == "Uncategorized"


def test_build_device_tree_groups_empty() -> None:
    assert _build_device_tree_groups([]) == []


def test_build_device_tree_groups_sorts_ports_within_group() -> None:
    ports = [
        _make_port("COM83", "Hub_#0001"),
        _make_port("COM3", "Hub_#0001"),
        _make_port("COM10", "Hub_#0001"),
    ]
    for p in ports:
        p["sort_key"] = p["device"]  # Will cause lexicographic order; real sort_key handles numeric
    groups = _build_device_tree_groups(ports)
    hub = groups[0]
    assert [p["device"] for p in hub["ports"]] == ["COM10", "COM3", "COM83"]

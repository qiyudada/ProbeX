"""The public surface: platform dispatch, the tty -> node mapping, and the text tree.

The mapping is the part with real-world traps, so the fake ``/sys`` here reproduces both
shapes that ``/sys/class/tty/<tty>/device`` takes -- landing on the interface directory
itself (CDC-ACM) and on a ``ttyUSB`` child of it (USB serial) -- plus a platform serial
port, which resolves to neither and must therefore come back as "not on the USB bus".

Self-contained like the rest of this directory: ``tests/`` is not a package, so the
fixtures are built here rather than imported from the neighbouring USB test modules.
"""

from __future__ import annotations

import os
from pathlib import Path

import pytest

from src.usb import model as m
from src.usb import tree as t
from src.usb.backends import windows_pnp as wp

# ── a fake sysfs ─────────────────────────────────────────────────────────────


def write_attrs(directory: Path, **attributes: object) -> Path:
    directory.mkdir(parents=True, exist_ok=True)
    for name, value in attributes.items():
        (directory / name).write_text(str(value), encoding="utf-8")
    return directory


def build_fake_sysfs(root: Path) -> Path:
    """A root hub with one vendor serial device on port 1, carrying ``ttyUSB1``."""

    devices = root / "bus" / "usb" / "devices"
    usb1 = write_attrs(
        devices / "usb1",
        busnum=1, devnum=1, idVendor="1d6b", idProduct="0001",
        bDeviceClass="09", bDeviceSubClass="00", bDeviceProtocol="01", maxchild=1,
        speed=480, product="xHCI Host Controller",
    )
    hub_iface = write_attrs(
        usb1 / "1-0:1.0",
        bInterfaceNumber="00", bInterfaceClass="09",
        bInterfaceSubClass="00", bInterfaceProtocol="01", bNumEndpoints=1,
    )
    driver_dir = root / "bus" / "usb" / "drivers" / "hub"
    driver_dir.mkdir(parents=True, exist_ok=True)
    os.symlink(os.path.relpath(driver_dir, hub_iface), hub_iface / "driver")

    port = write_attrs(hub_iface / "usb1-port1", state="configured")
    os.symlink("../../../1-2", port / "device")

    device = write_attrs(
        devices / "1-2",
        busnum=1, devnum=5, idVendor="2c7c", idProduct="6005",
        bDeviceClass="ff", bDeviceSubClass="00", bDeviceProtocol="00",
        bNumConfigurations=1, maxchild=0, speed=480,
        product="EC200A-CNAA", manufacturer="Quectel", serial="ABC123",
    )
    iface = write_attrs(
        device / "1-2:1.0",
        bInterfaceNumber="00", bInterfaceClass="ff",
        bInterfaceSubClass="00", bInterfaceProtocol="00", bNumEndpoints=1,
    )
    (iface / "interface").write_text("Marvell DIAG", encoding="utf-8")
    option = root / "bus" / "usb" / "drivers" / "option"
    option.mkdir(parents=True, exist_ok=True)
    os.symlink(os.path.relpath(option, iface), iface / "driver")
    (iface / "ttyUSB1").mkdir()
    return root


def add_interface(root: Path, number: int, tty: str, name: str = "") -> Path:
    """A second interface on the same device, with its own tty."""

    iface = write_attrs(
        root / "bus" / "usb" / "devices" / "1-2" / f"1-2:1.{number}",
        bInterfaceNumber=f"{number:02X}", bInterfaceClass="ff",
        bInterfaceSubClass="00", bInterfaceProtocol="00", bNumEndpoints=2,
    )
    if name:
        (iface / "interface").write_text(name, encoding="utf-8")
    option = root / "bus" / "usb" / "drivers" / "option"
    option.mkdir(parents=True, exist_ok=True)
    os.symlink(os.path.relpath(option, iface), iface / "driver")
    (iface / tty).mkdir()
    return iface


def link_tty(root: Path, tty: str, target: Path) -> None:
    """``/sys/class/tty/<tty>/device`` -> ``target``, as the kernel creates it."""

    directory = root / "class" / "tty" / tty
    directory.mkdir(parents=True, exist_ok=True)
    os.symlink(os.path.relpath(target, directory), directory / "device")


def fake_sysfs_with(tmp_path: Path, tty: str, *, shape: str = "child") -> Path:
    """A sysfs root whose ``tty`` maps through the given link shape."""

    root = build_fake_sysfs(tmp_path)
    iface = root / "bus" / "usb" / "devices" / "1-2" / "1-2:1.0"
    if shape == "child":
        # The USB-serial driver: the link reaches the tty directory under the interface.
        link_tty(root, tty, iface / "ttyUSB1")
    else:
        # CDC-ACM: the link reaches the interface directory itself.
        link_tty(root, tty, iface)
    return root


# ── platform dispatch ────────────────────────────────────────────────────────


def test_an_unimplemented_platform_says_so_rather_than_looking_empty(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """An empty tree is indistinguishable from a machine with no USB devices."""

    monkeypatch.setattr(t.platform, "system", lambda: "Darwin")

    tree = t.collect_usb_tree()

    assert tree.platform == "darwin"
    assert tree.hosts == []
    assert "darwin" in tree.detail_note
    assert "sysfs" in tree.detail_note


def test_linux_dispatches_to_sysfs(monkeypatch: pytest.MonkeyPatch, tmp_path: Path) -> None:
    monkeypatch.setattr(t.platform, "system", lambda: "Linux")

    tree = t.collect_usb_tree(sysfs_root=build_fake_sysfs(tmp_path))

    assert tree.platform == "linux"
    assert tree.source == "sysfs"
    assert tree.find("1-2:1.0") is not None


def test_windows_dispatches_to_pnp(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setattr(t.platform, "system", lambda: "Windows")

    tree = t.collect_usb_tree()

    assert tree.platform == "windows"
    assert tree.detail_level == m.DETAIL_TOPOLOGY
    assert tree.hosts == []


def test_format_tree_text_includes_the_degradation_note(tmp_path: Path) -> None:
    tree = t.collect_usb_tree(sysfs_root=tmp_path / "absent")

    assert "未找到" in t.format_tree_text(tree)


# ── the tty -> node mapping, both link shapes ────────────────────────────────


def test_a_usb_serial_port_maps_through_its_tty_child(tmp_path: Path) -> None:
    """The USB-serial driver's link lands on ``ttyUSB1`` under the interface."""

    info = t.port_usb_info("ttyUSB1", sysfs_root=fake_sysfs_with(tmp_path, "ttyUSB1"))

    assert info["node_id"] == "1-2:1.0"
    assert info["kind"] == "interface"
    assert info["interface_number"] == 0
    assert info["vid"] == 0x2C7C
    assert info["pid"] == 0x6005
    assert info["vid_pid"] == "2c7c:6005"
    assert info["manufacturer"] == "Quectel"
    assert info["product"] == "EC200A-CNAA"
    assert info["serial"] == "ABC123"
    assert info["driver"] == "option"
    assert info["bus"] == 1
    assert info["port_number"] == 1


def test_a_cdc_acm_port_maps_through_the_interface_itself(tmp_path: Path) -> None:
    """``ttyACM0``'s link lands directly on the interface directory, not on a child."""

    info = t.port_usb_info("ttyACM0", sysfs_root=fake_sysfs_with(tmp_path, "ttyACM0", shape="interface"))

    assert info["node_id"] == "1-2:1.0"


@pytest.mark.parametrize("spelling", ["ttyUSB1", "/dev/ttyUSB1"])
def test_a_port_is_found_under_either_spelling_of_its_name(
    tmp_path: Path, spelling: str
) -> None:
    """pyserial says ``/dev/ttyUSB1``; sysfs and Windows both say ``ttyUSB1``.

    Feeding the full path straight into the sysfs lookup looks for
    ``/sys/class/tty//dev/ttyUSB1/device``, which exists on no machine -- so every port
    silently came back as "not on the USB bus" rather than failing loudly.
    """

    info = t.port_usb_info(spelling, sysfs_root=fake_sysfs_with(tmp_path, "ttyUSB1"))

    assert info is not None
    assert info["node_id"] == "1-2:1.0"


def test_the_role_comes_back_with_its_evidence(tmp_path: Path) -> None:
    info = t.port_usb_info("ttyUSB1", sysfs_root=fake_sysfs_with(tmp_path, "ttyUSB1"))

    assert info["role"] == "diag"
    assert info["role_label"] == "诊断口（DM）"
    assert info["role_confidence"] == "high"
    assert any("Marvell DIAG" in line for line in info["role_basis"])
    assert any("接口号 0" in line for line in info["role_basis"])


def test_a_platform_serial_port_is_not_on_the_usb_bus(tmp_path: Path) -> None:
    """``ttyS0`` is the 8250 driver; claiming a USB parent for it would be a lie."""

    root = build_fake_sysfs(tmp_path)
    platform_device = root / "devices" / "platform" / "serial8250" / "tty" / "ttyS0"
    platform_device.mkdir(parents=True)
    link_tty(root, "ttyS0", platform_device)

    assert t.port_usb_info("ttyS0", sysfs_root=root) is None


def test_an_unknown_tty_is_not_invented(tmp_path: Path) -> None:
    root = build_fake_sysfs(tmp_path)

    assert t.port_usb_info("ttyUSB9", sysfs_root=root) is None
    assert t.port_usb_info("", sysfs_root=root) is None
    assert t.port_usb_info("   ", sysfs_root=root) is None


def test_sibling_ports_carry_their_own_labels(tmp_path: Path) -> None:
    """``ttyUSB2`` declares nothing, so what its neighbours are is the useful answer."""

    root = build_fake_sysfs(tmp_path)
    second = add_interface(root, 1, "ttyUSB2")
    link_tty(root, "ttyUSB2", second / "ttyUSB2")

    info = t.port_usb_info("ttyUSB2", sysfs_root=root)

    assert info["node_id"] == "1-2:1.1"
    # The port itself is honest about knowing nothing...
    assert info["role"] == "unknown"
    assert info["role_label"] == "厂商自定义串口（功能未知）"
    assert info["role_confidence"] == "low"
    # ...and the neighbour is described, so the reader can compare the two.
    assert info["sibling_ports"] == [
        {
            "device": "ttyUSB1",
            "interface_number": "0",
            "role": "diag",
            "role_label": "诊断口（DM）",
            "role_confidence": "high",
        }
    ]


def test_a_port_with_no_siblings_omits_the_field(tmp_path: Path) -> None:
    """An empty list would read as "there are none", which is not the same as unknown."""

    info = t.port_usb_info("ttyUSB1", sysfs_root=fake_sysfs_with(tmp_path, "ttyUSB1"))

    assert "sibling_ports" not in info


def test_empty_optional_fields_are_left_out_of_the_payload(tmp_path: Path) -> None:
    """The caller merges this into its own port dict, so blank keys are only noise."""

    info = t.port_usb_info("ttyUSB1", sysfs_root=fake_sysfs_with(tmp_path, "ttyUSB1"))

    assert all(value not in ("", None, []) for value in info.values())


def test_a_prebuilt_tree_is_reused_rather_than_rebuilt(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """``list_available_ports`` maps every port; rebuilding the bus per port is waste."""

    root = build_fake_sysfs(tmp_path)
    tree = t.collect_usb_tree(sysfs_root=root)

    def refuse(*args: object, **kwargs: object) -> m.UsbTree:
        raise AssertionError("port_usb_info rebuilt the tree it was handed")

    monkeypatch.setattr(t, "collect_usb_tree", refuse)

    assert t.port_usb_info("ttyUSB9", tree=tree) is None
    assert t.port_usb_info("ttyUSB1", tree=tree) is None


def test_the_port_reports_how_complete_the_picture_is(tmp_path: Path) -> None:
    """The caller learns from the port payload itself whether descriptors were available."""

    root = fake_sysfs_with(tmp_path, "ttyUSB1")
    (root / "bus" / "usb" / "devices" / "1-2" / "descriptors").unlink(missing_ok=True)

    info = t.port_usb_info("ttyUSB1", sysfs_root=root)

    assert info["detail_level"] == m.DETAIL_TOPOLOGY
    # The role does not depend on the descriptor blob, so it survives the degradation.
    assert info["role"] == "diag"


# ── the Windows side of the same call ────────────────────────────────────────

#: A two-interface composite device as PnP reports it: enough for the mapping and for the
#: sibling lookup, which is all this file needs from that platform.
COMPOSITE: list[dict[str, object]] = [
    {
        "instance_id": "USB\\ROOT_HUB30\\4&2f0b0a3&0&0",
        "friendly": "USB Root Hub (USB 3.0)",
    },
    {
        "instance_id": "USB\\VID_2C7C&PID_6005\\0123456789ABCDEF",
        "friendly": "Quectel EC200A-CNAA",
        "parent": "USB\\ROOT_HUB30\\4&2f0b0a3&0&0",
    },
    {
        "instance_id": "USB\\VID_2C7C&PID_6005&MI_02\\6&1b2c3d4&0&0002",
        "friendly": "Quectel USB AT Port (COM5)",
        "port_name": "COM5",
        "parent": "USB\\VID_2C7C&PID_6005\\0123456789ABCDEF",
        "compatible_ids": "USB\\Class_FF&SubClass_00&Prot_00",
    },
    {
        "instance_id": "USB\\VID_2C7C&PID_6005&MI_03\\6&1b2c3d4&0&0003",
        "friendly": "Quectel USB Modem (COM6)",
        "port_name": "COM6",
        "parent": "USB\\VID_2C7C&PID_6005\\0123456789ABCDEF",
        "compatible_ids": "USB\\Class_FF&SubClass_00&Prot_00",
    },
]


def windows_tree(items: list[dict[str, object]]) -> m.UsbTree:
    return m.UsbTree(
        platform="windows",
        source="pnp",
        hosts=wp.build_hosts(items),
        detail_level=m.DETAIL_TOPOLOGY,
        detail_note=wp.DETAIL_NOTE,
    )


@pytest.fixture
def on_windows(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setattr(t.platform, "system", lambda: "Windows")
    monkeypatch.setattr(wp, "collect_tree", lambda **_: windows_tree(COMPOSITE))


def test_a_com_port_maps_to_its_interface(on_windows: None) -> None:
    info = t.port_usb_info("COM5")

    assert info["node_id"] == COMPOSITE[2]["instance_id"]
    assert info["interface_number"] == 2
    assert info["role"] == "at"
    # The name came from the driver, so the evidence says so and ranks below a descriptor.
    assert info["role_confidence"] == "medium"
    assert info["detail_level"] == m.DETAIL_TOPOLOGY


def test_a_com_port_is_matched_whatever_its_case(on_windows: None) -> None:
    assert t.port_usb_info("com5")["node_id"] == COMPOSITE[2]["instance_id"]


def test_windows_sibling_ports_are_the_other_interfaces(on_windows: None) -> None:
    info = t.port_usb_info("COM5")

    assert info["sibling_ports"] == [
        {
            "device": "COM6",
            "interface_number": "3",
            "role": "modem",
            "role_label": "拨号口（PPP/Modem）",
            # Named by the driver rather than declared by the device, so medium.
            "role_confidence": "medium",
        }
    ]


def test_windows_reports_no_interface_number_for_a_non_composite_device(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """A device with no ``MI_`` children is its own interface, and says so by omission."""

    item: dict[str, object] = {
        "instance_id": "USB\\VID_1A86&PID_55D4\\SERIAL",
        "friendly": "USB-SERIAL CH343 (COM7)",
        "port_name": "COM7",
        "service": "CH343SER",
        "compatible_ids": "USB\\Class_FF&SubClass_00&Prot_00",
    }
    monkeypatch.setattr(t.platform, "system", lambda: "Windows")
    monkeypatch.setattr(wp, "collect_tree", lambda **_: windows_tree([item]))

    info = t.port_usb_info("COM7")

    assert info["vid_pid"] == "1a86:55d4"
    assert info["node_id"] == item["instance_id"]
    assert "interface_number" not in info
    assert info["role"] == "bridge"  # CH343 is a bridge chip


# ── per-device summaries ─────────────────────────────────────────────────────


def _module(device_id: str, *interfaces: m.UsbNode, product: str = "RG620UA-EU") -> m.UsbTree:
    device = m.UsbNode(
        id=device_id, kind=m.DEVICE, label=product, usb_path=device_id,
        vid=0x2C7C, pid=0x0900, product=product, children=list(interfaces),
    )
    device.tty = [name for iface in interfaces for name in iface.tty]
    port = m.UsbNode(id="usb3-port4", kind=m.PORT, label="端口 4", port_number=4, children=[device])
    root = m.UsbNode(id="usb3", kind=m.HUB, label="根集线器 usb3", children=[port])
    host = m.UsbNode(id="host3", kind=m.HOST, label="主机控制器 usb3", children=[root])
    return m.UsbTree(platform=t.PLATFORM_LINUX, source="sysfs", hosts=[host])


def _iface(device_id: str, number: int, triple: str, driver: str = "", **extra: object) -> m.UsbNode:
    return m.UsbNode(
        id=f"{device_id}:1.{number}", kind=m.INTERFACE, label=f"接口 {number}",
        interface_number=number, class_triple=triple, driver=driver, **extra,
    )


def test_a_network_only_module_is_reported_without_serial_and_says_why() -> None:
    tree = _module(
        "3-4.2",
        _iface("3-4.2", 0, "02/0D/00", "cdc_ncm", net=["enx5ae7c54b08a5"]),
        _iface("3-4.2", 1, "0A/00/01", "cdc_ncm"),
    )

    [entry] = t.devices_without_serial(tree)

    assert entry["label"] == "RG620UA-EU"
    assert entry["net"] == ["enx5ae7c54b08a5"]
    assert entry["location"] == "主机控制器 usb3 › 端口 4"
    assert "cdc_ncm" in entry["hint"] and "USB 模式" in entry["hint"]


def test_an_unbound_vendor_interface_points_at_the_driver() -> None:
    tree = _module("3-4.2", _iface("3-4.2", 2, "FF/00/00"), _iface("3-4.2", 3, "FF/00/00"))

    [entry] = t.devices_without_serial(tree)

    assert "If 2, 3" in entry["hint"]
    assert "echo 2c7c 0900" in entry["hint"]


def test_hid_only_devices_are_not_listed_as_portless_modules() -> None:
    tree = _module("3-1", _iface("3-1", 0, "03/01/02", "usbhid"), product="Mouse")

    assert t.devices_without_serial(tree) == []
    assert t.usb_device_summaries(tree)[0]["status"] == t.STATUS_OTHER


def test_a_serial_module_lists_each_interface_with_its_tty() -> None:
    tree = _module(
        "3-4.1",
        _iface("3-4.1", 0, "E0/01/03", "rndis_host", net=["usb0"]),
        _iface("3-4.1", 2, "FF/00/00", "option", tty=["ttyUSB1"]),
        product="EC200A-CNAA",
    )

    [entry] = t.usb_device_summaries(tree)

    assert entry["status"] == t.STATUS_SERIAL and "hint" not in entry
    assert [(i["number"], i["tty"], i["net"]) for i in entry["interfaces"]] == [
        (0, [], ["usb0"]),
        (2, ["ttyUSB1"], []),
    ]


def test_sysfs_network_interfaces_are_read_from_the_net_directory(tmp_path: Path) -> None:
    root = build_fake_sysfs(tmp_path)
    (root / "bus" / "usb" / "devices" / "1-2" / "1-2:1.0" / "net" / "wwan0").mkdir(parents=True)

    node = t.collect_usb_tree(sysfs_root=root, include_descriptors=False).find("1-2:1.0")

    assert node is not None and node.net == ["wwan0"]

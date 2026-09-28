"""The sysfs backend, driven against a fake tree under ``tmp_path``.

A real ``/sys`` is not usable in a test: it differs per machine and per cable. The fake
tree reproduces the parts of the layout this backend depends on, including the details
that are only discoverable by looking at real hardware -- port directories living under
the hub's *interface* rather than the hub, ``ttyUSB1`` being a directory rather than a
symlink, and descriptor attributes printing as hex while kernel counters print as
decimal.
"""

from __future__ import annotations

import os
from pathlib import Path

import pytest

from src.usb import model as m
from src.usb.backends import linux_sysfs as ls

#: A minimal but well-formed blob: device, configuration, one vendor-specific interface
#: and one bulk endpoint.
BLOB_HEX = """
12 01 00 02 ff 00 00 40 7c 2c 05 60 00 01 01 02 03 01
09 02 19 00 01 01 00 80 32
09 04 00 00 01 ff 00 00 00
07 05 81 02 00 02 00
"""


def write_attrs(directory: Path, **attributes: object) -> Path:
    directory.mkdir(parents=True, exist_ok=True)
    for name, value in attributes.items():
        if value is not None:
            (directory / name).write_text(str(value), encoding="utf-8")
    return directory


def devices_of(root: Path) -> Path:
    """The devices directory inside a fake sysfs root."""

    return root / "bus" / "usb" / "devices"


def link(directory: Path, name: str, target: str) -> None:
    os.symlink(target, directory / name)


def build_fake_sysfs(tmp_path: Path) -> Path:
    """One root hub with two ports: a vendor serial device and an empty port.

    Returns the sysfs root, i.e. the directory to pass as ``sysfs_root``.
    """

    root = tmp_path / "sys"
    devices = devices_of(root)

    def driver_link(directory: Path, driver: str) -> None:
        """Symlink ``directory/driver`` to a real (empty) driver directory."""

        target = root / "bus" / "usb" / "drivers" / driver
        target.mkdir(parents=True, exist_ok=True)
        os.symlink(os.path.relpath(target, directory), directory / "driver")

    # ── the root hub and its ports ──
    usb1 = write_attrs(
        devices / "usb1",
        busnum=1, devnum=1, idVendor="1d6b", idProduct="0001",
        bDeviceClass="09", bDeviceSubClass="00", bDeviceProtocol="01",
        bConfigurationValue=1, bNumConfigurations=1, bNumInterfaces=1,
        maxchild=2, speed=480, product="xHCI Host Controller",
    )
    (usb1 / "descriptors").write_bytes(bytes.fromhex(BLOB_HEX))

    # Interfaces are subdirectories of their device directory, as in real sysfs --
    # `/sys/bus/usb/devices/1-0:1.0` is a separate symlink entry into this same dir.
    hub_iface = write_attrs(
        usb1 / "1-0:1.0",
        bInterfaceNumber="00", bInterfaceClass="09",
        bInterfaceSubClass="00", bInterfaceProtocol="01", bNumEndpoints=1,
    )
    driver_link(hub_iface, "hub")

    write_attrs(hub_iface / "usb1-port1", state="not attached")
    occupied = write_attrs(hub_iface / "usb1-port2", state="configured")
    link(occupied, "device", "../../../1-2")

    # ── the device on port 2 ──
    device = write_attrs(
        devices / "1-2",
        busnum=1, devnum=5, idVendor="2c7c", idProduct="6005",
        bDeviceClass="ff", bDeviceSubClass="00", bDeviceProtocol="00",
        bConfigurationValue=1, bNumConfigurations=1, bNumInterfaces=1,
        maxchild=0, speed=480, product="EC200A-CNAA", manufacturer="Quectel",
        serial="ABC123",
    )
    (device / "descriptors").write_bytes(bytes.fromhex(BLOB_HEX))

    iface = write_attrs(
        device / "1-2:1.0",
        bInterfaceNumber="00", bInterfaceClass="ff",
        bInterfaceSubClass="00", bInterfaceProtocol="00", bNumEndpoints=1,
    )
    (iface / "interface").write_text("Marvell DIAG", encoding="utf-8")
    driver_link(iface, "option")
    (iface / "ttyUSB1").mkdir()

    return root


# ── topology ─────────────────────────────────────────────────────────────────


def test_every_node_id_is_unique(tmp_path: Path) -> None:
    """``--details <id>`` and the desktop page both resolve nodes by id."""

    tree = ls.collect_tree(sysfs_root=build_fake_sysfs(tmp_path))
    ids = [node.id for node in tree.walk()]

    assert len(ids) == len(set(ids))


def test_finds_the_host_controller_root_hub_and_its_interfaces(tmp_path: Path) -> None:
    tree = ls.collect_tree(sysfs_root=build_fake_sysfs(tmp_path))

    assert len(tree.hosts) == 1
    host = tree.hosts[0]
    assert host.kind == m.HOST
    assert host.bus == 1
    assert [child.kind for child in host.children] == [m.HUB]
    assert host.children[0].id == "usb1"
    assert [child.kind for child in host.children[0].children] == [m.INTERFACE]


def test_ports_are_enumerated_including_the_empty_ones(tmp_path: Path) -> None:
    tree = ls.collect_tree(sysfs_root=build_fake_sysfs(tmp_path))
    hub_interface = tree.find("1-0:1.0")

    assert [child.id for child in hub_interface.children] == ["usb1-port1", "usb1-port2"]
    assert [child.port_number for child in hub_interface.children] == [1, 2]


def test_an_empty_port_says_so_and_has_no_device(tmp_path: Path) -> None:
    tree = ls.collect_tree(sysfs_root=build_fake_sysfs(tmp_path))
    empty = tree.find("usb1-port1")

    assert empty.state == "not attached"
    assert empty.children == []


def test_an_occupied_port_finds_its_device_through_the_symlink(tmp_path: Path) -> None:
    tree = ls.collect_tree(sysfs_root=build_fake_sysfs(tmp_path))
    occupied = tree.find("usb1-port2")

    assert occupied.state == "configured"
    assert [child.id for child in occupied.children] == ["1-2"]


def test_a_device_is_labelled_with_its_product_name(tmp_path: Path) -> None:
    node = ls.collect_tree(sysfs_root=build_fake_sysfs(tmp_path)).find("1-2")

    assert node.label == "EC200A-CNAA"
    assert node.manufacturer == "Quectel"
    assert node.serial == "ABC123"
    assert node.vid_pid == "2c7c:6005"


def test_a_host_without_a_pci_parent_says_the_label_is_incomplete(tmp_path: Path) -> None:
    """A fake tree has no PCI ancestry, so this is the degraded path in practice."""

    tree = ls.collect_tree(sysfs_root=build_fake_sysfs(tmp_path))
    host = tree.hosts[0]

    assert any("PCI" in note for note in host.notes)


def test_a_pci_parent_is_reported_on_the_host(tmp_path: Path) -> None:
    root = build_fake_sysfs(tmp_path)
    devices = devices_of(root)
    pci = tmp_path / "sys" / "devices" / "pci0000:00" / "0000:00:14.0"
    pci.mkdir(parents=True)
    os.symlink("../../../bus/pci", pci / "subsystem")
    (pci / "vendor").write_text("0x8086", encoding="utf-8")
    (pci / "device").write_text("0x9ded", encoding="utf-8")
    os.symlink("../../../bus/pci/drivers/xhci_hcd", pci / "driver")
    # Move the root hub under the PCI function so the walk finds it as an ancestor.
    os.rename(devices / "usb1", pci / "usb1")
    os.symlink(pci / "usb1", devices / "usb1")

    tree = ls.collect_tree(sysfs_root=root)
    host = tree.hosts[0]

    assert any("0000:00:14.0" in note for note in host.notes)
    assert any("0x8086" in note for note in host.notes)
    assert any("xhci_hcd" in note for note in host.notes)


def test_no_sysfs_yields_an_empty_tree_that_says_why(tmp_path: Path) -> None:
    tree = ls.collect_tree(sysfs_root=tmp_path / "nothing-here")

    assert tree.hosts == []
    assert tree.detail_level == m.DETAIL_TOPOLOGY
    assert "未找到" in tree.detail_note


# ── attributes ───────────────────────────────────────────────────────────────


def test_descriptor_attributes_are_read_as_hex_and_counters_as_decimal(tmp_path: Path) -> None:
    """``idVendor`` is ``2c7c`` hex while ``devnum`` is decimal; mixing them is silent."""

    node = ls.collect_tree(sysfs_root=build_fake_sysfs(tmp_path)).find("1-2")

    assert node.vid == 0x2C7C
    assert node.pid == 0x6005
    assert node.address == 5
    assert node.class_triple == "FF/00/00"
    assert node.speed == "480"


def test_a_hub_notes_where_its_port_count_came_from(tmp_path: Path) -> None:
    """The hub class descriptor is not in the blob, so the count needs a stated source."""

    tree = ls.collect_tree(sysfs_root=build_fake_sysfs(tmp_path))

    assert any("maxchild" in note for note in tree.find("usb1").notes)


def test_a_device_with_several_configurations_says_only_one_is_shown(tmp_path: Path) -> None:
    root = build_fake_sysfs(tmp_path)
    devices = devices_of(root)
    (devices / "1-2" / "bNumConfigurations").write_text("3", encoding="utf-8")

    tree = ls.collect_tree(sysfs_root=root)

    assert "3 个配置" in tree.configuration_note
    assert any("3 个配置" in note for note in tree.find("1-2").notes)


# ── interfaces ───────────────────────────────────────────────────────────────


def test_interface_string_descriptor_is_read_from_the_interface_attribute(tmp_path: Path) -> None:
    """The attribute is named ``interface``, not ``iInterface``; easy to get wrong."""

    iface = ls.collect_tree(sysfs_root=build_fake_sysfs(tmp_path)).find("1-2:1.0")

    assert iface.product == "Marvell DIAG"
    assert "Marvell DIAG" in iface.label


def test_driver_symlink_and_tty_directory_are_both_picked_up(tmp_path: Path) -> None:
    iface = ls.collect_tree(sysfs_root=build_fake_sysfs(tmp_path)).find("1-2:1.0")

    assert iface.driver == "option"
    assert iface.tty == ["ttyUSB1"]


def test_a_cdc_acm_tty_is_named_from_the_directory_inside_the_tty_entry(tmp_path: Path) -> None:
    """CDC-ACM nests it (``tty/ttyACM0``); reading the entry name would say ``tty``."""

    root = build_fake_sysfs(tmp_path)
    iface = devices_of(root) / "1-2" / "1-2:1.0"
    os.rmdir(iface / "ttyUSB1")
    (iface / "tty" / "ttyACM0").mkdir(parents=True)

    node = ls.collect_tree(sysfs_root=root).find("1-2:1.0")

    assert node.tty == ["ttyACM0"]


def test_a_flat_tty_entry_is_still_named_from_the_entry(tmp_path: Path) -> None:
    """The USB-serial driver's shape, which the fixture already builds."""

    node = ls.collect_tree(sysfs_root=build_fake_sysfs(tmp_path)).find("1-2:1.0")

    assert node.tty == ["ttyUSB1"]


def test_the_interface_is_labelled_from_its_own_string(tmp_path: Path) -> None:
    iface = ls.collect_tree(sysfs_root=build_fake_sysfs(tmp_path)).find("1-2:1.0")

    assert len(iface.roles) == 1
    assert iface.roles[0].kind == "diag"
    assert iface.roles[0].confidence == "high"
    assert any("Marvell DIAG" in line for line in iface.roles[0].basis)


def test_an_interface_with_no_driver_says_that_is_why_there_is_no_port(tmp_path: Path) -> None:
    root = build_fake_sysfs(tmp_path)
    iface_dir = devices_of(root) / "1-2" / "1-2:1.0"
    os.unlink(iface_dir / "driver")
    os.rmdir(iface_dir / "ttyUSB1")

    iface = ls.collect_tree(sysfs_root=root).find("1-2:1.0")

    assert iface.driver == ""
    assert iface.tty == []
    assert any("未绑定任何驱动" in note for note in iface.notes)


# ── descriptor attachment ────────────────────────────────────────────────────


def test_the_device_blob_is_parsed_and_nested(tmp_path: Path) -> None:
    device = ls.collect_tree(sysfs_root=build_fake_sysfs(tmp_path)).find("1-2")

    assert [item.type_name for item in device.descriptors] == ["DEVICE", "CONFIGURATION"]
    assert [item.type_name for item in device.descriptors[1].children] == ["INTERFACE"]


def test_each_interface_gets_its_own_slice_of_the_device_blob(tmp_path: Path) -> None:
    """So ``--details 1-2:1.0`` can show endpoint fields without a second read."""

    iface = ls.collect_tree(sysfs_root=build_fake_sysfs(tmp_path)).find("1-2:1.0")

    assert [item.type_name for item in iface.descriptors] == ["INTERFACE"]
    assert [item.type_name for item in iface.descriptors[0].children] == ["ENDPOINT"]


def test_descriptors_can_be_skipped_without_downgrading_the_detail_level(tmp_path: Path) -> None:
    """``--no-descriptors`` is a caller preference, not a platform limitation."""

    tree = ls.collect_tree(sysfs_root=build_fake_sysfs(tmp_path), include_descriptors=False)

    assert tree.detail_level == m.DETAIL_FULL
    assert tree.find("1-2").descriptors == []
    # The role still comes out right: it depends on sysfs attributes, not the blob.
    assert tree.find("1-2:1.0").roles[0].kind == "diag"


def test_an_unreadable_blob_degrades_to_topology_and_says_so(tmp_path: Path) -> None:
    root = build_fake_sysfs(tmp_path)
    devices = devices_of(root)
    (devices / "1-2" / "descriptors").unlink()
    (devices / "usb1" / "descriptors").unlink()

    tree = ls.collect_tree(sysfs_root=root)

    assert tree.detail_level == m.DETAIL_TOPOLOGY
    assert "descriptors" in tree.detail_note
    assert tree.warnings
    # Everything that does not need the blob is still there.
    assert tree.find("1-2:1.0").roles[0].kind == "diag"
    assert tree.find("1-2").label == "EC200A-CNAA"


def test_a_failed_read_does_not_abort_the_rest_of_the_walk(tmp_path: Path) -> None:
    root = build_fake_sysfs(tmp_path)
    devices = devices_of(root)
    (devices / "1-2" / "descriptors").unlink()

    tree = ls.collect_tree(sysfs_root=root)

    assert tree.find("usb1-port1") is not None
    assert tree.find("1-2:1.0") is not None


# ── tty aggregation ──────────────────────────────────────────────────────────


def test_a_device_carries_the_union_of_its_interfaces_ttys(tmp_path: Path) -> None:
    device = ls.collect_tree(sysfs_root=build_fake_sysfs(tmp_path)).find("1-2")

    assert device.tty == ["ttyUSB1"]


def test_containers_aggregate_but_only_devices_and_interfaces_are_jump_off_points(
    tmp_path: Path,
) -> None:
    tree = ls.collect_tree(sysfs_root=build_fake_sysfs(tmp_path))

    assert tree.find("usb1-port2").tty == ["ttyUSB1"]
    assert not tree.find("usb1-port2").is_serial
    assert tree.find("1-2").is_serial
    assert tree.find("1-2:1.0").is_serial


def test_tty_nodes_are_the_interfaces_and_devices_that_own_a_port(tmp_path: Path) -> None:
    tree = ls.collect_tree(sysfs_root=build_fake_sysfs(tmp_path))

    assert sorted(node.id for node in tree.tty_nodes()) == ["1-2", "1-2:1.0"]


# ── ordering ─────────────────────────────────────────────────────────────────


def test_root_hubs_are_ordered_naturally_not_lexically(tmp_path: Path) -> None:
    """``usb10`` must not sort before ``usb2``."""

    root = build_fake_sysfs(tmp_path)
    devices = devices_of(root)
    for name in ("usb2", "usb10"):
        source = devices / name
        source.mkdir()
        # Only busnum matters for ordering here.
        (source / "busnum").write_text(name.removeprefix("usb"), encoding="utf-8")

    tree = ls.collect_tree(sysfs_root=root)

    assert [host.bus for host in tree.hosts] == [1, 2, 10]


@pytest.mark.parametrize(
    ("names", "expected"),
    [
        (["usb2", "usb10"], ["usb2", "usb10"]),
        (["3-4.10", "3-4.2"], ["3-4.2", "3-4.10"]),
    ],
)
def test_natural_key(names: list[str], expected: list[str]) -> None:
    assert sorted(names, key=ls._natural_key) == expected

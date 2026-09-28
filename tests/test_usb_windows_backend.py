"""The Windows backend, driven against synthetic PnP records.

The PowerShell call itself cannot run here, so the tests cover everything downstream of
it -- the JSON shapes ``ConvertTo-Json`` emits, the topology rebuilt from parent instance
ids, the class triple recovered from compatible IDs, and the degradation paths. The
records below reproduce the shape of a real Quectel composite device as Windows presents
it, including the ``MI_`` suffixes and the property names.
"""

from __future__ import annotations

from typing import Any

from src.usb import model as m
from src.usb.backends import windows_pnp as wp

#: A composite cellular module: parent plus five interfaces, three of them carrying a COM
#: port. Modelled on the EC200A this machine has on Linux, as Windows would report it.
EC200A: list[dict[str, Any]] = [
    {
        "instance_id": "USB\\ROOT_HUB30\\4&2f0b0a3&0&0",
        "status": "OK",
        "friendly": "USB Root Hub (USB 3.0)",
        "service": "USBHUB3",
        "compatible_ids": "",
        "location": "",
    },
    {
        "instance_id": "USB\\VID_2C7C&PID_6005\\0123456789ABCDEF",
        "status": "OK",
        "friendly": "Quectel EC200A-CNAA",
        "manufacturer": "Quectel",
        "service": "usbccgp",
        "bus_number": "1",
        "location": "Port_#0004.Hub_#0001",
        "parent": "USB\\ROOT_HUB30\\4&2f0b0a3&0&0",
        "compatible_ids": "USB\\Class_00&SubClass_00&Prot_00",
    },
    {
        "instance_id": "USB\\VID_2C7C&PID_6005&MI_00\\6&1b2c3d4&0&0000",
        "status": "OK",
        "friendly": "Remote NDIS Compatible Device",
        "service": "Rndis",
        "bus_number": "1",
        "location": "Port_#0004.Hub_#0001",
        "parent": "USB\\VID_2C7C&PID_6005\\0123456789ABCDEF",
        "hardware_ids": "USB\\VID_2C7C&PID_6005&REV_0318&MI_00",
        "compatible_ids": "USB\\Class_E0&SubClass_01&Prot_03",
    },
    {
        "instance_id": "USB\\VID_2C7C&PID_6005&MI_02\\6&1b2c3d4&0&0002",
        "status": "OK",
        "friendly": "Quectel USB AT Port (COM5)",
        "service": "option",
        "port_name": "COM5",
        "bus_number": "1",
        "location": "Port_#0004.Hub_#0001",
        "parent": "USB\\VID_2C7C&PID_6005\\0123456789ABCDEF",
        "compatible_ids": "USB\\Class_FF&SubClass_00&Prot_00",
    },
    {
        "instance_id": "USB\\VID_2C7C&PID_6005&MI_03\\6&1b2c3d4&0&0003",
        "status": "OK",
        "friendly": "Quectel USB Modem (COM6)",
        "service": "option",
        "bus_number": "1",
        "location": "Port_#0004.Hub_#0001",
        "parent": "USB\\VID_2C7C&PID_6005\\0123456789ABCDEF",
        "compatible_ids": "USB\\Class_FF&SubClass_00&Prot_00",
    },
]


def find(hosts: list[m.UsbNode], instance: str) -> m.UsbNode:
    for host in hosts:
        node = next((item for item in host.walk() if item.id == instance), None)
        if node is not None:
            return node
    raise AssertionError(f"{instance} not in tree")


# ── JSON shapes ──────────────────────────────────────────────────────────────


def test_a_single_device_comes_back_as_a_bare_object() -> None:
    """``ConvertTo-Json`` does not wrap a one-element result in an array."""

    # Four backslashes in the Python literal so the JSON text carries ``\\``, which is
    # how ConvertTo-Json escapes one. A single backslash is not valid JSON.
    items = wp.parse_pnp_items('{"instance_id": "USB\\\\VID_1234&PID_5678\\\\A"}')

    assert [item["instance_id"] for item in items] == ["USB\\VID_1234&PID_5678\\A"]


def test_an_empty_payload_is_no_devices_rather_than_an_error() -> None:
    assert wp.parse_pnp_items("") == []
    assert wp.parse_pnp_items("   \n") == []


def test_a_malformed_payload_yields_nothing_rather_than_a_guess() -> None:
    assert wp.parse_pnp_items("Get-PnpDevice : 拒绝访问") == []
    assert wp.parse_pnp_items("[1, 2, 3]") == []
    assert wp.parse_pnp_items('{"no_instance_id": true}') == []


def test_array_fields_are_joined_rather_than_dropped() -> None:
    """PowerShell returns a list for the ID properties, a string for everything else."""

    items = wp.parse_pnp_items(
        '[{"instance_id": "USB\\\\X", '
        '"hardware_ids": ["USB\\\\Class_FF&SubClass_00&Prot_00", ""]}]'
    )

    assert wp.class_triple(items[0]) == "FF/00/00"


# ── fields recovered from the identifier ─────────────────────────────────────


def test_the_class_triple_comes_from_the_compatible_ids() -> None:
    """The one place the USB class codes survive on Windows."""

    item = EC200A[3]

    assert wp.class_triple(item) == "FF/00/00"


def test_a_device_declaring_no_class_reports_nothing_instead_of_zero() -> None:
    """``Class_00`` means "the interfaces say", which is a gap and not a finding."""

    assert wp.class_triple({"compatible_ids": "USB\\Class_00&SubClass_00&Prot_00"}) == ""


def test_a_partial_class_triple_marks_the_missing_parts() -> None:
    assert wp.class_triple({"compatible_ids": "USB\\Class_FF"}) == "FF/??/??"


def test_a_multi_section_compatible_id_is_still_read() -> None:
    """Real devices list several, and the class codes are in one of them."""

    item = {
        "hardware_ids": "USB\\VID_1A86&PID_55D4&REV_0444",
        "compatible_ids": "USB\\Class_FF&SubClass_00&Prot_00 USB\\COMPOSITE",
    }

    assert wp.class_triple(item) == "FF/00/00"


def test_the_interface_number_comes_from_the_mi_suffix() -> None:
    assert wp.interface_number(EC200A[3]) == 2
    assert wp.interface_number(EC200A[1]) is None


def test_vendor_and_product_come_from_the_instance_id() -> None:
    node = find(wp.build_hosts(EC200A), EC200A[1]["instance_id"])

    assert node.vid == 0x2C7C
    assert node.pid == 0x6005
    assert node.vid_pid == "2c7c:6005"


def test_the_com_port_is_read_from_its_own_property() -> None:
    assert wp.com_port(EC200A[3]) == "COM5"


def test_the_com_port_falls_back_to_the_friendly_name_suffix() -> None:
    assert wp.com_port({"friendly": "Prolific USB-to-Serial Comm Port (com3)"}) == "COM3"


def test_a_node_without_a_port_reports_none() -> None:
    assert wp.com_port(EC200A[1]) == ""
    assert wp.com_port({"friendly": "USB Composite Device"}) == ""


def test_the_displayed_name_drops_the_com_suffix() -> None:
    """Otherwise the name would change with whichever COM number Windows assigned."""

    assert wp.display_name(EC200A[3]) == "Quectel USB AT Port"


def test_the_displayed_name_prefers_the_friendly_name_over_the_descriptor() -> None:
    item = {"friendly": "Quectel USB AT Port (COM5)", "bus_reported": "EC200A", "device_desc": "x"}

    assert wp.display_name(item) == "Quectel USB AT Port"


def test_the_port_number_comes_from_the_location_property() -> None:
    node = find(wp.build_hosts(EC200A), EC200A[1]["instance_id"])

    assert node.port_number == 4


# ── hubs ─────────────────────────────────────────────────────────────────────


def test_a_root_hub_is_recognised_by_its_instance_id() -> None:
    """A root hub reports no compatible IDs, so the class code is not available."""

    assert wp.is_hub(EC200A[0])


def test_a_downstream_hub_is_recognised_by_its_class_code() -> None:
    assert wp.is_hub({"compatible_ids": "USB\\Class_09&SubClass_00&Prot_01"})


def test_an_ordinary_device_is_not_a_hub() -> None:
    assert not wp.is_hub(EC200A[1])
    assert not wp.is_hub(EC200A[3])


# ── parentage ────────────────────────────────────────────────────────────────


def test_the_parent_is_taken_from_the_property_when_the_os_reports_it() -> None:
    assert wp._parent_id(EC200A[3]) == "USB\\VID_2C7C&PID_6005\\0123456789ABCDEF"


def test_the_parent_falls_back_to_stripping_the_mi_suffix() -> None:
    """For a device whose parent was unplugged before the query ran."""

    item = {"instance_id": "USB\\VID_2C7C&PID_6005&MI_02\\6&1b2c3d4&0&0002"}

    assert wp._parent_id(item) == "USB\\VID_2C7C&PID_6005\\6&1b2c3d4&0&0002"


def test_the_parent_fallback_also_strips_a_revision_suffix() -> None:
    item = {"instance_id": "USB\\VID_2C7C&PID_6005&REV_0318&MI_04\\SERIAL"}

    assert wp._parent_id(item) == "USB\\VID_2C7C&PID_6005\\SERIAL"


def test_a_root_device_reports_no_parent() -> None:
    assert wp._parent_id({"instance_id": "USB\\ROOT_HUB30\\4&2f0b0a3&0&0"}) == ""


# ── topology ─────────────────────────────────────────────────────────────────


def test_the_tree_is_nested_by_parent_instance_id() -> None:
    hosts = wp.build_hosts(EC200A)

    assert len(hosts) == 1
    hub = hosts[0]
    assert hub.kind == m.HUB
    assert [child.kind for child in hub.children] == [m.DEVICE]
    composite = hub.children[0]
    assert composite.kind == m.DEVICE
    assert [child.kind for child in composite.children] == [m.INTERFACE] * 3


def test_every_node_id_is_unique() -> None:
    hosts = wp.build_hosts(EC200A)
    ids = [node.id for host in hosts for node in host.walk()]

    assert len(ids) == len(set(ids))


def test_a_device_whose_parent_is_absent_becomes_a_root() -> None:
    """Windows reports devices whose hub has already been removed."""

    orphan = dict(EC200A[3], parent="USB\\VID_DEAD&PID_BEEF\\GONE", instance_id="USB\\ORPHAN\\1")

    hosts = wp.build_hosts([orphan])

    assert [host.id for host in hosts] == ["USB\\ORPHAN\\1"]


def test_an_interface_is_labelled_with_its_number_and_name() -> None:
    node = find(wp.build_hosts(EC200A), EC200A[3]["instance_id"])

    assert node.kind == m.INTERFACE
    assert node.label == "接口 2（Quectel USB AT Port）"


def test_the_composite_device_carries_the_union_of_its_interfaces_ports() -> None:
    composite = find(wp.build_hosts(EC200A), EC200A[1]["instance_id"])

    assert composite.tty == ["COM5", "COM6"]


def test_a_hub_is_not_a_jump_off_point_even_though_it_lists_the_ports() -> None:
    """Opening a session needs one port, and a hub is not one."""

    hub = wp.build_hosts(EC200A)[0]

    assert hub.tty == ["COM5", "COM6"]
    assert not hub.is_serial


def test_the_ports_reach_the_container_only_through_its_children() -> None:
    """A depth-first pass, so a parent never reads a child it has not aggregated yet."""

    composite = find(wp.build_hosts(EC200A), EC200A[1]["instance_id"])

    assert composite.tty == ["COM5", "COM6"]


def test_interfaces_holding_a_port_are_jump_off_points() -> None:
    hosts = wp.build_hosts(EC200A)
    ports = [node.id for host in hosts for node in host.walk() if node.is_serial]

    # The composite device comes first because it is also a way in -- it is the node the
    # user would click to be offered the choice between COM5 and COM6, exactly as the
    # sysfs backend treats a multi-port device.
    assert ports == [
        EC200A[1]["instance_id"],
        EC200A[3]["instance_id"],
        EC200A[4]["instance_id"],
    ]


def test_the_root_hub_says_it_is_the_root() -> None:
    hub = wp.build_hosts(EC200A)[0]

    assert hub.label == "根集线器 USB Root Hub (USB 3.0)"


def test_interfaces_carry_their_own_number_separately_from_the_port() -> None:
    """An interface has no physical port, so the two numbers must not share a field."""

    composite = wp.build_hosts(EC200A)[0].children[0]

    assert [child.interface_number for child in composite.children] == [0, 2, 3]
    # The physical port is the hub port, and it is the same for every interface.
    assert [child.port_number for child in composite.children] == [4, 4, 4]


# ── roles ────────────────────────────────────────────────────────────────────


def test_a_driver_named_port_is_classified_but_ranked_below_a_descriptor() -> None:
    """A Windows friendly name is composed by the driver; the device did not say it."""

    node = find(wp.build_hosts(EC200A), EC200A[3]["instance_id"])
    role = node.roles[0]

    assert role.kind == "at"
    assert role.confidence == "medium"
    assert any("Windows 设备友好名" in line for line in role.basis)
    # The source is named, so the reader knows this was not the device's own string.
    assert any("由驱动或操作系统命名" in line for line in role.basis)


def test_the_class_triple_is_still_evidence_on_this_platform() -> None:
    """``Class_FF`` on the compatible ID reaches the classifier as ``FF/00/00``."""

    node = find(wp.build_hosts(EC200A), EC200A[3]["instance_id"])
    role = node.roles[0]

    assert any("FF/00/00" in line for line in role.basis)


def test_a_windows_service_name_matches_the_driver_table_despite_its_case() -> None:
    """PnP reports ``Rndis``; the driver tables are written lower case."""

    item = dict(EC200A[2], friendly="USB Ethernet Adapter")

    role = wp.build_hosts([item])[0].roles[0]

    assert role.kind == "data"
    assert any("网卡驱动" in line for line in role.basis)


def test_a_standard_function_name_on_a_vendor_class_is_reported_as_a_conflict() -> None:
    item = dict(EC200A[3], friendly="Quectel USB CDC ACM Data")

    role = wp.build_hosts([item])[0].roles[0]

    assert role.kind == "data"
    assert "证据不一致" in role.note


def test_a_vendor_interface_with_an_unhelpful_name_says_what_is_missing() -> None:
    item = dict(EC200A[3], friendly="Quectel USB Port", compatible_ids="USB\\Class_FF&SubClass_00&Prot_00")

    role = wp.build_hosts([item])[0].roles[0]

    assert role.kind == "unknown"
    assert role.confidence == "low"
    # Everything observed is still listed, so the reader can judge for themselves.
    assert any("FF/00/00" in line for line in role.basis)


# ── honesty about what this platform cannot provide ──────────────────────────


def test_no_node_ever_carries_a_descriptor() -> None:
    """The whole point of the degradation: nothing is filled in to look complete."""

    hosts = wp.build_hosts(EC200A)

    assert all(node.descriptors == [] for host in hosts for node in host.walk())


def test_collect_tree_degrades_with_a_reason_when_powershell_is_unavailable() -> None:
    """True on this machine: the manifest only applies to Windows."""

    tree = wp.collect_tree()

    assert tree.detail_level == m.DETAIL_TOPOLOGY
    assert tree.hosts == []
    assert tree.warnings
    assert "PowerShell" in tree.detail_note


def test_the_platform_note_says_descriptors_are_unavailable() -> None:
    assert "描述符" in wp.DETAIL_NOTE
    assert "不可用" in wp.DETAIL_NOTE


def test_find_node_maps_a_com_port_back_to_its_interface() -> None:
    hosts = wp.build_hosts(EC200A)

    assert wp.find_node(hosts, "com5").id == EC200A[3]["instance_id"]
    assert wp.find_node(hosts, "COM6").id == EC200A[4]["instance_id"]
    assert wp.find_node(hosts, "COM9") is None
    assert wp.find_node(hosts, "") is None


def test_selecting_the_composite_device_by_port_is_not_silently_done() -> None:
    """A COM port belongs to exactly one interface; the search must not widen."""

    hosts = wp.build_hosts(EC200A)
    node = wp.find_node(hosts, "COM5")

    assert node.kind == m.INTERFACE

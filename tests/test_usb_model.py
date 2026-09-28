"""The tree data model: lookups, the JSON contract and the text tree."""

from __future__ import annotations

import json

from src.usb import descriptors as d
from src.usb import model as m
from src.usb import roles as r


def role(kind: str = r.DIAG) -> r.InterfaceRole:
    return r.InterfaceRole(
        kind=kind, label=r.role_label(kind), confidence=r.HIGH, basis=["接口号 2", "iInterface"]
    )


def sample_tree() -> m.UsbTree:
    """A host controller with one hub, an occupied port and an empty one."""

    tty_interface = m.UsbNode(
        id="3-4.2:1.2",
        kind=m.INTERFACE,
        label="接口 2",
        usb_path="3-4.2",
        class_triple="FF/00/00",
        driver="option",
        tty=["ttyUSB1"],
        roles=[role()],
    )
    device = m.UsbNode(
        id="3-4.2",
        kind=m.DEVICE,
        label="Quectel EC200A",
        usb_path="3-4.2",
        bus=3,
        address=5,
        vid=0x2C7C,
        pid=0x6005,
        speed="480",
        product="Quectel EC200A",
        tty=["ttyUSB1"],
        children=[tty_interface],
    )
    occupied = m.UsbNode(
        id="3-4-port2", kind=m.PORT, label="端口 2", port_number=2, state="configured",
        children=[device],
    )
    empty = m.UsbNode(
        id="3-4-port1", kind=m.PORT, label="端口 1", port_number=1, state="not attached"
    )
    hub = m.UsbNode(
        id="3-4", kind=m.HUB, label="VMware USB Hub", usb_path="3-4",
        class_triple="09/00/01", tty=["ttyUSB1"], children=[empty, occupied],
    )
    host = m.UsbNode(
        id="usb3", kind=m.HOST, label="主机控制器 usb3", bus=3, speed="480", children=[hub]
    )
    return m.UsbTree(platform="linux", source="sysfs", hosts=[host])


def test_walk_reaches_every_node() -> None:
    tree = sample_tree()

    assert [node.id for node in tree.walk()] == [
        "usb3", "3-4", "3-4-port1", "3-4-port2", "3-4.2", "3-4.2:1.2",
    ]


def test_find_returns_the_node_by_id() -> None:
    tree = sample_tree()

    assert tree.find("3-4.2:1.2").driver == "option"
    assert tree.find("nope") is None


def test_a_hub_inherits_the_ports_of_its_devices() -> None:
    tree = sample_tree()

    assert tree.find("3-4").tty == ["ttyUSB1"]


def test_tty_nodes_are_the_jump_off_points() -> None:
    tree = sample_tree()

    assert [node.id for node in tree.tty_nodes()] == ["3-4.2", "3-4.2:1.2"]
    assert all(node.is_serial for node in tree.tty_nodes())


def test_a_hub_carrying_a_tty_is_not_itself_a_jump_off_point() -> None:
    """A hub aggregates its descendants' ports; opening a session needs one port."""

    tree = sample_tree()

    assert tree.find("3-4").tty == ["ttyUSB1"]
    assert not tree.find("3-4").is_serial
    assert not tree.find("3-4-port2").is_serial


def test_an_empty_port_is_not_a_jump_off_point() -> None:
    assert not sample_tree().find("3-4-port1").is_serial


def test_vid_pid_renders_only_when_both_halves_are_known() -> None:
    assert sample_tree().find("3-4.2").vid_pid == "2c7c:6005"
    assert sample_tree().find("3-4").vid_pid == ""


# ── JSON ─────────────────────────────────────────────────────────────────────


def test_the_tree_serialises_to_plain_json() -> None:
    payload = sample_tree().to_dict()

    round_tripped = json.loads(json.dumps(payload, ensure_ascii=False))

    assert round_tripped["platform"] == "linux"
    assert round_tripped["detail_level"] == "full"
    assert round_tripped["hosts"][0]["kind"] == "host"


def test_empty_fields_are_left_out_rather_than_sent_as_blanks() -> None:
    payload = sample_tree().find("3-4-port1").to_dict()

    assert payload["state"] == "not attached"
    assert "vid" not in payload
    assert "tty" not in payload
    assert "driver" not in payload


def test_roles_travel_with_the_node_that_owns_them() -> None:
    payload = sample_tree().find("3-4.2:1.2").to_dict()

    assert payload["roles"][0]["kind"] == r.DIAG
    assert payload["roles"][0]["confidence"] == r.HIGH
    assert payload["roles"][0]["basis"]


def test_descriptors_can_be_left_out_without_reshaping_the_payload() -> None:
    node = m.UsbNode(
        id="3-3.1", kind=m.DEVICE, label="CH343",
        descriptors=d.parse_descriptors(bytes([4, 0x7E, 0xAA, 0xBB])),
    )

    assert "descriptors" in node.to_dict()
    assert "descriptors" not in node.to_dict(include_descriptors=False)


def test_a_degraded_tree_says_why_in_the_payload() -> None:
    tree = m.UsbTree(
        platform="windows",
        source="pnp",
        detail_level=m.DETAIL_TOPOLOGY,
        detail_note="当前平台不提供原始描述符",
    )

    payload = tree.to_dict()

    assert payload["detail_level"] == "topology"
    assert payload["detail_note"] == "当前平台不提供原始描述符"


def test_warnings_are_omitted_when_there_are_none() -> None:
    assert "warnings" not in sample_tree().to_dict()


# ── text tree ────────────────────────────────────────────────────────────────


def test_empty_ports_are_hidden_by_default() -> None:
    text = sample_tree().format_text()

    assert "3-4-port1" not in text
    assert "端口 2" in text


def test_all_ports_shows_the_empty_ones() -> None:
    text = sample_tree().format_text(show_empty_ports=True)

    assert "端口 1" in text
    assert "not attached" in text


def test_the_text_tree_shows_the_role_and_its_basis() -> None:
    text = sample_tree().format_text()

    assert "诊断口（DM）" in text
    assert "iInterface" in text
    assert "2c7c:6005" in text
    assert "driver=option" in text


def test_the_detail_note_is_appended_to_the_text_tree() -> None:
    tree = sample_tree()
    tree.detail_note = "descriptors 不可读，仅显示拓扑。"

    assert tree.format_text().endswith("descriptors 不可读，仅显示拓扑。")


def test_an_empty_tree_says_so_rather_than_printing_nothing() -> None:
    tree = m.UsbTree(platform="linux", source="sysfs")

    assert tree.format_text() == "未发现 USB 设备。"


def test_an_empty_tree_with_a_reason_prints_the_reason() -> None:
    tree = m.UsbTree(
        platform="linux", source="sysfs", detail_level=m.DETAIL_TOPOLOGY,
        detail_note="/sys/bus/usb/devices 不存在",
    )

    assert tree.format_text() == "/sys/bus/usb/devices 不存在"


# ── caveats ──────────────────────────────────────────────────────────────────
#
# These two fields exist to stop a partial picture being read as a whole one, and
# they only do that if something displays them. The display is what these pin: the
# backend setting the field was already covered.


def test_a_configuration_note_reaches_the_text_tree() -> None:
    tree = sample_tree()
    tree.configuration_note = "描述符仅覆盖当前配置（该设备有 3 个配置）。"

    assert tree.configuration_note in tree.format_text()


def test_enumeration_warnings_reach_the_text_tree() -> None:
    tree = sample_tree()
    tree.warnings = ["3-4.1:1.0 的 driver 链接不可读"]

    text = tree.format_text()

    assert "3-4.1:1.0 的 driver 链接不可读" in text


def test_every_caveat_reaches_the_json() -> None:
    tree = sample_tree()
    tree.configuration_note = "仅当前配置"
    tree.warnings = ["读不到 X"]

    payload = tree.to_dict()

    assert payload["configuration_note"] == "仅当前配置"
    assert payload["warnings"] == ["读不到 X"]


def test_the_caveats_keep_the_detail_note_first() -> None:
    """Order is the page's reading order, and it starts with the platform's own note."""

    tree = sample_tree()
    tree.detail_note = "平台说明"
    tree.configuration_note = "配置说明"
    tree.warnings = ["警告一"]

    assert tree.caveats() == ["平台说明", "配置说明", "枚举警告：警告一"]

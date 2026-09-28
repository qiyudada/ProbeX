"""``probex usb``: the three output modes and the flags that shape them.

The tree is built from :mod:`src.usb.model` objects rather than from a fake ``/sys``,
because what is under test here is the command's rendering and exit behaviour. The
backend that reads sysfs is covered by ``test_usb_sysfs_backend.py``; reproducing its
fixture here would test the same parsing twice and the output once.

Exact strings are asserted only where they are the point -- the role label, the evidence
line, the degradation note. Everything else checks structure, so restyling the tables
does not fail the suite.
"""

from __future__ import annotations

import json

import pytest
from typer.testing import CliRunner

from src import cli
from src.usb import descriptors as d
from src.usb import model as m
from src.usb.roles import DIAG, InterfaceRole

runner = CliRunner()

#: One device on port 2, one empty port, one interface holding a tty.
BLOB = bytes.fromhex("""
09 04 00 00 01 ff 00 00 00
07 05 81 02 00 02 00
""")


def sample_tree(*, detail_level: str = m.DETAIL_FULL, include_descriptors: bool = True) -> m.UsbTree:
    role = InterfaceRole(
        kind=DIAG,
        label="诊断口（DM）",
        confidence="high",
        basis=['接口号 2', 'iInterface="Marvell DIAG"（设备自述的接口功能）'],
        note="示例提示",
    )
    iface = m.UsbNode(
        id="1-2:1.2",
        kind=m.INTERFACE,
        label="接口 2（Marvell DIAG）",
        usb_path="1-2",
        interface_number=2,
        class_triple="FF/00/00",
        driver="option",
        tty=["ttyUSB1"],
        roles=[role],
        descriptors=d.parse_descriptors(BLOB) if include_descriptors else [],
    )
    device = m.UsbNode(
        id="1-2",
        kind=m.DEVICE,
        label="EC200A-CNAA",
        usb_path="1-2",
        bus=1,
        address=5,
        port_number=2,
        vid=0x2C7C,
        pid=0x6005,
        manufacturer="Quectel",
        product="EC200A-CNAA",
        serial="ABC123",
        tty=["ttyUSB1"],
        notes=["设备 1-2 报告 3 个配置，此处仅显示当前配置。"],
        children=[iface],
    )
    empty = m.UsbNode(id="usb1-port1", kind=m.PORT, label="端口 1", port_number=1, state="not attached")
    occupied = m.UsbNode(
        id="usb1-port2",
        kind=m.PORT,
        label="端口 2",
        port_number=2,
        state="configured",
        tty=["ttyUSB1"],
        children=[device],
    )
    hub = m.UsbNode(
        id="usb1",
        kind=m.HUB,
        label="根集线器 usb1",
        vid=0x1D6B,
        pid=0x0002,
        class_triple="09/00/00",
        tty=["ttyUSB1"],
        children=[empty, occupied],
    )
    host = m.UsbNode(
        id="host:usb1", kind=m.HOST, label="主机控制器 usb1", bus=1, children=[hub]
    )
    return m.UsbTree(
        platform="linux",
        source="sysfs",
        hosts=[host],
        detail_level=detail_level,
        detail_note="读不到描述符，当前仅有拓扑信息。",
    )


@pytest.fixture
def fake_backend(monkeypatch: pytest.MonkeyPatch) -> None:
    """Answer every ``collect_usb_tree`` call with the sample tree."""

    monkeypatch.setattr(cli, "collect_usb_tree", lambda **_kwargs: sample_tree())


# ── the default text tree ────────────────────────────────────────────────────


def test_the_tree_shows_the_host_and_the_root_hub(fake_backend: None) -> None:
    result = runner.invoke(cli.app, ["usb"])

    assert result.exit_code == 0
    assert "主机控制器 usb1" in result.stdout
    assert "根集线器 usb1" in result.stdout


def test_each_interface_shows_its_role_with_the_evidence(fake_backend: None) -> None:
    """The whole reason the feature exists: a label a reader can check."""

    result = runner.invoke(cli.app, ["usb"])

    assert "诊断口（DM）" in result.stdout
    assert "iInterface=" in result.stdout


def test_empty_ports_are_hidden_by_default(fake_backend: None) -> None:
    """A machine with a few hubs is mostly empty ports, and they say nothing."""

    result = runner.invoke(cli.app, ["usb"])

    assert "端口 2" in result.stdout
    assert "端口 1" not in result.stdout


def test_all_ports_shows_the_empty_ones(fake_backend: None) -> None:
    result = runner.invoke(cli.app, ["usb", "--all-ports"])

    assert "端口 1" in result.stdout
    assert "not attached" in result.stdout


def test_a_ports_ttys_are_shown(fake_backend: None) -> None:
    result = runner.invoke(cli.app, ["usb"])

    assert "ttyUSB1" in result.stdout


def test_a_note_on_the_tree_is_shown_with_the_tree(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """The degradation has to reach the reader, not just the JSON."""

    monkeypatch.setattr(
        cli, "collect_usb_tree", lambda **_kwargs: sample_tree(detail_level=m.DETAIL_TOPOLOGY)
    )

    result = runner.invoke(cli.app, ["usb"])

    assert "读不到描述符" in result.stdout


# ── --json ───────────────────────────────────────────────────────────────────


def test_json_is_a_single_parseable_document(fake_backend: None) -> None:
    result = runner.invoke(cli.app, ["usb", "--json"])

    payload = json.loads(result.stdout)
    assert payload["platform"] == "linux"
    assert payload["detail_level"] == "full"
    assert [host["id"] for host in payload["hosts"]] == ["host:usb1"]


def test_json_carries_the_role_and_its_basis(fake_backend: None) -> None:
    payload = json.loads(runner.invoke(cli.app, ["usb", "--json"]).stdout)

    iface = payload["hosts"][0]["children"][0]["children"][1]["children"][0]["children"][0]
    assert iface["id"] == "1-2:1.2"
    assert iface["roles"][0]["kind"] == DIAG
    assert iface["roles"][0]["confidence"] == "high"
    assert iface["roles"][0]["basis"]


def test_json_omits_fields_the_node_does_not_have(fake_backend: None) -> None:
    """A key with an empty value would read as "measured and found empty"."""

    payload = json.loads(runner.invoke(cli.app, ["usb", "--json"]).stdout)
    hub = payload["hosts"][0]["children"][0]

    assert "driver" not in hub
    assert "descriptors" not in hub
    assert "roles" not in hub


def test_no_descriptors_drops_the_blob_but_keeps_the_roles(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """A caller preference, so the detail level stays ``full``."""

    monkeypatch.setattr(
        cli,
        "collect_usb_tree",
        lambda **kwargs: sample_tree(include_descriptors=not kwargs["include_descriptors"]),
    )

    payload = json.loads(runner.invoke(cli.app, ["usb", "--json", "--no-descriptors"]).stdout)

    assert payload["detail_level"] == "full"
    iface = payload["hosts"][0]["children"][0]["children"][1]["children"][0]["children"][0]
    assert "descriptors" not in iface
    assert iface["roles"][0]["kind"] == DIAG


# ── --details ────────────────────────────────────────────────────────────────


def test_details_shows_the_facts_and_the_basis(fake_backend: None) -> None:
    result = runner.invoke(cli.app, ["usb", "--details", "1-2:1.2"])

    assert result.exit_code == 0
    assert "诊断口（DM）" in result.stdout
    assert "依据" in result.stdout
    assert "示例提示" in result.stdout


def test_details_renders_descriptor_field_tables(fake_backend: None) -> None:
    result = runner.invoke(cli.app, ["usb", "--details", "1-2:1.2"])

    assert "INTERFACE" in result.stdout
    assert "ENDPOINT" in result.stdout
    assert "bInterfaceNumber" in result.stdout
    assert "bEndpointAddress" in result.stdout


def test_details_shows_the_devices_own_notes(fake_backend: None) -> None:
    result = runner.invoke(cli.app, ["usb", "--details", "1-2"])

    assert "3 个配置" in result.stdout


def test_details_json_is_the_node_alone(fake_backend: None) -> None:
    payload = json.loads(runner.invoke(cli.app, ["usb", "--details", "1-2", "--json"]).stdout)

    assert payload["id"] == "1-2"
    assert payload["product"] == "EC200A-CNAA"
    assert "hosts" not in payload


def test_details_says_why_when_descriptors_are_missing(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    monkeypatch.setattr(
        cli, "collect_usb_tree", lambda **_kwargs: sample_tree(detail_level=m.DETAIL_TOPOLOGY)
    )

    result = runner.invoke(cli.app, ["usb", "--details", "1-2"])

    assert "读不到描述符" in result.stdout


def test_an_unknown_node_id_exits_nonzero_and_lists_the_real_ones(fake_backend: None) -> None:
    """The id came from an earlier listing, so the useful response is the valid list."""

    result = runner.invoke(cli.app, ["usb", "--details", "nope"])

    assert result.exit_code == 1
    assert "未找到节点 nope" in result.stdout
    assert "host:usb1" in result.stdout
    assert "1-2:1.2" in result.stdout

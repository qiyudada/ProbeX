"""Role identification: which evidence wins, and what gets reported alongside it.

The fixtures are the interfaces actually present on the development machine (a Quectel
EC200A and a WCH CH343), captured from sysfs, because the interesting cases are the ones
real hardware produces: an interface whose string descriptor is the only thing that
names it, one whose string contradicts its class code, and one where nothing on the wire
says anything at all.
"""

from __future__ import annotations

import inspect

import pytest

from src.usb import roles as r
from src.usb.compositions import InterfaceComposition, ModuleComposition


def ec200a_interface(number: int, string: str, driver: str = "option") -> r.InterfaceFacts:
    """A vendor-specific serial interface, the shape all four EC200A ttys share."""

    return r.InterfaceFacts(
        interface_number=number,
        class_code=0xFF,
        subclass=0x00,
        protocol=0x00,
        interface_string=string,
        driver=driver,
    )


# ── evidence 1: the interface string descriptor ──────────────────────────────


def test_device_declared_string_decides_the_role() -> None:
    role = r.classify_interface(ec200a_interface(2, "Marvell DIAG"))

    assert role.kind == r.DIAG
    assert role.confidence == r.HIGH
    assert 'iInterface="Marvell DIAG"' in role.format_basis()


@pytest.mark.parametrize(
    ("string", "kind"),
    [
        ("Marvell DIAG", r.DIAG),
        ("DM Port", r.DIAG),
        ("AT Port", r.AT),
        ("NMEA", r.NMEA),
        ("GNSS Receiver", r.NMEA),
        ("Modem", r.MODEM),
        ("ADB Interface", r.ADB),
        ("Bluetooth", r.BLUETOOTH),
        ("Audio", r.AUDIO),
        ("Mass Storage", r.STORAGE),
        ("HID Keyboard", r.HID),
        ("RNDIS Ethernet Data", r.DATA),
    ],
)
def test_interface_string_keywords(string: str, kind: str) -> None:
    role = r.classify_interface(ec200a_interface(1, string))

    assert role.kind == kind


def test_at_is_matched_on_word_boundaries_not_substrings() -> None:
    """``DATA`` contains ``AT``; matching loosely would label every data port an AT port."""

    role = r.classify_interface(ec200a_interface(1, "CDC ACM Data"))

    assert role.kind == r.DATA
    assert role.kind != r.AT


def test_the_string_is_reported_verbatim_so_the_reader_can_check_it() -> None:
    role = r.classify_interface(ec200a_interface(2, "Marvell DIAG"))

    assert any("Marvell DIAG" in line for line in role.basis)


def test_an_unrecognised_string_is_recorded_rather_than_discarded() -> None:
    role = r.classify_interface(ec200a_interface(1, "Vendor Thing 9000"))

    assert any("Vendor Thing 9000" in line for line in role.basis)


# ── evidence 2: the class triple ─────────────────────────────────────────────


@pytest.mark.parametrize(
    ("triple", "kind"),
    [
        ((0x09, 0x00, 0x00), r.HUB),
        ((0x02, 0x02, 0x01), r.AT),
        ((0x0A, 0x00, 0x00), r.DATA),
        ((0x08, 0x06, 0x50), r.STORAGE),
        ((0x03, 0x01, 0x01), r.HID),
        ((0x01, 0x01, 0x00), r.AUDIO),
        ((0x07, 0x01, 0x02), r.PRINTER),
        ((0x0E, 0x01, 0x00), r.VIDEO),
        ((0xE0, 0x01, 0x01), r.BLUETOOTH),
    ],
)
def test_standard_class_triples(triple: tuple[int, int, int], kind: str) -> None:
    facts = r.InterfaceFacts(
        interface_number=0, class_code=triple[0], subclass=triple[1], protocol=triple[2]
    )

    role = r.classify_interface(facts)

    assert role.kind == kind
    assert role.confidence == r.HIGH
    assert any("接口类别" in line for line in role.basis)


def test_vendor_specific_class_claims_nothing_but_is_still_recorded() -> None:
    role = r.classify_interface(r.InterfaceFacts(interface_number=3, class_code=0xFF))

    assert any("厂商自定义" in line for line in role.basis)


# ── evidence 3: the bound driver ─────────────────────────────────────────────


@pytest.mark.parametrize(
    "driver", ["ftdi_sio", "cp210x", "ch341", "pl2303", "ti_usb_3410_5052"]
)
def test_bridge_drivers_settle_the_interface(driver: str) -> None:
    role = r.classify_interface(
        r.InterfaceFacts(interface_number=0, class_code=0xFF, subclass=0xFF, driver=driver)
    )

    assert role.kind == r.BRIDGE
    assert role.confidence == r.HIGH
    assert driver in role.format_basis()


@pytest.mark.parametrize("driver", ["option", "qcserial", "usbserial"])
def test_vendor_serial_drivers_confirm_a_serial_port_and_no_more(driver: str) -> None:
    role = r.classify_interface(
        r.InterfaceFacts(interface_number=3, class_code=0xFF, driver=driver)
    )

    assert role.kind == r.UNKNOWN
    assert role.label == r.VENDOR_SERIAL_LABEL
    assert "串口" in role.label


def test_a_certain_driver_behind_an_empty_label_still_reads_as_low_confidence() -> None:
    """The label claims nothing, so its confidence must not claim certainty."""

    role = r.classify_interface(
        r.InterfaceFacts(interface_number=3, class_code=0xFF, driver="option")
    )

    assert role.confidence == r.LOW


@pytest.mark.parametrize("driver", ["rndis_host", "cdc_ether", "qmi_wwan", "cdc_mbim"])
def test_network_drivers(driver: str) -> None:
    role = r.classify_interface(r.InterfaceFacts(interface_number=0, driver=driver))

    assert role.kind == r.ETHERNET


def test_cdc_acm_driver() -> None:
    role = r.classify_interface(r.InterfaceFacts(interface_number=0, driver="cdc_acm"))

    assert role.kind == r.CDC_ACM


def test_an_unbound_interface_says_so_in_its_basis() -> None:
    role = r.classify_interface(r.InterfaceFacts(interface_number=0, class_code=0xFF))

    assert any("未绑定驱动" in line for line in role.basis)


# ── evidence 4: the composition table ────────────────────────────────────────

EC200A_TABLE = ModuleComposition(
    vid_pid="2c7c:6005",
    name="Quectel EC200A",
    interfaces={
        3: InterfaceComposition(role=r.DIAG, label="诊断口（DM）", note="手册第 3 章"),
    },
    source="用户提供的模块手册 2026-09",
)


def test_composition_table_labels_what_descriptors_cannot() -> None:
    role = r.classify_interface(ec200a_interface(3, ""), composition=EC200A_TABLE)

    assert role.kind == r.DIAG
    assert role.confidence == r.MEDIUM


def test_composition_evidence_carries_its_source_into_the_basis() -> None:
    role = r.classify_interface(ec200a_interface(3, ""), composition=EC200A_TABLE)

    assert "用户提供的模块手册 2026-09" in role.format_basis()
    assert "Quectel EC200A" in role.format_basis()


def test_composition_is_only_consulted_when_the_descriptors_cannot_decide() -> None:
    """The device saying "Marvell DIAG" outranks a table saying something else."""

    conflicting = ModuleComposition(
        vid_pid="2c7c:6005",
        name="Quectel EC200A",
        interfaces={2: InterfaceComposition(role=r.NMEA, label="定位口")},
        source="一张过时的表",
    )

    role = r.classify_interface(ec200a_interface(2, "Marvell DIAG"), composition=conflicting)

    assert role.kind == r.DIAG
    # The losing evidence is still recorded rather than dropped.
    assert "一张过时的表" in role.format_basis()


def test_a_composition_entry_for_another_interface_number_is_ignored() -> None:
    role = r.classify_interface(ec200a_interface(4, ""), composition=EC200A_TABLE)

    assert role.kind == r.UNKNOWN


# ── conflicts and dead ends ──────────────────────────────────────────────────


def test_a_standard_claim_on_a_vendor_class_is_flagged_as_a_conflict() -> None:
    """The real EC200A interface 4: string says CDC-ACM, class says vendor-specific."""

    role = r.classify_interface(ec200a_interface(4, "CDC ACM Data"))

    assert "证据不一致" in role.note
    # Both sides are kept.
    assert any("CDC ACM Data" in line for line in role.basis)
    assert any("厂商自定义" in line for line in role.basis)


def test_a_vendor_label_on_a_vendor_class_is_not_a_conflict() -> None:
    """"Marvell DIAG" is the vendor's own word for its own interface -- nothing clashes."""

    role = r.classify_interface(ec200a_interface(2, "Marvell DIAG"))

    assert role.note == ""


def test_two_opposing_standard_claims_are_both_reported() -> None:
    facts = r.InterfaceFacts(
        interface_number=0, class_code=0x08, subclass=0x06, protocol=0x50,
        interface_string="RNDIS Ethernet Data",
    )

    role = r.classify_interface(facts)

    assert "证据不一致" in role.note
    assert "大容量存储" in role.note or "存储" in role.note


def test_nothing_known_at_all_still_lists_everything_observed() -> None:
    role = r.classify_interface(r.InterfaceFacts(interface_number=5, class_code=0xFF))

    assert role.kind == r.UNKNOWN
    assert role.confidence == r.LOW
    assert role.label == r.role_label(r.UNKNOWN)
    assert "接口号 5" in role.format_basis()
    assert any("FF/00/00" in line for line in role.basis)


def test_an_interface_is_never_left_without_a_basis() -> None:
    for facts in (
        r.InterfaceFacts(interface_number=0),
        r.InterfaceFacts(interface_number=0, class_code=0xFF, driver="option"),
        ec200a_interface(2, "Marvell DIAG"),
    ):
        assert r.classify_interface(facts).basis


def test_to_dict_is_json_shaped() -> None:
    payload = r.classify_interface(ec200a_interface(2, "Marvell DIAG")).to_dict()

    assert payload["kind"] == r.DIAG
    assert payload["confidence"] == r.HIGH
    assert isinstance(payload["basis"], list)
    assert payload["basis"][0] == "接口号 2"


def test_unknown_role_kind_has_a_label_for_every_kind_the_module_defines() -> None:
    for kind in (r.AT, r.DIAG, r.NMEA, r.MODEM, r.DATA, r.ETHERNET, r.BRIDGE, r.CDC_ACM,
                 r.ADB, r.BLUETOOTH, r.AUDIO, r.STORAGE, r.HID, r.HUB, r.VIDEO,
                 r.PRINTER, r.UNKNOWN):
        assert r.role_label(kind)


def test_every_role_a_string_rule_can_produce_has_a_label() -> None:
    for rule in r._STRING_RULES:
        assert r.role_label(rule.kind) or rule.label, rule.pattern


# ── the standing constraint ──────────────────────────────────────────────────


def test_role_identification_never_opens_a_port_to_probe_it() -> None:
    """Deciding a port's purpose by sending ``AT`` to it would reset real modules.

    This is the one behaviour the whole package documents as forbidden, so it gets a
    test that fails if anyone ever adds it.
    """

    source = inspect.getsource(r)

    for forbidden in ("import serial", "pyserial", "serial.Serial", "from serial"):
        assert forbidden not in source
    assert "绝不" in r.__doc__ or "never" in r.__doc__.lower()

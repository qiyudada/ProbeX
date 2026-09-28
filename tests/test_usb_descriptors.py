"""Descriptor parsing, pinned against real captured blobs.

Both fixtures were read from ``/sys/bus/usb/devices/<dev>/descriptors`` on the
development machine and inlined as hex, because ``/sys`` is live and a test that reads it
would pass or fail depending on what is plugged in. Between them they cover every shape
the parser has to handle: device, configuration, IAD, interface, all four CDC functional
descriptor sub-types, interrupt and bulk endpoints.
"""

from __future__ import annotations

import pytest

from src.usb import descriptors as d

#: Quectel EC200A (2c7c:6005) on bus 3, port 4.2. 162 bytes: device descriptor,
#: configuration, an interface association, 5 interfaces, 4 CDC functional
#: descriptors and 9 endpoints (1 + 2 + 2 + 2 + 2).
EC200A_HEX = """
12 01 00 02 ef 02 01 40 7c 2c 05 60 18 03 02 03 04 01
09 02 90 00 05 01 00 e0 01
08 0b 00 02 e0 01 03 07
09 04 00 00 01 e0 01 03 05
05 24 00 10 01
05 24 01 00 01
04 24 02 00
05 24 06 00 01
07 05 82 03 08 00 09
09 04 01 00 02 0a 00 00 06
07 05 81 02 00 02 00
07 05 01 02 00 02 00
09 04 02 00 02 ff 00 00 08
07 05 83 02 00 02 00
07 05 02 02 00 02 00
09 04 03 00 02 ff 00 00 00
07 05 84 02 00 02 00
07 05 03 02 00 02 00
09 04 04 00 02 ff 00 00 0b
07 05 85 02 00 02 00
07 05 04 02 00 02 00
"""

#: WCH CH343 (1a86:55d4) on bus 3, port 3.1. 85 bytes: the textbook CDC-ACM layout --
#: a control interface carrying all four standard functional descriptors, plus a data
#: interface with a bulk pair.
CH343_HEX = """
12 01 10 01 02 00 00 08 86 1a d4 55 44 04 00 02 03 01
09 02 43 00 02 01 00 a0 44
09 04 00 00 01 02 02 01 00
05 24 00 10 01
05 24 01 00 01
04 24 02 02
05 24 06 00 01
07 05 83 03 10 00 01
09 04 01 00 02 0a 00 00 00
07 05 02 02 20 00 00
07 05 82 02 40 00 00
"""


def blob(hex_text: str) -> bytes:
    return bytes.fromhex(hex_text)


def field(descriptor: d.UsbDescriptor, name: str) -> d.DescriptorField:
    for item in descriptor.fields:
        if item.name == name:
            return item
    raise AssertionError(f"{descriptor.type_name} has no field {name!r}")


def field_names(descriptor: d.UsbDescriptor) -> list[str]:
    return [item.name for item in descriptor.fields]


# ── the real blobs ───────────────────────────────────────────────────────────


def test_ec200a_parses_its_whole_blob_without_leftover_bytes() -> None:
    parsed = d.flatten(d.parse_descriptors(blob(EC200A_HEX)))

    assert len(parsed) == 21
    assert sum(item.length for item in parsed) == 162
    assert [item.offset for item in parsed] == sorted(item.offset for item in parsed)


def test_ec200a_device_descriptor() -> None:
    device = d.parse_descriptors(blob(EC200A_HEX))[0]

    assert device.type_name == "DEVICE"
    assert field(device, "idVendor").value == str(0x2C7C)
    assert field(device, "idProduct").value == str(0x6005)
    assert field(device, "bcdUSB").value == "2.00"
    assert field(device, "bcdDevice").value == "3.18"
    assert field(device, "bMaxPacketSize0").value == "64"
    assert "Miscellaneous" in field(device, "bDeviceClass").note


def test_ec200a_configuration_wraps_everything_after_it() -> None:
    tree = d.parse_descriptors(blob(EC200A_HEX))
    config = tree[1]

    assert config.type_name == "CONFIGURATION"
    assert field(config, "wTotalLength").value == "144"
    assert field(config, "bNumInterfaces").value == "5"
    assert field(config, "bMaxPower").value == "2"
    # The IAD and the five interfaces are all nested inside the configuration.
    kinds = [child.type_code for child in config.children]
    assert kinds == [d.INTERFACE_ASSOCIATION, d.INTERFACE, d.INTERFACE, d.INTERFACE,
                     d.INTERFACE, d.INTERFACE]


def test_ec200a_endpoints_nest_under_their_interface() -> None:
    config = d.parse_descriptors(blob(EC200A_HEX))[1]
    interfaces = [child for child in config.children if child.type_code == d.INTERFACE]

    assert [len(d.endpoint_descriptors(item)) for item in interfaces] == [1, 2, 2, 2, 2]
    assert sum(len(d.endpoint_descriptors(item)) for item in interfaces) == 9


def test_ec200a_interface_five_is_vendor_specific_with_no_string() -> None:
    config = d.parse_descriptors(blob(EC200A_HEX))[1]
    interfaces = [child for child in config.children if child.type_code == d.INTERFACE]
    third = interfaces[3]

    assert field(third, "bInterfaceNumber").value == "3"
    assert field(third, "bInterfaceClass").value == "255"
    assert "Vendor Specific" in field(third, "bInterfaceClass").note
    # iInterface == 0 is what forces the role logic onto weaker evidence.
    assert field(third, "iInterface").value == "0"


def test_ec200a_interface_association() -> None:
    config = d.parse_descriptors(blob(EC200A_HEX))[1]
    iad = config.children[0]

    assert iad.type_name == "INTERFACE_ASSOCIATION"
    assert field(iad, "bFirstInterface").value == "0"
    assert field(iad, "bInterfaceCount").value == "2"
    assert "Wireless Controller" in field(iad, "bFunctionClass").note


def test_ec200a_interface_string_indices_differ_per_interface() -> None:
    """The four vendor interfaces are indistinguishable by class alone."""

    config = d.parse_descriptors(blob(EC200A_HEX))[1]
    interfaces = [child for child in config.children if child.type_code == d.INTERFACE]

    assert [field(item, "iInterface").value for item in interfaces] == ["5", "6", "8", "0", "11"]
    # Interfaces 2, 3 and 4 share one class triple; only iInterface separates them.
    triples = {
        (field(item, "bInterfaceClass").value,
         field(item, "bInterfaceSubClass").value,
         field(item, "bInterfaceProtocol").value)
        for item in interfaces[2:]
    }
    assert triples == {("255", "0", "0")}


def test_ec200a_interrupt_endpoint_is_decoded_as_interrupt() -> None:
    config = d.parse_descriptors(blob(EC200A_HEX))[1]
    control = config.children[1]
    endpoint = d.endpoint_descriptors(control)[0]

    assert field(endpoint, "bEndpointAddress").value == "0x82"
    assert "IN (device to host)" in field(endpoint, "bEndpointAddress").note
    assert field(endpoint, "bmAttributes").note == "Interrupt"
    assert field(endpoint, "wMaxPacketSize").value == "8"
    assert field(endpoint, "bInterval").value == "9"


def test_ch343_device_descriptor_reports_a_usb_1_10_device() -> None:
    device = d.parse_descriptors(blob(CH343_HEX))[0]

    assert field(device, "bcdUSB").value == "1.10"
    assert field(device, "idVendor").value == str(0x1A86)
    assert field(device, "idProduct").value == str(0x55D4)
    assert field(device, "bcdDevice").value == "4.44"
    assert field(device, "bNumConfigurations").value == "1"


def test_ch343_configuration_attributes_and_power() -> None:
    config = d.parse_descriptors(blob(CH343_HEX))[1]

    # 0xa0 is bit 7 (reserved, always set) plus bit 5 -- remote wakeup but *not*
    # self-powered, which would need bit 6.
    assert field(config, "bmAttributes").value == "160"
    assert "remote wakeup" in field(config, "bmAttributes").note
    assert "self-powered" not in field(config, "bmAttributes").note
    assert field(config, "bMaxPower").value == "136"


def test_ch343_control_interface_declares_cdc_acm() -> None:
    config = d.parse_descriptors(blob(CH343_HEX))[1]
    control = config.children[0]

    assert field(control, "bInterfaceNumber").value == "0"
    assert field(control, "bInterfaceClass").note.startswith("Communications (CDC)")
    assert field(control, "bInterfaceSubClass").value == "2"


def test_ch343_carries_the_four_standard_cdc_functional_descriptors() -> None:
    """0x24 must dispatch on the sub-type byte, or every one of these decodes wrong."""

    config = d.parse_descriptors(blob(CH343_HEX))[1]
    functional = [child for child in config.children[0].children if child.type_code == d.CS_INTERFACE]

    assert len(functional) == 4
    assert [field(item, "bDescriptorSubtype").note for item in functional] == [
        "Header Functional Descriptor",
        "Call Management Functional Descriptor",
        "Abstract Control Management Functional Descriptor",
        "Union Functional Descriptor",
    ]
    # Each sub-type brings its own fields -- proof the dispatch actually ran.
    assert field(functional[0], "bcdCDC").value == "1.10"
    assert field_names(functional[1]) == ["bLength", "bDescriptorType", "bDescriptorSubtype",
                                          "bmCapabilities", "bDataInterface"]
    assert field_names(functional[2]) == ["bLength", "bDescriptorType", "bDescriptorSubtype",
                                          "bmCapabilities"]
    assert field_names(functional[3]) == ["bLength", "bDescriptorType", "bDescriptorSubtype",
                                          "bControlInterface", "bSubordinateInterface[0]"]


def test_ch343_acm_capabilities_name_the_supported_requests() -> None:
    config = d.parse_descriptors(blob(CH343_HEX))[1]
    functional = [child for child in config.children[0].children if child.type_code == d.CS_INTERFACE]

    assert "line coding/control" in field(functional[2], "bmCapabilities").note


def test_ch343_union_points_at_the_data_interface() -> None:
    config = d.parse_descriptors(blob(CH343_HEX))[1]
    union = [child for child in config.children[0].children if child.type_code == d.CS_INTERFACE][3]

    assert field(union, "bControlInterface").value == "0"
    assert field(union, "bSubordinateInterface[0]").value == "1"


def test_ch343_data_interface_holds_the_bulk_pair() -> None:
    config = d.parse_descriptors(blob(CH343_HEX))[1]
    data = config.children[1]
    endpoints = d.endpoint_descriptors(data)

    assert field(data, "bInterfaceClass").note == "CDC Data"
    assert [field(item, "bEndpointAddress").value for item in endpoints] == ["0x02", "0x82"]
    assert {field(item, "bmAttributes").note for item in endpoints} == {"Bulk"}


# ── malformed input ──────────────────────────────────────────────────────────


def test_empty_blob_yields_no_descriptors() -> None:
    assert d.parse_descriptors(b"") == []


def test_unknown_type_degrades_instead_of_raising() -> None:
    parsed = d.parse_descriptors(bytes([4, 0x7E, 0xAA, 0xBB]))

    assert len(parsed) == 1
    assert parsed[0].type_name == "UNKNOWN (0x7E)"
    assert parsed[0].raw_hex == "04 7E AA BB"
    assert [item.name for item in parsed[0].fields] == ["bLength", "bDescriptorType"]
    assert "0x7E" in parsed[0].note


def test_truncated_descriptor_is_reported_not_swallowed() -> None:
    """A declared length past the end of the blob keeps the header and says so."""

    parsed = d.parse_descriptors(bytes([18, 0x01, 0x00, 0x02]))

    assert len(parsed) == 1
    assert parsed[0].type_name == "DEVICE"
    assert "exceeds" in parsed[0].note
    # Little-endian, so the two bytes that did survive still decode, zero-padded.
    assert field(parsed[0], "bcdUSB").value == "2.00"


def test_impossible_length_stops_the_walk() -> None:
    parsed = d.parse_descriptors(bytes([0, 0x01, 0x00, 0x00]))

    assert len(parsed) == 1
    assert parsed[0].type_name == "MALFORMED"
    assert "bLength=0" in parsed[0].note


def test_a_description_that_ends_early_is_still_returned() -> None:
    """The first descriptor parses even though a later one is cut short."""

    good = bytes.fromhex("12 01 00 02 ef 02 01 40 7c 2c 05 60 18 03 02 03 04 01")
    parsed = d.parse_descriptors(good + bytes([9, 0x02, 0x09]))

    assert [item.type_name for item in parsed] == ["DEVICE", "CONFIGURATION"]
    assert "exceeds" in parsed[1].note


# ── field table conventions ──────────────────────────────────────────────────


def test_every_descriptor_starts_with_the_universal_header() -> None:
    for blob_hex in (EC200A_HEX, CH343_HEX):
        for item in d.flatten(d.parse_descriptors(blob(blob_hex))):
            assert field_names(item)[:2] == ["bLength", "bDescriptorType"], item.type_name
            assert field(item, "bLength").value == str(item.length)


def test_offsets_are_relative_to_the_start_of_the_blob() -> None:
    parsed = d.flatten(d.parse_descriptors(blob(CH343_HEX)))

    for item in parsed:
        blob_slice = blob(CH343_HEX)[item.offset : item.offset + item.length]
        assert blob_slice.hex(" ").upper() == item.raw_hex


def test_field_offsets_point_at_the_byte_they_decoded() -> None:
    device = d.parse_descriptors(blob(CH343_HEX))[0]
    raw = blob(CH343_HEX)

    for item in device.fields:
        if item.size and item.hex:
            expected = int.from_bytes(raw[item.offset : item.offset + item.size], "little")
            assert int(item.hex, 16) == expected, item.name


def test_to_dict_is_json_shaped_and_keeps_children() -> None:
    payload = d.parse_descriptors(blob(CH343_HEX))[1].to_dict()

    assert payload["type_name"] == "CONFIGURATION"
    assert payload["raw_hex"].startswith("09 02 43 00")
    assert len(payload["children"]) == 2
    assert payload["children"][0]["type_name"] == "INTERFACE"
    assert len(payload["children"][0]["children"]) == 5
    assert payload["fields"][0]["name"] == "bLength"
    assert set(payload["fields"][0]) == {"name", "value", "hex", "size", "offset", "note"}


def test_format_text_renders_the_nested_tree() -> None:
    text = d.parse_descriptors(blob(CH343_HEX))[1].format_text()

    assert "CONFIGURATION (bLength=9, offset=18)" in text
    assert "  INTERFACE" in text
    assert "    CLASS_SPECIFIC_INTERFACE" in text
    assert "    ENDPOINT" in text
    assert "      bEndpointAddress" in text


def test_find_descriptors_reaches_into_nested_levels() -> None:
    tree = d.parse_descriptors(blob(EC200A_HEX))

    assert len(d.find_descriptors(tree, d.ENDPOINT)) == 9
    assert len(d.interface_descriptors(tree)) == 5
    assert d.find_descriptors(tree, d.STRING) == []


@pytest.mark.parametrize(
    ("class_code", "expected"),
    [(0x02, "Communications (CDC)"), (0x0A, "CDC Data"), (0xFF, "Vendor Specific"),
     (0x09, "Hub"), (0xE0, "Wireless Controller")],
)
def test_class_names_cover_the_codes_this_tool_actually_meets(class_code: int, expected: str) -> None:
    assert d.usb_class_name(class_code) == expected


def test_unknown_class_code_has_no_name_rather_than_a_wrong_one() -> None:
    assert d.usb_class_name(0x42) == ""
    assert d.class_triple_label(0x42, 0x00, 0x00) == "0x42/0x00/0x00"
    assert d.class_triple_label(0xFF, 0x00, 0x00) == "Vendor Specific (0xFF/0x00/0x00)"

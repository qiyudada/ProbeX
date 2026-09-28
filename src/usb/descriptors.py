"""USB descriptor parsing.

Pure functions over the raw descriptor bytes the kernel caches at
``/sys/bus/usb/devices/<dev>/descriptors``. No file IO and no platform branches, so
the whole surface is testable against a captured blob.

Output is an *ordered field list* per descriptor rather than a fixed struct per type.
That is the point: a caller renders any descriptor -- including one this module has
never heard of -- from ``fields`` alone, so the CLI, the MCP JSON and the desktop
detail pane need no per-type code between them. An unrecognised type degrades to its
universal header fields plus a note and the raw bytes, because a device tree that
refuses to show a device is worse than one that shows it with less detail.

Mirrors the field presentation of Microsoft's USBView (``display.c``) so the desktop
page reads like the reference tool.
"""

from __future__ import annotations

from dataclasses import dataclass, field
from typing import Any

# ── descriptor types ─────────────────────────────────────────────────────────

DEVICE = 0x01
CONFIG = 0x02
STRING = 0x03
INTERFACE = 0x04
ENDPOINT = 0x05
DEVICE_QUALIFIER = 0x06
OTHER_SPEED_CONFIG = 0x07
INTERFACE_POWER = 0x08
OTG = 0x09
DEBUG = 0x0A
INTERFACE_ASSOCIATION = 0x0B
BOS = 0x0F
DEVICE_CAPABILITY = 0x10
HID = 0x21
HID_REPORT = 0x22
HID_PHYSICAL = 0x23
CS_INTERFACE = 0x24
CS_ENDPOINT = 0x25
HUB = 0x29
SS_HUB = 0x2A
SS_ENDPOINT_COMPANION = 0x30
SSP_CAPABILITY = 0x31

TYPE_NAMES: dict[int, str] = {
    DEVICE: "DEVICE",
    CONFIG: "CONFIGURATION",
    STRING: "STRING",
    INTERFACE: "INTERFACE",
    ENDPOINT: "ENDPOINT",
    DEVICE_QUALIFIER: "DEVICE_QUALIFIER",
    OTHER_SPEED_CONFIG: "OTHER_SPEED_CONFIGURATION",
    INTERFACE_POWER: "INTERFACE_POWER",
    OTG: "OTG",
    DEBUG: "DEBUG",
    INTERFACE_ASSOCIATION: "INTERFACE_ASSOCIATION",
    BOS: "BOS",
    DEVICE_CAPABILITY: "DEVICE_CAPABILITY",
    HID: "HID",
    HID_REPORT: "HID_REPORT",
    HID_PHYSICAL: "HID_PHYSICAL",
    CS_INTERFACE: "CLASS_SPECIFIC_INTERFACE",
    CS_ENDPOINT: "CLASS_SPECIFIC_ENDPOINT",
    HUB: "HUB",
    SS_HUB: "SUPERSPEED_HUB",
    SS_ENDPOINT_COMPANION: "SS_ENDPOINT_COMPANION",
    SSP_CAPABILITY: "SSP_CAPABILITY",
}

# ── class codes ──────────────────────────────────────────────────────────────

CLASS_NAMES: dict[int, str] = {
    0x00: "Device (class defined per interface)",
    0x01: "Audio",
    0x02: "Communications (CDC)",
    0x03: "Human Interface Device",
    0x05: "Physical",
    0x06: "Still Imaging",
    0x07: "Printer",
    0x08: "Mass Storage",
    0x09: "Hub",
    0x0A: "CDC Data",
    0x0B: "Smart Card",
    0x0D: "Content Security",
    0x0E: "Video",
    0x0F: "Personal Healthcare",
    0x10: "Audio/Video",
    0x11: "Billboard",
    0x12: "USB Type-C Bridge",
    0xDC: "Diagnostic",
    0xE0: "Wireless Controller",
    0xEF: "Miscellaneous",
    0xFE: "Application Specific",
    0xFF: "Vendor Specific",
}

#: Wireless subclass values worth naming: the rest fall through to the raw number.
_WIRELESS_SUBCLASS_NAMES: dict[int, str] = {
    0x01: "Radio Frequency",
    0x02: "Bluetooth",
    0x03: "Ultra Wideband",
    0x04: "Remote NDIS",
}

_TRANSFER_TYPES: dict[int, str] = {
    0x00: "Control",
    0x01: "Isochronous",
    0x02: "Bulk",
    0x03: "Interrupt",
}

_ISO_SYNC_TYPES: dict[int, str] = {
    0x00: "None",
    0x01: "Asynchronous",
    0x02: "Adaptive",
    0x03: "Synchronous",
}

_ISO_USAGE_TYPES: dict[int, str] = {
    0x00: "Data endpoint",
    0x01: "Feedback endpoint",
    0x02: "Implicit feedback data endpoint",
    0x03: "Reserved",
}

_DEVICE_CAPABILITY_NAMES: dict[int, str] = {
    0x01: "USB 2.0 Extension",
    0x02: "SuperSpeed Device Capability",
    0x03: "Container ID",
    0x04: "Platform Capability",
    0x05: "Power Delivery Capability",
    0x06: "Battery Info Capability",
    0x0A: "SuperSpeedPlus Device Capability",
}

_HUB_CHARACTERISTIC_SWITCHING: dict[int, str] = {
    0x00: "Ganged power switching",
    0x01: "Individual port power switching",
}


def usb_class_name(class_code: int) -> str:
    """Human name for a USB class code, or ``""`` when it is not one we know."""
    return CLASS_NAMES.get(class_code, "")


def usb_subclass_name(class_code: int, subclass: int) -> str:
    if class_code == 0xE0:
        return _WIRELESS_SUBCLASS_NAMES.get(subclass, "")
    return ""


def usb_protocol_name(class_code: int, subclass: int, protocol: int) -> str:
    if class_code == 0xE0 and subclass == 0x01:
        return {0x01: "Bluetooth", 0x02: "UWB Radio Control", 0x03: "Remote NDIS"}.get(
            protocol, ""
        )
    if class_code == 0xE0 and subclass == 0x02:
        return {0x01: "Bluetooth"}.get(protocol, "")
    return ""


def class_triple_label(class_code: int, subclass: int, protocol: int) -> str:
    """Render ``class/subclass/protocol`` as ``name (0xff/0x00/0x00)``-style text."""

    triple = f"0x{class_code:02X}/0x{subclass:02X}/0x{protocol:02X}"
    name = usb_class_name(class_code)
    if not name:
        return triple
    detail = usb_subclass_name(class_code, subclass) or usb_protocol_name(
        class_code, subclass, protocol
    )
    return f"{name}{f' - {detail}' if detail else ''} ({triple})"


def transfer_type(bm_attributes: int) -> str:
    return _TRANSFER_TYPES.get(bm_attributes & 0x03, "Unknown")


def is_hub_class(class_code: int) -> bool:
    return class_code == 0x09


# ── data model ───────────────────────────────────────────────────────────────


@dataclass(frozen=True)
class DescriptorField:
    """One decoded field, positioned so a UI can line it up with the raw bytes."""

    name: str
    value: str
    hex: str = ""
    size: int = 0
    offset: int = 0
    note: str = ""


@dataclass
class UsbDescriptor:
    """A parsed descriptor, optionally owning the descriptors nested inside it."""

    type_code: int
    type_name: str
    offset: int
    length: int
    raw_hex: str
    fields: list[DescriptorField] = field(default_factory=list)
    children: list[UsbDescriptor] = field(default_factory=list)
    note: str = ""

    @property
    def is_container(self) -> bool:
        return bool(self.children)

    def to_dict(self) -> dict[str, Any]:
        payload: dict[str, Any] = {
            "type_code": self.type_code,
            "type_name": self.type_name,
            "offset": self.offset,
            "length": self.length,
            "raw_hex": self.raw_hex,
            "fields": [
                {
                    "name": item.name,
                    "value": item.value,
                    "hex": item.hex,
                    "size": item.size,
                    "offset": item.offset,
                    "note": item.note,
                }
                for item in self.fields
            ],
        }
        if self.note:
            payload["note"] = self.note
        if self.children:
            payload["children"] = [child.to_dict() for child in self.children]
        return payload

    def format_text(self, indent: int = 0) -> str:
        pad = "  " * indent
        lines = [f"{pad}{self.type_name} (bLength={self.length}, offset={self.offset})"]
        for item in self.fields:
            suffix = f"  [{item.note}]" if item.note else ""
            value = f"{item.value} ({item.hex})" if item.hex and item.hex != item.value else item.value
            lines.append(f"{pad}  {item.name:<24} {value}{suffix}")
        if self.note:
            lines.append(f"{pad}  note: {self.note}")
        for child in self.children:
            lines.append(child.format_text(indent + 1))
        return "\n".join(lines)


# ── field builders ───────────────────────────────────────────────────────────


def _u(raw: bytes, start: int, size: int) -> int:
    """Little-endian unsigned integer, zero-padded when the blob is truncated."""
    chunk = raw[start : start + size]
    return int.from_bytes(chunk.ljust(size, b"\x00"), "little")


def _hex(value: int, size: int) -> str:
    return f"0x{value:0{size * 2}X}"


def _byte_field(name: str, raw: bytes, offset: int, *, note: str = "") -> DescriptorField:
    value = _u(raw, offset, 1)
    return DescriptorField(name, str(value), _hex(value, 1), 1, offset, note)


def _word_field(name: str, raw: bytes, offset: int, *, note: str = "") -> DescriptorField:
    value = _u(raw, offset, 2)
    return DescriptorField(name, str(value), _hex(value, 2), 2, offset, note)


def _class_field(name: str, raw: bytes, offset: int, class_code: int) -> DescriptorField:
    value = _u(raw, offset, 1)
    named = usb_subclass_name(class_code, value)
    return DescriptorField(name, str(value), _hex(value, 1), 1, offset, named)


def _bcd_field(name: str, raw: bytes, offset: int) -> DescriptorField:
    """Render a two-byte BCD version.

    The hex digits *are* the decimal digits -- ``0x0318`` is version 3.18, not 3.24 --
    so this formats rather than converts. A byte that is not valid BCD (a stray ``A``
    from a non-conforming device) is shown as it is, with the raw hex alongside.
    """

    value = _u(raw, offset, 2)
    digits = f"{value:04X}"
    display = f"{digits[:2].lstrip('0') or '0'}.{digits[2:]}"
    return DescriptorField(name, display, _hex(value, 2), 2, offset, f"BCD {display}")


def _header_fields(raw: bytes) -> list[DescriptorField]:
    """bLength and bDescriptorType, present on every descriptor."""

    type_code = _u(raw, 1, 1)
    return [
        _byte_field("bLength", raw, 0),
        DescriptorField(
            "bDescriptorType",
            str(type_code),
            _hex(type_code, 1),
            1,
            1,
            TYPE_NAMES.get(type_code, "Unknown"),
        ),
    ]


# ── per-type decoders ────────────────────────────────────────────────────────


def _device_fields(raw: bytes) -> list[DescriptorField]:
    device_class = _u(raw, 4, 1)
    fields = _header_fields(raw)
    fields += [
        _bcd_field("bcdUSB", raw, 2),
        DescriptorField("bDeviceClass", str(device_class), _hex(device_class, 1), 1, 4,
                        usb_class_name(device_class)),
        _class_field("bDeviceSubClass", raw, 5, device_class),
        _byte_field("bDeviceProtocol", raw, 6),
        _byte_field("bMaxPacketSize0", raw, 7, note="bytes"),
        _word_field("idVendor", raw, 8, note="Vendor ID"),
        _word_field("idProduct", raw, 10, note="Product ID"),
        _bcd_field("bcdDevice", raw, 12),
        _byte_field("iManufacturer", raw, 14, note="string descriptor index"),
        _byte_field("iProduct", raw, 15, note="string descriptor index"),
        _byte_field("iSerialNumber", raw, 16, note="string descriptor index"),
        _byte_field("bNumConfigurations", raw, 17),
    ]
    return fields


def _config_fields(raw: bytes) -> list[DescriptorField]:
    attributes = _u(raw, 7, 1)
    traits: list[str] = []
    if attributes & 0x40:
        traits.append("self-powered")
    if attributes & 0x20:
        traits.append("remote wakeup")
    if not traits:
        traits.append("bus-powered, no remote wakeup")
    power = _u(raw, 8, 1)
    fields = _header_fields(raw)
    fields += [
        _word_field("wTotalLength", raw, 2, note="bytes including nested descriptors"),
        _byte_field("bNumInterfaces", raw, 4),
        _byte_field("bConfigurationValue", raw, 5),
        _byte_field("iConfiguration", raw, 6, note="string descriptor index"),
        DescriptorField("bmAttributes", str(attributes), _hex(attributes, 1), 1, 7,
                        ", ".join(traits)),
        DescriptorField("bMaxPower", str(power * 2), _hex(power, 1), 1, 8,
                        f"{power} x 2mA = {power * 2}mA"),
    ]
    return fields


def _interface_fields(raw: bytes) -> list[DescriptorField]:
    class_code = _u(raw, 5, 1)
    fields = _header_fields(raw)
    fields += [
        _byte_field("bInterfaceNumber", raw, 2),
        _byte_field("bAlternateSetting", raw, 3),
        _byte_field("bNumEndpoints", raw, 4),
        DescriptorField("bInterfaceClass", str(class_code), _hex(class_code, 1), 1, 5,
                        usb_class_name(class_code)),
        _class_field("bInterfaceSubClass", raw, 6, class_code),
        _byte_field("bInterfaceProtocol", raw, 7),
        _byte_field("iInterface", raw, 8, note="string descriptor index"),
    ]
    return fields


def _endpoint_fields(raw: bytes) -> list[DescriptorField]:
    address = _u(raw, 2, 1)
    attributes = _u(raw, 3, 1)
    max_packet = _u(raw, 4, 2)
    direction = "IN (device to host)" if address & 0x80 else "OUT (host to device)"
    kind = transfer_type(attributes)
    notes = [f"{direction}, endpoint {address & 0x0F}"]
    if kind == "Isochronous":
        notes.append(_ISO_SYNC_TYPES.get((attributes >> 2) & 0x03, "?"))
        notes.append(_ISO_USAGE_TYPES.get((attributes >> 4) & 0x03, "?"))
    if kind in {"Isochronous", "Interrupt"}:
        interval_note = "frames at full speed, 2^(n-1) microframes at high speed"
    else:
        interval_note = "not used for this transfer type"
    fields = _header_fields(raw)
    fields += [
        DescriptorField("bEndpointAddress", _hex(address, 1), _hex(address, 1), 1, 2,
                        ", ".join(notes)),
        DescriptorField("bmAttributes", _hex(attributes, 1), _hex(attributes, 1), 1, 3, kind),
        DescriptorField("wMaxPacketSize", str(max_packet & 0x07FF), _hex(max_packet, 2), 2, 4,
                        f"{max_packet & 0x07FF} bytes"),
        _byte_field("bInterval", raw, 6, note=interval_note),
    ]
    return fields


def _interface_association_fields(raw: bytes) -> list[DescriptorField]:
    class_code = _u(raw, 4, 1)
    fields = _header_fields(raw)
    fields += [
        _byte_field("bFirstInterface", raw, 2),
        _byte_field("bInterfaceCount", raw, 3),
        DescriptorField("bFunctionClass", str(class_code), _hex(class_code, 1), 1, 4,
                        usb_class_name(class_code)),
        _class_field("bFunctionSubClass", raw, 5, class_code),
        _byte_field("bFunctionProtocol", raw, 6),
        _byte_field("iFunction", raw, 7, note="string descriptor index"),
    ]
    return fields


def _bos_fields(raw: bytes) -> list[DescriptorField]:
    fields = _header_fields(raw)
    fields += [
        _word_field("wTotalLength", raw, 2),
        _byte_field("bNumDeviceCaps", raw, 4),
    ]
    return fields


def _device_capability_fields(raw: bytes) -> list[DescriptorField]:
    cap_type = _u(raw, 2, 1)
    fields = _header_fields(raw)
    fields.append(DescriptorField("bDevCapabilityType", str(cap_type), _hex(cap_type, 1), 1, 2,
                                  _DEVICE_CAPABILITY_NAMES.get(cap_type, "Unknown")))
    if cap_type == 0x01:  # USB 2.0 extension
        attributes = _u(raw, 3, 4)
        fields.append(DescriptorField("bmAttributes", _hex(attributes, 4), _hex(attributes, 4), 4, 3,
                                      "LPM supported" if attributes & 0x02 else "LPM not supported"))
    elif cap_type == 0x02:  # SuperSpeed
        speed = _u(raw, 3, 4)
        speeds = _decode_ss_speeds(speed)
        fields += [
            DescriptorField("bmAttributes", _hex(speed, 4), _hex(speed, 4), 4, 3,
                            ", ".join(speeds) or "no speeds advertised"),
            _byte_field("bFunctionalitySupport", raw, 7),
            _byte_field("bU1DevExitLat", raw, 8, note="microseconds"),
            _word_field("wU2DevExitLat", raw, 9, note="microseconds"),
        ]
    elif cap_type == 0x03:  # Container ID
        fields.append(DescriptorField("ContainerID", _uuid(raw[3:19]), "", 16, 3))
    else:
        fields.append(DescriptorField("bData", raw[3:].hex(" ").upper(), "", len(raw) - 3, 3))
    return fields


def _decode_ss_speeds(mask: int) -> list[str]:
    names = {0: "SuperSpeed (5 Gbps)", 1: "SuperSpeedPlus (10 Gbps)", 2: "SuperSpeedPlus (20 Gbps)"}
    return [names[bit] for bit in sorted(names) if mask & (1 << bit)]


def _uuid(raw: bytes) -> str:
    if len(raw) < 16:
        return raw.hex().upper()
    # USB Container ID is little-endian per field, unlike a plain byte dump.
    text = raw.hex()
    return (
        f"{text[0:8]}-{text[8:12]}-{text[12:16]}-{text[16:20]}-{text[20:32]}".upper()
    )


def _ss_endpoint_companion_fields(raw: bytes) -> list[DescriptorField]:
    attributes = _u(raw, 3, 1)
    fields = _header_fields(raw)
    fields += [
        _byte_field("bMaxBurst", raw, 2),
        DescriptorField("bmAttributes", _hex(attributes, 1), _hex(attributes, 1), 1, 3,
                        "max streams" if attributes & 0x1F else "no streams"),
        _word_field("wBytesPerInterval", raw, 4),
    ]
    return fields


def _hub_fields(raw: bytes) -> list[DescriptorField]:
    ports = _u(raw, 2, 1)
    characteristics = _u(raw, 3, 2)
    power_on = _u(raw, 5, 1)
    current = _u(raw, 6, 1)
    fields = _header_fields(raw)
    fields += [
        DescriptorField("bNbrPorts", str(ports), _hex(ports, 1), 1, 2),
        DescriptorField("wHubCharacteristics", _hex(characteristics, 2), _hex(characteristics, 2),
                        2, 3, _HUB_CHARACTERISTIC_SWITCHING.get(characteristics & 0x03, "")),
        DescriptorField("bPwrOn2PwrGood", str(power_on * 2), _hex(power_on, 1), 1, 5,
                        f"{power_on} x 2ms"),
        DescriptorField("bHubContrCurrent", str(current), _hex(current, 1), 1, 6, "mA"),
    ]
    # The port bitmaps are only present when the hub is not self-powered.
    if len(raw) >= 9:
        fields.append(DescriptorField("DeviceRemovable", _hex(_u(raw, 7, 1), 1), "", 1, 7))
    if len(raw) >= 10:
        fields.append(DescriptorField("PortPwrCtrlMask", _hex(_u(raw, 8, 1), 1), "", 1, 8))
    return fields


def _hid_fields(raw: bytes) -> list[DescriptorField]:
    fields = _header_fields(raw)
    fields.append(_bcd_field("bcdHID", raw, 2))
    fields += [
        _byte_field("bCountryCode", raw, 4),
        _byte_field("bNumDescriptors", raw, 5),
    ]
    count = _u(raw, 5, 1)
    for index in range(count):
        base = 6 + index * 3
        if base + 3 > len(raw):
            break
        report_type = _u(raw, base, 1)
        length = _u(raw, base + 1, 2)
        fields.append(DescriptorField(
            f"bDescriptorType[{index}]", str(report_type), _hex(report_type, 1), 1, base,
            TYPE_NAMES.get(report_type, "Unknown"),
        ))
        fields.append(DescriptorField(f"wDescriptorLength[{index}]", str(length), _hex(length, 2),
                                      2, base + 1, "bytes"))
    return fields


#: CDC class-specific interface descriptor sub-types, by the byte after bLength/type.
_CDC_SUBTYPE_NAMES: dict[int, str] = {
    0x00: "Header Functional Descriptor",
    0x01: "Call Management Functional Descriptor",
    0x02: "Abstract Control Management Functional Descriptor",
    0x03: "Direct Line Management Functional Descriptor",
    0x04: "Telephone Ringer Functional Descriptor",
    0x05: "Telephone Call and Line State Reporting Capabilities",
    0x06: "Union Functional Descriptor",
    0x07: "Country Selection Functional Descriptor",
    0x08: "Telephone Operational Modes Functional Descriptor",
    0x09: "USB Terminal",
    0x0A: "Network Channel Terminal",
    0x0B: "Protocol Unit",
    0x0C: "Extension Unit",
    0x0D: "Multi-Channel Management Functional Descriptor",
    0x0E: "CAPI Control Management Functional Descriptor",
    0x0F: "Ethernet Networking Functional Descriptor",
    0x10: "ATM Networking Functional Descriptor",
    0x11: "Wireless Handset Control Model Functional Descriptor",
    0x12: "Mobile Direct Line Model Functional Descriptor",
    0x13: "MDLM Detail Functional Descriptor",
    0x14: "Device Management Model Functional Descriptor",
    0x15: "OBEX Functional Descriptor",
    0x16: "Command Set Functional Descriptor",
    0x17: "Command Set Detail Functional Descriptor",
    0x18: "Telephone Control Model Functional Descriptor",
    0x19: "OBEX Service Identifier Functional Descriptor",
    0x1A: "NCM Functional Descriptor",
}


def _cdc_fields(raw: bytes, *, endpoint: bool) -> list[DescriptorField]:
    if endpoint:
        attributes = _u(raw, 2, 1)
        fields = _header_fields(raw)
        fields.append(DescriptorField("bmAttributes", _hex(attributes, 1), _hex(attributes, 1),
                                      1, 2, "connection handover" if attributes else "none"))
        return fields

    subtype = _u(raw, 2, 1)
    fields = _header_fields(raw)
    fields.append(DescriptorField("bDescriptorSubtype", str(subtype), _hex(subtype, 1), 1, 2,
                                  _CDC_SUBTYPE_NAMES.get(subtype, "Unknown")))
    if subtype == 0x00:
        fields.append(_bcd_field("bcdCDC", raw, 3))
    elif subtype == 0x01:
        capabilities = _u(raw, 3, 1)
        traits = []
        if capabilities & 0x01:
            traits.append("handles call management")
        if capabilities & 0x02:
            traits.append("call management over data class interface")
        fields += [
            DescriptorField("bmCapabilities", _hex(capabilities, 1), _hex(capabilities, 1), 1, 3,
                            ", ".join(traits) or "no call management"),
            _byte_field("bDataInterface", raw, 4, note="data class interface number"),
        ]
    elif subtype == 0x02:
        capabilities = _u(raw, 3, 1)
        traits = []
        if capabilities & 0x02:
            traits.append("line coding/control")
        if capabilities & 0x04:
            traits.append("send break")
        if capabilities & 0x08:
            traits.append("network connection notification")
        fields.append(DescriptorField("bmCapabilities", _hex(capabilities, 1),
                                      _hex(capabilities, 1), 1, 3,
                                      ", ".join(traits) or "none"))
    elif subtype == 0x06:
        fields.append(_byte_field("bControlInterface", raw, 3, note="control interface number"))
        for index, number in enumerate(raw[4:]):
            fields.append(DescriptorField(
                f"bSubordinateInterface[{index}]", str(number), _hex(number, 1), 1, 4 + index,
                f"interface {number}",
            ))
    elif subtype == 0x0F:
        fields += [
            _byte_field("iMACAddress", raw, 3, note="string descriptor index"),
            DescriptorField("bmEthernetStatistics", _hex(_u(raw, 4, 4), 4), "", 4, 4),
            _word_field("wMaxSegmentSize", raw, 8),
            _word_field("wNumberMCFilters", raw, 10),
            _byte_field("bNumberPowerFilters", raw, 12),
        ]
    else:
        if len(raw) > 3:
            fields.append(DescriptorField("bData", raw[3:].hex(" ").upper(), "", len(raw) - 3, 3))
    return fields


#: Only the language IDs worth naming inline; the descriptor keeps the raw hex either way.
_LANGID_PRIMARY: dict[int, str] = {
    0x0409: "English (United States)",
    0x0804: "Chinese (Simplified)",
    0x0404: "Chinese (Traditional)",
    0x0407: "German",
    0x040C: "French",
    0x0411: "Japanese",
    0x0412: "Korean",
}


def _string_fields(raw: bytes) -> list[DescriptorField]:
    fields = _header_fields(raw)
    if len(raw) < 3:
        return fields
    if _u(raw, 0, 1) >= 4:
        lang = _u(raw, 2, 2)
        fields.append(DescriptorField("wLANGID[0]", _hex(lang, 2), _hex(lang, 2), 2, 2,
                                      _LANGID_PRIMARY.get(lang, "unknown language")))
        payload = raw[4:]
        fields.append(DescriptorField("bString", _decode_utf16(payload), "", len(payload), 4))
    else:
        payload = raw[2:]
        fields.append(DescriptorField("bString", _decode_utf16(payload), "", len(payload), 2))
    return fields


def _decode_utf16(payload: bytes) -> str:
    try:
        return payload.decode("utf-16-le", errors="replace").strip("\x00")
    except (UnicodeDecodeError, ValueError):
        return ""


_DECODERS = {
    DEVICE: _device_fields,
    CONFIG: _config_fields,
    STRING: _string_fields,
    INTERFACE: _interface_fields,
    ENDPOINT: _endpoint_fields,
    INTERFACE_ASSOCIATION: _interface_association_fields,
    BOS: _bos_fields,
    DEVICE_CAPABILITY: _device_capability_fields,
    SS_ENDPOINT_COMPANION: _ss_endpoint_companion_fields,
    HUB: _hub_fields,
    SS_HUB: _hub_fields,
    HID: _hid_fields,
}


# ── parsing ──────────────────────────────────────────────────────────────────


def _decode_one(blob: bytes, offset: int) -> UsbDescriptor:
    length = blob[offset]
    type_code = blob[offset + 1]
    raw = blob[offset : offset + length]
    descriptor = UsbDescriptor(
        type_code=type_code,
        type_name=TYPE_NAMES.get(type_code, f"UNKNOWN (0x{type_code:02X})"),
        offset=offset,
        length=length,
        raw_hex=raw.hex(" ").upper(),
    )

    if type_code == CS_INTERFACE:
        descriptor.fields = _cdc_fields(raw, endpoint=False)
    elif type_code == CS_ENDPOINT:
        descriptor.fields = _cdc_fields(raw, endpoint=True)
    else:
        decoder = _DECODERS.get(type_code)
        if decoder is None:
            descriptor.fields = _header_fields(raw)
            descriptor.note = (
                f"Descriptor type 0x{type_code:02X} is not decoded; raw bytes shown."
            )
        else:
            descriptor.fields = decoder(raw)
    return descriptor


def _truncated_descriptor(
    partial: bytes, offset: int, declared: int, available: int
) -> UsbDescriptor:
    """Decode a descriptor whose declared length runs past the end of the blob.

    Fields whose bytes all survived are kept; the rest are dropped rather than read
    from a zero-padded buffer, since a half-present field decodes to a plausible but
    wrong number. Whatever was dropped is named in the note, so the reader can tell a
    short blob from a device that genuinely reports those values.
    """

    descriptor = _decode_one(partial, 0)
    dropped = [item.name for item in descriptor.fields if item.offset + item.size > available]
    descriptor.offset = offset
    descriptor.length = declared
    descriptor.raw_hex = partial.hex(" ").upper()
    descriptor.fields = [item for item in descriptor.fields if item.offset + item.size <= available]
    note = f"Declared length {declared} exceeds the {available} bytes left in the blob."
    if dropped:
        note += f" Fields not decoded, bytes missing: {', '.join(dropped)}."
    descriptor.note = note
    return descriptor


def parse_descriptors(blob: bytes) -> list[UsbDescriptor]:
    """Parse a raw descriptor blob into a nested tree.

    The blob the kernel caches is flat; ``wTotalLength`` and descriptor order carry the
    hierarchy. Anything malformed ends the walk rather than raising -- a partial tree
    plus a note on the truncated descriptor is more useful than an exception.
    """

    if not blob:
        return []

    flat: list[UsbDescriptor] = []
    offset = 0
    while offset + 2 <= len(blob):
        length = blob[offset]
        if length < 2:
            broken = UsbDescriptor(
                type_code=blob[offset + 1],
                type_name="MALFORMED",
                offset=offset,
                length=length,
                raw_hex=blob[offset:].hex(" ").upper(),
                fields=_header_fields(blob[offset:offset + 2]),
                note=f"bLength={length} is too small to contain a descriptor; stopped here.",
            )
            flat.append(broken)
            break
        # A descriptor that runs past the end of the blob is truncated, not fatal.
        if offset + length > len(blob):
            flat.append(
                _truncated_descriptor(blob[offset:], offset, length, len(blob) - offset)
            )
            break
        flat.append(_decode_one(blob, offset))
        offset += length

    return _nest(flat)


def _nest(flat: list[UsbDescriptor]) -> list[UsbDescriptor]:
    """Attach the descriptors that belong to a configuration, then to an interface."""

    top: list[UsbDescriptor] = []
    index = 0
    while index < len(flat):
        descriptor = flat[index]
        if descriptor.type_code == CONFIG:
            following: list[UsbDescriptor] = []
            cursor = index + 1
            while cursor < len(flat) and flat[cursor].type_code not in (DEVICE, CONFIG):
                following.append(flat[cursor])
                cursor += 1
            descriptor.children = _nest_interfaces(following)
            top.append(descriptor)
            index = cursor
            continue
        top.append(descriptor)
        index += 1
    return top


def _nest_interfaces(flat: list[UsbDescriptor]) -> list[UsbDescriptor]:
    out: list[UsbDescriptor] = []
    index = 0
    while index < len(flat):
        descriptor = flat[index]
        if descriptor.type_code == INTERFACE:
            children: list[UsbDescriptor] = []
            cursor = index + 1
            while cursor < len(flat) and flat[cursor].type_code != INTERFACE:
                children.append(flat[cursor])
                cursor += 1
            descriptor.children = children
            out.append(descriptor)
            index = cursor
            continue
        out.append(descriptor)
        index += 1
    return out


def flatten(descriptors: list[UsbDescriptor]) -> list[UsbDescriptor]:
    """Every descriptor in the tree, containers first, in blob order."""

    out: list[UsbDescriptor] = []
    for descriptor in descriptors:
        out.append(descriptor)
        out.extend(flatten(descriptor.children))
    return out


def find_descriptors(descriptors: list[UsbDescriptor], type_code: int) -> list[UsbDescriptor]:
    return [item for item in flatten(descriptors) if item.type_code == type_code]


def interface_descriptors(descriptors: list[UsbDescriptor]) -> list[UsbDescriptor]:
    """The interface descriptors in a parsed blob, configuration wrapper or not."""

    return find_descriptors(descriptors, INTERFACE)


def endpoint_descriptors(interface: UsbDescriptor) -> list[UsbDescriptor]:
    return [child for child in interface.children if child.type_code == ENDPOINT]

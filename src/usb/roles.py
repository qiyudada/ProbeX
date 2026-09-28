"""Interface -> functional role, with the evidence that produced the label.

Every label this module returns carries the observations behind it. The reason is that
"which port is the AT port" is the question the whole tool exists to answer, and on a
cellular module it is usually *not* answerable from any single fact: several of the
vendor's serial interfaces advertise the same class, the same driver and the same
endpoint shape. A tool that resolves that ambiguity silently and prints one confident
answer is a tool that lies when it is wrong. So each verdict is tagged with its
:attr:`~InterfaceRole.basis` -- the strings a reader can check -- and a
:attr:`~InterfaceRole.confidence`, and conflicting observations are all reported rather
than reduced to whichever one won.

Evidence is ranked strongest first:

1. **The interface string descriptor** (``iInterface``, world-readable in sysfs as the
   ``interface`` attribute). This is the device's own statement about itself, and it is
   the strongest thing available. On this author's Quectel EC200A it is the *only* thing
   that tells the diagnostic port apart from its neighbours.
2. **The class triple.** A standard class code is a normative claim about what the
   interface does, so it is equally strong when it applies.
3. **The bound driver.** ``ftdi_sio`` only ever binds an FTDI bridge chip, so seeing it
   settles the interface's shape if not its purpose; ``option`` confirms "vendor serial
   port" and nothing more, which is itself worth saying.
4. **A per-module layout table** (:mod:`src.usb.compositions`). Weakest, because it is
   the only source that is not the device talking about itself, and it is used only
   when 1-3 leave the function undetermined.
5. Nothing at all. The label says so, and the basis still lists everything observed.

**This module never opens the serial port and never sends a probe.** Deciding that
``/dev/ttyUSB2`` is the AT port by writing ``AT`` to it and watching for ``OK`` would be
more certain than any of the above, and it is exactly what this tool must not do:
opening a port can raise DTR and reset a module, and a diagnostic tool that resets the
device it is diagnosing is worse than one that admits uncertainty.
"""

from __future__ import annotations

import re
from dataclasses import dataclass, field
from typing import Any

from src.usb.compositions import ModuleComposition

# ── role kinds ───────────────────────────────────────────────────────────────

AT = "at"
DIAG = "diag"
NMEA = "nmea"
MODEM = "modem"
DATA = "data"
ETHERNET = "ethernet"
BRIDGE = "bridge"
CDC_ACM = "cdc-acm"
ADB = "adb"
BLUETOOTH = "bluetooth"
AUDIO = "audio"
STORAGE = "storage"
HID = "hid"
HUB = "hub"
VIDEO = "video"
PRINTER = "printer"
UNKNOWN = "unknown"

HIGH = "high"
MEDIUM = "medium"
LOW = "low"

ROLE_LABELS: dict[str, str] = {
    AT: "AT 命令口",
    DIAG: "诊断口（DM）",
    NMEA: "定位口（NMEA/GNSS）",
    MODEM: "拨号口（PPP/Modem）",
    DATA: "数据通道",
    ETHERNET: "网口",
    BRIDGE: "USB-UART 桥（通用串口）",
    CDC_ACM: "CDC-ACM 串口",
    ADB: "ADB 口",
    BLUETOOTH: "蓝牙口",
    AUDIO: "音频口",
    STORAGE: "存储",
    HID: "HID 设备",
    HUB: "集线器",
    VIDEO: "视频口",
    PRINTER: "打印机",
    UNKNOWN: "功能未知",
}

#: Label used when the driver proves the interface is a serial port but nothing says
#: what the port is for. Kept distinct from a bare "功能未知": knowing it is at least a
#: serial port is real information.
VENDOR_SERIAL_LABEL = "厂商自定义串口（功能未知）"

#: Roles that mean "a serial port someone could open".
SERIAL_ROLES = frozenset({AT, DIAG, NMEA, MODEM, BRIDGE, CDC_ACM})


#: Single-character forms for the text tree, where the word "confidence" would cost
#: more width than it earns.
CONFIDENCE_LABELS: dict[str, str] = {HIGH: "高", MEDIUM: "中", LOW: "低"}


def role_label(kind: str) -> str:
    return ROLE_LABELS.get(kind, ROLE_LABELS[UNKNOWN])


def confidence_label(confidence: str) -> str:
    return CONFIDENCE_LABELS.get(confidence, confidence)


# ── facts in, role out ───────────────────────────────────────────────────────


@dataclass(frozen=True)
class InterfaceFacts:
    """Everything observed about one interface, before any judgement is made.

    A plain value object so :func:`classify_interface` is a pure function and the
    backends stay free of role logic.
    """

    interface_number: int
    class_code: int = 0
    subclass: int = 0
    protocol: int = 0
    #: The function name observed for this interface, verbatim. On Linux this is the
    #: iInterface string descriptor; on Windows it is whatever the platform offers.
    interface_string: str = ""
    driver: str = ""
    #: What :attr:`interface_string` came from, named in the basis so a reader knows
    #: whether the device said it or the operating system did. The default is the
    #: descriptor's own name, which is what a reader of ``lsusb -v`` will recognise.
    string_source: str = "iInterface"
    #: Whether the device itself declared the string. A driver-supplied name is weaker
    #: evidence than a descriptor, and the two must not read alike.
    string_is_device_declared: bool = True

    @property
    def class_triple(self) -> str:
        return f"{self.class_code:02X}/{self.subclass:02X}/{self.protocol:02X}"


@dataclass(frozen=True)
class InterfaceRole:
    """A functional label plus the evidence that produced it."""

    kind: str
    label: str
    confidence: str
    #: One line per observation, in the order the observations were ranked. Never
    #: trimmed to the winning evidence -- that is the whole point of the field.
    basis: list[str] = field(default_factory=list)
    note: str = ""

    def to_dict(self) -> dict[str, Any]:
        payload: dict[str, Any] = {
            "kind": self.kind,
            "label": self.label,
            "confidence": self.confidence,
            "basis": self.basis,
        }
        if self.note:
            payload["note"] = self.note
        return payload

    def format_basis(self) -> str:
        return "; ".join(self.basis)


# ── evidence extraction ──────────────────────────────────────────────────────


@dataclass(frozen=True)
class _Evidence:
    """One observation. ``kind`` is None when it constrains but does not determine."""

    kind: str | None
    confidence: str
    text: str
    label: str = ""
    #: Whether this observation names a *standard* USB function. Only those can be
    #: contradicted by a vendor-specific class code -- a device that calls its own
    #: interface "Marvell DIAG" on a class-0xFF interface is not contradicting itself,
    #: it is a vendor interface with a vendor label.
    standard_claim: bool = False


@dataclass(frozen=True)
class _StringRule:
    pattern: str
    kind: str
    label: str
    standard_claim: bool = False


#: Matched case-insensitively against the iInterface string, first hit wins. Word
#: boundaries matter: a plain ``AT`` search would match inside ``DATA``, and ``DM``
#: inside ``ADM``.
_STRING_RULES: tuple[_StringRule, ...] = (
    _StringRule(r"\bDIAG\b|\bDIAGNOSTIC\b|\bDM\b", DIAG, "诊断口（DM）"),
    _StringRule(r"\bNMEA\b|\bGNSS\b|\bGPS\b", NMEA, "定位口（NMEA/GNSS）"),
    _StringRule(r"\bAT\b|\bAT COMMAND\w*\b|\bAT PORT\b", AT, "AT 命令口"),
    _StringRule(r"\bMODEM\b|\bPPP\b|\bDUN\b", MODEM, "拨号口（PPP/Modem）"),
    _StringRule(r"\bADB\b", ADB, "ADB 口"),
    _StringRule(r"\bBLUETOOTH\b|\bBT\b", BLUETOOTH, "蓝牙口"),
    _StringRule(r"\bAUDIO\b|\bVOICE\b|\bPCM\b|\bHEADSET\b", AUDIO, "音频口"),
    _StringRule(r"\bSTORAGE\b|\bMASS\b|\bSCSI\b", STORAGE, "存储", standard_claim=True),
    _StringRule(r"\bVIDEO\b|\bCAMERA\b", VIDEO, "视频口", standard_claim=True),
    _StringRule(r"\bPRINTER\b", PRINTER, "打印机", standard_claim=True),
    _StringRule(r"\bHID\b|\bKEYBOARD\b|\bMOUSE\b", HID, "HID 设备", standard_claim=True),
    # "CDC ACM" and the networking function names are standard USB constructs, so a
    # device naming one of them on a vendor-specific interface is disagreeing with its
    # own descriptors. These sit above the generic DATA rule for that reason.
    _StringRule(
        r"\bCDC ACM\b|\bACM DATA\b|\bCDC DATA\b", DATA, "CDC-ACM 数据通道", standard_claim=True
    ),
    _StringRule(
        # ``\bNDIS\b`` as well as ``\bRNDIS\b``: Windows calls the same function "Remote
        # NDIS", and the word boundary means neither pattern matches the other.
        r"\bRNDIS\b|\bNDIS\b|\bECM\b|\bMBIM\b|\bQMI\b|\bETHERNET\b|\bNETWORK\b|\bLAN\b",
        DATA,
        "数据通道",
        standard_claim=True,
    ),
    _StringRule(r"\bDATA\b", DATA, "数据通道"),
)


def _from_interface_string(facts: InterfaceFacts) -> _Evidence | None:
    text = facts.interface_string.strip()
    if not text:
        return None
    upper = text.upper()
    origin = (
        "设备自述的接口功能" if facts.string_is_device_declared else "由驱动或操作系统命名"
    )
    # A name the OS supplied is real evidence but not the device's own testimony, so it
    # is ranked one step down rather than being presented as equally authoritative.
    confidence = HIGH if facts.string_is_device_declared else MEDIUM

    for rule in _STRING_RULES:
        if re.search(rule.pattern, upper):
            return _Evidence(
                kind=rule.kind,
                confidence=confidence,
                text=f'{facts.string_source}="{text}"（{origin}）',
                label=rule.label,
                standard_claim=rule.standard_claim,
            )
    # A non-empty string we cannot classify is still worth showing: it is a function
    # name this tool has no category for.
    return _Evidence(
        kind=None,
        confidence=LOW,
        text=f'{facts.string_source}="{text}"（{origin}，未匹配到已知功能关键词）',
    )


#: Class triples that determine a role on their own. Keys are (class, subclass,
#: protocol) with ``None`` as a wildcard.
_CLASS_RULES: tuple[tuple[tuple[int, int | None, int | None], str, str], ...] = (
    ((0x09, None, None), HUB, "USB 集线器"),
    ((0x02, 0x02, 0x01), AT, "CDC-ACM 控制口，协议声明为 AT 命令"),
    ((0x02, 0x01, None), AT, "CDC-ACM 控制口（Abstract Control Model）"),
    ((0x02, None, None), CDC_ACM, "CDC 通信接口"),
    ((0x0A, None, None), DATA, "CDC 数据接口"),
    ((0x08, None, None), STORAGE, "大容量存储"),
    ((0x03, None, None), HID, "人机接口设备"),
    ((0x01, None, None), AUDIO, "音频"),
    ((0x0E, None, None), VIDEO, "视频"),
    ((0x07, None, None), PRINTER, "打印机"),
    ((0xE0, 0x01, 0x01), BLUETOOTH, "无线控制器，蓝牙"),
)


def _from_class_triple(facts: InterfaceFacts) -> _Evidence | None:
    for (class_code, subclass, protocol), kind, description in _CLASS_RULES:
        if facts.class_code != class_code:
            continue
        if subclass is not None and facts.subclass != subclass:
            continue
        if protocol is not None and facts.protocol != protocol:
            continue
        return _Evidence(
            kind=kind,
            confidence=HIGH,
            text=f"接口类别 {facts.class_triple}（{description}）",
            label=role_label(kind),
        )

    if facts.class_code == 0xFF:
        # Vendor-specific says only that the vendor declined to classify it. Recorded
        # because a later conflict is judged against it, not because it decides anything.
        return _Evidence(
            kind=None,
            confidence=LOW,
            text=f"接口类别 {facts.class_triple}（厂商自定义，未声明功能）",
        )
    return None


#: Drivers that only ever bind a USB-to-UART bridge chip. Seeing one settles that the
#: interface is a plain serial port.
#:
#: Linux module names first, then the Windows driver *service* names for the same chips
#: (WCH, FTDI, Silicon Labs and Prolific each ship their own). A name in here that is
#: wrong costs a missed classification rather than a false claim: the port falls through
#: to "功能未知" and the basis still shows the driver it saw.
_BRIDGE_DRIVERS = frozenset({
    "ftdi_sio", "cp210x", "ch341", "ch341-uart", "pl2303", "ti_usb_3410_5052",
    "mos7720", "mos7840", "digi_acceleport", "io_ti", "f81232", "spcp8x5", "ark3116",
    "belkin_sa", "keyspan", "keyspan_pda", "oti6858", "safe_serial", "whiteheat",
    "cypress_m8", "mct_u232", "navman", "kl5kusb105", "symbolserial", "visor",
    "ch343ser", "ch341ser", "ch34xser", "ftdibus", "ftdiport", "ftser2k", "ftd2xx",
    "silabser", "ser2pl", "ser2plm", "prolific",
})

#: Drivers for vendor-specific cellular module serial ports. They confirm "this is a
#: serial port" and stop there -- that is the whole reason this project exists.
_VENDOR_SERIAL_DRIVERS = frozenset({"option", "qcserial", "usbserial", "sierra", "garmin_gps"})

_NETWORK_DRIVERS = frozenset({
    "rndis_host", "cdc_ether", "qmi_wwan", "cdc_mbim", "cdc_ncm", "huawei_cdc_ncm",
    "cdc_subset", "ax88179_178a", "asix", "smsc75xx", "smsc95xx", "r8152", "rndis_wlan",
    # Windows service names for the same drivers, which is what PnP reports.
    "rndis", "usb8023", "usb8023x", "ncm", "huawei_enumerator",
})


def _from_driver(facts: InterfaceFacts) -> _Evidence | None:
    # Lower-cased because Linux driver names are already lower case while Windows
    # service names are not (``Rndis``), and the tables are written lower case.
    driver = facts.driver.strip().lower()
    if not driver:
        return None
    if driver in _BRIDGE_DRIVERS:
        return _Evidence(
            kind=BRIDGE,
            confidence=HIGH,
            text=f"驱动 {driver}（USB-UART 桥芯片专用驱动，接口即通用串口）",
            label=role_label(BRIDGE),
        )
    if driver in ("cdc_acm", "usbser"):
        # ``usbser`` is the in-box Windows driver for a CDC-ACM device: the same claim,
        # under the name that platform gives it.
        return _Evidence(
            kind=CDC_ACM,
            confidence=HIGH,
            text=f"驱动 {driver}（CDC-ACM 类驱动，通用串口）",
            label=role_label(CDC_ACM),
        )
    if driver in _VENDOR_SERIAL_DRIVERS:
        # Constrains without determining: it proves this is a serial port and says
        # nothing about what the port is for. Recorded with ``kind=None`` so it cannot
        # win over the composition table, which *does* claim to know the function.
        return _Evidence(
            kind=None,
            confidence=LOW,
            text=f"驱动 {driver}（厂商自定义串口驱动：确认是串口，但驱动未声明其功能）",
            label=VENDOR_SERIAL_LABEL,
        )
    if driver in _NETWORK_DRIVERS:
        return _Evidence(
            kind=ETHERNET,
            confidence=HIGH,
            text=f"驱动 {driver}（网卡驱动）",
            label=role_label(ETHERNET),
        )
    return _Evidence(kind=None, confidence=LOW, text=f"驱动 {driver}")


def _from_composition(
    facts: InterfaceFacts, composition: ModuleComposition | None
) -> _Evidence | None:
    if composition is None:
        return None
    entry = composition.interfaces.get(facts.interface_number)
    if entry is None:
        return None

    kind = entry.role if entry.role in ROLE_LABELS else UNKNOWN
    label = entry.label or role_label(kind)
    source = f"，来源：{composition.source}" if composition.source else ""
    text = (
        f"接口组成表：{composition.name} 的接口 {facts.interface_number} 记为 {label}"
        f"（非描述符直接可得{source}）"
    )
    if entry.note:
        text += f"；{entry.note}"
    return _Evidence(kind=kind, confidence=MEDIUM, text=text, label=label)


# ── the judgement ────────────────────────────────────────────────────────────


def classify_interface(
    facts: InterfaceFacts,
    *,
    composition: ModuleComposition | None = None,
) -> InterfaceRole:
    """Label one interface, carrying every observation into the result.

    ``composition`` is only consulted when the device and its descriptors leave the
    function undetermined, but a hit there is still recorded alongside the rest.
    """

    candidates = [
        _from_interface_string(facts),
        _from_class_triple(facts),
        _from_driver(facts),
        _from_composition(facts, composition),
    ]
    evidence = [item for item in candidates if item is not None]
    winner = next((item for item in evidence if item.kind is not None), None)

    if winner is None:
        return InterfaceRole(
            kind=UNKNOWN,
            label=_undetermined_label(facts),
            confidence=LOW,
            basis=_basis_lines(facts, evidence),
            note="没有任何一方声明该接口的功能；以上为全部已观测到的证据。",
        )

    return InterfaceRole(
        kind=winner.kind,
        label=winner.label or role_label(winner.kind),
        # An "unknown" verdict stays low no matter how certain the evidence behind it:
        # the driver being definitely a vendor serial driver is a certain fact about a
        # label that says nothing. Confidence describes the claim, not the reasoning.
        confidence=LOW if winner.kind == UNKNOWN else winner.confidence,
        basis=_basis_lines(facts, evidence),
        note=_conflict_note(facts, candidates, determined=winner.kind != UNKNOWN),
    )


def _undetermined_label(facts: InterfaceFacts) -> str:
    """Distinguish "a serial port of unknown purpose" from "no idea what this is"."""

    if facts.driver.strip().lower() in _VENDOR_SERIAL_DRIVERS:
        return VENDOR_SERIAL_LABEL
    return role_label(UNKNOWN)


def _basis_lines(facts: InterfaceFacts, evidence: list[_Evidence]) -> list[str]:
    lines = [f"接口号 {facts.interface_number}"]
    if not facts.driver:
        lines.append("未绑定驱动（接口无驱动，因此也不会出现串口设备节点）")
    lines.extend(item.text for item in evidence)
    return lines


def _conflict_note(
    facts: InterfaceFacts, candidates: list[_Evidence | None], *, determined: bool
) -> str:
    """Say so when the device's own words disagree with its descriptors.

    A device that reports ``iInterface="CDC ACM Data"`` on an interface whose class is
    ``0xFF`` vendor-specific is not a device with a decoding problem -- both readings
    are genuine and they disagree. Choosing one and staying quiet would hide the
    disagreement from the only person who can resolve it.
    """

    string_evidence, class_evidence = candidates[0], candidates[1]
    notes: list[str] = []

    if (
        string_evidence is not None
        and class_evidence is not None
        and string_evidence.kind is not None
        and class_evidence.kind is not None
        and string_evidence.kind != class_evidence.kind
    ):
        notes.append(
            f"证据不一致：接口字符串描述符指向「{string_evidence.label}」，"
            f"接口类别指向「{class_evidence.label}」，两者都如实列出，未替用户取舍。"
        )
    elif (
        string_evidence is not None
        and string_evidence.standard_claim
        and facts.class_code == 0xFF
    ):
        notes.append(
            f"证据不一致：接口字符串描述符自称「{string_evidence.label}」，"
            f"那是标准 USB 功能，但接口类别是厂商自定义（{facts.class_triple}），"
            "描述符本身并未承认该功能。"
        )

    # Only worth warning about when the function really is still open. A bridge driver
    # settles the interface regardless of what its class code says.
    if not determined and facts.class_code == 0xFF and not facts.interface_string.strip():
        notes.append(
            "该接口既无 iInterface 字符串、类别也是厂商自定义，"
            "只能靠组成表或实测判断，本条标签的把握有限。"
        )
    return " ".join(notes)

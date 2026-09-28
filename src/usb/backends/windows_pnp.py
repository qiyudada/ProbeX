"""Enumerate the USB tree through the Windows PnP database.

Windows exposes no equivalent of ``/sys/bus/usb/devices/<dev>/descriptors``: the
descriptor bytes are consumed by the USB stack and are not re-published. What is
available is the PnP device tree, queried through PowerShell, and it turns out to carry
more than it first appears:

``InstanceId``
    ``USB\\VID_2C7C&PID_6005&MI_02\\6&1B2C3D4&0&0002`` -- vendor, product, and the
    ``MI_`` suffix that says which *interface* of a composite device this node is.
``DEVPKEY_Device_Parent``
    The parent's instance id, which is the actual bus topology rather than something
    inferred from naming.
``DEVPKEY_Device_LocationInfo``
    ``Port_#0002.Hub_#0004`` -- which physical port on which hub.
``DEVPKEY_Device_PortName``
    ``COM5``, the serial port this node owns. Windows' answer to a ``tty`` name.
``HardwareIds`` / ``CompatibleIds``
    Contains ``USB\\Class_FF&SubClass_00&Prot_00``, which is where the USB **class
    triple** survives on this platform. This is why roles still work here: the triple is
    kernel-provided, not guessed from a product name.

Two honest limits, both carried into the output rather than papered over:

1. **No descriptor bytes.** ``detail_level`` is always ``"topology"`` and
   ``detail_note`` says so in the words the page shows. Every node's
   :attr:`~src.usb.model.UsbNode.descriptors` stays empty and nothing here invents one.
2. **No empty ports.** PnP lists present devices; a hub's unoccupied ports leave no trace
   in it, so unlike the sysfs backend this tree cannot show "Port 3: not attached".
   Port numbers appear on the attached device instead (:attr:`UsbNode.port_number`).

The name is also weaker evidence here than on Linux, and the classification records
which it was: Linux reads the ``iInterface`` string the *device* declares, while Windows
offers a friendly name the *driver or operating system* composed. The role logic takes a
``string_source`` for exactly this reason, and ranks the latter one step lower.

Everything testable without Windows -- the JSON parsing, the topology reconstruction, the
class-triple extraction, the degradation paths -- lives in the pure functions below,
because that is the part that can actually be verified from here.
"""

from __future__ import annotations

import json
import re
import subprocess
from typing import Any, Iterator

from src.tools import resolve_tool
from src.usb import model as m
from src.usb.compositions import ModuleComposition, lookup_composition
from src.usb.roles import InterfaceFacts, InterfaceRole, classify_interface

#: Lower case and the same spelling ``platform.system()`` uses, so the value in the JSON
#: is the same kind of thing as the Linux backend's rather than a Python platform tag.
PLATFORM = "windows"
SOURCE = "pnp"

#: Capability declared by ``src/data/tools/powershell.toml``. Absent means no tree, and
#: the tree says so rather than returning an empty one with no explanation.
CAPABILITY = "windows.device_info"

#: Shown whenever raw descriptors would have gone. The desktop page renders this string
#: verbatim in its degradation banner, so it is written as a sentence for the user.
DETAIL_NOTE = (
    "当前平台（Windows）不提供原始 USB 描述符字节流：描述符由系统 USB 栈消费后不再发布。"
    "本页的拓扑、硬件 ID、驱动与 COM 口来自系统 PnP 数据库，描述符字段表在此平台不可用。"
)

#: Instance id fragments. ``USB\VID_2C7C&PID_6005&MI_02\...``
_VID = re.compile(r"VID_([0-9A-Fa-f]{4})")
_PID = re.compile(r"PID_([0-9A-Fa-f]{4})")
#: ``MI_`` marks a composite device's interface. Windows writes it in hex, zero-padded.
_MI = re.compile(r"MI_([0-9A-Fa-f]{2})")
#: The class triple, preserved in the hardware and compatible IDs.
_CLASS = re.compile(r"Class_([0-9A-Fa-f]{2})", re.IGNORECASE)
_SUBCLASS = re.compile(r"SubClass_([0-9A-Fa-f]{2})", re.IGNORECASE)
_PROT = re.compile(r"Prot_([0-9A-Fa-f]{2})", re.IGNORECASE)
#: ``Port_#0002.Hub_#0004``
_LOCATION = re.compile(r"Port_#(\d+)\.Hub_#(\d+)", re.IGNORECASE)
#: The trailing ``(COM5)`` Windows appends to a serial port's friendly name. Split off so
#: the displayed name does not depend on which COM number the machine happened to assign.
_COM_SUFFIX = re.compile(r"\s*\(COM\d+\)\s*$", re.IGNORECASE)
_COM_NAME = re.compile(r"^COM\d+$", re.IGNORECASE)

_HUB_CLASS = 0x09
_ROOT_HUB_PREFIX = "USB\\ROOT_HUB"

#: How long the PnP query may take. A machine with a dozen hubs returns in about a
#: second; the margin is for a cold PowerShell start on a loaded system.
_TIMEOUT_SECONDS = 20


def collect_tree(*, include_descriptors: bool = True) -> m.UsbTree:
    """Build the tree from the PnP database.

    ``include_descriptors`` is accepted and ignored -- the platform has none to give --
    so both backends present the same signature and the dispatcher in
    :mod:`src.usb.tree` does not have to know which one it got.
    """

    tree = m.UsbTree(
        platform=PLATFORM,
        source=SOURCE,
        detail_level=m.DETAIL_TOPOLOGY,
        detail_note=DETAIL_NOTE,
    )

    powershell = resolve_tool(CAPABILITY)
    if powershell is None:
        tree.detail_note = (
            "未找到可用的 PowerShell（工具清单 windows.device_info 不可用），"
            "无法读取系统 PnP 设备树，只能给出空树。"
        )
        tree.warnings.append("PowerShell 不可用，USB 设备树无法枚举。")
        return tree

    payload, error = _run_powershell(str(powershell.executable), _SCRIPT)
    if error:
        tree.detail_note = f"读取系统 PnP 设备树失败（{error}），只能给出空树。"
        tree.warnings.append(f"PowerShell 查询失败：{error}")
        return tree

    items = parse_pnp_items(payload)
    if not items:
        tree.detail_note = "系统 PnP 数据库中没有任何在线 USB 设备。"
        return tree

    tree.hosts = build_hosts(items)
    if not tree.hosts:
        tree.detail_note = "PnP 记录里没有可用的父子关系，无法还原出设备树结构。"
    tree.warnings.extend(_completeness_warnings(items))
    return tree


def _run_powershell(executable: str, script: str) -> tuple[str, str]:
    """Run the query. Returns ``(stdout, error)``, the error empty on success."""

    try:
        result = subprocess.run(
            [executable, "-NoProfile", "-ExecutionPolicy", "Bypass", "-Command", script],
            capture_output=True,
            text=True,
            encoding="utf-8",
            errors="replace",
            timeout=_TIMEOUT_SECONDS,
            check=False,
        )
    except (OSError, subprocess.SubprocessError) as exc:
        return "", str(exc)

    if result.returncode != 0:
        lines = (result.stderr or "").strip().splitlines()
        return "", lines[-1] if lines else f"退出码 {result.returncode}"
    return result.stdout, ""


#: One query for the whole tree. Reading properties per device would mean one PowerShell
#: process per property, which on a machine with several hubs costs seconds of latency
#: for data that one pass already has.
_SCRIPT = r"""
$ErrorActionPreference = 'SilentlyContinue'
$keys = @(
  'DEVPKEY_Device_FriendlyName',
  'DEVPKEY_Device_BusReportedDeviceDesc',
  'DEVPKEY_Device_DeviceDesc',
  'DEVPKEY_Device_Manufacturer',
  'DEVPKEY_Device_PortName',
  'DEVPKEY_Device_DriverDesc',
  'DEVPKEY_Device_LocationInfo',
  'DEVPKEY_Device_Address',
  'DEVPKEY_Device_BusNumber',
  'DEVPKEY_Device_Parent',
  'DEVPKEY_Device_HardwareIds',
  'DEVPKEY_Device_CompatibleIds'
)
Get-PnpDevice -PresentOnly |
  Where-Object { $_.InstanceId -like 'USB\*' } |
  ForEach-Object {
    $id = [string]$_.InstanceId
    $props = @{}
    foreach ($p in (Get-PnpDeviceProperty -InstanceId $id -KeyName $keys)) {
      $props[$p.KeyName] = $p.Data
    }
    [pscustomobject]@{
      instance_id    = $id
      status         = [string]$_.Status
      service        = [string]$_.Service
      friendly       = [string]$props['DEVPKEY_Device_FriendlyName']
      bus_reported   = [string]$props['DEVPKEY_Device_BusReportedDeviceDesc']
      device_desc    = [string]$props['DEVPKEY_Device_DeviceDesc']
      manufacturer   = [string]$props['DEVPKEY_Device_Manufacturer']
      port_name      = [string]$props['DEVPKEY_Device_PortName']
      driver_desc    = [string]$props['DEVPKEY_Device_DriverDesc']
      location       = [string]$props['DEVPKEY_Device_LocationInfo']
      address        = [string]$props['DEVPKEY_Device_Address']
      bus_number     = [string]$props['DEVPKEY_Device_BusNumber']
      parent         = [string]$props['DEVPKEY_Device_Parent']
      hardware_ids   = [string]::Join(' ', @($props['DEVPKEY_Device_HardwareIds']))
      compatible_ids = [string]::Join(' ', @($props['DEVPKEY_Device_CompatibleIds']))
    }
  } | ConvertTo-Json -Depth 4 -Compress
"""


# ── parsing ──────────────────────────────────────────────────────────────────


def parse_pnp_items(payload: str) -> list[dict[str, Any]]:
    """Parse the PowerShell JSON into a list of device records.

    ``ConvertTo-Json`` emits a bare object rather than a one-element array when the query
    matches a single device, and prints nothing at all when it matches none, so all three
    shapes are handled. Anything unparseable yields an empty list: a malformed payload is
    a reason to show nothing, never a reason to show something invented.
    """

    text = payload.strip()
    if not text:
        return []
    try:
        data = json.loads(text)
    except ValueError:
        return []
    if isinstance(data, dict):
        data = [data]
    if not isinstance(data, list):
        return []
    return [item for item in data if isinstance(item, dict) and item.get("instance_id")]


def _text(item: dict[str, Any], key: str) -> str:
    """A string field, tolerating the array PowerShell sometimes hands back."""

    value = item.get(key)
    if isinstance(value, list):
        return " ".join(str(part) for part in value if part).strip()
    return str(value).strip() if value is not None else ""


def _hex_of(pattern: re.Pattern[str], text: str) -> int | None:
    match = pattern.search(text)
    return int(match.group(1), 16) if match else None


def _ids_text(item: dict[str, Any]) -> str:
    return " ".join((_text(item, "hardware_ids"), _text(item, "compatible_ids")))


def class_triple(item: dict[str, Any]) -> str:
    """The interface class triple, recovered from the hardware and compatible IDs.

    Windows keeps the USB class codes in the ``USB\\Class_FF&SubClass_00&Prot_00``
    identifier, which is the only place they survive on this platform. A device that
    declares no class at all (``Class_00``, meaning "the interfaces say") returns an
    empty string rather than ``00/00/00``, which would read as a finding instead of a
    gap.
    """

    class_code = _hex_of(_CLASS, _ids_text(item))
    if not class_code:
        return ""
    subclass = _hex_of(_SUBCLASS, _ids_text(item))
    protocol = _hex_of(_PROT, _ids_text(item))
    return "/".join(
        f"{value:02X}" if value is not None else "??"
        for value in (class_code, subclass, protocol)
    )


def _port_number(item: dict[str, Any]) -> int | None:
    match = _LOCATION.search(_text(item, "location"))
    return int(match.group(1)) if match else None


def interface_number(item: dict[str, Any]) -> int | None:
    """Which interface of a composite device this node is, from its ``MI_`` suffix."""

    return _hex_of(_MI, str(item.get("instance_id", "")))


def is_hub(item: dict[str, Any]) -> bool:
    if str(item.get("instance_id", "")).upper().startswith(_ROOT_HUB_PREFIX):
        # A root hub reports no compatible IDs of its own, so the name is the only tell.
        return True
    return _hex_of(_CLASS, _ids_text(item)) == _HUB_CLASS


def com_port(item: dict[str, Any]) -> str:
    """The COM port this node owns, or ``""``.

    The port-name property is authoritative; the friendly name's ``(COM5)`` suffix is the
    fallback for nodes where that property is not populated.
    """

    reported = _text(item, "port_name").upper()
    if _COM_NAME.match(reported):
        return reported
    match = re.search(r"\((COM\d+)\)", _text(item, "friendly"), re.IGNORECASE)
    return match.group(1).upper() if match else ""


def display_name(item: dict[str, Any]) -> str:
    """The node's own name, without the COM suffix Windows appends to serial ports."""

    for key in ("friendly", "bus_reported", "device_desc"):
        text = _text(item, key)
        if text:
            return _COM_SUFFIX.sub("", text).strip()
    return ""


def _parent_id(item: dict[str, Any]) -> str:
    """The parent's instance id: from the OS when it says, from the id when it does not.

    An interface node is ``...&MI_02\\SERIAL``; stripping the ``MI_`` (and the ``&REV_``
    that may follow) leaves the device node it belongs to. That is the fallback for when
    the parent property is missing, which happens for a device whose parent has already
    been unplugged.
    """

    reported = _text(item, "parent")
    if reported:
        return reported
    instance = str(item.get("instance_id", ""))
    # Right-partitioned: an instance id is ``<enumerator>\\<hardware id>\\<instance>``,
    # so the ``MI_`` suffix is in the *second* segment and splitting on the first
    # backslash would leave only ``USB``.
    head, separator, tail = instance.rpartition("\\")
    stripped = re.sub(r"&MI_[0-9A-Fa-f]{2}", "", head, flags=re.IGNORECASE)
    stripped = re.sub(r"&REV_[0-9A-Fa-f]{4}", "", stripped, flags=re.IGNORECASE)
    if not separator or stripped == head:
        return ""
    return f"{stripped}\\{tail}"


# ── topology ─────────────────────────────────────────────────────────────────


def build_hosts(items: list[dict[str, Any]]) -> list[m.UsbNode]:
    """Reconstruct the tree and return its roots.

    Nesting follows the parent instance ids the OS reports, so the shape is the real bus
    rather than a guess from naming. A node whose parent is not among the present USB
    devices becomes a root: that is the root hub, whose parent is a PCI controller this
    query deliberately does not ask for.
    """

    nodes: dict[str, m.UsbNode] = {}
    parents: dict[str, str] = {}
    for item in items:
        instance = str(item.get("instance_id", ""))
        if instance in nodes:
            continue
        nodes[instance] = _build_node(item)
        parents[instance] = _parent_id(item)

    roots: list[m.UsbNode] = []
    for instance, node in nodes.items():
        parent = nodes.get(parents[instance])
        if parent is None or parent is node:
            roots.append(node)
        else:
            parent.children.append(node)

    for node in nodes.values():
        _aggregate_tty(node)
    for root in roots:
        _label_root_hub(root)
    return roots


def _build_node(item: dict[str, Any]) -> m.UsbNode:
    instance = str(item.get("instance_id", ""))
    number = interface_number(item)
    hub = is_hub(item)
    port = com_port(item)
    triple = class_triple(item)
    name = display_name(item)

    if number is not None:
        kind = m.INTERFACE
        label = f"接口 {number}" + (f"（{name}）" if name else "")
    elif hub:
        kind, label = m.HUB, name or instance
    else:
        kind, label = m.DEVICE, name or instance

    node = m.UsbNode(
        id=instance,
        kind=kind,
        label=label,
        usb_path=instance,
        bus=_digits(_text(item, "bus_number")),
        address=_digits(_text(item, "address")),
        port_number=_port_number(item),
        interface_number=number,
        state=_text(item, "status").lower(),
        vid=_hex_of(_VID, instance),
        pid=_hex_of(_PID, instance),
        class_triple=triple,
        manufacturer=_text(item, "manufacturer"),
        product=name,
        driver=_text(item, "service") or _text(item, "driver_desc"),
        # Windows' nearest equivalent to a tty name, kept in the same field so the
        # jump-off logic and the "which ports does this node offer" display are shared
        # between the platforms instead of written twice.
        tty=[port] if port else [],
    )

    # A composite device's own node describes the device, not a function; its interfaces
    # are separate nodes and get their own. A device with no ``MI_`` children *is* its
    # single interface, so it is classified on the same terms as one.
    if number is not None or not hub:
        node.roles = [_role_for(item, triple, name, number=number or 0)]
    return node


def _role_for(item: dict[str, Any], triple: str, name: str, *, number: int) -> InterfaceRole:
    """Classify one interface from what PnP offers."""

    class_code, subclass, protocol = _split_triple(triple)
    return classify_interface(
        InterfaceFacts(
            interface_number=number,
            class_code=class_code,
            subclass=subclass,
            protocol=protocol,
            interface_string=name,
            driver=_text(item, "service"),
            # Named for what it is. A Windows friendly name is composed by the driver or
            # the system and is not the device's own iInterface string, so the basis says
            # so and the role logic ranks it a step below the descriptor.
            string_source="Windows 设备友好名",
            string_is_device_declared=False,
        ),
        composition=_composition(item),
    )


def _split_triple(triple: str) -> tuple[int, int, int]:
    values: list[int] = []
    for part in triple.split("/"):
        try:
            values.append(int(part, 16))
        except ValueError:
            values.append(0)
    while len(values) < 3:
        values.append(0)
    return values[0], values[1], values[2]


def _composition(item: dict[str, Any]) -> ModuleComposition | None:
    instance = str(item.get("instance_id", ""))
    vid = _hex_of(_VID, instance)
    pid = _hex_of(_PID, instance)
    if vid is None or pid is None:
        return None
    return lookup_composition(vid, pid)


def _digits(text: str) -> int | None:
    match = re.search(r"\d+", text)
    return int(match.group(0)) if match else None


def _aggregate_tty(node: m.UsbNode) -> None:
    """Give a container the union of the COM ports beneath it, for display only.

    Depth first, so a child's own union is complete before its parent asks for it --
    iterating the flat node list in the order the query happened to return would collect
    from children that had not been aggregated yet and silently yield nothing.

    :attr:`UsbNode.is_serial` still refuses to treat a hub as a way in, because opening a
    session needs one specific port.
    """

    for child in node.children:
        _aggregate_tty(child)
    if node.kind == m.INTERFACE:
        return
    collected = list(node.tty)
    for child in node.children:
        for port in child.tty:
            if port not in collected:
                collected.append(port)
    node.tty = collected


def _label_root_hub(root: m.UsbNode) -> None:
    """A root hub sits directly under a controller that is not a USB device."""

    if root.kind != m.HUB or not root.children:
        return
    root.label = f"根集线器 {root.label}"


def _completeness_warnings(items: list[dict[str, Any]]) -> list[str]:
    """Observations about how complete the picture is, in the words the page shows."""

    warnings: list[str] = []
    interfaces = [item for item in items if interface_number(item) is not None]
    if interfaces and not any(com_port(item) for item in interfaces):
        warnings.append(
            "本次枚举到的接口都没有附带 COM 口名，"
            "串口相关的跳转可能因此不可用（驱动尚未加载或设备正被占用）。"
        )
    if not any(is_hub(item) for item in items):
        warnings.append("PnP 记录里没有集线器，树结构可能不完整。")
    return warnings


def find_node(hosts: list[m.UsbNode], device: str) -> m.UsbNode | None:
    """The node owning ``device`` -- a ``COM5``-style port name, case-insensitive.

    Containers carry the union of their descendants' ports for display, so several nodes
    on one path match and the *most specific* one is the answer: the interface that owns
    the port, not every ancestor that mentions it.
    """

    wanted = device.strip().upper()
    if not wanted:
        return None

    best: m.UsbNode | None = None
    best_depth = -1
    for host in hosts:
        for depth, node in _walk_with_depth(host, 0):
            if depth > best_depth and wanted in (name.upper() for name in node.tty):
                best, best_depth = node, depth
    return best


def _walk_with_depth(node: m.UsbNode, depth: int) -> Iterator[tuple[int, m.UsbNode]]:
    yield depth, node
    for child in node.children:
        yield from _walk_with_depth(child, depth + 1)

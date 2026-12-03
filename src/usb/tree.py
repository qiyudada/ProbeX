"""The public surface of the USB device tree.

Three entry points, one per consumer:

:func:`collect_usb_tree`
    Build the whole tree, choosing the platform backend. The CLI's ``probex usb``, the
    MCP tool and the desktop ``/api/usb/tree`` endpoint all start here.
:func:`port_usb_info`
    Map **one** serial device back to the node that owns it. This is what
    :mod:`src.serial_engine` calls once per port on the list, which is why it takes an
    already-built tree: rebuilding the bus for each of six ports would read the same
    sysfs entries six times.
:func:`format_tree_text`
    The indented text tree the CLI prints.

The tty -> node mapping differs by platform and both halves were established by
inspection rather than assumption:

* **Linux.** ``/sys/class/tty/<tty>/device`` is a symlink that resolves either straight
  to the interface directory (``3-3.1:1.0``, what CDC-ACM does) or to a ``ttyUSB1``
  child whose *parent* is the interface directory (what the USB-serial driver does).
  Both shapes are tested, because getting this wrong would silently attribute every
  ``ttyUSB*`` to nothing. A platform serial port (``ttyS0``, the 8250 driver) matches
  neither and correctly has no USB node.
* **Windows.** The port name (``COM5``) is carried on the PnP node itself, so there is
  nothing to resolve -- but a container reports the union of its children's ports for
  display, so the match has to take the most specific node rather than the first.
"""

from __future__ import annotations

import os
import platform
import re
from pathlib import Path
from typing import Any

from src.usb import model as m
from src.usb.backends import linux_sysfs, windows_pnp

#: ``3-4.2:1.2`` -- an interface directory name, on either side of the platforms.
_INTERFACE_ID = re.compile(r"^.+:\d+\.\d+$")

PLATFORM_LINUX = "linux"
PLATFORM_WINDOWS = "windows"


def collect_usb_tree(
    *,
    include_descriptors: bool = True,
    sysfs_root: Path | None = None,
) -> m.UsbTree:
    """Build the USB tree for this machine.

    ``sysfs_root`` only affects the Linux backend, and only tests pass it. An
    unimplemented platform returns an empty tree naming the platform rather than an
    empty tree that looks like a machine with no USB devices.
    """

    system = platform.system().lower()
    if system == PLATFORM_WINDOWS:
        return windows_pnp.collect_tree(include_descriptors=include_descriptors)
    if system == PLATFORM_LINUX:
        return linux_sysfs.collect_tree(
            sysfs_root=sysfs_root or Path("/sys"),
            include_descriptors=include_descriptors,
        )

    tree = m.UsbTree(
        platform=system,
        source="",
        detail_level=m.DETAIL_TOPOLOGY,
        detail_note=(
            f"当前平台（{system}）还没有 USB 设备树后端："
            f"目前实现了 Linux（sysfs）与 Windows（PnP）。此处只能给出空树。"
        ),
    )
    return tree


def port_usb_info(
    device: str,
    *,
    tree: m.UsbTree | None = None,
    sysfs_root: Path | None = None,
) -> dict[str, Any] | None:
    """Where ``device`` (``ttyUSB1``, ``/dev/ttyUSB1``, ``ttyACM0``, ``COM5``) sits.

    ``None`` means "this port is not on the USB bus" -- a platform serial port, or a
    name that does not exist. That is an answer, not a failure: the caller says nothing
    about USB for that port rather than inventing a parent for it.

    Pass ``tree`` when mapping several ports; it is the whole reason this function does
    not build one itself.
    """

    # Callers hand this whatever their own listing uses: pyserial spells a Linux port
    # ``/dev/ttyUSB1`` while sysfs and the Windows backend both name it without a
    # directory, so the basename is taken rather than assuming either spelling. It also
    # has to happen before the sibling comparison below, which matches on the name.
    name = os.path.basename((device or "").strip())
    if not name:
        return None

    if tree is None:
        tree = collect_usb_tree(sysfs_root=sysfs_root)

    if tree.platform == PLATFORM_WINDOWS:
        node = windows_pnp.find_node(tree.hosts, name)
    else:
        node = _linux_node(tree, name, sysfs_root or Path("/sys"))
    if node is None:
        return None

    return _describe(tree, name, node)


def _linux_node(tree: m.UsbTree, device: str, sysfs_root: Path) -> m.UsbNode | None:
    node_id = _linux_interface_id(device, sysfs_root)
    return tree.find(node_id) if node_id else None


def _linux_interface_id(device: str, sysfs_root: Path) -> str:
    """The interface node id owning a tty, from the symlink in ``/sys/class/tty``."""

    link = sysfs_root / "class" / "tty" / device / "device"
    try:
        real = Path(os.path.realpath(link))
    except OSError:
        return ""
    # Two shapes: the link lands on the interface directory itself, or on a tty child
    # of it. Checking the path itself first keeps a directory named like an interface
    # from being skipped in favour of its parent.
    for candidate in (real, real.parent):
        if _INTERFACE_ID.match(candidate.name):
            return candidate.name
    return ""


def _describe(tree: m.UsbTree, device: str, node: m.UsbNode) -> dict[str, Any]:
    """The payload :meth:`SerialEngine._port_info` merges into its port dictionaries.

    Device-level facts (vendor, product, serial) come from the *device* node even when
    the match is one of its interfaces: they describe the module, and an interface node
    carries only its own string. The interface contributes its number, its driver and its
    role.
    """

    device_node = _device_node(tree, node) or node
    role = node.roles[0] if node.roles else None
    payload: dict[str, Any] = {
        "node_id": node.id,
        "kind": node.kind,
        "label": node.label,
        "usb_path": device_node.usb_path,
        "bus": device_node.bus,
        "address": device_node.address,
        "port_number": device_node.port_number,
        "interface_number": node.interface_number,
        "vid": device_node.vid,
        "pid": device_node.pid,
        "vid_pid": device_node.vid_pid,
        "manufacturer": device_node.manufacturer,
        "product": device_node.product,
        "serial": device_node.serial,
        "driver": node.driver,
        "detail_level": tree.detail_level,
    }
    if device_node is not node:
        payload["device_node_id"] = device_node.id
    if role is not None:
        payload.update({
            "role": role.kind,
            "role_label": role.label,
            "role_confidence": role.confidence,
            "role_basis": list(role.basis),
        })
    siblings = _sibling_ports(tree, node, device)
    if siblings:
        payload["sibling_ports"] = siblings
    return {key: value for key, value in payload.items() if value not in ("", None, [])}


def _sibling_ports(tree: m.UsbTree, node: m.UsbNode, device: str) -> list[dict[str, str]]:
    """The other serial ports on the same device, each with what is known about it.

    This answers the question the tool exists for -- "``ttyUSB2`` declares no function;
    what are its neighbours?" -- so a neighbour carries its own label and confidence
    rather than being a bare name the reader would then have to look up themselves.
    """

    device_node = _device_node(tree, node)
    if device_node is None:
        return []

    siblings: list[dict[str, str]] = []
    for child in device_node.children:
        for other in child.tty:
            if other.upper() == device.upper():
                continue
            entry: dict[str, str] = {"device": other}
            if child.interface_number is not None:
                entry["interface_number"] = str(child.interface_number)
            if child.roles:
                entry["role"] = child.roles[0].kind
                entry["role_label"] = child.roles[0].label
                entry["role_confidence"] = child.roles[0].confidence
            siblings.append(entry)
    return siblings


def _device_node(tree: m.UsbTree, node: m.UsbNode) -> m.UsbNode | None:
    """The device an interface belongs to, or the node itself when it is one.

    A node knows its children but not its parent, so the lookup walks. That is fine here
    because it runs once per port on a list the caller already walked to build.
    """

    if node.kind == m.DEVICE:
        return node
    for candidate in tree.walk():
        if any(child.id == node.id for child in candidate.children):
            return candidate
    return None


def format_tree_text(tree: m.UsbTree, *, show_empty_ports: bool = False) -> str:
    """The CLI's indented text tree, including the note about what is missing."""

    return tree.format_text(show_empty_ports=show_empty_ports)


#: Interface classes that are never a way in to a module's AT/DIAG/log channel: HID,
#: mass storage, video, audio, printer, hub, smart card. A device made only of these
#: is a keyboard, a stick or a camera, and listing it under "no serial port" would bury
#: the one module that actually lost its ports.
_NON_MODULE_CLASSES = frozenset({0x01, 0x03, 0x07, 0x08, 0x09, 0x0B, 0x0E})

#: Kernel drivers that turn an interface into a network device rather than a tty.
_NETWORK_DRIVERS = frozenset({
    "cdc_ncm", "cdc_mbim", "cdc_ether", "rndis_host", "qmi_wwan", "cdc_eem", "usbnet",
    "ipheth", "r8152", "ax88179_178a", "netusb", "rndis", "wdi_ncm", "usbncm",
})

STATUS_SERIAL = "serial"
STATUS_NO_SERIAL = "no-serial"
STATUS_OTHER = "other"


def usb_device_summaries(tree: m.UsbTree) -> list[dict[str, Any]]:
    """One entry per physical USB device (hubs excluded), in bus order.

    This is the "which ports belong to which module" view: each entry carries the
    device's identity, where it is plugged in, and every interface with its tty, its
    network interface and its role. ``status`` says whether the device offers a serial
    port (``serial``), looks like a module that offers none (``no-serial``, with a
    ``hint`` explaining the likely cause), or is unrelated hardware (``other``).
    """

    summaries: list[dict[str, Any]] = []

    def walk(node: m.UsbNode, parent: m.UsbNode | None, trail: list[str]) -> None:
        if node.kind == m.DEVICE:
            summaries.append(_summarise_device(tree, node, trail))
        label = _trail_label(node, parent)
        next_trail = trail + [label] if label else trail
        for child in node.children:
            walk(child, node, next_trail)

    for host in tree.hosts:
        walk(host, None, [])
    return summaries


def _trail_label(node: m.UsbNode, parent: m.UsbNode | None) -> str:
    if node.kind == m.HOST:
        return node.label
    # A root hub is the host controller seen from the bus side; naming both says the
    # same thing twice.
    if node.kind == m.HUB and (parent is None or parent.kind != m.HOST):
        return node.product or node.label
    if node.kind == m.PORT:
        return f"端口 {node.port_number}" if node.port_number is not None else node.label
    return ""


def _summarise_device(tree: m.UsbTree, node: m.UsbNode, trail: list[str]) -> dict[str, Any]:
    interfaces = [child for child in node.children if child.kind == m.INTERFACE]
    net: list[str] = []
    for iface in interfaces:
        net.extend(name for name in iface.net if name not in net)
    status, hint = _device_status(tree, node, interfaces, net)
    entry: dict[str, Any] = {
        "id": node.id,
        "label": node.product or node.label,
        "usb_path": node.usb_path,
        "bus": node.bus,
        "address": node.address,
        "port_number": node.port_number,
        "speed": node.speed,
        "vid_pid": node.vid_pid,
        "manufacturer": node.manufacturer,
        "product": node.product,
        "serial": node.serial,
        "location": " › ".join(trail),
        "tty": list(node.tty),
        "net": net,
        "status": status,
        "hint": hint,
        "interfaces": [_summarise_interface(iface) for iface in interfaces],
    }
    return {key: value for key, value in entry.items() if value not in ("", None)}


def _summarise_interface(iface: m.UsbNode) -> dict[str, Any]:
    role = iface.roles[0] if iface.roles else None
    entry: dict[str, Any] = {
        "id": iface.id,
        "number": iface.interface_number,
        "name": iface.product,
        "class_triple": iface.class_triple,
        "driver": iface.driver,
        "tty": list(iface.tty),
        "net": list(iface.net),
    }
    if role is not None:
        entry.update({
            "role": role.kind,
            "role_label": role.label,
            "role_confidence": role.confidence,
        })
    return {key: value for key, value in entry.items() if value not in ("", None)}


def _class_code(triple: str) -> int | None:
    head = (triple or "").split("/", 1)[0]
    try:
        return int(head, 16)
    except ValueError:
        return None


def _device_status(
    tree: m.UsbTree, node: m.UsbNode, interfaces: list[m.UsbNode], net: list[str]
) -> tuple[str, str]:
    if node.tty:
        return STATUS_SERIAL, ""

    classes = {_class_code(iface.class_triple) for iface in interfaces}
    classes.discard(None)
    if not classes:
        own = _class_code(node.class_triple)
        if own is not None:
            classes = {own}
    if classes and classes <= _NON_MODULE_CLASSES:
        return STATUS_OTHER, ""

    unbound = [iface for iface in interfaces if not iface.driver]
    networked = [
        iface for iface in interfaces if iface.net or iface.driver.lower() in _NETWORK_DRIVERS
    ]
    if unbound:
        numbers = ", ".join(
            str(iface.interface_number) for iface in unbound if iface.interface_number is not None
        )
        lead = f"{len(unbound)} 个接口（If {numbers}）未绑定驱动" if numbers else "有接口未绑定驱动"
        if tree.platform == PLATFORM_WINDOWS:
            return STATUS_NO_SERIAL, f"{lead}，系统没有为它创建 COM 口。请安装模块厂商的 USB 串口驱动。"
        vid_pid = node.vid_pid.replace(":", " ") if node.vid_pid else "<vid> <pid>"
        return STATUS_NO_SERIAL, (
            f"{lead}，内核没有为它创建 tty。通常是 option 驱动尚未收录该 PID，可临时执行："
            f"sudo modprobe option && echo {vid_pid} | sudo tee /sys/bus/usb-serial/drivers/option1/new_id"
        )
    if networked and len(networked) == len(interfaces):
        drivers = sorted({iface.driver for iface in networked if iface.driver})
        what = "/".join(drivers) or "网卡"
        netdev = f"（网卡 {', '.join(net)}）" if net else ""
        return STATUS_NO_SERIAL, (
            f"当前 USB 组合只暴露网络接口 {what}{netdev}，没有 AT/DIAG 串口。"
            "需要把模块切换到包含串口的 USB 模式/组合，重新枚举后才会出现串口。"
        )
    return STATUS_NO_SERIAL, "该设备当前没有暴露串口接口。"


def devices_without_serial(tree: m.UsbTree) -> list[dict[str, Any]]:
    """The modules that are on the bus but offer no serial port, with the reason."""

    return [entry for entry in usb_device_summaries(tree) if entry.get("status") == STATUS_NO_SERIAL]

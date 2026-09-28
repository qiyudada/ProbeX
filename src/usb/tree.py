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

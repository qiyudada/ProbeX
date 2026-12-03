"""The device tree data model and its JSON projection.

One node type covers every level -- host controller, hub, port, device, interface --
because the levels differ in which fields they fill, not in how they behave: a tree
walk, a JSON dump and a detail pane all treat them uniformly. ``kind`` says what a node
is; the fields that do not apply to it stay empty.

:meth:`UsbNode.to_dict` is what the CLI's ``--json``, the MCP tool and the desktop
``/api/usb/tree`` endpoint all emit, so the JSON contract lives in exactly one place.
Keys are snake_case to match the rest of the tool's Python-emitted JSON (``probex list
--json``, ``probex hwinfo --format json``).
"""

from __future__ import annotations

from dataclasses import dataclass, field
from typing import Any, Iterator

from src.usb.descriptors import UsbDescriptor
from src.usb.roles import InterfaceRole, confidence_label

#: ``kind`` values. A port node always exists, even with nothing plugged in, which is
#: what lets the page show a hub's empty ports the way USBView does.
HOST = "host"
HUB = "hub"
PORT = "port"
DEVICE = "device"
INTERFACE = "interface"

#: How much of the picture the platform could actually provide.
DETAIL_FULL = "full"
DETAIL_TOPOLOGY = "topology"


@dataclass
class UsbNode:
    """One node of the USB tree.

    ``id`` is the handle every other surface uses to refer to a node (``probex usb
    --details <id>``, the desktop page's selection): the sysfs name on Linux
    (``3-4.2``, ``3-4.2:1.2``, ``3-3-port1``), the PnP instance ID on Windows.
    """

    id: str
    kind: str
    label: str
    usb_path: str = ""
    bus: int | None = None
    address: int | None = None
    #: The physical port this node sits on: its own number for a port node, the port it
    #: is plugged into for a device or hub. ``None`` when the platform does not say.
    port_number: int | None = None
    #: ``bInterfaceNumber``, on interface nodes only. Distinct from ``port_number`` --
    #: an interface has no physical port, and conflating the two puts a port number on a
    #: node that does not have one.
    interface_number: int | None = None
    state: str = ""
    speed: str = ""
    vid: int | None = None
    pid: int | None = None
    class_triple: str = ""
    manufacturer: str = ""
    product: str = ""
    serial: str = ""
    driver: str = ""
    #: tty devices reachable through this node, e.g. ``["ttyUSB1"]``. An interface
    #: node carries its own; device and hub nodes carry the union of their children's,
    #: which is what the page shows as "this device offers these ports".
    tty: list[str] = field(default_factory=list)
    #: Network interfaces this interface node registered (``enx5ae7c54b08a5``,
    #: ``wwan0``). A module in an NCM/RNDIS/MBIM-only composition has no tty at all,
    #: and the netdev name is then the only thing that tells the reader it is alive.
    net: list[str] = field(default_factory=list)
    #: Roles of the interfaces this node carries. Interface nodes hold exactly one.
    roles: list[InterfaceRole] = field(default_factory=list)
    #: Raw descriptors. Empty when the platform cannot supply them or the caller asked
    #: for topology only -- the reason goes in :attr:`notes`, never left implicit.
    descriptors: list[UsbDescriptor] = field(default_factory=list)
    #: Everything worth telling the user that does not fit a field above.
    notes: list[str] = field(default_factory=list)
    children: list[UsbNode] = field(default_factory=list)

    @property
    def vid_pid(self) -> str:
        if self.vid is None or self.pid is None:
            return ""
        return f"{self.vid:04x}:{self.pid:04x}"

    @property
    def is_serial(self) -> bool:
        """Whether this node is itself a way in to a serial port.

        Hubs and ports deliberately do not qualify even though they carry the union of
        their descendants' ``tty`` lists for display: opening a session needs one
        specific port, and a hub is not one.
        """

        return self.kind in (DEVICE, INTERFACE) and bool(self.tty)

    def walk(self) -> Iterator[UsbNode]:
        """This node and every descendant, depth first, in tree order."""

        yield self
        for child in self.children:
            yield from child.walk()

    def to_dict(self, *, include_descriptors: bool = True) -> dict[str, Any]:
        payload: dict[str, Any] = {
            "id": self.id,
            "kind": self.kind,
            "label": self.label,
        }
        optional: dict[str, Any] = {
            "usb_path": self.usb_path,
            "bus": self.bus,
            "address": self.address,
            "port_number": self.port_number,
            "interface_number": self.interface_number,
            "state": self.state,
            "speed": self.speed,
            "vid": self.vid,
            "pid": self.pid,
            "vid_pid": self.vid_pid,
            "class_triple": self.class_triple,
            "manufacturer": self.manufacturer,
            "product": self.product,
            "serial": self.serial,
            "driver": self.driver,
            "tty": self.tty,
            "net": self.net,
        }
        payload.update({key: value for key, value in optional.items() if value not in ("", None, [])})
        if self.roles:
            payload["roles"] = [role.to_dict() for role in self.roles]
        if self.notes:
            payload["notes"] = self.notes
        if include_descriptors and self.descriptors:
            payload["descriptors"] = [item.to_dict() for item in self.descriptors]
        if self.children:
            payload["children"] = [
                child.to_dict(include_descriptors=include_descriptors) for child in self.children
            ]
        return payload

    def format_text(self, indent: int = 0, *, show_empty_ports: bool = False) -> str:
        """The CLI's indented text tree.

        A node's own facts go on its label line so the indentation keeps meaning "this
        is a child"; only the long-form evidence and the caveats get lines of their own,
        and they come before the children so a subtree is never interrupted.

        Empty ports are hidden by default because a machine with a few hubs is mostly
        empty ports otherwise, and they carry no information until something is plugged
        in. ``show_empty_ports`` is the ``--all-ports`` flag.
        """

        children = [
            child
            for child in self.children
            if show_empty_ports or child.kind != PORT or child.children
        ]
        marker = "  " * indent
        summary = self._summary()
        lines = [f"{marker}{self.label}{f'  · {summary}' if summary else ''}"]
        for role in self.roles:
            lines.append(f"{marker}  依据: {'; '.join(role.basis) or '无'}")
            if role.note:
                lines.append(f"{marker}  ! {role.note}")
        lines.extend(f"{marker}  ! {note}" for note in self.notes)
        lines.extend(
            child.format_text(indent + 1, show_empty_ports=show_empty_ports)
            for child in children
        )
        return "\n".join(lines)

    def _summary(self) -> str:
        """The short facts, joined for the label line."""

        parts: list[str] = []
        # Only an exceptional port state is worth printing. "configured" is what every
        # occupied port says, and repeating it on every line buries the one empty port
        # the reader is looking for under --all-ports.
        if self.state and self.state != "configured":
            parts.append(self.state)
        # An interface's VID:PID is its parent device's, so repeating it there is noise.
        if self.vid_pid and self.kind in (DEVICE, HUB):
            parts.append(self.vid_pid)
        if self.class_triple:
            parts.append(self.class_triple)
        if self.driver:
            parts.append(f"driver={self.driver}")
        if self.speed:
            parts.append(f"{self.speed} Mbps")
        if self.tty:
            parts.append("tty=" + ",".join(self.tty))
        if self.net:
            parts.append("net=" + ",".join(self.net))
        parts.extend(f"[{role.label}·{confidence_label(role.confidence)}]" for role in self.roles)
        return " · ".join(parts)


@dataclass
class UsbTree:
    """A whole machine's USB tree, plus how complete the picture is.

    ``detail_level`` is the honesty switch the UI keys off. ``full`` means the raw
    descriptors are present; ``topology`` means the platform gave us the shape of the
    bus but not the descriptor bytes, and ``detail_note`` says why in the words the
    page shows the user.
    """

    platform: str
    source: str
    hosts: list[UsbNode] = field(default_factory=list)
    detail_level: str = DETAIL_FULL
    detail_note: str = ""
    warnings: list[str] = field(default_factory=list)
    #: Which configuration the descriptors describe, when that could be determined.
    #: sysfs only ever caches the active one, and a device with several is a fact the
    #: reader needs rather than a detail to hide.
    configuration_note: str = ""

    def walk(self) -> Iterator[UsbNode]:
        for host in self.hosts:
            yield from host.walk()

    def find(self, node_id: str) -> UsbNode | None:
        for node in self.walk():
            if node.id == node_id:
                return node
        return None

    def tty_nodes(self) -> list[UsbNode]:
        """Every node that is a way in to a serial port."""

        return [node for node in self.walk() if node.is_serial]

    def to_dict(self, *, include_descriptors: bool = True) -> dict[str, Any]:
        payload: dict[str, Any] = {
            "platform": self.platform,
            "source": self.source,
            "detail_level": self.detail_level,
            "detail_note": self.detail_note,
            "hosts": [
                host.to_dict(include_descriptors=include_descriptors) for host in self.hosts
            ],
        }
        if self.configuration_note:
            payload["configuration_note"] = self.configuration_note
        if self.warnings:
            payload["warnings"] = self.warnings
        return payload

    def format_text(self, *, show_empty_ports: bool = False) -> str:
        """The tree as indented text, with its limits stated under it.

        The caveats travel with the tree rather than being left to the caller: a warning
        means the enumeration skipped something, and a tree printed without it reads as
        the whole bus. ``descriptors`` likewise only ever covers the active
        configuration, so a device with several would have its partial descriptor set
        read as the complete one.
        """

        if not self.hosts:
            # Nothing was enumerated, so the reason is the whole answer rather than a
            # footnote to "no devices": "/sys/bus/usb/devices 不存在" and an empty bus
            # are different facts, and only one of them is worth saying.
            if self.detail_note:
                return self.detail_note
            return "\n\n".join(["未发现 USB 设备。", *self._other_caveats()])

        body = "\n".join(
            host.format_text(show_empty_ports=show_empty_ports) for host in self.hosts
        )
        caveats = self.caveats()
        return body + "\n\n" + "\n".join(caveats) if caveats else body

    def caveats(self) -> list[str]:
        """Everything that says this picture is incomplete, in display order."""

        lines: list[str] = []
        if self.detail_note:
            lines.append(self.detail_note)
        lines.extend(self._other_caveats())
        return lines

    def _other_caveats(self) -> list[str]:
        """The caveats that are not ``detail_note``, which callers handle separately."""

        lines: list[str] = []
        if self.configuration_note:
            lines.append(self.configuration_note)
        lines.extend(f"枚举警告：{warning}" for warning in self.warnings)
        return lines

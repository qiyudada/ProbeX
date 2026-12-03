"""Enumerate the USB tree by reading sysfs.

``/sys/bus/usb/devices`` already holds the whole picture, so this backend reads rather
than probes: no ioctl, no root, no ``lsusb``. What it reads, and why each piece is
trustworthy:

``<dev>/descriptors``
    The raw descriptor bytes the kernel cached for the **active** configuration. This
    is the device's own report of itself, and it is world-readable.
``<iface>/interface``
    The ``iInterface`` string descriptor, i.e. the function name the device declares.
    Named ``interface`` rather than ``iInterface`` in sysfs. This is the strongest
    evidence :mod:`src.usb.roles` has.
``<iface>/driver``
    Symlink to the bound driver. **May be absent**, which is not an error: an interface
    with no driver has no tty, and saying so is useful diagnostics.
``<hub iface>/<hub>-port<N>/``
    Port state, including the ports with nothing plugged in. Ports hang off the hub's
    *interface* directory, not the hub device directory, and are uniformly named
    ``<hub device name>-port<N>`` for both root hubs (``usb3-port1``) and downstream
    hubs (``3-4-port1``).
``<dev>/maxchild``
    How many ports a hub has. The hub class descriptor that would normally carry this
    (type 0x29) is **not** in the descriptor blob, so the count comes from here and the
    node says so rather than implying it was read off the device.

Two traps this module is written around. First, sysfs mixes number bases: the
descriptor-derived attributes (``idVendor``, ``bInterfaceClass``, …) print as
zero-padded **hex**, while the kernel's own counters (``busnum``, ``maxchild``,
``speed``) print as **decimal**, so :func:`_read_hex` and :func:`_read_dec` are separate
functions rather than one tolerant one. Second, a port with nothing in it has a
``device`` entry that is not there at all, so the symlink must be checked rather than
resolved -- ``os.path.realpath`` on a missing path cheerfully returns the path itself,
whose basename is the string ``device``.

Reading a single attribute can fail for reasons that have nothing to do with the rest
of the tree (a device unplugged mid-walk, a restricted container). Every read is
guarded, and a failure leaves the node short one field and adds a line to
``UsbTree.warnings`` instead of aborting the walk.
"""

from __future__ import annotations

import os
import re
from pathlib import Path

from src.usb import descriptors as d
from src.usb import model as m
from src.usb.compositions import ModuleComposition, lookup_composition
from src.usb.roles import InterfaceFacts, classify_interface

PLATFORM = "linux"
SOURCE = "sysfs"

DEVICES_SUBPATH = Path("bus/usb/devices")

#: ``usb3`` -- a root hub's device directory.
_ROOT_HUB_NAME = re.compile(r"^usb\d+$")
#: ``3-4:1.0`` -- an interface directory. Child devices (``3-4.2``) never contain a
#: colon, so a match inside a device directory is unambiguous.
_INTERFACE_NAME = re.compile(r"^.+:\d+\.\d+$")
#: ``3-4-port2`` -- a port belonging to hub ``3-4``.
_PORT_NAME = re.compile(r"^(?P<hub>.+)-port(?P<number>\d+)$")


def collect_tree(
    *,
    sysfs_root: Path = Path("/sys"),
    include_descriptors: bool = True,
) -> m.UsbTree:
    """Build the USB tree under ``sysfs_root``.

    ``sysfs_root`` is injectable so tests can build a fake tree in ``tmp_path``, the
    same precedent as ``SerialEngine._iter_known_serial_device_paths(base_dir=...)``.
    """

    devices_dir = sysfs_root / DEVICES_SUBPATH
    tree = m.UsbTree(platform=PLATFORM, source=SOURCE)

    if not devices_dir.is_dir():
        tree.detail_level = m.DETAIL_TOPOLOGY
        tree.detail_note = (
            f"未找到 {devices_dir}，本机没有可读的 sysfs USB 总线信息，只能给出空树。"
        )
        return tree

    walker = _Walker(devices_dir, include_descriptors=include_descriptors, tree=tree)
    for entry in sorted(devices_dir.iterdir(), key=lambda item: _natural_key(item.name)):
        if not _ROOT_HUB_NAME.match(entry.name) or not entry.is_dir():
            continue
        host = walker.build_host(entry)
        if host is not None:
            tree.hosts.append(host)

    if not tree.hosts:
        tree.detail_level = m.DETAIL_TOPOLOGY
        tree.detail_note = f"{devices_dir} 下没有找到任何根集线器。"

    return tree


def _natural_key(name: str) -> tuple:
    """Sort ``usb2`` before ``usb10``, and ``3-4.2`` before ``3-4.10``."""

    return tuple(int(part) if part.isdigit() else part for part in re.split(r"(\d+)", name))


# ── reading helpers ──────────────────────────────────────────────────────────


def _read_text(path: Path) -> str:
    try:
        return path.read_text(encoding="utf-8", errors="replace").strip()
    except OSError:
        return ""


def _read_hex(path: Path) -> int | None:
    """A descriptor-derived attribute. sysfs prints these zero-padded in hex."""

    text = _read_text(path)
    if not text:
        return None
    try:
        return int(text, 16)
    except ValueError:
        return None


def _read_dec(path: Path) -> int | None:
    """A kernel counter. sysfs prints these in decimal."""

    text = _read_text(path)
    if not text:
        return None
    try:
        return int(text, 10)
    except ValueError:
        return None


def _link_name(path: Path) -> str:
    """Basename of a symlink's target, or ``""`` when there is no symlink."""

    try:
        return Path(os.readlink(path)).name
    except OSError:
        return ""


def _subsystem_of(path: Path) -> str:
    return _link_name(path / "subsystem")


class _Walker:
    """Holds the per-walk state -- warnings, options -- while building nodes."""

    def __init__(self, devices_dir: Path, *, include_descriptors: bool, tree: m.UsbTree) -> None:
        self.devices_dir = devices_dir
        self.include_descriptors = include_descriptors
        self.tree = tree
        self._compositions: dict[str, ModuleComposition | None] = {}

    # ── hosts ────────────────────────────────────────────────────────────────

    def build_host(self, device_dir: Path) -> m.UsbNode | None:
        bus = _read_dec(device_dir / "busnum")
        if bus is None:
            self.warn(f"{device_dir.name}: 读不到 busnum，跳过该根集线器。")
            return None

        hub = self.build_device(device_dir, kind=m.HUB, is_root_hub=True)
        if hub is None:
            return None

        host = m.UsbNode(
            # Namespaced because the host controller is not a USB device: its root hub
            # already owns the plain ``usb3`` id, and two nodes sharing an id would make
            # ``--details usb3`` ambiguous.
            id=f"host:{hub.id}",
            kind=m.HOST,
            label=f"主机控制器 {device_dir.name}",
            usb_path=hub.usb_path,
            bus=bus,
            speed=hub.speed,
            children=[hub],
        )

        pci = _pci_ancestor(device_dir)
        if pci.get("slot"):
            described = [f"PCI 位置 {pci['slot']}"]
            if pci.get("vendor"):
                described.append(f"厂商 {pci['vendor']}")
            if pci.get("device"):
                described.append(f"设备 {pci['device']}")
            if pci.get("driver"):
                described.append(f"驱动 {pci['driver']}")
            host.notes.append("，".join(described))
        elif pci.get("warning"):
            host.notes.append(pci["warning"])

        return host

    # ── devices ──────────────────────────────────────────────────────────────

    def build_device(
        self,
        device_dir: Path,
        *,
        kind: str,
        is_root_hub: bool = False,
        port_number: int | None = None,
    ) -> m.UsbNode | None:
        name = device_dir.name
        product = _read_text(device_dir / "product")
        manufacturer = _read_text(device_dir / "manufacturer")
        vid = _read_hex(device_dir / "idVendor")
        pid = _read_hex(device_dir / "idProduct")

        if is_root_hub:
            label = f"根集线器 {name}"
        else:
            label = product or manufacturer or name

        node = m.UsbNode(
            id=name,
            kind=kind,
            label=label,
            usb_path=name,
            bus=_read_dec(device_dir / "busnum"),
            address=_read_dec(device_dir / "devnum"),
            port_number=port_number,
            speed=_read_text(device_dir / "speed"),
            vid=vid,
            pid=pid,
            class_triple=_device_triple(device_dir),
            manufacturer=manufacturer,
            product=product,
            serial=_read_text(device_dir / "serial"),
        )

        max_child = _read_dec(device_dir / "maxchild")
        if max_child:
            node.notes.append(
                f"端口数 {max_child} 取自 sysfs maxchild 属性；"
                "hub 类描述符（0x29）不在 sysfs 缓存的描述符字节流里。"
            )

        configurations = _read_dec(device_dir / "bNumConfigurations")
        if configurations and configurations > 1:
            note = (
                f"设备 {name} 报告 {configurations} 个配置，"
                "sysfs 只缓存当前生效配置的描述符，因此描述符部分仅代表该配置。"
            )
            node.notes.append(note)
            if not self.tree.configuration_note:
                self.tree.configuration_note = note

        if self.include_descriptors:
            node.descriptors = self._read_descriptors(device_dir, name)

        composition = self._composition(vid, pid)

        for iface_dir in self._interface_dirs(device_dir, name):
            interface = self.build_interface(
                iface_dir, device=node, hub_name=name, composition=composition
            )
            if interface is not None:
                node.children.append(interface)

        _aggregate_tty(node)
        return node

    def _interface_dirs(self, device_dir: Path, name: str) -> list[Path]:
        """Interface directories of a device, in interface-number order."""

        try:
            entries = list(device_dir.iterdir())
        except OSError as exc:
            self.warn(f"{name}: 无法列出接口目录（{exc.strerror}）。")
            return []
        return sorted(
            (entry for entry in entries if _INTERFACE_NAME.match(entry.name) and entry.is_dir()),
            key=lambda item: _natural_key(item.name),
        )

    # ── interfaces ───────────────────────────────────────────────────────────

    def build_interface(
        self,
        iface_dir: Path,
        *,
        device: m.UsbNode,
        hub_name: str,
        composition: ModuleComposition | None,
    ) -> m.UsbNode | None:
        name = iface_dir.name
        number = _read_hex(iface_dir / "bInterfaceNumber")
        if number is None:
            self.warn(f"{name}: 读不到 bInterfaceNumber，跳过该接口。")
            return None

        class_code = _read_hex(iface_dir / "bInterfaceClass")
        subclass = _read_hex(iface_dir / "bInterfaceSubClass")
        protocol = _read_hex(iface_dir / "bInterfaceProtocol")
        # The attribute is named `interface`, not `iInterface`: this is the string
        # descriptor the device supplied for the interface.
        interface_string = _read_text(iface_dir / "interface")
        driver = _link_name(iface_dir / "driver")
        tty = _tty_names(iface_dir)
        net = _net_names(iface_dir)

        node = m.UsbNode(
            id=name,
            kind=m.INTERFACE,
            label=f"接口 {number}" + (f"（{interface_string}）" if interface_string else ""),
            usb_path=device.usb_path,
            bus=device.bus,
            interface_number=number,
            vid=device.vid,
            pid=device.pid,
            class_triple=_triple(class_code, subclass, protocol),
            driver=driver,
            product=interface_string,
            tty=tty,
            net=net,
        )
        if not driver and not tty:
            node.notes.append(
                "该接口未绑定任何驱动，因此没有可用的串口设备节点。"
                "这通常说明设备未被驱动支持，而不是识别失败。"
            )

        node.roles = [
            classify_interface(
                InterfaceFacts(
                    interface_number=number,
                    class_code=class_code or 0,
                    subclass=subclass or 0,
                    protocol=protocol or 0,
                    interface_string=interface_string,
                    driver=driver,
                ),
                composition=composition,
            )
        ]

        if self.include_descriptors:
            node.descriptors = _interface_descriptors(device.descriptors, number)

        node.children = self.build_ports(iface_dir, hub_name=hub_name, parent=node)
        return node

    # ── ports ────────────────────────────────────────────────────────────────

    def build_ports(self, iface_dir: Path, *, hub_name: str, parent: m.UsbNode) -> list[m.UsbNode]:
        """One node per physical port of the hub this interface belongs to.

        Empty ports are included: a hub's unoccupied ports are part of the picture, and
        ``--all-ports`` decides whether they are shown rather than this code deciding
        whether they exist.
        """

        try:
            entries = list(iface_dir.iterdir())
        except OSError as exc:
            self.warn(f"{iface_dir.name}: 无法列出端口目录（{exc.strerror}）。")
            return []

        ports: list[m.UsbNode] = []
        for entry in sorted(entries, key=lambda item: _natural_key(item.name)):
            match = _PORT_NAME.match(entry.name)
            if not match or match.group("hub") != hub_name or not entry.is_dir():
                continue
            number = int(match.group("number"))
            node = m.UsbNode(
                id=entry.name,
                kind=m.PORT,
                label=f"端口 {number}",
                usb_path=parent.usb_path,
                bus=parent.bus,
                port_number=number,
                state=_read_text(entry / "state"),
            )

            child_name = _port_child(entry)
            if child_name:
                child_dir = self.devices_dir / child_name
                if child_dir.is_dir():
                    child = self.build_device(
                        child_dir,
                        kind=m.HUB if _is_hub(child_dir) else m.DEVICE,
                        # The device's own directory name encodes its port path, but
                        # reading it here means the port number and the port node can
                        # never disagree.
                        port_number=number,
                    )
                    if child is not None:
                        node.children.append(child)
                else:
                    self.warn(f"{entry.name}: 端口指向的设备 {child_name} 在 {self.devices_dir} 中不存在。")

            _aggregate_tty(node)
            ports.append(node)

        return ports

    # ── descriptors ──────────────────────────────────────────────────────────

    def _read_descriptors(self, device_dir: Path, name: str) -> list[d.UsbDescriptor]:
        blob_path = device_dir / "descriptors"
        try:
            blob = blob_path.read_bytes()
        except OSError as exc:
            self.degrade(blob_path, exc)
            return []
        if not blob:
            self.warn(f"{name}: 描述符文件为空。")
            return []
        return d.parse_descriptors(blob)

    def _composition(self, vid: int | None, pid: int | None) -> ModuleComposition | None:
        if vid is None or pid is None:
            return None
        key = f"{vid:04x}:{pid:04x}"
        if key not in self._compositions:
            self._compositions[key] = lookup_composition(vid, pid)
        return self._compositions[key]

    def degrade(self, blob_path: Path, exc: OSError) -> None:
        """Record that the platform cannot supply descriptors, once, with the reason."""

        self.tree.detail_level = m.DETAIL_TOPOLOGY
        self.tree.detail_note = (
            f"读不到 {blob_path}（{exc.strerror}），当前仅有拓扑信息，没有原始描述符。"
        )
        self.warn(f"{blob_path.parent.name}: 描述符不可读（{exc.strerror}）。")

    def warn(self, message: str) -> None:
        if message not in self.tree.warnings:
            self.tree.warnings.append(message)


# ── small readers ────────────────────────────────────────────────────────────


def _triple(class_code: int | None, subclass: int | None, protocol: int | None) -> str:
    if all(value is None for value in (class_code, subclass, protocol)):
        return ""
    return "/".join(f"{value:02X}" if value is not None else "??"
                    for value in (class_code, subclass, protocol))


def _device_triple(device_dir: Path) -> str:
    return _triple(
        _read_hex(device_dir / "bDeviceClass"),
        _read_hex(device_dir / "bDeviceSubClass"),
        _read_hex(device_dir / "bDeviceProtocol"),
    )


def _is_hub(device_dir: Path) -> bool:
    return _read_hex(device_dir / "bDeviceClass") == 0x09


def _tty_names(iface_dir: Path) -> list[str]:
    """The tty device nodes this interface exposes, if any.

    These are plain directories, not the symlinks the rest of sysfs uses for
    cross-subsystem links, so both shapes are accepted. What the *entry name* means
    differs between the two drivers, and reading it the same way in both cases reports a
    device called ``tty``:

    ``3-2:1.0/ttyUSB0``
        The USB-serial driver names the entry after the device.
    ``3-3.1:1.0/tty/ttyACM0``
        CDC-ACM nests the name one level down inside an entry literally named ``tty``.

    So a ``tty`` entry is descended into rather than reported.
    """

    try:
        entries = list(iface_dir.iterdir())
    except OSError:
        return []

    names: list[str] = []
    for entry in entries:
        if not entry.name.startswith("tty"):
            continue
        if entry.name == "tty":
            names.extend(_tty_names(entry))
        elif entry.is_dir() or entry.is_symlink():
            names.append(entry.name)
    return sorted(set(names))


def _net_names(iface_dir: Path) -> list[str]:
    """The network interfaces this interface registered (``<iface>/net/<name>``)."""

    try:
        return sorted(entry.name for entry in (iface_dir / "net").iterdir())
    except OSError:
        return []


def _port_child(port_dir: Path) -> str:
    """The device name attached to a port, from its ``device`` symlink.

    An empty port has no ``device`` entry at all, and resolving the missing path would
    return the path itself -- so the link is checked before it is followed.
    """

    link = port_dir / "device"
    if not os.path.islink(link):
        return ""
    return Path(os.path.realpath(link)).name


def _interface_descriptors(
    device_descriptors: list[d.UsbDescriptor], number: int
) -> list[d.UsbDescriptor]:
    """The descriptor subtree for one interface, taken from the device's blob."""

    for candidate in d.interface_descriptors(device_descriptors):
        if _descriptor_int(candidate, "bInterfaceNumber") == number:
            return [candidate]
    return []


def _descriptor_int(descriptor: d.UsbDescriptor, name: str) -> int | None:
    for item in descriptor.fields:
        if item.name == name:
            try:
                return int(item.value, 0)
            except ValueError:
                return None
    return None


def _aggregate_tty(node: m.UsbNode) -> None:
    """Give a container the union of the ttys beneath it.

    Display only -- :attr:`UsbNode.is_serial` still refuses to treat a hub as a way in,
    because opening a session needs one specific port.
    """

    if node.kind == m.INTERFACE:
        return
    collected = list(node.tty)
    for child in node.children:
        for tty in child.tty:
            if tty not in collected:
                collected.append(tty)
    node.tty = collected


def _pci_ancestor(device_dir: Path) -> dict[str, str]:
    """The PCI function a host controller hangs off, for labelling.

    The controller itself is not a USB device, so this is the one place the tree reaches
    outside the USB subsystem. A failure here costs a label, not the node.
    """

    try:
        resolved = device_dir.resolve()
    except OSError:
        return {}

    for parent in resolved.parents:
        if _subsystem_of(parent) != "pci":
            continue
        return {
            "slot": parent.name,
            "vendor": _read_text(parent / "vendor"),
            "device": _read_text(parent / "device"),
            "driver": _link_name(parent / "driver"),
        }

    return {"warning": "未能找到该主机控制器对应的 PCI 设备，主机控制器信息不完整。"}

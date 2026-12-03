from __future__ import annotations

from collections.abc import Callable, Iterator
from datetime import datetime
import errno
from functools import lru_cache
import json
import os
import platform
import re
import subprocess
from typing import Any

import serial
from serial.tools import list_ports

from .device_types import lookup_device_name
from .models import LogRecord, SerialConfig
from .tools import resolve_tool
from .usb.model import UsbTree
from .usb.tree import collect_usb_tree, port_usb_info


class SerialEngine:
    """Thin wrapper around pyserial for collecting and sending serial data."""

    def __init__(self, config: SerialConfig) -> None:
        self.config = config
        self._serial: serial.Serial | None = None

    @staticmethod
    def list_available_ports(
        enrich: bool = True, *, usb_tree: UsbTree | None | bool = True
    ) -> list[dict[str, Any]]:
        """List serial ports.

        ``usb_tree`` lets a caller that also needs the tree build it once and pass it
        in; ``True`` (the default) builds one here, ``None`` lists without it.
        """

        ports_by_identity: dict[str, dict[str, Any]] = {}
        # Built once for the whole listing: the same bus serves every port on it, and a
        # per-port build would read the same sysfs entries six times. Descriptors are
        # left out because placing a port needs the topology, not the field tables --
        # ``probex usb`` is where those are wanted.
        tree = usb_tree_or_none() if usb_tree is True else (usb_tree or None)

        for port in list_ports.comports():
            device = getattr(port, "device", "") or ""
            if not device:
                continue
            if not _looks_like_attached_serial_port(port):
                continue
            info = _port_info(port, enrich=enrich, tree=tree)
            identity = _serial_port_identity_key(device)
            existing = ports_by_identity.get(identity)
            ports_by_identity[identity] = _merge_port_info(existing, info) if existing else info

        for device in _iter_known_serial_device_paths():
            if not os.path.exists(device):
                continue
            if not _looks_like_attached_serial_device(device):
                continue
            info = _fallback_port_info(device, tree=tree)
            identity = _serial_port_identity_key(device)
            existing = ports_by_identity.get(identity)
            ports_by_identity[identity] = _merge_port_info(existing, info) if existing else info

        ports = list(ports_by_identity.values())
        return sorted(ports, key=lambda item: item.get("sort_key", item["device"]))

    @property
    def is_open(self) -> bool:
        return bool(self._serial and self._serial.is_open)

    def open(self) -> None:
        if self.is_open:
            return
        # pyserial 默认在 open 时将 DTR/RTS 置为高电平。
        # 对嵌入式 Linux 模组的 debug UART，DTR 电平变化会触发模组复位，
        # 导致其进入 AT 命令模式而非 Linux Shell。
        # pyserial 3.5 不支持 dtr/rts 构造参数，故在 open() 后立即覆盖，
        # 将脉冲宽度控制在最短（微秒级），避免模组检测到复位信号。
        try:
            self._serial = self._open_serial()
            self._serial.dtr = self.config.dtr if self.config.dtr is not None else False
            self._serial.rts = self.config.rts if self.config.rts is not None else False
        except (OSError, serial.SerialException) as exc:
            self.close()
            if not _is_modem_control_failure(exc):
                raise
            # Some USB modem interfaces reject TIOCMBIS/TIOCMBIC for DTR/RTS
            # during pyserial.open(), returning EPIPE/ETIMEDOUT. Enabling the
            # paired flow-control flags makes pyserial skip those ioctls.
            self._serial = self._open_serial(dsrdtr=True, rtscts=True)

    def _open_serial(self, *, dsrdtr: bool | None = None, rtscts: bool | None = None) -> serial.Serial:
        return serial.Serial(
            port=normalize_serial_port(self.config.port),
            baudrate=self.config.baudrate,
            bytesize=self.config.bytesize,
            parity=self.config.parity,
            stopbits=self.config.stopbits,
            timeout=self.config.timeout,
            xonxoff=self.config.xonxoff,
            rtscts=self.config.rtscts if rtscts is None else rtscts,
            dsrdtr=self.config.dsrdtr if dsrdtr is None else dsrdtr,
        )

    def close(self) -> None:
        if self._serial and self._serial.is_open:
            self._serial.close()

    def write(self, text: str, line_ending: str = "crlf") -> int:
        if not self._serial or not self._serial.is_open:
            raise RuntimeError("Serial port is not open")
        payload = text.encode("utf-8") + _line_ending_bytes(line_ending)
        return self._serial.write(payload)

    def write_bytes(self, payload: bytes) -> int:
        if not self._serial or not self._serial.is_open:
            raise RuntimeError("Serial port is not open")
        return self._serial.write(payload)

    def read_bytes(self, size: int = 1) -> bytes:
        if not self._serial or not self._serial.is_open:
            raise RuntimeError("Serial port is not open")
        return self._serial.read(max(1, int(size)))

    def flush(self) -> None:
        if not self._serial or not self._serial.is_open:
            raise RuntimeError("Serial port is not open")
        self._serial.flush()

    def reset_input_buffer(self) -> None:
        if not self._serial or not self._serial.is_open:
            raise RuntimeError("Serial port is not open")
        reset = getattr(self._serial, "reset_input_buffer", None)
        if callable(reset):
            reset()

    def set_modem_lines(self, *, dtr: bool | None = None, rts: bool | None = None) -> None:
        if not self._serial or not self._serial.is_open:
            raise RuntimeError("Serial port is not open")
        if dtr is not None:
            self._serial.dtr = bool(dtr)
        if rts is not None:
            self._serial.rts = bool(rts)

    def restore_baudrate_if_drifted(self) -> bool:
        """Re-apply the configured baud rate if another process changed the tty's.

        termios state belongs to the tty, not to our file descriptor, so anything that
        opens the same node afterwards (ModemManager probing, ``stty``, another tool)
        can silently reset it. Returns True when a correction was made. POSIX only.
        """

        if not self._serial or not self._serial.is_open:
            return False
        try:
            import termios
        except ImportError:
            return False
        expected = getattr(termios, f"B{self.config.baudrate}", None)
        if expected is None:
            return False
        try:
            attrs = termios.tcgetattr(self._serial.fileno())
        except (OSError, termios.error, ValueError):
            return False
        if attrs[4] == expected and attrs[5] == expected:
            return False
        self._serial.baudrate = self.config.baudrate
        return True

    def modem_status(self) -> dict[str, bool | None]:
        if not self._serial or not self._serial.is_open:
            return {}
        status: dict[str, bool | None] = {}
        for name in ("cts", "dsr", "ri", "cd"):
            try:
                status[name] = bool(getattr(self._serial, name))
            except (OSError, serial.SerialException, ValueError):
                status[name] = None
        return status

    def iter_raw_chunks(self) -> Iterator[bytes]:
        """Yield raw serial byte chunks without decoding or line buffering."""

        if not self._serial or not self._serial.is_open:
            raise RuntimeError("Serial port is not open")

        while self._serial.is_open:
            read_size = max(1, int(getattr(self._serial, "in_waiting", 0) or 1))
            raw = self._serial.read(read_size)
            if raw:
                yield raw

    def iter_records(self, decoder: str = "utf-8", split_lines: bool = True) -> Iterator[LogRecord]:
        if not self._serial or not self._serial.is_open:
            raise RuntimeError("Serial port is not open")

        buffer = b""
        while self._serial.is_open:
            read_size = max(1, int(getattr(self._serial, "in_waiting", 0) or 1))
            raw = self._serial.read(read_size)
            if not raw:
                if buffer:
                    if split_lines:
                        flushed_any = False
                        while buffer:
                            text, consumed = _decode_stream_buffer(buffer, preferred=decoder, final=False)
                            if consumed <= 0:
                                break
                            chunk = buffer[:consumed]
                            buffer = buffer[consumed:]
                            yield LogRecord(timestamp=datetime.now(), text=text.rstrip("\r\n"), raw=chunk)
                            flushed_any = True
                        if flushed_any and not buffer:
                            continue
                    else:
                        yield from _flush_stream_buffer(buffer, decoder=decoder)
                    if not buffer:
                        continue
                continue
            if not split_lines:
                buffer += raw
                while buffer:
                    text, consumed = _decode_stream_buffer(buffer, preferred=decoder, final=False)
                    if consumed <= 0:
                        break
                    chunk = buffer[:consumed]
                    buffer = buffer[consumed:]
                    yield LogRecord(timestamp=datetime.now(), text=text, raw=chunk)
                continue
            buffer += raw

            while True:
                line_end = _find_line_ending(buffer)
                if line_end is None:
                    break
                raw_line, buffer = buffer[:line_end], buffer[line_end:]
                yield _record_from_raw(raw_line, decoder=decoder)
        if buffer:
            if split_lines:
                yield _record_from_raw(buffer, decoder=decoder)
            else:
                yield from _flush_stream_buffer(buffer, decoder=decoder)

    def monitor(
        self,
        on_record: Callable[[LogRecord], None],
        decoder: str = "utf-8",
    ) -> None:
        for record in self.iter_records(decoder=decoder):
            on_record(record)

    def __enter__(self) -> "SerialEngine":
        self.open()
        return self

    def __exit__(self, *_: object) -> None:
        self.close()


def usb_tree_or_none() -> UsbTree | None:
    """The USB tree, or ``None`` when even asking for it failed.

    Listing serial ports must keep working on a machine where the tree cannot be built
    -- and enrichment is exactly that: enrichment. A failure here costs the ``usb`` and
    ``role`` keys, not the port list.
    """

    try:
        return collect_usb_tree(include_descriptors=False)
    except Exception:  # noqa: BLE001 - deliberate: see the docstring.
        return None


def _port_info(
    port: object, *, enrich: bool = True, tree: UsbTree | None = None
) -> dict[str, Any]:
    device = getattr(port, "device", "") or ""
    description = _clean_port_metadata_text(getattr(port, "description", "") or "")
    hwid = getattr(port, "hwid", "") or ""
    manufacturer = _clean_port_metadata_text(getattr(port, "manufacturer", "") or "")
    product = _clean_port_metadata_text(getattr(port, "product", "") or "")
    serial_number = _clean_port_metadata_text(getattr(port, "serial_number", "") or "")
    vid = f"0x{getattr(port, 'vid', None):04x}" if getattr(port, "vid", None) is not None else ""
    pid = f"0x{getattr(port, 'pid', None):04x}" if getattr(port, "pid", None) is not None else ""
    location = getattr(port, "location", "") or _extract_hwid_location(hwid)
    location_info = getattr(port, "location_info", "") or getattr(port, "locationInformation", "") or ""
    usb_instance = _parse_usb_instance_location(location) or _parse_windows_location_information(location_info)
    location_path = usb_instance or _parse_usb_location(location) or ""
    # Where the port sits on the bus, and what its interface is for. The tree reads this
    # from the kernel; the PowerShell probe further down reconstructs the same thing by
    # hand, which is why the tree's answer is preferred where there is one.
    placement = port_usb_info(device, tree=tree) if tree is not None else None
    tree_name = _tree_module_name(placement)
    descriptor_name = _specific_module_name_from_text(product) or _specific_module_name_from_text(description)
    usb_module_name = (
        _lookup_windows_usb_module_name(
            usb_instance,
            vid,
            pid,
            serial_number=serial_number,
            hwid=hwid,
        )
        if enrich and usb_instance and not descriptor_name and not tree_name
        else ""
    )
    friendly_name = descriptor_name or tree_name or usb_module_name or lookup_device_name(vid, pid)
    if usb_instance:
        group_name = friendly_name or product or manufacturer or "USB serial device"
        tree_group = f"{group_name} @ USB {usb_instance}"
    else:
        tree_group = location_path or friendly_name or manufacturer or product
    info: dict[str, Any] = {
        "device": device,
        "description": description,
        "hwid": hwid,
        "manufacturer": manufacturer,
        "product": product,
        "serial_number": serial_number,
        "vid": vid,
        "pid": pid,
        "location_path": location_path,
        "tree_group": tree_group,
        "friendly_name": friendly_name,
        "aliases": "",
        "sort_key": _serial_port_sort_key(device),
    }
    _apply_usb_placement(info, placement)
    return info


#: Keys from :func:`~src.usb.tree.port_usb_info` that describe the port's *function*
#: rather than where it sits. They go on the port itself, beside the keys the existing
#: renderers already read, so a role can be shown without reaching into a nested object.
_ROLE_KEYS = frozenset({"role", "role_label", "role_confidence", "role_basis", "sibling_ports"})


def _apply_usb_placement(info: dict[str, Any], placement: dict[str, Any] | None) -> None:
    """Merge the tree's view of a port into its listing entry.

    Only adds. The keys above keep coming from pyserial, because their semantics are
    relied on elsewhere and changing where a ``vid`` comes from is not this feature's
    business. Where the two disagree the reader can see both.
    """

    if not placement:
        return
    info.update({key: value for key, value in placement.items() if key in _ROLE_KEYS})
    # Re-formatted to the ``0x2c7c`` spelling the neighbouring keys use, so a reader
    # comparing ``vid`` with ``usb.vid`` does not have to notice they are different types.
    nested = {
        key: value
        for key, value in placement.items()
        if key not in _ROLE_KEYS and key not in ("vid", "pid")
    }
    for key in ("vid", "pid"):
        value = placement.get(key)
        if value is not None:
            nested[key] = f"0x{value:04x}"
    info["usb"] = nested


def _tree_module_name(placement: dict[str, Any] | None) -> str:
    """A concrete module name from the tree, or ``""``.

    Behind the same specificity filter the text-based paths use, so a generic tree name
    ("USB Composite Device") falls through to the probe rather than winning a place in
    the output by being first.
    """

    if not placement:
        return ""
    for key in ("product", "manufacturer", "label"):
        name = _specific_module_name_from_text(str(placement.get(key, "") or ""))
        if name:
            return name
    return ""


def _fallback_port_info(device: str, *, tree: UsbTree | None = None) -> dict[str, Any]:
    real_device = _resolve_serial_device_path(device)
    aliases = [device] if real_device != device else []
    # A port found by scanning /dev rather than through pyserial has no metadata at all,
    # so the tree is the only thing that can say what it is.
    placement = port_usb_info(real_device, tree=tree) if tree is not None else None
    info: dict[str, Any] = {
        "device": real_device,
        "description": "",
        "hwid": "",
        "manufacturer": "",
        "product": "",
        "serial_number": "",
        "vid": "",
        "pid": "",
        "location_path": "",
        "tree_group": "",
        "friendly_name": "",
        "aliases": "|".join(aliases),
        "sort_key": _serial_port_sort_key(real_device),
    }
    _apply_usb_placement(info, placement)
    if placement:
        # Nothing else filled these in, so the tree's answer is strictly better than an
        # empty string. ``usb_path`` is the sysfs name (``3-4.2``), which is what the
        # device-tree grouping has always used for a location.
        info["friendly_name"] = _tree_module_name(placement) or placement.get("product", "")
        info["location_path"] = placement.get("usb_path", "")
        info["vid"] = f"0x{placement['vid']:04x}" if placement.get("vid") is not None else ""
        info["pid"] = f"0x{placement['pid']:04x}" if placement.get("pid") is not None else ""
        info["serial_number"] = placement.get("serial", "")
        info["manufacturer"] = placement.get("manufacturer", "")
    return info


def _serial_port_identity_key(device: str) -> str:
    resolved = _resolve_serial_device_path(device)
    normalized = resolved.strip().upper()
    if normalized.startswith("\\\\.\\"):
        normalized = normalized[4:]
    return normalized if re.fullmatch(r"COM[0-9]+", normalized) else resolved


def _is_modem_control_failure(exc: BaseException) -> bool:
    err_no = getattr(exc, "errno", None)
    if err_no in {errno.EPIPE, errno.ETIMEDOUT}:
        return True
    message = str(exc).lower()
    return "broken pipe" in message or "connection timed out" in message


def _resolve_serial_device_path(device: str) -> str:
    text = (device or "").strip()
    if not text:
        return ""
    if platform.system().lower() == "windows":
        return normalize_serial_port(text)
    try:
        return os.path.realpath(text)
    except OSError:
        return text


def _merge_port_info(existing: dict[str, Any], incoming: dict[str, Any]) -> dict[str, Any]:
    merged = dict(existing)
    merged["device"] = _preferred_serial_device(existing.get("device", ""), incoming.get("device", ""))
    for key, value in incoming.items():
        if key in {"aliases", "device"}:
            continue
        if isinstance(value, (dict, list)):
            # The tree's structured additions. Compared as containers rather than run
            # through ``str()``, which would store a repr and lose the type the JSON
            # consumer expects.
            if value and not merged.get(key):
                merged[key] = value
            continue
        text = str(value or "")
        if not _has_meaningful_text(merged.get(key, "")) and _has_meaningful_text(text):
            merged[key] = text

    aliases: list[str] = []
    for candidate in (
        existing.get("device", ""),
        existing.get("aliases", ""),
        incoming.get("device", ""),
        incoming.get("aliases", ""),
    ):
        for part in str(candidate or "").split("|"):
            alias = part.strip()
            if not alias:
                continue
            if alias == merged.get("device", ""):
                continue
            if alias not in aliases:
                aliases.append(alias)
    merged["aliases"] = "|".join(aliases)
    merged["sort_key"] = _serial_port_sort_key(merged.get("device", ""))
    return merged


def _preferred_serial_device(current: str, candidate: str) -> str:
    current_text = (current or "").strip()
    candidate_text = (candidate or "").strip()
    if not current_text:
        return candidate_text
    if not candidate_text:
        return current_text
    if platform.system().lower() == "windows":
        return current_text
    current_is_alias = "/dev/serial/" in current_text
    candidate_is_alias = "/dev/serial/" in candidate_text
    if current_is_alias and not candidate_is_alias:
        return candidate_text
    if candidate_is_alias and not current_is_alias:
        return current_text
    return current_text if len(current_text) <= len(candidate_text) else candidate_text


def _extract_hwid_location(hwid: str) -> str:
    match = re.search(r"(?:^|\s)LOCATION=([^\s]+)", hwid or "", flags=re.IGNORECASE)
    return match.group(1) if match else ""


def _parse_usb_location(location: str) -> str | None:
    """Parse Windows Port_#/Hub_# chains into a readable USB tree path."""

    if not location or "Port_#" not in location or "Hub_#" not in location:
        return None
    pairs = re.findall(r"Port_#0*([0-9]+)\.Hub_#0*([0-9]+)", location, flags=re.IGNORECASE)
    if not pairs:
        return None
    parts: list[str] = []
    for port_number, hub_number in reversed(pairs):
        parts.append(f"Hub_#{int(hub_number)}")
        parts.append(f"Port_#{int(port_number)}")
    return " > ".join(parts)


def _parse_usb_instance_location(location: str) -> str | None:
    """Return the stable USB module instance path from Linux-style topology strings."""

    value = (location or "").strip()
    if not value or "Port_#" in value or "Hub_#" in value:
        return None
    value = re.sub(r"[:.]x\.[0-9]+$", "", value, flags=re.IGNORECASE)
    value = re.sub(r":[0-9]+(?:\.[0-9]+)*$", "", value)
    if re.fullmatch(r"[0-9]+-[0-9]+(?:\.[0-9]+)*", value):
        return value
    return None


def _parse_windows_location_information(location_info: str) -> str | None:
    """Parse Windows USB LocationInformation into a compact USB path such as 1-9.4."""

    if not location_info:
        return None
    try:
        numbers = [int(part, 10) for part in re.findall(r"\d+", location_info)]
    except ValueError:
        return None
    ports = numbers[3:]
    while ports and ports[-1] == 0:
        ports.pop()
    if not ports:
        return None
    return "1-" + ".".join(str(number) for number in ports)


_QUECTEL_USB_VID = "2C7C"


def _lookup_windows_usb_module_name(
    usb_path: str | None,
    vid: str = "",
    pid: str = "",
    *,
    serial_number: str = "",
    hwid: str = "",
) -> str:
    """Best-effort module name lookup for a USB composite device instance."""

    if platform.system().lower() != "windows":
        return lookup_device_name(vid, pid)

    vid_norm = _hex_digits(vid)
    pid_norm = _hex_digits(pid)
    if not vid_norm or not pid_norm:
        return ""

    # The WMI-backed disambiguation below only resolves *Quectel* module names
    # (matching ``_specific_module_name_from_text``'s module regex). For any other
    # vendor it always falls through to ``lookup_device_name``, so skip the slow
    # present-device query entirely instead of paying for it on every port-list
    # refresh.
    if vid_norm != _QUECTEL_USB_VID:
        return lookup_device_name(vid, pid)

    serial_tokens = _windows_usb_instance_tokens(serial_number, hwid)
    same_pid_candidates: list[str] = []
    exact_instance_candidates: list[str] = []

    for item in _load_windows_quectel_usb_devices():
        instance_id = item.get("instance_id", "").upper()
        if f"VID_{vid_norm}" not in instance_id or f"PID_{pid_norm}" not in instance_id:
            continue
        names = _windows_usb_device_names(item)
        if not names:
            continue
        instance_tail = instance_id.rsplit("\\", 1)[-1]
        exact_instance = bool(serial_tokens and any(token in instance_tail for token in serial_tokens))
        for name in names:
            same_pid_candidates.append(name)
            if exact_instance:
                exact_instance_candidates.append(name)

    for candidate in exact_instance_candidates + same_pid_candidates:
        specific_name = _specific_module_name_from_text(candidate)
        if specific_name:
            return specific_name

    live_descriptor_name = _lookup_windows_live_usb_descriptor_name(vid_norm, pid_norm)
    if live_descriptor_name:
        return live_descriptor_name

    _ = usb_path
    return lookup_device_name(vid, pid)


# Quectel cellular module name prefixes. ``_specific_module_name_from_text`` and
# ``_looks_like_specific_module_name`` share these so a bus-reported descriptor
# such as "RG255AA" (or "Quectel RG255AA") resolves to a concrete module name.
_QUECTEL_MODULE_NAME_RE = re.compile(
    r"\b(?:Quectel\s+)?((?:EC|EG|EP|EM|RG|RM|BG|BC|AG|SG|FC|UC|MC|AF|LG|SC)[0-9A-Z-]{2,})\b",
    flags=re.IGNORECASE,
)
_QUECTEL_MODULE_CORE_RE = re.compile(
    r"\b(?:EC|EG|EP|EM|RG|RM|BG|BC|AG|SG|FC|UC|MC|AF|LG|SC)[0-9A-Z-]{2,}\b",
    flags=re.IGNORECASE,
)


def _hex_digits(value: str) -> str:
    text = (value or "").strip().upper()
    if text.startswith("0X"):
        text = text[2:]
    return re.sub(r"[^0-9A-F]", "", text).zfill(4)[-4:]


def _windows_usb_instance_tokens(serial_number: str, hwid: str) -> list[str]:
    tokens: list[str] = []
    for raw in (serial_number, hwid):
        for match in re.findall(r"(?:SER=)?([0-9A-F]+&[0-9A-F]+&[0-9A-F]+(?:&[0-9A-F]+)?)", raw or "", flags=re.IGNORECASE):
            token = match.upper()
            if token and token not in tokens:
                tokens.append(token)
            # Interface children often append 0002/0003 while pyserial may expose the composite serial.
            parent = re.sub(r"&[0-9A-F]{1,4}$", "", token, flags=re.IGNORECASE)
            if parent and parent not in tokens:
                tokens.append(parent)
    return tokens


def _clean_windows_usb_module_name(name: str) -> str:
    text = (name or "").strip()
    if not text:
        return ""
    if ";" in text and text.startswith("@"):
        text = text.rsplit(";", 1)[-1].strip()
    text = re.sub(r"\s+USB\s+Composite\s+Device$", "", text, flags=re.IGNORECASE).strip()
    text = re.sub(r"\s+\(COM\d+\)$", "", text, flags=re.IGNORECASE).strip()
    return text


def _windows_usb_device_names(item: dict[str, str]) -> list[str]:
    names: list[str] = []
    for key in ("bus_reported", "friendly_name", "name", "device_desc", "manufacturer"):
        name = _clean_windows_usb_module_name(item.get(key, ""))
        if name and name not in names:
            names.append(name)
    return names


def _specific_module_name_from_text(name: str) -> str:
    text = _clean_windows_usb_module_name(name)
    if not _looks_like_specific_module_name(text):
        return ""
    match = _QUECTEL_MODULE_NAME_RE.search(text)
    if match:
        return match.group(1).strip()
    return text


@lru_cache(maxsize=64)
def _lookup_windows_live_usb_descriptor_name(vid_norm: str, pid_norm: str) -> str:
    if platform.system().lower() != "windows" or vid_norm != _QUECTEL_USB_VID or not pid_norm:
        return ""
    script = f"""
[Console]::OutputEncoding = New-Object System.Text.UTF8Encoding -ArgumentList $false
$devices = Get-PnpDevice -PresentOnly -ErrorAction SilentlyContinue | Where-Object {{ $_.InstanceId -like 'USB\\VID_{vid_norm}&PID_{pid_norm}*' }}
$devices | ForEach-Object {{
    try {{
        [string](Get-PnpDeviceProperty -InstanceId $_.InstanceId -KeyName 'DEVPKEY_Device_BusReportedDeviceDesc' -ErrorAction SilentlyContinue).Data
    }} catch {{ "" }}
}} | Where-Object {{ $_ }} | Select-Object -First 1
"""
    # Best-effort: without PowerShell the port list still works, just with less detail.
    powershell = resolve_tool("windows.device_info")
    if powershell is None:
        return ""
    try:
        result = subprocess.run(
            # ``powershell`` is a ResolvedTool, not a path: passing the object itself
            # raises TypeError, which the handler below does not catch, so the probe
            # crashed on the only platform it can run on.
            [str(powershell.executable), "-NoProfile", "-ExecutionPolicy", "Bypass",
             "-Command", script],
            capture_output=True,
            text=True,
            encoding="utf-8",
            errors="replace",
            timeout=8,
            check=False,
        )
    except (OSError, subprocess.SubprocessError):
        return ""
    if result.returncode != 0:
        return ""
    for line in result.stdout.splitlines():
        specific_name = _specific_module_name_from_text(line)
        if specific_name:
            return specific_name
    return ""


def _looks_like_specific_module_name(name: str) -> bool:
    text = (name or "").strip()
    if not text:
        return False
    generic_patterns = [
        r"^USB Composite Device$",
        r"^Quectel USB (?:AT|DIAG|Modem) Port",
        r"^Remote NDIS",
        r"^Android ADB",
    ]
    if any(re.search(pattern, text, flags=re.IGNORECASE) for pattern in generic_patterns):
        return False
    return bool(_QUECTEL_MODULE_CORE_RE.search(text))


@lru_cache(maxsize=1)
def _load_windows_quectel_usb_devices() -> tuple[dict[str, str], ...]:
    if platform.system().lower() != "windows":
        return ()
    # Enumerate present Quectel USB device nodes (composite parent + per-interface
    # MI_xx children) and read their descriptor properties in one pass. This
    # replaces the older Win32_PnPEntity + per-device Get-ItemProperty loop, which
    # re-ran a registry read for every USB node and dominated a port-list refresh.
    # Get-PnpDeviceProperty exposes the same fields USB Device Tree Viewer relies on
    # (BusReportedDeviceDesc, FriendlyName, ...).
    script = r"""
[Console]::OutputEncoding = New-Object System.Text.UTF8Encoding -ArgumentList $false
Get-PnpDevice -PresentOnly -ErrorAction SilentlyContinue |
    Where-Object { $_.InstanceId -like 'USB\VID_2C7C*' } |
    ForEach-Object {
        $id = [string]$_.InstanceId
        $props = Get-PnpDeviceProperty -InstanceId $id -ErrorAction SilentlyContinue
        $val = { param($key) [string](($props | Where-Object { $_.KeyName -eq $key } | Select-Object -First 1).Data) }
        [pscustomobject]@{
            name          = [string]$_.FriendlyName
            instance_id   = $id
            class         = [string]$_.Class
            friendly_name = (& $val 'DEVPKEY_Device_FriendlyName')
            bus_reported  = (& $val 'DEVPKEY_Device_BusReportedDeviceDesc')
            device_desc   = (& $val 'DEVPKEY_Device_DeviceDesc')
            manufacturer  = (& $val 'DEVPKEY_Device_Manufacturer')
        }
    } | ConvertTo-Json -Compress
"""
    # Best-effort: the device tree is enrichment, not a requirement for listing ports.
    powershell = resolve_tool("windows.device_info")
    if powershell is None:
        return ()
    try:
        result = subprocess.run(
            # ``powershell`` is a ResolvedTool, not a path: passing the object itself
            # raises TypeError, which the handler below does not catch, so the probe
            # crashed on the only platform it can run on.
            [str(powershell.executable), "-NoProfile", "-ExecutionPolicy", "Bypass",
             "-Command", script],
            capture_output=True,
            text=True,
            encoding="utf-8",
            errors="replace",
            timeout=8,
            check=False,
        )
    except (OSError, subprocess.SubprocessError):
        return ()
    if result.returncode != 0 or not result.stdout.strip():
        return ()
    try:
        parsed = json.loads(result.stdout)
    except json.JSONDecodeError:
        return ()
    if isinstance(parsed, dict):
        parsed = [parsed]
    if not isinstance(parsed, list):
        return ()
    items: list[dict[str, str]] = []
    for item in parsed:
        if not isinstance(item, dict):
            continue
        name = str(item.get("name") or "").strip()
        instance_id = str(item.get("instance_id") or "").strip()
        cls = str(item.get("class") or "").strip()
        if instance_id:
            items.append({
                "name": name,
                "instance_id": instance_id,
                "class": cls,
                "friendly_name": str(item.get("friendly_name") or "").strip(),
                "bus_reported": str(item.get("bus_reported") or "").strip(),
                "device_desc": str(item.get("device_desc") or "").strip(),
                "manufacturer": str(item.get("manufacturer") or "").strip(),
            })
    return tuple(items)


def _iter_known_serial_device_paths(base_dir: str | None = None) -> Iterator[str]:
    candidates = [
        "/dev/ttyUSB",
        "/dev/ttyACM",
        "/dev/ttyS",
        "/dev/ttyAMA",
        "/dev/rfcomm",
        "/dev/ttyGS",
    ]

    if base_dir is not None:
        candidates = [os.path.join(base_dir, name) for name in candidates]

    for prefix in candidates:
        for index in range(0, 64):
            path = f"{prefix}{index}"
            if os.path.exists(path):
                yield path

    for pattern in ("ttyUSB*", "ttyACM*", "ttyS*", "ttyAMA*", "rfcomm*", "ttyGS*"):
        try:
            for entry in os.listdir("/dev"):
                if re.fullmatch(pattern.replace("*", "[0-9]+"), entry) is None:
                    continue
                path = os.path.join("/dev", entry)
                if os.path.exists(path):
                    yield path
        except FileNotFoundError:
            continue

    for base_dir in ("/dev/serial/by-id", "/dev/serial/by-path"):
        if not os.path.isdir(base_dir):
            continue
        try:
            for entry in os.listdir(base_dir):
                path = os.path.join(base_dir, entry)
                if os.path.exists(path):
                    yield path
        except FileNotFoundError:
            continue


def _looks_like_attached_serial_device(device: str) -> bool:
    if not device:
        return False

    normalized = device.strip().upper()
    if normalized.startswith("\\\\.\\"):
        normalized = normalized[4:]

    if re.fullmatch(r"COM[0-9]+", normalized):
        return True

    base_name = os.path.basename(device)
    if base_name.startswith("ttyUSB") or base_name.startswith("ttyACM") or base_name.startswith("ttyAMA"):
        return True
    if base_name.startswith("ttyGS") or base_name.startswith("rfcomm"):
        return True
    if base_name.startswith("ttyS"):
        return False

    if "/serial/by-id/" in device or "/serial/by-path/" in device:
        return True

    return False


def normalize_serial_port(port: str) -> str:
    """Return a pyserial-friendly port path while keeping user-facing names simple."""

    if platform.system().lower() != "windows":
        return port

    normalized = port.strip()
    if normalized.startswith("\\\\.\\"):
        return normalized
    if re.fullmatch(r"COM[0-9]+", normalized, flags=re.IGNORECASE):
        number = int(normalized[3:])
        if number >= 10:
            return f"\\\\.\\{normalized.upper()}"
        return normalized.upper()
    return port


def _serial_port_sort_key(device: str) -> str:
    normalized = device.strip().upper()
    if normalized.startswith("\\\\.\\"):
        normalized = normalized[4:]
    match = re.fullmatch(r"COM([0-9]+)", normalized)
    if match:
        return f"windows-com-{int(match.group(1)):05d}"
    return normalized.lower()


def _looks_like_attached_serial_port(port: object) -> bool:
    device = getattr(port, "device", "") or ""
    if not device:
        return False
    if _looks_like_attached_serial_device(device):
        return True

    metadata_fields = [
        getattr(port, "description", "") or "",
        getattr(port, "hwid", "") or "",
        getattr(port, "manufacturer", "") or "",
        getattr(port, "product", "") or "",
        getattr(port, "serial_number", "") or "",
        getattr(port, "vid", None),
        getattr(port, "pid", None),
    ]
    return any(_has_meaningful_text(value) for value in metadata_fields if value is not None)


def _has_meaningful_text(value: object) -> bool:
    if value is None:
        return False
    text = str(value).strip()
    if not text:
        return False
    if _looks_like_replacement_garbage(text):
        return False
    normalized = text.lower()
    return normalized not in {"n/a", "na", "none", "null", "unknown", "<unknown>", "-", "--"}


def _clean_port_metadata_text(value: object) -> str:
    text = str(value or "").strip()
    return text if _has_meaningful_text(text) else ""


def _looks_like_replacement_garbage(text: str) -> bool:
    replacement_count = text.count("\ufffd")
    if replacement_count == 0:
        return False
    if replacement_count >= 2:
        return True
    return len(text.strip()) <= 4


def _line_ending_bytes(line_ending: str) -> bytes:
    normalized = line_ending.lower()
    if normalized == "none":
        return b""
    if normalized == "cr":
        return b"\r"
    if normalized == "lf":
        return b"\n"
    if normalized == "crlf":
        return b"\r\n"
    raise ValueError(f"Unsupported line ending: {line_ending}")


def _find_line_ending(buffer: bytes) -> int | None:
    for index, byte in enumerate(buffer):
        if byte == 0x0A:  # \n
            return index + 1
        if byte == 0x0D:  # \r
            if index + 1 < len(buffer) and buffer[index + 1] == 0x0A:
                return index + 2
    return None


def _record_from_raw(raw: bytes, decoder: str = "utf-8") -> LogRecord:
    text = decode_serial_text(raw, preferred=decoder).rstrip("\r\n")
    return LogRecord(timestamp=datetime.now(), text=text, raw=raw)


def parse_hex_bytes(text: str) -> bytes:
    """Parse user input like '41 54 0D 0A', '0x41,0x54' or '41540d0a'."""

    cleaned = re.sub(r"0x", "", text, flags=re.IGNORECASE)
    cleaned = re.sub(r"[^0-9a-fA-F]", "", cleaned)
    if len(cleaned) % 2 != 0:
        raise ValueError("Hex payload must contain an even number of hex digits")
    return bytes.fromhex(cleaned)


def format_hex(data: bytes) -> str:
    return " ".join(f"{byte:02X}" for byte in data)


SERIAL_TEXT_FALLBACK_ENCODINGS = ("utf-8", "gb18030")


def decode_serial_text(raw: bytes, preferred: str = "utf-8") -> str:
    """Decode serial bytes with UTF-8 first and GB18030 fallback for Chinese logs."""

    encodings: list[str] = []
    for encoding in (preferred, *SERIAL_TEXT_FALLBACK_ENCODINGS):
        normalized = (encoding or "utf-8").lower()
        if normalized not in encodings:
            encodings.append(normalized)

    for encoding in encodings:
        try:
            return raw.decode(encoding, errors="strict")
        except UnicodeDecodeError:
            continue

    decoded_candidates = [raw.decode(encoding, errors="replace") for encoding in encodings]
    return min(decoded_candidates, key=lambda item: item.count("\ufffd"))


def _flush_stream_buffer(buffer: bytes, decoder: str = "utf-8") -> Iterator[LogRecord]:
    remaining = buffer
    while remaining:
        text, consumed = _decode_stream_buffer(remaining, preferred=decoder, final=True)
        if consumed <= 0:
            break
        chunk = remaining[:consumed]
        remaining = remaining[consumed:]
        yield LogRecord(timestamp=datetime.now(), text=text, raw=chunk)


def _decode_stream_buffer(buffer: bytes, preferred: str = "utf-8", final: bool = False) -> tuple[str, int]:
    """Decode as much of *buffer* as possible while preserving partial multibyte characters."""

    encodings: list[str] = []
    for encoding in (preferred, *SERIAL_TEXT_FALLBACK_ENCODINGS):
        normalized = (encoding or "utf-8").lower()
        if normalized not in encodings:
            encodings.append(normalized)

    preferred_encoding = encodings[0]
    best_text = ""
    best_consumed = 0

    try:
        return buffer.decode(preferred_encoding, errors="strict"), len(buffer)
    except UnicodeDecodeError as exc:
        if exc.reason == "unexpected end of data":
            if exc.start > 0:
                prefix = buffer[:exc.start].decode(preferred_encoding, errors="strict")
                return prefix, exc.start
            if not final:
                return "", 0
        elif exc.start > 0:
            best_text = buffer[:exc.start].decode(preferred_encoding, errors="strict")
            best_consumed = exc.start

    should_wait_for_more = False
    for encoding in encodings[1:]:
        try:
            return buffer.decode(encoding, errors="strict"), len(buffer)
        except UnicodeDecodeError as exc:
            if exc.start > 0:
                prefix = buffer[:exc.start].decode(encoding, errors="strict")
                if exc.start > best_consumed:
                    best_text = prefix
                    best_consumed = exc.start
            if exc.reason == "unexpected end of data":
                should_wait_for_more = True

    if best_consumed > 0:
        return best_text, best_consumed
    if should_wait_for_more and not final:
        return "", 0
    if final:
        return decode_serial_text(buffer, preferred=preferred), len(buffer)

    return decode_serial_text(buffer[:1], preferred=preferred), 1

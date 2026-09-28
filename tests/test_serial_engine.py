import pytest

from src.serial_engine import (
    SerialEngine,
    _port_info,
    decode_serial_text,
    format_hex,
    normalize_serial_port,
    parse_hex_bytes,
)
from src.models import SerialConfig


def test_parse_hex_bytes_accepts_common_formats() -> None:
    assert parse_hex_bytes("41 54 0D 0A") == b"AT\r\n"
    assert parse_hex_bytes("0x41,0x54") == b"AT"
    assert parse_hex_bytes("41540d0a") == b"AT\r\n"


def test_parse_hex_bytes_rejects_odd_digits() -> None:
    with pytest.raises(ValueError):
        parse_hex_bytes("ABC")


def test_format_hex() -> None:
    assert format_hex(b"AT\r\n") == "41 54 0D 0A"


def test_decode_serial_text_supports_utf8_chinese() -> None:
    assert decode_serial_text("中文错误".encode("utf-8")) == "中文错误"


def test_decode_serial_text_falls_back_to_gb18030() -> None:
    assert decode_serial_text("中文告警".encode("gb18030")) == "中文告警"


def test_list_available_ports_includes_device_file_candidates(tmp_path, monkeypatch) -> None:
    dev_dir = tmp_path / "dev"
    dev_dir.mkdir()
    tty_usb = dev_dir / "ttyUSB0"
    tty_acm = dev_dir / "ttyACM0"
    tty_usb.touch()
    tty_acm.touch()

    monkeypatch.setattr("src.serial_engine.list_ports.comports", lambda: [])
    monkeypatch.setattr(
        "src.serial_engine._iter_known_serial_device_paths",
        lambda base_dir=None: [str(tty_usb), str(tty_acm)],
    )

    ports = SerialEngine.list_available_ports()

    assert any(item["device"] == str(tty_usb) for item in ports)
    assert any(item["device"] == str(tty_acm) for item in ports)


def test_list_available_ports_filters_out_generic_serial_nodes(tmp_path, monkeypatch) -> None:
    dev_dir = tmp_path / "dev"
    dev_dir.mkdir()
    tty_s0 = dev_dir / "ttyS0"
    tty_usb0 = dev_dir / "ttyUSB0"
    tty_s0.touch()
    tty_usb0.touch()

    monkeypatch.setattr("src.serial_engine.list_ports.comports", lambda: [])
    monkeypatch.setattr(
        "src.serial_engine._iter_known_serial_device_paths",
        lambda base_dir=None: [str(tty_s0), str(tty_usb0)],
    )

    ports = SerialEngine.list_available_ports()

    assert all(item["device"] != str(tty_s0) for item in ports)
    assert any(item["device"] == str(tty_usb0) for item in ports)


def test_list_available_ports_deduplicates_linux_symlink_aliases(tmp_path, monkeypatch) -> None:
    dev_dir = tmp_path / "dev"
    serial_dir = dev_dir / "serial"
    by_id_dir = serial_dir / "by-id"
    by_path_dir = serial_dir / "by-path"
    by_id_dir.mkdir(parents=True)
    by_path_dir.mkdir(parents=True)

    tty_usb0 = dev_dir / "ttyUSB0"
    tty_usb0.touch()
    by_id = by_id_dir / "usb-Prolific_Test-port0"
    by_path = by_path_dir / "pci-0000:00:00.0-usb-0:1:1.0-port0"
    by_id.symlink_to(tty_usb0)
    by_path.symlink_to(tty_usb0)

    monkeypatch.setattr("src.serial_engine.list_ports.comports", lambda: [])
    monkeypatch.setattr(
        "src.serial_engine._iter_known_serial_device_paths",
        lambda base_dir=None: [str(by_id), str(by_path), str(tty_usb0)],
    )
    monkeypatch.setattr("src.serial_engine.platform.system", lambda: "Linux")

    ports = SerialEngine.list_available_ports()

    assert [item["device"] for item in ports] == [str(tty_usb0)]
    assert ports[0]["aliases"] == f"{by_id}|{by_path}"


def test_list_available_ports_ignores_pyserial_entries_without_metadata(monkeypatch) -> None:
    class FakePort:
        def __init__(self, device: str, description: str = "") -> None:
            self.device = device
            self.description = description
            self.hwid = ""
            self.manufacturer = ""
            self.product = ""
            self.serial_number = ""
            self.vid = None
            self.pid = None

    monkeypatch.setattr(
        "src.serial_engine.list_ports.comports",
        lambda: [FakePort("/dev/ttyS0"), FakePort("/dev/ttyUSB0", "USB Serial")],
    )
    monkeypatch.setattr("src.serial_engine._iter_known_serial_device_paths", lambda base_dir=None: [])

    ports = SerialEngine.list_available_ports()

    assert all(item["device"] != "/dev/ttyS0" for item in ports)
    assert any(item["device"] == "/dev/ttyUSB0" for item in ports)


def test_list_available_ports_includes_windows_com_ports(monkeypatch) -> None:
    class FakePort:
        def __init__(self, device: str, description: str = "") -> None:
            self.device = device
            self.description = description
            self.hwid = ""
            self.manufacturer = ""
            self.product = ""
            self.serial_number = ""
            self.vid = None
            self.pid = None

    monkeypatch.setattr("src.serial_engine.list_ports.comports", lambda: [FakePort("COM3")])
    monkeypatch.setattr("src.serial_engine._iter_known_serial_device_paths", lambda base_dir=None: [])

    ports = SerialEngine.list_available_ports()

    assert any(item["device"] == "COM3" for item in ports)


def test_list_available_ports_sorts_windows_com_ports_numerically(monkeypatch) -> None:
    class FakePort:
        def __init__(self, device: str) -> None:
            self.device = device
            self.description = "USB Serial"
            self.hwid = ""
            self.manufacturer = ""
            self.product = ""
            self.serial_number = ""
            self.vid = None
            self.pid = None

    monkeypatch.setattr(
        "src.serial_engine.list_ports.comports",
        lambda: [FakePort("COM83"), FakePort("COM3"), FakePort("COM10")],
    )
    monkeypatch.setattr("src.serial_engine._iter_known_serial_device_paths", lambda base_dir=None: [])

    ports = SerialEngine.list_available_ports()

    assert [item["device"] for item in ports] == ["COM3", "COM10", "COM83"]


def test_port_info_drops_replacement_character_garbage() -> None:
    class FakePort:
        device = "COM3"
        description = "��□��"
        hwid = "USB VID:PID=067B:2303"
        manufacturer = "��"
        product = "��"
        serial_number = ""
        vid = 0x067B
        pid = 0x2303
        location = ""
        location_info = ""

    info = _port_info(FakePort())

    assert info["description"] == ""
    assert info["manufacturer"] == ""
    assert info["product"] == ""
    assert info["friendly_name"] == "Prolific PL2303 UART Bridge"
    assert "\ufffd" not in " ".join(str(value) for value in info.values())


def test_normalize_serial_port_uses_windows_device_path_for_high_com(monkeypatch) -> None:
    monkeypatch.setattr("src.serial_engine.platform.system", lambda: "Windows")

    assert normalize_serial_port("COM3") == "COM3"
    assert normalize_serial_port("COM83") == "\\\\.\\COM83"
    assert normalize_serial_port("com10") == "\\\\.\\COM10"
    assert normalize_serial_port("\\\\.\\COM83") == "\\\\.\\COM83"


def test_normalize_serial_port_leaves_linux_devices_unchanged(monkeypatch) -> None:
    monkeypatch.setattr("src.serial_engine.platform.system", lambda: "Linux")

    assert normalize_serial_port("/dev/ttyUSB0") == "/dev/ttyUSB0"
    assert normalize_serial_port("COM83") == "COM83"


def test_iter_records_yields_complete_line_chunks() -> None:
    class FakeSerial:
        def __init__(self) -> None:
            self.chunks = [b"AT\r\n"]
            self.is_open = True

        @property
        def in_waiting(self) -> int:
            return len(self.chunks[0]) if self.chunks else 0

        def read(self, size: int) -> bytes:
            if not self.chunks:
                self.is_open = False
                return b""
            data = self.chunks.pop(0)
            if not self.chunks:
                self.is_open = False
            return data

    engine = SerialEngine(SerialConfig(port="COM3"))
    engine._serial = FakeSerial()  # type: ignore[assignment]

    records = list(engine.iter_records())

    assert [record.text for record in records] == ["AT"]
    assert [record.raw for record in records] == [b"AT\r\n"]


def test_iter_records_does_not_split_standalone_carriage_return() -> None:
    class FakeSerial:
        def __init__(self) -> None:
            self.chunks = [b"ifconf\rroot@OpenWrt:~# ifconfig "]
            self.is_open = True

        @property
        def in_waiting(self) -> int:
            return len(self.chunks[0]) if self.chunks else 0

        def read(self, size: int) -> bytes:
            if not self.chunks:
                self.is_open = False
                return b""
            data = self.chunks.pop(0)
            if not self.chunks:
                self.is_open = False
            return data

    engine = SerialEngine(SerialConfig(port="COM3"))
    engine._serial = FakeSerial()  # type: ignore[assignment]

    records = list(engine.iter_records())

    assert [record.raw for record in records] == [b"ifconf\rroot@OpenWrt:~# ifconfig "]


def test_iter_records_can_stream_raw_chunks_without_waiting_for_line_end() -> None:
    class FakeSerial:
        def __init__(self) -> None:
            self.chunks = [b"if", b"config "]
            self.is_open = True

        @property
        def in_waiting(self) -> int:
            return len(self.chunks[0]) if self.chunks else 0

        def read(self, size: int) -> bytes:
            if not self.chunks:
                self.is_open = False
                return b""
            data = self.chunks.pop(0)
            if not self.chunks:
                self.is_open = False
            return data

    engine = SerialEngine(SerialConfig(port="COM3"))
    engine._serial = FakeSerial()  # type: ignore[assignment]

    records = list(engine.iter_records(split_lines=False))

    assert [record.raw for record in records] == [b"if", b"config "]


def test_iter_raw_chunks_yields_original_bytes() -> None:
    class FakeSerial:
        def __init__(self) -> None:
            self.chunks = [b"\xe4\xb8\xad", b"\x1b[2J"]
            self.is_open = True

        @property
        def in_waiting(self) -> int:
            return len(self.chunks[0]) if self.chunks else 0

        def read(self, size: int) -> bytes:
            if not self.chunks:
                self.is_open = False
                return b""
            data = self.chunks.pop(0)
            if not self.chunks:
                self.is_open = False
            return data

    engine = SerialEngine(SerialConfig(port="COM3"))
    engine._serial = FakeSerial()  # type: ignore[assignment]

    assert list(engine.iter_raw_chunks()) == [b"\xe4\xb8\xad", b"\x1b[2J"]


def test_iter_records_raw_mode_merges_split_utf8_character() -> None:
    class FakeSerial:
        def __init__(self) -> None:
            text = "中A"
            payload = text.encode("utf-8")
            self.chunks = [payload[:1], payload[1:3], payload[3:]]
            self.is_open = True

        @property
        def in_waiting(self) -> int:
            return len(self.chunks[0]) if self.chunks else 0

        def read(self, size: int) -> bytes:
            if not self.chunks:
                self.is_open = False
                return b""
            data = self.chunks.pop(0)
            if not self.chunks:
                self.is_open = False
            return data

    engine = SerialEngine(SerialConfig(port="COM3"))
    engine._serial = FakeSerial()  # type: ignore[assignment]

    records = list(engine.iter_records(split_lines=False))

    assert "".join(record.text for record in records) == "中A"


def test_iter_records_flushes_prompt_without_newline_after_timeout() -> None:
    class FakeSerial:
        def __init__(self) -> None:
            self.chunks = [b"root@UniHALO:~# ", b""]
            self.is_open = True

        @property
        def in_waiting(self) -> int:
            return len(self.chunks[0]) if self.chunks and self.chunks[0] else 0

        def read(self, size: int) -> bytes:
            if not self.chunks:
                self.is_open = False
                return b""
            data = self.chunks.pop(0)
            if not self.chunks:
                self.is_open = False
            return data

    engine = SerialEngine(SerialConfig(port="COM3"))
    engine._serial = FakeSerial()  # type: ignore[assignment]

    records = list(engine.iter_records())

    assert [record.text for record in records] == ["root@UniHALO:~# "]
    assert [record.raw for record in records] == [b"root@UniHALO:~# "]


def test_iter_records_keeps_partial_utf8_bytes_across_timeout() -> None:
    class FakeSerial:
        def __init__(self) -> None:
            payload = "中\r\n".encode("utf-8")
            self.chunks = [payload[:2], b"", payload[2:]]
            self.is_open = True

        @property
        def in_waiting(self) -> int:
            return len(self.chunks[0]) if self.chunks and self.chunks[0] else 0

        def read(self, size: int) -> bytes:
            if not self.chunks:
                self.is_open = False
                return b""
            data = self.chunks.pop(0)
            if not self.chunks:
                self.is_open = False
            return data

    engine = SerialEngine(SerialConfig(port="COM3"))
    engine._serial = FakeSerial()  # type: ignore[assignment]

    records = list(engine.iter_records())

    assert [record.text for record in records] == ["中"]


def test_open_sets_dtr_rts_to_false_after_construction(monkeypatch) -> None:
    """After Serial() construction, dtr/rts must be set to False immediately
    to prevent module reset on embedded Linux debug UART."""

    class FakeSerial:
        def __init__(self, **kwargs: object) -> None:
            self.is_open = True

        def close(self) -> None:
            self.is_open = False

    monkeypatch.setattr("src.serial_engine.serial.Serial", FakeSerial)

    engine = SerialEngine(SerialConfig(port="COM3"))
    engine.open()

    assert engine._serial.dtr is False, (
        f"Expected dtr=False to prevent module reset, got {engine._serial.dtr}"
    )
    assert engine._serial.rts is False, (
        f"Expected rts=False to prevent module reset, got {engine._serial.rts}"
    )


def test_open_sets_explicit_dtr_rts_after_construction(monkeypatch) -> None:
    """When user explicitly sets --dtr/--rts, those values must be applied
    immediately after Serial() construction."""

    class FakeSerial:
        def __init__(self, **kwargs: object) -> None:
            self.is_open = True
            self.dtr = False
            self.rts = False

        def close(self) -> None:
            self.is_open = False

    monkeypatch.setattr("src.serial_engine.serial.Serial", FakeSerial)

    engine = SerialEngine(SerialConfig(port="COM3", dtr=True, rts=True))
    engine.open()

    assert engine._serial.dtr is True
    assert engine._serial.rts is True


def test_open_retries_without_modem_line_initialization_when_ioctl_fails(monkeypatch) -> None:
    calls: list[dict[str, object]] = []

    class FakeSerial:
        def __init__(self, **kwargs: object) -> None:
            calls.append(kwargs)
            if kwargs.get("dsrdtr") is not True or kwargs.get("rtscts") is not True:
                raise BrokenPipeError("Broken pipe")
            self.is_open = True

        def close(self) -> None:
            self.is_open = False

    monkeypatch.setattr("src.serial_engine.serial.Serial", FakeSerial)

    engine = SerialEngine(SerialConfig(port="COM3"))
    engine.open()

    assert len(calls) == 2
    assert calls[0]["dsrdtr"] is False
    assert calls[0]["rtscts"] is False
    assert calls[1]["dsrdtr"] is True
    assert calls[1]["rtscts"] is True
    assert engine.is_open

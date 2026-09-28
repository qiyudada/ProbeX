from pathlib import Path

import pytest

from src.serial_transfer import SerialTransferError, _crc16_ccitt, send_file


class FakeTransferEngine:
    def __init__(self, reads: list[bytes] | None = None) -> None:
        self.reads = reads or []
        self.writes: list[bytes] = []
        self.flush_count = 0

    def write_bytes(self, payload: bytes) -> int:
        self.writes.append(payload)
        return len(payload)

    def read_bytes(self, size: int = 1) -> bytes:
        if not self.reads:
            return b""
        data = self.reads.pop(0)
        if len(data) <= size:
            return data
        self.reads.insert(0, data[size:])
        return data[:size]

    def flush(self) -> None:
        self.flush_count += 1


def test_raw_transfer_streams_file_chunks(tmp_path: Path) -> None:
    source = tmp_path / "payload.bin"
    source.write_bytes(b"abcdef")
    engine = FakeTransferEngine()

    result = send_file(engine, source, protocol="raw", chunk_size=2)  # type: ignore[arg-type]

    assert result.bytes_sent == 6
    assert engine.writes == [b"ab", b"cd", b"ef"]
    assert engine.flush_count == 3


def test_xmodem_transfer_uses_crc_packets(tmp_path: Path) -> None:
    source = tmp_path / "payload.bin"
    source.write_bytes(b"abc")
    engine = FakeTransferEngine([b"C", b"\x06", b"\x06"])

    result = send_file(engine, source, protocol="xmodem")  # type: ignore[arg-type]

    packet = engine.writes[0]
    assert result.bytes_sent == 3
    assert packet[0] == 0x02
    assert packet[1:3] == b"\x01\xfe"
    assert packet[3:6] == b"abc"
    assert packet[6:-2] == b"\x1a" * (1024 - 3)
    assert int.from_bytes(packet[-2:], "big") == _crc16_ccitt(packet[3:-2])
    assert engine.writes[-1] == b"\x04"


def test_xmodem_transfer_supports_128_byte_packets(tmp_path: Path) -> None:
    source = tmp_path / "payload.bin"
    source.write_bytes(b"abc")
    engine = FakeTransferEngine([b"C", b"\x06", b"\x06"])

    send_file(engine, source, protocol="xmodem", packet_size=128)  # type: ignore[arg-type]

    packet = engine.writes[0]
    assert packet[0] == 0x01
    assert len(packet[3:-2]) == 128


def test_unsupported_transfer_protocol_fails(tmp_path: Path) -> None:
    source = tmp_path / "payload.bin"
    source.write_bytes(b"abc")

    with pytest.raises(SerialTransferError):
        send_file(FakeTransferEngine(), source, protocol="kermit")  # type: ignore[arg-type]

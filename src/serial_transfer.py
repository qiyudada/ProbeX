from __future__ import annotations

from dataclasses import dataclass
from pathlib import Path
import subprocess
import threading
import time
from typing import Callable, Literal

from .serial_engine import SerialEngine
from .tools import ToolNotFoundError, require_tool


TransferProtocol = Literal["raw", "xmodem", "ymodem", "zmodem"]
ProgressCallback = Callable[[int, int, str], None]

SOH = 0x01
STX = 0x02
EOT = 0x04
ACK = 0x06
NAK = 0x15
CAN = 0x18
CRC_REQUEST = ord("C")
SUB = 0x1A


@dataclass(frozen=True)
class TransferResult:
    protocol: str
    path: Path
    bytes_sent: int
    total_bytes: int
    elapsed_seconds: float


class SerialTransferError(RuntimeError):
    """Raised when a serial file transfer fails."""


def send_file(
    engine: SerialEngine,
    path: Path,
    *,
    protocol: TransferProtocol = "raw",
    chunk_size: int = 1024,
    inter_chunk_delay: float = 0.0,
    packet_size: int = 1024,
    handshake_timeout: float = 60.0,
    retry_limit: int = 10,
    progress: ProgressCallback | None = None,
) -> TransferResult:
    source = path.expanduser().resolve()
    if not source.is_file():
        raise SerialTransferError(f"File not found: {source}")

    started = time.monotonic()
    protocol = protocol.lower()  # type: ignore[assignment]
    if protocol == "raw":
        sent = _send_raw(engine, source, chunk_size, inter_chunk_delay, progress)
    elif protocol == "xmodem":
        sent = _send_xmodem(engine, source, packet_size, handshake_timeout, retry_limit, progress)
    elif protocol == "ymodem":
        sent = _send_ymodem(engine, source, packet_size, handshake_timeout, retry_limit, progress)
    elif protocol == "zmodem":
        sent = _send_zmodem(engine, source, handshake_timeout, progress)
    else:
        raise SerialTransferError(f"Unsupported transfer protocol: {protocol}")

    elapsed = time.monotonic() - started
    return TransferResult(protocol=protocol, path=source, bytes_sent=sent, total_bytes=source.stat().st_size, elapsed_seconds=elapsed)


def _send_raw(
    engine: SerialEngine,
    path: Path,
    chunk_size: int,
    inter_chunk_delay: float,
    progress: ProgressCallback | None,
) -> int:
    total = path.stat().st_size
    sent = 0
    block_size = max(1, int(chunk_size))
    with path.open("rb") as file:
        while True:
            chunk = file.read(block_size)
            if not chunk:
                break
            sent += engine.write_bytes(chunk)
            engine.flush()
            _emit_progress(progress, sent, total, "raw")
            if inter_chunk_delay > 0:
                time.sleep(inter_chunk_delay)
    return sent


def _send_xmodem(
    engine: SerialEngine,
    path: Path,
    packet_size: int,
    handshake_timeout: float,
    retry_limit: int,
    progress: ProgressCallback | None,
) -> int:
    total = path.stat().st_size
    use_crc = _wait_for_receiver(engine, handshake_timeout)
    packet_size = _normalize_packet_size(packet_size)
    block_number = 1
    sent_payload = 0
    with path.open("rb") as file:
        while True:
            payload = file.read(packet_size)
            if not payload:
                break
            payload_len = len(payload)
            if payload_len < packet_size:
                payload += bytes([SUB]) * (packet_size - payload_len)
            packet = _build_packet(block_number, payload, use_crc)
            _send_packet_with_retry(engine, packet, retry_limit)
            sent_payload += payload_len
            _emit_progress(progress, min(sent_payload, total), total, f"xmodem block {block_number}")
            block_number = (block_number + 1) % 256
    _finish_modem_transfer(engine, retry_limit)
    return total


def _send_ymodem(
    engine: SerialEngine,
    path: Path,
    packet_size: int,
    handshake_timeout: float,
    retry_limit: int,
    progress: ProgressCallback | None,
) -> int:
    total = path.stat().st_size
    packet_size = _normalize_packet_size(packet_size)
    _wait_for_receiver(engine, handshake_timeout)
    header = f"{path.name}\0{total}".encode("ascii", errors="replace")
    if len(header) > 128:
        raise SerialTransferError("YMODEM filename header is too long")
    _send_packet_with_retry(engine, _build_packet(0, header.ljust(128, b"\0"), True), retry_limit)
    _expect_byte(engine, CRC_REQUEST, handshake_timeout, "YMODEM receiver did not request file data")

    block_number = 1
    sent_payload = 0
    with path.open("rb") as file:
        while True:
            payload = file.read(packet_size)
            if not payload:
                break
            payload_len = len(payload)
            if payload_len < packet_size:
                payload += bytes([SUB]) * (packet_size - payload_len)
            _send_packet_with_retry(engine, _build_packet(block_number, payload, True), retry_limit)
            sent_payload += payload_len
            _emit_progress(progress, min(sent_payload, total), total, f"ymodem block {block_number}")
            block_number = (block_number + 1) % 256

    _finish_modem_transfer(engine, retry_limit)
    _wait_for_receiver(engine, handshake_timeout)
    _send_packet_with_retry(engine, _build_packet(0, bytes(128), True), retry_limit)
    return total


def _send_zmodem(
    engine: SerialEngine,
    path: Path,
    timeout: float,
    progress: ProgressCallback | None,
) -> int:
    try:
        sz = require_tool("zmodem.send")
    except ToolNotFoundError as exc:
        raise SerialTransferError(str(exc)) from None

    total = path.stat().st_size
    proc = subprocess.Popen(
        [sz, "-b", str(path)],
        stdin=subprocess.PIPE,
        stdout=subprocess.PIPE,
        stderr=subprocess.PIPE,
    )
    stop_event = threading.Event()
    serial_to_proc = threading.Thread(target=_pump_serial_to_process, args=(engine, proc, stop_event), daemon=True)
    proc_to_serial = threading.Thread(target=_pump_process_to_serial, args=(engine, proc, stop_event), daemon=True)
    serial_to_proc.start()
    proc_to_serial.start()

    try:
        status = proc.wait(timeout=max(1.0, timeout))
    except subprocess.TimeoutExpired as exc:
        stop_event.set()
        proc.kill()
        raise SerialTransferError("ZMODEM transfer timed out") from exc
    finally:
        stop_event.set()

    stderr = b""
    if proc.stderr:
        try:
            stderr = proc.stderr.read()
        except OSError:
            stderr = b""
    if status != 0:
        detail = stderr.decode("utf-8", errors="replace").strip()
        raise SerialTransferError(f"ZMODEM sz failed ({status}){': ' + detail if detail else ''}")
    _emit_progress(progress, total, total, "zmodem")
    return total


def _pump_serial_to_process(engine: SerialEngine, proc: subprocess.Popen[bytes], stop_event: threading.Event) -> None:
    stdin = proc.stdin
    if stdin is None:
        return
    while not stop_event.is_set() and proc.poll() is None:
        data = engine.read_bytes(1024)
        if not data:
            continue
        try:
            stdin.write(data)
            stdin.flush()
        except OSError:
            return


def _pump_process_to_serial(engine: SerialEngine, proc: subprocess.Popen[bytes], stop_event: threading.Event) -> None:
    stdout = proc.stdout
    if stdout is None:
        return
    while not stop_event.is_set() and proc.poll() is None:
        data = stdout.read(1)
        if not data:
            continue
        engine.write_bytes(data)
        engine.flush()


def _wait_for_receiver(engine: SerialEngine, timeout: float) -> bool:
    deadline = time.monotonic() + max(0.1, timeout)
    while time.monotonic() < deadline:
        data = engine.read_bytes(1)
        if not data:
            continue
        value = data[0]
        if value == CRC_REQUEST:
            return True
        if value == NAK:
            return False
        if value == CAN:
            raise SerialTransferError("Transfer cancelled by receiver")
    raise SerialTransferError("Timed out waiting for receiver handshake")


def _send_packet_with_retry(engine: SerialEngine, packet: bytes, retry_limit: int) -> None:
    for _attempt in range(max(1, retry_limit)):
        engine.write_bytes(packet)
        engine.flush()
        response = _read_control_byte(engine, timeout=10.0)
        if response == ACK:
            return
        if response == CAN:
            raise SerialTransferError("Transfer cancelled by receiver")
        if response in (NAK, CRC_REQUEST, None):
            continue
    raise SerialTransferError("Receiver did not ACK packet")


def _finish_modem_transfer(engine: SerialEngine, retry_limit: int) -> None:
    for _attempt in range(max(1, retry_limit)):
        engine.write_bytes(bytes([EOT]))
        engine.flush()
        response = _read_control_byte(engine, timeout=10.0)
        if response == ACK:
            return
        if response == CAN:
            raise SerialTransferError("Transfer cancelled by receiver")
    raise SerialTransferError("Receiver did not ACK end-of-transfer")


def _expect_byte(engine: SerialEngine, expected: int, timeout: float, message: str) -> None:
    deadline = time.monotonic() + max(0.1, timeout)
    while time.monotonic() < deadline:
        value = _read_control_byte(engine, timeout=0.5)
        if value == expected:
            return
        if value == CAN:
            raise SerialTransferError("Transfer cancelled by receiver")
    raise SerialTransferError(message)


def _read_control_byte(engine: SerialEngine, timeout: float) -> int | None:
    deadline = time.monotonic() + max(0.1, timeout)
    while time.monotonic() < deadline:
        data = engine.read_bytes(1)
        if data:
            return data[0]
    return None


def _build_packet(block_number: int, payload: bytes, use_crc: bool) -> bytes:
    header = STX if len(payload) == 1024 else SOH
    block = block_number & 0xFF
    packet = bytes([header, block, 0xFF - block]) + payload
    if use_crc:
        crc = _crc16_ccitt(payload)
        return packet + crc.to_bytes(2, "big")
    return packet + bytes([sum(payload) & 0xFF])


def _normalize_packet_size(packet_size: int) -> int:
    if packet_size not in {128, 1024}:
        raise SerialTransferError("X/YMODEM packet size must be 128 or 1024 bytes")
    return packet_size


def _crc16_ccitt(data: bytes) -> int:
    crc = 0
    for byte in data:
        crc ^= byte << 8
        for _ in range(8):
            if crc & 0x8000:
                crc = ((crc << 1) ^ 0x1021) & 0xFFFF
            else:
                crc = (crc << 1) & 0xFFFF
    return crc


def _emit_progress(progress: ProgressCallback | None, sent: int, total: int, stage: str) -> None:
    if progress:
        progress(sent, total, stage)

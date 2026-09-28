"""SMS PDU encode / decode per 3GPP TS 23.040 (GSM 03.40).

Provides:
- GSM 7-bit default alphabet packing and unpacking
- SMS-SUBMIT PDU encoding (for sending via AT+CMGS)
- SMS-DELIVER PDU decoding (for parsing AT+CMGL / AT+CMGR responses)
"""

from __future__ import annotations

import re
from dataclasses import dataclass
from datetime import datetime
# ---------------------------------------------------------------------------
# GSM 7-bit default alphabet (3GPP TS 23.038)
# ---------------------------------------------------------------------------

# GSM 7-bit default alphabet — each index 0x00–0x7F maps to its character.
# Index 0x1B is the ESCAPE prefix for the extension table.
_GSM7_CHAR_FROM_SEPTET: tuple[str | None, ...] = (
    # 0x00–0x0F
    "@", "\xa3", "$", "\xa5", "\xe8", "\xe9", "\xf9", "\xec",
    "\xf2", "\xc7", "\n", "\xd8", "\xf8", "\r", "\xc5", "\xe5",
    # 0x10–0x1F
    "\u0394", "_", "\u03a6", "\u0393", "\u039b", "\u03a9", "\u03a0",
    "\u03a8", "\u03a3", "\u0398", "\u039e",
    None,  # 0x1B = ESCAPE (reserved, never a character on its own)
    "\xc6", "\xe6", "\xdf", "\xc9",
    # 0x20–0x2F
    " ", "!", "\"", "#", "\xa4", "%", "&", "'",
    "(", ")", "*", "+", ",", "-", ".", "/",
    # 0x30–0x3F
    "0", "1", "2", "3", "4", "5", "6", "7",
    "8", "9", ":", ";", "<", "=", ">", "?",
    # 0x40–0x4F
    "\xa1", "A", "B", "C", "D", "E", "F", "G",
    "H", "I", "J", "K", "L", "M", "N", "O",
    # 0x50–0x5F
    "P", "Q", "R", "S", "T", "U", "V", "W",
    "X", "Y", "Z", "\xc4", "\xd6", "\xd1", "\xdc", "\xa7",
    # 0x60–0x6F
    "\xbf", "a", "b", "c", "d", "e", "f", "g",
    "h", "i", "j", "k", "l", "m", "n", "o",
    # 0x70–0x7F
    "p", "q", "r", "s", "t", "u", "v", "w",
    "x", "y", "z", "\xe4", "\xf6", "\xf1", "\xfc", "\xe0",
)

# Build char -> septet lookup
_GSM7_CHAR_TO_SEPTET: dict[str, int] = {}
for _i, _c in enumerate(_GSM7_CHAR_FROM_SEPTET):
    if _c is not None:
        _GSM7_CHAR_TO_SEPTET[_c] = _i

# Extension table (accessed via ESCAPE 0x1B prefix, 3GPP TS 23.038 §6.2.1.2.2)
_GSM7_EXT_DECODE: dict[int, str] = {
    0x0A: "\x0c",        # Form Feed
    0x14: "^",
    0x28: "{",
    0x29: "}",
    0x2F: "\\",
    0x3C: "[",
    0x3D: "~",
    0x3E: "]",
    0x40: "|",
    0x65: "\u20ac",      # Euro sign
}
_GSM7_EXT_ENCODE: dict[str, int] = {v: k for k, v in _GSM7_EXT_DECODE.items()}


def is_gsm7_text(text: str) -> bool:
    """Check if *text* can be fully encoded in the GSM 7-bit default alphabet."""
    for ch in text:
        if ch in _GSM7_CHAR_TO_SEPTET:
            continue
        if ch in _GSM7_EXT_ENCODE:
            continue
        return False
    return True


def gsm7_pack(text: str) -> tuple[bytes, int, int]:
    """Pack *text* into GSM 7-bit compressed octets.

    Returns ``(packed_bytes, septet_count, fill_bits)`` where *septet_count*
    is the total number of 7-bit septets (including ESCAPE prefixes) and
    *fill_bits* is the number of padding bits (0–6) in the last octet.
    """
    septets: list[int] = []
    for ch in text:
        if ch in _GSM7_EXT_ENCODE:
            septets.append(0x1B)  # ESCAPE prefix
            septets.append(_GSM7_EXT_ENCODE[ch])
        elif ch in _GSM7_CHAR_TO_SEPTET:
            septets.append(_GSM7_CHAR_TO_SEPTET[ch])
        else:
            raise ValueError(f"Character {ch!r} is not in the GSM 7-bit default alphabet")

    count = len(septets)
    fill_bits = (8 - (count * 7) % 8) % 8

    # Pack septets into bytes
    result = bytearray()
    bit_buffer = 0
    bit_count = 0
    for septet in septets:
        bit_buffer |= (septet & 0x7F) << bit_count
        bit_count += 7
        while bit_count >= 8:
            result.append(bit_buffer & 0xFF)
            bit_buffer >>= 8
            bit_count -= 8
    if bit_count > 0:
        result.append(bit_buffer & 0xFF)

    return bytes(result), count, fill_bits


def gsm7_unpack(data: bytes, septet_count: int, fill_bits: int = 0) -> str:
    """Unpack GSM 7-bit compressed *data* back into a string.

    *septet_count* is the number of original septets (characters) to extract.
    *fill_bits* is accepted for API compatibility; the exact septet count
    already ensures the correct number of characters is decoded regardless
    of padding in the last octet.
    """
    _ = fill_bits  # unused — septet_count controls decode length
    result: list[str] = []
    bit_buffer = 0
    bit_count = 0
    byte_index = 0
    read_count = 0
    escaped = False

    while read_count < septet_count:
        # Ensure we have at least 7 bits in the buffer
        while bit_count < 7 and byte_index < len(data):
            bit_buffer |= data[byte_index] << bit_count
            bit_count += 8
            byte_index += 1

        if bit_count < 7:
            break

        septet = bit_buffer & 0x7F
        bit_buffer >>= 7
        bit_count -= 7
        read_count += 1

        if escaped:
            ch = _GSM7_EXT_DECODE.get(septet, "")
            if ch:
                result.append(ch)
            else:
                result.append("?")
            escaped = False
        elif septet == 0x1B:
            escaped = True
        else:
            ch = _GSM7_CHAR_FROM_SEPTET[septet] if septet < 128 else None
            result.append(ch if ch is not None else "?")

    return "".join(result)


# ---------------------------------------------------------------------------
# Address field encoding / decoding (3GPP TS 23.040 §9.1.2.5)
# ---------------------------------------------------------------------------

def _encode_bcd_number(number: str) -> bytes:
    """Encode a digit-only string into semi-octet BCD (low nibble first)."""
    digits = re.sub(r"[^0-9]", "", number)
    if not digits:
        return b"\x00"
    if len(digits) % 2 != 0:
        digits += "F"  # half-octet padding
    result = bytearray()
    for i in range(0, len(digits), 2):
        lo = int(digits[i])
        hi = int(digits[i + 1]) if digits[i + 1] != "F" else 0xF
        result.append((hi << 4) | lo)
    return bytes(result)


def _decode_bcd_number(data: bytes, offset: int, length: int) -> str:
    """Decode semi-octet BCD digits."""
    digits: list[str] = []
    for i in range(length):
        byte = data[offset + i]
        digits.append(str(byte & 0x0F))
        hi = (byte >> 4) & 0x0F
        if hi != 0x0F:
            digits.append(str(hi))
    return "".join(digits)


def encode_address(number: str, ton_npi: int = 0x91) -> bytes:
    """Encode a phone number into an address field (length + TON/NPI + BCD digits).

    *ton_npi*: Type-of-Number / Numbering-Plan-Identification octet.
    Default 0x91 = international number (TON=1, NPI=1).
    """
    cleaned = re.sub(r"[^0-9]", "", number)
    if not cleaned:
        raise ValueError("Phone number contains no digits")
    digit_count = len(cleaned)
    bcd = _encode_bcd_number(cleaned)
    return bytes([digit_count, ton_npi]) + bcd


def decode_address(data: bytes, offset: int) -> tuple[str, int, int]:
    """Decode an address field.

    Returns ``(number_string, ton_npi, new_offset)``.
    """
    length = data[offset]
    if length == 0:
        return ("", 0x91, offset + 1)
    ton_npi = data[offset + 1]
    digit_byte_count = (length + 1) // 2
    digits = _decode_bcd_number(data, offset + 2, digit_byte_count)
    if ton_npi == 0x91:
        digits = "+" + digits
    return (digits, ton_npi, offset + 2 + digit_byte_count)


# ---------------------------------------------------------------------------
# SCTS timestamp decoding (3GPP TS 23.040 §9.2.3.11)
# ---------------------------------------------------------------------------

def decode_scts(data: bytes, offset: int) -> tuple[datetime, int]:
    """Decode a Service Centre Time Stamp (SCTS).

    SCTS is 7 semi-octets: YY MM DD HH MM SS TZ
    Returns ``(datetime_utc, new_offset)``.
    """
    def _bcd(byte: int) -> str:
        """Read two BCD digits from a byte."""
        tens = (byte >> 4) & 0x0F
        ones = byte & 0x0F
        return f"{tens}{ones}"

    year = int(_bcd(data[offset]))
    month = int(_bcd(data[offset + 1]))
    day = int(_bcd(data[offset + 2]))
    hour = int(_bcd(data[offset + 3]))
    minute = int(_bcd(data[offset + 4]))
    second = int(_bcd(data[offset + 5]))
    tz_byte = data[offset + 6]
    # Per 3GPP TS 23.040 §9.2.3.11: bit 3 = sign (0=+, 1=-),
    # bits 7-4 and 2-0 = 7-bit binary value in quarters of an hour
    tz_sign = -1 if (tz_byte & 0x08) else 1
    tz_quarter_hours = ((tz_byte >> 4) & 0x0F) * 8 + (tz_byte & 0x07)
    tz_offset_minutes = tz_sign * tz_quarter_hours * 15

    from datetime import timezone, timedelta
    dt = datetime(2000 + year if year < 70 else 1900 + year, month, day, hour, minute, second,
                  tzinfo=timezone(timedelta(minutes=tz_offset_minutes)))
    return (dt.astimezone(timezone.utc), offset + 7)


# ---------------------------------------------------------------------------
# PDU datatypes
# ---------------------------------------------------------------------------

@dataclass
class SmsSubmit:
    """Result of encoding an SMS-SUBMIT PDU."""
    pdu: str               # Complete PDU hex string
    tp_mr: int             # Message Reference
    tp_dcs: int            # Data Coding Scheme
    tp_dcs_label: str      # Human-readable DCS label
    tp_udl: int            # User Data Length
    tp_ud_hex: str         # User Data hex
    smsc_hex: str          # SMSC address field hex


@dataclass
class SmsDeliver:
    """Result of decoding an SMS-DELIVER PDU."""
    smsc: str              # SMSC phone number
    sender: str            # Originating address (TP-OA)
    sender_ton_npi: int    # TON/NPI of sender
    scts: datetime         # Service Centre Time Stamp (UTC)
    tp_dcs: int            # Data Coding Scheme
    tp_dcs_label: str      # Human-readable DCS label
    text: str              # Decoded message text
    raw_hex: str           # Original PDU hex input


# ---------------------------------------------------------------------------
# DCS helpers
# ---------------------------------------------------------------------------

def _dcs_label(dcs: int) -> str:
    mapping: dict[int, str] = {
        0x00: "GSM 7-bit default alphabet",
        0x08: "UCS-2 (16-bit)",
        0x04: "8-bit data",
        0x10: "GSM 7-bit (Class 0 - Flash)",
        0x18: "UCS-2 (Class 0 - Flash)",
        0xF0: "GSM 7-bit (Class 0)",
    }
    return mapping.get(dcs, f"Unknown DCS 0x{dcs:02X}")


def _detect_dcs(text: str) -> int:
    """Auto-detect the Data Coding Scheme for *text*."""
    if is_gsm7_text(text):
        return 0x00  # GSM 7-bit
    return 0x08  # UCS-2


# ---------------------------------------------------------------------------
# PDU encode / decode
# ---------------------------------------------------------------------------

def encode_pdu(
    da: str,
    text: str,
    smsc: str = "",
    tp_mr: int = 0,
    dcs: int | None = None,
) -> SmsSubmit:
    """Encode an SMS-SUBMIT PDU.

    Args:
        da: Destination Address (phone number).
        text: Message content.
        smsc: Optional SMSC number. Empty means use the SIM-default SMSC.
        tp_mr: TP-Message-Reference (0–255), default 0.
        dcs: Data Coding Scheme. If None, auto-detected from text content.

    Returns:
        ``SmsSubmit`` with the complete PDU hex string and metadata.
    """
    if dcs is None:
        dcs = _detect_dcs(text)

    # --- SMSC address ---
    if smsc:
        smsc_enc = encode_address(smsc, ton_npi=0x91)
        smsc_hex = smsc_enc.hex().upper()
    else:
        smsc_enc = b"\x00"
        smsc_hex = "00"

    # --- TP-DA (Destination Address) ---
    da_enc = encode_address(da, ton_npi=0x91)
    # TP-DA length in semi-octets (digits)
    da_digit_count = len(re.sub(r"[^0-9]", "", da))

    # --- TP-UD (User Data) ---
    if dcs == 0x00:
        # GSM 7-bit
        packed_ud, septet_count, fill_bits = gsm7_pack(text)
        ud_hex = packed_ud.hex().upper()
        udl = septet_count  # TP-UDL = number of septets (incl. ESCAPE prefixes)
    else:
        # UCS-2
        ud_bytes = text.encode("utf-16-be")
        ud_hex = ud_bytes.hex().upper()
        udl = len(ud_bytes)  # TP-UDL = number of octets

    # --- Assemble SMS-SUBMIT ---
    # First octet: TP-MTI=01 (SMS-SUBMIT), TP-RD=0, TP-VPF=00, TP-RP=0, TP-UDHI=0, TP-SRR=0
    first_octet = 0x01  # SMS-SUBMIT, no status report, no UDH

    tp_da_hex = da_enc[1:].hex().upper()  # skip the digit-count byte (it's redundant in TPDU)
    # TP-DA format: digit_count (1 byte, decimal digits count), TON/NPI, BCD digits
    # Actually in SMS-SUBMIT PDU, TP-DA length is in semi-octets (= digit count)
    tp_da_field = bytes([da_digit_count]) + da_enc[1:]
    tp_da_hex = tp_da_field.hex().upper()

    # TP-PID (Protocol Identifier) = 0x00
    tp_pid = "00"
    # TP-DCS
    tp_dcs_hex = f"{dcs:02X}"
    # TP-VP (Validity Period) = not present (TP-VPF=00 means no VP field)
    # TP-UDL
    tp_udl_hex = f"{udl:02X}"

    sms_submit = (
        f"{first_octet:02X}"
        f"{tp_mr:02X}"
        f"{tp_da_hex}"
        f"{tp_pid}"
        f"{tp_dcs_hex}"
        f"{tp_udl_hex}"
        f"{ud_hex}"
    )

    pdu = smsc_hex + sms_submit
    return SmsSubmit(
        pdu=pdu,
        tp_mr=tp_mr,
        tp_dcs=dcs,
        tp_dcs_label=_dcs_label(dcs),
        tp_udl=udl,
        tp_ud_hex=ud_hex,
        smsc_hex=smsc_hex,
    )


def decode_pdu(pdu_hex: str) -> SmsDeliver:
    """Decode an SMS-DELIVER PDU hex string.

    Also accepts AT command response lines like ``+CMGL: ...`` or ``+CMGR: ...``
    and extracts the PDU portion automatically.
    """
    # Strip AT command response prefix if present
    cleaned = pdu_hex.strip().upper()
    if cleaned.startswith("+CMGL:") or cleaned.startswith("+CMGR:"):
        # Split on CR/LF — the PDU hex is on the last line
        if "\r\n" in cleaned:
            cleaned = cleaned.rsplit("\r\n", 1)[-1]
        elif "\n" in cleaned:
            cleaned = cleaned.rsplit("\n", 1)[-1]
        else:
            # Single line without CR/LF: strip the prefix up to the last comma
            idx = cleaned.rfind(",")
            if idx != -1:
                cleaned = cleaned[idx + 1:]
    # Clean non-hex chars from the remaining PDU
    cleaned = re.sub(r"[^0-9A-F]", "", cleaned)
    if not cleaned:
        raise ValueError("PDU hex string is empty after cleaning")
    if len(cleaned) % 2 != 0:
        raise ValueError("PDU hex string has odd length")

    data = bytes.fromhex(cleaned)
    offset = 0

    # --- SMSC Address ---
    smsc_length = data[offset]
    offset += 1
    if smsc_length > 0:
        smsc_ton_npi = data[offset]
        smsc_byte_count = (smsc_length + 1) // 2
        smsc_digits = _decode_bcd_number(data, offset + 1, smsc_byte_count)
        smsc = ("+" + smsc_digits) if smsc_ton_npi == 0x91 else smsc_digits
        offset += 1 + smsc_byte_count
    else:
        smsc = ""

    # --- First octet ---
    first_octet = data[offset]
    offset += 1
    mti = first_octet & 0x03  # TP-Message-Type-Indicator (bits 0-1)
    if mti != 0:
        type_names = {0: "SMS-DELIVER", 1: "SMS-SUBMIT", 2: "SMS-STATUS-REPORT", 3: "Reserved"}
        raise ValueError(
            f"Expected SMS-DELIVER (MTI=0) but got {type_names.get(mti, 'Unknown')} (MTI={mti}). "
            f"decode_pdu only supports decoding SMS-DELIVER PDUs. "
            f"Use encode_pdu to generate SMS-SUBMIT PDUs."
        )
    # TP-MMS (bit 2): More Messages to Send
    # TP-RP (bit 7): Reply Path
    # TP-UDHI (bit 6): User Data Header Indicator

    # --- TP-OA (Originating Address) ---
    oa_length = data[offset]
    offset += 1
    if oa_length > 0:
        oa_ton_npi = data[offset]
        oa_byte_count = (oa_length + 1) // 2
        oa_digits = _decode_bcd_number(data, offset + 1, oa_byte_count)
        sender = ("+" + oa_digits) if oa_ton_npi == 0x91 else oa_digits
        offset += 1 + oa_byte_count
    else:
        sender = ""
        oa_ton_npi = 0

    # --- TP-PID ---
    # Read (and bounds-check) the byte; PID does not affect the decoded text.
    _tp_pid = data[offset]
    offset += 1

    # --- TP-DCS ---
    tp_dcs = data[offset]
    offset += 1

    # --- TP-SCTS ---
    scts, offset = decode_scts(data, offset)

    # --- TP-UDL ---
    tp_udl = data[offset]
    offset += 1

    # --- TP-UD (User Data) ---
    has_udh = bool(first_octet & 0x40)  # TP-UDHI

    if has_udh:
        udhl = data[offset]
        udh_octets = udhl + 1  # UDHL byte + UDH data
        ud_data = data[offset + udh_octets:]
    else:
        ud_data = data[offset:]

    # --- Decode text ---
    if tp_dcs == 0x00 or tp_dcs in (0x10, 0xF0):
        # GSM 7-bit
        septet_count = tp_udl
        if has_udh:
            septet_count = max(0, tp_udl - _udh_septet_count(udhl))
        text = gsm7_unpack(ud_data, septet_count)
    elif tp_dcs == 0x08 or tp_dcs == 0x18:
        # UCS-2
        text = ud_data.decode("utf-16-be", errors="replace")
    elif tp_dcs == 0x04:
        # 8-bit data - return hex
        text = ud_data.hex().upper()
    else:
        # Unknown DCS - try GSM 7-bit first
        try:
            text = gsm7_unpack(ud_data, tp_udl)
        except Exception:
            text = ud_data.hex().upper()

    return SmsDeliver(
        smsc=smsc,
        sender=sender,
        sender_ton_npi=oa_ton_npi,
        scts=scts,
        tp_dcs=tp_dcs,
        tp_dcs_label=_dcs_label(tp_dcs),
        text=text,
        raw_hex=cleaned,
    )


def _udh_septet_count(udhl: int) -> int:
    """Calculate how many septets the UDH consumes in the 7-bit packed bit stream.

    The UDH occupies (udhl + 1) octets (UDHL byte + UDH data). Since the
    7-bit packed text follows the UDH in the same bit stream, the UDH
    shifts the septet alignment. Returns the number of septets consumed
    by the UDH including padding to the next septet boundary.
    """
    octets = udhl + 1
    return (octets * 8 + 6) // 7  # ceil(octets * 8 / 7)

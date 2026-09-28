"""Tests for SMS PDU encode / decode."""

import pytest

from src.sms_pdu_codec import (
    decode_pdu,
    encode_address,
    encode_pdu,
    gsm7_pack,
    gsm7_unpack,
    is_gsm7_text,
)


# ---------------------------------------------------------------------------
# is_gsm7_text
# ---------------------------------------------------------------------------

def test_is_gsm7_text_ascii() -> None:
    assert is_gsm7_text("Hello World") is True


def test_is_gsm7_text_chinese() -> None:
    assert is_gsm7_text("你好") is False
    assert is_gsm7_text("Hello你好") is False


def test_is_gsm7_text_gsm_special() -> None:
    assert is_gsm7_text("@\xa3$\xa5") is True  # @, £, $, ¥
    assert is_gsm7_text("{hello}") is True
    assert is_gsm7_text("\\") is True
    assert is_gsm7_text("|") is True
    assert is_gsm7_text("~") is True
    assert is_gsm7_text("^") is True


# ---------------------------------------------------------------------------
# gsm7_pack / gsm7_unpack round-trip
# ---------------------------------------------------------------------------

@pytest.mark.parametrize("text", [
    "Hello",
    "Hello World!",
    "Test@123",
    "hello world",
    "abc",
    "{hello}",
    "|test|",
    "~^\\{}[]",
    "The quick brown fox jumps over the lazy dog",
])
def test_gsm7_round_trip(text: str) -> None:
    packed, septets, fb = gsm7_pack(text)
    result = gsm7_unpack(packed, septets, fb)
    assert result == text, f"Round-trip failed: {text!r} -> {result!r}"


# ---------------------------------------------------------------------------
# encode_pdu
# ---------------------------------------------------------------------------

def test_encode_pdu_gsm7() -> None:
    result = encode_pdu("8613800138000", "Hello")
    assert result.tp_dcs == 0x00
    assert result.tp_dcs_label == "GSM 7-bit default alphabet"
    assert result.tp_mr == 0
    assert result.smsc_hex == "00"  # No SMSC
    assert len(result.pdu) % 2 == 0
    assert all(c in "0123456789ABCDEFabcdef" for c in result.pdu)


def test_encode_pdu_ucs2() -> None:
    result = encode_pdu("8613800138000", "你好")
    assert result.tp_dcs == 0x08
    assert result.tp_dcs_label == "UCS-2 (16-bit)"
    assert len(result.pdu) % 2 == 0


def test_encode_pdu_with_smsc() -> None:
    result = encode_pdu("8613800138000", "Hello", smsc="+8613012345000")
    assert result.smsc_hex != "00"
    assert len(result.smsc_hex) >= 2


def test_encode_pdu_force_dcs() -> None:
    result = encode_pdu("8613800138000", "Hello", dcs=0x08)
    assert result.tp_dcs == 0x08
    assert result.tp_dcs_label == "UCS-2 (16-bit)"


def test_encode_pdu_with_plus_sign() -> None:
    result = encode_pdu("+8613800138000", "Test")
    assert result.tp_dcs == 0x00
    assert len(result.pdu) % 2 == 0


def test_encode_pdu_with_spaces_in_number() -> None:
    result = encode_pdu("+86 138 0013 8000", "Test")
    assert result.tp_dcs == 0x00


# ---------------------------------------------------------------------------
# encode_address
# ---------------------------------------------------------------------------

def test_encode_address_international() -> None:
    result = encode_address("8613800138000")
    assert result[0] == len("8613800138000")  # digit count
    assert result[1] == 0x91  # international TON/NPI


def test_encode_address_with_plus() -> None:
    result = encode_address("+8613800138000")
    assert result[0] == len("8613800138000")  # digit count after stripping +


# ---------------------------------------------------------------------------
# decode_pdu
# ---------------------------------------------------------------------------

# ---------------------------------------------------------------------------
# Helper to build valid SMS-DELIVER PDUs for decode testing
# ---------------------------------------------------------------------------

_SMSC_HEX = "0D91683110325400F0"  # +8613012345000
_OA_HEX = "0D91683108108300F0"    # +8613800138000
_SCTS_HEX = "26071014300040"      # 2026-07-10 14:30:00 +0800


def _build_deliver_pdu(
    *,
    text: str = "Hello",
    smsc: str = _SMSC_HEX,
    oa: str = _OA_HEX,
    dcs: str = "00",
    scts: str = _SCTS_HEX,
    tp_udhi: bool = False,
    udh_hex: str = "",
) -> str:
    """Build a valid SMS-DELIVER PDU hex string for testing."""
    from src.sms_pdu_codec import gsm7_pack

    first_octet = 0x40 if tp_udhi else 0x00  # TP-UDHI bit

    if tp_udhi:
        ud_hex = udh_hex
        udl = len(bytes.fromhex(ud_hex))
    elif dcs == "08":
        ud_bytes = text.encode("utf-16-be")
        ud_hex = ud_bytes.hex().upper()
        udl = len(ud_bytes)
    else:
        packed, septets, _fb = gsm7_pack(text)
        ud_hex = packed.hex().upper()
        udl = septets

    pdu = (
        f"{smsc}"
        f"{first_octet:02X}"
        f"{oa}"
        "00"  # TP-PID
        f"{dcs}"
        f"{scts}"
        f"{udl:02X}"
        f"{ud_hex}"
    )
    return pdu


# ---------------------------------------------------------------------------
# decode_pdu tests
# ---------------------------------------------------------------------------

class TestDecodePduGsm7:
    """Tests for decoding GSM 7-bit SMS-DELIVER PDUs."""

    def test_decode_gsm7_hello(self) -> None:
        pdu = _build_deliver_pdu(text="Hello")
        result = decode_pdu(pdu)
        assert result.text == "Hello"
        assert result.sender == "+8613800138000"
        assert result.smsc == "+8613012345000"
        assert result.tp_dcs == 0x00
        assert result.tp_dcs_label == "GSM 7-bit default alphabet"

    def test_decode_gsm7_with_special_chars(self) -> None:
        pdu = _build_deliver_pdu(text="{hello}")
        result = decode_pdu(pdu)
        assert result.text == "{hello}"

    def test_decode_gsm7_with_at_sign(self) -> None:
        pdu = _build_deliver_pdu(text="@123")
        result = decode_pdu(pdu)
        assert result.text == "@123"

    def test_scts_is_utc(self) -> None:
        pdu = _build_deliver_pdu(text="Hi")
        result = decode_pdu(pdu)
        # 2026-07-10 14:30:00 +0800 → 2026-07-10 06:30:00 UTC
        assert result.scts.year == 2026
        assert result.scts.month == 7
        assert result.scts.day == 10
        assert result.scts.hour == 6
        assert result.scts.minute == 30


class TestDecodePduUcs2:
    """Tests for decoding UCS-2 SMS-DELIVER PDUs."""

    def test_decode_ucs2_chinese(self) -> None:
        pdu = _build_deliver_pdu(text="你好", dcs="08")
        result = decode_pdu(pdu)
        assert result.text == "你好"
        assert result.tp_dcs == 0x08
        assert result.tp_dcs_label == "UCS-2 (16-bit)"

    def test_decode_ucs2_mixed_ascii(self) -> None:
        pdu = _build_deliver_pdu(text="ABC123", dcs="08")
        result = decode_pdu(pdu)
        assert result.text == "ABC123"


class TestDecodePduAtPrefix:
    """Tests for AT command prefix stripping."""

    def test_cmgl_prefix_no_alpha(self) -> None:
        pdu = _build_deliver_pdu(text="Hello")
        result = decode_pdu(f"+CMGL: 1,1,,26\r\n{pdu}")
        assert result.text == "Hello"
        assert result.sender == "+8613800138000"

    def test_cmgl_prefix_with_alpha(self) -> None:
        pdu = _build_deliver_pdu(text="Hi")
        result = decode_pdu(f'+CMGL: 1,1,"REC READ",26\r\n{pdu}')
        assert result.text == "Hi"

    def test_cmgr_prefix(self) -> None:
        pdu = _build_deliver_pdu(text="Test")
        # +CMGR response format: <stat>,[<alpha>],<length>
        result = decode_pdu(f"+CMGR: 1,,26\r\n{pdu}")
        assert result.text == "Test"

    def test_cmgl_with_lf_only(self) -> None:
        pdu = _build_deliver_pdu(text="X")
        result = decode_pdu(f"+CMGL: 1,1,,26\n{pdu}")
        assert result.text == "X"


class TestDecodePduSctsTimezone:
    """Tests for SCTS timezone decoding."""

    def test_gmt_plus_8(self) -> None:
        # SCTS with tz=0x40 (GMT+8): 14:30 local → 06:30 UTC
        pdu = _build_deliver_pdu(text="Hi", scts="26071014300040")
        result = decode_pdu(pdu)
        assert result.scts.hour == 6
        assert result.scts.minute == 30

    def test_gmt_minus_8(self) -> None:
        # tz=0x48 (GMT-8): 14:30 local → 22:30 UTC
        pdu = _build_deliver_pdu(text="Hi", scts="26071014300048")
        result = decode_pdu(pdu)
        assert result.scts.hour == 22
        assert result.scts.minute == 30

    def test_gmt_plus_0(self) -> None:
        # tz=0x00 (GMT+0): 14:30 local → 14:30 UTC
        pdu = _build_deliver_pdu(text="Hi", scts="26071014300000")
        result = decode_pdu(pdu)
        assert result.scts.hour == 14
        assert result.scts.minute == 30

    def test_gmt_plus_4(self) -> None:
        # tz=0x20 (GMT+4): 14:30 local → 10:30 UTC
        pdu = _build_deliver_pdu(text="Hi", scts="26071014300020")
        result = decode_pdu(pdu)
        assert result.scts.hour == 10
        assert result.scts.minute == 30

    def test_gmt_plus_1(self) -> None:
        # tz=0x04 (GMT+1): 14:30 local → 13:30 UTC
        pdu = _build_deliver_pdu(text="Hi", scts="26071014300004")
        result = decode_pdu(pdu)
        assert result.scts.hour == 13


class TestDecodePduUdh:
    """Tests for UDH handling."""

    def test_udh_skip_basic(self) -> None:
        # UDH: UDHL=5, IEI=0x00, IEIDL=3, ref=1, max=1, seq=1
        udh = "050003010201"  # 6 octets (UDHL + 5 data bytes)
        from src.sms_pdu_codec import gsm7_pack

        packed, septets, _fb = gsm7_pack("Hi")
        ud_field = udh + packed.hex().upper()
        udl = (len(bytes.fromhex(udh)) * 8 + 6) // 7 + septets

        pdu = (
            f"{_SMSC_HEX}"
            "40"  # TP-UDHI=1
            f"{_OA_HEX}"
            "00"  # PID
            "00"  # DCS
            f"{_SCTS_HEX}"
            f"{udl:02X}"
            f"{ud_field}"
        )
        result = decode_pdu(pdu)
        assert result.text == "Hi"


class TestDecodePduErrors:
    """Tests for error handling in decode_pdu."""

    def test_rejects_empty(self) -> None:
        with pytest.raises(ValueError):
            decode_pdu("")

    def test_rejects_non_hex(self) -> None:
        with pytest.raises(ValueError):
            decode_pdu("ZZZZ")

    def test_rejects_odd_length(self) -> None:
        with pytest.raises(ValueError):
            decode_pdu("079")

    def test_rejects_sms_submit_pdu(self) -> None:
        # An SMS-SUBMIT PDU has MTI=1 in the first octet after SMSC
        encoded = encode_pdu("8613800138000", "Hello", smsc="+8613012345000")
        with pytest.raises(ValueError, match="SMS-SUBMIT"):
            decode_pdu(encoded.pdu)


# ---------------------------------------------------------------------------
# Edge cases
# ---------------------------------------------------------------------------

def test_encode_pdu_non_gsm7_char_raises() -> None:
    """Non-GSM7 characters should cause auto-switch to UCS-2, not raise."""
    result = encode_pdu("8613800138000", "中\x00test")
    assert result.tp_dcs == 0x08  # Auto-switched to UCS-2


def test_encode_pdu_long_message_gsm7() -> None:
    result = encode_pdu("8613800138000", "A" * 160)
    assert result.tp_udl == 160


def test_encode_pdu_escaped_chars_increase_septet_count() -> None:
    """'{' uses 2 septets (ESCAPE + ext code), so a 1-char message has UDL=2."""
    result = encode_pdu("8613800138000", "{")
    assert result.tp_udl == 2

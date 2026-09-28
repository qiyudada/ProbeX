from src.failure_patterns import FailureMatcher


def test_kernel_panic_is_detected() -> None:
    matcher = FailureMatcher()
    events = matcher.scan_lines(["boot ok", "[10.123] Kernel panic - not syncing"])

    assert len(events) == 1
    assert events[0].pattern_id == "kernel_panic"
    assert events[0].severity == "Critical"

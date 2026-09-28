"""Tests for the log purity pipeline and capture provenance."""

from __future__ import annotations

from datetime import datetime, timedelta

import pytest

from src import purity
from src.capture_store import CaptureStore, RawLine, decode_raw
from src.provenance import CaptureSource, Provenance


def _host_lines(entries: list[tuple[str, float]]) -> list[RawLine]:
    """Build raw lines with host timestamps offset by the given seconds."""
    base = datetime(2026, 9, 20, 10, 0, 0)
    return [
        RawLine(line_no=index, text=text, timestamp=base + timedelta(seconds=offset), raw_bytes=len(text) + 1)
        for index, (text, offset) in enumerate(entries, start=1)
    ]


# ---------------------------------------------------------------------------
# Decoding
# ---------------------------------------------------------------------------


def test_decode_raw_keeps_exact_byte_counts() -> None:
    lines = decode_raw("abc\n雪\n".encode("utf-8"))

    assert [line.text for line in lines] == ["abc", "雪"]
    assert [line.raw_bytes for line in lines] == [3, 3]


def test_decode_raw_does_not_invent_a_trailing_line() -> None:
    assert len(decode_raw(b"only\n")) == 1
    assert len(decode_raw(b"only")) == 1


def test_decode_raw_handles_crlf_without_leaving_carriage_returns() -> None:
    lines = decode_raw(b"a\r\nb\r\n")

    assert [line.text for line in lines] == ["a", "b"]


# ---------------------------------------------------------------------------
# L1 -- normalize
# ---------------------------------------------------------------------------


def test_normalize_strips_ansi_and_counts_control_bytes() -> None:
    normalized = purity.normalize([RawLine(line_no=1, text="\x1b[31mERROR\x1b[0m\x07 done", raw_bytes=20)])

    line = normalized.lines[0]
    assert line.text == "ERROR done"
    assert normalized.decode.nonprintable == 1


def test_normalize_counts_undecodable_bytes_instead_of_hiding_them() -> None:
    normalized = purity.normalize(decode_raw(b"ok\n\xff\xfe\n"))

    assert normalized.decode.replacements == 2
    assert any("could not be decoded" in warning for warning in _warnings(normalized))


def test_normalize_detects_gaps_from_host_timestamps() -> None:
    normalized = purity.normalize(
        _host_lines([("boot", 0.0), ("reboot", 5.0), ("ready", 5.2)])
    )

    assert [line.gap_s for line in normalized.lines] == [None, 5.0, None]
    assert normalized.gaps[0].after_line == 1
    assert normalized.gaps[0].duration_s == pytest.approx(5.0)
    assert normalized.timeline["timestamps_present"] == 3


def test_normalize_detects_gaps_from_embedded_timestamps_on_import() -> None:
    raw = b"[10:00:00.000] boot\n[10:00:07.500] ready\n"

    normalized = purity.normalize(decode_raw(raw))

    assert normalized.lines[1].gap_s == pytest.approx(7.5)
    assert normalized.lines[1].stamp.kind == "clock"


def test_normalize_treats_clock_going_backwards_as_a_reset_not_a_gap() -> None:
    raw = b"[10:00:05.000] up\n[10:00:01.000] modem restarted\n"

    normalized = purity.normalize(decode_raw(raw))

    assert normalized.gaps == []
    assert normalized.timeline["clock_resets"] == 1
    assert normalized.lines[1].gap_s is None


def test_normalize_prefers_host_clock_over_the_modules_own_clock() -> None:
    # The embedded stamp claims a 60s gap that never happened; the host clock
    # knows better, and trusting the module here would invent a stall.
    records = [
        RawLine(
            line_no=1,
            text="[00:00:00.000] a",
            timestamp=datetime(2026, 9, 20, 10, 0, 0),
            raw_bytes=20,
        ),
        RawLine(
            line_no=2,
            text="[00:01:00.000] b",
            timestamp=datetime(2026, 9, 20, 10, 0, 0, 100_000),
            raw_bytes=20,
        ),
    ]

    normalized = purity.normalize(records)

    assert normalized.lines[0].stamp.kind == "host"
    assert normalized.gaps == []


def _warnings(normalized: purity.Normalized) -> list[str]:
    provenance = Provenance(
        capture_id="c",
        source=CaptureSource(kind="file"),
        started_at=None,
        ended_at=None,
        duration_s=0.0,
        raw_path="",
        raw_bytes=0,
        raw_sha256="",
        lines_total=len(normalized.lines),
        gaps=normalized.gaps,
        decode=normalized.decode,
        timeline=normalized.timeline,
    )
    return provenance.trust_warnings()


def test_trust_warnings_report_gaps_and_undecodable_bytes_together() -> None:
    normalized = purity.normalize(
        decode_raw(b"[10:00:00.000] a\n\xff\n[10:00:09.000] b\n")
    )

    warnings = _warnings(normalized)

    assert any("gap" in warning for warning in warnings)
    assert any("decoded" in warning for warning in warnings)


def test_trust_warnings_flag_a_capture_with_no_usable_timestamps() -> None:
    normalized = purity.normalize(decode_raw(b"no timestamps here\n"))

    warnings = _warnings(normalized)

    assert any("stalled capture" in warning for warning in warnings)


# ---------------------------------------------------------------------------
# L2 -- fold
# ---------------------------------------------------------------------------


def test_fold_runs_collapses_repeats_and_keeps_the_line_range() -> None:
    lines = purity.normalize(
        _host_lines([("start", 0.0), ("retry", 0.1), ("retry", 0.2), ("retry", 0.3), ("done", 0.4)])
    ).lines

    runs = purity.fold_runs(lines)

    assert [run.count for run in runs] == [1, 3, 1]
    folded = runs[1]
    assert (folded.first_line, folded.last_line) == (2, 4)
    assert folded.text == "retry"
    assert folded.first_stamp.text != folded.last_stamp.text


def test_fold_runs_leaves_alternating_lines_alone() -> None:
    lines = purity.normalize(_host_lines([("a", 0.0), ("b", 0.1), ("a", 0.2), ("b", 0.3)])).lines

    runs = purity.fold_runs(lines)

    assert [run.count for run in runs] == [1, 1, 1, 1]
    assert not any(run.folded for run in runs)


def test_fold_runs_does_not_fold_across_a_gap() -> None:
    normalized = purity.normalize(
        _host_lines(
            [
                ("retry", 0.0),
                ("retry", 0.1),
                ("retry", 0.2),
                ("retry", 30.0),
                ("retry", 30.1),
                ("retry", 30.2),
            ]
        )
    )

    runs = purity.fold_runs(normalized.lines)

    # Two runs of three, split by the 29.8s silence -- not one run of six.
    assert [run.count for run in runs] == [3, 3]
    assert runs[1].gap_s == pytest.approx(29.8)


def test_fold_runs_preserves_short_runs_line_by_line_with_their_timestamps() -> None:
    lines = purity.normalize(_host_lines([("a", 0.0), ("b", 0.1), ("b", 0.2), ("c", 0.3)])).lines

    runs = purity.fold_runs(lines)

    two_line_run = [run for run in runs if run.text == "b"]
    assert len(two_line_run) == 2
    assert all(run.count == 1 for run in two_line_run)
    assert two_line_run[0].first_stamp.text != two_line_run[1].first_stamp.text


def test_render_body_marks_the_gap_inline() -> None:
    normalized = purity.normalize(_host_lines([("a", 0.0), ("b", 12.0)]))

    body = purity.render_body(purity.fold_runs(normalized.lines))

    assert "--- gap 12.0s ---" in body
    assert body.index("--- gap 12.0s ---") < body.index("b")


def test_folding_compares_the_body_not_the_embedded_timestamp() -> None:
    """The real-world case: a module log stamps every single line.

    Comparing raw text here folds nothing at all, which is how a purity
    pipeline can look like it works while saving zero tokens.
    """
    raw = b"".join(
        f"[10:00:10.{tenth:03d}] register retry\n".encode() for tenth in range(0, 100, 10)
    )

    runs = purity.fold_runs(purity.normalize(decode_raw(raw)).lines)

    assert len(runs) == 1
    assert runs[0].count == 10
    assert runs[0].body == "register retry"


def test_a_folded_run_does_not_repeat_the_timestamp_once_per_line() -> None:
    raw = b"".join(f"[10:00:10.{tenth:03d}] link down\n".encode() for tenth in range(0, 50, 10))

    body = purity.render_body(purity.fold_runs(purity.normalize(decode_raw(raw)).lines))

    assert body.count("10:00:") == 2, "the run should carry a time range, not N timestamps"
    assert "x5" in body


def test_an_unfolded_line_does_not_print_its_timestamp_twice() -> None:
    raw = b"[10:00:10.000] modem boot\n"

    body = purity.render_body(purity.fold_runs(purity.normalize(decode_raw(raw)).lines))

    assert body == "1 [10:00:10.000] modem boot"


def test_an_unparsed_timestamp_is_left_in_the_line() -> None:
    """Kernel-style ``[   12.345]`` is not a wall clock; the text must survive."""
    raw = b"[   12.345678] usb 1-1: new high-speed USB device\n"

    body = purity.render_body(purity.fold_runs(purity.normalize(decode_raw(raw)).lines))

    assert body == "1 [   12.345678] usb 1-1: new high-speed USB device"


def test_a_changing_counter_stops_the_fold() -> None:
    """Drift is what makes a retry loop interesting; folding it away is worse
    than not folding."""
    raw = b"".join(f"[10:00:10.{tenth:03d}] retry n={tenth}\n".encode() for tenth in range(0, 60, 10))

    runs = purity.fold_runs(purity.normalize(decode_raw(raw)).lines)

    assert len(runs) == 6
    assert not any(run.folded for run in runs)


def test_folding_still_works_when_timestamps_are_the_same_text() -> None:
    lines = purity.normalize(_host_lines([("retry", 0.0), ("retry", 0.1), ("retry", 0.2)])).lines

    runs = purity.fold_runs(lines)

    assert [run.count for run in runs] == [3]


# ---------------------------------------------------------------------------
# Digest
# ---------------------------------------------------------------------------


@pytest.fixture()
def noisy_capture(tmp_path):
    """A capture shaped like a real module log: chatter, a repeat loop, a gap."""
    entries: list[tuple[str, float]] = [("[10:00:00.000] modem boot", 0.0)]
    entries += [("[10:00:01.000] +CREG: 2", 1.0 + index * 0.1) for index in range(40)]
    entries.append(("[10:00:20.000] kernel panic - not syncing", 20.0))
    entries += [("[10:00:21.000] link down", 21.0 + index * 0.1) for index in range(40)]

    raw = "\n".join(text for text, _ in entries) + "\n"
    store = CaptureStore(root=tmp_path / "captures")
    return store.create(
        raw=raw.encode("utf-8"),
        lines=[
            RawLine(line_no=index, text=text, timestamp=datetime(2026, 9, 20, 10, 0, 0) + timedelta(seconds=offset))
            for index, (text, offset) in enumerate(entries, start=1)
        ],
        source=CaptureSource(kind="live", port="/dev/ttyUSB0", baudrate=115200),
        started_at=datetime(2026, 9, 20, 10, 0, 0),
        ended_at=datetime(2026, 9, 20, 10, 0, 25),
        stopped_by="duration",
    )


def test_digest_levels_are_monotone_in_size(noisy_capture) -> None:
    sizes = [
        len(purity.build_digest(noisy_capture, level=level).body)
        for level in ("L1", "L2", "L3", "L4")
    ]

    assert sizes == sorted(sizes, reverse=True)
    assert sizes[-1] == 0


def test_digest_folding_cuts_the_capture_down_to_a_fraction(noisy_capture) -> None:
    digest = purity.build_digest(noisy_capture, level="L2")

    assert digest.stats["lines_total"] == 82
    assert digest.stats["lines_folded"] == 78
    assert digest.stats["ratio_pct"] < 50


def test_digest_surfaces_builtin_failure_patterns(noisy_capture) -> None:
    digest = purity.build_digest(noisy_capture, level="L2")

    assert [event.pattern_id for event in digest.events] == ["kernel_panic"]
    assert digest.stats["events_truncated"] is False


def test_digest_focus_patterns_are_matched_and_a_bad_regex_is_rejected(noisy_capture) -> None:
    digest = purity.build_digest(
        noisy_capture,
        level="L3",
        focus=[{"name": "creg", "pattern": r"\+CREG:\s*\d", "is_regex": True}],
    )

    assert any(event.pattern_id == "focus:creg" for event in digest.events)

    with pytest.raises(ValueError, match="not valid regex"):
        purity.build_digest(noisy_capture, focus=[{"name": "bad", "pattern": "(", "is_regex": True}])


def test_digest_can_be_narrowed_to_a_line_range(noisy_capture) -> None:
    digest = purity.build_digest(noisy_capture, level="L2", since_line=40, until_line=45)

    assert digest.stats["lines_total"] == 6


def test_digest_reports_a_truncated_event_list(noisy_capture) -> None:
    digest = purity.build_digest(noisy_capture, level="L3", max_events=1)

    assert digest.stats["events_truncated"] is True


def test_digest_carries_provenance_and_trust_warnings(noisy_capture) -> None:
    digest = purity.build_digest(noisy_capture, level="L2")

    payload = digest.to_dict()
    assert payload["provenance"]["capture_id"] == noisy_capture.capture_id
    assert payload["provenance"]["raw_sha256"]
    assert payload["provenance"]["source"]["port"] == "/dev/ttyUSB0"

    markdown = digest.to_markdown()
    assert "Trust Warnings" in markdown
    assert "gap" in markdown


def test_digest_is_reproducible(noisy_capture) -> None:
    first = purity.build_digest(noisy_capture, level="L2")
    second = purity.build_digest(noisy_capture, level="L2")

    assert first.body == second.body
    assert first.stats == second.stats


def test_digest_rejects_an_unknown_level(noisy_capture) -> None:
    with pytest.raises(ValueError, match="Unknown level"):
        purity.build_digest(noisy_capture, level="L9")


# ---------------------------------------------------------------------------
# Targeted reads
# ---------------------------------------------------------------------------


def test_slice_around_returns_only_the_window(noisy_capture) -> None:
    body, stats = purity.slice_around(noisy_capture, pattern="kernel panic", context=2)

    assert stats["anchors_found"] == 1
    assert stats["lines_rendered"] == 5
    assert "kernel panic" in body
    assert "modem boot" not in body


def test_slice_around_reports_when_nothing_matches(noisy_capture) -> None:
    body, stats = purity.slice_around(noisy_capture, pattern="never appears anywhere")

    assert body == ""
    assert stats["anchors_found"] == 0


def test_grep_lines_returns_hits_without_the_body(noisy_capture) -> None:
    hits, stats = purity.grep_lines(noisy_capture, "+CREG:", max_hits=3)

    assert stats["hits_total"] == 40
    assert stats["truncated"] is True
    assert len(hits) == 3
    assert hits[0]["line"] == 2


def test_grep_lines_treats_a_plain_pattern_as_literal_text(noisy_capture) -> None:
    hits, _ = purity.grep_lines(noisy_capture, "+CREG: [")

    assert hits == []


# ---------------------------------------------------------------------------
# Capture store
# ---------------------------------------------------------------------------


def test_importing_the_same_file_twice_resolves_to_one_capture(tmp_path) -> None:
    log = tmp_path / "boot.log"
    log.write_text("[10:00:00.000] hello\n", encoding="utf-8")
    store = CaptureStore(root=tmp_path / "captures")

    first = store.import_file(log)
    second = store.import_file(log)

    assert first.capture_id == second.capture_id
    assert len(store.list_captures()) == 1


def test_resolve_accepts_a_plain_path_and_wraps_it_in_provenance(tmp_path) -> None:
    log = tmp_path / "boot.log"
    log.write_text("[10:00:00.000] hello\n", encoding="utf-8")
    store = CaptureStore(root=tmp_path / "captures")

    capture = store.resolve(str(log))

    assert capture.provenance.source.kind == "file"
    assert capture.provenance.source.original_path == str(log.resolve())
    assert capture.provenance.raw_sha256


def test_resolve_rejects_an_unknown_reference(tmp_path) -> None:
    store = CaptureStore(root=tmp_path / "captures")

    with pytest.raises(Exception, match="No capture"):
        store.resolve("nope-not-a-capture")


def test_capture_round_trips_through_disk(tmp_path) -> None:
    log = tmp_path / "boot.log"
    log.write_text("[10:00:00.000] hello\n", encoding="utf-8")
    store = CaptureStore(root=tmp_path / "captures")
    created = store.import_file(log)

    reloaded = CaptureStore(root=tmp_path / "captures").get(created.capture_id)

    assert reloaded is not None
    assert reloaded.provenance.raw_sha256 == created.provenance.raw_sha256
    assert [line.text for line in reloaded.read_lines()] == ["[10:00:00.000] hello"]


def test_raw_bytes_are_kept_exactly_as_received(tmp_path) -> None:
    raw = b"\x00\xff binary-ish \x1b[31m payload\n"
    store = CaptureStore(root=tmp_path / "captures")
    capture = store.create(raw=raw, lines=decode_raw(raw), source=CaptureSource(kind="live"))

    assert capture.read_raw() == raw

from src.cli import (
    _NativeRawText,
    _NativeText,
    _TerminalState,
    _consume_pending_local_echo,
    _display_rx_line,
    _display_rx_native,
    _echo_raw_tx,
    _handle_terminal_command,
    _highlight_attention_keywords,
    _highlight_linux_commands,
    _highlight_terminal_text,
    _line_ending_label,
    _monitor_input_hint,
    _printable_key_label,
    _record_to_native_display_text,
    _record_to_display_text,
    _should_auto_enable_raw_input,
    _format_tx_display,
    _strip_ansi,
    _warn_buffered_tab_input,
)


def test_format_tx_display_shows_sent_text_and_bytes() -> None:
    assert _format_tx_display("AT", 4) == "[TX] AT (4 bytes)"


def test_record_to_display_text_omits_timestamp_when_text_has_none() -> None:
    assert _record_to_display_text(b"OK\r\n", "OK", False, color_commands=False) == "OK"


def test_record_to_display_text_can_show_hex() -> None:
    assert _record_to_display_text(b"AT\r\n", "AT", True, color_commands=False) == "AT  [dim]HEX:41 54 0D 0A[/dim]"


def test_record_to_native_display_text_preserves_prompt_without_newline() -> None:
    from datetime import datetime

    text = _record_to_native_display_text(
        b"root@UniHALO:~# ",
        text="root@UniHALO:~# ",
        timestamp=datetime(2026, 7, 7, 19, 34, 11),
        display_timestamp=False,
        hex_display=False,
        color_commands=False,
    )

    assert text == "root@UniHALO:~# "
    assert not text.endswith("\n")


def test_record_to_native_display_text_preserves_line_endings() -> None:
    from datetime import datetime

    text = _record_to_native_display_text(
        b"line1\r\n",
        text="line1",
        timestamp=datetime(2026, 7, 8, 20, 0, 0),
        display_timestamp=False,
        hex_display=False,
        color_commands=False,
    )

    assert text == "line1\r\n"


def test_display_rx_native_outputs_native_text_without_extra_newline() -> None:
    state = _TerminalState()
    printed: list[object] = []

    _display_rx_native("root@UniHALO:~# ", state=state, output=printed.append)

    assert printed == [_NativeText("root@UniHALO:~# ")]
    assert list(state.lines) == ["root@UniHALO:~# "]


def test_display_rx_native_raw_passthrough_emits_plain_native_text() -> None:
    state = _TerminalState()
    printed: list[object] = []

    _display_rx_native("\x1b[1;34mls\x1b[m\r", state=state, output=printed.append, raw_passthrough=True)

    assert printed == [_NativeRawText("\x1b[1;34mls\x1b[m\r")]


def test_highlight_linux_commands() -> None:
    highlighted = _highlight_linux_commands("root@OpenWrt:~# ifconfig; reboot")

    assert "[bold magenta]ifconfig[/bold magenta]" in highlighted
    assert "[bold magenta]reboot[/bold magenta]" in highlighted


def test_highlight_attention_keywords() -> None:
    highlighted = _highlight_attention_keywords("Kernel panic and ERROR: network timeout")

    assert "[bold white on red]panic[/bold white on red]" in highlighted
    assert "[bold white on red]ERROR[/bold white on red]" in highlighted
    assert "[bold white on red]timeout[/bold white on red]" in highlighted


def test_highlight_terminal_text_combines_command_and_error_markers() -> None:
    highlighted = _highlight_terminal_text("ifconfig failed with error")

    assert "[bold magenta]ifconfig[/bold magenta]" in highlighted
    assert "[bold white on red]failed[/bold white on red]" in highlighted
    assert "[bold white on red]error[/bold white on red]" in highlighted


def test_line_ending_label() -> None:
    assert _line_ending_label("none") == ""
    assert _line_ending_label("cr") == "\r"
    assert _line_ending_label("lf") == "\n"
    assert _line_ending_label("crlf") == "\r\n"


def test_printable_key_label() -> None:
    assert _printable_key_label("A") == "A"
    assert _printable_key_label("\x01") == "<0x01>"


def test_monitor_input_hint_for_tui() -> None:
    assert "press Enter" in _monitor_input_hint(raw_input=True, tui=True)


def test_monitor_input_hint_for_line_input() -> None:
    hint = _monitor_input_hint(raw_input=False, tui=False)
    assert "Line input" in hint
    assert "Enter" in hint
    assert "Physical Tab" in hint


def test_monitor_input_hint_mentions_tab_in_line_mode() -> None:
    hint = _monitor_input_hint(raw_input=False, tui=False)
    assert "--raw-input" in hint
    assert ":tab" in hint


def test_monitor_input_hint_mentions_tab_in_raw_mode() -> None:
    hint = _monitor_input_hint(raw_input=True, tui=False)
    assert "Tab" in hint or "0x09" in hint
    assert "0x7F" in hint


def test_warn_buffered_tab_input_reports_tab_usage() -> None:
    printed: list[object] = []

    _warn_buffered_tab_input("ifco\t", printed.append)

    assert printed
    assert "line-input mode" in str(printed[0])
    assert "probex.rawInput=true" in str(printed[0])


def test_warn_buffered_tab_input_ignores_plain_text() -> None:
    printed: list[object] = []

    _warn_buffered_tab_input("ifconfig", printed.append)

    assert printed == []


def test_echo_raw_tx_does_not_print_tab_marker(capsys) -> None:
    state = _TerminalState(local_echo=True)

    _echo_raw_tx(state, "<TAB>", 1, logger=None, no_timestamp=False, show_tx=False)

    captured = capsys.readouterr()
    assert captured.out == ""


def test_echo_raw_tx_still_prints_regular_text(capsys) -> None:
    state = _TerminalState(local_echo=True)

    _echo_raw_tx(state, "i", 1, logger=None, no_timestamp=False, show_tx=False)

    captured = capsys.readouterr()
    assert captured.out == "i"


def test_echo_raw_tx_backspace_erases_local_preview(capsys) -> None:
    state = _TerminalState(local_echo=True)

    _echo_raw_tx(state, "l", 1, logger=None, no_timestamp=False, show_tx=False)
    _echo_raw_tx(state, "s", 1, logger=None, no_timestamp=False, show_tx=False)
    _echo_raw_tx(state, "<DEL>", 1, logger=None, no_timestamp=False, show_tx=False)

    captured = capsys.readouterr()
    assert captured.out == "ls\b \b"
    assert state.local_input_buffer == "l"
    assert state.pending_local_echo == "l"


def test_consume_pending_local_echo_strips_remote_duplicate() -> None:
    state = _TerminalState(local_echo=True, pending_local_echo="ifconfig\r\n")

    text = _consume_pending_local_echo("ifconfig\r\n", state)

    assert text == ""
    assert state.pending_local_echo == ""


def test_consume_pending_local_echo_strips_suffix_after_prompt() -> None:
    state = _TerminalState(local_echo=True, pending_local_echo="ifconfig")

    text = _consume_pending_local_echo("root@OpenWrt:~# if", state)

    assert text == "root@OpenWrt:~# "
    assert state.pending_local_echo == "config"


def test_should_auto_enable_raw_input_in_vscode_terminal(monkeypatch) -> None:
    monkeypatch.setenv("TERM_PROGRAM", "vscode")
    monkeypatch.setattr("src.cli.os.name", "posix")
    monkeypatch.setattr("src.cli._raw_keyboard_supported", lambda: True)

    assert _should_auto_enable_raw_input(raw_input=False, force_line_input=False) is True


def test_should_not_auto_enable_raw_input_when_forced_line_mode(monkeypatch) -> None:
    monkeypatch.setenv("TERM_PROGRAM", "vscode")
    monkeypatch.setattr("src.cli._raw_keyboard_supported", lambda: True)

    assert _should_auto_enable_raw_input(raw_input=False, force_line_input=True) is False


def test_should_not_auto_enable_raw_input_on_windows(monkeypatch) -> None:
    monkeypatch.setenv("TERM_PROGRAM", "vscode")
    monkeypatch.setattr("src.cli.os.name", "nt")
    monkeypatch.setattr("src.cli._raw_keyboard_supported", lambda: True)

    assert _should_auto_enable_raw_input(raw_input=False, force_line_input=False) is False


def test_should_not_auto_enable_raw_input_outside_vscode(monkeypatch) -> None:
    monkeypatch.setenv("TERM_PROGRAM", "xterm-256color")
    monkeypatch.setattr("src.cli._raw_keyboard_supported", lambda: True)

    assert _should_auto_enable_raw_input(raw_input=False, force_line_input=False) is False


def test_monitor_input_hint_mentions_sigint() -> None:
    hint = _monitor_input_hint(raw_input=False, tui=False)
    assert "SIGINT" in hint or "0x03" in hint


def test_display_rx_line_prints_in_native_terminal_mode() -> None:
    state = _TerminalState()
    printed: list[object] = []

    _display_rx_line("OK", state=state, tui=False, output=printed.append)

    assert printed == ["OK"]
    assert list(state.lines) == ["OK"]


def test_display_rx_line_buffers_when_paused() -> None:
    state = _TerminalState(paused=True)
    printed: list[object] = []

    _display_rx_line("OK", state=state, tui=False, output=printed.append)

    assert printed == []
    assert state.pending_lines == ["OK"]


def test_display_rx_line_does_not_print_in_tui_mode() -> None:
    state = _TerminalState()
    printed: list[object] = []

    _display_rx_line("OK", state=state, tui=True, output=printed.append)

    assert printed == []
    assert list(state.lines) == ["OK"]


def test_terminal_state_visible_lines_follow_live_tail() -> None:
    state = _TerminalState(page_size=3)
    state.append_line("line1\nline2\nline3\nline4")

    assert state.visible_lines() == ["line2", "line3", "line4"]
    assert state.scroll_offset == 0


def test_terminal_state_page_up_and_down() -> None:
    state = _TerminalState(page_size=3)
    state.append_line("line1\nline2\nline3\nline4\nline5")

    state.page_up()
    assert state.scroll_offset == 2
    assert state.visible_lines() == ["line1", "line2", "line3"]

    state.page_down()
    assert state.scroll_offset == 0
    assert state.visible_lines() == ["line3", "line4", "line5"]


def test_terminal_state_keeps_history_view_when_new_lines_arrive() -> None:
    state = _TerminalState(page_size=2)
    state.append_line("line1\nline2\nline3")
    state.scroll_up(1)

    assert state.visible_lines() == ["line1", "line2"]

    state.append_line("line4")

    assert state.visible_lines() == ["line1", "line2"]
    assert state.scroll_offset == 2


def test_terminal_state_jump_top_and_bottom() -> None:
    state = _TerminalState(page_size=2)
    state.append_line("line1\nline2\nline3")

    state.jump_top()
    assert state.visible_lines() == ["line1", "line2"]

    state.jump_bottom()
    assert state.visible_lines() == ["line2", "line3"]


# ---------------------------------------------------------------------------
# ANSI escape code stripping
# ---------------------------------------------------------------------------


def test_strip_ansi_removes_basic_color_codes() -> None:
    assert _strip_ansi("\x1b[1;34mwifi\x1b[m") == "wifi"


def test_strip_ansi_removes_vim_alternate_screen_sequence() -> None:
    """ESC[?1049h (smcup) must be fully stripped, leaving no '?1049h' residue."""
    assert _strip_ansi("\x1b[?1049h") == ""


def test_strip_ansi_removes_private_csi_sequences() -> None:
    """Private CSI params with ? and ! (e.g. DECSET/DECRST, reset) must be stripped."""
    assert _strip_ansi("\x1b[?25l") == ""        # hide cursor
    assert _strip_ansi("\x1b[?25h") == ""        # show cursor
    assert _strip_ansi("\x1b[?1h") == ""         # application cursor keys
    assert _strip_ansi("\x1b[!p") == ""          # soft terminal reset


class _MockEngine:
    """Minimal SerialEngine stand-in for _handle_terminal_command tests."""

    def __init__(self) -> None:
        self.sent: list[bytes] = []

    def write(self, text: str, line_ending: str = "crlf") -> int:
        payload = text.encode("utf-8") + _LINE_ENDING_BYTES.get(line_ending, b"\r\n")
        self.sent.append(payload)
        return len(payload)

    def write_bytes(self, payload: bytes) -> int:
        self.sent.append(payload)
        return len(payload)


_LINE_ENDING_BYTES = {"none": b"", "cr": b"\r", "lf": b"\n", "crlf": b"\r\n"}


def test_handle_command_sends_unknown_vim_command_to_device() -> None:
    """Vim :q! must be sent to the serial device, not rejected as unknown command."""
    engine = _MockEngine()
    state = _TerminalState()
    outputs: list[object] = []

    result = _handle_terminal_command(
        line=":q!",
        engine=engine,  # type: ignore[arg-type]
        state=state,
        logger=None,
        quick_commands={},
        line_ending="crlf",
        no_timestamp=False,
        show_tx=False,
        output=outputs.append,
    )

    assert result == "handled", f"Expected 'handled', got {result!r}"
    assert any(b":q!" in payload for payload in engine.sent), (
        f"Expected :q! to be sent to device, got {engine.sent}"
    )


def test_handle_command_vim_write_is_sent_to_device() -> None:
    """Vim :w command must be sent to the serial device."""
    engine = _MockEngine()
    state = _TerminalState()
    outputs: list[object] = []

    result = _handle_terminal_command(
        line=":w",
        engine=engine,  # type: ignore[arg-type]
        state=state,
        logger=None,
        quick_commands={},
        line_ending="crlf",
        no_timestamp=False,
        show_tx=False,
        output=outputs.append,
    )

    assert result == "handled", f"Expected 'handled', got {result!r}"
    assert any(b":w" in payload for payload in engine.sent)


def test_handle_command_vim_substitute_is_sent_to_device() -> None:
    """Vim :s/foo/bar command must be sent to the serial device."""
    engine = _MockEngine()
    state = _TerminalState()
    outputs: list[object] = []

    result = _handle_terminal_command(
        line=":s/foo/bar/g",
        engine=engine,  # type: ignore[arg-type]
        state=state,
        logger=None,
        quick_commands={},
        line_ending="crlf",
        no_timestamp=False,
        show_tx=False,
        output=outputs.append,
    )

    assert result == "handled"
    assert any(b":s/foo/bar/g" in payload for payload in engine.sent)


def test_handle_command_quit_still_works() -> None:
    """:q and :quit must still quit the monitor."""
    engine = _MockEngine()
    state = _TerminalState()
    outputs: list[object] = []

    for cmd in (":q", ":quit", "exit"):
        result = _handle_terminal_command(
            line=cmd,
            engine=engine,  # type: ignore[arg-type]
            state=state,
            logger=None,
            quick_commands={},
            line_ending="crlf",
            no_timestamp=False,
            show_tx=False,
            output=outputs.append,
        )
        assert result == "quit", f"Expected 'quit' for {cmd!r}, got {result!r}"


def test_handle_command_tab_prefix_always_shows_echo() -> None:
    """:tab <prefix> must always echo the sent prefix even when show_tx is off."""
    engine = _MockEngine()
    state = _TerminalState()
    outputs: list[object] = []

    result = _handle_terminal_command(
        line=":tab cd tm",
        engine=engine,  # type: ignore[arg-type]
        state=state,
        logger=None,
        quick_commands={},
        line_ending="crlf",
        no_timestamp=False,
        show_tx=False,
        output=outputs.append,
    )

    assert result == "handled"
    assert any("cd tm<TAB>" in str(o) for o in outputs), (
        f"Expected echo of 'cd tm<TAB>' in outputs, got {outputs}"
    )


def test_strip_ansi_removes_multiple_sequences() -> None:
    raw = "\x1b[1;34mNVM\x1b[m      \x1b[1;34mdev\x1b[m"
    expected = "NVM      dev"
    assert _strip_ansi(raw) == expected


def test_strip_ansi_preserves_normal_text() -> None:
    assert _strip_ansi("hello world") == "hello world"


def test_strip_ansi_handles_empty_string() -> None:
    assert _strip_ansi("") == ""


def test_record_to_display_text_strips_ansi() -> None:
    ansi_bytes = b"\x1b[1;34mwifi\x1b[m\r\n"
    result = _record_to_display_text(ansi_bytes, ansi_bytes.decode("utf-8", errors="replace"), hex_display=False, color_commands=False)
    assert "wifi" in result
    assert "\x1b[" not in result


def test_record_to_native_display_text_strips_ansi() -> None:
    from datetime import datetime

    ansi_bytes = b"\x1b[1;34mls\x1b[m\r\n"
    result = _record_to_native_display_text(
        ansi_bytes,
        text=ansi_bytes.decode("utf-8", errors="replace"),
        timestamp=datetime(2026, 7, 8, 12, 0, 0),
        display_timestamp=False,
        hex_display=False,
        color_commands=False,
    )
    assert "ls" in result
    assert "\x1b[" not in result


def test_record_to_native_display_text_can_preserve_ansi_in_raw_mode() -> None:
    from datetime import datetime

    ansi_bytes = b"\x1b[1;34mls\x1b[m\r"
    result = _record_to_native_display_text(
        ansi_bytes,
        text=ansi_bytes.decode("utf-8", errors="replace"),
        timestamp=datetime(2026, 7, 8, 12, 0, 0),
        display_timestamp=False,
        hex_display=False,
        color_commands=False,
        strip_ansi=False,
    )
    assert "\x1b[1;34m" in result


def test_handle_command_quick_list_alias_prints_commands() -> None:
    engine = _MockEngine()
    state = _TerminalState()
    outputs: list[object] = []

    result = _handle_terminal_command(
        line=":quick list",
        engine=engine,  # type: ignore[arg-type]
        state=state,
        logger=None,
        quick_commands={"csq": "AT+CSQ"},
        line_ending="crlf",
        no_timestamp=False,
        show_tx=False,
        output=outputs.append,
    )

    assert result == "handled"
    assert any("AT+CSQ" in str(item) for item in outputs)

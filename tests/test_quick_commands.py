import pytest

from src.quick_commands import QuickCommandError, load_quick_commands


def test_load_quick_commands(tmp_path) -> None:
    path = tmp_path / "quick.txt"
    path.write_text("# common AT\ncsq=AT+CSQ\nreg=AT+CREG?\n", encoding="utf-8")

    assert load_quick_commands(path) == {"csq": "AT+CSQ", "reg": "AT+CREG?"}


def test_load_quick_commands_rejects_invalid_line(tmp_path) -> None:
    path = tmp_path / "quick.txt"
    path.write_text("AT+CSQ\n", encoding="utf-8")

    with pytest.raises(QuickCommandError):
        load_quick_commands(path)


def test_load_quick_commands_rejects_missing_file(tmp_path) -> None:
    path = tmp_path / "missing.txt"

    with pytest.raises(QuickCommandError, match="not found"):
        load_quick_commands(path)


def test_load_markdown_commands_from_list_items(tmp_path) -> None:
    path = tmp_path / "quick-at.md"
    path.write_text(
        "# Quick AT Commands\n"
        "\n"
        "## Basic\n"
        "\n"
        "- ati=ATI\n"
        "- csq=AT+CSQ\n"
        "\n"
        "## Network\n"
        "\n"
        "* creg=AT+CREG?\n"
        "+ imei=AT+CGSN\n"
        "1. cpin=AT+CPIN?\n",
        encoding="utf-8",
    )

    assert load_quick_commands(path) == {
        "ati": "ATI",
        "csq": "AT+CSQ",
        "creg": "AT+CREG?",
        "imei": "AT+CGSN",
        "cpin": "AT+CPIN?",
    }


def test_load_markdown_commands_from_code_fence(tmp_path) -> None:
    path = tmp_path / "quick-at.md"
    path.write_text(
        "# Quick AT Commands\n"
        "\n"
        "Some documentation about these commands.\n"
        "\n"
        "```text\n"
        "csq=AT+CSQ\n"
        "\n"
        "reg=AT+CREG?\n"
        "```\n",
        encoding="utf-8",
    )

    assert load_quick_commands(path) == {"csq": "AT+CSQ", "reg": "AT+CREG?"}


def test_load_markdown_ignores_shell_examples_inside_fences(tmp_path) -> None:
    path = tmp_path / "quick-at.md"
    path.write_text(
        "# Quick AT Commands\n"
        "\n"
        "Load the file and send a command:\n"
        "\n"
        "```bash\n"
        "probex monitor COM3 --quick-file quick-at.md --baudrate=115200\n"
        "```\n"
        "\n"
        "Commands:\n"
        "\n"
        "```text\n"
        "csq=AT+CSQ\n"
        "```\n",
        encoding="utf-8",
    )

    assert load_quick_commands(path) == {"csq": "AT+CSQ"}


def test_load_markdown_ignores_prose_and_html_comments(tmp_path) -> None:
    path = tmp_path / "quick-at.md"
    path.write_text(
        "# Quick AT Commands\n"
        "\n"
        "Send csq=AT+CSQ to query signal strength.\n"
        "\n"
        "<!-- cpin=AT+CPIN? is disabled for now -->\n"
        "\n"
        "- csq=AT+CSQ\n",
        encoding="utf-8",
    )

    assert load_quick_commands(path) == {"csq": "AT+CSQ"}


def test_load_markdown_skips_malformed_list_item(tmp_path) -> None:
    """One documentation bullet must not hide the rest of the file."""
    path = tmp_path / "quick-at.md"
    path.write_text(
        "## 用法\n"
        "\n"
        "- 直接点击侧边栏发送\n"
        "- AT+CSQ\n"
        "\n"
        "## Basic\n"
        "\n"
        "- csq=AT+CSQ\n",
        encoding="utf-8",
    )

    assert load_quick_commands(path) == {"csq": "AT+CSQ"}


def test_load_markdown_falls_back_to_plain_format(tmp_path) -> None:
    """A quick-at.txt renamed to .md keeps working."""
    path = tmp_path / "quick-at.md"
    path.write_text("# Basic\ncsq=AT+CSQ\nreg=AT+CREG?\n", encoding="utf-8")

    assert load_quick_commands(path) == {"csq": "AT+CSQ", "reg": "AT+CREG?"}

# probeX

[简体中文](README.md) | English

probeX is a serial-debugging toolkit for module bring-up. It provides a CLI, a
standalone desktop app, an optional VS Code extension, and an MCP server. It
brings together interactive terminals, log capture, failure-pattern scanning,
and AI context packaging for Quectel modules, embedded Linux, and AT commands.

## Features and design

- **Traceable captures.** The MCP `serial_capture` tool saves the received raw
  bytes, their source, and `raw_sha256`; `trust_warnings` report decoding
  problems, time gaps, or early termination. When importing a log, the saved
  bytes are those of the file, not recovered original serial bytes. The CLI
  `capture` command writes a text log by default, not a capture bundle.
  → [Provenance](docs/mcp-server.md#溯源provenance)
- **Logs at the right level of detail.** The MCP L1–L4 pipeline defaults to L2,
  which folds consecutive repeated lines while retaining their counts and line
  ranges. Original lines can be retrieved by line number. One simulated log in
  the documentation produced an L2 body about 28% the size of the original;
  results depend on the log. → [Log purity pipeline](docs/mcp-server.md#日志纯度管线)
- **Serial control-line precautions.** A normal connection sets `DTR/RTS` low
  after opening the port by default. A driver or adapter may still produce a
  brief pulse while opening, so a reset-sensitive device is not guaranteed to
  remain unaffected. Sending commands or files can also change device state.

Other capabilities include a USB device tree and serial-role identification,
local knowledge-base search, SMS PDU encoding/decoding, and
SSH/Telnet/RDP/FTP/SFTP tools. The desktop app offers multiple terminal
sessions, log monitoring, remote file operations, and iPerf3 throughput tests;
the latter require `iperf3` on the local machine.

## Installation

```bash
# Run from the repository root; a Python virtual environment is recommended
python -m pip install -e .

# Optional Paramiko support for SSH / SFTP
python -m pip install -e ".[ssh]"
```

The Python components require Python 3.10+ and support Windows and Linux.
Installation provides the `probex` CLI and `probex-mcp` commands. Examples
below use `python -m src.cli`; use the same interpreter that installed the
package.

> The per-user Linux desktop installer also creates a graphical launcher at
> `~/.local/bin/probex`, the same name as a CLI installed with `pip --user`.
> Either entry may overwrite or shadow the other. Install the CLI in a virtual
> environment and use that environment's `python -m src.cli`; launch the
> desktop app from the application menu.

### Desktop dependencies (Electron)

The desktop app lives in `app/desktop/`; there is no `package.json` at the
repository root. Run these commands from the root:

```bash
# Ubuntu / Debian: system libraries for Electron and node-pty compilation
sudo apt-get install -y build-essential python3 libgtk-3-0 libnss3 \
  libasound2 libgbm1 libxss1 libxshmfence1

# The first install downloads Electron and compiles node-pty
npm --prefix app/desktop install
```

Requirements and notes:

- Node.js 20+. Use `--prefix` as above, or enter `app/desktop/` before running npm.
- `node-pty` is a native module requiring C++20 (g++ 10+). The Linux installer
  selects `g++-10..13` before packaging, but its initial `npm install` happens
  first. On older systems, set an available compiler such as
  `export CXX=g++-11` before installing.
- `node_modules` is platform-specific. Use separate workspaces or dependency
  directories for Windows and Linux, and install dependencies on each host.
- npm's install-script policy must allow `electron` and `node-pty`.
  `app/desktop/package.json` declares both in `allowScripts`.

If downloading Electron or node-gyp's Node headers is slow, you can configure
mirrors for those downloads without changing the npm registry:

```bash
ELECTRON_MIRROR=https://npmmirror.com/mirrors/electron/ npm --prefix app/desktop install
npm_config_disturl=https://npmmirror.com/mirrors/node npm --prefix app/desktop install
```

After installation, run `npm --prefix app/desktop run doctor:electron` to
check the setup or `npm --prefix app/desktop run fix:electron` to repair the
Electron binary.

## Quick start

```bash
# 1. List serial ports
python -m src.cli list

# 2. Open an interactive terminal; exit it before running the next commands
python -m src.cli monitor /dev/ttyUSB0 --baud 115200

# 3. Send an AT command
python -m src.cli send /dev/ttyUSB0 "AT+CSQ"

# 4. Capture a log to a specific file
python -m src.cli capture /dev/ttyUSB0 --duration 60 --output output/logs/quickstart.log

# 5. Scan for failure patterns and export an AI-ready prompt
python -m src.cli scan output/logs/quickstart.log
python -m src.cli export-to-ai output/logs/quickstart.log
```

On Windows, replace `/dev/ttyUSB0` with the actual `COM` port. `capture`
appends to an existing output file; use a new filename for a separate capture.
`--duration` is checked only when a log record arrives, so a continuously silent
port will not stop on time; press `Ctrl+C` to stop it. For reliable bounded
collection, use the MCP `serial_capture` tool with `duration_s` set.

### Desktop app

```bash
# Linux: run from source; without DISPLAY/WAYLAND_DISPLAY, fall back to the local API
bash ./system-script/linux/run-linux-app.sh

# Equivalent entry point, or explicitly start the headless API
npm --prefix app/desktop run start:linux
npm --prefix app/desktop run api

# Optional: install for the current user and launch from the application menu
bash ./system-script/linux/install-linux-app.sh
```

On Windows, install the desktop dependencies on the machine connected to the
module, then run from the repository root:

```powershell
npm --prefix app/desktop run start
```

The Linux installer also supports `--system` (build and install a .deb via apt)
and `--uninstall`. The installed CLI defaults to `~/.probeX/` rather than the
repository's `.probeX/`; see [Linux installation](docs/development.md#安装到系统linux).

Update versions (`app/desktop/package.json` is the source of truth; the Python
version is synchronized):

```bash
bash ./system-script/linux/bump-version.sh            # Show the current version
bash ./system-script/linux/bump-version.sh patch      # Increment patch/minor/major
bash ./system-script/linux/bump-version.sh --check    # Check version consistency
```

### MCP

Start the MCP server so an AI assistant can interact with serial ports, run
assertions, and search the knowledge base:

```bash
python -m src.mcp_server
# Or run probex-mcp after installation
```

The desktop app's **Assistant → MCP** action generates a configuration for an
external agent, reuses already-open serial sessions, and controls access
according to the granted scope. Dangerous commands still require confirmation.
The standalone MCP server opens ports itself when capturing or sending. See
[MCP Server](docs/mcp-server.md).

## Workspace directories

The layout below is the default for the CLI and MCP in a source checkout. The
VS Code extension currently keeps logs under `<dataDir>/logs`; see
[VS Code extension](docs/vscode-extension.md) for its configuration.

```text
.probeX/                      Configuration and reference material
  commands/quick-at.md        Quick AT commands
  knowledge/                  Local knowledge base
  tools/                      External-tool manifests

output/                       Runtime artifacts (ignored by Git)
  logs/  sessions/            Logs and session reports
  captures/<capture_id>/      MCP capture bundle (raw.bin / lines.jsonl / meta.json)
  backups/  reports/
```

The project root is found by searching upward from the current directory for
`src/cli.py`. The two roots are resolved independently:

- Workspace: `PROBEX_WORKSPACE_DIR` → project `.probeX/` → `~/.probeX/`.
- Output: `PROBEX_OUTPUT_DIR` → project `output/` → `~/.probeX/output/`.
- `PROBEX_CAPTURE_DIR` can override the MCP capture-bundle directory separately.
  Changing the workspace variable does not automatically change the output root.

Relative paths supplied explicitly through `--output` / `--log-dir` are relative
to the current directory. The CLI and MCP do not automatically migrate old
`.probeX/logs` and similar directories at startup; review and migrate them
manually if needed, without overwriting existing data.

Custom material under `.probeX/` can be tracked by Git by default; check it
for credentials and confidential material before committing. Although
`output/` is ignored, review and redact logs or AI context before sharing them.

### Knowledge-base layers

The knowledge base separates bundled content from local additions:

| Layer | Location | Owner |
|---|---|---|
| Bundled corpus (read-only) | `src/data/knowledge/` | Updated with the project; do not edit in place |
| Workspace corpus (writable) | `.probeX/knowledge/`, `.probeX/commands/` | Maintained by you |

Searches use `knowledge/` → `commands/` → the bundled corpus, with earlier
layers overriding files at the same relative path. To customize the bundled
error-code reference, copy `error-codes.md` to `.probeX/knowledge/` and edit the
copy; other files continue to follow project updates.

External-tool manifests (`.probeX/tools/` and `src/data/tools/`) use the same
workspace-first, same-filename override rule.

### External-tool manifests

Some features delegate to third-party programs already installed on the host,
including SSH/SFTP, ZMODEM sending, RDP clients, and Windows device
enumeration. TOML manifests declare the programs; code requests them by
**capability**:

```bash
python -m src.cli tools            # Availability, resolved executable, and install hints
python -m src.cli tools --json     # Machine-readable output
```

Add or override `<name>.toml` under `.probeX/tools/` to register a program or
replace one used by an existing capability. A replacement must accept the
arguments used by the caller. A new manifest alone does not implement a feature
that the code does not invoke. See [external-tool manifests](docs/external-tools.md).

## Project layout

| Path | Description |
| --- | --- |
| `src/` | Python CLI and shared backends (the package is named `src`) |
| `app/desktop/` | Standalone Electron app (Linux deb/AppImage, Windows exe) |
| `app/vscode-extension/` | Optional VS Code extension |
| `app/scripts/` | Build helpers shared by the two apps |
| `system-script/linux/`, `system-script/windows/` | Launch, installation, packaging, and version scripts |
| `docs/` | Detailed documentation |
| `tests/` | Automated tests |

## Further reading

Most of the detailed documentation below is in Chinese.

- [docs/cli-reference.md](docs/cli-reference.md) — CLI commands and arguments
- [docs/configuration.md](docs/configuration.md) — `.env` and environment variables
- [docs/mcp-server.md](docs/mcp-server.md) — MCP tools, log purity, and provenance
- [docs/usb-device-tree.md](docs/usb-device-tree.md) — USB topology and serial-role evidence
- [docs/vscode-extension.md](docs/vscode-extension.md) — Extension commands and settings
- [docs/troubleshooting.md](docs/troubleshooting.md) — Permissions, port conflicts, and encoding
- [docs/development.md](docs/development.md) — Testing, linting, packaging, and builds
- [docs/core-module-map.md](docs/core-module-map.md) — Module responsibilities
- [docs/app-api-draft.md](docs/app-api-draft.md) — Local HTTP API and token authentication
- [app/desktop/README.md](app/desktop/README.md) — Desktop usage and packaging
- [app/vscode-extension/README.md](app/vscode-extension/README.md) — Extension development and packaging

## Development and verification

```bash
python -m pip install -e ".[dev]"
python -m pytest
python -m ruff check .
npm --prefix app/desktop test
```

Some desktop serial tests require `socat`; see the [development guide](docs/development.md).

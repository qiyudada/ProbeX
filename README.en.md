# probeX

[简体中文](README.md) | English

probeX is a serial workbench for modules, embedded devices and debugging labs. It combines
multi-session terminals, lossless log capture, USB topology inspection, remote connections,
network testing, SMS decoding and AI-agent access in one desktop application. The same binary
also provides command-line and headless modes for scripts and automation.

The desktop app uses **Tauri + Rust Core**. Device access, session management, persistence
and authorization run in Rust. Python, Node.js and Electron are not required at runtime.

## Capabilities

- **Multi-session workbench**: serial, SSH, SFTP, Telnet, FTP and RDP sessions in one window.
- **Evidence-oriented capture**: raw bytes are written independently with `raw.bin`,
  `lines.jsonl`, `meta.json` and SHA-256. A busy UI may drop display frames, not capture data.
- **Device discovery**: enumerate serial ports and the USB device tree, including interfaces,
  drivers and likely device roles.
- **Log analysis**: failure-pattern scanning, keyword tracking, Observe assertions, context
  packing and report export.
- **Network and protocols**: iPerf3 tests, file transfer, SMS PDU encoding/decoding and remote
  connections.
- **AI Agent access**: scoped tokens, expiry and human approval for external agents. Their work
  appears in **AI Trace**, while writes are also recorded in an audit log.
- **Bilingual UI**: switch between English and Simplified Chinese immediately. Device output
  and terminal contents are never translated.

## Quick Start

### Desktop workbench

```bash
cargo run -p probex-desktop
```

Create a serial or SSH session from the home screen. A serial connection has the usual port,
baud rate, data bits, parity and stop bits settings. probeX drives `DTR/RTS` low after opening
a port by default; this can be changed in the connection settings.

### Command line

```bash
cargo run -p probex-cli -- list --json       # serial ports and USB roles
cargo run -p probex-cli -- usb --json        # USB device tree
cargo run -p probex-cli -- send /dev/ttyUSB0 AT
cargo run -p probex-cli -- monitor /dev/ttyUSB0 -b 115200
cargo run -p probex-cli -- sms pdu decode <PDU> --json
cargo run -p probex-cli -- --help
```

On Windows, replace `/dev/ttyUSB0` with the actual port, for example `COM3`. A debug build
places the executables at `target/debug/probeX` and `target/debug/probex`; use
`cargo build --release` for the corresponding files under `target/release/`.

Headless modes:

```bash
probeX serve    # local API on 127.0.0.1 by default; API token required
probeX mcp      # stdio MCP server
probeX version
```

## External Agent Access

External agents can use probeX in two ways:

1. Authorize them in the desktop **probeX Assistant** panel. Select the serial ports, read/write
   access, runtime location and expiry, then copy the generated hand-over text to the agent.
   The token is scoped to the selected ports and can be renewed or revoked.
2. Run `probeX mcp` as a standalone stdio MCP server. The agent owns that process and its serial
   connections independently of the desktop UI.

The desktop panel supports multiple ports and can create a reverse tunnel over an existing SSH
session to an agent on a Linux host. When more than one port is shared, every call must name a
port. Dangerous commands wait for human confirmation and are rejected on timeout. Sends,
replies, log reads, approvals and refusals are shown in **AI Trace**.

Common tools include `serial_send`, `serial_capture`, `session_info`, `log_grep` and
`skill_search`. Desktop-attached agents reuse open sessions and do not take the port away from
the terminal.

## Build from Source

A stable Rust toolchain is required. Node.js is only needed for the Tauri CLI, frontend
dependencies and frontend tests.

### Linux

For Ubuntu 22.04 or newer, install the system libraries first:

```bash
sudo apt install build-essential libwebkit2gtk-4.1-dev libgtk-3-dev \
  libayatana-appindicator3-dev librsvg2-dev libssl-dev libudev-dev libxdo-dev
```

Then build:

```bash
cargo build -p probex-cli             # command line
cargo build -p probex-desktop         # desktop workbench
cargo test --workspace --locked
```

To create installable packages, install frontend dependencies and use the Tauri CLI:

```bash
cd app/desktop-tauri
npm install
npm run build
```

The Linux desktop app needs GTK, WebKit and a graphical session. On a headless host, use
`probex serve`, `probex mcp` or another command-line mode.

### Windows

Install Rust stable, Visual Studio C++ Build Tools and the WebView2 Runtime. The first frontend
build also requires Node.js:

```powershell
cd app\desktop-tauri
npm install
npm run build
```

The built application is written to the Cargo/Tauri output directory. The target machine does
not need Node.js or Rust, but it does need a working WebView2 Runtime.

## Data Locations

| Content | Default location |
|---|---|
| Profile, recent sessions, API token, MCP grants and audit log | `%LOCALAPPDATA%\probeX` on Windows; `~/.probeX` on Linux |
| Portable mode | A writable `probeX.portable` next to the executable stores data in `<app dir>/data` |
| Workspace (quick commands, knowledge, tool manifests) | Project `.probeX/`, otherwise `~/.probeX/` |
| Output (logs, captures, reports, backups) | Project `output/`, otherwise `~/.probeX/output/` |

The following environment variables override the defaults:

- `PROBEX_DATA_DIR`: user data.
- `PROBEX_WORKSPACE_DIR`: workspace files.
- `PROBEX_OUTPUT_DIR`: output artifacts.

Built-in knowledge and tool manifests are compiled into the application; files with the same
relative path in the workspace take precedence. `output/`, `target/`, `node_modules/` and cache
directories are local artifacts and must not be committed.

## Security and Evidence

- The local API listens on loopback by default and requires a token, except for health checks.
- External agents receive expiring, revocable tokens scoped to selected ports; the master token
  cannot be used in agent links.
- The Rust core intercepts dangerous commands and waits for approval; timeout rejects them.
- Human input, scripts, file transfers and agent commands share one per-session write lock.
- Agent writes are recorded in the audit log with sensitive parameters redacted.
- Raw serial bytes are written by a dedicated capture thread and verified with SHA-256.

## Project Layout

```text
crates/
  probex-domain      domain models, errors, events and session data
  probex-device      serial, USB, SSH/SFTP/FTP/Telnet/RDP and transfer protocols
  probex-storage     paths, profiles, tokens, captures and audit persistence
  probex-analysis    log analysis, failure patterns, Observe, SMS and knowledge
  probex-iperf       iPerf3 arguments, parsing, analysis and reports
  probex-runtime     sessions, events, write locks, approvals and agent grants
  probex-api         shared Tauri IPC/local HTTP API and WebSocket
  probex-mcp         MCP tools and the stdio server
  probex-cli         the `probex` command line and headless modes
app/desktop-tauri/   Tauri shell, HTML/CSS/JS workbench and frontend tests
assets/              knowledge and tool manifests compiled into the application
```

## Development and Testing

```bash
cargo fmt --all -- --check
cargo clippy --workspace --all-targets
cargo test --workspace --locked

cd app/desktop-tauri
npm install
npm test
```

Some integration tests have optional prerequisites: serial tests prefer `socat` virtual ports,
SFTP tests need a local `sshd`, and ZMODEM tests need `lrzsz`. When a prerequisite is absent,
the relevant test is skipped or explains the missing prerequisite.

## Troubleshooting

**The serial port cannot be opened.** Make sure no vendor tool, terminal or second probeX
instance owns it. Use Device Manager for the actual `COM` port on Windows, or
`probeX list --json` on Linux.

**Opening a port resets the device.** Changes on `DTR/RTS` can reset a board or enter download
mode. Adjust the control lines in the connection settings and test against a device already in
the intended mode.

**The Linux app opens no window.** Check WebKit/GTK dependencies and `DISPLAY` or
`WAYLAND_DISPLAY`; use the CLI or `probeX serve` on headless hosts.

**An external agent cannot connect.** Check the grant expiry and the port scope. For a reverse
SSH tunnel, also make sure the SSH session is active and the server allows TCP forwarding.

**The Windows window is blank.** Install or repair Microsoft Edge WebView2 Evergreen Runtime,
then restart probeX.

## Fonts and Licenses

Chinese glyphs use MiSans from Xiaomi HyperOS, loaded from Xiaomi's CDN when online and falling
back to system CJK fonts offline. English letters and numbers use the bundled JetBrains Mono.
The app settings list both sources and licenses:

- [MiSans font license](https://hyperos.mi.com/font/zh/download)
- [JetBrains Mono OFL](https://github.com/JetBrains/JetBrainsMono/blob/master/OFL.txt)

The source code is licensed under MIT.

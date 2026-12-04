# probeX

[简体中文](README.md) | English

probeX is a serial debugging tool for cellular/embedded modules: multi-session
terminal, log capture with evidence, failure-pattern scanning, USB topology and
port-role detection, SSH/SFTP/Telnet/FTP/RDP, iPerf3, SMS PDU, Observe assertions,
and an MCP server for AI agents.

This branch is the **Tauri + Rust Core** architecture: a single executable that
needs **no Python, Node.js or Electron at runtime**. The UI is the original
HTML/CSS/JS workbench; every device capability, business rule, persistence and
authorization decision runs in the Rust core. See [Architecture](docs/architecture.md)
and the migration [plan](plan.md).

## One executable, two faces

```bash
probeX                       # open the desktop workbench
probeX serve                 # headless local API (127.0.0.1, token required)
probeX mcp                   # stdio MCP server for Claude Code, Codex, ...
probeX list --json           # serial ports with USB roles
probeX usb --json            # USB device tree
probeX send /dev/ttyUSB0 AT
probeX monitor COM3 -b 921600
probeX --help
```

## Build from source

Requires stable Rust; Node.js is only needed for the Tauri CLI when packaging.

```bash
# Linux system libraries (Ubuntu 22.04+)
sudo apt install libwebkit2gtk-4.1-dev libgtk-3-dev libayatana-appindicator3-dev \
  librsvg2-dev libssl-dev libudev-dev libxdo-dev build-essential

cargo run -p probex-desktop            # run the workbench (debug)
cd app/desktop-tauri && npm install    # once: Tauri CLI + xterm
npm run build:portable                 # release executable, no installer
npm run build                          # installers (deb/AppImage, NSIS on Windows)
```

Windows packaging, signing and hashing: [Windows release runbook](docs/windows-release.md)
or `scripts/build-windows.ps1`.

## Data locations

| What | Where |
|---|---|
| User data (profile, recents, API token, MCP attach configs, audit log) | `%LOCALAPPDATA%\probeX` / `~/.probeX`; override with `PROBEX_DATA_DIR` |
| Portable mode | a writable `probeX.portable` next to the exe puts everything in `<exe dir>/data` |
| Workspace (quick commands, knowledge, tool manifests) | project `.probeX/`, else `~/.probeX/`; `PROBEX_WORKSPACE_DIR` |
| Artifacts (logs, captures, reports, backups) | project `output/`, else `~/.probeX/output/`; `PROBEX_OUTPUT_DIR` |

On first start the Electron build's profile, recent sessions and API token are
**copied** (once, originals untouched), so themes, quick commands, highlight
rules and recents carry over.

## Evidence and safety

- DTR/RTS are driven low right after a port opens (configurable).
- Every session's raw bytes go losslessly to `output/captures/<id>/` on a
  dedicated writer; a slow UI only drops display frames and says so in the terminal.
- Human input, scripts, file sends, protocol transfers and agent commands share one
  per-session write lock.
- The local API listens on loopback only and requires a token; external agents get
  scoped, expiring, revocable attach tokens; dangerous commands wait for a human
  decision made by the core; agent writes are audited with secrets redacted.

## Development

```bash
cargo test --workspace
cargo clippy --workspace --all-targets
cd app/desktop-tauri && npm test
```

Golden fixtures generated from the original Python/Node implementation (and the
scripts that generate them) live under each crate's `tests/fixtures/`.

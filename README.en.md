# probeX

[简体中文](README.md) | English

probeX is a serial workbench for modules, embedded devices and debugging labs. It combines
multi-session terminals, lossless log capture, USB topology inspection, remote connections,
network testing, SMS decoding and AI-agent access in one desktop application. The same binary
also provides command-line and headless modes for scripts and automation.

The desktop app uses **Tauri + Rust Core**. Device access, session management, persistence
and authorization run in Rust. Python, Node.js and Electron are not required at runtime.

## Capabilities

- **Multi-session workbench**: serial, ADB shell, SSH, SFTP, Telnet, FTP and RDP sessions in one window, with a side-by-side, stacked or 2×2 grid split terminal to watch up to four ports at once.
- **Evidence-oriented capture**: raw bytes are written independently with `raw.bin`,
  `lines.jsonl`, `meta.json` and SHA-256. A busy UI may drop display frames, not capture data.
- **Device discovery**: enumerate serial ports and the USB device tree, including interfaces,
  drivers and likely device roles.
- **Log analysis**: failure-pattern scanning, keyword tracking, Observe assertions, context
  packing and report export.
- **Network and protocols**: iPerf3 tests, file transfer, SMS PDU encoding/decoding and remote
  connections.
- **AI Agent access**: scoped tokens, expiry and human approval for external agents. Commands they
  send to a port appear in **AI Trace**, while writes are also recorded in an audit log.
- **Bilingual UI**: switch between English and Simplified Chinese immediately. Device output
  and terminal contents are never translated.
- **In-app updates**: Windows installers, Linux AppImages and `.deb` builds download a signed update,
  verify it, install it and restart automatically. Older versions without the updater can
  be upgraded from the release page once.

## Quick Start

### Desktop workbench

```bash
cargo run -p probex-desktop
```

Create a serial or SSH session from the home screen. A serial connection has the usual port,
baud rate, data bits, parity and stop bits settings. probeX drives `DTR/RTS` low after opening
a port by default; this can be changed in the connection settings.

The **ADB** tab in New Session lists devices reported by `adb devices` and opens an
interactive `adb shell`, with an optional startup command. Android platform-tools must be
installed; approve the RSA debugging prompt on the Android device on first use.

Use the **Command Palette** at the top center to search and run actions, or press
`Ctrl+P` (`Cmd+P` on macOS). In a focused Linux terminal, use `Ctrl+Shift+P` to
avoid sending a control byte to the device.

Ports identified as AT open the AT command panel on connection; automatic opening can be
disabled in Settings. The terminal's **Timestamp** button adds local receive times to new
serial lines. It is off by default and remembers your choice; SSH/Telnet output, transmitted
data and an active session recording are unchanged.

When a debug UART also carries kernel logs, **Log Shield** is on by default. While a
full-screen program such as `vi` or `less` owns the alternate screen, lines with Linux
kernel timestamps, syslog markers or wireless-driver telemetry fields are held out of the
display so they cannot paint over
the editor. The most recent held lines are replayed when the program exits. The shield affects display only;
an active session recording and the raw data remain complete. Ordinary shell output is left untouched,
and clicking Log Shield turns the behavior off when live interference needs to be seen.

**Session Controls** lists every open session with its own **Start Capture**. Opening a
session does not create a capture by itself; recording starts only after you choose
**Start Capture**. A capture writes each received byte directly to one `.bin` until
**Stop Capture**; it does not read
the terminal buffer, so clearing the terminal, trimming scrollback or renumbering lines
cannot interrupt or truncate it. The card shows live line, byte and duration counts. If a
serial port drops while recording (for example the module reboots), the capture waits and
resumes into the same file when that port reconnects. **Settings → Capture Recording**
sets the per-file ceiling (512 MB by default, 16 MB–4 GB); reaching it stops and seals the
file automatically so unattended recordings cannot grow without bound. Files are written
to `captures/recordings/` in the output directory, named `<port>-<timestamp>.bin` so
the device is visible before opening the file; stopping also writes a matching `.json`
beside the `.bin` with start/stop times, totals, the stop reason and every
disconnect/reconnect. Lossless capture bundle directories use the same port-first prefix.
**Open Log** opens that folder, and **Open Captures Folder** opens the parent
`captures/` root.

Settings and other text fields keep native copy, cut, paste and select-all shortcuts;
these editing actions are not forwarded to the terminal.

**File Transfer** can reuse the selected SSH session or connect to a manual FTP/SFTP
target. Editing the target switches to a manual connection; the SSH Explorer continues
to follow the selected terminal. Browse and filter remote files, and watch byte progress
when the transfer size is known. Deletion, detected overwrites, and unverified upload
destinations require confirmation. Listings can become stale, and an interrupted
transfer can leave an incomplete destination; check it before retrying. FTP is unencrypted.

**Editor** can also edit device files through a serial shell. Return to the shell prompt and
exit `vi`, then enter an absolute path such as `/etc/config/wireless`. probeX reads the file
with random framing and SHA-256, edits it locally, checks for device-side changes, writes a
verified temporary file in the same directory, and atomically replaces the target. Serial
commands, markers and upload data stay out of the terminal display, while an active session recording
keeps receiving data. The limit is 128 KiB; the device must provide `sha256sum` and
BusyBox-compatible `base64 -d`.

SSH Explorer drag and drop works like VS Code: the folder under the pointer is the target
(a file row means its folder, blank space means the browsed folder), the whole target
region is highlighted, hovering a collapsed folder expands it, and the tree auto-scrolls
near its edges. Files and folders dragged in from the OS upload to that target; drags
inside the tree move, Ctrl copies, and a folder cannot be dropped into itself. Dragging
out to the desktop uses staged copies; if they are not ready yet they are prepared and
the next drag out carries them.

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

Hover over an Assistant section heading to reveal its contents, or click it to keep it open.
Keyboard users can expand or collapse a heading with Enter or Space.

The desktop panel supports multiple ports and can create a reverse tunnel over an existing SSH
session to an agent on a Linux host. When more than one port is shared, every call must name a
port. Dangerous commands wait for human confirmation and are rejected on timeout. **AI Trace**
records only the commands an agent sends to a port; device replies stay in the terminal.

Common tools include `serial_send`, `serial_capture`, `session_info`, `log_grep` and
`skill_search`. Desktop-attached agents reuse open sessions and do not take the port away from
the terminal.

## Build from Source

probeX is source-first. The repository contains source code, build configuration and static
frontend assets, but not `target/`, installers or locally built executables. Users can build
and modify probeX with the steps below. If prebuilt binaries are offered, publish them as
GitHub Release assets together with SHA-256 checksums instead of committing them to the source
tree. Installers must be built natively on their target operating system; Tauri does not
remove the need for the Windows and Linux packaging environments.

### Build requirements

| Target | Required on the build machine |
|---|---|
| CLI, local API and MCP server | Stable Rust |
| Desktop app, portable build and installers | Stable Rust, Node.js LTS with npm, and the platform-specific Tauri system dependencies |

Rust and Node.js are not required on the target machine after building. Windows targets need
the WebView2 Runtime. Linux targets need GTK 3, WebKitGTK 4.1 and a graphical session.

### CLI and headless build only

This path does not require Node.js or the desktop Tauri dependencies:

```bash
cargo build --release -p probex-cli --locked
```

The executable is written to `target/release/probex`, or `target\release\probex.exe` on
Windows. It provides the headless `list`, `usb`, `send`, `monitor`, `serve` and `mcp`
commands.

### Linux desktop app

The following packages apply to Ubuntu 22.04/24.04. Install the compiler, WebKitGTK, GTK and
other system libraries first:

```bash
sudo apt update
sudo apt install -y build-essential curl wget file libwebkit2gtk-4.1-dev \
  libgtk-3-dev libayatana-appindicator3-dev librsvg2-dev libssl-dev \
  libudev-dev libxdo-dev
```

Run the development build from the repository root:

```bash
cargo run -p probex-desktop
```

Create a release executable without an installer:

```bash
cd app/desktop-tauri
npm ci
npm run build:portable
```

The executable is `target/release/probeX`. To build a Debian package and an AppImage:

```bash
npm run build
```

Bundles are written under `target/release/bundle/deb/` and
`target/release/bundle/appimage/`. Tauri's AppImage tooling may download extra components on
the first build. A headless host can compile the app but cannot open the desktop window; use
`probex serve`, `probex mcp` or the CLI there.

On other Linux distributions, install the matching development packages for GTK 3,
WebKitGTK 4.1, AppIndicator, librsvg, OpenSSL, udev and xdotool. Package names vary by
distribution.

### Windows desktop app

Use 64-bit Windows 10/11 with the MSVC toolchain:

1. Install [Rust stable](https://rustup.rs/) and select the MSVC host:
   `rustup default stable-x86_64-pc-windows-msvc`.
2. Install Visual Studio 2022 Build Tools with **Desktop development with C++** and the
   Windows 10/11 SDK. This workload supplies the linker, C++ runtime and SDK.
3. Install Node.js LTS, then run the following from the repository root in PowerShell:

```powershell
cd app\desktop-tauri
npm ci
```

Build the release executable without an installer:

```powershell
npm run build:portable
```

The main artifact is `target\release\probeX.exe`. Run it without arguments to open the
desktop workbench, or with a CLI subcommand for headless operation. When distributing the
portable build, keep any runtime files generated next to it; if `WebView2Loader.dll` or a
similar dependency is present, package it with the executable. Build the NSIS installer
with:

```powershell
npm run build
```

The installer is written under `target\release\bundle\nsis\`. The bundle configuration uses
a WebView2 bootstrapper when the runtime is absent, so the target machine needs access to
Microsoft's download service unless the Evergreen Runtime is installed offline in advance. If
`link.exe` cannot be found, reopen Visual Studio Developer PowerShell or verify that the C++
workload and Windows SDK are installed.

### Release checks

```bash
cargo fmt --all -- --check
cargo clippy --workspace --all-targets --locked
cargo test --workspace --locked

cd app/desktop-tauri
npm ci
npm test
```

Check both Linux and Windows artifacts and launch the desktop app on each target system before
publishing. Generate checksums for any distributed binaries:

```bash
sha256sum target/release/probeX
```

On PowerShell, use `Get-FileHash target\release\probeX.exe -Algorithm SHA256`.

### In-app update signing

The updater public key is embedded in `tauri.conf.json`, so release builds must receive the
matching private key through the GitHub Secret `TAURI_SIGNING_PRIVATE_KEY`:

```bash
gh secret set TAURI_SIGNING_PRIVATE_KEY < ~/.tauri/probex-updater.key
```

Back up the private key and keep it secret. Replacing it prevents already-published versions
from verifying future updates. A tag release now publishes the NSIS installer, AppImage,
their `.sig` files and `latest.json`. Windows, AppImage and `.deb` builds install updates in the app. The first build that
contains the updater must be installed manually once before later releases can update in place.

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

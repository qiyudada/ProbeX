# probeX Desktop App

Electron-based standalone `probeX` desktop application.

## Direction

This app is the main runtime for:

- local serial sessions on Windows and Linux
- session-oriented log capture
- AI analysis workspace
- external context import (logs/snippets/diagnostics)

The visual language intentionally stays editor-like:

- dark editor-first workspace
- narrow activity rail
- compact side panels
- terminal-centered layout
- restrained borders and muted surfaces

## Files

- `main.js`: Electron main process
- `app-server.js`: local HTTP/WebSocket API and Python CLI adapter
- `preload.js`: safe renderer bridge
- `index.html`: initial workbench layout
- `styles.css`: VS Code-inspired theme tokens and layout
- `renderer.js`: desktop workbench state and local API client

## Run

For Windows users running from a Samba mapped drive, read
`WINDOWS_RUNBOOK.md` first. Electron's `node_modules` contains platform-specific
binaries and should ideally live on a Windows-local path.

### Windows host with the module connected

Run this on the Windows machine that owns the `COMx` serial device:
```powershell
cd app\desktop
npm install
npm start
```

`node_modules` is platform-specific. If dependencies were installed on Linux,
run `npm install` again from Windows before starting the desktop app.

If Windows reports that `node_modules\electron\dist\electron.exe` is missing,
the workspace likely contains a Linux Electron install. Reinstall Electron on
Windows:

```powershell
cd app\desktop
npm run fix:electron
npm start
```

## Build A Portable Windows EXE

The first standalone shape is a portable Electron executable that bundles the
Python CLI as `resources\bin\win32-x64\probex.exe`.

Build it on Windows x64:

```powershell
cd C:\Dev\probex\app\desktop
npm run package:win
```

Run this from a full Windows-local copy of the repo, not from a copied
`app\desktop` folder alone. The PyInstaller step needs `pyproject.toml` and
the `src` package.

The output is written to:

```text
app\desktop\release\probeX-Desktop-0.1.0-x64.exe
```

The packaging flow does three things:

- builds the bundled CLI with PyInstaller
- installs Electron dependencies for the Windows host
- packages the desktop app as a portable exe with Electron Builder

For faster rebuilds after Python dependencies are already installed:

```powershell
powershell -ExecutionPolicy Bypass -File .\scripts\package-win.ps1 -SkipInstall
```

To build only the CLI that will be bundled:

```powershell
npm run build:cli
```

The desktop app resolves the CLI in this order:

- `PROBEX_CLI_PATH` environment variable
- packaged `resources\bin\<platform>-<arch>\probex.exe`
- development shim under `system-script\<platform>\`, such as `probex.cmd`

The local agent integration point is the app API, not the UI process. After the
desktop app starts, local tools can call:

- `GET /api/health`
- `GET /api/capabilities`
- `GET /api/serial/ports`
- `POST /api/serial/connect`
- `POST /api/serial/{sessionId}/send-text`
- `POST /api/serial/{sessionId}/send-hex`
- `POST /api/serial/{sessionId}/send-script`
- `POST /api/serial/{sessionId}/capture`
- `POST /api/serial/{sessionId}/disconnect`
- `POST /api/context/import`
- `POST /api/analysis/scan-log`
- `POST /api/analysis/build-prompt`
- `POST /api/analysis/open-in-app`

For Linux from repo root, you can also run `./system-script/linux/run-linux-app.sh`.

### Linux desktop

Run this only inside a graphical Linux session with X11 or Wayland:
```bash
cd app/desktop
npm install
npm run start:linux
```

`npm run start:linux` 行为说明：

- 检测到 `DISPLAY`/`WAYLAND_DISPLAY` 时，启动 Electron 桌面 UI
- 无图形会话（SSH-only）时，自动回退到本地 API 模式

Build a Linux AppImage package (including bundled CLI):

```bash
cd app/desktop
npm run package:linux
```

如果你已经准备好 Python 依赖并想加快构建，可跳过依赖安装：

```bash
npm run package:linux -- --skip-install
```

如果你只想重打 Electron 包（不先构建 CLI），可使用：

```bash
npm run dist:linux
```

### SSH-only Linux server

An SSH-only server has no desktop display, so Electron cannot open a window.
Use API-only backend mode for integration testing:
```bash
cd app/desktop
npm install
npm run start:linux
# or explicitly force API-only mode
npm run api
```

The app starts a local API on:

```text
http://127.0.0.1:38471
ws://127.0.0.1:38471/ws
```

The current standalone shell supports:

- health and capability checks
- serial port listing through the existing Python CLI
- serial connection through `probex bridge`
- text and HEX send
- external context intake through the app API
- AI prompt generation through `export-to-ai`

## Next Steps

1. Add DEB/RPM targets in addition to AppImage.
2. Replace the simple terminal viewport with xterm.js.
3. Add persistent session profiles and quick command files.
4. Context import stays out of the desktop UI: the extension pushes workspaces over `POST /api/context/*`, and the header's Focus Analysis reads the cached list back.

## UX Additions (NeuroTerm-style)



Recent UI upgrades added a keyboard-first, AI-terminal workflow:



- Left sidebar session management with **pin/favorite** support

- Main panel mixing **chat bubbles + command execution**

- Bottom **Output / Device / AI Trace** console tabs

- Collapsible console panel for focus mode

- Command Palette for quick actions



### Keyboard shortcuts



- `Ctrl/Cmd + K`: focus command input

- `Ctrl/Cmd + Enter`: send command

- `Ctrl/Cmd + L`: clear output log

- `Ctrl/Cmd + P`: open command palette

- `Alt + 1`: text mode

- `Alt + 2`: HEX mode

- `Alt + 3`: toggle console panel

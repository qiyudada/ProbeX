# probeX VS Code Extension

This extension wraps the Python `probex` CLI and exposes both serial-debug commands and remote protocol tools in the Command Palette.

Use `probeX: Open Webview Serial Terminal` for the MobaXterm-like serial console. It uses xterm.js inside a VS Code Webview plus the Python raw-byte bridge, so one terminal can handle Chinese IME input, Backspace, live Tab completion, Ctrl+C, Vim/full-screen ANSI programs, quick AT command buttons, and exporting the current terminal scrollback to the configured `logs` folder.

Use `probeX: Export Log to AI Plugin` to send the current Webview terminal scrollback, or a selected log file, to a detected AI assistant such as GitHub Copilot Chat, Claude Code, Continue, Cursor, or Codex. The extension builds a Markdown prompt with the log, detected failure signals, and workspace SDK paths, copies it to the clipboard, then opens the selected AI chat panel. If no supported AI plugin command is detected, it opens a generated prompt file under `sessions/` for manual copy.

## Development

```bash
cd app/vscode-extension
npm install
npm run compile
```

### 跨平台更新

使用跨平台 Node.js 脚本更新扩展：

```bash
# 扩展目录下
node scripts/update-plugin.mjs

# 或通过 npm
npm run update:local
```

### CLI 二进制构建

构建平台专属 CLI 二进制（已 gitignore，不入库）：

```bash
# Linux
npm run build:cli-bin -- --target linux-x64

# Windows
npm run build:cli-bin -- --target win32-x64

# macOS
npm run build:cli-bin -- --target darwin-x64
```

二进制将输出到 `bin/<platform>-<arch>/probex(.exe)`。

### 依赖

- Node.js 18+ 已安装
- 开发依赖：`npm install`
- TypeScript：`npm run compile` 编译，`npm run check` 类型检查

Open this folder in VS Code, press `F5`, then press `Ctrl+Shift+P` and run commands prefixed with `probeX:`.

For Webview terminal changes, update the installed extension as part of the default verification flow:

```bash
cd app/vscode-extension
npm run update:installed
```

Then run `Developer: Reload Window` and reopen `probeX: Open Webview Serial Terminal`. Existing Webview panels keep their old HTML until they are closed and reopened.

## Marketplace packaging

The extension can run without downloading the full Python source project when an `probex` CLI binary is bundled in the extension:

```text
app/vscode-extension/
  bin/
    win32-x64/probex.exe
    linux-x64/probex
    darwin-arm64/probex
```

Runtime CLI resolution order:

1. `probex.useInstalledCli=true`: run an installed `probex` command on non-Windows platforms.
2. Development/source fallback: run `python -m src.cli` from a workspace containing the `src` package.
3. Bundled Python source under `extension/python/` (copied in by `npm run sync:python` before packaging). This is the supported path on Windows, where `probex.exe` startup is blocked by policy.
4. Bundled CLI under `bin/<platform>-<arch>/` on non-Windows platforms.

On Windows, the extension never starts `probex.exe`. It prefers the workspace source, then the bundled Python source. Set `probex.pythonPath` if Python is not on PATH; Python and its dependencies (pyserial, etc.) must be available on the target machine.

For VS Code Marketplace builds, package the Python CLI with a tool such as PyInstaller and place the output binary under the matching `bin/<platform>-<arch>/` directory before running `npm run package:vsix`. The bundled Python source is synced automatically on every `package:vsix`.

On the current machine, build the bundled CLI and package a VSIX with:

```powershell
cd app/vscode-extension
npm run package:marketplace
```

To build only the CLI binary:

```powershell
cd app/vscode-extension
npm run build:cli-bin
```

For local extension updates, `npm run update:installed` also builds the current platform CLI before packaging so the installed extension can run outside this repository.

If a virtual environment is already activated, the build script uses it automatically. To choose a specific interpreter, pass a real path:

```powershell
powershell -ExecutionPolicy Bypass -File .\scripts\build-cli-bin.ps1 -Python E:\Tools\Python312\python.exe
```

PyInstaller cannot cross-compile, so build each platform binary on the matching OS/architecture.

## Iterating on Linux and installing on Windows

When you build on Linux but install the VSIX on Windows (where `probex.exe` is blocked), the extension runs from the bundled Python source — you do not need the bundled CLI binary at all:

```bash
./update-plugin.sh --no-install --skip-cli-bin
```

This bumps the patch version, syncs the Python source **and its third-party dependencies** (`serial`, `typer`, `rich`, `pyyaml`, and their pure-Python transitive deps) into the extension, packages the VSIX, and verifies the VSIX contains `extension/python/src/cli.py` and `extension/python/vendor/serial/__init__.py` — without building a (useless-for-Windows) Linux binary or requiring a `code` CLI on the build machine. Download the produced `.vsix` and install it on Windows.

The only remaining requirement on the Windows target is a Python interpreter on PATH (or `probex.pythonPath` set) — no `pip install` is needed for serial/AT/logging features. SSH uses the native OpenSSH client; the optional `paramiko` fallback (used only when no native `ssh` binary exists) is not bundled and would need `pip install paramiko`.

## Workspace layout

Everything the extension reads or writes lives under one workspace directory, so the project root stays free of runtime files:

```text
.probeX/
  commands/quick-at.md      quick AT commands
  knowledge/                your own additions to the knowledge corpus
    error-codes.md          optional, overrides the bundled error code reference
    skills/                 optional, overrides or extends the bundled SDK API docs
  logs/  sessions/  backups/  reports/
```

Only `commands/` and `knowledge/` are meant to be committed; the rest is generated. The corpus boundary is stable on purpose: `knowledge/`, `commands/` and the bundled corpus together are what `skill-search` covers today and what a local embedding index would cover later.

### Knowledge corpus layering

Generic reference material ships inside the extension and is read-only, so it upgrades with the extension and needs no setup:

| Layer | Location | Owner |
|---|---|---|
| Bundled corpus | `python/src/data/knowledge/` inside the extension | the extension, updated on upgrade |
| Workspace corpus | `.probeX/knowledge/` and `.probeX/commands/` | you, committed with the project |

Files are read workspace-first, and **a workspace file at the same relative path overrides the bundled one**. To add a few rows to the error code reference, copy `error-codes.md` into `.probeX/knowledge/` and edit your copy; every other file keeps tracking the extension. With nothing in `knowledge/`, error codes and SDK docs still work out of the box.

On activation the directories are created and files an older release left in the project root (`quick-at.md`, `error-codes.md`, `skills/`) or in the previous per-user directory are copied in. Migration only fills in missing destinations and never deletes the originals, so review and remove them when convenient.

## Important settings

- `probex.projectRoot`: project root used to locate the `.probeX` data directory; empty means auto-detect from the open folders.
- `probex.dataDir`: root directory for all tool data. Empty means `.probeX` in the project root, or `~/.probeX` when no project root is available. Everything lives under it: `commands/`, `knowledge/`, `logs/`, `sessions/`, `backups/`, `reports/`.
- `probex.pythonPath`: Python executable, default `python`.
- `probex.useInstalledCli`: use installed `probex` command instead of the bundled CLI or development source fallback on non-Windows platforms. Ignored on Windows because `probex.exe` startup is blocked by policy.
- `probex.defaultPort`: default remote Linux serial port.
- `probex.defaultBaudrate`: default baudrate.
- `probex.defaultQuickFile`: quick command file, default `quick-at.md`, stored under `<dataDir>/commands/`. Markdown files list commands as `- name=command` under `##` headings (plain one-command-per-line files still load; an older `quick-at.txt`, a project-root copy, or a copy in the previous per-user directory is migrated on first use). Missing files are created automatically from the built-in AT template; absolute paths are supported.
- `probex.defaultLogDir`: log directory, default `logs`, resolved under `<dataDir>` unless absolute.
- `probex.trackReportDir`: directory for saved Keyword Tracker Markdown reports; relative paths resolve under `<dataDir>/reports`. Empty prompts for a save location each time.
- `probex.webviewHighlightRules`: highlight rules stored in VS Code settings, applied on top of the built-in defaults.

## Webview Highlight Colors

The Webview terminal ships with default keyword coloring for `ERROR`, `FATAL`, `timeout` and login prompts. Add or override rules with `probeX: Edit Highlight Rules`, which opens `probex.webviewHighlightRules` in the settings editor.

Use `style` for the easiest setup:

- `danger`: red background for errors
- `warning`: amber text for warnings and timeouts
- `success`: green text for success states
- `info`: blue text for informational values
- `accent`: purple text for special markers
- `muted`: gray text for lower-priority markers

Use `foreground` and `background` when you want exact colors.

Example:

```json
"probex.webviewHighlightRules": [
  { "text": "ERROR", "style": "danger" },
  { "text": "timeout", "foreground": "#ffcc66", "bold": true },
  { "text": "FATAL", "foreground": "#ffffff", "background": "#cc3333" },
  { "text": "login:", "foreground": "#7eabe7", "caseSensitive": true, "wholeWord": false }
]
```

Notes:

- `text` is the keyword or fragment to match.
- `caseSensitive` controls whether the match respects letter case.
- `wholeWord` controls whether the match must be a full word.
- `bold` is optional and usually only needed with manual color overrides.

## First commands

1. `probeX: List Ports`
2. `probeX: Doctor Current Port`
3. `probeX: Open Webview Serial Terminal`
4. `probeX: Open Remote Tool`
5. `probeX: Export Log to AI Plugin`

## Open tools from Ctrl+Shift+P

You can now press `Ctrl+Shift+P` and directly run:

- `probeX: Open Remote Tool`
- `probeX: Open SSH Tool`
- `probeX: Open Telnet Tool`
- `probeX: Open RDP Tool`
- `probeX: Open FTP Tool`
- `probeX: Open SFTP Tool`

The extension will prompt for the target host, port, account, and operation, then open a VS Code terminal and run the matching `probex tool ...` command for you.

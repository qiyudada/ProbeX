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

### Color themes

Open **Settings → Appearance → Color Theme** to choose Red, Orange, Yellow,
Green, Blue, Indigo or Violet, or restore the original teal with Default.
The selection immediately updates workspace accents, buttons, navigation,
focus borders, glow effects and every terminal's cursor and selection.
Connected indicators in session lists, connection cards and the home view also
follow the theme. New app-generated terminal banners (`[session]`, `[connect]`
and the ready message) use the selected color; already-written terminal history
retains its original colors. Default preserves the original green/cyan notices.
The dark workspace stays readable; warning/error indicators, ANSI colors and
custom highlight rules keep their diagnostic meaning. Themes are saved in the
desktop profile, restored on restart, and included in configuration export/import.
Desktop startup reads the saved theme before creating the window and applies it
in the page head before styles load, avoiding a flash of the default teal while
the API loads. Terminal initialization uses the same startup theme.

### Terminal buffer

Settings → Terminal → Terminal Buffer defaults to 10,000 scrollback lines per
terminal (about 70 MB). The slider shows the exact line count and updates the
estimated memory budget as you drag; releasing it saves the setting and applies
it to all open terminals and future terminals. The range remains 1,000–200,000
lines, and existing saved values are preserved. Memory is an estimate based on
typical terminal widths, not a hard cap; actual usage varies with column count
and content. Export long logs to a file rather than retaining unlimited history.

### Recent session parameters

In the Sessions drawer, right-click a Recent entry and choose **Edit Parameters…**
to open the New Session form with that entry's saved connection parameters.
Review or change the values, then click **Connect**. Opening or cancelling the
form does not change history or connect automatically; a successful connection
is recorded using the usual recent-session rules. Passwords are not restored
from history and must be entered again if needed.

Home -> New Session -> SSH opens the terminal as soon as the session is created,
without waiting for session-list or recent-history refreshes. Login and password
prompts arriving before the terminal is ready are retained for that session.
The Host field accepts an IPv4 address (for example `10.77.90.118`), an IPv6
address, or a hostname; put the SSH port in the separate Port field.
Malformed addresses such as `10:77:90:118` and invalid ports are rejected without
starting SSH. The form stays open on creation errors so the values can be corrected.

After SSH authentication, Explorer automatically loads the connected target's
home directory, even if a different terminal was selected during login. On
systems supporting OpenSSH ControlMaster, browsing waits for its authenticated
socket instead of treating a login/password prompt as a completed connection.
Directory or SFTP authentication errors remain visible in Explorer.

**Follow terminal folder** is a toggle: while enabled, Explorer checks the
selected SSH terminal's actual working directory every 1.5 seconds and reloads
only when the directory or session changes. It does not infer paths from typed
commands, so Tab completion, spaces, underscores, `cd ..` and `cd -` are handled
by the remote shell itself. Reconnect existing sessions after updating to enable
tracking. This requires the default login shell and a Linux SSH server exposing
`/proc/<pid>/cwd`; unsupported targets show an error instead of reporting a fresh
SSH process's home directory. The button stays highlighted while following;
click it again to stop following before browsing other folders.

Terminal cells reserve extra vertical room for low glyphs such as underscores
and descenders; this does not change the characters sent to SSH or Tab completion.

### Log Monitor hit list

The sidebar hit list scrolls vertically through recent matches and horizontally
through complete log lines, including their line numbers, timestamps and group
labels. Clear All and Load Observe remain below the list, outside its scroll area.

### Highlight rules

Highlight Rule edits are saved automatically: text changes are applied immediately
and saved when the field loses focus; style, color and checkbox changes and rule
removal save immediately. Rules survive app restarts and saves from other settings,
even before the rule editor is opened. Removing all rules keeps custom highlighting
disabled across restarts; built-in defaults are used only for profiles without a
saved rule list.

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
4. Context import stays out of the desktop UI: the extension pushes workspaces over `POST /api/context/*`, and **Focus Analysis** in the header opens the analysis panel on the AI-trace view over that cached list.

## UX Additions (NeuroTerm-style)



Recent UI upgrades added a keyboard-first, AI-terminal workflow:



- Left sidebar session management with **pin/favorite** support

- Terminal line numbers follow each session's viewport size immediately, including
  the first layout after connecting; no Enter key or incoming data is required.

- Main panel mixing **chat bubbles + command execution**

- Bottom **Problems / Markers / Filter / Events / AI Trace** views

- Collapsible console panel for focus mode

- Command Palette for quick actions

### Analysis panel

Analysis is a panel docked to the bottom of the workspace, the way VS Code's
Problems and Terminal panels are — not a mode you switch into. The workspace
keeps showing whatever tab it is on (Home, Terminal, iPerf3, Explorer…) and the
panel takes a row underneath it, across the same width. Its views — Problems,
Markers, Filter, Events and AI Trace — stay one click away regardless of the tab
behind them.

- The rail's Analysis button opens and closes the panel; it lights its own dot
  (`is-dock-active`) and never claims the mode light, because the mode did not
  change. The header's **Show/Hide Analysis Panel** opens it too.
- Drag the thin track above the panel to resize it. The panel keeps at least
  150px of mode panel above it and refuses to shrink below 140px. Double-click
  the track — or press `Enter` while it has focus — to maximize/restore;
  `ArrowUp` / `ArrowDown` resize by 16px, or 48px with `Shift`. The arrows step
  from the height on screen, so the first press always moves a panel that a
  saved height had pinned to the window's ceiling, and the separator announces
  that height (plus the range this window allows) to a screen reader.
- Open state and height are saved with the profile (280px by default), so the
  panel comes back the size it was left. A height saved on a taller window is
  clamped to what the current one can spare rather than squeezing the tab above
  it away.
- The view tabs are a real tab strip: `←` / `→` move between Problems, Markers,
  Filter, Events and AI Trace (selecting as they go), `Home` / `End` jump to the
  ends, and only the selected tab is in the Tab order. Closing the panel with
  the caret inside hands it back to the rail's Analysis button rather than
  dropping it on the page.
- With the caret inside the panel, `Ctrl + F` puts it in the AI Trace console
  when that view is selected. On Problems, Markers, Filter and Events it focuses the view's search field;
  on the last manual scan it opens the terminal's find bar. Where the caret actually is
  decides: the panel merely being open does not take `Ctrl + F` away from a
  terminal.

#### Events

Events replaces the old mixed Output view. It records application activity
(connection state changes, capture/export results, monitoring and Auto Reply
notices, and application errors), not a duplicate of device output. Device's
separate text buffer and tab have been removed; the main terminal remains the
device-output view. The internal `output` tab ID is retained for existing
callers, and the old `device` ID redirects to Events.

- Entries include an ISO timestamp, Info / Warning / Error level, source and
  session ID. Session-state notifications include background sessions; other
  application notices use the session selected when the notice is recorded.
- Search, exact level and All sessions / Current session filters combine.
  `Esc` clears the event search. **Copy** and **Export** use the filtered entries,
  not selected terminal lines. Export uses the existing local log-export path
  and falls back to a browser download if saving fails.
- **Following / Paused** controls automatic scrolling only: new events continue
  to be collected while paused. **Clear** clears all retained events, regardless
  of filters, without clearing the terminal, analysis results or AI Trace.
- The log retains the latest 2,000 entries, with up to 1,000 characters per
  message. The counter reports filtered/retained counts and discarded older
  entries. Events are in-memory only and are not restored on restart.
- Raw device chunks are never added to Events. Sent command bodies, AI command
  bodies, device stderr, marked-line snippets and Auto Reply match patterns are
  omitted. Common credential fields, bearer tokens, URL credentials and private
  key blocks are redacted before storage, so filtering, copying and exporting use
  the same sanitized entries. Redaction is not a guarantee against arbitrary
  unlabeled secrets in third-party error messages; review logs before sharing.

#### Problems, Markers and Filter

- **Problems** automatically checks the active terminal's retained output for
  known failures (panic, OOM, watchdog, modem crash, etc.) and generic fatal,
  error, warning and timeout lines. Named failures take precedence over generic
  levels. Results are ordered by severity, with line numbers, source text and
  troubleshooting hints where available. Search and severity selectors combine.
- **Scan Log for Failures** still uses the existing API and selected log context.
  Its response opens **Problems > Last scan**, a separate snapshot with line
  numbers relative to the scanned text, not live terminal coordinates. The source
  selector switches back to **Live terminal**; live badges count live problems,
  not old scan events.
- **Markers** lists detected SPL / U-Boot / kernel / userspace stages alongside
  manual line marks and Log Monitor hits belonging to the current terminal.
  Search matches marker names, sources and log text; results stay in buffer order.
  Built-in boot detection does not require enabling Log Monitor.
- **Filter** is a read-only view over the same retained terminal output. Entering
  a nonempty query turns it on. All include words must match; `"quoted phrases"`
  stay together, while `-word`, `-"quoted phrase"` and `⊇word` exclude lines.
  **Aa** enables case sensitivity and **✱** treats each term as a regular
  expression. Invalid expressions show an explicit error. The **On/Off** button
  suspends filtering without deleting the query; `Esc` clears the focused search.
  Original terminal output, device data and exported logs are never filtered.
- Live rows use xterm anchors: click a problem, marker or filtered line to reveal
  it in the terminal. Wrapped output is one logical line and split writes update
  the same result. Trimmed lines disappear; expired anchors report that the line
  is unavailable rather than jumping to unrelated text. Session switches rebuild
  results from that session's buffer, and clearing the terminal clears live results.
- Counts cover all retained matches, but at most 200 rows are rendered: highest
  severity problems first, newest markers/filter matches last. Narrow the search
  to reach other matches. Queries and filter options are kept in memory only.
  All matching runs locally; these views do not send logs to an AI service.

Focused validation:

```bash
node --test tests/events.test.js tests/analysis-model.test.js tests/analysis-dock.test.js tests/renderer-boot.test.js tests/app-server.test.js
DISPLAY=:1 ELECTRON_RUN_AS_NODE= ./node_modules/electron/dist/electron --no-sandbox --disable-gpu scripts/verify-analysis-views.cjs
```

Use the display of your graphical session for the Electron check.

### Terminal markers

Log Monitor hits and manual line marks appear as colored blocks in a 10px rail on the
terminal's right edge, beside (not over) its scrollbar. Blocks align horizontally
with the actual visible terminal rows, using the terminal's rendered row height
and top padding. This is not a compressed whole-buffer overview. Offscreen blocks
reappear when their rows scroll into view; retained hits remain reachable through
the hit list. Amber blocks identify manual marks; other colors distinguish strings,
not failure severity. Manual marks share the gutter's xterm anchors and remain
visible when scrolling away and back while their lines are retained. Hover a block to
see its line and keyword; click it to jump to the matching log line.
Hits remain available when monitoring stops;
clearing the monitor removes them.

The status bar's **Markers** button toggles this rail, without opening Analysis
or stopping monitoring. Its count includes retained Log Monitor hits and manual
marks in the active terminal, not Scan events. Visibility is saved in the profile
and is on by default.
**Settings > Terminal > Terminal Display > Show terminal markers** controls the
same saved visibility: changes apply immediately and become the next launch's
default. The settings checkbox and status-bar capsule stay in sync.

### Log Monitor

Enter one string and click **+ Add**. Each addition creates a single monitored
string with its own automatically assigned color; no group name or color
selection is required. Add `ERROR`, `panic`, and `CONNECT` separately to give
each its own color. Commas are literal characters, not separators.
Regex mode treats the input as one expression; the Case option makes matching
case-sensitive. Existing multi-string groups migrate into individual strings
with distinct colors.

Adding a string starts monitoring new output from the active session. Matching
runs after the terminal applies each write and reads the displayed logical line,
including wrapped rows, rather than counting transport packets. Split keywords
and unfinished lines are supported; no newline is required for a hit to appear.
Text highlighting may buffer a partial write for up to 60ms. Writes are applied
in order before their positions are resolved. Output from inactive sessions is
not included.

Every hit has a terminal row anchor shared by the aligned rail and its persistent
full-line background. Clicking a marker centers the matching line and increases
its background emphasis. If multiple strings match, the rail displays each
color in a separate segment on that row; the first configured matching string
supplies the row background. The hit list shows all matching strings and colors.
These backgrounds do not modify device output or exported log text.

String IDs, case/regex options and colors are saved in the profile.
Removing a string does not recolor the others; colors can be edited in the
list. Starting monitoring after
launch is explicit (add a string or press Play); restored strings do not scan old
output automatically. Stopping retains hits and backgrounds; Clear All removes
hits and backgrounds without deleting strings. Trimmed rows lose their markers
and backgrounds instead of pointing to unrelated text. Event retention is
bounded by the existing 2,000-hit limit; discarded hits release their decorations.

### Auto Reply

Auto Reply watches for prompts the device prints — a boot banner that stops at "Hit any key to stop", a `login:` prompt, a `[Y/n]` confirmation — and offers the configured reply. Configure rules in **Settings → Terminal → Auto Reply**, or click **Manage Rules in Settings** in the sidebar. Each rule has **When output contains** (plain text, or a regex with **Regex** ticked), **Send text**, **Press Enter**, **Delay** in ms, and an **Auto send** tick. With Press Enter checked, the text is submitted; leaving Send text empty presses Enter only. Untick it to send text without submitting. Escapes still work: `\n` / `\r` send Enter, `\t` sends Tab, and `\\` sends a backslash. Edit, enable/disable, or remove individual rules in the list. Changes are saved immediately.

Nothing is typed for you by default. When a rule matches, the terminal shows what it would send beside the prompt and waits:

```
login:  [auto reply]----> root
```

**Enter** sends it, **Esc** dismisses it, and any other key dismisses the hint and goes to the device as typed — the rule does not fire. The keys are not spelled out on the prompt line itself; the Auto Reply block in the sidebar and in Settings name them beside the matched pattern. Tick **Auto send** on a rule to have that one type its response as soon as it matches, with no prompt; this is opt-in per rule, and rules restored from an older profile come back waiting for Enter. A hint belongs to the prompt it was drawn beside: device output that ends the line, switching sessions, turning the switch off, or changing rules dismisses it unsent.

For a custom boot login, add `login:` → your username with **Press Enter**, then `Password:` → your password with **Press Enter**. For example, `root` and `admin` are user-entered values, not built-in credentials. Matching is case-insensitive unless **Case sensitive** is checked. **Load Defaults** replaces the list with common prompt presets; the two password presets load disabled with an empty response and must be edited with your own password before use.

Rules and the master **Enable globally** switch are persisted with the profile. **Enable Auto Reply globally** controls the same switch as the sidebar and app menu. It is off by default; enabling it takes effect immediately on the active session and stays enabled across session changes, disconnects, and app restarts. You can enable it before adding rules; **On - waiting for rules** means no enabled rule has anything to send. Removing all rules does not turn off the global preference. Only the active session is watched, not background sessions. A reply waiting out its delay is dropped if the switch goes off, the session disconnects, the active terminal changes, or rules are changed — a rule matched on one device never lands on the next, even if you switch back. Partial prompts and echo suppression are also reset when streams change. Unfinished lines are matched as well as complete ones, because a login prompt prints and then waits; a prompt split across two reads fires once, and the device's echo of a response is not answered (`root` → `root` would otherwise answer itself forever).

Responses, including passwords, are stored as plain text in the local profile and included in configuration exports. The rule editor and the terminal hint both display them, so avoid sharing screenshots or exported profiles containing credentials. A hint is drawn only on the terminal and never enters the transcript, so exports and copies of the session do not gain the response; Auto Reply's own log messages record only the pattern and byte count. A device may still echo text it receives. There is no new keyboard shortcut — on Linux every bare `Ctrl+<letter>` inside the terminal belongs to the device — so use **Terminal → Toggle Auto Reply** in the app menu or the command palette.



### Keyboard shortcuts

A key pressed with focus inside a terminal belongs to the **device** first. `Ctrl+F` is `0x06`, `Ctrl+L` is `0x0c`, `Ctrl+M` is carriage return, `Ctrl+W` is delete-word in every readline, `Ctrl+Q` is XON flow control — a modem is exactly where those are typed, so the app cannot take them for itself.

The app's own shortcuts therefore carry `Shift` while focus is in the terminal. Outside it — the editor, settings, the AI input — the bare form still works, so the habit learned in the terminal is not punished elsewhere.

With focus in the terminal:

- `Ctrl + Shift + F`: find in the terminal (whole scrollback; `Enter` / `Shift + Enter` step, `Esc` closes)

- `Ctrl + Shift + P`: command palette

- `Ctrl + Shift + G`: go to line

- `Ctrl + Shift + L`: clear the terminal

- `Ctrl + Shift + K`: reveal the AT composer and focus the command input

- `Ctrl + Shift + S`: scan the log for failures

- `Ctrl + Shift + M`: toggle the log monitor

- `Ctrl + Shift + 1` / `2` / `3`: terminal / toggle the analysis panel / settings

Anywhere in the app:

- `Ctrl/Cmd + Enter`: send the command

- `Ctrl/Cmd + C`: copy the selection; with nothing selected it is `0x03`, the device's own interrupt

- `Ctrl/Cmd + Shift + C`: always copy

- `Ctrl/Cmd + Shift + X`: copy and drop the highlight (there is no cutting text out of a scrollback)

- `Ctrl/Cmd + Shift + V`, or `Shift + Insert`: paste

- `Ctrl/Cmd + Shift + A`: select the whole buffer

- `Ctrl/Cmd + 0` / `=` / `-`: terminal font size

On Windows and macOS the terminal keeps the bare `Ctrl` / `Cmd` form — the `Shift` rule is Linux-only, where `Ctrl+<letter>` is a control byte. The find bar reports the same row numbers as the gutter (`3/17 · L1204`), so a match and a `Ctrl + Shift + G` jump land identically.

The menus follow the same rule: Quit is `Ctrl+Shift+Q`, Close is `Ctrl+Shift+W`, and Electron's default bindings for those keys are replaced at startup. See `app-menu.js` for why — including the one accelerator that appears in no template.

## Agent CLI (embedded terminal)

The rail's **Agent CLI** mode (also a card on Home) runs a real `claude` or
`codex` process in a PTY and shows its bytes in an xterm. This is deliberately
not a chat window: probeX parses nothing, so whichever the CLI draws — spinners,
diffs, permission prompts, slash commands — is exactly what you see. A CLI
update cannot break the page the way a stream-format parser would.

- **Start** launches the CLI for the active serial session, with the same routed
  MCP config the headless agent uses: the CLI reaches the device only through
  `serial_send` / `serial_capture` / `log_grep` / `skill_search`, and dangerous
  commands still raise probeX's approval card.
- Typing goes straight to the CLI. The panel resizes the PTY as you resize the
  window, so full-screen TUIs reflow correctly.
- **Stop** kills the process and revokes its MCP token. Closing or removing the
  session it drives does the same; nothing survives the session.
- Several terminals can run at once (up to 8); the tab strip appears from the
  second one. Each is keyed by `terminalId` and listed by `GET
  /api/agent-terminals`, so a renderer reload reattaches to a conversation that
  is still running.
- The typed text is not mirrored into the probeX log; the CLI's own transcript
  is the record. Agents still appear in the terminal as `[ai]` lines for every
  `serial_send` they make, because those go through the app API.

The headless **probeX Assistant** panel (right-hand pane) remains for one-shot
questions and for the `AI 操作` drive mode. The two paths are independent; a
session is held by at most one of them at a time.

## Local AI Models

The desktop Assistant can use models served by [Ollama](https://ollama.com/). Install and start Ollama separately, then open **Settings → AI & MCP → Local Models · Ollama** to check the local endpoint, download a model (for example, `qwen2.5:7b`), and choose the model used by the Assistant. Model weights are stored and managed by Ollama, not inside the probeX installer.

Enable **Use selected local model as Assistant default** to select Ollama automatically when that model is available. Otherwise, choose **Ollama · Local** from the Assistant's provider selector when needed. The local provider sends the assembled question and enabled session context only to the configured loopback endpoint; local models currently provide analysis and command suggestions, not direct serial-port control. SDK source files are not automatically read by this local-model path.

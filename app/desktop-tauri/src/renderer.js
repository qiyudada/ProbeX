const apiBaseUrl = window.probexDesktop?.apiBaseUrl || 'http://127.0.0.1:38471';
const wsUrl = window.probexDesktop?.wsUrl || 'ws://127.0.0.1:38471/ws';
const apiToken = window.probexDesktop?.apiToken || '';
// Every call to the local API carries the token; the server rejects anything
// that does not, because these routes drive real hardware.
function authHeaders(extra) {
  return apiToken
    ? { ...(extra || {}), 'x-probex-token': apiToken }
    : { ...(extra || {}) };
}
// ── Keyword tracker constants (mirrors the VS Code extension) ──────────
const MIN_TRACK_WINDOW_SIZE = 1;
const MAX_TRACK_WINDOW_SIZE = 500;
const DEFAULT_TRACK_WINDOW_SIZE = 10;

// Terminal history budget, mirroring `probex.webviewScrollback`.
const MIN_SCROLLBACK = 1000;
const MAX_SCROLLBACK = 200000;
const DEFAULT_SCROLLBACK = 10000;
// Approximate budget at typical terminal widths, not a hard memory limit.
const SCROLLBACK_MB_PER_LINE = 0.007;

// Terminal font size, mirroring `probex.webviewFontSize`. The desktop app has no
// host editor to inherit from, so unlike the extension the size is absolute and
// 12 — the value the constructor used to hardcode — stays the default.
const MIN_TERMINAL_FONT_SIZE = 8;
const MAX_TERMINAL_FONT_SIZE = 32;
const DEFAULT_TERMINAL_FONT_SIZE = 12;
const TERMINAL_FONT_SIZE_STEP = 1;

// What an SSH session starts when its command field is left blank: a login
// shell. app-server.js resolves the same fallback, and there is no way to share
// a constant across the renderer/server split, so the string is duplicated
// deliberately. It marks "the user gave no command", which is why the session
// lists hide it instead of echoing it back as if it were a typed command.
const SSH_LOGIN_SHELL_COMMAND = 'exec "${SHELL:-/bin/sh}" -l';

// The Analysis dock's height, mirroring `analysisPanelHeight` in the profile.
// The server clamps to the same range; the renderer clamps again against the
// window's current height when it lays the panel out.
const MIN_ANALYSIS_DOCK_HEIGHT = 140;
const MAX_ANALYSIS_DOCK_HEIGHT = 900;
const DEFAULT_ANALYSIS_DOCK_HEIGHT = 280;
const ANALYSIS_DOCK_SNAP_CLOSE_HEIGHT = 130;
// What the dock may never take from the workspace's grid area: the mode header
// (30px) and the grab track (5px) are fixed, the three row gaps are 4px each,
// and the panel above keeps at least 150px. The CSS mirrors this number as
// --analysis-dock-reserve on .workspace, so the track's own max and this
// ceiling cannot disagree -- when they did (CSS said 150, this said 197) a
// remembered height that only CSS capped would eat into the mode panel's 150px
// and a zero-distance drag would then snap the dock down to the JS ceiling.
const ANALYSIS_DOCK_RESERVED_HEIGHT = 30 + 5 + 4 * 3 + 150;
// The dock views that do NOT put text in #analysis-console: Problems, Markers
// and Filter replace the <pre> with a rendered detail view and .hidden it, so
// anything that wants to put the caret in the console -- Ctrl+F, above all --
// has to ask first: focus() on a display:none element does nothing, and the key
// would be spent for nought. renderConsole reads the same list, so the two
// cannot disagree about which tab shows what. Declared up here with the other
// dock constants because the shortcut handler runs before the render section is
// evaluated.
const DETAIL_CONSOLE_TABS = ['problems', 'markers', 'filter', 'scan', 'monitor'];

// ── Keyboard shortcuts ────────────────────────────────────────────────
//
// Two measured facts shape everything below, both taken on Linux against the
// real app with sendRawData replaced by a probe:
//
//   1. xterm turns Ctrl+<letter> into a control byte and hands it to onData
//      before any document-level handler runs. Ctrl+F is 0x06, Ctrl+L 0x0c,
//      Ctrl+P 0x10, Ctrl+M 0x0d, Ctrl+R 0x12, Ctrl+3 0x1b (ESC). So an app
//      shortcut sitting on a bare Ctrl+<key> both fires *and* puts that byte on
//      the serial wire -- which is what Ctrl+F did: it never opened anything and
//      reliably fed a 0x06 to the device.
//   2. The document handler runs on the bubble phase, which is already too late
//      to stop (1): xterm handled the key on its own helper textarea. The only
//      place to drop the byte is attachCustomKeyEventHandler, ahead of xterm's
//      translation.
//
// So the table below answers both questions at once -- "what does this combo
// do?" and "may xterm send it?" -- and the two answers cannot drift apart.
const APP_PLATFORM = window.probexDesktop?.platform || 'linux';
// On Linux every unshifted Ctrl+<letter> belongs to the device, so an app
// shortcut that would otherwise be bare has to carry Shift while the terminal
// has focus. Windows keeps the bare Ctrl spellings.
const TERMINAL_SHORTCUTS_NEED_SHIFT = APP_PLATFORM === 'linux';

// `shift` is one of three things:
//   'always' — carries Shift everywhere, in both contexts (Ctrl+Shift+S scan,
//              Ctrl+Shift+M monitor). Matched first and strictly, so Ctrl+Shift+S
//              is never read as "Ctrl+S, save the editor".
//   'any'    — sits on a modified non-letter key, where the control-byte problem
//              does not apply (Ctrl+Enter sends the command). Shift is ignored.
//   absent   — the platform rule decides: Shift required inside the terminal on
//              Linux, either spelling accepted outside it.
const APP_SHORTCUTS = [
  { id: 'scan', keys: ['s'], shift: 'always' },
  { id: 'monitor', keys: ['m'], shift: 'always' },
  { id: 'send-command', keys: ['enter'], shift: 'any' },
  { id: 'find', keys: ['f'] },
  { id: 'palette', keys: ['p'] },
  { id: 'clear', keys: ['l'] },
  { id: 'focus-input', keys: ['k'] },
  { id: 'go-to-line', keys: ['g'] },
  { id: 'save', keys: ['s'] },
  { id: 'tab-terminal', keys: ['1'] },
  { id: 'tab-analysis', keys: ['2'] },
  { id: 'settings', keys: ['3'] },
];

/**
 * The app's shortcut for this key event, or null to leave the key alone.
 *
 * Pure -- no DOM and no state -- so the whole platform x focus x combo table can
 * be pinned by a test. `inTerminal` is the one piece of context the caller
 * supplies, because the same combo means different things depending on where
 * focus sits.
 */
function resolveAppShortcut(event, { inTerminal } = {}) {
  if (!event || event.altKey) { return null; }
  if (!(event.ctrlKey || event.metaKey)) { return null; }
  const key = String(event.key || '').toLowerCase();
  if (!key) { return null; }
  const shifted = Boolean(event.shiftKey);
  const forKey = APP_SHORTCUTS.filter((item) => item.keys.includes(key));

  const alwaysShift = forKey.find((item) => item.shift === 'always');
  if (alwaysShift && shifted) { return { id: alwaysShift.id }; }

  const anyShift = forKey.find((item) => item.shift === 'any');
  if (anyShift) { return { id: anyShift.id }; }

  const plain = forKey.find((item) => !item.shift);
  if (!plain) { return null; }
  // Inside the terminal the platform decides whether Shift is required. Outside
  // it both spellings are accepted, so a user who learned Ctrl+Shift+F in the
  // terminal is not stranded the moment focus moves to a settings field.
  if (inTerminal && shifted !== TERMINAL_SHORTCUTS_NEED_SHIFT) { return null; }
  return { id: plain.id };
}

/**
 * The clipboard half of the same problem, kept separate because its answer
 * depends on the selection rather than on focus.
 *
 * Ctrl+C is the interesting one: with a selection it copies, so the 0x03 never
 * reaches a device that would read it as an interrupt; with no selection it
 * stays the device's key. Ctrl+Shift+C is the always-copy path and needs no
 * selection check at all.
 */
function resolveTerminalClipboardAction(event, { hasSelection } = {}) {
  if (!event || event.altKey) { return null; }
  const key = String(event.key || '').toLowerCase();

  // Shift+Insert is the traditional terminal paste and carries no Ctrl at all.
  if (key === 'insert') {
    return event.shiftKey && !event.ctrlKey && !event.metaKey ? { id: 'paste' } : null;
  }
  if (!(event.ctrlKey || event.metaKey)) { return null; }

  const shifted = Boolean(event.shiftKey);
  if (key === 'c') {
    if (shifted) { return { id: 'copy' }; }
    return hasSelection ? { id: 'copy' } : null;
  }
  // Every other clipboard action needs Shift on Linux, so bare Ctrl+X / V / A
  // stay with the device.
  if (TERMINAL_SHORTCUTS_NEED_SHIFT && !shifted) { return null; }
  if (key === 'x') { return { id: 'cut' }; }
  if (key === 'v') { return { id: 'paste' }; }
  if (key === 'a') { return { id: 'select-all' }; }
  return null;
}

/**
 * True when the app is going to handle this combo, which is the hook's cue to
 * stop xterm from translating it into a control byte. The zoom keys are part of
 * the same answer, so the hook asks one question rather than three.
 */
function keyBelongsToApp(event, { hasSelection, inTerminal = true } = {}) {
  if (resolveTerminalZoomAction(event)) { return true; }
  if (resolveTerminalClipboardAction(event, { hasSelection })) { return true; }
  return Boolean(resolveAppShortcut(event, { inTerminal }));
}

/**
 * How a shortcut is spelled in the command palette.
 *
 * The terminal spelling, because that is where these commands are almost always
 * invoked from -- and on Linux it is also the only one that does not put a
 * control byte on the wire. The unshifted form still works everywhere outside
 * the terminal, it is just not what the list advertises.
 */
// The top-bar hint comes from the same function the key handling uses, so the
// advertised shortcut and its behaviour cannot drift apart.
function syncShortcutHints() {
  const label = terminalShortcutLabel('P');
  if (els.openPaletteBtn) {
    els.openPaletteBtn.title = `Command Palette (${label})`;
  }
  // The title-bar box shows the key beside its label. It is static markup, so
  // the spelling is written here from the resolver's own label.
  if (els.paletteKeyHint) {
    els.paletteKeyHint.textContent = label;
  }
}

function terminalShortcutLabel(key) {
  const base = APP_PLATFORM === 'darwin' ? 'Cmd' : 'Ctrl';
  // Derived from the same flag the resolver uses, so the label cannot drift from
  // the key that actually fires.
  return TERMINAL_SHORTCUTS_NEED_SHIFT ? `${base}+Shift+${key}` : `${base}+${key}`;
}

/**
 * Is this event coming from inside a terminal? Every xterm slot in the app --
 * the boot terminal and each session's -- is mounted in els.xtermHost, so one
 * containment test covers all of them.
 */
function terminalHasFocus(event) {
  const target = event?.target;
  return target instanceof Node && Boolean(els.xtermHost?.contains(target));
}

/**
 * Runs the shortcut, returning whether it actually did anything. `false` is a
 * real answer, not a failure: Ctrl+S only means "save" while the external editor
 * is open, and when it is not, the S has to stay available to a device.
 */
function runAppShortcut(id) {
  switch (id) {
    case 'find':
      // Only divert terminal find when the caret is actually inside the dock.
      if (analysisDockHasFocus() && state.activeConsoleTab === 'output') {
        els.eventsSearch?.focus();
        els.eventsSearch?.select();
        return true;
      }
      if (analysisDockHasFocus() && ['problems', 'markers', 'filter'].includes(state.activeConsoleTab)) {
        const input = state.activeConsoleTab === 'filter' ? els.analysisFilterInput : els.analysisSearchInput;
        input?.focus();
        input?.select();
        return true;
      }
      if (analysisDockHasFocus() && analysisConsoleShowsText()) {
        els.analysisConsole?.focus();
        return true;
      }
      if (editorLogViewerActive()) {
        focusEditorLogInput(els.editorLogSearch);
        return true;
      }
      openFindBar();
      return true;
    case 'palette':
      openCommandPalette();
      return true;
    case 'clear':
      clearTerminals();
      return true;
    case 'focus-input':
      // The command input lives in the AT composer dock, which is off by
      // default -- and focus() on a display:none element is a silent no-op, so
      // this used to leave focus on <body>: the shortcut blurred whatever had
      // the caret and put it nowhere. Reveal the dock first, which is the same
      // door the toolbar's AT button and the palette's "Toggle AT Panel" use.
      // Deliberately not persisted: the dock's visibility is the user's setting,
      // and this key is about where the caret goes.
      if (!state.atPanelVisible) { setAtPanelVisible(true); }
      els.terminalInput?.focus();
      els.terminalInput?.select();
      return true;
    case 'go-to-line':
      if (editorLogViewerActive()) {
        focusEditorLogInput(els.editorLogGoto);
        return true;
      }
      openLineJumpBar(0);
      return true;
    case 'save':
      if (!state.editor.open || state.editor.local) { return false; }
      void saveEditorFile();
      return true;
    case 'send-command':
      void sendCommand();
      return true;
    case 'scan':
      void scanCurrentLog();
      return true;
    case 'monitor':
      logMonitorToggle();
      return true;
    case 'tab-terminal':
      setActiveTab('terminal');
      return true;
    case 'tab-analysis':
      // A panel toggle, matching the rail button and the app menu item: the
      // workspace behind it keeps whichever mode it is showing.
      toggleAnalysisDock();
      return true;
    case 'settings':
      openSettingsModal();
      return true;
    default:
      return false;
  }
}

function runTerminalClipboardAction(id) {
  switch (id) {
    case 'copy': copyTerminalSelection(); return true;
    case 'cut': cutTerminalSelection(); return true;
    case 'select-all': selectActiveTerminal(); return true;
    case 'paste': pasteClipboardToTerminal(); return true;
    default: return false;
  }
}

// The terminal the user is looking at. The copy path used to read `xterm`
// directly, which is the terminal the app booted with: once a session is
// connected that element is hidden behind the session's own slot, so the
// shortcut copied whatever stale selection it still held instead of what was
// highlighted on screen.
function activeTerminalForClipboard() {
  return activeTerminalForJump();
}

function activeTerminalHasSelection() {
  const term = activeTerminalForClipboard();
  return Boolean(term && typeof term.hasSelection === 'function' && term.hasSelection());
}

// `navigator.clipboard` is the real path; execCommand stays behind it because a
// synthesized key event is not always treated as a user gesture.
function writeClipboardText(text) {
  const value = String(text ?? '');
  if (!value) { return; }
  if (navigator.clipboard && navigator.clipboard.writeText) {
    navigator.clipboard.writeText(value).catch(() => copyTextFallback(value));
    return;
  }
  copyTextFallback(value);
}

function copyTextFallback(text) {
  const scratch = document.createElement('textarea');
  scratch.value = text;
  scratch.setAttribute('readonly', 'readonly');
  scratch.style.position = 'fixed';
  scratch.style.left = '-9999px';
  document.body.appendChild(scratch);
  scratch.select();
  try { document.execCommand('copy'); } catch (_) { /* nothing left to try */ }
  scratch.remove();
}

function copyTerminalSelection() {
  const term = activeTerminalForClipboard();
  const selected = term && typeof term.getSelection === 'function' ? term.getSelection() : '';
  const text = selected || window.getSelection().toString();
  if (!text) { return false; }
  writeClipboardText(text);
  appendTerminal(`[app] copied selection to clipboard (${text.length.toLocaleString()} chars).`);
  return true;
}

// There is no such thing as cutting text out of a terminal — the scrollback is a
// record of what the device already sent. Cutting therefore copies and then
// drops the highlight, so the key does the half of "cut" that is meaningful here
// rather than nothing at all.
function cutTerminalSelection() {
  const term = activeTerminalForClipboard();
  const selected = term && typeof term.getSelection === 'function' ? term.getSelection() : '';
  if (!selected) { return false; }
  writeClipboardText(selected);
  if (typeof term.clearSelection === 'function') { term.clearSelection(); }
  appendTerminal(`[app] cut selection to clipboard (${selected.length.toLocaleString()} chars).`);
  return true;
}

function selectActiveTerminal() {
  const term = activeTerminalForClipboard();
  if (!term || typeof term.selectAll !== 'function') { return false; }
  term.selectAll();
  return true;
}

function pasteClipboardToTerminal() {
  if (!navigator.clipboard || !navigator.clipboard.readText) { return false; }
  navigator.clipboard.readText().then((text) => {
    if (!text) { return; }
    if (resolveActiveSessionId()) {
      // Like typing, a paste over a pending Auto Reply hint is the user taking
      // over; left armed, the next Enter would send the rule's response instead.
      autoReplyDismissPending();
      void sendRawData(text);
      return;
    }
    // Nothing connected yet: the paste belongs in the command input, which is
    // the only place a user could have meant it.
    const input = els.terminalInput;
    if (!input) { return; }
    input.focus();
    const start = input.selectionStart;
    const end = input.selectionEnd;
    input.value = input.value.slice(0, start) + text + input.value.slice(end);
    const caret = start + text.length;
    input.setSelectionRange(caret, caret);
  }).catch(() => { /* clipboard read refused — silent, as it was before */ });
  return true;
}

// Sidebar drag limits. The floor is not cosmetic: a session row carries three
// fixed-width icon buttons (open / retry / remove) plus a status dot, and only
// its name is allowed to give. A sidebar narrower than the floor clips those
// buttons off the right edge instead of reflowing the row, so the floor is what
// keeps them reachable. See resolveSidebarWidth().
const MIN_SIDEBAR_W = 180;
const MAX_SIDEBAR_W = 480;
const SIDEBAR_SNAP_CLOSE_W = 130; // dragged to or below this, the sidebar collapses
const SIDEBAR_SNAP_OPEN_DELTA = 24; // drag right this far to reopen a collapsed sidebar

// Assistant panel drag limits. The floor fits the header (title, tool picker,
// MCP, collapse) on one line; the workspace keeps at least
// MIN_WORKSPACE_BESIDE_AI_PANEL so widening the panel never buries the terminal.
const MIN_AI_PANEL_W = 260;
const MAX_AI_PANEL_W = 900;
const MIN_WORKSPACE_BESIDE_AI_PANEL = 320;
const AI_PANEL_SNAP_CLOSE_W = 160; // dragged to or below this, the panel collapses
const AI_PANEL_KEY_STEP = 16;
const AI_PANEL_WIDTH_STORAGE_KEY = 'probex.aiPanelWidth';

const APP_THEME_COLORS = window.probexTheme.colors;

/**
 * Resolves an assistant-panel drag into the layout it should produce:
 * `{ collapsed: true }`, or `{ collapsed: false, width }` with a width in
 * [MIN_AI_PANEL_W, ceiling].
 *
 * The handle sits on the panel's LEFT edge, so moving the pointer left
 * (negative `delta`) widens the panel. Like the sidebar there are two
 * thresholds: the width stops at the floor, and the panel folds once the
 * pointer travels on past AI_PANEL_SNAP_CLOSE_W. `maxWidth` is what the layout
 * can spare right now; it never lowers the ceiling below the floor.
 */
function resolveAiPanelWidth({ delta, fromWidth, maxWidth = MAX_AI_PANEL_W }) {
  const raw = fromWidth - delta;
  if (raw <= AI_PANEL_SNAP_CLOSE_W) { return { collapsed: true }; }
  const ceiling = Math.max(MIN_AI_PANEL_W, Math.min(MAX_AI_PANEL_W, maxWidth));
  return {
    collapsed: false,
    width: Math.round(Math.min(ceiling, Math.max(MIN_AI_PANEL_W, raw))),
  };
}

// The xterm palette, shared by every terminal instance (main panel, per-session
// slots). One literal because three copies of a 16-colour theme is three places
// for a colour to drift; spread it into the constructor so no two terminals ever
// share the object.
const XTERM_THEME = {
  background: '#080c0f',
  foreground: '#dce8f6',
  cursor: '#00d6b2',
  black: '#0d141a',
  red: '#ef5f71',
  green: '#2bd995',
  yellow: '#e2ab2f',
  blue: '#00a7e6',
  magenta: '#8b6cff',
  cyan: '#00d6b2',
  white: '#e6edf7',
  brightBlack: '#536071',
  brightRed: '#ff8c9a',
  brightGreen: '#8ef2c6',
  brightYellow: '#ffd985',
  brightBlue: '#74d8ff',
  brightMagenta: '#b8a4ff',
  brightCyan: '#8df7e5',
  brightWhite: '#ffffff',
};

// The sidebar accordion's membership, in DOM order. Declared up here with the
// other boot-time constants for the same reason: boot() reads it via
// setBlockExpanded() before the rest of this file is evaluated. A block missing
// from this list is invisible to the accordion — it can neither be expanded nor
// collapsed — so it is also what the membership test in renderer-boot.test.js
// compares against the markup.
const SIDEBAR_BLOCK_IDS = [
  'sidebar-explorer',
  'sidebar-session-ctrl',
  'sidebar-quick',
  'sidebar-log-monitor',
  'sidebar-auto-reply',
];
// The rail button that owns a sidebar block instead of the main area. The other
// rail buttons are main-area modes and light `is-active`; this one lights the
// `is-sidebar-active` dot and must not claim the mode light (see
// bindActivityRail).
const RAIL_SIDEBAR_BLOCK = {
  explorer: 'sidebar-explorer',
};

// The rail buttons that set their own light. Explorer lights the
// `is-sidebar-active` dot from setBlockExpanded, Sessions lights (or unlights,
// back to the main-area mode) with its drawer, and Analysis lights the
// `is-dock-active` dot from applyAnalysisDockChrome -- so bindActivityRail must
// not re-apply "you are the current mode" over the top of them. Without
// Analysis in here, clicking it would both toggle the dock and switch the
// workspace to a mode that no longer exists.
const RAIL_SELF_LIT_ACTIONS = new Set(['sessions', 'analysis', 'tools'].concat(Object.keys(RAIL_SIDEBAR_BLOCK)));

// The workspace modes listed on the Tools page rather than on the rail. While
// one of them is on screen the rail's Tools button carries the mode light.
const TOOL_RAIL_ACTIONS = new Set(['iperf', 'sms-pdu', 'file-xfer', 'usb-tree']);

// Which tool the Tools rail button should reopen. Keeping this in local storage
// makes "last tool" survive an app restart without widening the server profile
// contract for a value that only the desktop shell uses.
const LAST_TOOL_STORAGE_KEY = 'probex.tools.last';

function normalizeToolTab(value) {
  const tab = String(value || '');
  return TOOL_RAIL_ACTIONS.has(tab) ? tab : '';
}

function readLastToolTab() {
  try {
    return normalizeToolTab(window.localStorage?.getItem(LAST_TOOL_STORAGE_KEY));
  } catch {
    return '';
  }
}

function rememberLastTool(tab) {
  const next = normalizeToolTab(tab);
  if (!next) return;
  state.lastTool = next;
  try {
    window.localStorage?.setItem(LAST_TOOL_STORAGE_KEY, next);
  } catch {
    // Storage can be unavailable in hardened webviews; the in-memory value
    // still makes the rail work for the rest of this run.
  }
}

// The application menu's fixed order and live state. Declared here, not beside
// the menu functions further down, because bindUi() runs synchronously from
// boot() before the rest of this file is evaluated -- and the menu's event
// listeners are registered during that pass.
const APP_MENU_NAMES = ['file', 'edit', 'view', 'terminal', 'navigate', 'help'];

const appMenu = {
  open: '',
  anchor: null,
  items: [],
  // The editable element that held focus before the menu took it, and the
  // element to hand focus back to when the menu closes. Opening a menu moves
  // focus to the trigger, so `document.activeElement` at click time is the menu
  // button -- never the field Edit commands are supposed to act on.
  editTarget: null,
  returnFocus: null,
};

// Serial file transfer state. Declared up here with the other boot-time
// constants: `bindUi()` runs synchronously from boot() and touches
// `sendFileHooksBound`, so anything it reads must be initialised before the
// boot() call below — otherwise the whole handler-binding pass dies on a TDZ
// ReferenceError and every button registered after it goes dead.
const sendFile = {
  path: '',
  size: 0,
  running: false,
  source: null,
};
let sendFileHooksBound = false;

// The Home card follows this machine's serial ports while it is visible. The
// declaration sits above boot(): setActiveTab() runs synchronously during
// bindUi(), before the later port helpers in this file are evaluated.
const HOME_PORTS_POLL_MS = 2500;
let homePortsPollTimer = null;
let homePortsPollBusy = false;
let homePortsPresenceSeen = null;
let homePortsWatchStarted = false;

// 0 means "no drag-out staging" rather than "unset", so unlike the other
// numeric settings this one clamps to 0 instead of falling back to a default.
function clampExplorerDragStageMb(value) {
  const number = Number(value);
  if (!Number.isFinite(number) || number < 0) { return EXPLORER_DRAG_STAGE_DEFAULT_MB; }
  return Math.min(512, Math.floor(number));
}

function clampTrackWindowSize(value) {
  const number = Number(value);
  if (!Number.isFinite(number) || number <= 0) { return DEFAULT_TRACK_WINDOW_SIZE; }
  return Math.min(MAX_TRACK_WINDOW_SIZE, Math.max(MIN_TRACK_WINDOW_SIZE, Math.floor(number)));
}

/**
 * Resolves a sidebar drag into the layout it should produce.
 *
 * Returns `{ collapsed: true }` to collapse (or leave collapsed), otherwise
 * `{ collapsed: false, width }` with a width in [MIN_SIDEBAR_W, MAX_SIDEBAR_W].
 * Collapsing is modelled as its own outcome rather than "a width of zero"
 * because it is a different layout, not a squeezed one.
 *
 * Two thresholds, not one, and that is the point: while the sidebar is open the
 * width stops at MIN_SIDEBAR_W, but the pointer still collapses it once it
 * travels past SIDEBAR_SNAP_CLOSE_W. An earlier version clamped only the lower
 * bound to zero, which left MIN_SIDEBAR_W dead on this path and let the sidebar
 * be squeezed to 131px -- narrow enough that the session rows' retry and remove
 * buttons were clipped out of sight.
 */
function resolveSidebarWidth({ delta, fromWidth, collapsed }) {
  const raw = fromWidth + delta;
  if (collapsed) {
    // A collapsed sidebar ignores the first few pixels of travel so that a
    // stray click-drag on the handle does not spring it open.
    if (delta < SIDEBAR_SNAP_OPEN_DELTA) { return { collapsed: true }; }
  } else if (raw <= SIDEBAR_SNAP_CLOSE_W) {
    return { collapsed: true };
  }
  return {
    collapsed: false,
    width: Math.min(MAX_SIDEBAR_W, Math.max(MIN_SIDEBAR_W, raw)),
  };
}

// Markers kept for rail positioning; each anchors one incoming chunk.
const TRACKER_MAX_CHUNKS = 400;
const MAX_TERMINAL_TEXT_CHARS = 400000;
const MAX_AI_TRACE_TEXT_CHARS = 260000;

// ── Highlight engine constants ─────────────────────────────────────────
const HIGHLIGHT_STYLE_PRESETS = {
  danger:  { foreground: '#ffffff', background: '#cc3333', bold: true },
  warning: { foreground: '#ffcc66', bold: true },
  success: { foreground: '#7ee787', bold: true },
  info:    { foreground: '#79c0ff', bold: true },
  accent:  { foreground: '#d2a8ff', bold: true },
  muted:   { foreground: '#8b949e' },
};

const DEFAULT_HIGHLIGHT_RULES = [
  { text: 'ERROR',              style: 'danger',  caseSensitive: false, wholeWord: true },
  { text: 'CP DOWN',            style: 'danger',  caseSensitive: false, wholeWord: true },
  { text: 'timeout',            style: 'warning', caseSensitive: false, wholeWord: true },
  { text: 'Starting kernel',    foreground: '#a8e77e', bold: true, caseSensitive: true,  wholeWord: false },
  { text: 'root@OpenWrt:',      foreground: '#cf7ee7', bold: true, caseSensitive: true,  wholeWord: false },
  { text: 'root@UniHALO:',      foreground: '#e77ee2', bold: true, caseSensitive: true,  wholeWord: false },
  { text: 'UniHALO login:',     foreground: '#7eabe7', bold: true, caseSensitive: true,  wholeWord: false },
  { text: 'login:',             foreground: '#7eabe7', bold: true, caseSensitive: true,  wholeWord: false },
  { text: 'OpenWrt login:',     foreground: '#7eabe7', bold: true, caseSensitive: true,  wholeWord: false },
  { text: 'Password:',          foreground: '#7eabe7', bold: true, caseSensitive: true,  wholeWord: false },
  { text: 'FATAL',              foreground: '#ffffff', background: '#cc334d', bold: true, caseSensitive: false, wholeWord: true },
];

// ── Auto Reply constants ───────────────────────────────────────────────
//
// The reference feature ships seven rules. Two of them answer a password
// prompt, which only the user can fill in, so they start disabled with an
// empty response until one is typed; a rule with an empty response never
// fires, so loading the defaults can never send a password nobody configured.
//
// Declared here, above `state`, for a load-bearing reason: the state
// initialiser below seeds its rule list through autoReplySeedRule(), and that
// function reads these constants. A `const` declared after `state` would be in
// its temporal dead zone when the initialiser runs and take the whole script
// down before bindUi() ever registers a listener.
const AUTO_REPLY_MAX_RULES = 50;
const AUTO_REPLY_MAX_DELAY_MS = 60000;
// How long after a send a line identical to the response is treated as the
// device echoing it rather than as fresh output. Short enough that a login
// prompt printed a moment later still matches.
const AUTO_REPLY_ECHO_WINDOW_MS = 2000;
let autoReplyRuleIdCounter = 0;

const AUTO_REPLY_DEFAULT_RULES = [
  { pattern: 'Hit any key to stop', isRegex: false, response: ' ', delayMs: 0, enabled: true },
  { pattern: 'login:', isRegex: false, response: 'root\\n', delayMs: 0, enabled: true },
  { pattern: 'Password:', isRegex: false, response: '', delayMs: 0, enabled: false },
  { pattern: '[Y/n]', isRegex: false, response: 'Y\\n', delayMs: 0, enabled: true },
  { pattern: 'Press ENTER', isRegex: false, response: '\\n', delayMs: 0, enabled: true },
  { pattern: 'yes/no', isRegex: false, response: 'yes\\n', delayMs: 0, enabled: true },
  { pattern: '[sudo] password', isRegex: false, response: '', delayMs: 0, enabled: false },
];

function autoReplyClampDelay(value) {
  const number = Number(value);
  if (!Number.isFinite(number)) { return 0; }
  return Math.max(0, Math.min(AUTO_REPLY_MAX_DELAY_MS, Math.round(number)));
}

// Seeds one rule from a default or from a profile entry. Never reads `state`,
// which is what makes it safe to call from the state initialiser.
function autoReplySeedRule(definition) {
  const source = definition && typeof definition === 'object' ? definition : {};
  return {
    id: `ar_${++autoReplyRuleIdCounter}`,
    pattern: String(source.pattern || ''),
    isRegex: source.isRegex === true,
    caseSensitive: source.caseSensitive === true,
    response: String(source.response == null ? '' : source.response),
    delayMs: autoReplyClampDelay(source.delayMs),
    enabled: source.enabled !== false,
    // Opt-in. A rule that matches only shows an inline hint and waits for
    // Enter; autoSend is for the rules a user has deliberately armed to type
    // into the device with nobody watching.
    autoSend: source.autoSend === true,
    sends: 0,
  };
}

const MATERIAL_FILE_ICON_COLORS = {
  folder: '#90a4ae',
  folderOpen: '#90a4ae',
  file: '#90a4ae',
  code: '#42a5f5',
  js: '#ffca28',
  ts: '#42a5f5',
  json: '#fbc02d',
  html: '#e44d26',
  css: '#42a5f5',
  python: '#3572a5',
  shell: '#89e051',
  config: '#78909c',
  markdown: '#42a5f5',
  image: '#ab47bc',
  archive: '#ef5350',
  binary: '#78909c',
  database: '#ffca28',
  lock: '#ef5350',
};

const MATERIAL_FILE_ICON_EXTENSIONS = new Map([
  ['js', 'js'], ['mjs', 'js'], ['cjs', 'js'], ['jsx', 'js'],
  ['ts', 'ts'], ['tsx', 'ts'],
  ['json', 'json'], ['jsonc', 'json'], ['json5', 'json'],
  ['html', 'html'], ['htm', 'html'], ['xml', 'html'], ['svg', 'image'],
  ['css', 'css'], ['scss', 'css'], ['sass', 'css'], ['less', 'css'],
  ['py', 'python'], ['pyw', 'python'],
  ['sh', 'shell'], ['bash', 'shell'], ['zsh', 'shell'], ['fish', 'shell'], ['bat', 'shell'], ['ps1', 'shell'],
  ['md', 'markdown'], ['markdown', 'markdown'], ['rst', 'markdown'],
  ['png', 'image'], ['jpg', 'image'], ['jpeg', 'image'], ['gif', 'image'], ['webp', 'image'], ['bmp', 'image'], ['ico', 'image'],
  ['zip', 'archive'], ['tar', 'archive'], ['gz', 'archive'], ['tgz', 'archive'], ['xz', 'archive'], ['bz2', 'archive'], ['7z', 'archive'], ['rar', 'archive'],
  ['so', 'binary'], ['dll', 'binary'], ['dylib', 'binary'], ['bin', 'binary'], ['exe', 'binary'], ['elf', 'binary'], ['o', 'binary'], ['a', 'binary'],
  ['db', 'database'], ['sqlite', 'database'], ['sqlite3', 'database'], ['sql', 'database'],
  ['c', 'code'], ['h', 'code'], ['cc', 'code'], ['cpp', 'code'], ['cxx', 'code'], ['hpp', 'code'],
  ['go', 'code'], ['rs', 'code'], ['java', 'code'], ['kt', 'code'], ['swift', 'code'], ['php', 'code'], ['rb', 'code'], ['lua', 'code'], ['pl', 'code'],
  ['yaml', 'config'], ['yml', 'config'], ['toml', 'config'], ['ini', 'config'], ['conf', 'config'], ['cfg', 'config'], ['env', 'config'],
]);

const MATERIAL_FILE_ICON_NAMES = new Map([
  ['dockerfile', 'config'],
  ['makefile', 'config'],
  ['cmakelists.txt', 'config'],
  ['package.json', 'json'],
  ['package-lock.json', 'lock'],
  ['yarn.lock', 'lock'],
  ['pnpm-lock.yaml', 'lock'],
  ['requirements.txt', 'python'],
  ['pyproject.toml', 'python'],
  ['readme', 'markdown'],
  ['readme.md', 'markdown'],
  ['license', 'markdown'],
  ['license.md', 'markdown'],
  ['.gitignore', 'config'],
  ['.env', 'config'],
  ['.bashrc', 'shell'],
  ['.zshrc', 'shell'],
]);

const ATTENTION_WORDS = new Set([
  'error', 'fail', 'failed', 'failure', 'panic', 'warning', 'warn',
  'critical', 'fatal', 'exception', 'timeout', 'abort', 'aborted',
  'denied', 'unable', 'invalid', 'oom', 'killed', 'dead', 'crash',
  'crashed', 'segfault', 'traceback',
]);

const SHELL_PROMPT_PATTERN = /^([^\r\n#]*@[^\r\n:]+:([^#\r\n]*)#\s*)(.*)$/;

// SGR only: CSI <params> m  — we can strip and re-apply these safely.
const ANSI_SGR_PATTERN = /\x1b\[[0-9;:]*m/g;

// Non-SGR escape sequences — cursor movement, erase, mode set, etc.
// These must pass through UNCHANGED to xterm.js. Our highlight engine must never
// strip or re-order them, or the terminal cursor state will break.
const ANSI_NON_SGR_PATTERN = /\x1b(?:\[[0-?]*[ -/]*[@-lnoqr-zA-Z]|\][^\x07]*(?:\x07|\x1b\\)|[PX^_][^\x1b]*(?:\x1b\\)|[@-Z\\-_])/g;

// Full matcher — used ONLY for detection, never for stripping.
const ANSI_ANY_PATTERN = /\x1b(?:\[[0-?]*[ -/]*[@-~]|\][^\x07]*(?:\x07|\x1b\\)|[PX^_][^\x1b]*(?:\x1b\\)|[@-Z\\-_])/g;

const state = {
  sessionId: '',
  sendMode: 'text',
  terminalText: '',
  events: { items: [], query: '', level: '', session: 'all', follow: true, dropped: 0 },
  aiTraceText: '',
  commandHistory: [],
  historyCursor: -1,
  lineSelection: {
    pendingAnchor: 0,
    anchor: 0,
    start: 0,
    end: 0,
    active: false,
    dragging: false,
    dragStartLine: 0,
    dragMoved: false,
    appendMode: false,
    ranges: [],
  },
  // Go to line: `barOpen` is the floating Ctrl+G input, `targetLine` the row we
  // are highlighting after a jump — cleared by its own timer, which is why the
  // line is stored separately from the pending anchor used by click selection.
  lineJump: {
    barOpen: false,
    targetLine: 0,
    targetKey: '',
    markerTimer: 0,
  },
  // Find-in-terminal. `needle` is spelled out rather than `term` so it never
  // reads as an xterm instance -- the surrounding code is full of those.
  find: {
    needle: '',
    matches: [],
    activeIndex: -1,
    refreshTimer: 0,
  },
  // Line marks: lines the user asked to keep hold of while the log keeps
  // scrolling. A mark holds an xterm marker, not a row number, so it follows
  // its line instead of naming a row that later holds something else.
  lineMarks: {
    seq: 0,
    items: [],
  },
  xtermViewportStart: 1,
  xtermViewportEnd: 1,
  xtermCellHeight: 0,
  contextItems: [],
  latestScan: null,
  isBusy: false,
  // The app opens on the quick-navigation home view, not on a bare terminal:
  // index.html ships the same panel is-active and the same
  // [data-active-tab="home"], so the first paint and this agree before any
  // script runs. Connecting a session or picking a mode leaves it, and the
  // rail's Home button (or Navigate → Home) returns.
  activeTab: 'home',
  // The last workspace picked from the Tools page. The rail reopens this tab;
  // the in-view All tools button opens the card list when another tool is
  // needed. Empty means no tool has been chosen yet, so the rail shows the list.
  lastTool: readLastToolTab(),
  // Which sidebar block owns the column, or '' for the menu of headers. In
  // memory only: boot is always the menu, so there is nothing to restore and
  // nothing to persist (see setBlockExpanded).
  sidebarExpandedBlock: '',
  activeConsoleTab: 'output', // Kept as Events' internal ID for existing callers.
  analysis: {
    lines: [],
    problems: [],
    markers: [],
    term: null,
    // Cached-region bookkeeping for the incremental scan; see refreshAnalysisSnapshot.
    scan: null,
    refreshTimer: 0,
    anchors: [],
    renderedTerm: null,
    renderedBuffer: null,
    query: '',
    severity: '',
    filter: { query: '', caseSensitive: false, regex: false, enabled: false },
  },
  // The Analysis dock. `open` and `maximized` are state, not classes read back
  // off the DOM: the boot harness reports every class as present, so classList
  // can never be the source of truth for a branch. `height` is the drag
  // position, persisted in the profile as analysisPanelHeight.
  analysisDock: {
    open: false,
    maximized: false,
    height: DEFAULT_ANALYSIS_DOCK_HEIGHT,
  },
  aiPanelCollapsed: true,
  // Approval cards still on screen, by requestId. `agent.confirm_closed` names
  // the request that died, so the card has to be findable by that name -- once
  // the server has forgotten the request there is nothing else to look it up
  // by.
  agentConfirms: new Map(),
  // External MCP attachments, as last reported by the server. Kept here rather
  // than fetched per render so the panel and the WS events agree on what is
  // live. `mcpAttachDraft` is the setup generated in this panel; its token is
  // shown once and is never re-derived from the attachment list.
  mcpAttachments: [],
  mcpAttachDraft: null,
  // What agents did to ports: server entries (ordered by seq), the names the
  // panel has learnt for agent ids, and whether the log follows the newest row.
  agentLabels: {},
  agentTraceSeq: 0,
  agentPortNotes: {},
  agentSessionPorts: {},
  agentServicePort: 0,
  // Serial sessions ticked for authorisation (sessionId -> boolean). An id
  // without an entry follows its default: only the current session is ticked.
  agentSelection: new Map(),
  agentNotes: new Map(),
  agentTunnelSsh: '',
  atPanelVisible: false,
  terminalTimestamps: false,
  paletteOpen: false,
  paletteIndex: 0,
  xtermReady: false,
  reconnectTimerId: null,
  reconnectIntervalId: null,
  reconnectDueAt: 0,
  reconnectAttempt: 0,
  suppressReconnectUntil: 0,
  lastSerialConfig: null,
  serialConfig: {
    baudrate: 115200,
    bytesize: 8,
    parity: 'N',
    stopbits: 1,
    lineEnding: 'crlf',
    dtr: false,
    rts: false,
    xonxoff: false,
    rtscts: false,
    dsrdtr: false,
    autoReconnect: true,
    reconnectDelayMs: 2200,
    reconnectMaxAttempts: 5,
  },
  portCatalog: new Map(),
  profile: {
    serial: {},
    exports: {},
    settings: {},
    quickCommands: [],
  },
  sessionsCache: [],
  recentSessions: [],
  fileTransferSshSessionId: '',
  fileTransfer: {
    mode: 'auto',
    revision: 0,
    browseId: 0,
    entries: [],
    listedPath: '',
    message: '',
    selectedPath: '',
    suggestedUploadRemote: '',
    busy: '',
  },
  explorer: {
    boundSessionId: '',
    sessionGeneration: 0,
    operationSessionId: '',
    operationGeneration: 0,
    roots: [],
    children: new Map(),
    expanded: new Set(),
    loading: new Set(),
    errors: new Map(),
    // `selectedPath` stays the most recent single pick: the File Transfer tab
    // mirrors it into its own path fields. The set is what batch actions read.
    selectedPath: '',
    selectedPaths: new Set(),
    anchorPath: '',
    // Visible rows in draw order, for shift-range selection. Rebuilt on render.
    flat: [],
    index: new Map(),
    // { mode: 'copy' | 'cut', paths: [], dir: '' } — VS Code-style clipboard,
    // in-app only; the OS clipboard holds local paths for the other direction.
    clipboard: null,
    busy: false,
    followTerminal: false,
    followTimer: null,
    followPending: false,
    followGeneration: 0,
    // Explorer mirrors the selected terminal: what it last showed, and the
    // folder each SSH session was left in so switching back returns there.
    viewKey: null,
    pathBySession: new Map(),
    shownSessions: new Set(),
    // remotePath -> { localPath, stagedAt }: local copies kept for drag-out.
    dragStage: new Map(),
    // Set while an internal drag is in flight so a dragover of our own rows
    // isn't mistaken for an OS drop.
    dragging: null,
    // Folder the pointer would drop into (VS Code-style region highlight),
    // or null while nothing droppable is over the tree.
    dropTarget: null,
    // Typed-prefix navigation, as in VS Code's tree: { text, at }.
    typeAhead: { text: '', at: 0 },
    // Status line text shown while a drag hovers the tree ('' otherwise).
    dragHint: '',
  },
  sidebarCollapsed: false,
  activeTerminalKey: '',
  highlightRules: [],
  // Folded by default: an unfolded rule list dominates the settings page.
  highlightRulesCollapsed: true,
  // User-chosen order of the session drawer's rows, as stable row keys
  // ("live:serial:/dev/ttyUSB0", "recent:<dedup key>"). Rows not listed keep
  // their natural order after the listed ones.
  sessionOrder: [],
  // User-given names for session targets, keyed by sessionAliasKey(): one name
  // covers the live session and its Recent entry ("serial:/dev/ttyUSB0").
  sessionAliases: {},
  highlightCarryLength: 128,
  // Decode popup
  decodeEnabled: false,
  // Log Monitor
  logMonitor: {
    enabled: false,
    markersVisible: true,
    keywords: [],          // { id, text, isRegex, caseSensitive, hits, lastMatch }
    contextWindow: 10,
    // One event per matching line: { lineNumber, position, line,
    // matchedKeywords[], contextLines[], timestamp }. `position` locates the
    // line in the terminal; see the hit position mapping section.
    matches: [],
    tracker: null,         // ProbexTracker instance (see tracker-model.js)
    chunks: [],            // one per applied write: { term, marker, disposed }
    maxMatches: 2000,
    discarded: 0,
    limitWarned: false,
    totalLines: 0,         // lines fed to the tracker since tracking started
    lastMatchLine: null,
    activeEvent: null,     // match the rail highlights as active
    // Line still being assembled when a write stopped mid-line, plus the
    // position of its first row, so it is fed once as one complete line.
    pendingLine: '',
    pendingPosition: null,
  },
  // Auto Reply: watches the same active stream the monitor reads and answers a
  // matched prompt. Off by default -- it types into the device on its own.
  autoReply: {
    enabled: false,
    editingRuleId: '',
    rules: AUTO_REPLY_DEFAULT_RULES.map(autoReplySeedRule),
    // Line being assembled across writes, mirrored from the monitor's own
    // assembly so a prompt with no newline after it can still match.
    line: '',
    // Session the half-line belongs to. A stream switch must not carry text
    // from the old session into a match on the new one.
    feedSession: '',
    // Rule ids already answered on the current line, so a prompt that arrives
    // in pieces (or a line that completes later) fires once, not per chunk.
    fired: new Set(),
    sent: 0,
    lastFire: null,       // { pattern, at, bytes }
    // Timers waiting out a rule's delay, so a stop or a session change can
    // cancel a reply that has not gone out yet.
    timers: new Set(),
    // Responses sent recently, and when. The device echoes what is typed, and
    // without this the echo would match the rule again and loop forever.
    echoes: new Map(),
    // The match waiting for the user: { ruleId, pattern, line, response,
    // sessionId, hint, rendered }. A rule without autoSend only records the
    // match and draws an inline hint; Enter in the terminal sends it, Esc (or
    // any other key, or the next device line) dismisses it. One at a time --
    // the newest prompt is the one on screen.
    pending: null,
  },
  // AI Assistant conversation history
  // Remote file editor
  editor: {
    open: false,
    path: '',
    target: null,
    requestId: 0,
    content: '',
    savedContent: '',
    dirty: false,
    loading: false,
    // A dropped local file: read-only, never saved or reloaded over SFTP.
    local: false,
    localNote: '',
    localTitle: '',
    // Lines and search state of the local log viewer.
    log: null,
  },
  // External editor preferences
  editorPrefs: {
    default: '',
    customPath: '',
    fallbackChain: ['vim', 'nano', 'gedit'],
    lastUsed: [],
    available: {},   // name -> path
    detectedAt: 0,
    detecting: false,
  },
};

const els = {
  appRoot: document.querySelector('.app-root'),
  appShell: document.querySelector('.app-shell'),
  leftSidebar: document.querySelector('.left-sidebar'),
  workspace: document.querySelector('.workspace'),
  panels: Array.from(document.querySelectorAll('[data-panel]')),
  analysisConsole: document.getElementById('analysis-console'),
  terminalFallback: null,
  analysisDock: document.getElementById('analysis-dock'),
  analysisDockResize: document.getElementById('analysis-dock-resize'),
  analysisDockMaximizeBtn: document.getElementById('analysis-dock-maximize'),
  analysisDockCloseBtn: document.getElementById('analysis-dock-close'),
  analysisBadgeProblems: document.getElementById('analysis-badge-problems'),
  analysisBadgeMarkers: document.getElementById('analysis-badge-markers'),
  analysisDetail: document.getElementById('analysis-detail'),
  analysisFilterBar: document.getElementById('analysis-filter-bar'),
  analysisFilterInput: document.getElementById('analysis-filter-input'),
  analysisFilterCase: document.getElementById('analysis-filter-case'),
  analysisFilterRegex: document.getElementById('analysis-filter-regex'),
  analysisFilterEnabled: document.getElementById('analysis-filter-enabled'),
  analysisFilterState: document.getElementById('analysis-filter-state'),
  analysisFilterCount: document.getElementById('analysis-filter-count'),
  analysisSearchBar: document.getElementById('analysis-search-bar'),
  analysisSearchInput: document.getElementById('analysis-search-input'),
  analysisSeverity: document.getElementById('analysis-severity'),
  analysisProblemSource: document.getElementById('analysis-problem-source'),
  eventsToolbar: document.getElementById('events-toolbar'),
  eventsSearch: document.getElementById('events-search'),
  eventsLevel: document.getElementById('events-level'),
  eventsSession: document.getElementById('events-session'),
  eventsFollow: document.getElementById('events-follow'),
  eventsCopy: document.getElementById('events-copy'),
  eventsExport: document.getElementById('events-export'),
  eventsClear: document.getElementById('events-clear'),
  eventsCount: document.getElementById('events-count'),
  terminalInput: document.getElementById('terminal-input'),
  xtermHost: document.getElementById('xterm-host'),
  xtermLineNumbers: document.getElementById('xterm-line-numbers'),
  lineJumpBar: document.getElementById('line-jump-bar'),
  lineJumpInput: document.getElementById('line-jump-input'),
  lineJumpRange: document.getElementById('line-jump-range'),
  lineJumpGoBtn: document.getElementById('line-jump-go'),
  lineJumpCloseBtn: document.getElementById('line-jump-close'),
  lineJumpMarker: document.getElementById('line-jump-marker'),
  findBar: document.getElementById('find-bar'),
  findInput: document.getElementById('find-input'),
  findStatus: document.getElementById('find-status'),
  findPrevBtn: document.getElementById('find-prev'),
  findNextBtn: document.getElementById('find-next'),
  findCloseBtn: document.getElementById('find-close'),
  lineContextMenu: document.getElementById('line-context-menu'),
  clearLineSelectionHeadBtn: document.getElementById('clear-line-selection-head'),
  aiPanel: document.getElementById('ai-assistant-panel'),
  aaBadge: document.getElementById('aa-badge'),
  aaService: document.getElementById('aa-service'),
  aaAgents: document.getElementById('aa-agents'),
  aaApprovalsSection: document.getElementById('aa-approvals-section'),
  aaApprovals: document.getElementById('aa-approvals'),
  aaResult: document.getElementById('aa-result'),
  aaSteps: document.getElementById('aa-steps'),
  aaOpenTrace: document.getElementById('aa-open-trace'),
  mcpAttachSession: document.getElementById('mcp-attach-session'),
  mcpAttachMode: document.getElementById('mcp-attach-mode'),
  mcpAttachWhere: document.getElementById('mcp-attach-where'),
  mcpAttachRemote: document.getElementById('mcp-attach-remote'),
  mcpAttachRemotePort: document.getElementById('mcp-attach-remote-port'),
  mcpAttachRemoteHost: document.getElementById('mcp-attach-remote-host'),
  mcpAttachRemoteHostField: document.getElementById('mcp-attach-remote-host-field'),
  mcpAttachSsh: document.getElementById('mcp-attach-ssh'),
  mcpAttachSshHint: document.getElementById('mcp-attach-ssh-hint'),
  mcpAttachSshNew: document.getElementById('mcp-attach-ssh-new'),
  mcpAttachLabel: document.getElementById('mcp-attach-label'),
  mcpAttachTtl: document.getElementById('mcp-attach-ttl'),
  mcpAttachCreate: document.getElementById('mcp-attach-create'),
  mcpAttachStatus: document.getElementById('mcp-attach-status'),
  mcpAttachCopyHandover: document.getElementById('mcp-attach-copy-handover'),
  mcpAttachRefresh: document.getElementById('mcp-attach-refresh'),
  mcpAttachRevokeAll: document.getElementById('mcp-attach-revoke-all'),
  mcpAttachList: document.getElementById('mcp-attach-list'),
  sendCommandBtn: document.getElementById('send-command'),
  consoleTabs: Array.from(document.querySelectorAll('[data-console-tab]')),
  analysisDockBody: document.getElementById('analysis-dock-body'),
  toggleConsoleBtn: document.getElementById('toggle-console'),
  openPaletteBtn: document.getElementById('open-command-palette'),
  paletteKeyHint: document.getElementById('palette-key-hint'),
  paletteShell: document.getElementById('command-palette'),
  paletteInput: document.getElementById('palette-input'),
  paletteList: document.getElementById('palette-list'),
  settingsModal: document.getElementById('settings-modal'),
  settingsModalClose: document.getElementById('settings-modal-close'),
  settingsNav: document.getElementById('settings-nav'),
  settingsContent: document.getElementById('settings-content'),
  settingsSearchInput: document.getElementById('settings-search-input'),
  settingsEmptyNote: document.getElementById('settings-empty-note'),
  appMenuBar: document.getElementById('app-menu-bar'),
  appMenuPopup: document.getElementById('app-menu-popup'),
  shortcutsModal: document.getElementById('shortcuts-modal'),
  shortcutsModalClose: document.getElementById('shortcuts-modal-close'),
  shortcutsList: document.getElementById('shortcuts-list'),
  aboutModal: document.getElementById('about-modal'),
  aboutModalClose: document.getElementById('about-modal-close'),
  aboutVersion: document.getElementById('about-version'),
  aboutPlatform: document.getElementById('about-platform'),
  aboutElectron: document.getElementById('about-electron'),
  aboutChromium: document.getElementById('about-chromium'),
  analysisSummary: document.getElementById('analysis-summary'),
  textMode: document.getElementById('at-text-mode'),
  hexMode: document.getElementById('at-hex-mode'),
  quickCommandList: document.getElementById('quick-command-list'),
  qcSearch: document.getElementById('qc-search'),
  qcManageBtn: document.getElementById('qc-manage-btn'),
  qcAddNewBtn: document.getElementById('qc-add-new-btn'),
  recentPortsRow: document.getElementById('recent-ports-row'),
  closeSessionBtn: document.getElementById('close-session'),
  sessionCtrlCards: document.getElementById('session-ctrl-cards'),
  globalActions: document.getElementById('global-actions'),
  scriptLines: document.getElementById('script-lines'),
  scriptDelay: document.getElementById('script-delay'),
  importScriptBtn: document.getElementById('import-script-file'),
  scriptFileInput: document.getElementById('script-file-input'),
  atComposerDock: document.getElementById('at-composer-dock'),
  exportDirInput: document.getElementById('export-dir-input'),
  settingAutoOpenAtPanel: document.getElementById('setting-auto-open-at-panel'),
  settingAtPanelVisible: document.getElementById('setting-at-panel-visible'),
  settingAutoReconnect: document.getElementById('setting-auto-reconnect'),
  settingReconnectDelay: document.getElementById('setting-reconnect-delay'),
  settingExplorerDragStageMb: document.getElementById('setting-explorer-drag-stage-mb'),
  settingReconnectAttempts: document.getElementById('setting-reconnect-attempts'),
  sendScriptBtn: document.getElementById('send-script'),
  sendFileSelectBtn: document.getElementById('send-file-select'),
  sendFileName: document.getElementById('send-file-name'),
  sendFileProtocol: document.getElementById('send-file-protocol'),
  sendFileChunkWrap: document.getElementById('send-file-chunk-wrap'),
  sendFileChunkDelay: document.getElementById('send-file-chunk-delay'),
  sendFileSendBtn: document.getElementById('send-file-send'),
  sendFileCancelBtn: document.getElementById('send-file-cancel'),
  sendFileProgress: document.getElementById('send-file-progress'),
  sendFileBar: document.getElementById('send-file-bar'),
  sendFileProgressLabel: document.getElementById('send-file-progress-label'),
  sendFileStatus: document.getElementById('send-file-status'),
  settingScrollback: document.getElementById('setting-scrollback'),
  settingScrollbackLines: document.getElementById('setting-scrollback-lines'),
  settingScrollbackMemory: document.getElementById('setting-scrollback-memory'),
  settingTerminalFontSize: document.getElementById('setting-terminal-font-size'),
  settingTerminalMarkersVisible: document.getElementById('setting-terminal-markers-visible'),
  settingAutoReplyEnabled: document.getElementById('setting-auto-reply-enabled'),
  terminalFontMinusBtn: document.getElementById('terminal-font-minus'),
  terminalFontPlusBtn: document.getElementById('terminal-font-plus'),
  settingTrackWindow: document.getElementById('setting-track-window'),
  settingTrackReportDir: document.getElementById('setting-track-report-dir'),
  configExportBtn: document.getElementById('config-export-btn'),
  configImportBtn: document.getElementById('config-import-btn'),
  configFileInput: document.getElementById('config-file-input'),
  configIoStatus: document.getElementById('config-io-status'),
  mcpCommand: document.getElementById('mcp-command'),
  mcpSnippet: document.getElementById('mcp-snippet'),
  mcpStatus: document.getElementById('mcp-status'),
  mcpCopyBtn: document.getElementById('mcp-copy-btn'),
  mcpWriteBtn: document.getElementById('mcp-write-btn'),
  openDataDirBtn: document.getElementById('open-data-dir-btn'),
  openExportsDirBtn: document.getElementById('open-exports-dir-btn'),
  dataDirPath: document.getElementById('data-dir-path'),
  scanResult: document.getElementById('scan-result'),
  exportTerminalLogBtn: document.getElementById('export-terminal-log'),
  copyTerminalLogBtn: document.getElementById('copy-terminal-log'),
  footerRuntime: document.getElementById('footer-runtime'),
  footerSession: document.getElementById('footer-session'),
  footerMarkers: document.getElementById('footer-markers'),
  footerMode: document.getElementById('footer-mode'),
  footerPlatform: document.getElementById('footer-platform'),
  footerVersion: document.getElementById('footer-version'),
  railButtons: Array.from(document.querySelectorAll('[data-rail-action]')),
  toolsDrawer: document.getElementById('tools-drawer'),
  toolsDrawerCloseBtn: document.getElementById('tools-drawer-close'),
  toolsetBackBtn: document.getElementById('toolset-back-btn'),
  sidebarToggleBtn: document.getElementById('collapse-sidebar-btn'),
  explorerPath: document.getElementById('explorer-path'),
  explorerTree: document.getElementById('explorer-tree'),
  explorerRefresh: document.getElementById('explorer-refresh'),
  explorerUp: document.getElementById('explorer-up'),
  explorerNewFile: document.getElementById('explorer-new-file'),
  explorerNewFolder: document.getElementById('explorer-new-folder'),
  explorerCollapseAll: document.getElementById('explorer-collapse-all'),
  explorerUseActiveSsh: document.getElementById('explorer-use-active-ssh'),
  explorerCloseSession: document.getElementById('explorer-close-session'),
  explorerFollowTerminal: document.getElementById('explorer-follow-terminal'),
  explorerTarget: document.getElementById('explorer-target'),
  explorerStatus: document.getElementById('explorer-status'),
  explorerInputModal: document.getElementById('explorer-input-modal'),
  explorerInputLabel: document.getElementById('explorer-input-label'),
  explorerInputTitle: document.getElementById('explorer-input-title'),
  explorerInputField: document.getElementById('explorer-input-field'),
  explorerInputError: document.getElementById('explorer-input-error'),
  explorerInputConfirm: document.getElementById('explorer-input-confirm'),
  explorerInputCancel: document.getElementById('explorer-input-cancel'),
  explorerInputClose: document.getElementById('explorer-input-close'),

  // Session drawer
  sessionDrawer: document.getElementById('session-drawer'),
  drawerSessionList: document.getElementById('drawer-session-list'),
  drawerRecentLabel: document.getElementById('drawer-recent-label'),
  drawerRecentList: document.getElementById('drawer-recent-list'),
  drawerRefreshBtn: document.getElementById('drawer-refresh-sessions'),
  drawerCloseBtn: document.getElementById('drawer-close-session-panel'),
  drawerNewSessionBtn: document.getElementById('drawer-new-session'),
  sessionContextMenu: document.getElementById('session-context-menu'),

  // Home / quick navigation start view
  homeVersion: document.getElementById('home-version'),
  homeAssistantDot: document.getElementById('home-assistant-dot'),
  homeAssistantStatus: document.getElementById('home-assistant-status'),
  homePortsDot: document.getElementById('home-ports-dot'),
  homePortsStatus: document.getElementById('home-ports-status'),
  homeNavList: document.getElementById('home-nav-list'),
  homeRecentList: document.getElementById('home-recent-list'),
  homeRecentNote: document.getElementById('home-recent-note'),
  homeNewSessionBtn: document.getElementById('home-new-session'),
  homeAssistantCard: document.getElementById('home-assistant-card'),
  homePortsCard: document.getElementById('home-ports-card'),
  homeOpenDrawerBtn: document.getElementById('home-open-drawer'),
  homeSettingsLink: document.getElementById('home-settings-link'),
  homeAboutLink: document.getElementById('home-about-link'),
  homeShortcutsLink: document.getElementById('home-shortcuts-link'),

  // Header toolbar
  atStatusPill: document.getElementById('at-status-pill'),
  terminalTimestampToggle: document.getElementById('terminal-timestamp-toggle'),
  modeGroup: document.getElementById('mode-group'),
  headerMoreBtn: document.getElementById('header-more-btn'),
  headerOverflowMenu: document.getElementById('header-overflow-menu'),
  headerClearTerminalBtn: document.getElementById('header-clear-terminal'),
  headerClearRangeBtn: document.getElementById('header-clear-range'),
  headerExportLogBtn: document.getElementById('header-export-log'),
  headerExportAiPromptBtn: document.getElementById('header-export-ai-prompt'),
  headerFocusAnalysisBtn: document.getElementById('header-focus-analysis'),
  headerToggleAnalysisBtn: document.getElementById('header-toggle-analysis'),
  headerToggleAiPanelBtn: document.getElementById('header-toggle-ai-panel'),
  headerAiPanelBtn: document.getElementById('header-ai-panel-btn'),

  // SMS PDU
  smsEncodeDa: document.getElementById('sms-encode-da'),
  smsEncodeText: document.getElementById('sms-encode-text'),
  smsEncodeSmsc: document.getElementById('sms-encode-smsc'),
  smsEncodeDcs: document.getElementById('sms-encode-dcs'),
  smsEncodeBtn: document.getElementById('sms-encode-btn'),
  smsEncodeResult: document.getElementById('sms-encode-result'),
  smsEncodePduHex: document.getElementById('sms-encode-pdu-hex'),
  smsEncodeMeta: document.getElementById('sms-encode-meta'),
  smsDecodePdu: document.getElementById('sms-decode-pdu'),
  smsDecodeBtn: document.getElementById('sms-decode-btn'),
  smsDecodeResult: document.getElementById('sms-decode-result'),
  smsDecodeFields: document.getElementById('sms-decode-fields'),
  // Highlight rules editor
  highlightRulesCard: document.getElementById('highlight-rules-card'),
  highlightRulesHead: document.getElementById('highlight-rules-head'),
  highlightRulesCount: document.getElementById('highlight-rules-count'),
  highlightRulesList: document.getElementById('highlight-rules-list'),
  highlightAddRule: document.getElementById('highlight-add-rule'),
  highlightCollapseBtn: document.getElementById('highlight-collapse-btn'),

  // File Transfer
  fxHost: document.getElementById('fx-host'),
  fxPort: document.getElementById('fx-port'),
  fxUser: document.getElementById('fx-user'),
  fxPassword: document.getElementById('fx-password'),
  fxConnectionMode: document.getElementById('fx-connection-mode'),
  fxConnectionLabel: document.getElementById('fx-connection-label'),
  fxUseActiveSsh: document.getElementById('fx-use-active-ssh'),
  fxKeyFile: document.getElementById('fx-key-file'),
  fxStrictCheck: document.getElementById('fx-strict-check'),
  fxPassive: document.getElementById('fx-passive'),
  fxSftpExtra: document.getElementById('fx-sftp-extra'),
  fxFtpExtra: document.getElementById('fx-ftp-extra'),
  fxCurrentPath: document.getElementById('fx-current-path'),
  fxFilter: document.getElementById('fx-filter'),
  fxTreeCount: document.getElementById('fx-tree-count'),
  fxSelection: document.getElementById('fx-selection'),
  fxTree: document.getElementById('fx-tree'),
  fxRefreshBtn: document.getElementById('fx-refresh-btn'),
  fxUpBtn: document.getElementById('fx-up-btn'),
  fxListPath: document.getElementById('fx-list-path'),
  fxListBtn: document.getElementById('fx-list-btn'),
  fxListOutput: document.getElementById('fx-list-output'),
  fxUploadLocal: document.getElementById('fx-upload-local'),
  fxUploadLocalBrowse: document.getElementById('fx-upload-local-browse'),
  fxUploadRemote: document.getElementById('fx-upload-remote'),
  fxUploadBtn: document.getElementById('fx-upload-btn'),
  fxUploadProgress: document.getElementById('fx-upload-progress'),
  fxUploadOutput: document.getElementById('fx-upload-output'),
  fxDownloadRemote: document.getElementById('fx-download-remote'),
  fxDownloadLocal: document.getElementById('fx-download-local'),
  fxDownloadLocalBrowse: document.getElementById('fx-download-local-browse'),
  fxDownloadBtn: document.getElementById('fx-download-btn'),
  fxDownloadProgress: document.getElementById('fx-download-progress'),
  fxDownloadOutput: document.getElementById('fx-download-output'),
  fxDeleteRemote: document.getElementById('fx-delete-remote'),
  fxDeleteBtn: document.getElementById('fx-delete-btn'),
  fxDeleteOutput: document.getElementById('fx-delete-output'),
  // iPerf3. The page is a measurement workflow, so the elements follow it:
  // environment (can a test run?), path (which endpoints, which way), settings,
  // the live result, and the record.
  iperfHeadStatus: document.getElementById('iperf-head-status'),
  iperfStatus: document.getElementById('iperf-status'),
  iperfStatusBtn: document.getElementById('iperf-status-btn'),
  iperfEnv: document.getElementById('iperf-env'),
  iperfEnvDetail: document.getElementById('iperf-env-detail'),
  iperfEnvHelpers: document.getElementById('iperf-env-helpers'),
  iperfStage: document.getElementById('iperf-stage'),
  iperfRunbarState: document.getElementById('iperf-runbar-state'),
  iperfRunbarPath: document.getElementById('iperf-runbar-path'),
  iperfRunbarThroughput: document.getElementById('iperf-runbar-throughput'),
  iperfRunbarCpu: document.getElementById('iperf-runbar-cpu'),
  iperfRunbarWatch: document.getElementById('iperf-runbar-watch'),
  iperfRunbarStop: document.getElementById('iperf-runbar-stop'),
  iperfRunbarProgress: document.getElementById('iperf-runbar-progress'),
  iperfRunbarProgressBar: document.getElementById('iperf-runbar-progress-bar'),
  iperfSetupToggle: document.getElementById('iperf-setup-toggle'),
  iperfSetupColumn: document.getElementById('iperf-setup-column'),
  iperfOutputColumn: document.getElementById('iperf-output-column'),
  iperfGet: document.getElementById('iperf-get'),
  iperfGetNote: document.getElementById('iperf-get-note'),
  iperfGetProgress: document.getElementById('iperf-get-progress'),
  iperfGetBar: document.getElementById('iperf-get-bar'),
  iperfGetBtn: document.getElementById('iperf-get-btn'),
  iperfGetZip: document.getElementById('iperf-get-zip'),
  iperfInstall: document.getElementById('iperf-install'),
  iperfInstallNote: document.getElementById('iperf-install-note'),
  iperfInstallCommands: document.getElementById('iperf-install-commands'),
  iperfRole: document.getElementById('iperf-role'),
  iperfBind: document.getElementById('iperf-bind'),
  iperfHost: document.getElementById('iperf-host'),
  iperfPort: document.getElementById('iperf-port'),
  iperfRemoteLabel: document.getElementById('iperf-remote-label'),
  iperfLink: document.getElementById('iperf-link'),
  iperfPathSummary: document.getElementById('iperf-path-summary'),
  iperfProbeBtn: document.getElementById('iperf-probe-btn'),
  iperfProbeStatus: document.getElementById('iperf-probe-status'),
  iperfDirection: document.getElementById('iperf-direction'),
  iperfProtocol: document.getElementById('iperf-protocol'),
  iperfDuration: document.getElementById('iperf-duration'),
  iperfInterval: document.getElementById('iperf-interval'),
  iperfParallel: document.getElementById('iperf-parallel'),
  iperfBitrate: document.getElementById('iperf-bitrate'),
  iperfBitrateLabel: document.getElementById('iperf-bitrate-label'),
  iperfOmit: document.getElementById('iperf-omit'),
  iperfTitle: document.getElementById('iperf-title'),
  iperfZerocopy: document.getElementById('iperf-zerocopy'),
  iperfRunBtn: document.getElementById('iperf-run-btn'),
  iperfStopBtn: document.getElementById('iperf-stop-btn'),
  iperfRunStatus: document.getElementById('iperf-run-status'),
  iperfProgress: document.getElementById('iperf-progress'),
  iperfProgressBar: document.getElementById('iperf-progress-bar'),
  iperfProgressLabel: document.getElementById('iperf-progress-label'),
  iperfCommand: document.getElementById('iperf-command'),
  iperfPeerCommand: document.getElementById('iperf-peer-command'),
  iperfCopyCommand: document.getElementById('iperf-copy-command'),
  iperfCopyPeer: document.getElementById('iperf-copy-peer'),
  iperfResultMeta: document.getElementById('iperf-result-meta'),
  iperfSummary: document.getElementById('iperf-summary'),
  iperfFlows: document.getElementById('iperf-flows'),
  iperfFindings: document.getElementById('iperf-findings'),
  iperfChartBlock: document.getElementById('iperf-chart-block'),
  iperfChart: document.getElementById('iperf-chart'),
  iperfChartLegend: document.getElementById('iperf-chart-legend'),
  iperfChartTooltip: document.getElementById('iperf-chart-tooltip'),
  iperfChartTableToggle: document.getElementById('iperf-chart-table-toggle'),
  iperfChartReset: document.getElementById('iperf-chart-reset'),
  iperfChartTableWrap: document.getElementById('iperf-chart-table-wrap'),
  iperfIntervalTable: document.getElementById('iperf-interval-table'),
  iperfJsonInput: document.getElementById('iperf-json-input'),
  iperfParseJson: document.getElementById('iperf-parse-json'),
  iperfClear: document.getElementById('iperf-clear'),
  iperfCopyReport: document.getElementById('iperf-copy-report'),
  iperfDownloadReport: document.getElementById('iperf-download-report'),
  iperfSaveReport: document.getElementById('iperf-save-report'),
  iperfOpenExports: document.getElementById('iperf-open-exports'),
  iperfReport: document.getElementById('iperf-report'),
  iperfConsole: document.getElementById('iperf-console'),
  iperfConsoleMeta: document.getElementById('iperf-console-meta'),
  iperfConsoleFollow: document.getElementById('iperf-console-follow'),
  iperfConsoleCopy: document.getElementById('iperf-console-copy'),
  iperfConsoleClear: document.getElementById('iperf-console-clear'),
  iperfMonitorEnabled: document.getElementById('iperf-monitor-enabled'),
  iperfMonitorSource: document.getElementById('iperf-monitor-source'),
  iperfMonitorSerial: document.getElementById('iperf-monitor-serial'),
  iperfMonitorDevices: document.getElementById('iperf-monitor-devices'),
  iperfMonitorInterval: document.getElementById('iperf-monitor-interval'),
  iperfMonitorProcesses: document.getElementById('iperf-monitor-processes'),
  iperfMonitorCommand: document.getElementById('iperf-monitor-command'),
  iperfMonitorSample: document.getElementById('iperf-monitor-sample'),
  iperfMonitorStatus: document.getElementById('iperf-monitor-status'),
  iperfMonitorCard: document.getElementById('iperf-monitor-card'),
  iperfMonitorMeta: document.getElementById('iperf-monitor-meta'),
  iperfMonitorKpis: document.getElementById('iperf-monitor-kpis'),
  iperfMonitorChart: document.getElementById('iperf-monitor-chart'),
  iperfMonitorLegend: document.getElementById('iperf-monitor-legend'),
  iperfMonitorTable: document.getElementById('iperf-monitor-table'),
  iperfMonitorCustom: document.getElementById('iperf-monitor-custom'),
  // Remote file editor
  editorPath: document.getElementById('editor-path'),
  editorStatus: document.getElementById('editor-status'),
  editorSaveBtn: document.getElementById('editor-save-btn'),
  editorReloadBtn: document.getElementById('editor-reload-btn'),
  editorCloseBtn: document.getElementById('editor-close-btn'),
  editorStage: document.getElementById('editor-stage'),
  editorLogViewer: document.getElementById('editor-log-viewer'),
  editorLogScroll: document.getElementById('editor-log-scroll'),
  editorLogSpacer: document.getElementById('editor-log-spacer'),
  editorLogRows: document.getElementById('editor-log-rows'),
  editorLogSearch: document.getElementById('editor-log-search'),
  editorLogCase: document.getElementById('editor-log-case'),
  editorLogPrev: document.getElementById('editor-log-prev'),
  editorLogNext: document.getElementById('editor-log-next'),
  editorLogCount: document.getElementById('editor-log-count'),
  editorLogGoto: document.getElementById('editor-log-goto'),
  editorEmpty: document.getElementById('editor-empty'),
  editorTextarea: document.getElementById('editor-textarea'),
  // External editor preferences
  editorDefaultSelect: document.getElementById('editor-default-select'),
  editorCustomPath: document.getElementById('editor-custom-path'),
  editorDetectBtn: document.getElementById('editor-detect-btn'),
  editorTestBtn: document.getElementById('editor-test-btn'),
  editorTestStatus: document.getElementById('editor-test-status'),
  editorAvailabilityList: document.getElementById('editor-availability-list'),
  fileContextMenu: document.getElementById('file-context-menu'),
  // USB device tree
  usbTreeMeta: document.getElementById('usb-tree-meta'),
  usbTreeHeadStatus: document.getElementById('usb-tree-head-status'),
  usbTreeNote: document.getElementById('usb-tree-note'),
  usbTreeList: document.getElementById('usb-tree-list'),
  usbTreeDetail: document.getElementById('usb-tree-detail'),
  usbTreeSplitHandle: document.getElementById('usb-tree-split-handle'),
  usbTreeDetailEmpty: document.getElementById('usb-tree-detail-empty'),
  usbTreeDetailBody: document.getElementById('usb-tree-detail-body'),
  usbTreeFilter: document.getElementById('usb-tree-filter'),
  usbTreeExpand: document.getElementById('usb-tree-expand'),
  usbTreeCollapse: document.getElementById('usb-tree-collapse'),
  usbTreeCopy: document.getElementById('usb-tree-copy'),
  usbTreeRefresh: document.getElementById('usb-tree-refresh'),
  usbTreeViewDevices: document.getElementById('usb-tree-view-devices'),
  usbTreeViewTopology: document.getElementById('usb-tree-view-topology'),
  usbTreeEmptyPorts: document.getElementById('usb-tree-empty-ports'),
  usbTreeLegend: document.getElementById('usb-tree-legend'),
  // Open-session tabs in the terminal head
  terminalSessionTabs: document.getElementById('terminal-session-tabs'),
  // Decode popup
  decodeToggleBtn: document.getElementById('decode-toggle'),
  decodePopup: document.getElementById('decode-popup'),
  decodePopupResults: document.getElementById('decode-popup-results'),
  decodePopupCloseBtn: document.getElementById('decode-popup-close'),
  decodePopupPinBtn: document.getElementById('decode-popup-pin'),
  // Log Monitor
  logMonitorToggle: document.getElementById('log-monitor-toggle'),
  logMonitorExport: document.getElementById('log-monitor-export'),
  logMonitorKeywordInput: document.getElementById('log-monitor-keyword-input'),
  logMonitorAddBtn: document.getElementById('log-monitor-add-btn'),
  logMonitorCaseSensitive: document.getElementById('log-monitor-case-sensitive'),
  logMonitorIsRegex: document.getElementById('log-monitor-is-regex'),
  logMonitorContextWindow: document.getElementById('log-monitor-context-window'),
  logMonitorKeywordList: document.getElementById('log-monitor-keyword-list'),
  logMonitorStats: document.getElementById('log-monitor-stats'),
  logMonitorHitCount: document.getElementById('log-monitor-hit-count'),
  logMonitorLineCount: document.getElementById('log-monitor-line-count'),
  logMonitorDroppedCount: document.getElementById('log-monitor-dropped-count'),
  logMonitorReportDirToggle: document.getElementById('log-monitor-report-dir-toggle'),
  trackHits: document.getElementById('track-hits'),
  trackRail: document.getElementById('track-rail'),
  logMonitorStatus: document.getElementById('log-monitor-status'),
  logMonitorLastMatch: document.getElementById('log-monitor-last-match'),
  logMonitorClear: document.getElementById('log-monitor-clear'),
  logMonitorLoadObserve: document.getElementById('log-monitor-load-observe'),
  observeFileInput: document.getElementById('observe-file-input'),
  // Auto Reply
  autoReplyEnabled: document.getElementById('auto-reply-enabled'),
  autoReplyPatternInput: document.getElementById('auto-reply-pattern-input'),
  autoReplyResponseInput: document.getElementById('auto-reply-response-input'),
  autoReplyPressEnter: document.getElementById('auto-reply-press-enter'),
  autoReplyIsRegex: document.getElementById('auto-reply-is-regex'),
  autoReplyCaseSensitive: document.getElementById('auto-reply-case-sensitive'),
  autoReplyDelayInput: document.getElementById('auto-reply-delay-input'),
  autoReplyAutoSend: document.getElementById('auto-reply-auto-send'),
  autoReplyAddBtn: document.getElementById('auto-reply-add-btn'),
  autoReplyRuleList: document.getElementById('auto-reply-rule-list'),
  autoReplySidebarRules: document.getElementById('auto-reply-sidebar-rules'),
  autoReplyManage: document.getElementById('auto-reply-manage'),
  autoReplyCancelEdit: document.getElementById('auto-reply-cancel-edit'),
  autoReplyEditorError: document.getElementById('auto-reply-editor-error'),
  settingAutoReplyStatus: document.getElementById('setting-auto-reply-status'),
  autoReplyStatus: document.getElementById('auto-reply-status'),
  autoReplySentCount: document.getElementById('auto-reply-sent-count'),
  autoReplyPending: document.getElementById('auto-reply-pending'),
  autoReplySidebarPending: document.getElementById('auto-reply-sidebar-pending'),
  autoReplyLast: document.getElementById('auto-reply-last'),
  autoReplyClear: document.getElementById('auto-reply-clear'),
  autoReplyDefaults: document.getElementById('auto-reply-defaults-btn'),
  analysisDetail: document.getElementById('analysis-detail'),
};

// These four are the ACTIVE session's terminal.
let xterm = null;
let xtermFit = null;
let xtermResizeObserver = null;
let xtermViewportEl = null;
let lineNumberRefreshFrame = 0;
let consoleRenderFrame = 0;
let terminalDataFlushTimer = 0;
const terminalDataQueue = new Map();
const serialTimestampStates = new Map();
let lastLineNumberHtml = '';
const logMonitorHighlights = new Map();
const logMonitorWriteQueues = new WeakMap();

const nsModal = {
  el: null,
  title: null,
  portList: null,
  recentWrap: null,
  recentList: null,
  selectedInfo: null,
  selectedLabel: null,
  saveBtn: null,
  connectBtn: null,
  baudSelect: null,
  bytesizeSelect: null,
  paritySelect: null,
  stopbitsSelect: null,
  lineSelect: null,
  rtsctsToggle: null,
  xonxoffToggle: null,
  selectedPort: '',
  ports: [],
  groups: [],
  devicesWithoutPorts: [],
  portSignature: '',
  sessionType: 'serial',
  editingRecentKey: '',
  sessionName: null,
  // The user typed into the name field, so picking a target must not refill it.
  nameTouched: false,
  // SSH fields
  sshHost: null,
  sshPort: null,
  sshUser: null,
  sshAuthMethod: null,
  sshPassword: null,
  sshKeyFile: null,
  sshCommand: null,
  sshStrictCheck: null,
  sshGetPty: null,
  sshBrowseFilesBtn: null,
  sshSummaryText: null,
  // Telnet fields
  telnetHost: null,
  telnetPort: null,
  telnetUser: null,
  telnetPassword: null,
  telnetCommand: null,
  telnetPrompt: null,
  telnetLoginPrompt: null,
  telnetPasswordPrompt: null,
  telnetEncoding: null,
  // RDP fields
  rdpHost: null,
  rdpPort: null,
  rdpUser: null,
  rdpPassword: null,
  rdpFullscreen: null,
  rdpCommandDisplay: null,
  rdpCommandText: null,
};

// sessionId → { xterm, xtermFit, observer, vpEl, slot, text, logEntries, nextLogLineNo, streamRemainder }
const terminalMap = new Map();
let nsModalPollTimer = null;

// The version shows once, bottom-right in the status bar. The top bar stays
// icon + wordmark only so the workspace keeps the vertical space.
if (window.probexDesktop && els.footerVersion) {
  els.footerVersion.textContent = `v${window.probexDesktop.appVersion}`;
}

boot();

async function boot() {
  refreshSettingsElementRefs();
  setAppTheme(window.probexDesktop?.initialTheme, { persist: false });
  setAppLanguage(window.probexDesktop?.initialLanguage, { persist: false });
  bindUi();
  bindSidebarAccordion();
  // The sidebar opens as the menu, and that has to be true of the tree itself,
  // not of the profile: loadProfile() runs much later and only reaches
  // applyAppSettings() if the API answers, so a server that is slow or down
  // would otherwise leave the column a stack of open blocks -- the thing the
  // accordion exists to stop. index.html ships the same classes, so this is
  // normally a no-op that keeps state and markup in agreement.
  setBlockExpanded('');
  updateMasterCollapseButton();
  bindMasterCollapseButton();
  state.rawHighlightRules = DEFAULT_HIGHLIGHT_RULES.map(rule => ({ ...rule }));
  loadHighlightRules(state.rawHighlightRules);

  // Apply initial collapsed state for AI panel
  if (state.aiPanelCollapsed) {
    els.appShell?.classList.add('ai-panel-collapsed');
  }

  initXterm();
  initSidebarResize();
  initAiPanelResize();
  // After initXterm: the dock's first layout calls fitAllTerminals(), which
  // needs the terminal map to exist, and before loadProfile() can reach
  // applyAppSettings -- the listeners applyAnalysisDockChrome depends on.
  initAnalysisDock();
  initWindowResizeHandler();
  initNewSessionModal();
  updateFxConnectionStatus();
  syncAtPanelButton();
  setTerminalTimestamps(false, { persist: false });
  updateFooterStatus();
  appendTerminal('[app] probeX desktop shell is ready.');
  appendTerminal('[app] Local API: ' + apiBaseUrl);

  // Verify the API server is reachable
  try {
    const health = await requestJson('/api/health');
    appendTerminal(`[app] API server v${health.version} on port ${health.apiPort}, platform ${health.platform}`);
    if (health.cliSource) { appendTerminal(`[app] CLI from bundled Python source: ${health.cliSource}`); }
    if (els.dataDirPath) { els.dataDirPath.textContent = health.dataDir || '—'; }
    console.log('[boot] API health check passed:', health);
  } catch (error) {
    const errMsg = `API server unreachable at ${apiBaseUrl}: ${error.message}`;
    appendTerminal(`[app] WARNING: ${errMsg}`);
    appendTerminal('[app] Capture and analysis will not work until the API server is running.');
    console.error('[boot] API health check failed:', error.message);
  }

  appendTerminal('[app] Refreshing serial ports...');

  connectSocket();

  // Bind manage modal events once
  initQcManageModal();

  await loadProfile();
  writeToTerminals(`${appTerminalNotice('probeX interactive terminal ready.')}\r\n`);
  await refreshPorts();
  startHomePortsWatch();
  startUsbHotplugWatch();
  await refreshSessions();
  await loadRecentSessions();
  await loadRecordings();
  await refreshContexts();

  // The app opens on the quick-navigation home view: state.activeTab starts
  // there and bindUi()'s setActiveTab already put it on screen, so all that is
  // left is repainting it with what the refreshes above fetched. The session
  // drawer stays shut on boot — the home view's Sessions panel lists the same
  // recents, and opening both would put the list on screen twice.
  renderHomeView();

  // Populate the editor preference UI + context menu (non-blocking).
  void detectAvailableEditors(false);
}

function refreshSettingsElementRefs() {
  els.settingThemeChoices = document.getElementById('setting-theme-choices');
  els.settingLanguage = document.getElementById('setting-language');
  els.settingsNav = document.getElementById('settings-nav');
  els.settingsContent = document.getElementById('settings-content');
  els.settingsSearchInput = document.getElementById('settings-search-input');
  els.settingsEmptyNote = document.getElementById('settings-empty-note');
  els.exportDirInput = document.getElementById('export-dir-input');
  els.settingAutoOpenAtPanel = document.getElementById('setting-auto-open-at-panel');
  els.settingAtPanelVisible = document.getElementById('setting-at-panel-visible');
  els.settingAutoReconnect = document.getElementById('setting-auto-reconnect');
  els.settingReconnectDelay = document.getElementById('setting-reconnect-delay');
  els.settingExplorerDragStageMb = document.getElementById('setting-explorer-drag-stage-mb');
  els.settingReconnectAttempts = document.getElementById('setting-reconnect-attempts');
  els.highlightRulesCard = document.getElementById('highlight-rules-card');
  els.highlightRulesHead = document.getElementById('highlight-rules-head');
  els.highlightRulesCount = document.getElementById('highlight-rules-count');
  els.highlightRulesList = document.getElementById('highlight-rules-list');
  els.highlightAddRule = document.getElementById('highlight-add-rule');
  els.highlightCollapseBtn = document.getElementById('highlight-collapse-btn');
  els.editorDefaultSelect = document.getElementById('editor-default-select');
  els.editorCustomPath = document.getElementById('editor-custom-path');
  els.editorDetectBtn = document.getElementById('editor-detect-btn');
  els.editorTestBtn = document.getElementById('editor-test-btn');
  els.editorTestStatus = document.getElementById('editor-test-status');
  els.editorAvailabilityList = document.getElementById('editor-availability-list');
  els.fileContextMenu = document.getElementById('file-context-menu');
  els.lineJumpBar = document.getElementById('line-jump-bar');
  els.lineJumpInput = document.getElementById('line-jump-input');
  els.lineJumpRange = document.getElementById('line-jump-range');
  els.lineJumpGoBtn = document.getElementById('line-jump-go');
  els.lineJumpCloseBtn = document.getElementById('line-jump-close');
  els.lineJumpMarker = document.getElementById('line-jump-marker');
  els.findBar = document.getElementById('find-bar');
  els.findInput = document.getElementById('find-input');
  els.findStatus = document.getElementById('find-status');
  els.findPrevBtn = document.getElementById('find-prev');
  els.findNextBtn = document.getElementById('find-next');
  els.findCloseBtn = document.getElementById('find-close');
  els.lineContextMenu = document.getElementById('line-context-menu');
  els.sessionContextMenu = document.getElementById('session-context-menu');
}

// Title bar buttons for the frameless Linux/Windows window. The bridge only exists in
// the desktop shell, so every call is optional-chained — in a plain browser (or
// on a platform that keeps its native frame) the bar stays inert but harmless.
function bindWindowControls() {
  const bridge = window.probexDesktop;
  if (!bridge?.hasCustomTitleBar) {
    return;
  }

  const actions = {
    minimize: () => bridge.minimizeWindow?.(),
    maximize: () => bridge.toggleMaximizeWindow?.(),
    close: () => bridge.closeWindow?.(),
  };

  document.querySelectorAll('[data-window-action]').forEach((button) => {
    const action = actions[button.dataset.windowAction];
    if (action) {
      button.addEventListener('click', () => void action());
    }
  });

  const maximizeButton = document.querySelector('.window-dot-maximize');
  const applyMaximizedState = (maximized) => {
    if (!maximizeButton) {
      return;
    }
    setButtonIcon(maximizeButton, maximized ? 'restore' : 'square');
    maximizeButton.title = maximized ? 'Restore' : 'Maximize';
    maximizeButton.setAttribute('aria-label', maximized ? 'Restore' : 'Maximize');
  };

  bridge.onWindowStateChange?.((windowState) => applyMaximizedState(Boolean(windowState?.maximized)));
  // Promise.resolve so a bridge without the method (undefined, not a promise)
  // cannot turn a cosmetic icon into a startup exception.
  Promise.resolve(bridge.isWindowMaximized?.())
    .then((maximized) => applyMaximizedState(Boolean(maximized)))
    .catch(() => { /* the icon is cosmetic; leave it on the default */ });
}

// ── Application menu bar ──────────────────────────────────────────────
//
// The custom (Linux/Windows) title bar's File / Edit / View / Terminal / Navigate / Help
// row. It is drawn here rather than left to Electron because the window is
// frameless (the native menu is never visible) and because every native
// accelerator would shadow a key the serial device needs -- see app-menu.js for
// that reasoning. Nothing below registers an accelerator: the shortcut column
// only reports bindings that already exist in APP_SHORTCUTS and the terminal
// clipboard rules. The menu is click-driven, like the title bar it sits in.
//
// `appMenu.items` (declared at the top, with the other boot-time constants) is
// the model that was rendered, kept so a later click resolves the same
// disabled/checked state the user saw rather than rebuilding it against a state
// that moved.

function appMenuModifier() {
  return APP_PLATFORM === 'darwin' ? 'Cmd' : 'Ctrl';
}

function appMenuCombo(key, { shift = false } = {}) {
  return `${appMenuModifier()}+${shift ? 'Shift+' : ''}${key}`;
}

function appMenuSeparator() {
  return { separator: true };
}

function appMenuItem(id, label, run, extra = {}) {
  return { id, label, run, disabled: false, checked: false, ...extra };
}

/**
 * The element that would receive typed text, or null.
 *
 * xterm's helper textarea is deliberately excluded: it is a TEXTAREA, but the
 * user is not editing text there -- treating it as one would turn Edit → Paste
 * into an insertion into an invisible box instead of the terminal's own paste
 * path.
 */
function editableElementFrom(target) {
  if (!target || typeof target !== 'object') { return null; }
  if (els.xtermHost && typeof els.xtermHost.contains === 'function' && els.xtermHost.contains(target)) {
    return null;
  }
  if (target.isContentEditable) { return target; }
  const tag = String(target.tagName || '').toUpperCase();
  if (tag === 'TEXTAREA') { return target; }
  if (tag === 'INPUT') {
    const type = String(target.type || 'text').toLowerCase();
    return ['checkbox', 'radio', 'button', 'submit', 'reset', 'file', 'range', 'color', 'hidden'].includes(type)
      ? null
      : target;
  }
  return null;
}

function activeEditableElement() {
  return editableElementFrom(document.activeElement);
}

/**
 * The field the Edit menu should act on.
 *
 * Not `document.activeElement`: opening the menu focuses its trigger and
 * clicking an item focuses that item, so by the time a command runs the live
 * activeElement is a menu button. `bindAppMenu` tracks the last editable
 * element that really held focus, keeps it while focus is inside the menu, and
 * clears it the moment focus lands anywhere else. The visibility check drops a
 * target that has since been hidden (a closed editor or dialog), so an enabled
 * Undo cannot fire into a field the user can no longer see.
 */
function appMenuEditTarget() {
  // A field that still holds focus is authoritative. Normally focusin recorded
  // it already, but a programmatic open -- or a focus() in a window the window
  // manager has not focused -- can move activeElement without dispatching
  // focusin. Once the menu takes focus this yields null and the tracked target
  // below is what keeps the command pointed at the field.
  const active = activeEditableElement();
  if (active) {
    appMenu.editTarget = active;
    return active;
  }
  const target = appMenu.editTarget;
  if (!target) { return null; }
  if (target.isConnected === false) {
    appMenu.editTarget = null;
    return null;
  }
  if (typeof target.getClientRects === 'function' && target.getClientRects().length === 0) {
    return null;
  }
  return target;
}

function appMenuEditorOpen() {
  return Boolean(state.editor.open && !state.editor.loading && !state.editor.local);
}

// Clipboard text for Edit → Paste inside a field. The preload bridge is tried
// first because it needs no permission prompt; navigator.clipboard is the
// browser fallback, so a plain file:// load still works.
async function readClipboardTextForPaste() {
  if (window.probexDesktop?.readClipboardText) {
    try {
      return await window.probexDesktop.readClipboardText();
    } catch { /* fall through to the web API */ }
  }
  if (navigator.clipboard?.readText) {
    try {
      return await navigator.clipboard.readText();
    } catch { /* nothing left to try */ }
  }
  return '';
}

function insertTextIntoEditable(target, text) {
  if (!target || !text) { return false; }
  target.focus();
  if (document.execCommand('insertText', false, text)) {
    return true;
  }
  // execCommand is deprecated and can decline a plain <input>; the direct
  // splice keeps paste working there, and the input event is what marks the
  // editor dirty and mirrors the value into state.
  const tag = String(target.tagName || '').toUpperCase();
  if (tag === 'TEXTAREA' || tag === 'INPUT') {
    const start = Number.isFinite(target.selectionStart) ? target.selectionStart : target.value.length;
    const end = Number.isFinite(target.selectionEnd) ? target.selectionEnd : start;
    target.value = target.value.slice(0, start) + text + target.value.slice(end);
    const caret = start + text.length;
    if (typeof target.setSelectionRange === 'function') { target.setSelectionRange(caret, caret); }
    target.dispatchEvent(new Event('input', { bubbles: true }));
    return true;
  }
  return false;
}

async function pasteClipboardIntoEditable(target) {
  const text = await readClipboardTextForPaste();
  insertTextIntoEditable(target, text);
}

/**
 * Edit-menu commands. The terminal and a text field need different verbs, and
 * the focused element is what chooses between them: there is no global "undo"
 * for a scrollback, and execCommand cannot reach xterm.
 */
function runAppMenuEdit(action) {
  const editable = appMenuEditTarget();
  if (!editable) {
    // Undo/redo have no terminal equivalent -- the scrollback is a record of
    // what the device already sent, not an editing history.
    if (action === 'undo' || action === 'redo') { return false; }
    return runTerminalClipboardAction(action);
  }
  if (action === 'paste') {
    void pasteClipboardIntoEditable(editable);
    return true;
  }
  if (action === 'select-all') {
    editable.focus();
    if (typeof editable.select === 'function') {
      editable.select();
      return true;
    }
    return document.execCommand('selectAll');
  }
  editable.focus();
  return document.execCommand(action);
}

function runAppMenuNavigate(action) {
  if (action === 'sessions') {
    // Opening, not toggling: the rail button is a toggle, but choosing
    // Navigate → Sessions while the drawer is already open should leave it
    // open rather than close the thing the user asked for.
    if (els.sessionDrawer?.classList.contains('hidden')) {
      void runRailAction('sessions');
    }
    return;
  }
  if (action === 'explorer') {
    if (state.sidebarExpandedBlock !== 'sidebar-explorer') {
      void runRailAction('explorer');
    }
    return;
  }
  if (action === 'settings') {
    openSettingsModal();
    highlightRailAction('settings');
    return;
  }
  if (action === 'analysis') {
    // Opening, not toggling: the rail button is a toggle, but choosing
    // Navigate → Analysis while the panel is already open should leave it
    // open. The workspace keeps its mode, so no rail light moves.
    openAnalysisDock();
    return;
  }
  setActiveTab(action);
  highlightRailAction(action);
}

function buildShortcutReference() {
  const terminal = (key) => terminalShortcutLabel(key);
  return [
    {
      title: 'Terminal',
      rows: [
        { label: 'Find in terminal', keys: terminal('F') },
        { label: 'Clear terminal', keys: terminal('L') },
        { label: 'Go to line', keys: terminal('G') },
        { label: 'Focus command input', keys: terminal('K') },
        { label: 'Send command', keys: appMenuCombo('Enter') },
        { label: 'Copy selection', keys: terminal('C') },
        { label: 'Paste', keys: terminal('V') },
        { label: 'Select all', keys: terminal('A') },
        { label: 'Zoom in / out / reset', keys: `${appMenuCombo('=')} / ${appMenuCombo('-')} / ${appMenuCombo('0')}` },
      ],
    },
    {
      title: 'Workspace',
      rows: [
        { label: 'Command palette', keys: terminal('P') },
        { label: 'Terminal view', keys: terminal('1') },
        { label: 'Analysis panel', keys: terminal('2') },
        { label: 'Settings', keys: terminal('3') },
        { label: 'Scan log for failures', keys: appMenuCombo('S', { shift: true }) },
        { label: 'Toggle log monitor', keys: appMenuCombo('M', { shift: true }) },
        { label: 'Save editor file', keys: appMenuCombo('S') },
        { label: 'Reload window', keys: appMenuCombo('R', { shift: true }) },
        { label: 'Developer tools', keys: appMenuCombo('I', { shift: true }) },
        { label: 'Close window', keys: appMenuCombo('W', { shift: true }) },
        { label: 'Quit probeX', keys: appMenuCombo('Q', { shift: true }) },
      ],
    },
  ];
}

/**
 * The whole menu as data. Kept separate from the DOM so the entries and their
 * enable/check state can be asserted by a test, and so a menu opened from the
 * keyboard is built by exactly the same code as one opened by a click.
 */
function buildAppMenuModel() {
  const editorOpen = appMenuEditorOpen();
  const hasSession = Boolean(state.sessionId);
  const editable = appMenuEditTarget();
  const terminalSelection = activeTerminalHasSelection();
  const hasBridge = Boolean(window.probexDesktop?.hasCustomTitleBar);
  const canFullScreen = Boolean(window.probexDesktop?.toggleFullScreen);
  const canDevTools = Boolean(window.probexDesktop?.toggleDevTools);
  // With a field focused its editing keys are Chromium's bare Ctrl+X/C/V/A on
  // every platform; the Shift spellings are what the terminal needs so a bare
  // Ctrl+<letter> still reaches the device. The menu advertises whichever one
  // the user's current target actually answers to.
  const editShortcut = (key) => (editable ? appMenuCombo(key) : terminalShortcutLabel(key));

  return [
    {
      id: 'file',
      label: 'File',
      items: [
        // The session dialogs do not focus a control themselves. Restoring the
        // terminal behind the dialog would let keystrokes reach the device, so
        // these deliberately leave focus where it was.
        appMenuItem('file-new-session', 'New Session…', () => void openNewSessionModal(), { restoreFocus: false }),
        appMenuItem('file-new-ssh', 'New SSH Session…', () => void openNewSessionModal('ssh'), { restoreFocus: false }),
        appMenuItem('file-new-telnet', 'New Telnet Session…', () => void openNewSessionModal('telnet'), { restoreFocus: false }),
        appMenuItem('file-new-rdp', 'New RDP Session…', () => void openNewSessionModal('rdp'), { restoreFocus: false }),
        appMenuSeparator(),
        appMenuItem('file-close-session', 'Close Session', () => void closeSession(), { disabled: !hasSession }),
        appMenuItem('file-disconnect', 'Disconnect', () => void disconnectPort(), { disabled: !hasSession }),
        appMenuSeparator(),
        appMenuItem('file-save', 'Save File', () => void saveEditorFile(), {
          shortcut: appMenuCombo('S'),
          disabled: !editorOpen,
        }),
        appMenuSeparator(),
        appMenuItem('file-export-log', 'Export Terminal Log…', () => void exportTerminalLog()),
        appMenuItem('file-export-prompt', 'Export AI Prompt…', () => void exportAiPrompt()),
        appMenuItem('file-export-config', 'Export Configuration…', () => void exportConfigBundle()),
        appMenuItem('file-import-config', 'Import Configuration…', () => els.configFileInput?.click()),
        appMenuSeparator(),
        appMenuItem('file-close-window', 'Close Window', () => window.probexDesktop?.closeWindow?.(),
          { shortcut: appMenuCombo('W', { shift: true }), disabled: !hasBridge }),
        appMenuItem('file-quit', 'Quit probeX', () => window.probexDesktop?.quitApp?.(),
          { shortcut: appMenuCombo('Q', { shift: true }), disabled: !window.probexDesktop?.quitApp }),
      ],
    },
    {
      id: 'edit',
      label: 'Edit',
      items: [
        appMenuItem('edit-undo', 'Undo', () => runAppMenuEdit('undo'), {
          shortcut: appMenuCombo('Z'),
          disabled: !editable,
        }),
        appMenuItem('edit-redo', 'Redo', () => runAppMenuEdit('redo'), {
          shortcut: appMenuCombo('Z', { shift: true }),
          disabled: !editable,
        }),
        appMenuSeparator(),
        appMenuItem('edit-cut', 'Cut', () => runAppMenuEdit('cut'), {
          shortcut: editShortcut('X'),
          disabled: !editable && !terminalSelection,
        }),
        appMenuItem('edit-copy', 'Copy', () => runAppMenuEdit('copy'), {
          shortcut: editShortcut('C'),
          disabled: !editable && !terminalSelection,
        }),
        appMenuItem('edit-paste', 'Paste', () => runAppMenuEdit('paste'), {
          shortcut: editShortcut('V'),
        }),
        appMenuItem('edit-select-all', 'Select All', () => runAppMenuEdit('select-all'), {
          shortcut: editShortcut('A'),
        }),
        appMenuSeparator(),
        appMenuItem('edit-find', 'Find in Terminal…', openFindBar, {
          shortcut: terminalShortcutLabel('F'),
        }),
        appMenuItem('edit-clear-terminal', 'Clear Terminal', clearTerminals, {
          shortcut: terminalShortcutLabel('L'),
        }),
        appMenuItem('edit-clear-range', 'Clear Line Selections', () => {
          clearLineSelection();
          syncLineSelectionControls();
        }, { disabled: !state.lineSelection.active }),
      ],
    },
    {
      id: 'view',
      label: 'View',
      items: [
        appMenuItem('view-toggle-sidebar', 'Sidebar', toggleSidebar, {
          checked: !state.sidebarCollapsed,
        }),
        appMenuItem('view-toggle-at', 'AT Command Panel', () => {
          setAtPanelVisible(!state.atPanelVisible);
          void saveProfile();
        }, { checked: state.atPanelVisible }),
        appMenuItem('view-toggle-ai', 'AI Assistant Panel', toggleConsolePanel, {
          checked: !state.aiPanelCollapsed,
        }),
        appMenuSeparator(),
        appMenuItem('view-zoom-in', 'Zoom In', () => applyTerminalZoomAction('in'), {
          shortcut: appMenuCombo('='),
        }),
        appMenuItem('view-zoom-out', 'Zoom Out', () => applyTerminalZoomAction('out'), {
          shortcut: appMenuCombo('-'),
        }),
        appMenuItem('view-zoom-reset', 'Reset Zoom', () => applyTerminalZoomAction('reset'), {
          shortcut: appMenuCombo('0'),
        }),
        appMenuSeparator(),
        appMenuItem('view-fullscreen', 'Toggle Full Screen', () => window.probexDesktop?.toggleFullScreen?.(),
          { shortcut: 'F11', disabled: !canFullScreen }),
        appMenuItem('view-devtools', 'Toggle Developer Tools', () => window.probexDesktop?.toggleDevTools?.(),
          { shortcut: appMenuCombo('I', { shift: true }), disabled: !canDevTools }),
      ],
    },
    {
      id: 'terminal',
      label: 'Terminal',
      items: [
        appMenuItem('terminal-new-session', 'New Session…', () => void openNewSessionModal(), { restoreFocus: false }),
        appMenuSeparator(),
        appMenuItem('terminal-clear', 'Clear Terminal', clearTerminals, {
          shortcut: terminalShortcutLabel('L'),
        }),
        appMenuItem('terminal-find', 'Find in Terminal…', openFindBar, {
          shortcut: terminalShortcutLabel('F'),
        }),
        appMenuItem('terminal-go-to-line', 'Go to Line…', () => openLineJumpBar(0), {
          shortcut: terminalShortcutLabel('G'),
        }),
        appMenuSeparator(),
        appMenuItem('terminal-focus-input', 'Focus Command Input', () => { runAppShortcut('focus-input'); }, {
          shortcut: terminalShortcutLabel('K'),
        }),
        appMenuItem('terminal-send', 'Send Command', () => void sendCommand(), {
          shortcut: appMenuCombo('Enter'),
        }),
        appMenuSeparator(),
        appMenuItem('terminal-scan', 'Scan Log for Failures', () => void scanCurrentLog(), {
          shortcut: appMenuCombo('S', { shift: true }),
        }),
        appMenuItem('terminal-monitor', 'Toggle Log Monitor', logMonitorToggle, {
          shortcut: appMenuCombo('M', { shift: true }),
        }),
        appMenuItem('terminal-auto-reply', 'Toggle Auto Reply', autoReplyToggle, {
          disabled: !autoReplyHasUsableRules(),
        }),
      ],
    },
    {
      id: 'navigate',
      label: 'Navigate',
      items: [
        appMenuItem('navigate-home', 'Home', () => runAppMenuNavigate('home')),
        appMenuItem('navigate-sessions', 'Sessions', () => runAppMenuNavigate('sessions')),
        appMenuItem('navigate-terminal', 'Terminal', () => runAppMenuNavigate('terminal'), {
          shortcut: terminalShortcutLabel('1'),
        }),
        appMenuItem('navigate-explorer', 'Explorer', () => runAppMenuNavigate('explorer')),
        appMenuItem('navigate-analysis', 'Analysis Panel', () => runAppMenuNavigate('analysis'), {
          shortcut: terminalShortcutLabel('2'),
        }),
        appMenuItem('navigate-iperf', 'iPerf3', () => runAppMenuNavigate('iperf')),
        appMenuItem('navigate-sms-pdu', 'SMS PDU', () => runAppMenuNavigate('sms-pdu')),
        appMenuItem('navigate-file-xfer', 'File Transfer', () => runAppMenuNavigate('file-xfer')),
        appMenuItem('navigate-editor', 'Editor', () => runAppMenuNavigate('editor')),
        appMenuItem('navigate-usb-tree', 'USB Device Tree', () => runAppMenuNavigate('usb-tree')),
        appMenuItem('navigate-settings', 'Settings', () => runAppMenuNavigate('settings'), {
          shortcut: terminalShortcutLabel('3'),
          // The settings dialog takes focus into its own search field; handing
          // it back to the terminal underneath would let keystrokes reach the
          // device while the modal is up.
          restoreFocus: false,
        }),
        appMenuSeparator(),
        appMenuItem('navigate-palette', 'Command Palette…', openCommandPalette, {
          shortcut: terminalShortcutLabel('P'),
        }),
      ],
    },
    {
      id: 'help',
      label: 'Help',
      items: [
        appMenuItem('help-shortcuts', 'Keyboard Shortcuts', openShortcutsModal),
        appMenuSeparator(),
        appMenuItem('help-about', 'About probeX', openAboutModal),
      ],
    },
  ];
}

function buildAppMenuMarkup(items) {
  return items.map((item, index) => {
    if (item.separator) {
      return '<div class="app-menu-separator" role="separator"></div>';
    }
    const checked = item.checked ? iconMarkup('check') : '';
    const key = item.shortcut
      ? `<span class="app-menu-key">${escapeHtml(item.shortcut)}</span>`
      : '';
    return `<button type="button" class="app-menu-item" role="menuitem"`
      + ` data-app-menu-index="${index}"${item.disabled ? ' disabled aria-disabled="true"' : ''}>`
      + `<span class="app-menu-check">${checked}</span>`
      + `<span class="app-menu-label">${escapeHtml(item.label)}</span>${key}</button>`;
  }).join('');
}

function appMenuFocusableButtons() {
  if (!els.appMenuPopup?.querySelectorAll) { return []; }
  return Array.from(els.appMenuPopup.querySelectorAll('[data-app-menu-index]:not(:disabled)'));
}

function moveAppMenuFocus(delta) {
  const buttons = appMenuFocusableButtons();
  if (!buttons.length) { return; }
  const current = buttons.indexOf(document.activeElement);
  const next = current < 0
    ? (delta > 0 ? 0 : buttons.length - 1)
    : (current + delta + buttons.length) % buttons.length;
  buttons[next].focus();
}

function focusAppMenuEdge(last) {
  const buttons = appMenuFocusableButtons();
  if (!buttons.length) { return; }
  (last ? buttons[buttons.length - 1] : buttons[0]).focus();
}

function openAppMenu(name, { focusFirst = false } = {}) {
  if (!APP_MENU_NAMES.includes(name) || !els.appMenuPopup) { return; }
  // A trigger click or keyboard focus has already recorded the real target;
  // this fallback covers programmatic opens (shortcuts and tests).
  if (!appMenu.returnFocus) { appMenu.returnFocus = document.activeElement; }
  const model = buildAppMenuModel().find((menu) => menu.id === name);
  const anchor = els.appMenuBar?.querySelector?.(`[data-app-menu="${name}"]`);
  if (!model || !anchor) { return; }

  if (appMenu.anchor && appMenu.anchor !== anchor) {
    appMenu.anchor.setAttribute('aria-expanded', 'false');
  }
  appMenu.open = name;
  appMenu.anchor = anchor;
  appMenu.items = model.items;
  els.appMenuPopup.innerHTML = buildAppMenuMarkup(model.items);
  els.appMenuPopup.dataset.menu = name;
  els.appMenuPopup.classList.remove('hidden');
  anchor.setAttribute('aria-expanded', 'true');

  // Under the trigger, then shifted left only if it would leave the window.
  // Measured after the popup is shown: a long item label sets its width, and
  // the Help menu sits far enough right for that to matter.
  const left = Number(anchor.offsetLeft) || 0;
  els.appMenuPopup.style.left = `${left}px`;
  const width = Number(els.appMenuPopup.offsetWidth) || 0;
  const overflow = left + width - (window.innerWidth - 8);
  if (overflow > 0) {
    els.appMenuPopup.style.left = `${Math.max(8, left - overflow)}px`;
  }

  if (focusFirst) { moveAppMenuFocus(1); }
}

function closeAppMenu({ restoreFocus = false, focusTarget = null } = {}) {
  if (!appMenu.open) { return; }
  const anchor = appMenu.anchor;
  appMenu.open = '';
  appMenu.anchor = null;
  appMenu.items = [];
  appMenu.returnFocus = null;
  els.appMenuPopup?.classList.add('hidden');
  anchor?.setAttribute('aria-expanded', 'false');
  if (restoreFocus) {
    // Two callers with different destinations. Dismissing the menu (Escape, a
    // second click on the trigger) should leave focus on the trigger, exactly
    // where the keyboard was. Running an item hands focus back to the field or
    // terminal the menu was opened from, because leaving it on a title-bar
    // button means the next keystroke never reaches the terminal.
    const target = (focusTarget && focusTarget.isConnected !== false ? focusTarget : null)
      || anchor;
    if (target && typeof target.focus === 'function') { target.focus(); }
  }
}

function switchAppMenu(delta) {
  const index = APP_MENU_NAMES.indexOf(appMenu.open);
  if (index < 0) { return; }
  const next = (index + delta + APP_MENU_NAMES.length) % APP_MENU_NAMES.length;
  openAppMenu(APP_MENU_NAMES[next], { focusFirst: true });
}

function activateAppMenuItem(index) {
  const item = appMenu.items[index];
  if (!item || item.separator || item.disabled) { return; }
  // Restore before running the command: commands that focus their own target
  // (find bar, palette, dialogs) then win, and a plain toggle hands the
  // keyboard back to the terminal or editor the menu was opened from. Items
  // that open a dialog which does not focus itself opt out (see restoreFocus in
  // buildAppMenuModel), or a keystroke could reach the serial device through
  // the terminal left focused behind the dialog.
  const returnFocus = appMenu.returnFocus;
  closeAppMenu({ restoreFocus: item.restoreFocus !== false, focusTarget: returnFocus });
  if (typeof item.run === 'function') {
    const result = item.run();
    if (result && typeof result.catch === 'function') {
      result.catch(() => { /* the command reports its own failures */ });
    }
  }
}

function renderShortcutReference() {
  if (!els.shortcutsList) { return; }
  els.shortcutsList.innerHTML = buildShortcutReference().map((group) => `
    <section class="shortcut-group">
      <div class="shortcut-group-title">${escapeHtml(group.title)}</div>
      ${group.rows.map((row) => `
        <div class="shortcut-row">
          <span>${escapeHtml(row.label)}</span>
          <span class="shortcut-keys">${row.keys.split(' / ').map((combo) => combo
            .split('+')
            .map((part) => `<kbd>${escapeHtml(part)}</kbd>`)
            .join('+')).join(' / ')}</span>
        </div>`).join('')}
    </section>`).join('');
}

function openShortcutsModal() {
  renderShortcutReference();
  els.shortcutsModal?.classList.remove('hidden');
  els.shortcutsModalClose?.focus?.();
}

function closeShortcutsModal() {
  els.shortcutsModal?.classList.add('hidden');
}

function syncAboutModal() {
  const bridge = window.probexDesktop || {};
  const versions = bridge.versions || {};
  const platform = bridge.platform || APP_PLATFORM;
  const platformName = platform === 'win32' ? 'Windows' : platform === 'darwin' ? 'macOS' : 'Linux';
  if (els.aboutVersion) { els.aboutVersion.textContent = bridge.appVersion || '—'; }
  if (els.aboutPlatform) { els.aboutPlatform.textContent = platformName; }
  if (els.aboutElectron) { els.aboutElectron.textContent = versions.core || versions.electron || '—'; }
  if (els.aboutChromium) { els.aboutChromium.textContent = versions.webview || versions.chrome || '—'; }
}

function openAboutModal() {
  syncAboutModal();
  els.aboutModal?.classList.remove('hidden');
  els.aboutModalClose?.focus?.();
}

function closeAboutModal() {
  els.aboutModal?.classList.add('hidden');
}

function handleAppMenuKeydown(event) {
  if (!appMenu.open) {
    if (event.key === 'Escape' && els.shortcutsModal && !els.shortcutsModal.classList.contains('hidden')) {
      event.preventDefault();
      closeShortcutsModal();
      return;
    }
    if (event.key === 'Escape' && els.aboutModal && !els.aboutModal.classList.contains('hidden')) {
      event.preventDefault();
      closeAboutModal();
    }
    return;
  }

  const key = event.key;
  const handled = ['Escape', 'ArrowLeft', 'ArrowRight', 'ArrowDown', 'ArrowUp', 'Home', 'End', 'Enter', ' '].includes(key);
  if (!handled && key !== 'Tab') { return; }
  event.stopPropagation();

  if (key === 'Escape') {
    event.preventDefault();
    closeAppMenu({ restoreFocus: true });
    return;
  }
  if (key === 'ArrowLeft' || key === 'ArrowRight') {
    event.preventDefault();
    switchAppMenu(key === 'ArrowRight' ? 1 : -1);
    return;
  }
  if (key === 'ArrowDown' || key === 'ArrowUp') {
    event.preventDefault();
    moveAppMenuFocus(key === 'ArrowDown' ? 1 : -1);
    return;
  }
  if (key === 'Home' || key === 'End') {
    event.preventDefault();
    focusAppMenuEdge(key === 'End');
    return;
  }
  if (key === 'Enter' || key === ' ') {
    // Enter on a trigger is the browser's own click; only a focused menu item
    // needs help here.
    const target = document.activeElement;
    if (target && els.appMenuPopup?.contains?.(target) && typeof target.click === 'function') {
      event.preventDefault();
      target.click();
    }
    return;
  }
  // Tab: let the focus move on, but take the menu with it -- a popup floating
  // over whatever now has focus would describe the wrong target.
  closeAppMenu();
}

function bindAppMenu() {
  // The Edit menu describes the field the user was typing in, but opening the
  // menu focuses its trigger and clicking an item focuses that item. Track the
  // last editable element to hold focus and keep it while focus is inside the
  // menu; any other focus change means the field is no longer the target.
  document.addEventListener('focusin', (event) => {
    const target = event.target;
    const editable = editableElementFrom(target);
    if (editable) {
      appMenu.editTarget = editable;
      return;
    }
    if (els.appMenuBar?.contains?.(target) || els.appMenuPopup?.contains?.(target)) {
      return;
    }
    appMenu.editTarget = null;
  });

  document.querySelectorAll('[data-app-menu]').forEach((trigger) => {
    const name = trigger.dataset.appMenu;
    // mousedown precedes the browser's focus move, so this is the last moment
    // the field is still document.activeElement. The focus listener covers
    // opening the menu from the keyboard (Tab to the trigger, then Enter).
    trigger.addEventListener('mousedown', () => {
      if (!appMenu.open) {
        // mousedown precedes the browser's focus move, so activeElement is
        // still the field the user was typing in. Recording it here does not
        // depend on focusin having fired.
        appMenu.returnFocus = document.activeElement;
        const editable = activeEditableElement();
        if (editable) { appMenu.editTarget = editable; }
      }
    });
    trigger.addEventListener('focus', (event) => {
      if (!appMenu.returnFocus) {
        appMenu.returnFocus = event.relatedTarget || trigger;
      }
    });
    trigger.addEventListener('click', (event) => {
      event.preventDefault();
      event.stopPropagation();
      if (appMenu.open === name) {
        closeAppMenu({ restoreFocus: true });
      } else {
        openAppMenu(name);
      }
    });
    // Once one menu is open, sliding across the bar switches menus the way a
    // native menu bar does; a closed bar stays click-only so a stray hover
    // cannot open anything.
    trigger.addEventListener('mouseenter', () => {
      if (appMenu.open && appMenu.open !== name) {
        openAppMenu(name);
      }
    });
  });

  els.appMenuPopup?.addEventListener('click', (event) => {
    const item = event.target?.closest?.('[data-app-menu-index]');
    if (!item) { return; }
    activateAppMenuItem(Number(item.dataset.appMenuIndex));
  });

  // Capture phase: a menu key must not also reach the document's shortcut
  // handler, and Escape must close the menu before anything else claims it.
  document.addEventListener('keydown', handleAppMenuKeydown, true);

  document.addEventListener('click', (event) => {
    if (!appMenu.open) { return; }
    if (els.appMenuBar?.contains?.(event.target) || els.appMenuPopup?.contains?.(event.target)) {
      return;
    }
    closeAppMenu();
  });

  // The popup is anchored in window coordinates; a resize leaves it pointing at
  // a trigger that has moved, so close rather than reposition mid-gesture.
  window.addEventListener('resize', () => closeAppMenu());

  const dismiss = (modal, close) => {
    modal?.addEventListener('click', (event) => {
      if (event.target === modal) { close(); }
    });
  };
  els.shortcutsModalClose?.addEventListener('click', closeShortcutsModal);
  els.aboutModalClose?.addEventListener('click', closeAboutModal);
  dismiss(els.shortcutsModal, closeShortcutsModal);
  dismiss(els.aboutModal, closeAboutModal);
}

function bindAssistantDisclosures() {
  document.querySelectorAll('[data-aa-disclosure]').forEach((section) => {
    const toggle = section.querySelector('.aa-disclosure-toggle');
    const body = section.querySelector('.aa-disclosure-body');
    let pinned = false;
    let hovered = false;
    let hoverDismissed = false;
    const setExpanded = (expanded) => {
      body.hidden = !expanded;
      toggle.setAttribute('aria-expanded', String(expanded));
    };
    toggle.addEventListener('mouseenter', () => {
      hovered = true;
      if (!hoverDismissed) setExpanded(true);
    });
    section.addEventListener('mouseleave', () => {
      hovered = false;
      hoverDismissed = false;
      if (!pinned && !body.contains(document.activeElement)) setExpanded(false);
    });
    section.addEventListener('focusout', (event) => {
      if (!pinned && !section.contains(event.relatedTarget) && (!hovered || hoverDismissed)) {
        setExpanded(false);
      }
    });
    toggle.addEventListener('click', () => {
      pinned = !pinned;
      hoverDismissed = !pinned && hovered;
      setExpanded(pinned);
    });
  });
}

function bindUi() {
  bindWindowControls();
  bindAppMenu();
  document.getElementById('refresh-ports')?.addEventListener('click', refreshPorts);
  // Session control card actions delegated via els.sessionCtrlCards
  bindSessionCtrlCardDelegation();
  document.getElementById('send-command')?.addEventListener('click', sendCommand);
  // Quick Commands: management modal
  els.qcManageBtn?.addEventListener('click', openQcManageModal);
  els.qcAddNewBtn?.addEventListener('click', () => openQcEditor(null));
  els.qcSearch?.addEventListener('input', () => renderQuickCommands());
  els.closeSessionBtn?.addEventListener('click', closeSession);
  els.sendScriptBtn?.addEventListener('click', sendScript);
  els.importScriptBtn?.addEventListener('click', () => els.scriptFileInput?.click());
  els.scriptFileInput?.addEventListener('change', importScriptFromFile);
  bindSendFileHooks();
  els.configExportBtn?.addEventListener('click', () => void exportConfigBundle());
  els.configImportBtn?.addEventListener('click', () => els.configFileInput?.click());
  els.configFileInput?.addEventListener('change', (event) => {
    const file = event.target?.files?.[0];
    if (file) {
      void importConfigBundle(file);
      els.configFileInput.value = '';
    }
  });
  els.settingScrollback?.addEventListener('input', () => {
    updateScrollbackControl(els.settingScrollback.value);
  });
  els.settingScrollback?.addEventListener('change', () => {
    const value = clampScrollback(els.settingScrollback.value);
    updateScrollbackControl(value);
    state.profile.settings.scrollback = value;
    applyScrollbackToTerminals(value);
    void saveProfile();
  });
  els.settingTerminalFontSize?.addEventListener('change', () => {
    // setTerminalFontSize clamps and writes the input back, so a typed 500 lands
    // as 32 in the box rather than staying on screen as a value nothing honours.
    setTerminalFontSize(els.settingTerminalFontSize.value);
  });
  els.settingTerminalMarkersVisible?.addEventListener('change', () => {
    setTerminalMarkersVisible(els.settingTerminalMarkersVisible.checked, { persist: true });
  });
  els.settingThemeChoices?.addEventListener('change', (event) => {
    if (event.target?.name === 'app-theme' && event.target.checked) {
      setAppTheme(event.target.value);
    }
  });
  els.settingLanguage?.addEventListener('change', () => {
    setAppLanguage(els.settingLanguage.value);
  });
  els.terminalFontMinusBtn?.addEventListener('click', () => applyTerminalZoomAction('out'));
  els.terminalFontPlusBtn?.addEventListener('click', () => applyTerminalZoomAction('in'));
  els.settingTrackWindow?.addEventListener('change', () => {
    const value = clampTrackWindowSize(els.settingTrackWindow.value);
    els.settingTrackWindow.value = String(value);
    state.profile.settings.trackWindowSize = value;
    if (els.logMonitorContextWindow) { els.logMonitorContextWindow.value = String(value); }
    void saveProfile();
  });
  els.settingExplorerDragStageMb?.addEventListener('change', () => {
    const value = clampExplorerDragStageMb(els.settingExplorerDragStageMb.value);
    els.settingExplorerDragStageMb.value = String(value);
    state.profile.settings.explorerDragStageMb = value;
    // The staged copies were fetched under the old cap; drop them so nothing
    // stays behind that the new setting says should not be there.
    state.explorer.dragStage.clear();
    renderExplorerSelectionStatus();
    void saveProfile();
  });
  els.settingTrackReportDir?.addEventListener('change', () => {
    state.profile.settings.trackReportDir = String(els.settingTrackReportDir.value || '').trim();
    void saveProfile();
  });
  els.mcpCopyBtn?.addEventListener('click', () => void copyMcpSnippet());
  els.mcpWriteBtn?.addEventListener('click', () => void writeMcpConfig());
  els.openDataDirBtn?.addEventListener('click', () => void openAppPath('data'));
  els.openExportsDirBtn?.addEventListener('click', () => void openAppPath('exports'));
  void loadMcpInfo();
  els.logMonitorContextWindow?.addEventListener('change', () => {
    const value = clampTrackWindowSize(els.logMonitorContextWindow.value);
    els.logMonitorContextWindow.value = String(value);
    state.profile.settings.trackWindowSize = value;
    if (els.settingTrackWindow) { els.settingTrackWindow.value = String(value); }
    // The rail reads the window at render time, so existing markers stay valid
    // and simply re-lay-out.
    scheduleTrackRailRender();
  });
  els.exportTerminalLogBtn?.addEventListener('click', () => void exportTerminalLog());
  els.copyTerminalLogBtn?.addEventListener('click', () => void copyTerminalLog());
  els.openPaletteBtn?.addEventListener('click', openCommandPalette);
  els.toggleConsoleBtn?.addEventListener('click', toggleConsolePanel);
  els.settingAtPanelVisible?.addEventListener('change', () => {
    setAtPanelVisible(Boolean(els.settingAtPanelVisible?.checked));
    void saveProfile();
  });
  els.settingAutoOpenAtPanel?.addEventListener('change', () => {
    void saveProfile();
  });
  els.settingAutoReconnect?.addEventListener('change', () => {
    state.serialConfig.autoReconnect = Boolean(els.settingAutoReconnect?.checked);
    void saveProfile();
  });
  els.settingReconnectDelay?.addEventListener('change', () => {
    state.serialConfig.reconnectDelayMs = Math.max(250, Number(els.settingReconnectDelay?.value || 2200));
    void saveProfile();
  });
  els.settingReconnectAttempts?.addEventListener('change', () => {
    state.serialConfig.reconnectMaxAttempts = Math.max(1, Number(els.settingReconnectAttempts?.value || 5));
    void saveProfile();
  });
  els.clearLineSelectionHeadBtn?.addEventListener('click', () => {
    clearLineSelection();
    syncLineSelectionControls();
  });
  bindTerminalSessionTabs();

  bindPanelWheelBoundaries();
  bindActivityRail();
  bindLineNumberSelection();
  bindLineJump();
  bindFind();
  syncShortcutHints();
  bindSessionDrawerButtons();
  bindToolsDrawerButtons();
  bindHeaderToolbar();
  bindDecodePopup();

  els.terminalInput?.addEventListener('keydown', (event) => {
    if (event.key === 'Enter') {
      void sendCommand();
      return;
    }
    if (event.key === 'ArrowUp') {
      event.preventDefault();
      navigateCommandHistory(-1);
      return;
    }
    if (event.key === 'ArrowDown') {
      event.preventDefault();
      navigateCommandHistory(1);
    }
  });

  // Agent access: authorise ports for an outside agent and watch what it does.
  bindAssistantDisclosures();
  els.mcpAttachCreate?.addEventListener('click', () => void createMcpAttachment());
  els.mcpAttachRefresh?.addEventListener('click', () => void refreshAgentAccess());
  els.mcpAttachRevokeAll?.addEventListener('click', () => void revokeAllMcpAttachments());
  els.mcpAttachCopyHandover?.addEventListener('click', copyMcpAttachHandover);
  els.mcpAttachWhere?.addEventListener('change', () => {
    renderMcpAttachForm();
    if (els.mcpAttachWhere.value === 'remote') void refreshAgentAccess();
  });
  els.mcpAttachSsh?.addEventListener('change', () => {
    state.agentTunnelSsh = els.mcpAttachSsh.value;
    renderMcpAttachForm();
  });
  els.mcpAttachSshNew?.addEventListener('click', () => void openNewSessionModal('ssh'));
  els.mcpAttachSession?.addEventListener('change', renderMcpAttachForm);
  els.mcpAttachList?.addEventListener('change', (event) => {
    const select = event.target.closest?.('[data-mcp-attach-action="mode"]');
    if (!select) return;
    const attachId = String(select.dataset.attachId || '');
    const mode = select.value === 'write' ? 'write' : 'read';
    if (mode === 'write' && !confirm('Give this agent read + write access? It will be able to send bytes to its serial ports.')) {
      select.value = 'read';
      return;
    }
    void setMcpAttachmentMode(attachId, mode);
  });
  els.mcpAttachList?.addEventListener('click', (event) => {
    const button = event.target.closest?.('[data-mcp-attach-action]');
    if (!button) {
      return;
    }
    const attachId = String(button.dataset.attachId || '');
    if (button.dataset.mcpAttachAction === 'mode') return;
    if (button.dataset.mcpAttachAction === 'detach') {
      void detachMcpAttachment(attachId);
    } else if (button.dataset.mcpAttachAction === 'copy') {
      void copyMcpAttachmentHandover(attachId);
    } else if (button.dataset.mcpAttachAction === 'extend') {
      void extendMcpAttachment(attachId);
    }
  });
  els.aaSteps?.addEventListener('click', (event) => {
    const button = event.target.closest?.('[data-aa-copy]');
    if (button) copyAgentSetupStep(button.dataset.aaCopy);
  });
  els.aaOpenTrace?.addEventListener('click', () => openAnalysisDock('ai'));
  setInterval(() => {
    if (!state.aiPanelCollapsed) renderMcpAttachments();
  }, 15000);

  void refreshAgentAccess();

  // Hide quick command context menu on outside click
  document.addEventListener('click', () => hideQcContextMenu());

  els.textMode?.addEventListener('click', () => setSendMode('text'));
  els.hexMode?.addEventListener('click', () => setSendMode('hex'));

  els.consoleTabs.forEach((tab, index) => {
    tab.addEventListener('click', () => setConsoleTab(tab.dataset.consoleTab || 'output'));
    // The tablist is one stop in the tab order, not five: arrows move between
    // the views and select as they go (ARIA's automatic activation), Home/End
    // jump to the ends. Without this the roving tabindex would strand a
    // keyboard user on the selected tab: Tab would leave the strip entirely.
    tab.addEventListener('keydown', (event) => {
      const last = els.consoleTabs.length - 1;
      let next;
      if (event.key === 'ArrowRight') { next = index === last ? 0 : index + 1; }
      else if (event.key === 'ArrowLeft') { next = index === 0 ? last : index - 1; }
      else if (event.key === 'Home') { next = 0; }
      else if (event.key === 'End') { next = last; }
      else { return; }
      event.preventDefault();
      setConsoleTab(els.consoleTabs[next].dataset.consoleTab || 'output', { focus: true });
    });
  });

  els.paletteInput?.addEventListener('input', renderCommandPaletteList);
  els.paletteInput?.addEventListener('keydown', handlePaletteKeydown);
  els.paletteShell?.addEventListener('click', (event) => {
    if (event.target === els.paletteShell) {
      closeCommandPalette();
    }
  });
  els.settingsModalClose?.addEventListener('click', closeSettingsModal);
  els.settingsModal?.addEventListener('click', (event) => {
    if (event.target === els.settingsModal) {
      closeSettingsModal();
    }
  });
  // Settings categories: the nav and the group headers are delegation targets
  // so the section list can grow without new wiring per entry. The highlight
  // rules header opts out — it owns its fold through toggleHighlightCard().
  els.settingsNav?.addEventListener('click', (event) => {
    const item = event.target.closest('.settings-nav-item');
    if (item?.dataset.settingsSection) setSettingsSection(item.dataset.settingsSection);
  });
  els.settingsContent?.addEventListener('click', (event) => {
    const head = event.target.closest('.settings-group-head');
    if (!head || head.id === 'highlight-rules-head') return;
    const group = head.closest('.settings-group');
    if (!group) return;
    const collapsed = group.classList.toggle('is-collapsed');
    head.setAttribute('aria-expanded', collapsed ? 'false' : 'true');
  });
  els.settingsSearchInput?.addEventListener('input', () => {
    filterSettingsSections(els.settingsSearchInput.value);
  });
  els.settingsSearchInput?.addEventListener('keydown', (event) => {
    // Esc inside a populated search only clears the query; an empty search
    // lets it bubble so the modal's own Escape handler closes the dialog.
    if (event.key === 'Escape' && els.settingsSearchInput.value) {
      event.stopPropagation();
      els.settingsSearchInput.value = '';
      filterSettingsSections('');
    }
  });
  els.highlightAddRule?.addEventListener('click', addHighlightRule);
  els.highlightCollapseBtn?.addEventListener('click', toggleHighlightCard);
  els.highlightRulesHead?.addEventListener('click', toggleHighlightCard);

  // Log Monitor
  els.logMonitorAddBtn?.addEventListener('click', logMonitorAddKeyword);
  els.logMonitorKeywordInput?.addEventListener('keydown', (event) => {
    if (event.key === 'Enter') {
      event.preventDefault();
      logMonitorAddKeyword();
    }
  });
  els.logMonitorToggle?.addEventListener('click', logMonitorToggle);
  els.logMonitorExport?.addEventListener('click', () => void logMonitorExport());
  els.logMonitorClear?.addEventListener('click', logMonitorClear);
  els.logMonitorLoadObserve?.addEventListener('click', () => void logMonitorLoadObserve());
  els.logMonitorContextWindow?.addEventListener('change', () => {
    state.logMonitor.contextWindow = logMonitorGetContextWindow();
    scheduleTrackRailRender();
  });
  els.observeFileInput?.addEventListener('change', (e) => {
    const file = e.target?.files?.[0];
    if (file) {
      logMonitorHandleObserveFile(file);
      els.observeFileInput.value = '';
    }
  });

  // Auto Reply
  els.autoReplyEnabled?.addEventListener('change', () => autoReplySetEnabled(Boolean(els.autoReplyEnabled.checked)));
  els.settingAutoReplyEnabled?.addEventListener('change', () => autoReplySetEnabled(Boolean(els.settingAutoReplyEnabled.checked)));
  els.autoReplyAddBtn?.addEventListener('click', autoReplyAddRule);
  els.autoReplyManage?.addEventListener('click', autoReplyOpenSettings);
  els.autoReplyCancelEdit?.addEventListener('click', autoReplyResetEditor);
  els.autoReplyPatternInput?.addEventListener('keydown', (event) => {
    if (event.key === 'Enter') {
      event.preventDefault();
      els.autoReplyResponseInput?.focus?.();
    }
  });
  els.autoReplyResponseInput?.addEventListener('keydown', (event) => {
    if (event.key === 'Enter') {
      event.preventDefault();
      autoReplyAddRule();
    }
  });
  els.autoReplyClear?.addEventListener('click', autoReplyClearAll);
  els.autoReplyDefaults?.addEventListener('click', autoReplyLoadDefaults);

  // SMS PDU
  els.smsEncodeBtn?.addEventListener('click', () => void encodeSmsPdu());
  els.smsDecodeBtn?.addEventListener('click', () => void decodeSmsPdu());
  document.querySelectorAll('.sms-copy-btn').forEach((btn) => {
    btn.addEventListener('click', () => {
      const targetId = btn.dataset.target;
      const el = targetId ? document.getElementById(targetId) : null;
      if (el) copySmsPduToClipboard(el.textContent || '');
    });
  });

  // File Transfer
  document.querySelectorAll('[data-xfer-proto]').forEach((tab) => {
    tab.addEventListener('click', () => {
      const proto = tab.dataset.xferProto || 'ftp';
      if (proto !== fxProto()) {
        setFxProto(proto);
        onFxTargetEdited();
      }
    });
  });
  [els.fxHost, els.fxPort, els.fxUser, els.fxPassword, els.fxKeyFile].forEach((input) => {
    input?.addEventListener('input', onFxTargetEdited);
  });
  [els.fxStrictCheck, els.fxPassive].forEach((input) => input?.addEventListener('change', onFxTargetEdited));
  els.fxListBtn?.addEventListener('click', () => void fxList());
  els.fxRefreshBtn?.addEventListener('click', () => void fxBrowse());
  els.fxUpBtn?.addEventListener('click', () => void fxBrowseParent());
  els.fxFilter?.addEventListener('input', renderFxTreeRows);
  els.fxUseActiveSsh?.addEventListener('click', () => {
    const ok = hydrateFileTransferFromActiveSsh();
    if (ok) void fxBrowse();
  });
  els.fxCurrentPath?.addEventListener('input', () => invalidateFxPath('Press Enter to open this path.'));
  els.fxListPath?.addEventListener('input', () => invalidateFxPath('Press List to open this path.'));
  els.fxCurrentPath?.addEventListener('keydown', (event) => {
    if (event.key === 'Enter') void fxBrowse();
  });
  els.fxUploadLocal?.addEventListener('input', suggestFxUploadPath);
  els.fxUploadRemote?.addEventListener('input', () => { state.fileTransfer.suggestedUploadRemote = ''; });
  els.fxUploadLocalBrowse?.addEventListener('click', () => void chooseUploadLocalFile());
  els.fxDownloadLocalBrowse?.addEventListener('click', () => void chooseDownloadLocalFile());
  els.fxUploadBtn?.addEventListener('click', () => void fxUpload());
  els.fxDownloadBtn?.addEventListener('click', () => void fxDownload());
  els.fxDeleteBtn?.addEventListener('click', () => void fxDelete());
  bindIperfUi();
  els.explorerRefresh?.addEventListener('click', () => void explorerBrowse());
  els.explorerUp?.addEventListener('click', () => void explorerBrowseParent());
  els.explorerNewFile?.addEventListener('click', () => void explorerCreateEntry(explorerFocusDir(), 'file'));
  els.explorerNewFolder?.addEventListener('click', () => void explorerCreateEntry(explorerFocusDir(), 'dir'));
  els.explorerCollapseAll?.addEventListener('click', () => explorerCollapseAll());
  els.explorerUseActiveSsh?.addEventListener('click', () => {
    if (hydrateExplorerFromActiveSsh()) void explorerBrowse();
  });
  els.explorerCloseSession?.addEventListener('click', () => {
    if (state.explorer.boundSessionId) void closeSession(state.explorer.boundSessionId);
  });
  els.explorerFollowTerminal?.addEventListener('click', () => void followTerminalFolder());
  els.explorerPath?.addEventListener('keydown', (event) => {
    if (event.key === 'Enter') void explorerBrowse();
  });
  bindExplorerInputModal();
  bindExplorerKeyboard();
  bindExplorerDropZone();

  els.editorSaveBtn?.addEventListener('click', () => void saveEditorFile());
  els.editorReloadBtn?.addEventListener('click', () => void reloadEditorFile());
  els.editorCloseBtn?.addEventListener('click', closeEditor);
  bindEditorDropZone();
  bindEditorLogViewer();
  els.editorTextarea?.addEventListener('input', markEditorDirty);

  document.addEventListener('keydown', (event) => {
    const isCtrlOrMeta = event.ctrlKey || event.metaKey;
    // Terminal text zoom. This is the only place the size changes: when focus is
    // inside the terminal, xterm's own key hook has already declined the key so
    // it cannot reach the device, and the event still bubbles here. Nothing else
    // in this handler claims Ctrl+0/=/-, so the zoom check goes first.
    const zoomAction = resolveTerminalZoomAction(event);
    if (zoomAction) {
      event.preventDefault();
      applyTerminalZoomAction(zoomAction);
      return;
    }
    // One table decides everything below, against the same question the xterm
    // key hook asked: does this key belong to the app, or to the device? See
    // resolveAppShortcut. `return false` from a branch means "not ours after
    // all" -- Ctrl+S with no editor open, say -- and the event falls through to
    // the device as if no shortcut had matched.
    const shortcut = resolveAppShortcut(event, { inTerminal: terminalHasFocus(event) });
    if (shortcut && runAppShortcut(shortcut.id)) {
      event.preventDefault();
      return;
    }
    const clipboardAction = !editableElementFrom(event.target) && resolveTerminalClipboardAction(event, {
      hasSelection: activeTerminalHasSelection(),
    });
    if (clipboardAction && runTerminalClipboardAction(clipboardAction.id)) {
      event.preventDefault();
      return;
    }
    if (!isCtrlOrMeta && !event.altKey && (event.key === 'r' || event.key === 'R')) {
      const targetTag = event.target instanceof HTMLElement ? event.target.tagName : '';
      const editable = event.target instanceof HTMLElement
        && (event.target.isContentEditable || ['INPUT', 'TEXTAREA', 'SELECT'].includes(targetTag));
      if (!editable) {
        const active = (state.sessionsCache || []).find((item) => item.sessionId === state.sessionId);
        const activeState = String(active?.state || '').toLowerCase();
        if (active?.sessionId && activeState !== 'connected') {
          event.preventDefault();
          void retrySession(active.sessionId);
          return;
        }
      }
    }
    if (event.key === 'Escape' && state.paletteOpen) {
      event.preventDefault();
      closeCommandPalette();
      return;
    }
    if (event.key === 'Escape' && els.settingsModal && !els.settingsModal.classList.contains('hidden')) {
      event.preventDefault();
      closeSettingsModal();
      return;
    }
    // A hint waiting for Enter is the topmost thing on the terminal: Escape
    // cancels it before the go-to-line bar or a line selection takes the key.
    if (event.key === 'Escape' && state.autoReply.pending) {
      event.preventDefault();
      autoReplyDismissPending();
      return;
    }
    // Ahead of the selection branch: closing the go-to-line bar must not also
    // throw away the ranges the user was looking at.
    if (event.key === 'Escape' && state.lineJump.barOpen) {
      event.preventDefault();
      closeLineJumpBar();
      return;
    }
    if (event.key === 'Escape' && state.lineSelection.active) {
      event.preventDefault();
      clearLineSelection();
      syncLineSelectionControls();
    }
  });

  [els.exportDirInput].forEach((element) => element?.addEventListener('change', () => void saveProfile()));

  // External editor preferences
  els.editorDetectBtn?.addEventListener('click', () => void detectAvailableEditors(true));
  els.editorTestBtn?.addEventListener('click', () => void testCustomEditorPath());
  els.editorCustomPath?.addEventListener('change', () => void saveProfile());
  els.editorDefaultSelect?.addEventListener('change', () => {
    if (els.editorDefaultSelect.value === '__custom__' && els.editorCustomPath) {
      els.editorCustomPath.focus();
    }
    void saveProfile();
  });
  document.addEventListener('click', hideFileContextMenu);
  document.addEventListener('click', hideLineContextMenu);
  document.addEventListener('keydown', (event) => {
    if (event.key === 'Escape') {
      hideFileContextMenu();
      hideLineContextMenu();
    }
  });

  // Last on purpose. bindUi is one long pass with no per-step error
  // containment, so anything that throws here would take the rest of the pass
  // with it -- including the global keybindings and the initial setActiveTab
  // below. Keeping the youngest wiring at the end bounds the blast radius.
  bindUsbTree();
  bindHomeView();

  setActiveTab(state.activeTab);
}

// ── Sidebar accordion ─────────────────────────────────────────────────
// Two states, never more: '' is the menu, where every block shows only its
// header, and any id in SIDEBAR_BLOCK_IDS is that one block owning the column
// while the others are removed outright. This replaces the old stack of
// independently collapsible blocks — with five of them the sidebar was a
// scrolling pile in which the function you wanted was always one scroll away.

/**
 * The accordion's click rule, kept pure so the semantics can be tested without
 * a DOM: clicking the block that already owns the column goes back to the menu,
 * clicking any other block hands it the column, and an id that is not a sidebar
 * block (a stale attribute, a renamed section) leaves the sidebar exactly as it
 * is rather than blanking it.
 */
function resolveAccordionToggle(currentExpanded, clickedBlockId) {
  if (!SIDEBAR_BLOCK_IDS.includes(clickedBlockId)) return currentExpanded;
  return currentExpanded === clickedBlockId ? '' : clickedBlockId;
}

/**
 * The rail buttons' click rule, pure for the same reason as the accordion's. A
 * rail button asks "is this block on screen?", which stops being the same
 * question as "which block owns the column?" once the master collapse is in
 * play: a collapsed sidebar hides the open block, and toggling on the accordion
 * state alone would fold that block away behind a column the user cannot see.
 * Counting the hidden-but-open block as closed is what makes the rail a toggle
 * of what it shows -- click what is collapsed and it opens, click what is
 * already open and it goes back to the menu. An id the sidebar does not have
 * leaves the column where it is, the same contract as the accordion's rule.
 */
function resolveRailBlockToggle(expandedBlock, sidebarCollapsed, clickedBlockId) {
  if (!SIDEBAR_BLOCK_IDS.includes(clickedBlockId)) return expandedBlock;
  const isShowing = expandedBlock === clickedBlockId && !sidebarCollapsed;
  return isShowing ? '' : clickedBlockId;
}

/**
 * The accordion's single chokepoint: `blockId` (or '' for the menu) is the only
 * block whose body is on screen, and the header-only state of every other block
 * and the rail dot both derive from here, so no caller can leave the sidebar
 * half-switched.
 *
 * State drives the DOM, never the other way round: the expanded block is read
 * from `state`, not from a class, so the two cannot drift. Deliberately not
 * persisted — boot and config import always land on the menu, so an expanded
 * block would have to be restored from a profile the user never asked to save.
 */
function setBlockExpanded(blockId) {
  const next = SIDEBAR_BLOCK_IDS.includes(blockId) ? blockId : '';
  state.sidebarExpandedBlock = next;
  // One occupant per column. A block taking the column evicts the session
  // drawer, so the two can never be on screen at once -- and only the *open*
  // direction evicts: setBlockExpanded('') is what boot and every profile load
  // call to land on the menu, and it must not close a drawer the user opened.
  if (next !== '') setSessionDrawerVisible(false);
  SIDEBAR_BLOCK_IDS.forEach((id) => {
    const block = document.getElementById(id);
    if (!block) return;
    const isExpanded = id === next;
    block.classList.toggle('is-expanded', isExpanded);
    block.classList.toggle('is-collapsed', !isExpanded);
    const body = block.querySelector('.block-body');
    if (body) body.classList.toggle('is-collapsed', !isExpanded);
    // The chevron is the only hint that a header opens as well as closes, and
    // index.html ships every one of them labelled "Collapse section".
    const toggle = block.querySelector('.sidebar-collapse-btn');
    if (toggle) {
      toggle.title = isExpanded ? 'Collapse section' : 'Expand section';
      toggle.setAttribute('aria-expanded', String(isExpanded));
    }
  });
  els.leftSidebar?.classList.toggle('has-expanded-block', next !== '');
  highlightRailSidebarBlock(next);
  // Asking for a block implies wanting to see the sidebar that holds it.
  setSidebarCollapsed(false);
}

/** The header's click entry point: a block header, or the chevron inside it. */
function expandSidebarBlock(blockId) {
  setBlockExpanded(resolveAccordionToggle(state.sidebarExpandedBlock, blockId));
}

/**
 * The rail buttons' entry point. Returns whether the block is showing after the
 * click, so a caller with work to do on the way in can skip it on the way out --
 * the explorer would otherwise browse into a display:none tree.
 */
function toggleSidebarBlockFromRail(blockId) {
  const next = resolveRailBlockToggle(state.sidebarExpandedBlock, state.sidebarCollapsed, blockId);
  setBlockExpanded(next);
  return next !== '';
}

/**
 * Whether the sidebar is showing the terminal's own panel: the menu of block
 * headers, with no block expanded over it and the session drawer shut. The
 * column itself is the terminal's panel because the blocks it stacks -- Session
 * Controls, Quick Commands, Log Monitor, Auto Reply, Explorer -- are all
 * terminal work, which is why the terminal button owns the column rather than a
 * block inside it.
 */
function terminalPanelShowing(drawerWasOpen) {
  if (state.sidebarCollapsed) return false;
  if (state.sidebarExpandedBlock !== '') return false;
  return !drawerWasOpen;
}

/**
 * The terminal rail button's entry point: VS Code's activity-bar rule, where the
 * clicked item shows its panel and clicking it again folds the panel away. Since
 * the terminal's panel is the column rather than one block in it, that second
 * click collapses the whole sidebar -- the menu of block headers is what the
 * click opened, so folding the column is how it goes away.
 *
 * `drawerWasOpen` is the drawer's state *before* this click: the drawer is the
 * Sessions button's panel, so a click that displaces it is opening the terminal
 * panel, not toggling it shut.
 */
function toggleTerminalPanel(drawerWasOpen) {
  if (terminalPanelShowing(drawerWasOpen)) {
    // Not setBlockExpanded('') -- its last line brings the column back up,
    // because a block needs a column to sit in, and that would undo this.
    setSidebarCollapsed(true);
    return;
  }
  // The menu is the terminal panel, so a block sitting over it steps aside.
  // setBlockExpanded('') also un-collapses the column, which is what an opening
  // click wants.
  setBlockExpanded('');
}

/**
 * Binds the accordion. The whole header opens its block rather than just the
 * chevron, because in the menu state the header *is* the only affordance.
 * Clicks that land on one of the block's own header actions (refresh ports,
 * clear terminal, manage commands, the log monitor's play/export) must not
 * toggle it — the chevron shares that container but means the same thing as the
 * header, so it passes.
 */
function bindSidebarAccordion() {
  SIDEBAR_BLOCK_IDS.forEach((blockId) => {
    const head = document.getElementById(blockId)?.querySelector('.block-head');
    if (!head) return;
    head.addEventListener('click', (event) => {
      const target = event.target;
      if (target?.closest?.('.block-head-actions') && !target.closest('.sidebar-collapse-btn')) {
        return;
      }
      expandSidebarBlock(blockId);
    });
  });
}

function updateMasterCollapseButton() {
  const btn = document.getElementById('collapse-sidebar-btn');
  if (!btn) return;
  setButtonIcon(btn, state.sidebarCollapsed ? 'chevron-right' : 'chevron-left');
  btn.title = state.sidebarCollapsed ? 'Expand sidebar' : 'Collapse sidebar';
}

function bindMasterCollapseButton() {
  const btn = document.getElementById('collapse-sidebar-btn');
  if (!btn) return;
  btn.addEventListener('click', () => {
    toggleSidebar();
    updateMasterCollapseButton();
  });
}

function bindPanelWheelBoundaries() {
  [
    els.xtermHost,
    els.analysisConsole,
    els.leftSidebar,
  ].forEach(bindBoundedWheel);
}

function bindActivityRail() {
  els.railButtons.forEach((button) => {
    button.addEventListener('click', async () => {
      const action = button.getAttribute('data-rail-action') || '';
      await runRailAction(action);
      // Terminal, Explorer and Sessions open a sidebar panel without moving the
      // main area, so they must not claim the "current mode" light — the block
      // dot and the drawer are theirs, and their handlers own them.
      if (!RAIL_SELF_LIT_ACTIONS.has(action)) {
        highlightRailAction(action);
      }
    });
  });
  highlightRailAction('terminal');
}

function isToolsDrawerOpen() {
  return Boolean(els.toolsDrawer) && !els.toolsDrawer.classList.contains('hidden');
}

function setToolsDrawerVisible(visible) {
  if (!els.toolsDrawer) return;
  if (visible) {
    // Same hand-back as the session drawer: the page replaces the block menu,
    // and setBlockExpanded('') also brings a collapsed column back up.
    setBlockExpanded('');
  }
  els.toolsDrawer.classList.toggle('hidden', !visible);
}

function bindToolsDrawerButtons() {
  els.toolsDrawerCloseBtn?.addEventListener('click', () => {
    setToolsDrawerVisible(false);
    highlightRailAction(state.activeTab);
  });
  els.toolsetBackBtn?.addEventListener('click', showToolset);
}

function showToolset() {
  setToolsDrawerVisible(true);
  highlightRailAction('tools');
  updateSummary('Tools', 'Ready', 'iPerf3, SMS PDU, File Transfer, USB Device Tree');
}

function toolRailSummary(tab) {
  if (tab === 'iperf') return ['iPerf3', 'Ready', 'Run bandwidth tests and generate reports'];
  if (tab === 'sms-pdu') return ['SMS PDU', 'Ready', 'Encode / decode SMS PDU per 3GPP TS 23.040'];
  if (tab === 'file-xfer') return ['File Transfer', 'Ready', 'FTP / SFTP file operations'];
  if (tab === 'usb-tree') return ['USB Tree', 'Ready', 'Topology, interfaces and the evidence behind each role'];
  return ['Tools', 'Ready', 'iPerf3, SMS PDU, File Transfer, USB Device Tree'];
}

function bindSessionDrawerButtons() {
  els.drawerRefreshBtn?.addEventListener('click', () => {
    void refreshDrawerSessions();
  });
  els.drawerCloseBtn?.addEventListener('click', () => {
    setSessionDrawerVisible(false);
    // Back to whichever mode the main area is showing, the same hand-back the
    // rail's own off click does. Naming a fixed mode here lit Terminal over a
    // workspace that was still showing Analysis.
    highlightRailAction(state.activeTab);
  });
  els.drawerNewSessionBtn?.addEventListener('click', () => {
    void openNewSessionModal();
  });
  bindSessionDrawerLists();
}

function bindHeaderToolbar() {
  // AT status pill toggle
  els.atStatusPill?.addEventListener('click', () => {
    setAtPanelVisible(!state.atPanelVisible);
    void saveProfile();
  });
  els.terminalTimestampToggle?.addEventListener('click', () => {
    setTerminalTimestamps(!state.terminalTimestamps);
  });

  // Overflow menu toggle
  els.headerMoreBtn?.addEventListener('click', (event) => {
    event.stopPropagation();
    if (!els.headerOverflowMenu) return;
    els.headerOverflowMenu.classList.toggle('hidden');
  });

  // Close overflow menu on outside click
  document.addEventListener('click', (event) => {
    if (!els.headerOverflowMenu || els.headerOverflowMenu.classList.contains('hidden')) return;
    if (!els.headerMoreBtn) return;
    if (!els.headerMoreBtn.contains(event.target) && !els.headerOverflowMenu.contains(event.target)) {
      els.headerOverflowMenu.classList.add('hidden');
    }
  });

  // Wire menu items
  els.headerClearTerminalBtn?.addEventListener('click', () => {
    clearTerminals();
    els.headerOverflowMenu?.classList.add('hidden');
  });

  els.headerClearRangeBtn?.addEventListener('click', () => {
    clearLineSelection();
    syncLineSelectionControls();
    els.headerOverflowMenu?.classList.add('hidden');
  });

  els.headerExportLogBtn?.addEventListener('click', () => {
    void exportTerminalLog();
    els.headerOverflowMenu?.classList.add('hidden');
  });

  els.headerExportAiPromptBtn?.addEventListener('click', () => {
    void exportAiPrompt();
    els.headerOverflowMenu?.classList.add('hidden');
  });

  els.headerFocusAnalysisBtn?.addEventListener('click', () => {
    openInAnalysis();
    els.headerOverflowMenu?.classList.add('hidden');
  });

  els.headerToggleAiPanelBtn?.addEventListener('click', () => {
    toggleConsolePanel();
    els.headerOverflowMenu?.classList.add('hidden');
  });

  // Direct icon buttons
  els.headerAiPanelBtn?.addEventListener('click', toggleConsolePanel);
}

async function runRailAction(action) {
  // Read before the preamble below closes it: the drawer is the Sessions
  // button's panel, so the terminal toggle has to judge what was on screen when
  // the user clicked, not what the preamble leaves behind.
  // Either drawer counts: both stand in for the terminal's block menu.
  const drawerWasOpen = Boolean(els.sessionDrawer
    && !els.sessionDrawer.classList.contains('hidden')) || isToolsDrawerOpen();

  if (action !== 'sessions') {
    // Hide session drawer when switching to another rail action
    setSessionDrawerVisible(false);
  }
  // Choosing a tool (or any other rail destination) gives the sidebar back to
  // its normal panel. The toolset is reopened deliberately with All tools.
  if (action !== 'tools') {
    setToolsDrawerVisible(false);
  }

  if (action === 'home') {
    setActiveTab('home');
    updateSummary('Home', 'Ready', 'Quick navigation');
    return;
  }
  if (action === 'terminal') {
    // The column is the terminal's panel (see toggleTerminalPanel), so the
    // button opens and closes it as well as claiming the mode light for the
    // terminal workspace.
    setActiveTab('terminal');
    toggleTerminalPanel(drawerWasOpen);
    updateSummary('Terminal', 'Ready', state.sessionId || 'No active session');
    return;
  }
  if (action === 'explorer') {
    // Expand first: the tree scrolls inside the block, so browsing into a
    // display:none explorer is the same class of bug as fitting a hidden
    // terminal — the box it measures is not the box it will be shown in. That is
    // also why a click that closed the block skips the browse entirely.
    if (toggleSidebarBlockFromRail('sidebar-explorer')) {
      hydrateExplorerFromActiveSsh();
      await explorerBrowse();
    }
    updateSummary('Explorer', 'Ready', 'Remote SFTP directory tree');
    return;
  }
  if (action === 'sessions') {
    const drawer = els.sessionDrawer;
    if (!drawer) return;
    const isVisible = !drawer.classList.contains('hidden');
    if (isVisible) {
      setSessionDrawerVisible(false);
      highlightRailAction(state.activeTab);
      return;
    }
    setSessionDrawerVisible(true);
    highlightRailAction('sessions');
    await refreshDrawerSessions();
    return;
  }
  if (action === 'tools') {
    if (isToolsDrawerOpen()) {
      setToolsDrawerVisible(false);
      highlightRailAction(state.activeTab);
      return;
    }
    const lastTool = normalizeToolTab(state.lastTool);
    if (!lastTool) {
      showToolset();
      return;
    }
    setActiveTab(lastTool);
    updateSummary(...toolRailSummary(lastTool));
    return;
  }
  if (action === 'analysis') {
    // Analysis is a dock, not a mode: the click opens or closes the panel and
    // the workspace behind it keeps its current tab and light. `is-dock-active`
    // (see applyAnalysisDockChrome) is the rail's answer to "is it open".
    // Closing the drawer above took its light with it, and this branch owns no
    // mode light, so hand that light back to the mode still on screen.
    if (drawerWasOpen) { highlightRailAction(state.activeTab); }
    toggleAnalysisDock();
    return;
  }
  if (action === 'iperf') {
    setActiveTab('iperf');
    updateSummary('iPerf3', 'Ready', 'Run bandwidth tests and generate reports');
    return;
  }
  if (action === 'editor') {
    setActiveTab('editor');
    updateSummary('Editor', 'Ready', state.editor.path || 'No file open');
    return;
  }
  if (action === 'settings') {
    openSettingsModal();
    highlightRailAction('settings');
    updateSummary('Settings', 'Open', 'Adjust runtime preferences');
    return;
  }
  if (action === 'sms-pdu') {
    setActiveTab('sms-pdu');
    highlightRailAction('sms-pdu');
    updateSummary('SMS PDU', 'Ready', 'Encode / decode SMS PDU per 3GPP TS 23.040');
    return;
  }
  if (action === 'file-xfer') {
    setActiveTab('file-xfer');
    highlightRailAction('file-xfer');
    updateSummary('File Transfer', 'Ready', 'FTP / SFTP file operations');
    return;
  }
  if (action === 'usb-tree') {
    setActiveTab('usb-tree');
    highlightRailAction('usb-tree');
    updateSummary('USB Tree', 'Ready', 'Topology, interfaces and the evidence behind each role');
    return;
  }
}

function setSessionDrawerVisible(visible) {
  if (!els.sessionDrawer) return;
  if (visible) {
    // The drawer is the column's other occupant, so opening it hands the
    // accordion back to the menu. Leaving the open block expanded underneath is
    // what made the drawer's off click look like a jump: the drawer slid away
    // and revealed the Explorer that had been there all along, instead of
    // collapsing to the menu.
    setBlockExpanded('');
    els.sessionDrawer.classList.remove('hidden');
  } else {
    els.sessionDrawer.classList.add('hidden');
  }
}

function highlightRailAction(action) {
  els.railButtons.forEach((button) => {
    const own = button.getAttribute('data-rail-action');
    // Tools-page cards follow the workspace mode, so they stay lit while the
    // rail light moves to Tools and back.
    const lit = button.classList.contains('tool-card')
      ? own === state.activeTab
      : own === action || (own === 'tools' && TOOL_RAIL_ACTIONS.has(action));
    button.classList.toggle('is-active', lit);
  });
}

/**
 * The rail's second light: `is-sidebar-active` marks the button whose block owns
 * the sidebar, which is a different question from `is-active`'s (the mode the
 * main area is showing). Two of the five blocks are only reachable from the
 * rail, so the dot is what tells the user which one they opened — and it must
 * not be mistaken for the mode light, which is why it is its own class.
 */
function highlightRailSidebarBlock(blockId) {
  const action = Object.keys(RAIL_SIDEBAR_BLOCK)
    .find((key) => RAIL_SIDEBAR_BLOCK[key] === blockId) || '';
  els.railButtons.forEach((button) => {
    button.classList.toggle('is-sidebar-active', Boolean(action) && button.getAttribute('data-rail-action') === action);
  });
}

// ── Analysis dock ─────────────────────────────────────────────────────
//
// The dock shares the workspace column with the active mode instead of being a
// mode of its own. `open`, `maximized` and `height` live in state (see
// state.analysisDock); these functions are the only writers, so the workspace
// classes, the two hidden attributes and the rail's third light cannot drift
// apart.

function clampAnalysisDockHeight(value) {
  const number = Number(value);
  if (!Number.isFinite(number)) { return DEFAULT_ANALYSIS_DOCK_HEIGHT; }
  return Math.min(MAX_ANALYSIS_DOCK_HEIGHT, Math.max(MIN_ANALYSIS_DOCK_HEIGHT, Math.round(number)));
}

/** The tallest the dock may get in a workspace of `workspaceHeight` px. */
function analysisDockCeiling(workspaceHeight) {
  const height = Number(workspaceHeight);
  if (!Number.isFinite(height) || height <= 0) { return MAX_ANALYSIS_DOCK_HEIGHT; }
  return clampAnalysisDockHeight(height - ANALYSIS_DOCK_RESERVED_HEIGHT);
}

/**
 * The workspace's grid content height -- what a track's percentage resolves
 * against. Measured rather than computed from the window, because the workspace
 * is a flex/grid child and its height is not `innerHeight` minus a constant.
 * Returns 0 before the first layout (boot, a hidden window), which
 * analysisDockCeiling reads as "no ceiling yet" rather than a zero one.
 */
function analysisDockWorkspaceHeight() {
  const workspace = els.workspace;
  const measure = workspace?.getBoundingClientRect?.();
  if (!measure || !Number.isFinite(measure.height)) { return 0; }
  // Track sizes resolve against the grid's content box, not the border box the
  // rect reports: the workspace's own padding and border are not the dock's to
  // spend, and counting them would let it eat into the 150px the mode panel is
  // promised.
  const style = getComputedStyle(workspace);
  const vertical = (parseFloat(style.paddingTop) || 0) + (parseFloat(style.paddingBottom) || 0)
    + (parseFloat(style.borderTopWidth) || 0) + (parseFloat(style.borderBottomWidth) || 0);
  return Math.max(0, measure.height - vertical);
}

/**
 * The height the dock is actually laid out at: what it remembers, capped by
 * what this window can spare. The two are deliberately kept apart -- the
 * remembered height survives the window being made smaller, so restoring the
 * window restores the panel -- but every measurement and every keyboard step
 * has to use this one, or a tall saved height makes the separator feel dead
 * (state moves, the panel does not).
 */
function analysisDockLaidOutHeight() {
  return Math.min(
    clampAnalysisDockHeight(state.analysisDock.height),
    analysisDockCeiling(analysisDockWorkspaceHeight())
  );
}

/**
 * Pure: the height for a drag that started at `fromHeight` and moved `delta` px
 * up (negative moves down). Split from the handler so the clamp has a test that
 * does not need a pointer.
 */
function resolveAnalysisDockHeight(fromHeight, delta, workspaceHeight) {
  const ceiling = analysisDockCeiling(workspaceHeight);
  const wanted = clampAnalysisDockHeight(fromHeight) + (Number(delta) || 0);
  return Math.max(MIN_ANALYSIS_DOCK_HEIGHT, Math.min(ceiling, Math.round(wanted)));
}

/**
 * Resolves a downward resize separately from the visible minimum: the dock
 * stays usable at its 140px floor, then closes if the drag continues past the
 * snap threshold, like the sidebar.
 */
function resolveAnalysisDockResize(fromHeight, delta, workspaceHeight) {
  const wanted = clampAnalysisDockHeight(fromHeight) + (Number(delta) || 0);
  if (wanted <= ANALYSIS_DOCK_SNAP_CLOSE_HEIGHT) { return { closed: true }; }
  return {
    closed: false,
    height: resolveAnalysisDockHeight(fromHeight, delta, workspaceHeight),
  };
}

/**
 * What the separator announces. A separator with no value is announced as
 * "separator" and nothing else: a screen reader user has no way to know what it
 * divides or where it stands. The values are the laid-out height and the range
 * this workspace allows -- not the remembered height and 140..900, because
 * those are not what the arrow keys can reach.
 */
function updateAnalysisDockAria() {
  const handle = els.analysisDockResize;
  if (!handle) { return; }
  const ceiling = analysisDockCeiling(analysisDockWorkspaceHeight());
  handle.setAttribute('aria-valuemin', String(MIN_ANALYSIS_DOCK_HEIGHT));
  handle.setAttribute('aria-valuemax', String(Math.max(MIN_ANALYSIS_DOCK_HEIGHT, ceiling)));
  handle.setAttribute('aria-valuenow', String(analysisDockLaidOutHeight()));
  handle.setAttribute('aria-controls', 'analysis-dock');
}

function applyAnalysisDockChrome() {
  const dock = state.analysisDock;
  if (els.workspace) {
    els.workspace.classList.toggle('is-dock-open', dock.open);
    els.workspace.classList.toggle('is-dock-max', dock.open && dock.maximized);
    els.workspace.style.setProperty('--analysis-dock-h', `${dock.height}px`);
    // The two numbers the CSS track clamps with are the renderer's own, so the
    // layout and the drag/keyboard arithmetic cannot drift apart.
    els.workspace.style.setProperty('--analysis-dock-reserve', `${ANALYSIS_DOCK_RESERVED_HEIGHT}px`);
    els.workspace.style.setProperty('--analysis-dock-min', `${MIN_ANALYSIS_DOCK_HEIGHT}px`);
  }
  if (els.analysisDock) {
    els.analysisDock.hidden = !dock.open;
  }
  if (els.analysisDockResize) {
    els.analysisDockResize.hidden = !dock.open || dock.maximized;
    updateAnalysisDockAria();
  }
  if (els.analysisDockMaximizeBtn) {
    setButtonIcon(els.analysisDockMaximizeBtn, dock.maximized ? 'restore' : 'square');
    els.analysisDockMaximizeBtn.title = dock.maximized ? 'Restore panel height' : 'Maximize panel';
    els.analysisDockMaximizeBtn.setAttribute('aria-pressed', dock.maximized ? 'true' : 'false');
  }
  els.railButtons.forEach((button) => {
    button.classList.toggle(
      'is-dock-active',
      dock.open && button.getAttribute('data-rail-action') === 'analysis'
    );
  });
  if (els.headerToggleAnalysisBtn) {
    els.headerToggleAnalysisBtn.textContent = dock.open ? 'Hide Analysis Panel' : 'Show Analysis Panel';
  }
}

function setAnalysisDockHeight(height, { persist = false } = {}) {
  state.analysisDock.height = clampAnalysisDockHeight(height);
  applyAnalysisDockChrome();
  scheduleAnalysisDockRefit();
  if (persist) { void saveProfile(); }
}

function setAnalysisDockOpen(open, { persist = false, focus = false } = {}) {
  const next = Boolean(open);
  const wasOpen = state.analysisDock.open;
  // Where the caret was, read before the dock's controls become display:none --
  // a hidden element cannot hold focus, so closing with the caret inside the
  // panel drops it on <body> and a keyboard user has to tab in from the top of
  // the page to reach anything. The same hazard setAnalysisDockMaximized
  // already handles for the separator.
  const focusWasInside = wasOpen && !next && analysisDockHasFocus();
  state.analysisDock.open = next;
  if (!next) {
    state.analysisDock.maximized = false;
    disposeAnalysisAnchors();
  }
  applyAnalysisDockChrome();
  if (next) {
    // The console was display:none (or clipped to nothing) while the dock was
    // shut, so its scroll position and the xterm fit are both stale.
    refreshAnalysisSnapshot();
    scheduleConsoleRender();
  }
  scheduleAnalysisDockRefit();
  if (next && !wasOpen && focus) {
    els.analysisConsole?.focus();
  }
  if (focusWasInside) {
    // The rail button is the dock's standing door and stays visible while the
    // panel is shut, so it is the one place in this area that can take the caret.
    const railToggle = els.railButtons.find(
      (button) => button.getAttribute('data-rail-action') === 'analysis'
    );
    railToggle?.focus?.();
  }
  if (persist) { void saveProfile(); }
}

/**
 * Opens the dock, optionally on a named view. Used by everything that has a
 * reason to show the panel -- a scan, the VS Code bridge, "Focus Analysis" --
 * without toggling it shut on a second call.
 */
function openAnalysisDock(tab = '') {
  if (tab) { setConsoleTab(tab); }
  setAnalysisDockOpen(true);
}

function closeAnalysisDock({ persist = true } = {}) {
  setAnalysisDockOpen(false, { persist });
}

function toggleAnalysisDock() {
  setAnalysisDockOpen(!state.analysisDock.open, { persist: true });
}

function setAnalysisDockMaximized(maximized) {
  if (!state.analysisDock.open) { return; }
  // The grab track leaves the layout when the dock is maximized, and a
  // display:none element cannot hold focus: a keyboard user who pressed Enter on
  // the separator would be dropped on <body> with no way back. The maximize
  // button is the visible equivalent of that key, so focus follows the
  // affordance.
  const hadFocus = Boolean(els.analysisDockResize?.contains?.(document.activeElement));
  state.analysisDock.maximized = Boolean(maximized);
  applyAnalysisDockChrome();
  if (hadFocus && state.analysisDock.maximized) {
    els.analysisDockMaximizeBtn?.focus();
  }
  scheduleAnalysisDockRefit();
}

function analysisDockHasFocus() {
  const active = document.activeElement;
  return Boolean(active && els.analysisDock && typeof els.analysisDock.contains === 'function'
    && els.analysisDock.contains(active));
}

let analysisDockFitFrame = 0;

function scheduleAnalysisDockRefit() {
  if (analysisDockFitFrame) { return; }
  analysisDockFitFrame = requestAnimationFrame(() => {
    analysisDockFitFrame = 0;
    fitAllTerminals();
  });
}

/** Hide empty badges so a quiet log stays quiet. */
function setAnalysisBadge(element, count) {
  if (!element) { return; }
  const value = Math.max(0, Math.round(Number(count) || 0));
  element.textContent = String(value);
  element.classList.toggle('hidden', value === 0);
}

function updateAnalysisBadges() {
  setAnalysisBadge(els.analysisBadgeMarkers, analysisMarkerEntries().length);
  setAnalysisBadge(els.analysisBadgeProblems, state.analysis.problems.length);
}

function updateFooterMarkers() {
  if (!els.footerMarkers) { return; }
  const manualCount = activeLineMarkEntries().length;
  const count = state.logMonitor.matches.length + manualCount;
  const visible = state.logMonitor.markersVisible;
  els.footerMarkers.textContent = `Markers ${count}`;
  els.footerMarkers.classList.toggle('is-flagged', count > 0);
  els.footerMarkers.classList.toggle('is-active', visible);
  els.footerMarkers.setAttribute('aria-pressed', String(visible));
  els.footerMarkers.title = `${visible ? 'Hide' : 'Show'} terminal markers (${state.logMonitor.matches.length} Log Monitor hits${manualCount ? `, ${manualCount} manual marks` : ''})`;
}

function setTerminalMarkersVisible(visible, { persist = false } = {}) {
  state.logMonitor.markersVisible = Boolean(visible);
  if (els.settingTerminalMarkersVisible) {
    els.settingTerminalMarkersVisible.checked = state.logMonitor.markersVisible;
  }
  els.xtermHost?.classList.toggle('has-markers', state.logMonitor.markersVisible);
  updateFooterMarkers();
  scheduleTrackRailRender();
  scheduleAnalysisDockRefit();
  if (persist) { void saveProfile(); }
}

function initAnalysisDock() {
  const handle = els.analysisDockResize;
  const workspace = els.workspace;

  for (const [element, key, event] of [
    [els.eventsSearch, 'query', 'input'],
    [els.eventsLevel, 'level', 'change'],
    [els.eventsSession, 'session', 'change'],
  ]) {
    element?.addEventListener(event, () => {
      state.events[key] = element.value;
      scheduleConsoleRender();
    });
  }
  els.eventsSearch?.addEventListener('keydown', (event) => {
    if (event.key !== 'Escape') { return; }
    state.events.query = '';
    els.eventsSearch.value = '';
    scheduleConsoleRender();
    event.preventDefault();
    event.stopPropagation();
  });
  els.eventsFollow?.addEventListener('click', () => {
    state.events.follow = !state.events.follow;
    scheduleConsoleRender();
  });
  els.eventsClear?.addEventListener('click', () => {
    state.events.items = [];
    state.events.dropped = 0;
    scheduleConsoleRender();
  });
  els.eventsCopy?.addEventListener('click', () => {
    writeClipboardText(formatAppEvents(filteredAppEvents()));
  });
  els.eventsExport?.addEventListener('click', () => { void exportVisibleConsole(); });
  els.analysisSearchInput?.addEventListener('input', () => {
    state.analysis.query = els.analysisSearchInput.value;
    scheduleConsoleRender();
  });
  els.analysisSeverity?.addEventListener('change', () => {
    state.analysis.severity = els.analysisSeverity.value;
    scheduleConsoleRender();
  });
  els.analysisProblemSource?.addEventListener('change', () => {
    setConsoleTab(els.analysisProblemSource.value);
  });
  els.analysisFilterInput?.addEventListener('input', () => {
    state.analysis.filter.query = els.analysisFilterInput.value;
    state.analysis.filter.enabled = Boolean(state.analysis.filter.query.trim());
    scheduleConsoleRender();
  });
  for (const [element, key] of [
    [els.analysisFilterCase, 'caseSensitive'],
    [els.analysisFilterRegex, 'regex'],
    [els.analysisFilterEnabled, 'enabled'],
  ]) {
    element?.addEventListener('click', () => {
      state.analysis.filter[key] = !state.analysis.filter[key];
      scheduleConsoleRender();
    });
  }
  for (const input of [els.analysisSearchInput, els.analysisFilterInput]) {
    input?.addEventListener('keydown', (event) => {
      if (event.key !== 'Escape') { return; }
      input.value = '';
      if (input === els.analysisFilterInput) {
        state.analysis.filter.query = '';
        state.analysis.filter.enabled = false;
      } else {
        state.analysis.query = '';
      }
      scheduleConsoleRender();
      event.preventDefault();
      event.stopPropagation();
    });
  }
  els.analysisDockCloseBtn?.addEventListener('click', () => closeAnalysisDock());
  els.analysisDockMaximizeBtn?.addEventListener('click', () => {
    setAnalysisDockMaximized(!state.analysisDock.maximized);
  });
  els.footerMarkers?.addEventListener('click', () => {
    setTerminalMarkersVisible(!state.logMonitor.markersVisible, { persist: true });
  });
  els.headerToggleAnalysisBtn?.addEventListener('click', () => {
    toggleAnalysisDock();
    els.headerOverflowMenu?.classList.add('hidden');
  });

  if (!handle || !workspace) {
    applyAnalysisDockChrome();
    return;
  }

  let dragging = false;
  let startY = 0;
  let startHeight = 0;
  let startRememberedHeight = 0;
  let snapClosed = false;

  const workspaceHeight = () => analysisDockWorkspaceHeight();

  handle.addEventListener('mousedown', (event) => {
    if (event.button !== 0) { return; }
    dragging = true;
    startY = event.clientY;
    // The displayed height, not the remembered one: they differ whenever the
    // window shrank under a saved height. Starting from the remembered value
    // would make the first mousemove -- even a zero-distance one -- snap the
    // panel from what is on screen to the clamped number.
    startHeight = analysisDockLaidOutHeight();
    startRememberedHeight = state.analysisDock.height;
    snapClosed = false;
    handle.classList.add('is-dragging');
    document.body.style.cursor = 'row-resize';
    document.body.style.userSelect = 'none';
    event.preventDefault();
  });

  document.addEventListener('mousemove', (event) => {
    if (!dragging) { return; }
    // Up is bigger: the handle is the dock's top edge.
    const next = resolveAnalysisDockResize(
      startHeight,
      startY - event.clientY,
      workspaceHeight()
    );
    if (next.closed) {
      snapClosed = true;
      return;
    }
    snapClosed = false;
    setAnalysisDockHeight(next.height);
  });

  document.addEventListener('mouseup', () => {
    if (!dragging) { return; }
    dragging = false;
    if (snapClosed) {
      // Closing by dragging should not replace the remembered open height with
      // the temporary minimum reached on the way down.
      state.analysisDock.height = startRememberedHeight;
      setAnalysisDockOpen(false);
    }
    snapClosed = false;
    handle.classList.remove('is-dragging');
    document.body.style.cursor = '';
    document.body.style.userSelect = '';
    void saveProfile();
  });

  handle.addEventListener('dblclick', () => {
    setAnalysisDockMaximized(!state.analysisDock.maximized);
  });

  // role="separator" is a drag-only affordance without this: a keyboard user
  // could never size or maximize the panel.
  handle.setAttribute('tabindex', '0');
  handle.addEventListener('keydown', (event) => {
    const step = event.shiftKey ? 48 : 16;
    // Step from what is on screen and let resolveAnalysisDockHeight cap it,
    // exactly as a drag does. Stepping from the remembered height instead is
    // what made the key dead after a window shrink: state went 900 -> 884 ->
    // 868 while the panel stayed at the CSS ceiling, one profile write per
    // press, and 19 presses before anything moved.
    if (event.key === 'ArrowUp') {
      setAnalysisDockHeight(
        resolveAnalysisDockHeight(analysisDockLaidOutHeight(), step, workspaceHeight()),
        { persist: true }
      );
    } else if (event.key === 'ArrowDown') {
      setAnalysisDockHeight(
        resolveAnalysisDockHeight(analysisDockLaidOutHeight(), -step, workspaceHeight()),
        { persist: true }
      );
    } else if (event.key === 'Enter') {
      setAnalysisDockMaximized(!state.analysisDock.maximized);
    } else {
      return;
    }
    event.preventDefault();
  });

  applyAnalysisDockChrome();
}

function setSidebarCollapsed(collapsed) {
  // Only touches the DOM on an actual transition, so callers that fold the
  // sidebar as a side effect can call this unconditionally.
  if (state.sidebarCollapsed === collapsed) return;
  state.sidebarCollapsed = collapsed;
  els.appShell?.classList.toggle('sidebar-collapsed', collapsed);
  els.appRoot?.classList.toggle('sidebar-collapsed', collapsed);
  updateMasterCollapseButton();
}

function toggleSidebar() {
  setSidebarCollapsed(!state.sidebarCollapsed);
}

function initSidebarResize() {
  const handle = document.getElementById('sidebar-resize-handle');
  if (!handle || !els.appShell) return;
  let dragging = false;
  let startX = 0;
  let startW = 0;
  let wasCollapsed = false;
  let storedW = 272; // last known open width before collapse

  function getSidebarW() {
    return parseInt(els.appShell.style.getPropertyValue('--sidebar-w') ||
      getComputedStyle(els.appShell).getPropertyValue('--sidebar-w') || '272', 10);
  }

  // Only touches the DOM on an actual transition, so a drag held against either
  // threshold does not re-run the collapse bookkeeping on every mousemove.
  function applyCollapsed(collapsed) {
    if (state.sidebarCollapsed === collapsed) return;
    state.sidebarCollapsed = collapsed;
    els.appShell.classList.toggle('sidebar-collapsed', collapsed);
    els.appRoot?.classList.toggle('sidebar-collapsed', collapsed);
    updateMasterCollapseButton();
  }

  handle.addEventListener('mousedown', (e) => {
    dragging = true;
    wasCollapsed = state.sidebarCollapsed;
    startX = e.clientX;
    startW = wasCollapsed ? storedW : getSidebarW();
    handle.classList.add('is-dragging');
    document.body.style.cursor = 'col-resize';
    document.body.style.userSelect = 'none';
    e.preventDefault();
  });

  document.addEventListener('mousemove', (e) => {
    if (!dragging) return;
    const next = resolveSidebarWidth({
      delta: e.clientX - startX,
      fromWidth: startW,
      collapsed: wasCollapsed,
    });

    if (next.collapsed) {
      // Remember the width to come back to, but only on the way in -- otherwise
      // re-expanding mid-drag would overwrite it with a squeezed value.
      if (!state.sidebarCollapsed) { storedW = Math.max(MIN_SIDEBAR_W, startW); }
      applyCollapsed(true);
      return;
    }

    applyCollapsed(false);
    els.appShell.style.setProperty('--sidebar-w', `${next.width}px`);
  });

  document.addEventListener('mouseup', () => {
    if (!dragging) return;
    dragging = false;
    wasCollapsed = false;
    handle.classList.remove('is-dragging');
    document.body.style.cursor = '';
    document.body.style.userSelect = '';
  });
}

// The panel's track is `var(--ai-panel-track, <responsive default>)`, so an
// unset property means "the default". The 50vw cap keeps a width chosen on a
// large window from swallowing the workspace after the window shrinks.
function applyAiPanelWidth(width) {
  if (!els.appShell) return;
  if (width == null) {
    els.appShell.style.removeProperty('--ai-panel-track');
  } else {
    els.appShell.style.setProperty('--ai-panel-track', `min(${width}px, 50vw)`);
  }
}

function readStoredAiPanelWidth() {
  try {
    const stored = Number(window.localStorage?.getItem(AI_PANEL_WIDTH_STORAGE_KEY));
    if (Number.isFinite(stored) && stored > 0) {
      return Math.min(MAX_AI_PANEL_W, Math.max(MIN_AI_PANEL_W, Math.round(stored)));
    }
  } catch (_) { /* storage unavailable */ }
  return null;
}

function storeAiPanelWidth(width) {
  try {
    if (width == null) window.localStorage?.removeItem(AI_PANEL_WIDTH_STORAGE_KEY);
    else window.localStorage?.setItem(AI_PANEL_WIDTH_STORAGE_KEY, String(width));
  } catch (_) { /* storage unavailable */ }
}

function initAiPanelResize() {
  applyAiPanelWidth(readStoredAiPanelWidth());
  const handle = document.getElementById('ai-panel-resize-handle');
  if (!handle || !els.appShell || !els.aiPanel) return;
  let dragging = false;
  let startX = 0;
  let startW = 0;
  let maxW = MAX_AI_PANEL_W;
  let lastW = null;
  let trackAtStart = '';
  let fitFrame = 0;

  // Measured, not computed from the grid template: the workspace's current
  // width is exactly what the panel can take from it.
  function measureLimits() {
    const panelW = els.aiPanel.getBoundingClientRect().width;
    const workspaceW = els.workspace ? els.workspace.getBoundingClientRect().width : 0;
    return { panelW, maxW: panelW + workspaceW - MIN_WORKSPACE_BESIDE_AI_PANEL };
  }

  function scheduleFit() {
    if (fitFrame) return;
    const raf = window.requestAnimationFrame || ((cb) => setTimeout(cb, 16));
    fitFrame = raf(() => { fitFrame = 0; fitAllTerminals(); });
  }

  function setWidth(width) {
    lastW = width;
    applyAiPanelWidth(width);
    scheduleFit();
  }

  handle.addEventListener('mousedown', (e) => {
    if (e.button !== 0) return;
    const limits = measureLimits();
    dragging = true;
    startX = e.clientX;
    startW = limits.panelW;
    maxW = limits.maxW;
    lastW = null;
    trackAtStart = els.appShell.style.getPropertyValue('--ai-panel-track');
    handle.classList.add('is-dragging');
    document.body.style.cursor = 'col-resize';
    document.body.style.userSelect = 'none';
    e.preventDefault();
  });

  document.addEventListener('mousemove', (e) => {
    if (!dragging) return;
    const next = resolveAiPanelWidth({ delta: e.clientX - startX, fromWidth: startW, maxWidth: maxW });
    if (next.collapsed) {
      if (!state.aiPanelCollapsed) {
        // Fold back to the width the drag started from, so reopening the
        // panel brings back that width rather than the squeezed floor.
        lastW = null;
        if (trackAtStart) els.appShell.style.setProperty('--ai-panel-track', trackAtStart);
        else els.appShell.style.removeProperty('--ai-panel-track');
        toggleConsolePanel();
      }
      return;
    }
    // Dragging back left within the same gesture reopens the panel.
    if (state.aiPanelCollapsed) toggleConsolePanel();
    setWidth(next.width);
  });

  document.addEventListener('mouseup', () => {
    if (!dragging) return;
    dragging = false;
    handle.classList.remove('is-dragging');
    document.body.style.cursor = '';
    document.body.style.userSelect = '';
    if (lastW != null) storeAiPanelWidth(lastW);
    fitAllTerminals();
  });

  handle.addEventListener('dblclick', () => {
    applyAiPanelWidth(null);
    storeAiPanelWidth(null);
    fitAllTerminals();
  });

  handle.addEventListener('keydown', (e) => {
    if (e.key !== 'ArrowLeft' && e.key !== 'ArrowRight') return;
    e.preventDefault();
    const limits = measureLimits();
    const next = resolveAiPanelWidth({
      delta: e.key === 'ArrowLeft' ? -AI_PANEL_KEY_STEP : AI_PANEL_KEY_STEP,
      fromWidth: limits.panelW,
      maxWidth: limits.maxW,
    });
    // One key step from the floor never reaches the collapse threshold.
    if (next.collapsed) return;
    setWidth(next.width);
    storeAiPanelWidth(next.width);
  });
}

function snapTerminalHeight(term) {
  if (!term || !term.element) return;
  try {
    var rows = term.rows || 0;
    // The same cell height the gutter lines up with: xterm's own renderer
    // dimension (the path FitAddon uses), else the terminal's own row elements.
    var cellH = measureTerminalCellHeight(term);
    if (!cellH || cellH <= 0 || rows <= 0) return;
    // The height is set on the border box, and the terminal's text is inset by
    // its own padding (see .xterm-host .xterm in styles.css), so that padding
    // has to be added back or the snapped box would cut into the last row.
    var cs = window.getComputedStyle(term.element);
    var padV = (parseFloat(cs.paddingTop) || 0) + (parseFloat(cs.paddingBottom) || 0);
    // Add 4px buffer so descenders (g,q,y,p,j) on the last row aren't clipped
    var targetH = Math.round(rows * cellH) + padV + 4;
    term.element.style.height = targetH + 'px';
  } catch (_) { /* ignore */ }
}

// Release any previously-snapped height so CSS 100% takes effect before the next fit
function unsnapTerminalHeight(term) {
  if (term && term.element) { term.element.style.height = ''; }
}

// A terminal whose panel is hidden still has a box, but an empty one. FitAddon
// measures the *computed* style of the slot that wraps the terminal, and a slot
// inside a hidden panel keeps its literal `width: 100%; height: 100%` — the
// percentage never resolves to pixels, so `parseInt("100%")` hands FitAddon 100
// and it fits the terminal to a ~10x6 grid instead of bailing out. That reflows
// the whole scrollback into ten-column chunks on the way out, and the reflow
// back cannot rejoin every line — xterm leaves the row under the cursor split —
// so a line reads back as its first chunk ("root@Open" out of "root@OpenWrt:/#")
// and the range copy and the line numbers disagree with the device's output.
// Refuse to fit an empty box; showing the panel resizes the slot, which fires
// the observer again with a real box to fit to.
function terminalHasLayout(term) {
  const el = term && term.element;
  if (!el) return false;
  return el.offsetWidth > 0 && el.offsetHeight > 0;
}

function fitAndSnapTerminal(term, fitAddon) {
  if (!fitAddon || typeof fitAddon.fit !== 'function') return;
  if (!terminalHasLayout(term)) return;
  unsnapTerminalHeight(term);
  try { fitAddon.fit(); } catch (_) { /* ignore */ }
  snapTerminalHeight(term);
}

// Module scope on purpose: the panel toggle calls this too. It used to live
// inside initWindowResizeHandler, so that call threw ReferenceError and the
// terminals were never refit when the assistant panel opened or closed.
function fitAllTerminals() {
  fitAndSnapTerminal(xterm, xtermFit);
  for (const [, entry] of terminalMap) {
    fitAndSnapTerminal(entry.xterm, entry.xtermFit);
  }
  scheduleLiveLineNumberRefresh();
}

/**
 * Builds one xterm instance and its slot.
 *
 * Shared by the main panel terminal and the per-session slots so the theme
 * literal, the FitAddon wiring and the resize observer exist once. Callers keep
 * ownership of the returned slot's place in the DOM.
 *
 * `hidden` starts the slot at display:none for the per-session terminals, which
 * is created eagerly but not shown until its session is activated.
 * `highlight` opts into createHighlightWriteWrapper; only the main panel
 * terminals want it.
 */
function createTerminalInstance(opts) {
  const {
    host, slotAttr, hidden = false, scrollback, cols, rows,
    highlight = false, onData = null,
  } = opts || {};
  if (!host) return null;

  const globalObject = typeof globalThis !== 'undefined' ? globalThis : window;
  const TerminalClass = globalObject.Terminal || window.Terminal;
  if (typeof TerminalClass !== 'function') return null;

  const slot = document.createElement('div');
  slot.className = 'xterm-slot';
  if (slotAttr) { slot.setAttribute('data-session-term', slotAttr); }
  if (hidden) { slot.style.display = 'none'; }
  host.appendChild(slot);

  const term = new TerminalClass({
    allowProposedApi: true,
    cursorBlink: true,
    convertEol: true,
    scrollback,
    fontFamily: 'JetBrains Mono, Cascadia Code, Consolas, monospace',
    fontSize: clampTerminalFontSize(state.profile?.settings?.fontSize),
    // DOM rows clip at the cell boundary; leave room for low glyphs such as _.
    lineHeight: 1.2,
    // Only present when the caller picked a grid. xterm validates every option
    // it is handed and logs "cols must be numeric, value: undefined" for an
    // explicit undefined, so an unconditional `cols`/`rows` would put two
    // errors in the console on every boot and bury the real ones.
    ...(Number.isFinite(cols) ? { cols } : {}),
    ...(Number.isFinite(rows) ? { rows } : {}),
    // Spread, so no two terminals ever share one options object.
    theme: appTerminalTheme(),
  });

  const FitAddonClass = (window.FitAddon && window.FitAddon.FitAddon) || window.FitAddon;
  let fit = null;
  if (typeof FitAddonClass === 'function') {
    fit = new FitAddonClass();
    term.loadAddon(fit);
  }

  term.onRender(() => {
    scheduleLiveLineNumberRefresh();
  });
  term.onResize(() => {
    scheduleLiveLineNumberRefresh();
    if (term === activeTerminalForJump()) { scheduleAnalysisRefresh(); }
  });
  term.onScroll(() => {
    scheduleLiveLineNumberRefresh();
  });
  term.onWriteParsed(() => {
    scheduleLiveLineNumberRefresh();
    if (term === activeTerminalForJump()) { scheduleAnalysisRefresh(); }
  });

  term.open(slot);
  // The slot may start hidden; this fits once its session is activated and the
  // panel actually gives the terminal a box.
  fitAndSnapTerminal(term, fit);

  if (highlight) {
    const origWrite = term.write.bind(term);
    term.write = createHighlightWriteWrapper(origWrite);
  }

  if (typeof onData === 'function') {
    term.onData((chunk) => {
      term.write.probexNoteInput?.();
      onData(chunk);
    });
  }

  // xterm translates Ctrl+<key> into a control byte and hands it to onData, so a
  // Ctrl+= would reach the device as well as zoom if the shortcut only lived in
  // the document keydown handler -- and so would Ctrl+F (0x06), Ctrl+L (0x0c),
  // Ctrl+P (0x10) and Ctrl+3 (0x1b). This hook runs before that translation:
  // return false and xterm drops the key entirely. It deliberately does not run
  // any of those actions itself -- the event still bubbles to the document
  // handler, which is the single place they happen, so the two paths cannot
  // double-step. keyBelongsToApp is the shared table, so what the document
  // handler claims and what this hook drops are always the same set.
  if (typeof term.attachCustomKeyEventHandler === 'function') {
    term.attachCustomKeyEventHandler((event) => {
      if (event.type !== 'keydown') { return true; }
      const selection = typeof term.hasSelection === 'function' && term.hasSelection();
      return !keyBelongsToApp(event, { hasSelection: selection });
    });
  }

  let observer = null;
  if (typeof ResizeObserver === 'function') {
    observer = new ResizeObserver(() => { fitAndSnapTerminal(term, fit); });
    observer.observe(slot);
  }

  const vpEl = slot.querySelector('.xterm-viewport');
  return { term, fit, slot, observer, vpEl };
}


function initWindowResizeHandler() {
  let resizeTimer = 0;
  const RESIZE_DEBOUNCE_MS = 120;

  window.addEventListener('resize', () => {
    // The dock's ceiling is a function of the workspace's height, so a window
    // resize moves both the layout clamp (CSS) and the range the separator
    // announces to assistive tech. The layout takes care of itself; the
    // announced value does not, and a stale aria-valuenow is worse than none.
    applyAnalysisDockChrome();
    clearTimeout(resizeTimer);
    resizeTimer = setTimeout(fitAllTerminals, RESIZE_DEBOUNCE_MS);
    // The throughput chart is an SVG sized from its host's client box, so a
    // resize has to redraw it — a viewBox does not rescale an explicit width.
    if (state.iperf?.chartSeries?.length && state.activeTab === 'iperf') {
      renderIperfChart(state.iperf.chartSeries, state.iperf.chartOptions || {});
    }
  });
}

function bindBoundedWheel(element) {
  if (!element) {
    return;
  }
  element.addEventListener('wheel', (event) => {
    const scrollable = findScrollableTarget(event.target, element);
    if (!scrollable) {
      return;
    }
    const maxScrollTop = scrollable.scrollHeight - scrollable.clientHeight;
    if (maxScrollTop <= 0) {
      return;
    }
    scrollable.scrollTop = Math.max(0, Math.min(maxScrollTop, scrollable.scrollTop + event.deltaY));
    event.preventDefault();
  }, { passive: false });
}

function findScrollableTarget(target, boundary) {
  let current = target instanceof Element ? target : boundary;
  while (current && current !== document.body) {
    const style = window.getComputedStyle(current);
    const canScroll = /(auto|scroll)/.test(style.overflowY) && current.scrollHeight > current.clientHeight;
    if (canScroll) {
      return current;
    }
    if (current === boundary) {
      break;
    }
    current = current.parentElement;
  }
  return boundary.scrollHeight > boundary.clientHeight ? boundary : null;
}

function initXterm() {
  if (!els.xtermHost || state.xtermReady) {
    return;
  }
  const globalObject = typeof globalThis !== 'undefined' ? globalThis : window;
  const TerminalClass = globalObject.Terminal || window.Terminal;
  if (typeof TerminalClass !== 'function') {
    if (!els.terminalFallback) {
      els.terminalFallback = document.createElement('pre');
      els.terminalFallback.className = 'terminal-viewport';
      els.terminalFallback.setAttribute('aria-label', 'Read-only terminal fallback');
      els.xtermHost.appendChild(els.terminalFallback);
    }
    appendTerminal('[app] xterm.js is not available. Falling back to plain output.');
    return;
  }
  els.terminalFallback?.remove();
  els.terminalFallback = null;

  // Startup slot — shared for pre-connection messages
  const main = createTerminalInstance({
    host: els.xtermHost,
    slotAttr: '__startup__',
    scrollback: clampScrollback(state.profile?.settings?.scrollback),
    highlight: true,
    onData: (chunk) => {
      // A pending Auto Reply hint owns Enter: it sends the rule's response
      // instead of forwarding the keystroke, which would answer the prompt with
      // an empty line. Any other key dismisses the hint and goes to the device.
      if (autoReplyHandlePendingKey(chunk)) return;
      const activeSessionId = resolveActiveSessionId();
      if (!activeSessionId) return;
      void sendRawData(chunk);
    },
  });
  if (!main) return;

  xterm = main.term;
  xtermFit = main.fit;
  xtermResizeObserver = main.observer;
  xtermViewportEl = main.vpEl;

  if (typeof xterm.onSelectionChange === 'function') {
    xterm.onSelectionChange(() => { tryDecodeSelection(); });
  }

  if (xtermViewportEl) {
    xtermViewportEl.addEventListener('scroll', () => {
      scheduleLiveLineNumberRefresh();
    });
  }

  // When the window/tab becomes hidden then visible again,
  // xterm.js may have skipped rendering frames. Force a full refresh.
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState !== 'visible') { return; }
    var activeTerm = (terminalMap.get(state.activeTerminalKey) || terminalMap.get('') || {}).xterm || xterm;
    if (!activeTerm) { return; }
    // fit() triggers a layout recompute which forces re-render
    var activeFit = (terminalMap.get(state.activeTerminalKey) || {}).xtermFit || xtermFit;
    fitAndSnapTerminal(activeTerm, activeFit);
    // xterm.refresh(startRow, endRow) forces a full viewport repaint
    if (typeof activeTerm.refresh === 'function') {
      try { activeTerm.refresh(0, Math.max(1, activeTerm.rows || 1) - 1); } catch (_) { /* ignore */ }
    }
    scheduleLiveLineNumberRefresh();
  });

  // Register startup terminal in map.
  terminalMap.set('', {
    xterm, xtermFit, observer: xtermResizeObserver, vpEl: xtermViewportEl,
    slot: main.slot, text: '',
  });
  state.activeTerminalKey = '';
  state.xtermReady = true;
}

function createSessionTerminal(sessionId, port) {
  if (terminalMap.has(sessionId) || !els.xtermHost) return terminalMap.get(sessionId) || null;

  const sessionType = String((state.sessionsCache || []).find((s) => s.sessionId === sessionId)?.type || '').toLowerCase();
  const main = createTerminalInstance({
    host: els.xtermHost,
    slotAttr: sessionId,
    hidden: true,
    scrollback: clampScrollback(state.profile?.settings?.scrollback),
    // Remote shells manage their own SGR state; highlighting them would fight it.
    highlight: sessionType !== 'ssh' && sessionType !== 'telnet',
    // Bound to this specific session, not to whatever is active.
    onData: (chunk) => {
      if (state.sessionId !== sessionId) return;
      if (autoReplyHandlePendingKey(chunk)) return;
      void sendRawData(chunk);
    },
  });
  if (!main) return null;

  // bind decode selection for this terminal
  if (typeof main.term.onSelectionChange === 'function') {
    main.term.onSelectionChange(() => { tryDecodeSelection(); });
  }

  if (main.vpEl) main.vpEl.addEventListener('scroll', () => scheduleLiveLineNumberRefresh());

  const entry = {
    xterm: main.term, xtermFit: main.fit, observer: main.observer, vpEl: main.vpEl, slot: main.slot,
    text: '', port: port || '',
  };
  terminalMap.set(sessionId, entry);
  entry.xterm.writeln(appTerminalNotice(`[session] ${port || sessionId}`));
  if (terminalDataQueue.has(sessionId)) { scheduleTerminalDataFlush(); }
  return entry;
}

function activateSessionTerminal(sessionId) {
  const currentKey = state.activeTerminalKey;
  const switchedSession = currentKey !== sessionId;
  if (currentKey !== sessionId) {
    autoReplyResetStream(sessionId);
  }
  const currentEntry = currentKey !== undefined ? terminalMap.get(currentKey) : null;

  if (currentEntry && currentKey !== sessionId) {
    // save only terminalText — logEntries/streamRemainder were removed from state
    currentEntry.text = state.terminalText;
    currentEntry.slot.style.display = 'none';
    if (currentEntry.observer) {
      currentEntry.observer.disconnect();
      currentEntry.observer = null;
    }
  }

  const entry = terminalMap.get(sessionId);
  if (!entry) return;
  state.activeTerminalKey = sessionId;

  entry.slot.style.display = '';

  // Reconnect ResizeObserver on newly visible slot
  if (typeof ResizeObserver === 'function' && !entry.observer) {
    entry.observer = new ResizeObserver(() => {
      fitAndSnapTerminal(entry.xterm, entry.xtermFit);
    });
    entry.observer.observe(entry.slot);
  }

  // Refresh vpEl in case it wasn't available when slot was hidden
  if (!entry.vpEl) {
    entry.vpEl = entry.slot.querySelector('.xterm-viewport');
    if (entry.vpEl) entry.vpEl.addEventListener('scroll', () => scheduleLiveLineNumberRefresh());
  }

  // Update module-level globals so all existing code works unchanged
  xterm = entry.xterm;
  xtermFit = entry.xtermFit;
  xtermViewportEl = entry.vpEl;

  // A half-assembled line belongs to the stream it arrived on; carrying it into
  // another session's terminal would splice two devices' text into one line.
  state.logMonitor.pendingLine = '';
  state.logMonitor.pendingPosition = null;

  fitAndSnapTerminal(xterm, xtermFit);

  // Restore this session's text state
  state.terminalText = entry.text;

  // The AT composer belongs to the port in front of the user. Follow the new
  // session's role on every switch so leaving an AT command port also closes a
  // panel that the previous port opened. Re-activating the same session keeps a
  // manual toggle intact.
  if (switchedSession && entry.port) {
    autoSyncAtPanelForPort(entry.port);
  }

  scheduleAnalysisRefresh();
  scheduleLiveLineNumberRefresh();
  if (xterm && typeof xterm.focus === 'function') xterm.focus();
}

function syncAtPanelButton() {
  if (els.atStatusPill) {
    els.atStatusPill.classList.toggle('is-active', state.atPanelVisible);
    els.atStatusPill.title = state.atPanelVisible ? 'AT Panel On' : 'AT Panel Off';
    els.atStatusPill.setAttribute('aria-pressed', String(state.atPanelVisible));
  }
  if (els.atComposerDock) {
    els.atComposerDock.classList.toggle('is-hidden', !state.atPanelVisible);
    els.atComposerDock.setAttribute('aria-hidden', state.atPanelVisible ? 'false' : 'true');
  }
  if (els.settingAtPanelVisible) {
    els.settingAtPanelVisible.checked = state.atPanelVisible;
  }
}

function setAtPanelVisible(visible) {
  state.atPanelVisible = visible === true;
  syncAtPanelButton();
}

function setTerminalTimestamps(enabled, { persist = true } = {}) {
  state.terminalTimestamps = enabled === true;
  if (els.terminalTimestampToggle) {
    const title = state.terminalTimestamps ? 'Hide serial timestamps' : 'Show serial timestamps';
    els.terminalTimestampToggle.classList.toggle('is-active', state.terminalTimestamps);
    els.terminalTimestampToggle.setAttribute('aria-pressed', String(state.terminalTimestamps));
    els.terminalTimestampToggle.setAttribute('aria-label', title);
    els.terminalTimestampToggle.title = title;
  }
  if (persist) void saveProfile();
}

function autoSyncAtPanelForPort(port) {
  const value = String(port || '').trim();
  if (!value) {
    return false;
  }
  if (!isAutoOpenAtPanelEnabled()) {
    return false;
  }
  const visible = isLikelyAtPort(value);
  const changed = state.atPanelVisible !== visible;
  setAtPanelVisible(visible);
  return changed;
}

function isAutoOpenAtPanelEnabled() {
  return state.profile?.settings?.autoOpenAtPanel !== false;
}

function isLikelyAtPort(port) {
  const key = String(port || '').trim();
  const meta = state.portCatalog.get(key) || {};
  return isLikelyAtPortPortObj({ device: key, ...meta });
}

function isLikelyAtPortPortObj(portObj) {
  const role = String(portObj.role || '').toLowerCase();
  if (role === 'at') {
    return true;
  }
  if (['diag', 'debug', 'data', 'nmea'].includes(role)
      || (role === 'modem' && String(portObj.roleLabel || '').toLowerCase() === 'nmea')) {
    return false;
  }
  const label = [
    portObj.device,
    portObj.friendly_name,
    portObj.displayName,
    portObj.description,
    portObj.name,
    portObj.interface,
    portObj.subsystem,
  ].map((item) => String(item || '').toLowerCase()).join(' ');
  return /\bat\b|modem|serial-at|at\s*port/.test(label);
}

function cachePortMetadata(ports) {
  for (const port of ports || []) {
    if (port.device) state.portCatalog.set(String(port.device), port);
  }
}

async function fetchPortPayload(options = {}) {
  const params = new URLSearchParams();
  if (options.enrich === false) params.set('enrich', '0');
  if (options.force) params.set('force', '1');
  const query = params.toString();
  return requestJson('/api/serial/ports' + (query ? '?' + query : ''));
}

// Two-pass port listing. The fast pass is pyserial-only and paints the list
// immediately; the enriched pass resolves exact module names with the slower
// WMI/registry lookups and replaces the rendered list in place. Enrichment is
// best-effort — if it fails the fast list stays.
async function loadPortsTwoPass(apply, options = {}) {
  try {
    apply(await fetchPortPayload({ enrich: false, force: options.force === true }), { level: 'fast' });
  } catch (error) {
    apply(null, { level: 'fast', error });
    return;
  }
  try {
    apply(await fetchPortPayload({ enrich: true }), { level: 'enriched' });
  } catch {
    /* keep the fast list */
  }
}

// Device names are all the Home card needs to know whether its count moved;
// sorting keeps the comparison independent of scan order.
function portsPresenceSignature(ports) {
  return (Array.isArray(ports) ? ports : [])
    .map((port) => String(port?.device || ''))
    .filter(Boolean)
    .sort()
    .join('\n');
}

function applyPortListing(payload) {
  const ports = Array.isArray(payload?.ports) ? payload.ports : [];
  state.portCatalog = new Map(ports.map((port) => [String(port.device || ''), port]));
  homePortsPresenceSeen = portsPresenceSignature(ports);
  renderRecentPorts();
  renderHomeViewIfActive();
  return ports;
}

async function refreshPorts(options = {}) {
  await loadPortsTwoPass(function (payload, info) {
    if (!payload) {
      if (!options.quiet) appendTerminal(`[app] refresh ports failed: ${info.error.message}`);
      return;
    }
    const ports = applyPortListing(payload);
    if (info.level === 'fast' && !options.quiet) {
      appendTerminal(`[app] serial ports: ${ports.length}`);
    }
  }, { force: true });
}

// Home is the only view that needs a live count, so polling stops costing a
// scan as soon as the user leaves it. The fast list is pyserial-only and forced
// past the server cache so a newly attached port cannot remain hidden behind a
// TTL; a reload is only painted when the device set actually changes.
async function pollHomePorts() {
  if (homePortsPollBusy || state.activeTab !== 'home'
      || (typeof document !== 'undefined' && document.hidden === true)) {
    return;
  }
  homePortsPollBusy = true;
  try {
    const payload = await fetchPortPayload({ enrich: false, force: true });
    const ports = Array.isArray(payload?.ports) ? payload.ports : [];
    if (portsPresenceSignature(ports) === homePortsPresenceSeen) { return; }
    applyPortListing(payload);
  } catch {
    /* the next tick retries */
  } finally {
    homePortsPollBusy = false;
  }
}

function startHomePortsWatch() {
  if (homePortsPollTimer) return;
  homePortsWatchStarted = true;
  homePortsPollTimer = setInterval(() => { void pollHomePorts(); }, HOME_PORTS_POLL_MS);
}

// Hot-plug detection. Without it every port list in the app -- the home view,
// the USB tree page -- is a snapshot of the moment it was first drawn, and a
// device plugged in afterwards stays invisible until someone clicks refresh.
// The server answers from sysfs and /dev without spawning the CLI, so polling it
// is cheap; the full rescan only runs when the fingerprint actually moves.
const USB_HOTPLUG_POLL_MS = 2000;
let usbHotplugTimer = null;
let usbHotplugSignatureSeen = null;
let usbHotplugBusy = false;

function startUsbHotplugWatch() {
  if (usbHotplugTimer) return;
  usbHotplugTimer = setInterval(() => { void pollUsbHotplug(); }, USB_HOTPLUG_POLL_MS);
  void pollUsbHotplug();
}

async function pollUsbHotplug() {
  if (usbHotplugBusy || (typeof document !== 'undefined' && document.hidden === true)) return;
  usbHotplugBusy = true;
  try {
    const payload = await requestJson('/api/usb/signature');
    if (!payload || !payload.supported) {
      // No cheap source on this platform; manual refresh stays the only way.
      clearInterval(usbHotplugTimer);
      usbHotplugTimer = null;
      return;
    }
    const previous = usbHotplugSignatureSeen;
    usbHotplugSignatureSeen = payload.signature;
    if (previous === null || previous === payload.signature) return;
    await onUsbHotplug();
  } catch {
    /* the next tick retries */
  } finally {
    usbHotplugBusy = false;
  }
}

async function onUsbHotplug() {
  // Give udev a moment: the USB device shows up before its tty node does, and a
  // rescan in between would see the module without its ports.
  await new Promise((resolve) => setTimeout(resolve, 600));
  await refreshPorts({ quiet: true });
  if (state.usbTree) {
    if (state.activeTab === 'usb-tree') {
      await loadUsbTree(true);
    } else {
      // Rescanned on the next visit rather than in the background.
      state.usbTree = null;
    }
  }
}

let refreshSessionsPending = false;
let refreshSessionsTimer = null;

async function refreshSessions() {
  return _refreshSessionsInternal();
}

// Force an immediate refresh, cancelling any pending debounced refresh.
// Use for user-initiated actions (connect, disconnect, delete) where the
// list MUST update right now.
async function refreshSessionsImmediate() {
  if (refreshSessionsTimer !== null) {
    clearTimeout(refreshSessionsTimer);
    refreshSessionsTimer = null;
  }
  refreshSessionsPending = false;
  return _refreshSessionsInternal();
}

async function _refreshSessionsInternal() {
  try {
    const payload = await requestJson('/api/sessions');
    const sessions = payload.sessions || [];
    state.sessionsCache = sessions;
    ensureActiveSessionSelection(sessions);
    renderSessions(sessions);
    renderDrawerSessions(sessions);
    renderSessionControls(sessions);
    renderSendFileSelection();
    updateFooterStatus();
  } catch (error) {
    appendTerminal(`[app] refresh sessions failed: ${error.message}`);
  }
  // Also refresh recent sessions to keep the list up to date
  try {
    const recentPayload = await requestJson('/api/recent-sessions');
    state.recentSessions = sanitizeRecentSessions(recentPayload.recentSessions || []);
    renderRecentDrawerSessions();
    // After the recents, not the sessions: the home list is the recents minus
    // the active set, so only this half moves it.
    renderHomeViewIfActive();
  } catch (error) {
    console.error('[refreshSessions/recent]', error.message);
  }
}

// Debounced version — coalesces rapid-fire calls (e.g. from WebSocket state
// messages) into a single refresh within a 150ms window.
function refreshSessionsDebounced() {
  if (refreshSessionsPending) { return; }
  if (refreshSessionsTimer !== null) { clearTimeout(refreshSessionsTimer); }
  refreshSessionsPending = true;
  refreshSessionsTimer = setTimeout(function() {
    refreshSessionsTimer = null;
    refreshSessionsPending = false;
    void _refreshSessionsInternal();
  }, 150);
}

async function loadRecentSessions() {
  try {
    const payload = await requestJson('/api/recent-sessions');
    state.recentSessions = sanitizeRecentSessions(payload.recentSessions || []);
    renderRecentDrawerSessions();
    renderHomeViewIfActive();
  } catch (error) {
    console.error('[loadRecentSessions]', error.message);
  }
}

function sanitizeRecentSessions(entries) {
  return (Array.isArray(entries) ? entries : []).filter((entry) => {
    if (!entry || typeof entry !== 'object') return false;
    const type = String(entry.type || '').toLowerCase();
    if (type === 'serial' && isLikelyRemoteEndpoint(entry.port)) return false;
    return true;
  });
}

let serialConnectGeneration = 0;
let serialConnectInFlight = 0;
const SERIAL_CONNECT_TIMEOUT_MS = 20000;

async function connectPort(options = {}) {
  const port = options.portOverride || '';
  if (!port) {
    appendTerminal('[app] select a serial port first.');
    return;
  }
  if (isLikelyRemoteEndpoint(port)) {
    appendTerminal(`[app] refused serial connect for remote endpoint: ${port}`);
    return;
  }
  if (serialConnectInFlight) {
    if (options.fromReconnect !== true) {
      appendTerminal(`[app] still opening ${port}; wait for that connection to finish.`);
      writeToTerminals(`\r\n\x1b[33m[connect] still opening ${port}…\x1b[0m\r\n`);
    }
    return;
  }

  // Merge options with state.serialConfig (options from modal override defaults)
  const cfg = state.serialConfig;
  const config = {
    port,
    baudrate: options.baudrate ?? cfg.baudrate,
    bytesize: options.bytesize ?? cfg.bytesize,
    parity: options.parity ?? cfg.parity,
    stopbits: options.stopbits ?? cfg.stopbits,
    lineEnding: options.lineEnding ?? cfg.lineEnding,
    dtr: options.dtr ?? cfg.dtr,
    rts: options.rts ?? cfg.rts,
    xonxoff: options.xonxoff ?? cfg.xonxoff,
    rtscts: options.rtscts ?? cfg.rtscts,
    dsrdtr: options.dsrdtr ?? cfg.dsrdtr,
  };

  cancelReconnect('connecting');
  const generation = ++serialConnectGeneration;
  serialConnectInFlight = generation;
  if (options.fromReconnect !== true) {
    // Put the user in a terminal before the OS open completes. A Windows COM
    // port can take a moment to open, and leaving the modal close on the old
    // view made a normal open and a blocked open look identical.
    setActiveTab('terminal');
    appendTerminal(`[app] opening ${port} @ ${config.baudrate}…`);
    writeToTerminals(`\r\n\x1b[36m[connect] Opening ${port} @ ${config.baudrate}…\x1b[0m\r\n`);
  }

  try {
    const payload = await requestJson('/api/serial/connect', {
      method: 'POST',
      body: config,
      timeoutMs: SERIAL_CONNECT_TIMEOUT_MS,
      timeoutMessage: `Opening ${port} timed out. The port may be held by another program; close it and retry.`,
    });
    if (generation !== serialConnectGeneration) return;
    state.sessionId = payload.sessionId;
    state.reconnectAttempt = 0;
    // Save the config used for reconnect
    state.serialConfig = { ...cfg, ...config };
    state.lastSerialConfig = { ...state.serialConfig };
    if (options.portInfo && String(options.portInfo.device || '') === port) {
      state.portCatalog.set(port, options.portInfo);
    }

    // Push session into sessionsCache immediately so badge has data
    state.sessionsCache = (state.sessionsCache || []).filter(
      (s) => s.sessionId !== payload.sessionId
    );
    state.sessionsCache.push(payload);
    updateFooterStatus();
    createSessionTerminal(payload.sessionId, port);
    activateSessionTerminal(payload.sessionId);
    // A session handed the main panel has to put that panel on screen:
    // connecting from the USB tree (whose device rows open the New Session
    // modal) otherwise looked like a no-op. An unattended reconnect is
    // excluded -- it must not pull the view out from under whoever is reading
    // another mode when the port comes back on its own.
    if (options.fromReconnect !== true && state.activeTab !== 'terminal') {
      setActiveTab('terminal');
    }
    appendTerminal(`[app] ${port} @ ${payload.baudrate} connected`);
    writeToTerminals(`\r\n${appTerminalNotice(`[connect] ${port} @ ${payload.baudrate} connected successfully`, { connected: true })}\r\n`);
    autoSyncAtPanelForPort(port);
    rememberRecentPort(port);
    await saveProfile();
    await refreshSessions();
  } catch (error) {
    if (generation !== serialConnectGeneration) return;
    updateFooterStatus();
    const message = `connect failed: ${error.message}`;
    appendTerminal(`[app] ${message}`);
    writeToTerminals(`\r\n\x1b[31m[${message}]\x1b[0m\r\n`);
    if (options.fromReconnect === true) {
      scheduleReconnect(message);
    }
  } finally {
    if (serialConnectInFlight === generation) serialConnectInFlight = 0;
  }
}

function isLikelyRemoteEndpoint(value) {
  const text = String(value || '').trim();
  if (!text) return false;
  if (/^[a-z][a-z0-9+.-]*:\/\//i.test(text)) return true;
  if (/^[^/\s@:]+(?:\.[^/\s@:]+)+:\d{1,5}$/i.test(text)) return true;
  if (/^\d{1,3}(?:\.\d{1,3}){3}:\d{1,5}$/.test(text)) return true;
  if (/^\[[0-9a-f:]+\]:\d{1,5}$/i.test(text)) return true;
  return false;
}

async function disconnectSession(sessionId) {
  if (!sessionId) {
    appendTerminal('[app] no active session.');
    return;
  }
  try {
    suppressReconnectFor(3000);
    const wasActive = state.sessionId === sessionId;
    if (wasActive) cancelReconnect('manual disconnect');
    const session = getActiveSessionInfo(sessionId);
    const protocol = session && (session.type === 'ssh' || session.type === 'telnet') ? session.type : 'serial';
    await requestJson(`/api/${protocol}/${encodeURIComponent(sessionId)}/disconnect`, { method: 'POST', body: {} });
    appendTerminal(`[app] disconnected ${sessionId}`);
    destroySessionTerminal(sessionId);
    if (wasActive) {
      state.sessionId = '';
      updateFooterStatus();
      writeToTerminals('\r\n\x1b[33m[disconnect] session disconnected\x1b[0m\r\n');
    }
    await refreshSessions();
    if (wasActive && state.sessionId && state.sessionId !== sessionId) {
      selectSessionForView(state.sessionId);
    }
  } catch (error) {
    updateFooterStatus();
    appendTerminal(`[app] disconnect failed: ${error.message}`);
  }
}

async function disconnectPort() {
  return disconnectSession(state.sessionId);
}

/**
 * Sends the text currently in the composer to the active session.
 *
 * The `[tx]` line and the busy state both describe this one
 * session, so they ride along with the send rather than being the caller's job.
 */
async function sendCommand() {
  const input = els.terminalInput;
  const sessionId = state.sessionId;
  if (!sessionId) {
    appendTerminal('[app] connect a serial session before sending.');
    return;
  }
  const text = input?.value || '';
  if (!text.trim()) {
    appendTerminal('[app] command is empty.');
    return;
  }
  const activeSession = getActiveSessionInfo(sessionId);
  const isRemote = activeSession && (activeSession.type === 'ssh' || activeSession.type === 'telnet');
  const endpoint = state.sendMode === 'hex' && !isRemote ? 'send-hex' : 'send-text';
  const body = state.sendMode === 'hex' && !isRemote
    ? { hex: text }
    : { text: isRemote ? text + '\n' : text, lineEnding: state.serialConfig.lineEnding };
  state.commandHistory = [text, ...state.commandHistory.filter((item) => item !== text)].slice(0, 120);
  state.historyCursor = -1;
  // Clear input after sending so old text doesn't linger
  if (input) {
    input.value = '';
  }
  setBusy(true, 'Running command');
  try {
    const protocol = isRemote ? activeSession.type : 'serial';
    await requestJson(`/api/${protocol}/${encodeURIComponent(sessionId)}/${endpoint}`, { method: 'POST', body });
    appendTerminal(`[tx] ${text}`);
  } catch (error) {
    appendTerminal(`[app] send failed: ${error.message}`);
  } finally {
    setBusy(false);
  }
}

function navigateCommandHistory(direction) {
  const input = els.terminalInput;
  if (!input || !state.commandHistory.length) {
    return;
  }
  if (direction < 0) {
    state.historyCursor = Math.min(state.commandHistory.length - 1, state.historyCursor + 1);
  } else {
    state.historyCursor = Math.max(-1, state.historyCursor - 1);
  }
  input.value = state.historyCursor >= 0 ? state.commandHistory[state.historyCursor] : '';
  // Move cursor to end so the full command is visible and ready to edit
  var len = input.value.length;
  try { input.setSelectionRange(len, len); } catch (_) { /* ignore */ }
}

// ═══════════════════════════════════════════════════════════════════════════
// External agents — approval cards and the agent.* event stream
// ═══════════════════════════════════════════════════════════════════════════

/**
 * A card whose content is markup this file built.
 *
 * A card needs real elements (buttons, a command list), so every value that
 * came from the agent or the device is escaped at the point it is interpolated.
 */
function addAgentCard(meta, extraClass, host) {
  if (!host) {
    return null;
  }
  const bubble = document.createElement('article');
  bubble.className = `chat-bubble system agent-card${extraClass ? ` ${extraClass}` : ''}`;
  const metaEl = document.createElement('div');
  metaEl.className = 'bubble-meta';
  metaEl.textContent = meta;
  const contentEl = document.createElement('div');
  contentEl.className = 'bubble-content';
  bubble.append(metaEl, contentEl);
  host.appendChild(bubble);
  return { bubble, contentEl };
}

/** How a refused or abandoned approval reads on the card that carried it. */
const EXTERNAL_CONFIRM_REASONS = {
  allowed: 'The command was sent.',
  user_denied: 'You denied this command; it was not sent to the device.',
  timeout: 'Confirmation timed out; the command was not sent to the device.',
  attachment_detached: 'Access was revoked; the command was not sent to the device.',
  attachment_expired: 'Access expired; the command was not sent to the device.',
  mode_changed: 'Access is now read-only; the command was not sent to the device.',
  server_stopped: 'probeX is closing; the command was not sent to the device.',
};

function confirmReasonText(reason) {
  return EXTERNAL_CONFIRM_REASONS[reason] || 'The command was not sent to the device.';
}

function renderAgentConfirmCard(payload, options = {}) {
  const who = options.who || 'External agent';
  const card = addAgentCard(`${who} needs your confirmation`, 'agent-confirm', options.host);
  if (!card) {
    return;
  }
  const hint = payload.hint ? escapeHtml(String(payload.hint)) : '';
  // From the server's own number, never a copy of it: a duplicated timeout is a
  // promise that goes wrong silently the day the server changes its mind.
  const minutes = Number(payload.expiresInMs) > 0
    ? Math.round(Number(payload.expiresInMs) / 60000)
    : null;
  const risk = escapeHtml(String(payload.risk || 'dangerous'));
  // With several ports authorised the target is the first thing to check.
  const target = payload.sessionId ? agentPortLabel(payload.sessionId) : '';
  const onPort = target ? ` to <strong class="agent-confirm-port">${escapeHtml(target)}</strong>` : '';
  card.contentEl.innerHTML = [
    `<p class="agent-confirm-line">External agent “${escapeHtml(String(options.who || ''))}” wants to send${onPort} a command classified as “${risk}”:</p>`,
    `<pre class="agent-confirm-cmd">${escapeHtml(String(payload.command || ''))}</pre>`,
    hint ? `<p class="agent-confirm-hint">${hint}</p>` : '',
    '<div class="agent-confirm-actions">',
    '<button type="button" class="agent-confirm-allow">Allow</button>',
    '<button type="button" class="agent-confirm-deny">Deny</button>',
    '</div>',
    `<p class="agent-confirm-note">No answer ${minutes == null ? 'before the timeout' : `within ${minutes} min`} counts as deny; the command will not be sent.</p>`,
  ].join('');

  const actions = card.contentEl.querySelector('.agent-confirm-actions');
  const note = card.contentEl.querySelector('.agent-confirm-note');

  /**
   * Why the server would not take an answer, in the human's terms.
   *
   * A prompt that closed while the human was reading and a request id from
   * another agent are not the same event and must not read as one.
   */
  const refusalText = (reason) => {
    switch (reason) {
      case 'agent_mismatch':
        return 'This confirmation does not belong to that agent; nothing was sent.';
      case 'unknown_or_expired_request':
      default:
        return 'This confirmation is already closed (revoked, timed out or answered); the command was not sent.';
    }
  };

  /** The server said no: report why, and leave the card dead. */
  const closeCard = (verdict) => {
    for (const button of [allowBtn, denyBtn]) {
      if (button) { button.disabled = true; }
    }
    actions.remove();
    note.textContent = verdict;
    state.agentConfirms.delete(payload.requestId);
    // The verdict stays readable for a moment, then the card clears itself.
    setTimeout(() => card.bubble.remove(), 8000);
    options.onClose?.();
  };

  const allowBtn = actions.querySelector('.agent-confirm-allow');
  const denyBtn = actions.querySelector('.agent-confirm-deny');

  const answer = async (allow) => {
    for (const button of [allowBtn, denyBtn]) {
      if (button) { button.disabled = true; }
    }
    let verdict;
    try {
      const response = await requestJson(
        `/api/agent/${encodeURIComponent(payload.agentId)}/confirm`,
        { method: 'POST', body: { requestId: payload.requestId, allow } },
      );
      if (!response.ok) {
        // The verdict may have been settled by a teardown between the click and
        // the request, so `ok` is what the server says happened, not what the
        // click asked for.
        verdict = refusalText(response.reason);
      } else if (response.allowed === true) {
        verdict = 'Allowed; the command was sent.';
      } else {
        // Access can end in the same tick as the answer, and then the truthful
        // sentence names what stopped it rather than blaming the human.
        const because = confirmReasonText(response.reason);
        verdict = allow
          ? `Confirmed, but: ${because}`
          : (response.reason === 'user_denied' ? 'Denied; the command was not sent.' : because);
      }
    } catch (error) {
      verdict = `The answer did not reach probeX: ${error.message}. Treated as deny.`;
    }
    closeCard(verdict);
  };

  allowBtn?.addEventListener('click', () => void answer(true));
  denyBtn?.addEventListener('click', () => void answer(false));
  // Registered so a card whose prompt dies on the server side can be retired
  // without the human clicking a button that would then do nothing.
  state.agentConfirms.set(payload.requestId, { closeCard, agentId: payload.agentId });
}

function handleAgentEvent(payload) {
  if (typeof payload.seq === 'number') {
    ingestAgentActivity([payload]);
  }
  if (ProbexAgentAccess.isExternalAgentId(payload.agentId || payload.attachId)) {
    if (['agent.attached', 'agent.detached', 'agent.mode_changed', 'agent.extended'].includes(payload.type)) {
      void loadMcpAttachments();
    }
    if (handleExternalAgentEvent(payload)) {
      return;
    }
  }
  if (payload.type === 'agent.confirm_closed') {
    // The server settled this prompt without the human answering -- access was
    // revoked or expired, the server is going away. Leaving live buttons on a
    // request the server has forgotten means the human clicks "allow" and
    // nothing happens, with no way to tell that from a failure.
    const card = state.agentConfirms.get(payload.requestId);
    if (!card) {
      return;
    }
    state.agentConfirms.delete(payload.requestId);
    card.closeCard(`Confirmation closed: ${confirmReasonText(payload.reason)}`);
  }
}

async function sendScript() {
  if (!state.sessionId) {
    appendTerminal('[app] connect a serial session before sending script.');
    return;
  }
  const raw = (els.scriptLines?.value || '').trim();
  const lines = raw.split(/\r\n|\r|\n/).map((line) => line.trim()).filter(Boolean);
  if (!lines.length) {
    appendTerminal('[app] script is empty.');
    return;
  }
  try {
    const payload = await requestJson(`/api/serial/${encodeURIComponent(state.sessionId)}/send-script`, {
      method: 'POST',
      body: {
        lines,
        delayMs: Number(els.scriptDelay?.value || 200),
        lineEnding: state.serialConfig.lineEnding,
      },
    });
    appendTerminal(`[app] script sent: ${payload.lines} lines (${payload.bytes} bytes)`);
    updateSummary('Script', `${payload.lines} lines`, `delay ${payload.delayMs}ms`);
  } catch (error) {
    appendTerminal(`[app] send script failed: ${error.message}`);
  }
}

// ── Config bundle export / import ─────────────────────────────────────
//
// The bundle uses the same `kind: 'probex-config'` marker and
// `settings` key names as the VS Code extension, so it can be moved between
// the two frontends. Import is validated server-side; the server also writes a
// pre-import snapshot of the current profile.

function setConfigIoStatus(text, tone) {
  if (!els.configIoStatus) return;
  els.configIoStatus.textContent = text || '';
  els.configIoStatus.classList.toggle('err', tone === 'error');
  els.configIoStatus.classList.toggle('ok', tone === 'ok');
}

async function exportConfigBundle() {
  try {
    const bundle = await requestJson('/api/config/export');
    const stamp = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19);
    downloadTextFile(JSON.stringify(bundle, null, 2), `probex-config-${stamp}.json`, 'application/json');
    const commands = (bundle.quickCommands || []).length;
    setConfigIoStatus(`Exported ${commands} quick commands and ${(bundle.webviewHighlightRules || []).length} highlight rules.`, 'ok');
    appendTerminal('[app] config exported');
  } catch (error) {
    setConfigIoStatus(`Export failed: ${error.message}`, 'error');
  }
}

async function importConfigBundle(file) {
  let bundle;
  try {
    bundle = JSON.parse(await file.text());
  } catch {
    setConfigIoStatus('Import failed: not valid JSON.', 'error');
    return;
  }
  const commands = Array.isArray(bundle?.quickCommands) ? bundle.quickCommands.length : 0;
  const rules = Array.isArray(bundle?.webviewHighlightRules) ? bundle.webviewHighlightRules.length : 0;
  const confirmed = window.confirm(
    `Import will replace your quick commands and highlight rules (${commands} commands, ${rules} rules).\nA backup of the current config is saved first.\n\nContinue?`
  );
  if (!confirmed) {
    setConfigIoStatus('Import cancelled.');
    return;
  }

  try {
    const result = await requestJson('/api/config/import', { method: 'POST', body: bundle });
    state.profile = result.profile;
    applySerialProfile(result.profile.serial || {});
    applyExportProfile(result.profile.exports || {});
    applyAppSettings(result.profile.settings || {});
    qcMigrateProfile();
    renderQuickCommands();
    renderHighlightRules();
    setConfigIoStatus(
      `Imported ${result.imported.quickCommands} quick commands and ${result.imported.highlightRules} highlight rules. Backup: ${result.backupPath}`,
      'ok',
    );
    appendTerminal(`[app] config imported (backup: ${result.backupPath})`);
  } catch (error) {
    setConfigIoStatus(`Import failed: ${error.message}`, 'error');
  }
}

// ── MCP server info ───────────────────────────────────────────────────

let mcpInfo = null;

async function loadMcpInfo() {
  try {
    mcpInfo = await requestJson('/api/mcp/info');
    if (els.mcpCommand) {
      const invocation = [mcpInfo.command, ...(mcpInfo.args || [])].join(' ');
      els.mcpCommand.textContent = mcpInfo.available
        ? `Launch: ${invocation}`
        : `MCP server source not bundled — resolved to ${invocation}`;
    }
    if (els.mcpSnippet) { els.mcpSnippet.value = mcpInfo.snippet || ''; }
    if (els.mcpWriteBtn) { els.mcpWriteBtn.disabled = !mcpInfo.available; }
  } catch (error) {
    if (els.mcpCommand) { els.mcpCommand.textContent = `MCP info unavailable: ${error.message}`; }
  }
}

function setMcpStatus(text, tone) {
  if (!els.mcpStatus) return;
  els.mcpStatus.textContent = text || '';
  els.mcpStatus.classList.toggle('err', tone === 'error');
  els.mcpStatus.classList.toggle('ok', tone === 'ok');
}

async function copyMcpSnippet() {
  const snippet = mcpInfo?.snippet || els.mcpSnippet?.value || '';
  if (!snippet) {
    setMcpStatus('Nothing to copy — MCP server not resolved.', 'error');
    return;
  }
  try {
    await navigator.clipboard.writeText(snippet);
    setMcpStatus('Snippet copied to clipboard.', 'ok');
  } catch (error) {
    // Clipboard access can be denied; fall back to selecting the textarea.
    els.mcpSnippet?.select();
    setMcpStatus(`Copy failed (${error.message}) — the snippet is selected, copy it manually.`, 'error');
  }
}

async function writeMcpConfig() {
  try {
    const result = await requestJson('/api/mcp/config', { method: 'POST', body: {} });
    setMcpStatus(`Wrote ${result.path}`, 'ok');
    appendTerminal(`[app] MCP config written to ${result.path}`);
  } catch (error) {
    setMcpStatus(`Write failed: ${error.message}`, 'error');
  }
}

// ── Agent access (external MCP agents) ─────────────────────────────────
//
// An outside agent -- on this PC or on a Linux host behind an SSH reverse
// tunnel -- never owns a port. It gets a scoped token for exactly the serial
// sessions ticked here, at the access level picked here, revocable at any
// time. This section keeps what exists, what it may do and what it has done
// in view; the protocol itself lives in the core.

function setMcpAttachStatus(text, tone) {
  if (!els.mcpAttachStatus) return;
  els.mcpAttachStatus.textContent = text || '';
  els.mcpAttachStatus.classList.toggle('err', tone === 'error');
  els.mcpAttachStatus.classList.toggle('ok', tone === 'ok');
}

/** Open the panel: approvals must never wait unseen. Expanding it refreshes the view. */
function revealAgentAccess() {
  if (state.aiPanelCollapsed) toggleConsolePanel();
}

function agentActivityContext() {
  return {
    labels: state.agentLabels,
    portOf: (sessionId) => (
      (state.sessionsCache || []).find((item) => item.sessionId === sessionId)?.port
      || state.agentSessionPorts[sessionId] || ''
    ),
    noteOf: (sessionId) => {
      if (state.agentPortNotes[sessionId]) return state.agentPortNotes[sessionId];
      for (const attachment of state.mcpAttachments || []) {
        const note = attachment.notes?.[sessionId];
        if (note) return note;
      }
      return '';
    },
  };
}

/** `COM5 (image A)`: the port an event is about, as the user named it. */
function agentPortLabel(sessionId) {
  const context = agentActivityContext();
  const port = context.portOf(sessionId) || sessionId || '';
  const note = context.noteOf(sessionId);
  return note ? `${port} (${note})` : port;
}

function plural(count, word) {
  const n = Number(count) || 0;
  return `${n} ${word}${n === 1 ? '' : 's'}`;
}

function authorizableSessions() {
  return ProbexAgentAccess.sessionChoices(state.sessionsCache, state.sessionId);
}

/** The serial sessions ticked in the form, current one first. */
function selectedAgentSessionIds() {
  return authorizableSessions()
    .filter((choice) => state.agentSelection.get(choice.sessionId) ?? choice.isCurrent)
    .map((choice) => choice.sessionId);
}

function renderMcpAttachSession() {
  const host = els.mcpAttachSession;
  if (!host) return;
  const choices = authorizableSessions();
  const known = new Set(choices.map((choice) => choice.sessionId));
  for (const id of [...state.agentSelection.keys()]) {
    if (!known.has(id)) state.agentSelection.delete(id);
  }
  for (const id of [...state.agentNotes.keys()]) {
    if (!known.has(id)) state.agentNotes.delete(id);
  }
  host.textContent = '';
  if (!choices.length) {
    const empty = document.createElement('div');
    empty.className = 'aa-empty';
    empty.textContent = 'No connected serial session. Connect a serial port first, then authorise an agent.';
    host.appendChild(empty);
  }
  for (const choice of choices) {
    const row = document.createElement('div');
    row.className = `aa-session${choice.isCurrent ? ' is-current' : ''}`;
    const pick = document.createElement('label');
    const box = document.createElement('input');
    box.type = 'checkbox';
    box.value = choice.sessionId;
    box.checked = state.agentSelection.get(choice.sessionId) ?? choice.isCurrent;
    box.addEventListener('change', () => {
      state.agentSelection.set(choice.sessionId, box.checked);
    });
    const name = document.createElement('span');
    name.textContent = choice.port;
    pick.append(box, name);
    // Tells the agent which device this is when two ports look alike.
    const noteInput = document.createElement('input');
    noteInput.type = 'text';
    noteInput.className = 'compact-input aa-session-note';
    noteInput.maxLength = 60;
    noteInput.placeholder = 'Note for the agent, e.g. image A';
    noteInput.setAttribute('aria-label', `Note for ${choice.port}`);
    noteInput.value = state.agentNotes.get(choice.sessionId) || '';
    noteInput.addEventListener('input', () => {
      state.agentNotes.set(choice.sessionId, noteInput.value);
    });
    const meta = document.createElement('small');
    meta.textContent = [choice.baudrate ? `${choice.baudrate} baud` : '', choice.isCurrent ? 'current' : '']
      .filter(Boolean).join(' · ');
    row.append(pick, noteInput, meta);
    host.appendChild(row);
  }
  renderMcpAttachForm();
}

const MANUAL_TUNNEL = 'manual';

/**
 * The SSH sessions that can carry the tunnel, current choice kept. The only
 * connected one is preselected: that is the one-click case.
 */
function renderMcpAttachSsh() {
  const select = els.mcpAttachSsh;
  if (!select) return '';
  const choices = ProbexAgentAccess.sshChoices(state.sessionsCache);
  const wanted = state.agentTunnelSsh;
  select.textContent = '';
  for (const choice of choices) {
    select.appendChild(new Option(choice.label, choice.sessionId));
  }
  select.appendChild(new Option('Manual (run ssh -R yourself)', MANUAL_TUNNEL));
  const known = wanted && [...select.options].some((option) => option.value === wanted);
  select.value = known ? wanted : (choices[0]?.sessionId || MANUAL_TUNNEL);
  const manual = select.value === MANUAL_TUNNEL;
  els.mcpAttachRemoteHostField?.classList.toggle('hidden', !manual);
  els.mcpAttachSshNew?.classList.toggle('hidden', choices.length > 0);
  if (els.mcpAttachSshHint) {
    els.mcpAttachSshHint.textContent = manual
      ? (choices.length
        ? 'Manual: after authorising, run the ssh -R step on Windows.'
        : 'Connect to the agent\'s Linux server over SSH in probeX first; the tunnel is then one click.')
      : 'probeX opens the reverse tunnel over this SSH session. Keep it connected; closing it revokes access.';
  }
  return manual ? '' : select.value;
}

function renderMcpAttachForm() {
  const remote = els.mcpAttachWhere?.value === 'remote';
  els.mcpAttachRemote?.classList.toggle('hidden', !remote);
  const viaSsh = remote ? renderMcpAttachSsh() : '';
  if (els.mcpAttachCreate) {
    els.mcpAttachCreate.textContent = viaSsh ? 'Authorise and open tunnel' : 'Authorise';
  }
  if (els.mcpAttachRemotePort && state.agentServicePort) {
    els.mcpAttachRemotePort.placeholder = `Same as here (${state.agentServicePort})`;
  }
  if (els.mcpAttachCreate) {
    els.mcpAttachCreate.disabled = selectedAgentSessionIds().length === 0;
  }
}

async function refreshAgentAccess() {
  try {
    const result = await requestJson('/api/sessions');
    state.sessionsCache = Array.isArray(result.sessions) ? result.sessions : [];
    ensureActiveSessionSelection(state.sessionsCache);
  } catch (error) {
    setMcpAttachStatus(`Cannot read sessions: ${error.message}`, 'error');
  }
  renderMcpAttachSession();
  if (!state.agentServicePort) {
    try {
      const health = await requestJson('/api/health');
      state.agentServicePort = Number(health.apiPort) || 0;
    } catch (_) { /* the chip simply stays blank */ }
  }
  await loadMcpAttachments();
  await loadAgentActivity();
  renderMcpAttachForm();
}

async function loadMcpAttachments() {
  try {
    const result = await requestJson('/api/mcp/attachments');
    state.mcpAttachments = Array.isArray(result.attachments) ? result.attachments : [];
    for (const attachment of state.mcpAttachments) {
      if (attachment.label) state.agentLabels[attachment.attachId] = attachment.label;
    }
  } catch (error) {
    state.mcpAttachments = [];
    setMcpAttachStatus(`Cannot read authorised agents: ${error.message}`, 'error');
  }
  renderMcpAttachments();
  renderAgentStatus();
  renderHomeAssistantCard();
}

function renderAgentStatus() {
  const attachments = Array.isArray(state.mcpAttachments) ? state.mcpAttachments : [];
  if (els.aaService) {
    els.aaService.textContent = state.agentServicePort
      ? `Service 127.0.0.1:${state.agentServicePort}`
      : 'Service —';
    els.aaService.classList.toggle('is-ok', Boolean(state.agentServicePort));
  }
  if (els.aaAgents) {
    const writers = attachments.filter((item) => item.mode === 'write').length;
    els.aaAgents.textContent = writers
      ? `${plural(attachments.length, 'agent')} · ${writers} can write`
      : plural(attachments.length, 'agent');
    els.aaAgents.classList.toggle('is-ok', attachments.length > 0);
  }
  const pending = state.agentConfirms.size;
  els.aaApprovalsSection?.classList.toggle('hidden', pending === 0);
  if (els.aaBadge) {
    els.aaBadge.textContent = String(pending);
    els.aaBadge.classList.toggle('hidden', pending === 0);
  }
}

function renderMcpAttachments() {
  const list = els.mcpAttachList;
  if (!list) {
    return;
  }
  list.innerHTML = '';
  const attachments = Array.isArray(state.mcpAttachments) ? state.mcpAttachments : [];
  if (!attachments.length) {
    const empty = document.createElement('div');
    empty.className = 'mcp-attach-empty';
    empty.textContent = 'No authorised agents.';
    list.appendChild(empty);
    return;
  }
  for (const attachment of attachments) {
    const item = document.createElement('div');
    item.className = 'mcp-attach-item';

    const main = document.createElement('div');
    main.className = 'mcp-attach-item-main';

    const title = document.createElement('div');
    title.className = 'mcp-attach-item-title';
    const name = document.createElement('span');
    name.textContent = attachment.label || attachment.attachId;
    // Access can change at any time; the agent keeps its link.
    const access = document.createElement('select');
    access.className = `compact-select mcp-attach-mode${attachment.mode === 'write' ? ' is-write' : ''}`;
    access.dataset.mcpAttachAction = 'mode';
    access.dataset.attachId = attachment.attachId;
    access.title = 'Change access; the agent keeps the same link';
    access.setAttribute('aria-label', `Access for ${attachment.label || attachment.attachId}`);
    access.append(new Option('Read + write', 'write'), new Option('Read-only', 'read'));
    access.value = attachment.mode === 'write' ? 'write' : 'read';
    title.append(name, access);
    if (attachment.remote) {
      const remote = document.createElement('span');
      remote.className = 'mcp-attach-badge';
      remote.textContent = attachment.tunnel ? 'Remote · tunnel' : 'Remote';
      if (attachment.tunnel) {
        remote.title = `Tunnel over SSH: 127.0.0.1:${attachment.tunnel.port} on ${attachment.tunnel.host}`;
      }
      title.appendChild(remote);
    }

    const life = ProbexAgentAccess.describeAttachment(attachment);
    const meta = document.createElement('div');
    meta.className = 'mcp-attach-item-meta';
    const ports = (attachment.sessions || [])
      .map((session) => session.port || session.sessionId)
      .join(', ');
    meta.textContent = [
      ports || attachment.sessionId,
      plural(life.calls, 'call'),
      life.remainingMinutes == null ? '' : `${life.remainingMinutes} min left`,
    ].filter(Boolean).join(' · ');

    const status = document.createElement('div');
    status.className = `mcp-attach-state is-${life.state}`;
    status.textContent = life.text;

    main.append(title, meta, status);

    const actions = document.createElement('div');
    actions.className = 'mcp-attach-item-actions';
    const copy = document.createElement('button');
    copy.type = 'button';
    copy.className = 'action-btn action-small';
    copy.dataset.mcpAttachAction = 'copy';
    copy.dataset.attachId = attachment.attachId;
    copy.textContent = 'Setup';
    copy.title = 'Show the setup steps and copy the hand-over text again';
    const extend = document.createElement('button');
    extend.type = 'button';
    extend.className = `action-btn action-small${life.remainingMinutes != null && life.remainingMinutes <= 10 ? ' is-expiring' : ''}`;
    extend.dataset.mcpAttachAction = 'extend';
    extend.dataset.attachId = attachment.attachId;
    extend.textContent = 'Extend';
    extend.title = 'Renew for the "Expires after" minutes from now; the agent keeps the same link and needs no new hand-over';
    const detach = document.createElement('button');
    detach.type = 'button';
    detach.className = 'action-btn action-small danger';
    detach.dataset.mcpAttachAction = 'detach';
    detach.dataset.attachId = attachment.attachId;
    detach.textContent = 'Revoke';
    actions.append(copy, extend, detach);

    item.append(main, actions);
    list.appendChild(item);
  }
}

/** Show the setup text for a generated (or re-opened) attachment. */
function showMcpAttachDraft(draft) {
  state.mcpAttachDraft = draft;
  const host = els.aaSteps;
  els.aaResult?.classList.toggle('hidden', !draft);
  if (!host) return;
  host.textContent = '';
  if (!draft) return;
  for (const step of draft.steps) {
    const block = document.createElement('div');
    if (step.primary) block.className = 'aa-step is-primary';
    const head = document.createElement('div');
    head.className = 'aa-step-head';
    const title = document.createElement('span');
    title.textContent = step.title;
    const copy = document.createElement('button');
    copy.type = 'button';
    copy.className = 'action-btn action-small';
    copy.dataset.aaCopy = step.id;
    copy.textContent = 'Copy';
    head.append(title, copy);
    const text = document.createElement('textarea');
    text.className = 'script-input aa-step-text';
    text.readOnly = true;
    text.spellcheck = false;
    text.value = step.text;
    block.append(head, text);
    host.appendChild(block);
  }
}

function handoverStep(draft) {
  return draft?.steps.find((step) => step.primary) || null;
}

/** Copy the text the user pastes into the agent; the rest of the setup is the agent's job. */
function copyMcpAttachHandover() {
  const step = handoverStep(state.mcpAttachDraft);
  if (!step) {
    setMcpAttachStatus('Authorise an agent first.', 'error');
    return;
  }
  writeClipboardText(step.text);
  setMcpAttachStatus('Hand-over copied: paste it into the agent.', 'ok');
}

function copyAgentSetupStep(stepId) {
  const step = state.mcpAttachDraft?.steps.find((item) => item.id === stepId);
  if (!step) return;
  writeClipboardText(step.text);
  setMcpAttachStatus('Copied.', 'ok');
}

async function createMcpAttachment() {
  try {
    const result = await requestJson('/api/sessions');
    state.sessionsCache = Array.isArray(result.sessions) ? result.sessions : [];
    ensureActiveSessionSelection(state.sessionsCache);
  } catch (error) {
    setMcpAttachStatus(`Cannot read sessions: ${error.message}`, 'error');
    return;
  }
  renderMcpAttachSession();
  const sessionIds = selectedAgentSessionIds();
  if (!sessionIds.length) {
    setMcpAttachStatus('Tick at least one connected serial port.', 'error');
    return;
  }
  const mode = els.mcpAttachMode?.value === 'write' ? 'write' : 'read';
  const choices = new Map(authorizableSessions().map((choice) => [choice.sessionId, choice.port]));
  if (mode === 'write') {
    const ports = sessionIds.map((id) => choices.get(id) || id);
    if (!confirm(`Read + write lets the external agent send bytes to: ${ports.join(', ')}. Dangerous commands still come back here for your confirmation. Continue?`)) {
      return;
    }
  }
  const body = ProbexAgentAccess.buildAttachRequest({
    sessionIds,
    mode,
    label: els.mcpAttachLabel?.value,
    ttlMinutes: els.mcpAttachTtl?.value,
    where: els.mcpAttachWhere?.value,
    remotePort: els.mcpAttachRemotePort?.value,
    remoteHost: els.mcpAttachRemoteHost?.value,
    sshSessionId: els.mcpAttachSsh?.value === MANUAL_TUNNEL ? '' : els.mcpAttachSsh?.value,
    notes: Object.fromEntries(state.agentNotes),
  });
  if (els.mcpAttachCreate) {
    els.mcpAttachCreate.disabled = true;
  }
  setMcpAttachStatus(body.remote?.sshSessionId ? 'Opening and checking the tunnel…' : 'Authorising…', '');
  try {
    const result = await requestJson('/api/mcp/attach', { method: 'POST', body });
    showMcpAttachDraft({
      attachId: result.attachment?.attachId || '',
      config: result.config,
      steps: ProbexAgentAccess.setupSteps(result),
    });
    const expires = result.attachment?.expiresAt
      ? new Date(result.attachment.expiresAt).toLocaleString()
      : '—';
    const targetCount = result.attachment?.sessionIds?.length || 1;
    const tunnel = ProbexAgentAccess.tunnelStatus(result);
    // The hand-over goes straight to the clipboard: pasting it into the agent
    // is the only step left.
    const handover = handoverStep(state.mcpAttachDraft);
    if (handover) writeClipboardText(handover.text);
    const next = handover ? 'Hand-over copied: paste it into the agent.' : 'Follow the steps below.';
    if (tunnel) {
      setMcpAttachStatus(`${tunnel.text} ${next}`, tunnel.tone);
      appendTerminal(`[app] ${tunnel.text}`);
    } else {
      setMcpAttachStatus(`Authorised ${plural(targetCount, 'serial port')} until ${expires}. ${next}`, 'ok');
    }
    await loadMcpAttachments();
  } catch (error) {
    setMcpAttachStatus(`Authorisation failed: ${error.message}`, 'error');
    appendAiTrace(`[ai] external MCP attach failed: ${error.message}`);
  } finally {
    renderMcpAttachForm();
  }
}

async function detachMcpAttachment(attachId) {
  if (!attachId) {
    return;
  }
  try {
    await requestJson(`/api/mcp/attach/${encodeURIComponent(attachId)}`, { method: 'DELETE' });
    if (state.mcpAttachDraft?.attachId === attachId) {
      showMcpAttachDraft(null);
    }
    setMcpAttachStatus(`Revoked ${state.agentLabels[attachId] || attachId}; its token no longer works.`, 'ok');
    await loadMcpAttachments();
  } catch (error) {
    setMcpAttachStatus(`Revoke failed: ${error.message}`, 'error');
  }
}

/** Change an agent's access in place: same token, re-checked on its next call. */
async function setMcpAttachmentMode(attachId, mode) {
  const name = state.agentLabels[attachId] || attachId;
  try {
    await requestJson(`/api/mcp/attach/${encodeURIComponent(attachId)}`, { method: 'PATCH', body: { mode } });
    setMcpAttachStatus(`${name} is now ${mode === 'write' ? 'read + write' : 'read-only'}.`, 'ok');
  } catch (error) {
    setMcpAttachStatus(`Cannot change access: ${error.message}`, 'error');
  }
  await loadMcpAttachments();
}

/** Renew a live agent from now; it keeps its token, tunnel and MCP registration. */
async function extendMcpAttachment(attachId) {
  const name = state.agentLabels[attachId] || attachId;
  const minutes = Number(els.mcpAttachTtl?.value) || 120;
  try {
    const result = await requestJson(`/api/mcp/attach/${encodeURIComponent(attachId)}`, {
      method: 'PATCH',
      body: { ttlMinutes: minutes },
    });
    const until = result.attachment?.expiresAt ? new Date(result.attachment.expiresAt).toLocaleString() : '';
    setMcpAttachStatus(`${name} extended${until ? ` until ${until}` : ''}; the agent keeps its link, no new hand-over needed.`, 'ok');
  } catch (error) {
    setMcpAttachStatus(`Cannot extend: ${error.message}`, 'error');
  }
  await loadMcpAttachments();
}

async function fetchMcpAttachmentConfig(attachId) {
  const result = await requestJson(`/api/mcp/attach/${encodeURIComponent(attachId)}/config`);
  showMcpAttachDraft({
    attachId,
    config: result.config,
    steps: ProbexAgentAccess.setupSteps(result),
  });
  return result;
}

async function copyMcpAttachmentHandover(attachId) {
  try {
    await fetchMcpAttachmentConfig(attachId);
    const step = handoverStep(state.mcpAttachDraft);
    if (!step) throw new Error('no hand-over text');
    writeClipboardText(step.text);
    setMcpAttachStatus(`Copied the hand-over for ${state.agentLabels[attachId] || attachId}; paste it into the agent.`, 'ok');
  } catch (error) {
    setMcpAttachStatus(`Cannot read the setup: ${error.message}`, 'error');
  }
}

async function revokeAllMcpAttachments() {
  const attachments = [...(state.mcpAttachments || [])];
  for (const attachment of attachments) {
    try {
      await requestJson(`/api/mcp/attach/${encodeURIComponent(attachment.attachId)}`, { method: 'DELETE' });
    } catch (error) {
      setMcpAttachStatus(`Revoke failed: ${error.message}`, 'error');
    }
  }
  showMcpAttachDraft(null);
  await loadMcpAttachments();
  if (attachments.length) setMcpAttachStatus(`Revoked ${plural(attachments.length, 'agent')}.`, 'ok');
}

// ── Agent activity → AI Trace ─────────────────────────────────────────

async function loadAgentActivity() {
  try {
    const result = await requestJson(`/api/mcp/activity?since=${state.agentTraceSeq}`);
    ingestAgentActivity(Array.isArray(result.entries) ? result.entries : []);
  } catch (_) { /* the trace is an aid; the panel still works without it */ }
}

/**
 * Only what an external agent writes to a port goes into the AI Trace, once,
 * in order: the initial fetch and the live stream overlap, so `seq` dedupes.
 * Device replies are already in the terminal and are not repeated here.
 */
function ingestAgentActivity(entries) {
  const fresh = entries
    .filter((entry) => typeof entry.seq === 'number' && entry.seq > state.agentTraceSeq)
    .map((entry) => ({ ...entry, agentId: entry.agentId || entry.attachId || '' }))
    .sort((a, b) => a.seq - b.seq);
  for (const entry of fresh) {
    if (entry.seq <= state.agentTraceSeq) continue;
    if (entry.port && entry.sessionId) state.agentSessionPorts[entry.sessionId] = String(entry.port);
    if (entry.type === 'agent.attached') {
      if (entry.label) state.agentLabels[entry.agentId] = entry.label;
      Object.assign(state.agentPortNotes, entry.notes || {});
    }
    if (entry.type === 'agent.command') {
      appendAiTrace(ProbexAgentAccess.traceText(entry, agentActivityContext()));
    }
    state.agentTraceSeq = entry.seq;
  }
}

/** An event about an external agent: the activity log, the lists, and what the human must see. */
function handleExternalAgentEvent(payload) {
  switch (payload.type) {
    case 'agent.attached':
    case 'agent.mode_changed':
    case 'agent.extended':
      return true;
    case 'agent.detached':
      if (payload.reason === 'tunnel_closed') {
        if (state.mcpAttachDraft?.attachId === payload.attachId) showMcpAttachDraft(null);
        setMcpAttachStatus('The SSH session carrying the tunnel ended, so its access was revoked. Reconnect SSH and authorise again.', 'error');
      }
      return true;
    case 'agent.command':
      if (payload.command) appendTerminal(`[ai] ${String(payload.command)}`);
      return true;
    case 'agent.command_failed':
      appendTerminal(`[app] AI 命令写入失败：${payload.command || ''}`);
      return true;
    case 'agent.command_denied':
      appendTerminal(`[app] AI 命令被拒绝：${payload.command || ''}`);
      return true;
    case 'agent.confirm_request':
      revealAgentAccess();
      renderAgentConfirmCard(payload, {
        host: els.aaApprovals,
        who: ProbexAgentAccess.agentName(payload.agentId, state.agentLabels),
        onClose: renderAgentStatus,
      });
      renderAgentStatus();
      return true;
    default:
      return false;
  }
}

// ── App directories ───────────────────────────────────────────────────

async function openAppPath(kind) {
  try {
    const result = await requestJson('/api/system/open-path', { method: 'POST', body: { kind } });
    if (els.dataDirPath) { els.dataDirPath.textContent = result.path; }
  } catch (error) {
    appendTerminal(`[app] open ${kind} directory failed: ${error.message}`);
  }
}

// ── Terminal scrollback ───────────────────────────────────────────────
// The MIN/MAX/DEFAULT bounds live with the other boot-time constants at the top
// of this file, because initXterm() clamps through clampScrollback() while boot
// is still running synchronously.

function clampScrollback(value) {
  const number = Number(value);
  if (!Number.isFinite(number) || number <= 0) { return DEFAULT_SCROLLBACK; }
  return Math.min(MAX_SCROLLBACK, Math.max(MIN_SCROLLBACK, Math.floor(number)));
}

function updateScrollbackControl(value) {
  const scrollback = clampScrollback(value);
  if (els.settingScrollback) {
    els.settingScrollback.value = String(scrollback);
    els.settingScrollback.setAttribute('aria-valuetext', `${scrollback.toLocaleString('en-US')} lines`);
  }
  if (els.settingScrollbackLines) {
    els.settingScrollbackLines.textContent = `${scrollback.toLocaleString('en-US')} lines`;
  }
  if (els.settingScrollbackMemory) {
    els.settingScrollbackMemory.textContent = String(Math.round(scrollback * SCROLLBACK_MB_PER_LINE));
  }
}

// xterm exposes scrollback as a mutable option, so live terminals can be
// updated in place instead of waiting for a reconnect.
function applyScrollbackToTerminals(value) {
  const scrollback = clampScrollback(value);
  if (xterm) { xterm.options.scrollback = scrollback; }
  terminalMap.forEach((entry) => {
    if (entry?.xterm) { entry.xterm.options.scrollback = scrollback; }
  });
}

// ── Terminal text zoom ────────────────────────────────────────────────
//
// Ctrl+= / Ctrl++ grow the terminal text, Ctrl+- shrinks it and Ctrl+0 puts the
// default back. Only the terminal scales: the sidebar, the composer and every
// dialog keep their size, which is what makes this useful on a long log rather
// than a stand-in for webContents zoom.

function clampTerminalFontSize(value) {
  const number = Number(value);
  if (!Number.isFinite(number) || number <= 0) { return DEFAULT_TERMINAL_FONT_SIZE; }
  return Math.min(MAX_TERMINAL_FONT_SIZE, Math.max(MIN_TERMINAL_FONT_SIZE, Math.floor(number)));
}

/**
 * Maps a keydown to a zoom action, or null when the key is not ours.
 *
 * Pure, and shared by the two places that need to agree on it: the xterm key
 * hook, which only decides whether to swallow the key, and the document
 * handler, which actually applies it. A key they disagreed about would either
 * reach the device as a stray control byte or do nothing at all.
 *
 * Ctrl+Shift+= reports '+', Ctrl+Shift+- reports '_', and the numpad reports
 * 'Add'/'Subtract' -- all of them are the key the user meant to press, so all of
 * them zoom. Alt is excluded so it cannot steal a modifier the OS wants.
 */
function resolveTerminalZoomAction(event) {
  if (!event || event.altKey) { return null; }
  if (!(event.ctrlKey || event.metaKey)) { return null; }
  const key = String(event.key || '');
  if (key === '+' || key === '=' || key === 'Add') { return 'in'; }
  if (key === '-' || key === '_' || key === 'Subtract') { return 'out'; }
  if (key === '0') { return 'reset'; }
  return null;
}

// A font change moves the cell grid, so each live terminal has to be refit to
// its box -- and the line-number gutter re-measured against the new row height,
// which fitAllTerminals does after fitting. A hidden terminal is left alone by
// fitAndSnapTerminal on purpose; its resize observer refits it when its session
// is shown, by which point options.fontSize is already the new value.
function applyTerminalFontSizeToTerminals(value) {
  const size = clampTerminalFontSize(value);
  if (xterm) { xterm.options.fontSize = size; }
  terminalMap.forEach((entry) => {
    if (entry?.xterm) { entry.xterm.options.fontSize = size; }
  });
  fitAllTerminals();
}

// The one place the size changes: writes the profile, mirrors it into the
// settings input, then repaints. `persist: false` skips the save for the boot path,
// where applyAppSettings is already holding a profile the server just sent.
function setTerminalFontSize(value, { persist = true } = {}) {
  const size = clampTerminalFontSize(value);
  const previous = clampTerminalFontSize(state.profile?.settings?.fontSize);
  state.profile.settings.fontSize = size;
  if (els.settingTerminalFontSize) { els.settingTerminalFontSize.value = String(size); }
  applyTerminalFontSizeToTerminals(size);
  // Holding Ctrl+= at the ceiling would otherwise write the profile once per
  // keystroke to store the value that is already there.
  if (persist && size !== previous) { void saveProfile(); }
  return size;
}

function applyTerminalZoomAction(action) {
  const current = clampTerminalFontSize(state.profile?.settings?.fontSize);
  if (action === 'in') { return setTerminalFontSize(current + TERMINAL_FONT_SIZE_STEP); }
  if (action === 'out') { return setTerminalFontSize(current - TERMINAL_FONT_SIZE_STEP); }
  if (action === 'reset') { return setTerminalFontSize(DEFAULT_TERMINAL_FONT_SIZE); }
  return current;
}

// ── Serial file transfer ──────────────────────────────────────────────
//
// Two transports, mirroring the VS Code extension:
//   bridge — stream raw bytes into the live session over the CLI bridge
//   *      — hand off to `transfer-file` in the CLI (raw/xmodem/ymodem/zmodem)
//
// Both report progress as SSE (`start` / `progress` / `log` / `done` /
// `cancelled` / `error`). The bridge transport is cancelled by closing the
// stream; the CLI transport is cancelled by the server killing the child.
//
// The `sendFile` state and `sendFileHooksBound` flag are declared at the top of
// this file, before the boot() call.

function bindSendFileHooks() {
  if (sendFileHooksBound) return;
  sendFileHooksBound = true;
  els.sendFileSelectBtn?.addEventListener('click', () => void chooseSendFile());
  els.sendFileSendBtn?.addEventListener('click', () => void startSendFile());
  els.sendFileCancelBtn?.addEventListener('click', () => cancelSendFile());
  els.sendFileProtocol?.addEventListener('change', syncSendFileModeUi);
  syncSendFileModeUi();
}

function usesCliTransport() {
  return (els.sendFileProtocol?.value || 'bridge') !== 'bridge';
}

// Only the raw CLI transport honours a chunk delay; hide it elsewhere so the
// controls stay honest about what actually takes effect.
function syncSendFileModeUi() {
  const showDelay = (els.sendFileProtocol?.value || 'bridge') === 'raw';
  els.sendFileChunkWrap?.classList.toggle('hidden', !showDelay);
}

async function chooseSendFile() {
  if (!window.probexDesktop?.showOpenDialog) {
    setSendFileStatus('File picker unavailable.', 'error');
    return;
  }
  const result = await window.probexDesktop.showOpenDialog({
    title: 'Select file to send over the serial port',
    properties: ['openFile'],
    filters: [{ name: 'All Files', extensions: ['*'] }],
  });
  const filePath = result?.filePaths?.[0] || '';
  if (!filePath) return;
  sendFile.path = filePath;
  sendFile.size = Number(result?.sizes?.[0]) || 0;
  renderSendFileSelection();
}

function renderSendFileSelection() {
  if (!els.sendFileName) return;
  if (!sendFile.path) {
    els.sendFileName.textContent = 'No file selected';
  } else {
    const name = baseLocalName(sendFile.path) || sendFile.path;
    const size = sendFile.size > 0 ? ` (${formatByteSize(sendFile.size)})` : '';
    els.sendFileName.textContent = `${name}${size}`;
    els.sendFileName.title = sendFile.path;
  }
  if (els.sendFileSendBtn) {
    els.sendFileSendBtn.disabled = sendFile.running || !sendFile.path || !state.sessionId;
  }
  els.sendFileSelectBtn?.classList.toggle('hidden', sendFile.running);
  els.sendFileCancelBtn?.classList.toggle('hidden', !sendFile.running);
}

function formatByteSize(bytes) {
  const value = Number(bytes) || 0;
  if (value < 1024) return `${value} B`;
  if (value < 1024 * 1024) return `${(value / 1024).toFixed(1)} KB`;
  return `${(value / (1024 * 1024)).toFixed(1)} MB`;
}

function setSendFileStatus(text, tone) {
  if (!els.sendFileStatus) return;
  els.sendFileStatus.textContent = text || '';
  els.sendFileStatus.classList.toggle('err', tone === 'error');
  els.sendFileStatus.classList.toggle('ok', tone === 'done');
}

function setSendFileProgress(sent, total) {
  const percent = total > 0 ? Math.round((sent / total) * 100) : (sent > 0 ? 100 : 0);
  if (els.sendFileBar) els.sendFileBar.style.width = `${percent}%`;
  if (els.sendFileProgressLabel) els.sendFileProgressLabel.textContent = `${percent}%`;
}

function beginSendFileUi(label) {
  sendFile.running = true;
  els.sendFileProgress?.classList.remove('hidden');
  setSendFileProgress(0, sendFile.size);
  setSendFileStatus(label || 'Starting…');
  renderSendFileSelection();
}

function endSendFileUi() {
  sendFile.running = false;
  sendFile.source = null;
  els.sendFileProgress?.classList.add('hidden');
  renderSendFileSelection();
}

async function cancelSendFile() {
  if (sendFile.source) {
    sendFile.source.close();
    sendFile.source = null;
    setSendFileStatus('Cancelling…');
  }
}

async function startSendFile() {
  if (!sendFile.path) {
    setSendFileStatus('Select a file first.', 'error');
    return;
  }
  if (!state.sessionId) {
    setSendFileStatus('Connect a serial session first.', 'error');
    return;
  }

  const protocol = els.sendFileProtocol?.value || 'bridge';
  const isBridge = protocol === 'bridge';
  const endpoint = isBridge
    ? `/api/serial/${encodeURIComponent(state.sessionId)}/send-file`
    : '/api/serial/transfer-file';
  // The CLI transport needs the port and line settings; state.serialConfig
  // carries them from the last connect. The server ignores the extra keys.
  const body = isBridge
    ? { path: sendFile.path }
    : {
        ...state.serialConfig,
        path: sendFile.path,
        protocol,
        interChunkDelay: Number(els.sendFileChunkDelay?.value || 0) / 1000,
      };

  beginSendFileUi(`Sending ${baseLocalName(sendFile.path)} via ${protocol.toUpperCase()}…`);
  appendTerminal(`[app] send file: ${protocol} ${sendFile.path}`);

  try {
    const result = await streamSse(endpoint, body, {
      onEvent: (event, data) => {
        if (event === 'start' && data?.total) {
          sendFile.size = data.total;
          setSendFileProgress(0, data.total);
        } else if (event === 'progress') {
          setSendFileProgress(Number(data?.sent) || 0, Number(data?.total) || sendFile.size);
          setSendFileStatus(`${formatByteSize(data?.sent)} / ${formatByteSize(data?.total)}`);
        } else if (event === 'log' && data?.message) {
          setSendFileStatus(data.message);
        }
      },
    });

    const terminal = result.events.find((item) => ['done', 'cancelled', 'error'].includes(item.event));
    if (terminal?.event === 'error') {
      throw new Error(terminal.data?.message || 'transfer failed');
    }
    if (terminal?.event === 'cancelled') {
      setSendFileStatus('Cancelled.', 'error');
      appendTerminal('[app] send file cancelled');
    } else {
      const sent = Number(terminal?.data?.sent ?? sendFile.size);
      setSendFileStatus(`Sent ${formatByteSize(sent)}.`, 'done');
      appendTerminal(`[app] send file complete: ${formatByteSize(sent)}`);
    }
  } catch (error) {
    if (sendFile.source === null && /cancelled/i.test(error.message || '')) {
      setSendFileStatus('Cancelled.', 'error');
    } else {
      setSendFileStatus(error.message, 'error');
      appendTerminal(`[app] send file failed: ${error.message}`);
    }
  } finally {
    endSendFileUi();
  }
}

// Consume an SSE endpoint with fetch + ReadableStream so the stream can be
// aborted (EventSource cannot POST). Resolves once the server ends the stream.
async function streamSse(pathname, body, options = {}) {
  const controller = options.controller || new AbortController();
  const serialStream = !options.controller;
  if (serialStream) sendFile.source = controller;
  const onEvent = typeof options.onEvent === 'function' ? options.onEvent : function () {};
  const events = [];
  try {
    const response = await fetch(`${apiBaseUrl}${pathname}`, {
      method: 'POST',
      headers: authHeaders({ 'content-type': 'application/json', 'x-probex-client': 'desktop-renderer' }),
      body: JSON.stringify(body || {}),
      signal: controller.signal,
    });
    if (!response.ok) {
      let detail = `HTTP ${response.status}`;
      try {
        const payload = await response.json();
        detail = payload?.error?.message || detail;
      } catch { /* non-JSON error body */ }
      throw new Error(detail);
    }

    const reader = response.body.getReader();
    const decoder = new TextDecoder();
    let buffer = '';
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });
      const blocks = buffer.split('\n\n');
      buffer = blocks.pop();
      for (const block of blocks) {
        const nameMatch = block.match(/^event: (.+)$/m);
        if (!nameMatch) continue;
        const dataMatch = block.match(/^data: (.+)$/m);
        let data = null;
        if (dataMatch) {
          try {
            data = JSON.parse(dataMatch[1]);
          } catch {
            data = null;
          }
        }
        events.push({ event: nameMatch[1], data });
        onEvent(nameMatch[1], data);
      }
    }
    return { events };
  } catch (error) {
    if (controller.signal.aborted) {
      throw new Error('cancelled');
    }
    throw error;
  } finally {
    if (serialStream && sendFile.source === controller) {
      sendFile.source = null;
    }
  }
}

// Event listeners pass the click event, so only a string id targets another
// session (the Explorer closes its own SSH session, not the terminal's).
async function closeSession(targetSessionId) {
  const sessionId = typeof targetSessionId === 'string' && targetSessionId ? targetSessionId : state.sessionId;
  if (!sessionId) {
    appendTerminal('[app] no session selected.');
    return;
  }
  const isCurrent = sessionId === state.sessionId;
  try {
    if (isCurrent) {
      suppressReconnectFor(3000);
      cancelReconnect('session closed');
    }
    await requestJson(`/api/sessions/${encodeURIComponent(sessionId)}`, { method: 'DELETE' });
    appendTerminal(`[app] session closed: ${sessionId}`);
    state.explorer.pathBySession.delete(sessionId);
    state.explorer.shownSessions.delete(sessionId);
    if (isCurrent) {
      state.sessionId = '';
      // No active session means no stream to monitor. This path leaves the
      // terminal buffer in place, so the hits stay jumpable — only tracking stops.
      logMonitorStopForSession('session closed');
      autoReplyStopForSession('session closed');
    }
    updateFooterStatus();
    await refreshSessions();
  } catch (error) {
    appendTerminal(`[app] close session failed: ${error.message}`);
  }
}

async function scanCurrentLog() {
  const context = getEffectiveTerminalContext();
  try {
    const payload = await requestJson('/api/analysis/scan-log', {
      method: 'POST',
      body: {
        sessionId: state.sessionId || 'adhoc',
        logText: context.text,
      },
    });
    state.latestScan = payload;
    renderScanResult(payload);
    // A scan is a question the user asked about the log; the answer belongs in
    // the panel that can hold it, not only in the one-line summary.
    openAnalysisDock('scan');
    updateAnalysisBadges();
  } catch (error) {
    appendTerminal(`[app] scan log failed: ${error.message}`);
    appendAiTrace(`[ai] scan failed: ${error.message}`);
  }
}

// The scan result shares its header row with the log actions, so it ellipsizes
// when it gets long; the tooltip carries the part that got cut.
function setScanResultText(text) {
  if (!els.scanResult) {
    return;
  }
  els.scanResult.textContent = text;
  els.scanResult.title = text;
}

function renderScanResult(payload) {
  const events = Array.isArray(payload?.events) ? payload.events : [];
  if (!els.scanResult) {
    return;
  }
  if (!events.length) {
    setScanResultText(`Scanned ${payload.scannedLines || 0} lines: no known failure.`);
    updateSummary('Scan', 'No failure', `${payload.scannedLines || 0} lines`);
    updateFooterMarkers();
    return;
  }
  const head = events.slice(0, 3).map((event) => `${event.name}@L${event.lineNumber}`).join(' | ');
  setScanResultText(`Matched ${events.length}: ${head}`);
  updateSummary('Scan', `${events.length} events`, head);
  appendAiTrace(`[ai] scan matched ${events.length} events`);
  updateFooterMarkers();
}

// External context intake, cached with no UI of its own. The sidebar block that
// used to list these records is gone (the records are only ever read back by
// openInAnalysis below), but the endpoints stay: the VS Code extension pushes
// workspace/file/selection context at /api/context/* and this is what carries
// their ids into the analysis focus payload. Dropping this cache would silently
// empty `contextIds` for every user rather than fail loudly.
async function refreshContexts() {
  try {
    const payload = await requestJson('/api/contexts');
    state.contextItems = payload.contexts || [];
  } catch (error) {
    appendTerminal(`[app] refresh contexts failed: ${error.message}`);
  }
}

async function openInAnalysis() {
  const contextIds = state.contextItems.slice(0, 5).map((item) => item.contextId);
  try {
    const payload = await requestJson('/api/analysis/open-in-app', {
      method: 'POST',
      body: {
        sessionId: state.sessionId || 'adhoc',
        contextIds,
      },
    });
    updateSummary('Analysis', payload.analysisId, `${payload.contextIds.length} contexts`);
    appendTerminal(`[app] analysis focus: ${payload.analysisId}`);
    // "Focus Analysis" means show me the analysis, so the panel opens on the
    // view that carries the trace rather than changing the workspace behind it.
    openAnalysisDock('ai');
  } catch (error) {
    appendTerminal(`[app] open analysis failed: ${error.message}`);
  }
}

// ══════════════════════════════════════════════════════════════════════
// Log Monitor — real-time keyword/pattern tracking
// ══════════════════════════════════════════════════════════════════════

let logMonitorKeywordIdCounter = 0;

// Comma-separated input adds one tracked keyword per entry, matching the
// extension's multi-keyword tracker.
function parseTrackKeywords(input) {
  return String(input || '')
    .split(',')
    .map((item) => item.trim())
    .filter(Boolean);
}

function logMonitorAddKeyword() {
  const input = els.logMonitorKeywordInput;
  const raw = (input?.value || '').trim();
  if (!raw) return;

  const isRegex = els.logMonitorIsRegex?.checked || false;
  const caseSensitive = els.logMonitorCaseSensitive?.checked || false;

  // Each addition is one literal string, or one complete regex expression.
  const texts = [raw];
  if (!texts.length) return;
  if (state.logMonitor.keywords.length >= 100 || texts.length > 100) {
    appendTerminal('[monitor] Use at most 100 monitored strings.');
    return;
  }

  for (const text of texts) {
    if (isRegex) {
      try {
        new RegExp(text, caseSensitive ? '' : 'i');
      } catch (e) {
        appendTerminal(`[monitor] Invalid regex: ${e.message}`);
        return;
      }
    }
  }
  if (state.logMonitor.keywords.some((keyword) => keyword.text === raw
      && keyword.isRegex === isRegex && keyword.caseSensitive === caseSensitive)) {
    appendTerminal('[monitor] This string is already being monitored.');
    return;
  }
  const [group] = ProbexTracker.normalizeGroups([{
    id: `kw_${Date.now()}_${++logMonitorKeywordIdCounter}`,
    name: raw,
    patterns: texts, color: logMonitorNextGroupColor(), isRegex, caseSensitive,
  }]);
  state.logMonitor.keywords.push({ ...group, hits: 0, lastMatch: null });

  input.value = '';
  logMonitorRenderKeywords();
  logMonitorRenderStats();

  // Auto-start if not already running
  if (!state.logMonitor.enabled && state.logMonitor.keywords.length > 0) {
    logMonitorStart();
  }
  void saveProfile();
}

function logMonitorRemoveKeyword(id) {
  const removed = state.logMonitor.keywords.find((keyword) => keyword.id === id);
  state.logMonitor.keywords = state.logMonitor.keywords.filter(k => k.id !== id);
  // Events are stored per matched line, so drop only the removed keyword and
  // keep events that other keywords still cover.
  if (removed) {
    const tracker = logMonitorTracker();
    tracker.matches = tracker.matches
      .map((match) => {
        const matchedKeywords = (match.matchedGroupIds?.length
          ? state.logMonitor.keywords.filter((group) => match.matchedGroupIds.includes(group.id)).map((group) => group.text)
          : (match.matchedKeywords || []).filter((text) => text !== removed.text));
        match.matchedGroupIds = (match.matchedGroupIds || []).filter((groupId) => groupId !== id);
        match.matchedKeywords = matchedKeywords;
        return match;
      })
      .filter((match) => match.matchedKeywords.length > 0);
    state.logMonitor.matches = tracker.matches;
    if (tracker.preview && !tracker.matches.includes(tracker.preview)) { tracker.preview = null; }
  }
  logMonitorRenderKeywords();
  logMonitorRenderStats();
  renderTrackHits();
  scheduleTrackRailRender();
  logMonitorSyncHighlights();
  void saveProfile();

  if (!state.logMonitor.keywords.length) {
    logMonitorStop();
  }
}

function logMonitorStart() {
  if (state.logMonitor.enabled) return;
  state.logMonitor.generation = (state.logMonitor.generation || 0) + 1;
  state.logMonitor.enabled = true;
  // Nothing is seeded from the screen: line numbers come from the buffer rows
  // each write lands on, so content that was already there needs no handling.
  // Only the half-assembled line is dropped, so tracking starts on a boundary.
  state.logMonitor.pendingLine = '';
  state.logMonitor.pendingPosition = null;
  state.logMonitor.endedWithCR = false;
  if (state.logMonitor.tracker) { state.logMonitor.tracker.preview = null; }
  logMonitorRenderStats();
  if (els.logMonitorToggle) {
    setButtonIcon(els.logMonitorToggle, 'pause');
    els.logMonitorToggle.title = 'Stop monitoring';
  }
  appendTerminal('[monitor] Tracking started.');
}

function logMonitorStop({ silent = false } = {}) {
  if (!state.logMonitor.enabled) { return; }
  state.logMonitor.generation = (state.logMonitor.generation || 0) + 1;
  state.logMonitor.enabled = false;
  logMonitorRenderStats();
  if (els.logMonitorToggle) {
    setButtonIcon(els.logMonitorToggle, 'play');
    els.logMonitorToggle.title = 'Start monitoring';
  }
  if (!silent) {
    appendTerminal('[monitor] Tracking stopped.');
  }
}

function logMonitorToggle() {
  if (state.logMonitor.enabled) {
    logMonitorStop();
  } else if (state.logMonitor.keywords.length > 0) {
    logMonitorStart();
  }
}

function logMonitorReset() {
  state.logMonitor.generation = (state.logMonitor.generation || 0) + 1;
  logMonitorClearHighlights();
  logMonitorDisposeMarkers();
  if (state.logMonitor.tracker) { state.logMonitor.tracker.reset(); }
  // Keep `matches` aliased to the model's array so both stay in sync.
  state.logMonitor.matches = state.logMonitor.tracker ? state.logMonitor.tracker.matches : [];
  state.logMonitor.totalLines = 0;
  state.logMonitor.lastMatchLine = null;
  state.logMonitor.activeEvent = null;
  state.logMonitor.discarded = 0;
  state.logMonitor.limitWarned = false;
  state.logMonitor.pendingLine = '';
  state.logMonitor.pendingPosition = null;
  state.logMonitor.endedWithCR = false;
  state.logMonitor.keywords.forEach(k => { k.hits = 0; k.lastMatch = null; });
  logMonitorRenderKeywords();
  logMonitorRenderStats();
  renderTrackHits();
  scheduleTrackRailRender();
  if (els.logMonitorLastMatch) {
    els.logMonitorLastMatch.classList.add('hidden');
  }
}

function logMonitorClear() {
  logMonitorReset();
}

// The monitor is scoped to the active session: only that stream is fed to the
// tracker (see flushTerminalDataQueue). Once that session is gone there is
// nothing left to monitor, so stop — reporting "Active" against a stream that
// no longer exists is what made it look like it kept tracking after the port was
// closed. The keyword list survives (it is configuration, not state), and so do
// the hits already captured: they are the record of what the device sent, and
// they stay jumpable as long as the buffer that holds them is alive. Mirrors the
// extension, which stops the tracker when the panel disconnects.
function logMonitorStopForSession(reason) {
  if (!state.logMonitor.enabled) { return; }
  logMonitorStop({ silent: true });
  appendTerminal(`[monitor] Tracking stopped: ${reason}.`);
}

// Drops the markers belonging to a terminal that is going away, so hits that can
// no longer be located report as stale instead of pointing at a dead buffer.
// Their rows resolve to -1 from here on; see logMonitorResolvePosition.
function logMonitorReleaseTerminal(term) {
  if (!term) { return; }
  logMonitorClearHighlights(term);
  const queue = logMonitorWriteQueues.get(term);
  if (queue) { queue.entries = []; queue.closed = true; }
  for (const chunk of state.logMonitor.chunks) {
    if (chunk.term === term) { logMonitorDisposeChunk(chunk); }
  }
  state.logMonitor.pendingLine = '';
  state.logMonitor.pendingPosition = null;
}

function logMonitorGetContextWindow() {
  const raw = els.logMonitorContextWindow?.value;
  const val = parseInt(raw, 10);
  const fallback = clampTrackWindowSize(state.profile?.settings?.trackWindowSize);
  if (!Number.isFinite(val)) { return fallback; }
  return Math.max(MIN_TRACK_WINDOW_SIZE, Math.min(MAX_TRACK_WINDOW_SIZE, val));
}

function logMonitorActiveTerminal() {
  const entry = terminalMap.get(state.activeTerminalKey) || terminalMap.get('');
  return entry?.xterm || xterm || null;
}

// ── Hit position mapping ──────────────────────────────────────────────
//
// A hit's line number is the terminal's own line number: the xterm buffer row
// index + 1, which is exactly what the gutter renders (renderLiveLineNumbers)
// and what the rest of the app resolves (getLineTextByNumber,
// extractSelectedRangeTextFromXterm). Counting lines off the raw text stream
// instead — as this used to — could never agree with the gutter: wrapped lines
// consume one gutter row each, a trimmed scrollback shifts every number down,
// `[app]`/`[monitor]` messages reach state.terminalText without ever being
// written to the terminal, and splitting a chunk that ends in a line break
// yields a trailing empty string, so the counter grew by a spurious line per
// chunk on a stream that arrives in read-sized pieces.
//
// A position is `{ chunk, offset }`: `chunk` is one applied write, `offset` is
// the row offset of the line's first row relative to the chunk's first row.
// Rows resolve lazily through the chunk's marker, so they follow the buffer as
// it scrolls and turn to -1 once the line is trimmed away.

// Start rows of the logical lines that BEGIN inside [fromRow, toRow].
//
// xterm gives every wrapped continuation its own buffer row and flags it with
// `isWrapped`, so an unwrapped row is the first row of a logical line. Walking
// the span yields one start row per logical line, in order, with wrapping
// accounted for. `startsMidLine` suppresses `fromRow` when the write continues
// a line that began in an earlier chunk — that row holds the earlier line's
// opening text, so it starts nothing here.
function logMonitorLineStartRows(buffer, fromRow, toRow, startsMidLine) {
  const rows = [];
  if (!buffer || typeof buffer.getLine !== 'function') { return rows; }
  if (!Number.isFinite(fromRow) || !Number.isFinite(toRow) || toRow < fromRow) { return rows; }
  for (let row = fromRow; row <= toRow; row += 1) {
    const line = buffer.getLine(row);
    if (!line) { break; }
    if (line.isWrapped) { continue; }
    if (row === fromRow && startsMidLine) { continue; }
    rows.push(row);
  }
  return rows;
}

function logMonitorDisposeChunk(chunk) {
  if (!chunk || chunk.disposed) { return; }
  chunk.disposed = true;
  if (chunk.marker) { try { chunk.marker.dispose(); } catch (_) { /* ignore */ } }
}

function logMonitorPruneChunks() {
  while (state.logMonitor.chunks.length > TRACKER_MAX_CHUNKS) {
    logMonitorDisposeChunk(state.logMonitor.chunks.shift());
  }
}

// Opens a chunk for the write that is about to be handed to xterm. The marker
// is registered BEFORE the write: markers follow the row they were created on,
// so registering first pins the chunk's first row however far behind the async
// parser is. Registering after the write — as this used to — landed the marker a
// whole chunk early whenever an earlier write was still pending, which is why
// hits intermittently resolved to the wrong row or to nothing at all.
function logMonitorBeginChunk(term) {
  let marker = null;
  if (term && typeof term.registerMarker === 'function') {
    try { marker = term.registerMarker(0); } catch (_) { marker = null; }
  }
  const chunk = { term, marker, key: state.activeTerminalKey, disposed: false };
  state.logMonitor.chunks.push(chunk);
  logMonitorPruneChunks();
  return chunk;
}

// Resolves a position to the buffer row it currently occupies plus the terminal
// that owns that buffer. `row` is -1 when the line has scrolled out of the
// retained buffer, when the owning terminal has been disposed, or when the
// position was never resolvable. Resolution always goes through the OWNING
// terminal: after a drop or reconnect the active terminal is a different one,
// and rows from the old buffer mean nothing there.
function logMonitorResolvePosition(position) {
  if (position?.marker) {
    const row = Number(position.marker.line);
    return { row: Number.isFinite(row) && row >= 0 ? row : -1, term: position.term };
  }
  if (!position || !position.chunk) { return { row: -1, term: null }; }
  const chunk = position.chunk;
  const term = chunk.term || null;
  if (chunk.disposed) { return { row: -1, term }; }
  let base = -1;
  try {
    base = chunk.marker ? Number(chunk.marker.line) : -1;
  } catch (_) {
    // Accessing a marker on a disposed terminal throws.
    base = -1;
  }
  if (!Number.isFinite(base) || base < 0) { return { row: -1, term }; }
  return { row: base + position.offset, term };
}

function logMonitorRowForPosition(position) {
  return logMonitorResolvePosition(position).row;
}

// The number the gutter shows for a line, or null once it is no longer in the
// buffer. Reports want the bare number.
function logMonitorLineNumber(position) {
  const row = logMonitorRowForPosition(position);
  return row >= 0 ? row + 1 : null;
}

// Display form of the above, for the hit list and the rail.
function logMonitorLineLabel(position) {
  const line = logMonitorLineNumber(position);
  return line === null ? 'L—' : `L${line}`;
}

// Bare line number for reports. A report outlives the buffer it describes, so a
// hit whose line has since scrolled away is written as a dash rather than as a
// number that no longer means anything.
function hitLineLabel(match) {
  const line = logMonitorLineNumber(match?.position);
  return line === null ? '—' : String(line);
}

function logMonitorDisposeMarkers() {
  logMonitorClearHighlights();
  for (const chunk of state.logMonitor.chunks) {
    logMonitorDisposeChunk(chunk);
  }
  state.logMonitor.chunks = [];
}

// The keyword tracker model lives in tracker-model.js so it can be unit tested
// without a DOM. One event is produced per matching line, carrying every
// keyword that matched plus the +/- window of surrounding lines.
function logMonitorTracker() {
  if (!state.logMonitor.tracker) {
    state.logMonitor.tracker = ProbexTracker.createTracker({
      windowSize: state.logMonitor.contextWindow,
      maxEvents: state.logMonitor.maxMatches,
    });
  }
  return state.logMonitor.tracker;
}

function logMonitorWantsFeed() {
  return state.logMonitor.enabled && state.logMonitor.keywords.length > 0;
}

// Every write to a session terminal goes through this per-terminal queue: device
// output, and Auto Reply's inline hint. Two things ride on the ordering. A hint
// is drawn for a prompt in the chunk that was just fed, and xterm may still be
// applying an earlier chunk, so writing the hint directly would put it above
// the prompt it belongs to. And the log monitor opens a chunk per device write,
// so the hint must not be one: it is not device output, and indexing it would
// make a keyword match on the app's own prose.
//
// A raw entry goes through the highlight wrapper's escape hatch, which flushes
// the wrapper's carried tail first and skips re-highlighting. Hint text has no
// newline, so the normal path would hold it in `carryOver` and splice it into
// the next device line.
function queueTerminalWrite(term, text, { monitor = true, raw = false, monitorText = text, timestamps = null } = {}) {
  if (!term) { return; }
  const value = String(text == null ? '' : text);
  if (!value) { return; }
  let queue = logMonitorWriteQueues.get(term);
  if (!queue) {
    queue = { entries: [], writing: false, closed: false };
    logMonitorWriteQueues.set(term, queue);
  }
  queue.entries.push({ text: value, monitor, raw, monitorText, timestamps });
  const drain = () => {
    if (queue.closed || queue.writing) { return; }
    const entry = queue.entries.shift();
    if (!entry) { return; }
    queue.writing = true;
    const generation = state.logMonitor.generation || 0;
    const chunk = entry.monitor && logMonitorWantsFeed() ? logMonitorBeginChunk(term) : null;
    const done = () => {
      if (chunk && !queue.closed && term === logMonitorActiveTerminal()
          && generation === (state.logMonitor.generation || 0)) { logMonitorFeedRaw(entry.monitorText, chunk, entry.timestamps); }
      queue.writing = false;
      scheduleLiveLineNumberRefresh();
      drain();
    };
    if (entry.raw && typeof term.probexRawWrite === 'function') {
      term.probexRawWrite(entry.text, done);
    } else if (typeof term.write === 'function') {
      term.write(entry.text, done);
    } else {
      done();
    }
  };
  drain();
}

function writeMonitoredTerminal(term, text, monitorText = text, timestamps = null) {
  queueTerminalWrite(term, text, { monitorText, timestamps });
}

function logMonitorPlainText(text) {
  return String(text || '').replace(ANSI_ANY_PATTERN, '').replace(/\x08/g, '');
}

function logMonitorNextGroupColor() {
  const used = new Set(state.logMonitor.keywords.map((group) => group.color?.toLowerCase()));
  let index = 0;
  while (used.has(ProbexTracker.groupColor(index))) { index += 1; }
  return ProbexTracker.groupColor(index);
}

function logMonitorVisibleLine(position, fallback) {
  const { term, row } = logMonitorResolvePosition(position);
  if (!term || row < 0) { return logMonitorPlainText(fallback); }
  const buffer = term.buffer.active;
  const first = buffer.getLine(row);
  if (typeof first?.translateToString !== 'function') { return logMonitorPlainText(fallback); }
  let text = '';
  let current = row;
  do {
    const wraps = buffer.getLine(current + 1)?.isWrapped;
    text += buffer.getLine(current).translateToString(!wraps);
    current += 1;
    if (!wraps) { break; }
  } while (current < buffer.length);
  return text;
}

function logMonitorGroupsForMatch(match) {
  return state.logMonitor.keywords.filter((group) => match.matchedGroupIds
    ? match.matchedGroupIds.includes(group.id)
    : (match.matchedKeywords || []).includes(group.text));
}

function logMonitorUpdateEvent(event, groups) {
  const previous = event.matchedGroupIds || [];
  event.matchedGroupIds = groups.map((group) => group.id);
  for (const group of state.logMonitor.keywords) {
    if (previous.includes(group.id) && !event.matchedGroupIds.includes(group.id)) {
      group.hits = Math.max(0, (group.hits || 0) - 1);
    }
  }
  for (const group of groups) {
    if (!previous.includes(group.id)) { group.hits = (group.hits || 0) + 1; }
    group.lastMatch = event.lineNumber;
  }
  if (event.position?.marker) {
    for (const entry of event.contextLines) {
      if (entry.n === event.lineNumber) { entry.position = event.position; }
    }
    return;
  }
  const { term, row } = logMonitorResolvePosition(event.position);
  if (!term || row < 0 || typeof term.registerMarker !== 'function') { return; }
  const buffer = term.buffer.active;
  const cursorRow = buffer.baseY + buffer.cursorY;
  const marker = term.registerMarker(row - cursorRow);
  if (marker) {
    event.position = { term, marker };
    for (const entry of event.contextLines) {
      if (entry.n === event.lineNumber) { entry.position = event.position; }
    }
  }
}

function logMonitorClearHighlights(term) {
  for (const [event, record] of logMonitorHighlights) {
    if (term && event.position?.term !== term) { continue; }
    record.decoration?.dispose();
    event.position?.marker?.dispose();
    logMonitorHighlights.delete(event);
  }
}

function logMonitorSyncHighlights() {
  const events = new Set(state.logMonitor.matches);
  if (state.logMonitor.activeEvent && !events.has(state.logMonitor.activeEvent)) {
    state.logMonitor.activeEvent = null;
  }
  for (const [event, record] of logMonitorHighlights) {
    if (events.has(event) && logMonitorRowForPosition(event.position) >= 0) { continue; }
    record.decoration?.dispose();
    event.position?.marker?.dispose();
    logMonitorHighlights.delete(event);
  }
  for (const event of events) {
    const { term, row } = logMonitorResolvePosition(event.position);
    if (!term || row < 0 || !event.position?.marker) { continue; }
    const groups = logMonitorGroupsForMatch(event);
    if (!groups.length) { continue; }
    const color = groups[0].color || ProbexTracker.GROUP_COLORS[0];
    let height = 1;
    while (term.buffer.active.getLine(row + height)?.isWrapped) { height += 1; }
    const active = event === state.logMonitor.activeEvent;
    const existing = logMonitorHighlights.get(event);
    if (existing && existing.color === color && existing.cols === term.cols
        && existing.height === height && existing.active === active) { continue; }
    existing?.decoration?.dispose();
    const record = { color, cols: term.cols, height, active, decoration: null };
    logMonitorHighlights.set(event, record);
    if (typeof term.registerDecoration !== 'function') { continue; }
    const decoration = term.registerDecoration({
      marker: event.position.marker, x: 0, width: term.cols, height, layer: 'bottom',
    });
    if (!decoration) {
      appendTerminal(`[monitor] Could not highlight ${logMonitorLineLabel(event.position)}.`);
      continue;
    }
    record.decoration = decoration;
    decoration.onRender((element) => {
      element.classList.add('log-monitor-line-highlight');
      element.style.backgroundColor = `${color}${active ? '60' : '28'}`;
      element.style.boxShadow = active ? `inset 3px 0 ${color}` : '';
    });
  }
}

function logMonitorTimestampPrefixes(rawText, timestamps, skipLeadingLf) {
  if (!timestamps || (!timestamps.initialPrefix && !timestamps.insertions.length)) return [];
  // Associate generated prefixes with the monitor's logical lines across writes.
  const prefixes = [];
  let prefix = skipLeadingLf ? '' : timestamps.initialPrefix;
  let insertion = 0;
  for (let i = skipLeadingLf ? 1 : 0; i < rawText.length; i += 1) {
    while (insertion < timestamps.insertions.length && timestamps.insertions[insertion].offset <= i) {
      prefix = timestamps.insertions[insertion].prefix;
      insertion += 1;
    }
    if (rawText[i] === '\r' || rawText[i] === '\n') {
      prefixes.push(prefix);
      prefix = '';
      if (rawText[i] === '\r' && rawText[i + 1] === '\n') i += 1;
    }
  }
  prefixes.push(prefix);
  return prefixes;
}

function logMonitorMatchableLine(visibleLine, rawLine, prefix) {
  // A fallback line is already raw; keep visible text for hit positions and context.
  if (prefix && visibleLine.startsWith(prefix) && visibleLine !== logMonitorPlainText(rawLine)) {
    return visibleLine.slice(prefix.length);
  }
  return visibleLine;
}

function logMonitorFeedRaw(rawText, chunk, timestamps = null) {
  if (!state.logMonitor.enabled || !state.logMonitor.keywords.length) return;

  const contextWindow = logMonitorGetContextWindow();
  const tracker = logMonitorTracker();
  if (tracker.windowSize !== contextWindow) {
    tracker.windowSize = contextWindow;
  }
  state.logMonitor.contextWindow = contextWindow;

  const term = chunk?.term || logMonitorActiveTerminal();
  const buffer = term?.buffer?.active;

  // Assemble logical lines across writes. The transport splits wherever it
  // likes, so a line routinely arrives in pieces; feeding each piece as its own
  // line both missed keywords spanning the boundary and inflated the count.
  const pendingLine = state.logMonitor.pendingLine || '';
  const pendingBeganEarlier = pendingLine.length > 0;
  const splitCRLF = state.logMonitor.endedWithCR && rawText.startsWith('\n');
  state.logMonitor.endedWithCR = rawText.endsWith('\r');
  const parts = (pendingLine + (splitCRLF ? rawText.slice(1) : rawText)).split(/\r\n|\r|\n/);
  const prefixes = logMonitorTimestampPrefixes(rawText, timestamps, splitCRLF);
  // The last piece is either the line still unfinished, or the empty string a
  // trailing break leaves behind. Popping settles both cases the same way.
  const tail = parts.pop() ?? '';

  // Rows this write occupies, in the buffer's own numbering. The marker pins the
  // first row; the cursor marks the end. A cursor parked at column 0 is resting
  // on a fresh row that holds none of this write's text.
  let fromRow = -1;
  if (chunk) {
    try { fromRow = chunk.marker ? Number(chunk.marker.line) : -1; } catch (_) { fromRow = -1; }
  }
  let lastRow = -1;
  if (buffer) {
    const cursorRow = Number(buffer.baseY || 0) + Number(buffer.cursorY || 0);
    lastRow = (Number(buffer.cursorX || 0) === 0 && cursorRow > fromRow) ? cursorRow - 1 : cursorRow;
  }

  let starts;
  let missingStarts = 0;
  if (fromRow < 0 && buffer && chunk && typeof term.registerMarker === 'function') {
    // A single burst can trim its own starting row. Anchor the surviving span
    // at its end instead of losing every hit in that burst.
    const cursorRow = Number(buffer.baseY || 0) + Number(buffer.cursorY || 0);
    lastRow = Number(buffer.cursorX || 0) === 0 ? cursorRow - 1 : cursorRow;
    const count = parts.length - (pendingBeganEarlier ? 1 : 0)
      + (tail && !(pendingBeganEarlier && parts.length === 0) ? 1 : 0);
    const retained = logMonitorLineStartRows(buffer, 0, lastRow, false);
    starts = count > 0 ? retained.slice(-count) : [];
    missingStarts = Math.max(0, count - starts.length);
    chunk.marker = term.registerMarker(0);
    fromRow = chunk.marker ? Number(chunk.marker.line) : -1;
  } else {
    starts = logMonitorLineStartRows(buffer, fromRow, lastRow, pendingBeganEarlier || splitCRLF);
  }
  const positionFor = (index) => {
    if (!chunk) { return null; }
    if (index < missingStarts) { return null; }
    const row = starts[index - missingStarts];
    const offset = (typeof row === 'number' && fromRow >= 0) ? row - fromRow : 0;
    return { chunk, offset };
  };

  // The rows the lines fed below begin on, so the unfinished tail can be handed
  // the next free one.
  let beginsHere = 0;

  parts.forEach((line, index) => {
    // The first piece completes the line carried in from the previous write, so
    // it keeps that line's original position rather than starting a new row.
    const completesCarried = pendingBeganEarlier && index === 0;
    const position = completesCarried ? state.logMonitor.pendingPosition : positionFor(beginsHere);
    if (!completesCarried) { beginsHere += 1; }

    const visibleLine = logMonitorVisibleLine(position, line);
    const groups = ProbexTracker.matchGroups(
      logMonitorMatchableLine(visibleLine, line, prefixes[index]),
      state.logMonitor.keywords,
    );
    const matchedKeywords = groups.map((group) => group.text);
    const preview = tracker.preview;
    if (preview && !groups.length) { logMonitorUpdateEvent(preview, []); }
    const event = tracker.feedLine(visibleLine, matchedKeywords, position);
    if (event) {
      logMonitorUpdateEvent(event, groups);
      state.logMonitor.lastMatchLine = event.lineNumber;
    }
  });

  // The unfinished tail starts a row of its own only if a break happened in this
  // write; otherwise it is still the line carried in from before. A write with
  // no break at all cannot have started it.
  const tailIsNew = tail !== '' && !(pendingBeganEarlier && parts.length === 0);
  let tailPosition = tailIsNew ? positionFor(beginsHere) : null;
  // The highlight wrapper can hold the unfinished tail back and write it after
  // this callback; the cursor then rests at column 0 of the row the tail will
  // land on, which the scan above deliberately skips.
  if (tailIsNew && chunk && fromRow >= 0 && buffer
      && typeof starts[beginsHere - missingStarts] !== 'number'
      && Number(buffer.cursorX || 0) === 0) {
    const cursorRow = Number(buffer.baseY || 0) + Number(buffer.cursorY || 0);
    if (cursorRow >= fromRow) { tailPosition = { chunk, offset: cursorRow - fromRow }; }
  }
  state.logMonitor.pendingPosition = tail === ''
    ? null
    : (tailIsNew ? tailPosition : state.logMonitor.pendingPosition);
  state.logMonitor.pendingLine = tail;
  if (tail) {
    const visibleLine = logMonitorVisibleLine(state.logMonitor.pendingPosition, tail);
    const groups = ProbexTracker.matchGroups(
      logMonitorMatchableLine(visibleLine, tail, prefixes[parts.length]),
      state.logMonitor.keywords,
    );
    if (tracker.preview && !groups.length) { logMonitorUpdateEvent(tracker.preview, []); }
    const event = tracker.previewLine(visibleLine, groups.map((group) => group.text), state.logMonitor.pendingPosition);
    if (event) {
      logMonitorUpdateEvent(event, groups);
      state.logMonitor.lastMatchLine = event.lineNumber;
    }
  }

  // Mirror the model back onto the render state the UI reads.
  state.logMonitor.totalLines = tracker.lineCount;
  state.logMonitor.matches = tracker.matches;
  state.logMonitor.discarded = tracker.discarded;
  state.logMonitor.limitWarned = tracker.limitWarned;
  logMonitorSyncHighlights();

  // Throttled UI update
  logMonitorScheduleRender();
}

let logMonitorRenderTimer = 0;
function logMonitorScheduleRender() {
  if (logMonitorRenderTimer) return;
  logMonitorRenderTimer = setTimeout(() => {
    logMonitorRenderTimer = 0;
    logMonitorRenderKeywords();
    logMonitorRenderStats();
    logMonitorRenderLastMatch();
    renderTrackHits();
    scheduleTrackRailRender();
  }, 150);
}

// ── Track rail ────────────────────────────────────────────────────────
//
// Markers use the terminal's rendered row geometry, not a whole-buffer scale.

let trackRailRenderPending = false;

function scheduleTrackRailRender() {
  if (trackRailRenderPending) { return; }
  trackRailRenderPending = true;
  requestAnimationFrame(() => {
    trackRailRenderPending = false;
    renderTrackRail();
  });
}

function renderTrackRail() {
  const railEl = els.trackRail;
  if (!railEl) { return; }
  updateFooterMarkers();
  railEl.textContent = '';
  const hide = () => {
    railEl.classList.add('hidden');
    railEl.setAttribute('aria-hidden', 'true');
  };
  const matches = state.logMonitor.matches;
  if (!state.logMonitor.markersVisible) {
    hide();
    return;
  }

  const term = activeTerminalForJump();
  const buffer = term?.buffer?.active;
  if (!buffer) {
    hide();
    return;
  }

  // Shown before measuring: the `hidden` class is `display: none`, which zeroes
  // the box, so a hidden rail would always measure 0×0 and re-hide itself
  // forever. Every early return past this point hides it again.
  railEl.classList.remove('hidden');
  railEl.setAttribute('aria-hidden', 'false');

  const railRect = railEl.getBoundingClientRect();
  if (railRect.height <= 0) {
    hide();
    return;
  }
  const rowsRect = term.element?.querySelector('.xterm-rows')?.getBoundingClientRect();
  if (!rowsRect || rowsRect.height <= 0) { hide(); return; }
  const viewportY = Math.max(0, Number(buffer.viewportY || 0));
  const rowHeight = rowsRect.height / Math.max(1, term.rows);
  const topOffset = rowsRect.top - railRect.top;

  const appendMarker = (row, title, color, className, jump) => {
    if (row < viewportY || row >= viewportY + term.rows) { return null; }
    const block = document.createElement('button');
    block.type = 'button';
    block.className = className;
    block.style.top = `${topOffset + (row - viewportY) * rowHeight}px`;
    block.style.height = `${rowHeight}px`;
    block.style.backgroundColor = color;
    block.title = title;
    block.setAttribute('aria-label', title);
    block.addEventListener('click', (event) => {
      event.preventDefault();
      event.stopPropagation();
      jump();
      scheduleTrackRailRender();
    });
    railEl.appendChild(block);
    return block;
  };

  for (const match of matches) {
    const resolved = logMonitorResolvePosition(match.position);
    // Only hits living in the terminal being drawn can be placed on its rail;
    // rows from another buffer would land on unrelated text.
    if (resolved.term && resolved.term !== term) { continue; }
    const row = resolved.row;
    if (row < 0 || row >= viewportY + term.rows) { continue; }
    let endRow = row;
    while (buffer.getLine(endRow + 1)?.isWrapped) { endRow += 1; }
    if (endRow < viewportY) { continue; }
    const groups = logMonitorGroupsForMatch(match);
    for (let visibleRow = Math.max(row, viewportY); visibleRow <= Math.min(endRow, viewportY + term.rows - 1); visibleRow += 1) {
      groups.forEach((group, index) => {
        const block = appendMarker(visibleRow, `L${row + 1} · ${group.name || group.text}\n${logMonitorPlainText(match.line)}`,
          group.color || ProbexTracker.GROUP_COLORS[0],
          'track-marker' + (match === state.logMonitor.activeEvent ? ' active' : ''), () => {
            state.logMonitor.activeEvent = match;
            jumpToTrackMatch(match);
          });
        if (block && groups.length > 1) {
          block.style.width = `${100 / groups.length}%`;
          block.style.right = `${index * 100 / groups.length}%`;
        }
      });
    }
  }
  for (const { mark, row } of activeLineMarkEntries()) {
    appendMarker(row, `L${row + 1} · Manual mark\n${mark.snippet}`, '#ffb020',
      'track-marker is-manual', () => jumpToLineMark(mark));
  }
}

// ── Hit list ──────────────────────────────────────────────────────────

function trackHitTime(iso) {
  if (!iso) { return ''; }
  const date = new Date(iso);
  return Number.isNaN(date.getTime()) ? '' : date.toLocaleTimeString([], { hour12: false });
}

function renderTrackHits() {
  const hitsEl = els.trackHits;
  if (!hitsEl) { return; }
  const matches = state.logMonitor.matches;
  if (!state.logMonitor.enabled && matches.length === 0) {
    hitsEl.textContent = '';
    return;
  }
  if (matches.length === 0) {
    hitsEl.innerHTML = '<div class="track-hits-empty">Waiting for matches…</div>';
    return;
  }
  const recent = matches.slice(-50).reverse();
  hitsEl.innerHTML = recent.map((match, index) => {
    // Built raw and escaped once below — escaping here too would double-encode.
    const context = (match.contextLines || []).map((entry) => {
      const marker = entry.position === match.position ? '>>' : '  ';
      return `${marker} ${logMonitorLineLabel(entry.position)}: ${entry.text}`;
    }).join('\n');
    const row = logMonitorRowForPosition(match.position);
    const stale = row < 0 ? ' is-stale' : '';
    return `<div class="track-hit${stale}" data-hit-index="${matches.length - 1 - index}" title="${escapeHtml(context)}">
      <span class="track-hit-meta">${logMonitorLineLabel(match.position)} · ${escapeHtml(trackHitTime(match.timestamp))}</span>
      <span class="track-hit-kw">${logMonitorGroupLabels(match)}</span>
      <span class="track-hit-text">${escapeHtml(logMonitorPlainText(match.line).trim())}</span>
    </div>`;
  }).join('');

  hitsEl.querySelectorAll('.track-hit').forEach((node) => {
    node.addEventListener('click', () => {
      const match = state.logMonitor.matches[Number(node.dataset.hitIndex)];
      if (!match) { return; }
      state.logMonitor.activeEvent = match;
      jumpToTrackMatch(match);
      scheduleTrackRailRender();
    });
  });
}

function logMonitorGroupLabels(match) {
  return logMonitorGroupsForMatch(match).map((group) => (
    `<span class="log-monitor-group-label" style="--group-color:${/^#[0-9a-f]{6}$/i.test(group.color || '') ? group.color : '#ff4d4f'}">${escapeHtml(group.name || group.text)}</span>`
  )).join(' ');
}

function jumpToTrackMatch(match) {
  // Scrolls the terminal that OWNS the hit, not whichever one is active now: a
  // hit captured before a drop or reconnect belongs to a different buffer, where
  // its row would point at unrelated text.
  const { row, term } = logMonitorResolvePosition(match.position);
  if (!term || row < 0 || typeof term.scrollToLine !== 'function') {
    appendTerminal(`[monitor] ${logMonitorLineLabel(match.position)} is no longer in the terminal buffer.`);
    return;
  }
  if (term !== activeTerminalForJump()) {
    appendTerminal('[monitor] This match belongs to another terminal. Select its session first.');
    return;
  }
  if (!scrollTerminalToRow(term, row)) {
    appendTerminal('[monitor] Could not scroll to the matching line.');
    return;
  }
  state.logMonitor.activeEvent = match;
  flashLineJumpTarget(row + 1);
  logMonitorSyncHighlights();
}


function logMonitorRenderKeywords() {
  if (!els.logMonitorKeywordList) return;
  const keywords = state.logMonitor.keywords;
  if (!keywords.length) {
    els.logMonitorKeywordList.innerHTML = '<div class="empty-note">Add strings to start tracking. Each string gets its own color.</div>';
    return;
  }
  els.logMonitorKeywordList.innerHTML = keywords.map(kw => `
    <div class="log-monitor-kw-chip" title="${escapeHtml(kw.isRegex ? 'regex' : 'plain')}: ${escapeHtml(kw.text)}${kw.caseSensitive ? ' (case-sensitive)' : ''}">
      <input class="log-monitor-group-color" type="color" value="${escapeHtml(kw.color || '#ff4d4f')}" data-group-id="${escapeHtml(kw.id)}" aria-label="Color for ${escapeHtml(kw.name || kw.text)}">
      <span class="log-monitor-kw-type">${kw.isRegex ? '.*' : 'ab'}</span>
      <span class="log-monitor-kw-text">${escapeHtml(kw.text)}</span>
      <span class="log-monitor-kw-hits">${kw.hits}</span>
      <button class="log-monitor-kw-remove" data-kw-id="${kw.id}" title="Remove keyword">${iconMarkup('trash')}</button>
    </div>
  `).join('');
  els.logMonitorKeywordList.querySelectorAll('.log-monitor-group-color').forEach((input) => {
    input.addEventListener('change', () => {
      const group = state.logMonitor.keywords.find((item) => item.id === input.dataset.groupId);
      if (!group || !/^#[0-9a-f]{6}$/i.test(input.value)) { return; }
      if (state.logMonitor.keywords.some((other) => other !== group
          && other.color?.toLowerCase() === input.value.toLowerCase())) {
        input.value = group.color;
        appendTerminal('[monitor] Each string needs a distinct color. Please choose another color.');
        return;
      }
      group.color = input.value;
      logMonitorSyncHighlights();
      scheduleTrackRailRender();
      void saveProfile();
    });
  });

  // Bind remove buttons
  els.logMonitorKeywordList.querySelectorAll('.log-monitor-kw-remove').forEach(btn => {
    btn.addEventListener('click', () => logMonitorRemoveKeyword(btn.dataset.kwId));
  });
}

function logMonitorRenderStats() {
  // Marker counts include retained monitor hits even if the sidebar is hidden.
  updateAnalysisBadges();
  updateFooterMarkers();
  if (state.analysisDock.open && ['markers', 'monitor'].includes(state.activeConsoleTab)) {
    scheduleConsoleRender();
  }
  if (!els.logMonitorStats) return;
  const totalHits = state.logMonitor.keywords.reduce((sum, kw) => sum + kw.hits, 0);

  if (state.logMonitor.keywords.length === 0 && !state.logMonitor.enabled) {
    els.logMonitorStats.classList.add('hidden');
  } else {
    els.logMonitorStats.classList.remove('hidden');
  }

  if (els.logMonitorHitCount) {
    els.logMonitorHitCount.textContent = String(totalHits);
  }
  if (els.logMonitorLineCount) {
    els.logMonitorLineCount.textContent = String(state.logMonitor.totalLines);
  }
  if (els.logMonitorDroppedCount) {
    els.logMonitorDroppedCount.textContent = String(state.logMonitor.discarded);
    els.logMonitorDroppedCount.title = state.logMonitor.limitWarned
      ? `Event cap reached (${state.logMonitor.maxMatches}); oldest matches were discarded.`
      : '';
  }
  if (els.logMonitorStatus) {
    els.logMonitorStatus.textContent = state.logMonitor.enabled ? 'Active' : 'Idle';
    els.logMonitorStatus.className = 'log-monitor-stat-value ' +
      (state.logMonitor.enabled ? 'log-monitor-status-active' : 'log-monitor-status-idle');
  }
}

function logMonitorRenderLastMatch() {
  if (!els.logMonitorLastMatch) return;
  if (!state.logMonitor.matches.length) {
    els.logMonitorLastMatch.classList.add('hidden');
    return;
  }
  els.logMonitorLastMatch.classList.remove('hidden');
  const lastMatch = state.logMonitor.matches[state.logMonitor.matches.length - 1];
  if (lastMatch) {
    els.logMonitorLastMatch.innerHTML = `
      <span class="log-monitor-last-label">Last:</span>
      <span class="log-monitor-last-kw">${logMonitorGroupLabels(lastMatch)}</span>
      <span class="log-monitor-last-ln">@${logMonitorLineLabel(lastMatch.position)}</span>
      <span class="log-monitor-last-text">${escapeHtml(lastMatch.line.length > 60 ? lastMatch.line.slice(0, 60) + '…' : lastMatch.line)}</span>
    `;
  }
}

async function logMonitorExport() {
  const matches = state.logMonitor.matches;
  if (!matches.length) {
    appendTerminal('[monitor] No matches to export.');
    return;
  }

  const report = buildTrackerReport();
  const defaultName = `monitor-report_${new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19)}.md`;

  try {
    // "Report dir" writes straight to the configured directory with no dialog.
    if (reportDirEnabled()) {
      const saved = await requestJson('/api/tracker/report', {
        method: 'POST',
        body: { filename: defaultName, content: report },
      });
      appendTerminal(`[monitor] Report saved to ${saved.outputPath}`);
      return;
    }

    const result = await window.probexDesktop?.showSaveDialog?.({
      title: 'Export Monitor Report',
      defaultPath: defaultName,
      filters: [
        { name: 'Markdown', extensions: ['md'] },
        { name: 'All Files', extensions: ['*'] },
      ],
    });
    if (result?.canceled || !result?.filePath) return;

    await requestJson('/api/log/save', {
      method: 'POST',
      body: { filePath: result.filePath, content: report },
    });
    appendTerminal(`[monitor] Report exported to ${result.filePath}`);
  } catch (error) {
    appendTerminal(`[monitor] Export failed: ${error.message}`);
  }
}

function reportDirEnabled() {
  if (els.logMonitorReportDirToggle?.checked !== true) { return false; }
  const dir = String(state.profile?.settings?.trackReportDir || '').trim();
  if (!dir) {
    appendTerminal('[monitor] No report directory configured — set one in Settings.');
    return false;
  }
  return true;
}

// Report format mirrors the extension's `WebviewLogTracker.generateReport()`.
function buildTrackerReport() {
  const tracker = state.logMonitor;
  const matches = tracker.matches;
  const keywords = tracker.keywords;
  const tick = '`';
  const lines = [];
  lines.push('# Serial Log Tracking Report');
  lines.push('');
  lines.push('## Session Metadata');
  lines.push('');
  lines.push(`- **Keyword**: ${keywords.map((kw) => `${tick}${kw.text}${tick}${kw.isRegex ? ' (regex)' : ''}`).join(', ') || '(none)'}`);
  lines.push(`- **Window size**: +/-${tracker.contextWindow} lines`);
  lines.push(`- **Port**: ${state.serialConfig.port || state.sessionId || 'unknown'}`);
  lines.push(`- **Total lines processed**: ${tracker.totalLines}`);
  lines.push('');
  if (tracker.discarded > 0) {
    lines.push(`> **Warning**: Event limit exceeded. ${matches.length} events captured, ${tracker.discarded} events discarded.`);
    lines.push('');
  }
  lines.push('## Statistics');
  lines.push('');
  lines.push(`- **Total hits**: ${matches.length}`);
  if (matches.length > 0) {
    lines.push(`- **First hit**: line ${hitLineLabel(matches[0])} @ ${matches[0].timestamp || ''}`);
    lines.push(`- **Last hit**: line ${hitLineLabel(matches[matches.length - 1])} @ ${matches[matches.length - 1].timestamp || ''}`);
  } else {
    lines.push('- No keyword matches found during this session.');
  }
  lines.push('');

  if (matches.length > 0) {
    lines.push('## Match Timeline');
    lines.push('');
    lines.push('| # | Line | Timestamp | Match Preview |');
    lines.push('|---|------|-----------|---------------|');
    matches.forEach((match, index) => {
      const trimmed = match.line.trim();
      let preview = trimmed.slice(0, 80) + (trimmed.length > 80 ? '...' : '');
      preview = preview.replace(/\|/g, '\\|').split(tick).join('\\' + tick);
      lines.push(`| ${index + 1} | ${hitLineLabel(match)} | ${match.timestamp || ''} | ${tick}${preview}${tick} |`);
    });
    lines.push('');
    lines.push('## Context Windows');
    lines.push('');
    matches.forEach((match, index) => {
      lines.push(`### Match #${index + 1} — Line ${hitLineLabel(match)} @ ${match.timestamp || ''}`);
      lines.push('');
      lines.push('```text');
      for (const entry of match.contextLines || []) {
        const prefix = entry.position === match.position ? '>>>' : '   ';
        lines.push(`${prefix} ${logMonitorLineLabel(entry.position)}: ${entry.text}`);
      }
      lines.push('```');
      lines.push('');
    });
  } else {
    lines.push('## Result');
    lines.push('');
    lines.push('No keyword matches found during this session.');
    lines.push('');
  }
  return lines.join('\n');
}

async function logMonitorLoadObserve() {
  els.observeFileInput?.click();
}

async function logMonitorHandleObserveFile(file) {
  if (!file) return;
  try {
    const text = await file.text();
    appendTerminal('[monitor] Loading observe config…');
    const payload = await requestJson('/api/observe/parse-config', {
      method: 'POST',
      body: { yamlText: text },
    });

    if (payload.watchItems && payload.watchItems.length) {
      // Clear existing keywords and add from observe config
      logMonitorReset();
      state.logMonitor.keywords = [];
      for (const item of payload.watchItems) {
        const id = `kw_${++logMonitorKeywordIdCounter}`;
        state.logMonitor.keywords.push({
          id,
          text: item.pattern,
          isRegex: item.isRegex !== false,
          caseSensitive: item.caseSensitive || false,
          hits: 0,
          lastMatch: null,
        });
      }
      state.logMonitor.keywords = ProbexTracker.normalizeGroups(state.logMonitor.keywords)
        .map((group) => ({ ...group, hits: 0, lastMatch: null }));
      void saveProfile();
      logMonitorRenderKeywords();
      logMonitorRenderStats();
      appendTerminal(`[monitor] Loaded ${payload.watchItems.length} watch patterns from observe config.`);
      if (!state.logMonitor.enabled) {
        logMonitorStart();
      }
    } else {
      appendTerminal('[monitor] Observe config contains no watch items.');
    }
  } catch (error) {
    appendTerminal(`[monitor] Failed to load observe config: ${error.message}`);
  }
}

// ══════════════════════════════════════════════════════════════════════
// Auto Reply — answer a matched prompt on the active stream
// ══════════════════════════════════════════════════════════════════════
//
// Two things shape this code. A prompt such as `login:` or `Password:` is
// written with no trailing newline, so matching cannot wait for a complete
// line: the unfinished tail is matched too, with `fired` keeping a rule from
// firing again as that line grows. And a response is routinely a password, so
// it is never written to the terminal transcript (which can be exported and
// shared) -- only the rule that sent it and its byte count are logged.

// Decodes the field's escapes. `\n` is the documented spelling of Enter, and a
// terminal line discipline wants CR, so both `\n` and `\r` become one CR.
function autoReplyDecodeResponse(value) {
  const text = String(value == null ? '' : value);
  return text.replace(/\\([nrt\\])/g, (match, ch) => {
    if (ch === 'n' || ch === 'r') { return '\r'; }
    if (ch === 't') { return '\t'; }
    return '\\';
  });
}

function autoReplyHasUsableRules() {
  return state.autoReply.rules.some((rule) => (
    rule.enabled !== false
    && String(rule.pattern || '').trim().length > 0
    && autoReplyDecodeResponse(rule.response).length > 0
  ));
}

function autoReplyWantsFeed() {
  return state.autoReply.enabled && autoReplyHasUsableRules();
}

function autoReplyRuleMatches(rule, line) {
  const pattern = String(rule.pattern || '');
  if (!pattern || !line) { return false; }
  if (rule.isRegex) {
    try {
      return new RegExp(pattern, rule.caseSensitive ? '' : 'i').test(line);
    } catch (_) {
      // A malformed expression is a broken rule, not a substring: sending on a
      // pattern nobody meant is worse than not sending.
      return false;
    }
  }
  return rule.caseSensitive
    ? line.indexOf(pattern) !== -1
    : line.toLowerCase().indexOf(pattern.toLowerCase()) !== -1;
}

// The device echoes what is typed to it. Without this, a rule whose pattern
// also occurs in its own response ("root" -> "root\n") would answer its echo,
// which answers the next echo, and so on. Only recent responses count, and
// only a line that contains the response text.
function autoReplyIsEcho(line) {
  const now = Date.now();
  const text = String(line || '');
  let echo = false;
  for (const [sent, at] of state.autoReply.echoes) {
    if (now - at > AUTO_REPLY_ECHO_WINDOW_MS) {
      state.autoReply.echoes.delete(sent);
      continue;
    }
    if (sent && text.indexOf(sent) !== -1) { echo = true; }
  }
  return echo;
}

function autoReplyRememberEcho(response) {
  const key = response.replace(/[\r\n]+/g, ' ').trim();
  if (!key) { return; }
  state.autoReply.echoes.set(key, Date.now());
}

function autoReplyCancelTimers() {
  for (const timer of state.autoReply.timers) {
    clearTimeout(timer);
  }
  state.autoReply.timers.clear();
}

function autoReplyResetLine() {
  state.autoReply.line = '';
  state.autoReply.fired = new Set();
}

function autoReplyResetStream(sessionId = '') {
  autoReplyCancelTimers();
  // A hint belongs to the stream it was drawn on. Clearing it here also covers
  // the switch-off and rule-change paths, which both reset the stream.
  autoReplyDismissPending();
  autoReplyResetLine();
  state.autoReply.echoes.clear();
  state.autoReply.feedSession = sessionId;
}

function autoReplyIsSshLogin(sessionId) {
  const session = getActiveSessionInfo(sessionId);
  if (!session || String(session.type || '').toLowerCase() !== 'ssh') { return false; }
  return String(session.state || '').toLowerCase() !== 'connected';
}

// Feeds raw device text through the line assembler, then matches rules against
// each complete line and against the unfinished tail. The tail is what a
// prompt looks like: the device prints `Password: ` and waits.
function autoReplyFeedRaw(rawText) {
  if (!autoReplyWantsFeed()) { return; }
  const sessionId = state.sessionId || '';
  if (state.autoReply.feedSession !== sessionId) {
    // A new stream: a half-line carried from the previous session would be
    // matched against text that never continued it.
    autoReplyResetStream(sessionId);
  }
  if (!sessionId) { return; }
  const text = String(rawText || '');
  if (!text) { return; }

  // Until an SSH session is connected, its terminal shows ProbeX's own login
  // prompts (`user@host's password:`). Rules are written for device consoles;
  // answering here would send a device password to the SSH server as the
  // login password. Nothing is kept from this text either, so a stale prompt
  // tail cannot match against the first line after login.
  if (autoReplyIsSshLogin(sessionId)) {
    autoReplyDismissPending();
    autoReplyResetLine();
    return;
  }

  // A prompt waiting for the user has no line terminator after it. Once the
  // device prints one, that prompt is behind the cursor and its hint is stale:
  // whatever the output says next, the reply no longer answers what is on
  // screen.
  if (state.autoReply.pending && /[\r\n]/.test(text)) {
    autoReplyDismissPending();
  }

  const parts = (state.autoReply.line + text).split(/\r\n|\r|\n/);
  const tail = parts.pop() ?? '';
  // `fired` belongs to the logical line currently being assembled. The first
  // completed piece finishes that line and keeps the set; each later piece
  // starts a fresh one.
  let fired = state.autoReply.fired;
  for (const line of parts) {
    autoReplyConsiderLine(line, fired);
    fired = new Set();
  }
  state.autoReply.fired = fired;
  state.autoReply.line = tail;
  if (tail !== '') { autoReplyConsiderLine(tail, fired); }
}

// Scans one line, top rule first. One response per line: two rules answering
// the same prompt would interleave their keystrokes at the device.
function autoReplyConsiderLine(line, fired) {
  if (!line) { return; }
  if (autoReplyIsEcho(line)) { return; }
  for (const rule of state.autoReply.rules) {
    if (rule.enabled === false) { continue; }
    if (!String(rule.pattern || '').trim()) { continue; }
    if (fired.has(rule.id)) { continue; }
    if (!autoReplyRuleMatches(rule, line)) { continue; }
    const response = autoReplyDecodeResponse(rule.response);
    if (!response) { continue; }
    fired.add(rule.id);
    autoReplyDispatch(rule, response, line);
    return;
  }
}

function autoReplyDispatch(rule, response, line) {
  const sessionId = state.sessionId || '';
  // The default: show what would be sent and wait. Nothing reaches the device
  // until the user presses Enter in the terminal. A rule armed with autoSend
  // skips the confirmation and is the only path that types unreviewed.
  if (rule.autoSend !== true) {
    autoReplyWaitForEnter(rule, response, line, sessionId);
    return;
  }
  const delay = autoReplyClampDelay(rule.delayMs);
  if (delay <= 0) {
    void autoReplySend(rule, response, sessionId);
    return;
  }
  const timer = setTimeout(() => {
    if (!state.autoReply.timers.has(timer)) { return; }
    state.autoReply.timers.delete(timer);
    // The switch may have been turned off, or the user moved to another
    // session, while this rule was waiting: either way the reply no longer
    // belongs to the stream that matched it.
    if (!state.autoReply.enabled) { return; }
    if ((state.sessionId || '') !== sessionId) { return; }
    void autoReplySend(rule, response, sessionId);
  }, delay);
  state.autoReply.timers.add(timer);
}

async function autoReplySend(rule, response, sessionId) {
  if (!response) { return; }
  rule.sends = (rule.sends || 0) + 1;
  state.autoReply.sent += 1;
  state.autoReply.lastFire = {
    pattern: rule.pattern,
    at: Date.now(),
    bytes: response.length,
  };
  autoReplyRememberEcho(response);
  autoReplyRenderRules();
  autoReplyRenderStats();
  autoReplyRenderLast();
  // The response itself is deliberately absent from this line.
  appendTerminal(`[auto-reply] Matched "${rule.pattern}" — sent ${response.length} byte(s).`);
  await sendRawData(response, sessionId);
}

// ── Confirmation ──────────────────────────────────────────────────────
//
// A rule that has not been armed with autoSend only announces its match: the
// hint is drawn after the prompt, on the same line, and nothing is sent. The
// hint lives only in xterm -- writeToTerminals, not appendTerminal -- because
// it shows the response, which is routinely a password and must never reach the
// exportable transcript.

// The response as the hint shows it: escapes decoded, invisible keys spelled
// out, line breaks flattened so the hint cannot spill onto a line it does not
// own.
function autoReplyHintText(response) {
  return String(response || '')
    .replace(/\r/g, '⏎')
    .replace(/\n/g, '⏎')
    .replace(/\t/g, '⇥')
    .replace(/[\x00-\x1f\x7f]/g, '');
}

function autoReplyHintMarkup(pending) {
  const body = autoReplyHintText(pending.response) || '(Enter)';
  // `login:  [auto reply]----> root`. The line stays a prompt: the prompt is
  // still the leftmost thing on it and the offered reply sits where the caret
  // would be after typing it. The keys are not spelled out here -- a login
  // prompt already shares this line, and the notice in the panel beside the
  // terminal names them.
  return `\x1b[2m[auto reply]---->\x1b[0m \x1b[36m${body}\x1b[0m`;
}

// Draws the hint after the unfinished prompt. The terminal's raw write is used
// rather than writeToTerminals for two reasons: the highlight wrapper holds a
// tail with no newline in `carryOver`, so the prompt may not be on screen yet
// (force-flushing it first puts the cursor where the device left it), and hint
// text that went through the wrapper would be carried into the next device
// line. Neither `writeMonitoredTerminal` (the log monitor would index the hint
// as device output) nor `appendTerminal` (it shows the response, which must
// never reach the transcript) is right here.
function autoReplyDrawHint(pending) {
  if (pending.rendered) { return; }
  const term = xterm;
  if (!term) { return; }
  const hasPrompt = autoReplySanitizeForTerminal(pending.line).trim().length > 0;
  pending.timestampPrefix = serialTimestampStates.get(pending.sessionId)?.linePrefix || '';
  pending.term = term;
  pending.rendered = true;
  autoReplyTerminalWrite(term, `${hasPrompt ? '   ' : '\r\n'}${autoReplyHintMarkup(pending)}`);
}

// Queued behind whatever the device wrote, and unmonitored: the hint shares a
// line with the prompt, so it has to land after the prompt's own text, and it
// is app prose rather than device output.
function autoReplyTerminalWrite(term, text) {
  if (!term || !text) { return; }
  queueTerminalWrite(term, String(text), { monitor: false, raw: true });
  scheduleLiveLineNumberRefresh();
}

// Erases the drawn hint and puts the prompt text back under the cursor. Only
// the term the hint was drawn on is touched: a stream switch dismisses before
// the module-level `xterm` moves to the new session's terminal.
function autoReplyEraseHint(pending) {
  if (!pending || !pending.rendered) { return; }
  pending.rendered = false;
  const term = pending.term;
  if (!term) { return; }
  autoReplyTerminalWrite(term, '\r\x1b[2K');
  autoReplyRedrawLineOn(term, pending.line, pending.timestampPrefix);
}

// The transcript still holds the device's own copy of the prompt; this redraw
// exists only so the terminal does not lose the prompt whose line the hint was
// sharing. It is written dim, as app prose.
function autoReplyRedrawLineOn(term, line, timestampPrefix = '') {
  const visible = autoReplySanitizeForTerminal(line).replace(/^\s+$/, '');
  if (!visible) { return; }
  autoReplyTerminalWrite(term, `\x1b[2m${timestampPrefix}${visible}\x1b[0m`);
}

function autoReplyWaitForEnter(rule, response, line, sessionId) {
  if (!sessionId) { return; }
  // Replacing a hint erases the old one first, or the terminal accumulates one
  // stale line per prompt.
  autoReplyDismissPending();
  const pending = {
    ruleId: rule.id,
    pattern: rule.pattern,
    line: String(line || ''),
    response,
    sessionId,
    rendered: false,
  };
  state.autoReply.pending = pending;
  autoReplyDrawHint(pending);
  autoReplyRenderPending();
}

// Only printable text is redrawn: a stray escape or control byte in a device
// line must not be replayed into the terminal a second time.
function autoReplySanitizeForTerminal(text) {
  return String(text || '').replace(/[\x00-\x1f\x7f]/g, '');
}

function autoReplyDismissPending() {
  const pending = state.autoReply.pending;
  if (!pending) { return false; }
  state.autoReply.pending = null;
  autoReplyEraseHint(pending);
  autoReplyRenderPending();
  return true;
}

// True when the keystrokes are the user answering the hint rather than typing
// at the device. Enter sends. Esc dismisses and is swallowed -- forwarding a
// bare 0x1b would leave the device expecting the rest of an escape sequence.
// Any other key dismisses and is still forwarded: typing over a live prompt is
// the user taking over, and it must not also fire the rule.
function autoReplyHandlePendingKey(data) {
  const pending = state.autoReply.pending;
  if (!pending) { return false; }
  const text = String(data || '');
  if (!text) { return false; }
  if (text === '\r' || text === '\n') {
    void autoReplyConfirmPending();
    return true;
  }
  if (text === '\x1b') {
    autoReplyDismissPending();
    return true;
  }
  autoReplyDismissPending();
  return false;
}

async function autoReplyConfirmPending() {
  const pending = state.autoReply.pending;
  if (!pending) { return; }
  const rule = state.autoReply.rules.find((item) => item.id === pending.ruleId);
  const sessionId = state.sessionId || '';
  state.autoReply.pending = null;
  autoReplyEraseHint(pending);
  autoReplyRenderPending();
  if (!rule || rule.enabled === false) { return; }
  if (sessionId !== pending.sessionId) { return; }
  // The delay belongs to the rule, not to the confirmation: a user who armed a
  // rule with a delay gets the same pause before the bytes go out.
  autoReplyDispatchConfirmed(rule, pending.response, sessionId);
}

function autoReplyDispatchConfirmed(rule, response, sessionId) {
  const delay = autoReplyClampDelay(rule.delayMs);
  if (delay <= 0) {
    void autoReplySend(rule, response, sessionId);
    return;
  }
  const timer = setTimeout(() => {
    if (!state.autoReply.timers.has(timer)) { return; }
    state.autoReply.timers.delete(timer);
    if ((state.sessionId || '') !== sessionId) { return; }
    void autoReplySend(rule, response, sessionId);
  }, delay);
  state.autoReply.timers.add(timer);
}

// The pending match, shown where the user is already looking: beside the
// terminal and in the sidebar. The response is deliberately not part of it --
// the terminal hint already shows it, and this markup is ordinary DOM.
function autoReplyRenderPending() {
  const pending = state.autoReply.pending;
  for (const el of [els.autoReplyPending, els.autoReplySidebarPending]) {
    if (!el) { continue; }
    if (!pending) {
      el.classList.add('hidden');
      el.textContent = '';
      continue;
    }
    el.classList.remove('hidden');
    el.textContent = `[auto reply] ${pending.pattern} ----> Enter to send · Esc to cancel`;
  }
}

function autoReplySetEnabled(enabled, { persist = true } = {}) {
  const next = Boolean(enabled);
  if (state.autoReply.enabled === next) {
    autoReplyRenderStats();
    return;
  }
  state.autoReply.enabled = next;
  autoReplyResetStream(state.sessionId || '');
  autoReplyRenderStats();
  appendTerminal(next ? '[auto-reply] Enabled globally.' : '[auto-reply] Disabled.');
  if (persist) { void saveProfile(); }
}

function autoReplyToggle() {
  autoReplySetEnabled(!state.autoReply.enabled);
}

function autoReplyStopForSession(reason) {
  autoReplyResetStream();
  autoReplyRenderStats();
  if (state.autoReply.enabled) {
    appendTerminal(`[auto-reply] Stream stopped: ${reason}. Global setting remains enabled.`);
  }
}

function autoReplyOpenSettings() {
  openSettingsModal();
  if (els.settingsSearchInput) { els.settingsSearchInput.value = ''; }
  filterSettingsSections('');
  setSettingsSection('terminal');
  const body = document.getElementById('settings-group-auto-reply');
  const group = body?.closest('.settings-group');
  group?.classList.remove('is-collapsed');
  group?.querySelector('.settings-group-head')?.setAttribute('aria-expanded', 'true');
  body?.scrollIntoView?.({ block: 'nearest' });
  els.autoReplyPatternInput?.focus?.();
}

function autoReplyResetEditor() {
  state.autoReply.editingRuleId = '';
  if (els.autoReplyPatternInput) { els.autoReplyPatternInput.value = ''; }
  if (els.autoReplyResponseInput) { els.autoReplyResponseInput.value = ''; }
  if (els.autoReplyPressEnter) { els.autoReplyPressEnter.checked = true; }
  if (els.autoReplyIsRegex) { els.autoReplyIsRegex.checked = false; }
  if (els.autoReplyCaseSensitive) { els.autoReplyCaseSensitive.checked = false; }
  if (els.autoReplyDelayInput) { els.autoReplyDelayInput.value = '0'; }
  if (els.autoReplyAutoSend) { els.autoReplyAutoSend.checked = false; }
  if (els.autoReplyAddBtn) { els.autoReplyAddBtn.textContent = '+ Add Rule'; }
  els.autoReplyCancelEdit?.classList.add('hidden');
  els.autoReplyEditorError?.classList.add('hidden');
}

function autoReplyEditRule(id) {
  const rule = state.autoReply.rules.find((item) => item.id === id);
  if (!rule) { return; }
  autoReplyOpenSettings();
  autoReplyResetEditor();
  state.autoReply.editingRuleId = id;
  let response = rule.response;
  const pressEnter = autoReplyDecodeResponse(response).endsWith('\r');
  if (pressEnter) {
    response = /\\[nr]$/.test(response) ? response.slice(0, -2) : response.slice(0, -1);
  }
  if (els.autoReplyPatternInput) { els.autoReplyPatternInput.value = rule.pattern; }
  if (els.autoReplyResponseInput) { els.autoReplyResponseInput.value = response; }
  if (els.autoReplyPressEnter) { els.autoReplyPressEnter.checked = pressEnter; }
  if (els.autoReplyIsRegex) { els.autoReplyIsRegex.checked = rule.isRegex; }
  if (els.autoReplyCaseSensitive) { els.autoReplyCaseSensitive.checked = rule.caseSensitive; }
  if (els.autoReplyDelayInput) { els.autoReplyDelayInput.value = String(rule.delayMs); }
  if (els.autoReplyAutoSend) { els.autoReplyAutoSend.checked = rule.autoSend === true; }
  if (els.autoReplyAddBtn) { els.autoReplyAddBtn.textContent = 'Save Rule'; }
  els.autoReplyCancelEdit?.classList.remove('hidden');
}

function autoReplyEditorError(message) {
  if (els.autoReplyEditorError) {
    els.autoReplyEditorError.textContent = message;
    els.autoReplyEditorError.classList.remove('hidden');
  }
  appendTerminal(`[auto-reply] ${message}`);
}

function autoReplyAddRule() {
  const pattern = String(els.autoReplyPatternInput?.value || '').trim();
  let response = String(els.autoReplyResponseInput?.value || '');
  if (els.autoReplyPressEnter?.checked === true && !autoReplyDecodeResponse(response).endsWith('\r')) {
    response += '\\n';
  }
  if (!pattern) {
    autoReplyEditorError('A rule needs a pattern.');
    return;
  }
  if (!autoReplyDecodeResponse(response)) {
    autoReplyEditorError('An empty response needs Press Enter enabled, or text to send.');
    return;
  }
  const isRegex = els.autoReplyIsRegex?.checked === true;
  if (isRegex) {
    try {
      new RegExp(pattern);
    } catch (error) {
      autoReplyEditorError(`Invalid regex: ${error.message}`);
      return;
    }
  }
  const existing = state.autoReply.rules.find((rule) => rule.id === state.autoReply.editingRuleId);
  if (!existing && state.autoReply.rules.length >= AUTO_REPLY_MAX_RULES) {
    autoReplyEditorError(`Rule limit reached (${AUTO_REPLY_MAX_RULES}).`);
    return;
  }
  const definition = {
    pattern,
    response,
    isRegex,
    caseSensitive: els.autoReplyCaseSensitive?.checked === true,
    delayMs: autoReplyClampDelay(els.autoReplyDelayInput?.value),
    // Off unless ticked: a new rule waits for Enter, and only a rule the user
    // has deliberately armed types into the device on its own.
    autoSend: els.autoReplyAutoSend?.checked === true,
  };
  if (existing) {
    Object.assign(existing, definition);
  } else {
    state.autoReply.rules.push(autoReplySeedRule(definition));
  }
  autoReplyResetStream(state.sessionId || '');
  autoReplyResetEditor();
  autoReplyRenderRules();
  autoReplyRenderStats();
  void saveProfile();
}

function autoReplyRemoveRule(id) {
  const before = state.autoReply.rules.length;
  state.autoReply.rules = state.autoReply.rules.filter((rule) => rule.id !== id);
  if (state.autoReply.rules.length === before) { return; }
  autoReplyResetStream(state.sessionId || '');
  if (state.autoReply.editingRuleId === id) { autoReplyResetEditor(); }
  autoReplyRenderRules();
  autoReplyRenderStats();
  void saveProfile();
}

function autoReplySetRuleEnabled(id, enabled) {
  const rule = state.autoReply.rules.find((item) => item.id === id);
  if (!rule) { return; }
  rule.enabled = Boolean(enabled);
  autoReplyResetStream(state.sessionId || '');
  autoReplyRenderRules();
  autoReplyRenderStats();
  void saveProfile();
}

function autoReplyClearAll() {
  if (!state.autoReply.rules.length) { return; }
  autoReplyResetStream(state.sessionId || '');
  autoReplyResetEditor();
  state.autoReply.rules = [];
  state.autoReply.sent = 0;
  state.autoReply.lastFire = null;
  state.autoReply.echoes.clear();
  autoReplyRenderRules();
  autoReplyRenderStats();
  autoReplyRenderLast();
  void saveProfile();
}

function autoReplyLoadDefaults() {
  autoReplyResetStream(state.sessionId || '');
  autoReplyResetEditor();
  state.autoReply.rules = AUTO_REPLY_DEFAULT_RULES.map(autoReplySeedRule);
  autoReplyRenderRules();
  autoReplyRenderStats();
  void saveProfile();
  appendTerminal(`[auto-reply] Loaded ${state.autoReply.rules.length} default rules.`);
}

function autoReplyEscapedResponse(rule) {
  const response = autoReplyDecodeResponse(rule.response);
  if (!response) { return '(not set)'; }
  return response
    .replace(/\r/g, '\\n')
    .replace(/\t/g, '\\t');
}

function autoReplyRenderRules() {
  const rules = state.autoReply.rules;
  const markup = rules.length ? rules.map((rule) => {
    const response = autoReplyEscapedResponse(rule);
    const meta = [rule.autoSend === true ? 'auto' : 'ask', rule.delayMs > 0 ? `${rule.delayMs}ms` : '', `${rule.sends || 0}`]
      .filter(Boolean).join(' · ');
    return `<div class="auto-reply-rule${rule.enabled === false ? ' is-off' : ''}" data-rule-id="${escapeHtml(rule.id)}">
      <input type="checkbox" class="auto-reply-rule-toggle" data-rule-id="${escapeHtml(rule.id)}"${rule.enabled === false ? '' : ' checked'} title="Enable this rule">
      <span class="auto-reply-rule-type" title="${rule.isRegex ? 'regex' : 'plain'}${rule.caseSensitive ? ', case-sensitive' : ''}">${rule.isRegex ? '.*' : 'ab'}</span>
      <span class="auto-reply-rule-pattern" title="${escapeHtml(rule.pattern)}">${escapeHtml(rule.pattern)}</span>
      <span class="auto-reply-rule-arrow">→</span>
      <span class="auto-reply-rule-response" title="Response: ${escapeHtml(response)}">${escapeHtml(response)}</span>
      <span class="auto-reply-rule-meta">${escapeHtml(meta)}</span>
      <button class="auto-reply-rule-edit action-btn action-small" data-rule-id="${escapeHtml(rule.id)}" type="button" title="Edit rule">Edit</button>
      <button class="auto-reply-rule-remove" data-rule-id="${escapeHtml(rule.id)}" title="Remove rule">${iconMarkup('trash')}</button>
    </div>`;
  }).join('') : '<div class="empty-note">No rules. Configure prompt responses in Settings.</div>';

  for (const list of [els.autoReplyRuleList, els.autoReplySidebarRules]) {
    if (!list) { continue; }
    list.innerHTML = markup;
    list.querySelectorAll('.auto-reply-rule-toggle').forEach((input) => {
      input.addEventListener('change', () => autoReplySetRuleEnabled(input.dataset.ruleId, input.checked));
    });
    list.querySelectorAll('.auto-reply-rule-edit').forEach((button) => {
      button.addEventListener('click', () => autoReplyEditRule(button.dataset.ruleId));
    });
    list.querySelectorAll('.auto-reply-rule-remove').forEach((button) => {
      button.addEventListener('click', () => autoReplyRemoveRule(button.dataset.ruleId));
    });
  }
}

function autoReplyRenderStats() {
  const waiting = state.autoReply.enabled && !autoReplyHasUsableRules();
  const status = state.autoReply.enabled ? (waiting ? 'On - waiting for rules' : 'On') : 'Off';
  if (els.autoReplyStatus) {
    els.autoReplyStatus.textContent = status;
    els.autoReplyStatus.classList.toggle('auto-reply-status-active', state.autoReply.enabled);
    els.autoReplyStatus.classList.toggle('auto-reply-status-idle', !state.autoReply.enabled);
  }
  if (els.autoReplySentCount) {
    els.autoReplySentCount.textContent = String(state.autoReply.sent);
  }
  if (els.autoReplyEnabled) {
    els.autoReplyEnabled.checked = state.autoReply.enabled;
  }
  if (els.settingAutoReplyEnabled) {
    els.settingAutoReplyEnabled.checked = state.autoReply.enabled;
  }
  if (els.settingAutoReplyStatus) {
    els.settingAutoReplyStatus.textContent = status;
  }
}

function autoReplyRenderLast() {
  if (!els.autoReplyLast) { return; }
  const last = state.autoReply.lastFire;
  if (!last) {
    els.autoReplyLast.classList.add('hidden');
    return;
  }
  els.autoReplyLast.classList.remove('hidden');
  const time = new Date(last.at).toLocaleTimeString([], { hour12: false });
  els.autoReplyLast.innerHTML = `
    <span class="auto-reply-last-label">Last:</span>
    <span class="auto-reply-last-pattern">${escapeHtml(last.pattern)}</span>
    <span class="auto-reply-last-time">${escapeHtml(time)} · ${last.bytes} B</span>
  `;
}

async function loadProfile() {
  try {
    state.profile = await requestJson('/api/profile');
    state.profile.exports = state.profile.exports && typeof state.profile.exports === 'object' ? state.profile.exports : {};
    state.profile.settings = state.profile.settings && typeof state.profile.settings === 'object' ? state.profile.settings : {};
    applySerialProfile(state.profile.serial || {});
    applyExportProfile(state.profile.exports || {});
    applyAppSettings(state.profile.settings || {});
    applyEditorPrefs(state.profile.editor || {});
    qcMigrateProfile();
    renderQuickCommands();
  } catch (error) {
    appendTerminal(`[app] load profile failed: ${error.message}`);
  }
}

async function saveProfile() {
  state.profile = {
    serial: readSerialProfile(),
    exports: readExportProfile(),
    settings: readAppSettings(),
    editor: readEditorSettings(),
    quickCommands: state.profile.quickCommands || [],
  };
  try {
    state.profile = await requestJson('/api/profile', { method: 'POST', body: state.profile });
    return true;
  } catch (error) {
    appendTerminal(`[app] save profile failed: ${error.message}`);
    return false;
  }
}

function applySerialProfile(serial) {
  state.serialConfig.baudrate = serial.baudrate || 115200;
  state.serialConfig.bytesize = serial.bytesize || 8;
  state.serialConfig.parity = serial.parity || 'N';
  state.serialConfig.stopbits = serial.stopbits || 1;
  state.serialConfig.lineEnding = serial.lineEnding || 'crlf';
  state.serialConfig.dtr = serial.dtr === true;
  state.serialConfig.rts = serial.rts === true;
  state.serialConfig.xonxoff = serial.xonxoff === true;
  state.serialConfig.rtscts = serial.rtscts === true;
  state.serialConfig.dsrdtr = serial.dsrdtr === true;
  state.serialConfig.autoReconnect = serial.autoReconnect !== false;
  state.serialConfig.reconnectDelayMs = serial.reconnectDelayMs || 2200;
  state.serialConfig.reconnectMaxAttempts = serial.reconnectMaxAttempts || 5;

  renderRecentPorts();
}

function applyExportProfile(exportsProfile) {
  setValue(els.exportDirInput, String(exportsProfile?.logDir || ''));
}

function normalizeAppTheme(value) {
  return window.probexTheme.normalize(value);
}

function appTerminalNotice(text, { connected = false } = {}) {
  const theme = normalizeAppTheme(state.profile?.settings?.theme);
  // Use truecolor only for app prose; remapping ANSI green/cyan would also
  // recolor device output and custom highlights.
  const sgr = theme === 'default'
    ? (connected ? '32' : '36')
    : `38;2;${APP_THEME_COLORS[theme].split(', ').join(';')}`;
  return `\x1b[${sgr}m${text}\x1b[0m`;
}

function appTerminalTheme() {
  const theme = normalizeAppTheme(state.profile?.settings?.theme);
  if (theme === 'default') return { ...XTERM_THEME };
  const rgb = APP_THEME_COLORS[theme];
  // ANSI colours retain their diagnostic meaning; only UI chrome follows the theme.
  return { ...XTERM_THEME, cursor: `rgb(${rgb})`, selectionBackground: `rgba(${rgb}, 0.25)` };
}

function setAppTheme(value, { persist = true } = {}) {
  const theme = window.probexTheme.apply(value);
  state.profile.settings.theme = theme;
  els.settingThemeChoices?.querySelectorAll('input[name="app-theme"]').forEach((input) => {
    input.checked = input.value === theme;
  });
  if (xterm) xterm.options.theme = appTerminalTheme();
  for (const entry of terminalMap.values()) {
    if (entry?.xterm) entry.xterm.options.theme = appTerminalTheme();
  }
  if (persist) void saveProfile();
}

function setAppLanguage(value, { persist = true } = {}) {
  const language = window.probexI18n.apply(value);
  state.profile.settings.language = language;
  if (els.settingLanguage) els.settingLanguage.value = language;
  if (persist) void saveProfile();
}

function applyAppSettings(settingsProfile) {
  setAppTheme(settingsProfile?.theme, { persist: false });
  setAppLanguage(settingsProfile?.language, { persist: false });
  const autoOpenAt = settingsProfile?.autoOpenAtPanel !== false;
  const atPanelVisible = settingsProfile?.atPanelVisible === true;
  setAtPanelVisible(atPanelVisible);
  setTerminalTimestamps(settingsProfile?.terminalTimestamps === true, { persist: false });
  if (els.settingAutoOpenAtPanel) {
    els.settingAutoOpenAtPanel.checked = autoOpenAt;
  }
  const scrollback = clampScrollback(settingsProfile?.scrollback);
  updateScrollbackControl(scrollback);
  applyScrollbackToTerminals(scrollback);
  // Font size owns its own applier: it has to refit every terminal, which the
  // scrollback path deliberately does not. `persist: false` because this profile
  // came from the server and echoing it back would be a write per boot.
  setTerminalFontSize(settingsProfile?.fontSize, { persist: false });
  // The dock's own two settings. Height first so the open/close below lays out
  // at the remembered size, and `persist: false` for the same reason as the
  // font: this profile is the server's copy, not a change of the user's.
  setAnalysisDockHeight(clampAnalysisDockHeight(settingsProfile?.analysisPanelHeight), { persist: false });
  setAnalysisDockOpen(settingsProfile?.analysisPanelOpen === true, { persist: false });
  setTerminalMarkersVisible(settingsProfile?.terminalMarkersVisible !== false);
  const trackWindow = clampTrackWindowSize(settingsProfile?.trackWindowSize);
  if (els.settingTrackWindow) { els.settingTrackWindow.value = String(trackWindow); }
  if (els.logMonitorContextWindow) { els.logMonitorContextWindow.value = String(trackWindow); }
  state.logMonitor.contextWindow = trackWindow;
  if (els.settingTrackReportDir) { els.settingTrackReportDir.value = String(settingsProfile?.trackReportDir || ''); }
  const dragStageMb = clampExplorerDragStageMb(settingsProfile?.explorerDragStageMb);
  if (els.settingExplorerDragStageMb) { els.settingExplorerDragStageMb.value = String(dragStageMb); }
  // The sidebar is a menu of headers on every load, including a config import
  // that reaches applyAppSettings a second time. updateMasterCollapseButton()
  // used to ride along inside applySidebarCollapseState, so it has to be called
  // here or the master collapse button boots with a stale icon and title.
  setBlockExpanded('');
  updateMasterCollapseButton();
  setHighlightCardCollapsed(settingsProfile?.highlightRulesCollapsed !== false);
  state.sessionOrder = Array.isArray(settingsProfile?.sessionOrder)
    ? settingsProfile.sessionOrder.map(String).filter(Boolean) : [];
  state.sessionAliases = sanitizeSessionAliases(settingsProfile?.sessionAliases);
  // Missing rules use defaults; an explicit empty list disables custom highlights.
  state.rawHighlightRules = (Array.isArray(settingsProfile?.highlightRules)
    ? settingsProfile.highlightRules : DEFAULT_HIGHLIGHT_RULES).map(rule => ({ ...rule }));
  loadHighlightRules(state.rawHighlightRules);
  // Restore log monitor keywords from profile
  if (Array.isArray(settingsProfile?.logMonitorKeywords)) {
    const groups = ProbexTracker.normalizeStrings(settingsProfile.logMonitorKeywords);
    if (JSON.stringify(groups) !== JSON.stringify(ProbexTracker.normalizeGroups(state.logMonitor.keywords))) {
      logMonitorReset();
    }
    state.logMonitor.keywords = groups.map((group) => {
      const previous = state.logMonitor.keywords.find((item) => item.id === group.id);
      return { ...group, hits: previous?.hits || 0, lastMatch: previous?.lastMatch ?? null };
    });
    if (!groups.length) { logMonitorStop({ silent: true }); }
    logMonitorRenderKeywords();
    logMonitorRenderStats();
    logMonitorSyncHighlights();
  }
  autoReplyResetStream(state.sessionId || '');
  autoReplyResetEditor();
  if (Array.isArray(settingsProfile?.autoReplyRules)) {
    state.autoReply.rules = settingsProfile.autoReplyRules.map(autoReplySeedRule);
  }
  autoReplySetEnabled(settingsProfile?.autoReplyEnabled === true, { persist: false });
  autoReplyRenderRules();
  autoReplyRenderStats();
}

function readSerialProfile() {
  const recentPorts = Array.isArray(state.profile.serial?.recentPorts)
    ? state.profile.serial.recentPorts.map((item) => String(item)).filter(Boolean).slice(0, 3)
    : [];
  return {
    ...state.serialConfig,
    recentPorts,
  };
}

function readExportProfile() {
  return {
    logDir: String(els.exportDirInput?.value || '').trim(),
  };
}

function readAppSettings() {
  return {
    theme: normalizeAppTheme(state.profile.settings?.theme),
    language: window.probexI18n.normalize(state.profile.settings?.language),
    autoOpenAtPanel: Boolean(els.settingAutoOpenAtPanel?.checked ?? true),
    atPanelVisible: Boolean(state.atPanelVisible),
    terminalTimestamps: state.terminalTimestamps,
    scrollback: clampScrollback(els.settingScrollback?.value ?? state.profile.settings?.scrollback),
    fontSize: clampTerminalFontSize(
      els.settingTerminalFontSize?.value ?? state.profile.settings?.fontSize
    ),
    trackWindowSize: clampTrackWindowSize(
      els.settingTrackWindow?.value ?? state.profile.settings?.trackWindowSize
    ),
    trackReportDir: String(
      els.settingTrackReportDir?.value ?? state.profile.settings?.trackReportDir ?? ''
    ).trim(),
    explorerDragStageMb: clampExplorerDragStageMb(
      els.settingExplorerDragStageMb?.value ?? state.profile.settings?.explorerDragStageMb
    ),
    // No longer editable here; carried through so a save does not wipe them.
    localModelBaseUrl: String(state.profile.settings?.localModelBaseUrl ?? 'http://127.0.0.1:11434').trim(),
    localModelName: String(state.profile.settings?.localModelName ?? '').trim(),
    useOllamaByDefault: Boolean(state.profile.settings?.useOllamaByDefault),
    // The Analysis dock remembers whether it was open and how tall. Both are
    // read from state, not from the DOM: the height lives in a grid track and
    // the open flag in the `hidden` attribute, and neither is an input value.
    analysisPanelOpen: Boolean(state.analysisDock.open),
    analysisPanelHeight: clampAnalysisDockHeight(state.analysisDock.height),
    terminalMarkersVisible: state.logMonitor.markersVisible,
    // sidebarCollapsedBlocks is deliberately absent: the sidebar accordion does
    // not persist which block is open, so boot is always the menu. The server
    // still sanitizes a legacy key back to [] for profiles that carry one.
    // Load-bearing: saveProfile() replaces state.profile.settings wholesale with
    // this object, so a key missing here is erased from the profile on save.
    highlightRulesCollapsed: Boolean(state.highlightRulesCollapsed),
    sessionOrder: Array.isArray(state.sessionOrder) ? state.sessionOrder.slice() : [],
    sessionAliases: sanitizeSessionAliases(state.sessionAliases),
    // The editor is rendered lazily and can be empty or stale after an import.
    highlightRules: state.rawHighlightRules.filter(rule => rule.text.trim()).map(rule => ({ ...rule })),
    logMonitorKeywords: state.logMonitor.keywords.map(kw => ({
      id: kw.id,
      name: kw.name || kw.text,
      patterns: kw.patterns || [kw.text],
      color: kw.color,
      text: kw.text,
      isRegex: kw.isRegex,
      caseSensitive: kw.caseSensitive,
    })),
    autoReplyEnabled: state.autoReply.enabled,
    autoReplyRules: state.autoReply.rules.map(rule => ({
      pattern: rule.pattern,
      response: rule.response,
      isRegex: rule.isRegex === true,
      caseSensitive: rule.caseSensitive === true,
      delayMs: autoReplyClampDelay(rule.delayMs),
      enabled: rule.enabled !== false,
      autoSend: rule.autoSend === true,
    })),
  };
}

// ── External editor preferences ───────────────────────────────────────

function readEditorSettings() {
  return {
    default: String(els.editorDefaultSelect?.value || '').trim(),
    customPath: String(els.editorCustomPath?.value || '').trim(),
    fallbackChain: Array.isArray(state.editorPrefs.fallbackChain) && state.editorPrefs.fallbackChain.length
      ? state.editorPrefs.fallbackChain : ['vim', 'nano', 'gedit'],
    lastUsed: Array.isArray(state.editorPrefs.lastUsed) ? state.editorPrefs.lastUsed : [],
    available: state.editorPrefs.available || {},
    detectedAt: state.editorPrefs.detectedAt || 0,
  };
}

function applyEditorPrefs(editorProfile) {
  if (!editorProfile || typeof editorProfile !== 'object') editorProfile = {};
  state.editorPrefs.default = String(editorProfile.default || '');
  state.editorPrefs.customPath = String(editorProfile.customPath || '');
  state.editorPrefs.fallbackChain = Array.isArray(editorProfile.fallbackChain) && editorProfile.fallbackChain.length
    ? editorProfile.fallbackChain : ['vim', 'nano', 'gedit'];
  state.editorPrefs.lastUsed = Array.isArray(editorProfile.lastUsed) ? editorProfile.lastUsed : [];
  state.editorPrefs.available = editorProfile.available && typeof editorProfile.available === 'object'
    ? editorProfile.available : {};
  state.editorPrefs.detectedAt = Number(editorProfile.detectedAt || 0);

  if (els.editorCustomPath) els.editorCustomPath.value = state.editorPrefs.customPath;
  renderEditorAvailability();
  populateEditorDefaultSelect();
}

async function detectAvailableEditors(force = false) {
  if (state.editorPrefs.detecting) return;
  state.editorPrefs.detecting = true;
  if (els.editorDetectBtn) {
    els.editorDetectBtn.disabled = true;
    els.editorDetectBtn.textContent = 'Detecting…';
  }
  try {
    const payload = await requestJson('/api/editor/detect');
    const editors = Array.isArray(payload.editors) ? payload.editors : [];
    const available = {};
    for (const editor of editors) {
      if (editor.available && editor.path) available[editor.name] = editor.path;
    }
    state.editorPrefs.available = available;
    state.editorPrefs.detectedAt = payload.detectedAt || Date.now();
    state.editorPrefs._editorList = editors;
    renderEditorAvailability();
    populateEditorDefaultSelect();
    setEditorTestStatus(editors.some((e) => e.available)
      ? `Detected ${editors.filter((e) => e.available).length} editor(s).` : 'No supported editors found.', editors.some((e) => e.available));
  } catch (error) {
    setEditorTestStatus(`Detection failed: ${error.message}`, false);
  } finally {
    state.editorPrefs.detecting = false;
    if (els.editorDetectBtn) {
      els.editorDetectBtn.disabled = false;
      els.editorDetectBtn.textContent = 'Detect Available Editors';
    }
  }
}

function renderEditorAvailability() {
  if (!els.editorAvailabilityList) return;
  const list = state.editorPrefs._editorList;
  if (!Array.isArray(list) || !list.length) {
    els.editorAvailabilityList.innerHTML = '<div class="empty-note">Click "Detect Available Editors" to scan this system.</div>';
    return;
  }
  els.editorAvailabilityList.innerHTML = list.map((editor) => {
    const available = Boolean(editor.available && editor.path);
    return `
      <div class="editor-availability-item ${available ? 'is-available' : 'is-missing'}">
        <span class="editor-availability-mark">${iconMarkup(available ? 'check' : 'x')}</span>
        <span>${escapeHtml(editor.label || editor.name)}</span>
        ${available ? `<span class="editor-availability-path" title="${escapeHtml(editor.path)}">${escapeHtml(editor.path)}</span>` : ''}
      </div>`;
  }).join('');
}

function populateEditorDefaultSelect() {
  if (!els.editorDefaultSelect) return;
  const list = state.editorPrefs._editorList;
  const current = state.editorPrefs.default;
  const options = [{ name: '', label: 'Auto (first available)' }];
  if (Array.isArray(list)) {
    for (const editor of list) {
      options.push({ name: editor.name, label: `${editor.label || editor.name}${editor.available ? '' : ' (not found)'}` });
    }
  }
  options.push({ name: '__custom__', label: 'Custom editor…' });
  els.editorDefaultSelect.innerHTML = options.map((option) =>
    `<option value="${escapeHtml(option.name)}"${option.name === current ? ' selected' : ''}>${escapeHtml(option.label)}</option>`
  ).join('');
}

async function testCustomEditorPath() {
  const candidate = String(els.editorCustomPath?.value || '').trim();
  if (!candidate) {
    setEditorTestStatus('Enter an editor path to test.', false);
    return;
  }
  setEditorTestStatus('Testing…');
  try {
    const payload = await requestJson('/api/editor/test', { method: 'POST', body: { editorPath: candidate } });
    if (payload.valid) {
      setEditorTestStatus(`Found: ${payload.path} (${payload.kind === 'terminal' ? 'terminal' : 'GUI'})`, true);
    } else {
      setEditorTestStatus(`Not found or not executable: ${candidate}`, false);
    }
  } catch (error) {
    setEditorTestStatus(`Test failed: ${error.message}`, false);
  }
}

function setEditorTestStatus(text, ok) {
  if (!els.editorTestStatus) return;
  els.editorTestStatus.textContent = text || '';
  els.editorTestStatus.classList.toggle('ok', ok === true);
  els.editorTestStatus.classList.toggle('err', ok === false);
}

async function openRemoteFileInExternalEditor(remotePath, editorName) {
  if (!remotePath) return;
  let target;
  try {
    target = explorerBuildBody();
  } catch (error) {
    showEditorToast(String(error?.message || error), 'error');
    return;
  }
  target.body.remotePath = remotePath;
  await openFileInExternalEditor({ remoteBody: target.body, remotePath }, editorName);
}

async function openFileInExternalEditor(options, editorName) {
  const body = {};
  if (options && options.remoteBody) {
    Object.assign(body, options.remoteBody);
    body.remotePath = options.remotePath;
  } else {
    body.filePath = options && options.filePath ? options.filePath : '';
  }
  if (editorName) body.editorName = editorName;
  try {
    const payload = await requestJson('/api/editor/open', { method: 'POST', body });
    const label = payload.staged
      ? `Staged ${baseRemoteName(payload.filePath)} and opened in ${payload.editor}.`
      : `Opened ${payload.filePath} in ${payload.editor}.`;
    showEditorToast(label, 'success');
  } catch (error) {
    showEditorToast(`Failed to open: ${error.message}`, 'error');
  }
}

function showEditorToast(message, tone) {
  const existing = document.getElementById('editor-toast');
  if (existing) existing.remove();
  const toast = document.createElement('div');
  toast.id = 'editor-toast';
  toast.className = `editor-toast editor-toast-${tone === 'error' ? 'error' : 'success'}`;
  toast.textContent = message;
  document.body.appendChild(toast);
  setTimeout(() => toast.remove(), 4200);
}

function showFileContextMenu(x, y, entry) {
  const menu = els.fileContextMenu;
  if (!menu) return;
  const pathValue = String(entry?.path || '');
  const list = state.editorPrefs._editorList;
  const items = Array.isArray(list) && list.length ? list : [];

  let html = `<div class="file-context-menu-label">Open with</div>`;
  html += `<button class="file-context-menu-item" data-editor="" type="button">Default editor</button>`;
  if (items.length) {
    for (const editor of items) {
      const disabled = editor.available ? '' : ' disabled';
      html += `
        <button class="file-context-menu-item" data-editor="${escapeHtml(editor.name)}" type="button"${disabled}>
          ${escapeHtml(editor.label || editor.name)}
          <span class="file-context-menu-kind">${escapeHtml(editor.kind === 'terminal' ? 'terminal' : 'gui')}</span>
        </button>`;
    }
  } else {
    html += `<button class="file-context-menu-item" data-editor="__detect__" type="button">Detect editors…</button>`;
  }

  menu.innerHTML = html;
  menu.classList.remove('hidden');

  const menuWidth = menu.offsetWidth || 190;
  const menuHeight = menu.offsetHeight || 200;
  const left = Math.min(x, window.innerWidth - menuWidth - 8);
  const top = Math.min(y, window.innerHeight - menuHeight - 8);
  menu.style.left = `${Math.max(4, left)}px`;
  menu.style.top = `${Math.max(4, top)}px`;

  menu.querySelectorAll('.file-context-menu-item').forEach((item) => {
    item.addEventListener('click', () => {
      const editorName = item.dataset.editor || '';
      hideFileContextMenu();
      if (editorName === '__detect__') {
        void detectAvailableEditors(true);
        return;
      }
      openRemoteFileInExternalEditor(pathValue, editorName || undefined);
    });
  });
}

function hideFileContextMenu() {
  els.fileContextMenu?.classList.add('hidden');
}

// ── Highlight rules editor ────────────────────────────────────────────

// The rules card folds down to its header line — with a long rule list the
// settings page otherwise turns into one very long scroll. Collapsed state is
// persisted per profile, like the sidebar blocks.
function setHighlightCardCollapsed(collapsed) {
  state.highlightRulesCollapsed = Boolean(collapsed);
  els.highlightRulesCard?.classList.toggle('is-collapsed', state.highlightRulesCollapsed);
  [els.highlightCollapseBtn, els.highlightRulesHead].forEach(function(el) {
    el?.setAttribute('aria-expanded', state.highlightRulesCollapsed ? 'false' : 'true');
  });
  if (els.highlightCollapseBtn) {
    els.highlightCollapseBtn.title = state.highlightRulesCollapsed ? 'Expand section' : 'Collapse section';
  }
}

function toggleHighlightCard() {
  setHighlightCardCollapsed(!state.highlightRulesCollapsed);
  void saveProfile();
}

function updateHighlightRuleCount(count) {
  if (els.highlightRulesCount) {
    els.highlightRulesCount.textContent = String(count);
  }
}

function readHighlightRulesFromEditor() {
  if (!els.highlightRulesList) { return state.rawHighlightRules || []; }
  var rows = els.highlightRulesList.querySelectorAll('.highlight-rule-row');
  var rules = [];
  rows.forEach(function(row) {
    var textInput = row.querySelector('input[name="hr-text"]');
    var styleSelect = row.querySelector('select[name="hr-style"]');
    var fgInput = row.querySelector('input[name="hr-fg"]');
    var bgInput = row.querySelector('input[name="hr-bg"]');
    var boldCb = row.querySelector('input[name="hr-bold"]');
    var caseCb = row.querySelector('input[name="hr-case"]');
    var wordCb = row.querySelector('input[name="hr-word"]');
    var text = (textInput?.value || '').trim();
    if (!text) { return; }
    var rule = { text: text };
    var style = styleSelect?.value || '';
    if (style && style !== 'custom') {
      rule.style = style;
    } else {
      var fg = (fgInput?.value || '').trim();
      var bg = (bgInput?.value || '').trim();
      if (fg) { rule.foreground = fg; }
      if (bg) { rule.background = bg; }
    }
    if (boldCb?.checked) { rule.bold = true; }
    rule.caseSensitive = Boolean(caseCb?.checked);
    rule.wholeWord = Boolean(wordCb?.checked);
    rules.push(rule);
  });
  state.rawHighlightRules = rules;
  return rules;
}

function renderHighlightRules() {
  if (!els.highlightRulesList) { return; }
  var rules = state.rawHighlightRules && state.rawHighlightRules.length > 0
    ? state.rawHighlightRules
    : [];
  updateHighlightRuleCount(rules.length);
  if (!rules.length) {
    els.highlightRulesList.innerHTML = '<div class="empty-note">No custom highlight rules. Click "+ Add Rule" to create one.</div>';
    return;
  }
  els.highlightRulesList.innerHTML = rules.map(function(rule, index) {
    var style = rule.style || 'custom';
    var fg = rule.foreground || '#ffffff';
    var bg = rule.background || '';
    var bold = rule.bold ? ' checked' : '';
    var caseSens = rule.caseSensitive ? ' checked' : '';
    var wholeWord = rule.wholeWord ? ' checked' : '';
    var isCustom = style === 'custom' || !style;
    return '<div class="highlight-rule-row" data-rule-index="' + index + '">'
      + '<input class="compact-input" name="hr-text" type="text" value="' + escapeHtml(rule.text) + '" placeholder="Pattern text" onchange="void(0)">'
      + '<select class="compact-select" name="hr-style">'
        + '<option value="danger"' + (style === 'danger' ? ' selected' : '') + '>danger</option>'
        + '<option value="warning"' + (style === 'warning' ? ' selected' : '') + '>warning</option>'
        + '<option value="success"' + (style === 'success' ? ' selected' : '') + '>success</option>'
        + '<option value="info"' + (style === 'info' ? ' selected' : '') + '>info</option>'
        + '<option value="accent"' + (style === 'accent' ? ' selected' : '') + '>accent</option>'
        + '<option value="muted"' + (style === 'muted' ? ' selected' : '') + '>muted</option>'
        + '<option value="custom"' + (isCustom ? ' selected' : '') + '>custom</option>'
      + '</select>'
      + '<input class="compact-input" name="hr-fg" type="color" value="' + escapeHtml(fg) + '" title="Foreground">'
      + '<input class="compact-input" name="hr-bg" type="color" value="' + escapeHtml(bg) + '" title="Background">'
      + '<label class="toggle-label" title="Bold"><input name="hr-bold" type="checkbox"' + bold + '>B</label>'
      + '<label class="toggle-label" title="Case sensitive"><input name="hr-case" type="checkbox"' + caseSens + '>Ab</label>'
      + '<label class="toggle-label" title="Whole word"><input name="hr-word" type="checkbox"' + wholeWord + '>W</label>'
      + '<button class="highlight-rule-remove" data-remove-rule="' + index + '" title="Remove rule">&times;</button>'
      + '</div>';
  }).join('');

  // Bind remove buttons
  els.highlightRulesList.querySelectorAll('[data-remove-rule]').forEach(function(btn) {
    btn.addEventListener('click', function(e) {
      e.preventDefault();
      e.stopPropagation();
      var idx = parseInt(btn.getAttribute('data-remove-rule'), 10);
      removeHighlightRule(idx);
    });
  });

  // Bind input events on text fields (immediate on every keystroke)
  // and change events on selects/checkboxes/color inputs (final selection)
  els.highlightRulesList.querySelectorAll('input[name="hr-text"]').forEach(function(el) {
    el.addEventListener('input', function() {
      readHighlightRulesFromEditor();
      loadHighlightRules(state.rawHighlightRules);
    });
  });
  els.highlightRulesList.querySelectorAll('select, input[type="color"], input[type="checkbox"]').forEach(function(el) {
    el.addEventListener('change', function() {
      readHighlightRulesFromEditor();
      loadHighlightRules(state.rawHighlightRules);
      void saveProfile();
    });
  });
  // Also save on text field blur (single save, not on every keystroke)
  els.highlightRulesList.querySelectorAll('input[name="hr-text"]').forEach(function(el) {
    el.addEventListener('blur', function() {
      readHighlightRulesFromEditor();
      loadHighlightRules(state.rawHighlightRules);
      void saveProfile();
    });
  });
}

function addHighlightRule() {
  var rules = state.rawHighlightRules || [];
  rules.push({ text: '', style: 'danger', caseSensitive: false, wholeWord: true });
  state.rawHighlightRules = rules;
  // A new row is invisible while the card is folded, so unfold first.
  setHighlightCardCollapsed(false);
  renderHighlightRules();
  // Focus the new rule's text input
  var inputs = els.highlightRulesList?.querySelectorAll('input[name="hr-text"]');
  if (inputs && inputs.length) { inputs[inputs.length - 1].focus(); }
}

function removeHighlightRule(index) {
  var rules = state.rawHighlightRules || [];
  if (index < 0 || index >= rules.length) { return; }
  rules.splice(index, 1);
  state.rawHighlightRules = rules;
  loadHighlightRules(rules);
  renderHighlightRules();
  void saveProfile();
}

function rememberRecentPort(port) {
  const value = String(port || '').trim();
  if (!value) {
    return;
  }
  const existing = Array.isArray(state.profile.serial?.recentPorts)
    ? state.profile.serial.recentPorts.map((item) => String(item))
    : [];
  state.profile.serial = state.profile.serial || {};
  state.profile.serial.recentPorts = [value, ...existing.filter((item) => item !== value)].slice(0, 3);
  renderRecentPorts();
}

function renderRecentPorts() {
  if (!els.recentPortsRow) {
    return;
  }
  const items = Array.isArray(state.profile.serial?.recentPorts)
    ? state.profile.serial.recentPorts.filter(Boolean).slice(0, 3)
    : [];
  if (!items.length) {
    els.recentPortsRow.innerHTML = '';
    return;
  }
  els.recentPortsRow.innerHTML = items.map((item) => `<button class="recent-port-chip" data-recent-port="${escapeHtml(item)}">${escapeHtml(item)}</button>`).join('');
  els.recentPortsRow.querySelectorAll('[data-recent-port]').forEach((button) => {
    button.addEventListener('click', async () => {
      const port = button.getAttribute('data-recent-port') || '';
      await saveProfile();
      void connectPort({ portOverride: port });
    });
  });
}

// ── New Session Modal ─────────────────────────────────────────────────

function initNewSessionModal() {
  nsModal.el = document.getElementById('new-session-modal');
  nsModal.title = document.getElementById('ns-title');
  nsModal.portList = document.getElementById('ns-port-list');
  nsModal.recentWrap = document.getElementById('ns-recent-wrap');
  nsModal.recentList = document.getElementById('ns-recent-list');
  nsModal.selectedInfo = document.getElementById('ns-selected-info');
  nsModal.selectedLabel = document.getElementById('ns-selected-label');
  nsModal.saveBtn = document.getElementById('ns-save');
  nsModal.connectBtn = document.getElementById('ns-connect');
  nsModal.baudSelect = document.getElementById('ns-baud');
  nsModal.bytesizeSelect = document.getElementById('ns-bytesize');
  nsModal.paritySelect = document.getElementById('ns-parity');
  nsModal.stopbitsSelect = document.getElementById('ns-stopbits');
  nsModal.lineSelect = document.getElementById('ns-line-ending');
  nsModal.rtsctsToggle = document.getElementById('ns-rtscts');
  nsModal.xonxoffToggle = document.getElementById('ns-xonxoff');
  nsModal.sessionName = document.getElementById('ns-session-name');
  nsModal.sessionName?.addEventListener('input', () => { nsModal.nameTouched = true; });

  // SSH fields
  nsModal.sshHost = document.getElementById('ns-ssh-host');
  nsModal.sshPort = document.getElementById('ns-ssh-port');
  nsModal.sshUser = document.getElementById('ns-ssh-user');
  nsModal.sshAuthMethod = document.getElementById('ns-ssh-auth-method');
  nsModal.sshPassword = document.getElementById('ns-ssh-password');
  nsModal.sshKeyFile = document.getElementById('ns-ssh-key-file');
  nsModal.sshCommand = document.getElementById('ns-ssh-command');
  nsModal.sshStrictCheck = document.getElementById('ns-ssh-strict-check');
  nsModal.sshGetPty = document.getElementById('ns-ssh-get-pty');
  nsModal.sshBrowseFilesBtn = document.getElementById('ns-ssh-browse-files');
  nsModal.sshSummaryText = document.getElementById('ns-ssh-summary-text');

  // Telnet fields
  nsModal.telnetHost = document.getElementById('ns-telnet-host');
  nsModal.telnetPort = document.getElementById('ns-telnet-port');
  nsModal.telnetUser = document.getElementById('ns-telnet-user');
  nsModal.telnetPassword = document.getElementById('ns-telnet-password');
  nsModal.telnetCommand = document.getElementById('ns-telnet-command');
  nsModal.telnetPrompt = document.getElementById('ns-telnet-prompt');
  nsModal.telnetLoginPrompt = document.getElementById('ns-telnet-login-prompt');
  nsModal.telnetPasswordPrompt = document.getElementById('ns-telnet-password-prompt');
  nsModal.telnetEncoding = document.getElementById('ns-telnet-encoding');

  // RDP fields
  nsModal.rdpHost = document.getElementById('ns-rdp-host');
  nsModal.rdpPort = document.getElementById('ns-rdp-port');
  nsModal.rdpUser = document.getElementById('ns-rdp-user');
  nsModal.rdpPassword = document.getElementById('ns-rdp-password');
  nsModal.rdpFullscreen = document.getElementById('ns-rdp-fullscreen');
  nsModal.rdpCommandDisplay = document.getElementById('ns-rdp-command-display');
  nsModal.rdpCommandText = document.getElementById('ns-rdp-command-text');

  // Session type tabs
  document.querySelectorAll('.ns-type-tab').forEach((tab) => {
    tab.addEventListener('click', () => {
      const type = tab.dataset.nsType;
      if (type) switchNsSessionType(type);
    });
  });

  // SSH auth method toggle
  nsModal.sshAuthMethod?.addEventListener('change', () => {
    updateSshAuthFields();
    updateModalConnect();
  });
  document.querySelectorAll('[data-ssh-preset]').forEach((button) => {
    button.addEventListener('click', () => applySshPreset(button.getAttribute('data-ssh-preset') || 'custom'));
  });
  nsModal.sshBrowseFilesBtn?.addEventListener('click', () => {
    hydrateFileTransferFromSshModal();
    closeNewSessionModal();
    setActiveTab('file-xfer');
    void fxBrowse();
  });

  document.getElementById('ns-close')?.addEventListener('click', closeNewSessionModal);
  document.getElementById('ns-refresh')?.addEventListener('click', () => void loadModalPorts());
  nsModal.saveBtn?.addEventListener('click', () => void saveEditedRecentSession());
  nsModal.connectBtn?.addEventListener('click', () => void connectFromModal());

  nsModal.el?.addEventListener('keydown', (e) => {
    if (e.key === 'Escape') closeNewSessionModal();
  });

  nsModal.el?.addEventListener('mousedown', (e) => {
    if (e.target === nsModal.el) closeNewSessionModal();
  });

  nsModal.baudSelect?.addEventListener('change', updateModalConnect);

  // SSH/Telnet input change updates connect button state
  nsModal.sshHost?.addEventListener('input', updateModalConnect);
  nsModal.sshPort?.addEventListener('input', updateModalConnect);
  nsModal.sshUser?.addEventListener('input', updateModalConnect);
  nsModal.sshPassword?.addEventListener('input', updateModalConnect);
  nsModal.sshKeyFile?.addEventListener('input', updateModalConnect);
  nsModal.sshCommand?.addEventListener('input', updateModalConnect);
  nsModal.sshStrictCheck?.addEventListener('change', updateModalConnect);
  nsModal.sshGetPty?.addEventListener('change', updateModalConnect);
  nsModal.telnetHost?.addEventListener('input', updateModalConnect);
  nsModal.telnetCommand?.addEventListener('input', updateModalConnect);
  nsModal.rdpHost?.addEventListener('input', updateModalConnect);

  // RDP preview button
  nsModal.rdpHost?.addEventListener('input', () => void previewRdpCommand());
  nsModal.rdpPort?.addEventListener('input', () => void previewRdpCommand());
  nsModal.rdpUser?.addEventListener('input', () => void previewRdpCommand());
  nsModal.rdpFullscreen?.addEventListener('change', () => void previewRdpCommand());
}

function switchNsSessionType(type) {
  nsModal.sessionType = type;
  document.querySelectorAll('.ns-type-tab').forEach((t) => {
    t.classList.toggle('is-active', t.dataset.nsType === type);
  });
  document.getElementById('ns-serial-fields')?.classList.toggle('hidden', type !== 'serial');
  document.getElementById('ns-ssh-fields')?.classList.toggle('hidden', type !== 'ssh');
  document.getElementById('ns-telnet-fields')?.classList.toggle('hidden', type !== 'telnet');
  document.getElementById('ns-rdp-fields')?.classList.toggle('hidden', type !== 'rdp');
  // RDP hands off to an external client, so there is no session to name.
  document.getElementById('ns-name-row')?.classList.toggle('hidden', type === 'rdp');

  // Show/hide refresh button (only serial has ports to refresh)
  const refreshBtn = document.getElementById('ns-refresh');
  if (refreshBtn) refreshBtn.style.display = type === 'serial' ? '' : 'none';

  // Update connect button text
  if (nsModal.connectBtn) {
    nsModal.connectBtn.textContent = type === 'rdp' ? 'Launch RDP' : 'Connect';
  }

  // Reset RDP command display
  if (type === 'rdp' && nsModal.rdpCommandDisplay) {
    nsModal.rdpCommandDisplay.classList.add('hidden');
  }

  renderModalRecents();
  updateModalConnect();
}

function applySshPreset(preset) {
  document.querySelectorAll('[data-ssh-preset]').forEach((button) => {
    button.classList.toggle('is-active', button.getAttribute('data-ssh-preset') === preset);
  });
  if (preset === 'server') {
    if (nsModal.sshPort) nsModal.sshPort.value = '22';
    if (nsModal.sshUser && !nsModal.sshUser.value.trim()) nsModal.sshUser.value = '';
    if (nsModal.sshAuthMethod) nsModal.sshAuthMethod.value = 'prompt';
    if (nsModal.sshCommand) nsModal.sshCommand.value = '';
    if (nsModal.sshStrictCheck) nsModal.sshStrictCheck.checked = false;
    if (nsModal.sshGetPty) nsModal.sshGetPty.checked = true;
  } else if (preset === 'module') {
    if (nsModal.sshPort) nsModal.sshPort.value = '22';
    if (nsModal.sshUser) nsModal.sshUser.value = nsModal.sshUser.value.trim() || 'root';
    if (nsModal.sshAuthMethod) nsModal.sshAuthMethod.value = 'password';
    if (nsModal.sshCommand) nsModal.sshCommand.value = '';
    if (nsModal.sshStrictCheck) nsModal.sshStrictCheck.checked = false;
    if (nsModal.sshGetPty) nsModal.sshGetPty.checked = true;
  }
  updateSshAuthFields();
  updateModalConnect();
}

function updateSshAuthFields() {
  const method = nsModal.sshAuthMethod?.value || 'password';
  document.getElementById('ns-ssh-password-row')?.classList.toggle('hidden', method !== 'password');
  document.getElementById('ns-ssh-key-row')?.classList.toggle('hidden', method !== 'key');
}

function updateNewSessionMode() {
  const editing = Boolean(nsModal.editingRecentKey);
  if (nsModal.title) nsModal.title.textContent = editing ? 'Edit Session' : 'New Session';
  nsModal.el?.setAttribute('aria-label', editing ? 'Edit Session' : 'New Session');
  document.querySelectorAll('.ns-type-tab').forEach((tab) => { tab.disabled = editing; });
  if (nsModal.saveBtn) {
    nsModal.saveBtn.classList.toggle('hidden', !editing);
    nsModal.saveBtn.disabled = !editing || Boolean(nsModal.connectBtn?.disabled);
  }
}

async function openNewSessionModal(initialType = 'serial', options = {}) {
  if (!nsModal.el) return;
  nsModal.editingRecentKey = String(options.editKey || '');
  nsModal.selectedPort = '';
  nsModal.nameTouched = false;
  if (nsModal.sessionName) nsModal.sessionName.value = '';
  nsModal.el.classList.remove('hidden');
  updateNewSessionMode();

  applySshPreset('server');
  updateSshAuthFields();
  switchNsSessionType(initialType);

  // sync all serial config from sidebar to modal
  const cfg = state.serialConfig;
  if (nsModal.baudSelect) {
    const baudStr = String(cfg.baudrate);
    const opt = Array.from(nsModal.baudSelect.options).find((o) => o.value === baudStr);
    nsModal.baudSelect.value = opt ? baudStr : '115200';
  }
  if (nsModal.bytesizeSelect) nsModal.bytesizeSelect.value = String(cfg.bytesize);
  if (nsModal.paritySelect) nsModal.paritySelect.value = cfg.parity;
  if (nsModal.stopbitsSelect) nsModal.stopbitsSelect.value = String(cfg.stopbits);
  if (nsModal.lineSelect) nsModal.lineSelect.value = cfg.lineEnding;
  if (nsModal.rtsctsToggle) nsModal.rtsctsToggle.checked = cfg.rtscts === true;
  if (nsModal.xonxoffToggle) nsModal.xonxoffToggle.checked = cfg.xonxoff === true;

  updateModalConnect();
  renderModalRecents();
  await loadModalPorts();
  if (nsModal.editingRecentKey === String(options.editKey || '')) {
    selectModalRecent(nsModal.editingRecentKey);
  }

  // poll for newly plugged ports while the modal is open. Uses the fast
  // pyserial-only pass (forced, so cache TTL cannot hide a fresh plug) — it is
  // cheap enough to run every 2.5s and does not block on module enrichment.
  nsModalPollTimer = setInterval(async () => {
    const before = modalPortsPresence({ ports: nsModal.ports, devicesWithoutPorts: nsModal.devicesWithoutPorts });
    try {
      const payload = await fetchPortPayload({ enrich: false, force: true });
      const after = modalPortsPresence(payload);
      if (after !== before) {
        nsModal.ports = payload.ports || [];
        cachePortMetadata(nsModal.ports);
        nsModal.groups = payload.groups || [];
        nsModal.devicesWithoutPorts = payload.devicesWithoutPorts || [];
        nsModal.portSignature = modalPortsSignature(payload);
        renderModalPorts();
      }
    } catch { /* ignore poll errors */ }
  }, 2500);
}

function closeNewSessionModal() {
  nsModal.el?.classList.add('hidden');
  nsModal.editingRecentKey = '';
  updateNewSessionMode();
  if (nsModalPollTimer) {
    clearInterval(nsModalPollTimer);
    nsModalPollTimer = null;
  }
}

async function loadModalPorts() {
  if (!nsModal.portList) return;
  nsModal.portList.innerHTML = '<div class="ns-loading">Scanning…</div>';
  let painted = false;
  await loadPortsTwoPass(function (payload, info) {
    if (!payload) {
      if (!painted) nsModal.portList.innerHTML = '<div class="ns-no-ports">Failed to scan ports.</div>';
      return;
    }
    cachePortMetadata(payload.ports);
    const signature = modalPortsSignature(payload);
    if (painted && signature === nsModal.portSignature) {
      return;
    }
    painted = true;
    nsModal.ports = payload.ports || [];
    nsModal.groups = payload.groups || [];
    nsModal.devicesWithoutPorts = payload.devicesWithoutPorts || [];
    nsModal.portSignature = signature;
    renderModalPorts();
  });
}

function modalPortsSignature(payload) {
  return (payload.ports || [])
    .map((port) => [port.device, port.displayName, port.roleLabel].join('|'))
    .concat((payload.devicesWithoutPorts || []).map((entry) => 'usb:' + entry.id + '|' + (entry.hint || '')))
    .join(',');
}

// What the poll compares: which ttys exist and which port-less modules are on
// the bus. A module coming up in a network-only composition adds no tty, so a
// tty-only comparison would never repaint for it.
function modalPortsPresence(payload) {
  return (payload.ports || []).map((p) => p.device)
    .concat((payload.devicesWithoutPorts || []).map((entry) => 'usb:' + entry.id))
    .join(',');
}

function renderModalPorts() {
  if (!nsModal.portList) return;
  const portless = Array.isArray(nsModal.devicesWithoutPorts) ? nsModal.devicesWithoutPorts : [];
  if (!nsModal.ports.length) {
    nsModal.portList.innerHTML = '<div class="ns-no-ports">No serial ports detected.</div>';
    appendModalPortlessDevices(portless);
    return;
  }
  nsModal.portList.innerHTML = '';
  const renderedDevices = new Set();
  const groups = Array.isArray(nsModal.groups) && nsModal.groups.length
    ? nsModal.groups
    : [{ name: 'Serial Ports', ports: nsModal.ports }];

  groups.concat([{ name: 'Other Serial Ports', ports: nsModal.ports }]).forEach((group) => {
    const groupPorts = Array.isArray(group.ports) ? group.ports : [];
    const availablePorts = groupPorts.filter((port) => {
      const device = String(port.device || '');
      if (!device || renderedDevices.has(device)) return false;
      renderedDevices.add(device);
      return true;
    });
    if (!availablePorts.length) return;

    const groupEl = document.createElement('div');
    groupEl.className = 'ns-port-group';
    groupEl.innerHTML = '<div class="ns-port-group-title">' + escapeHtml(group.name || 'Serial Ports') + '</div>';
    nsModal.portList.appendChild(groupEl);

    availablePorts.forEach((port) => {
    const device = port.device || '';
    const desc = port.displayName || port.friendly_name || port.description || '';
    const details = port.details || buildPortDetails(port);
    const role = String(port.role || 'serial').toLowerCase();
    const roleLabel = port.roleLabel || role.toUpperCase();
    // A role the backend could not establish carries its confidence and the
    // evidence it did find, so the badge can look weak and explain itself on
    // hover instead of reading like a label read off the device. A port the
    // backend never classified has neither field, and is left alone.
    const roleWeak = !!port.roleConfidence && port.roleConfidence !== 'high';
    const roleBasis = (port.roleBasis || []).join('\n');

    const item = document.createElement('div');
    item.className = 'ns-port-item ns-port-role-' + escapeHtml(role) + (nsModal.selectedPort === device ? ' is-selected' : '');
    const badges = [];
    badges.push('<span class="ns-port-badge ns-port-badge-' + escapeHtml(role) + (roleWeak ? ' is-weak' : '') + '"'
      + (roleBasis ? ' title="' + escapeHtml(roleBasis) + '"' : '') + '>'
      + escapeHtml(roleLabel) + '</span>');
    if (details) badges.push('<span class="ns-port-badge ns-port-badge-hw">' + escapeHtml(details) + '</span>');
    item.innerHTML = `<span class="ns-port-dot"></span>
      <span class="ns-port-info">
        <span class="ns-port-device">${escapeHtml(device)}</span>
        <span class="ns-port-desc">${escapeHtml(desc)}${badges.length ? ' ' + badges.join(' ') : ''}</span>
      </span>`;
    item.addEventListener('click', () => selectModalPort(device));
    nsModal.portList.appendChild(item);
  });
  });
  appendModalPortlessDevices(portless);
}

// Modules on the bus that expose no serial port. Shown, not hidden: a module
// missing from the list reads as "not plugged in", when the truth is usually
// "plugged in, but in a network-only USB mode" or "no driver claimed it".
function appendModalPortlessDevices(devices) {
  if (!nsModal.portList || !devices.length) return;
  const groupEl = document.createElement('div');
  groupEl.className = 'ns-port-group ns-port-group-portless';
  groupEl.innerHTML = '<div class="ns-port-group-title">已连接但没有串口的设备</div>';
  nsModal.portList.appendChild(groupEl);
  devices.forEach((entry) => {
    const item = document.createElement('div');
    item.className = 'ns-port-item ns-port-item-portless';
    item.setAttribute('aria-disabled', 'true');
    const meta = [entry.vid_pid, entry.usb_path ? 'USB ' + entry.usb_path : '']
      .concat((entry.net || []).map((name) => 'net ' + name))
      .filter(Boolean)
      .join(' · ');
    item.innerHTML = `<span class="ns-port-dot"></span>
      <span class="ns-port-info">
        <span class="ns-port-device">${escapeHtml(entry.label || entry.id)}</span>
        <span class="ns-port-desc"><span class="ns-port-badge ns-port-badge-none">NO SERIAL</span> ${escapeHtml(meta)}</span>
        ${entry.hint ? `<span class="ns-port-hint">${escapeHtml(entry.hint)}</span>` : ''}
      </span>`;
    nsModal.portList.appendChild(item);
  });
}

function buildPortDetails(port) {
  const hwTags = [];
  if (port.interface) hwTags.push(port.interface);
  if (port.subsystem) hwTags.push(port.subsystem);
  if (port.driver) hwTags.push(port.driver);
  const vendorInfo = [port.manufacturer, port.product].filter(Boolean).join(' ');
  if (vendorInfo) hwTags.push(vendorInfo);
  if (port.aliases) {
    const alias = String(port.aliases).split('|').find(Boolean);
    if (alias) hwTags.push(alias.replace(/^.*\/dev\/serial\//, 'serial/'));
  }
  return hwTags.slice(0, 3).join(' · ');
}

function renderModalRecents() {
  if (!nsModal.recentList || !nsModal.recentWrap) return;
  var currentType = nsModal.sessionType || 'serial';
  // Filter recent sessions by the current tab type
  var items = (state.recentSessions || []).filter(function (entry) {
    return String(entry.type || '').toLowerCase() === currentType;
  }).slice(0, 5);
  placeModalRecents(currentType);
  if (!items.length) {
    nsModal.recentWrap.classList.add('hidden');
    return;
  }
  nsModal.recentWrap.classList.remove('hidden');
  nsModal.recentList.innerHTML = items.map(function (entry) {
    var type = String(entry.type || '').toLowerCase();
    var label = '';
    var dedupKey = recentEntryDedupKey(entry);
    var isSelected = false;
    if (type === 'serial') {
      label = escapeHtml(entry.port || '');
      isSelected = nsModal.selectedPort === entry.port;
    } else if (type === 'ssh') {
      var userHost = (entry.username ? entry.username + '@' : '') + (entry.host || '');
      var sshPort = entry.sshPort || 22;
      label = escapeHtml(userHost) + (sshPort !== 22 ? ':' + sshPort : '');
      isSelected = Boolean(nsModal.sshHost && entry.host && nsModal.sshHost.value.trim() === entry.host
        && String(nsModal.sshPort ? nsModal.sshPort.value : 22) === String(sshPort)
        && (nsModal.sshUser ? nsModal.sshUser.value.trim() : '') === (entry.username || ''));
    } else if (type === 'telnet') {
      label = escapeHtml(entry.host || '') + ':' + (entry.telnetPort || 23);
    } else if (type === 'rdp') {
      label = escapeHtml(entry.host || '');
    } else {
      label = escapeHtml(entry.port || entry.host || '');
    }
    var alias = sessionAliasFor(entry);
    var title = alias ? ' title="' + label + '"' : '';
    if (alias) label = escapeHtml(alias);
    return '<button class="ns-recent-chip' + (isSelected ? ' is-selected' : '') + '" data-recent-key="' + escapeHtml(dedupKey) + '"' + title + '>' + label + '</button>';
  }).join('');
  nsModal.recentList.querySelectorAll('[data-recent-key]').forEach(function (btn) {
    btn.addEventListener('click', function () {
      var key = btn.getAttribute('data-recent-key') || '';
      selectModalRecent(key);
    });
  });
}

// One Recent block serves every tab: after the port list on Serial, at the top
// of the form elsewhere, so a saved host is one click instead of retyping it.
function placeModalRecents(type) {
  var wrap = nsModal.recentWrap;
  var host = document.getElementById('ns-' + type + '-fields');
  if (!wrap || !host || typeof host.insertBefore !== 'function') return;
  if (type === 'serial' && nsModal.portList && nsModal.portList.parentNode === host) {
    if (wrap.parentNode !== host || wrap.previousElementSibling !== nsModal.portList) {
      host.insertBefore(wrap, nsModal.portList.nextSibling);
    }
  } else if (wrap.parentNode !== host || host.firstChild !== wrap) {
    host.insertBefore(wrap, host.firstChild);
  }
}

function selectModalRecent(dedupKey) {
  var entry = (state.recentSessions || []).find(function (e) {
    return recentEntryDedupKey(e) === dedupKey;
  });
  if (!entry) return;
  var type = String(entry.type || '').toLowerCase();

  if (type === 'serial') {
    switchNsSessionType('serial');
    nsModal.selectedPort = entry.port || '';
    if (entry.baudrate && nsModal.baudSelect) nsModal.baudSelect.value = String(entry.baudrate);
    if (entry.bytesize && nsModal.bytesizeSelect) nsModal.bytesizeSelect.value = String(entry.bytesize);
    if (entry.parity && nsModal.paritySelect) nsModal.paritySelect.value = entry.parity;
    if (entry.stopbits && nsModal.stopbitsSelect) nsModal.stopbitsSelect.value = String(entry.stopbits);
    if (entry.lineEnding && nsModal.lineSelect) nsModal.lineSelect.value = entry.lineEnding;
    if (nsModal.rtsctsToggle) nsModal.rtsctsToggle.checked = !!(entry.flowControl && entry.flowControl.rtscts);
    if (nsModal.xonxoffToggle) nsModal.xonxoffToggle.checked = !!(entry.flowControl && entry.flowControl.xonxoff);
    renderModalPorts();
  } else if (type === 'ssh') {
    switchNsSessionType('ssh');
    if (nsModal.sshHost) nsModal.sshHost.value = entry.host || '';
    if (nsModal.sshPort) nsModal.sshPort.value = String(entry.sshPort || 22);
    if (nsModal.sshUser) nsModal.sshUser.value = entry.username || '';
    // The field shows commands only: a recent entry that ran the default login
    // shell leaves it blank, and connectSshFromModal substitutes the default
    // again. Otherwise the sentinel would be read back as if it were typed.
    if (nsModal.sshCommand) nsModal.sshCommand.value = visibleStartupCommand(entry.command);
    if (nsModal.sshAuthMethod) nsModal.sshAuthMethod.value = entry.username ? 'password' : 'prompt';
    if (nsModal.sshStrictCheck) nsModal.sshStrictCheck.checked = entry.strictHostKeyChecking === true;
    if (nsModal.sshGetPty) nsModal.sshGetPty.checked = entry.getPty !== false;
    if (nsModal.sshPassword) nsModal.sshPassword.value = '';
    if (nsModal.sshKeyFile) nsModal.sshKeyFile.value = '';
    updateSshAuthFields();
  } else if (type === 'telnet') {
    switchNsSessionType('telnet');
    if (nsModal.telnetHost) nsModal.telnetHost.value = entry.host || '';
    if (nsModal.telnetPort) nsModal.telnetPort.value = String(entry.telnetPort || entry.sshPort || 23);
    if (nsModal.telnetUser) nsModal.telnetUser.value = entry.username || '';
    if (nsModal.telnetCommand) nsModal.telnetCommand.value = entry.command || '';
    if (nsModal.telnetPassword) nsModal.telnetPassword.value = '';
    if (nsModal.telnetPrompt) nsModal.telnetPrompt.value = entry.prompt || '# ';
    if (nsModal.telnetLoginPrompt) nsModal.telnetLoginPrompt.value = entry.loginPrompt || 'login: ';
    if (nsModal.telnetPasswordPrompt) nsModal.telnetPasswordPrompt.value = entry.passwordPrompt || 'Password: ';
    if (nsModal.telnetEncoding) nsModal.telnetEncoding.value = entry.encoding || 'utf-8';
  } else if (type === 'rdp') {
    switchNsSessionType('rdp');
    if (nsModal.rdpHost) nsModal.rdpHost.value = entry.host || '';
    if (nsModal.rdpPort) nsModal.rdpPort.value = String(entry.port || 3389);
    if (nsModal.rdpUser) nsModal.rdpUser.value = entry.username || '';
  }

  fillModalSessionName(entry);
  renderModalRecents();
  updateModalConnect();
}

/** Shows the saved name of the target just picked, unless the user has
    already typed a name of their own into the field. */
function fillModalSessionName(item) {
  if (!nsModal.sessionName || nsModal.nameTouched) return;
  nsModal.sessionName.value = sessionAliasFor(item);
}

/** The alias-key shaped target the modal's fields currently describe. */
function modalSessionTarget() {
  const type = String(nsModal.sessionType || '').toLowerCase();
  if (type === 'serial') {
    return nsModal.selectedPort ? { type, port: nsModal.selectedPort } : null;
  }
  if (type === 'ssh') {
    const host = (nsModal.sshHost?.value || '').trim();
    // Prompt-in-terminal logins connect without a username, so the session
    // and its Recent entry are keyed without one too.
    const username = (nsModal.sshAuthMethod?.value || 'password') === 'prompt'
      ? '' : (nsModal.sshUser?.value || '').trim();
    return host ? { type, host, sshPort: Number(nsModal.sshPort?.value || 22), username } : null;
  }
  if (type === 'telnet') {
    const host = (nsModal.telnetHost?.value || '').trim();
    return host ? { type, host, telnetPort: Number(nsModal.telnetPort?.value || 23) } : null;
  }
  return null;
}

/** Saves the modal's name field for its target. An empty field clears a name
    only when the user emptied it (or is editing that entry); otherwise a quick
    reconnect without retyping keeps the name the target already had. */
function applyModalSessionName() {
  const target = modalSessionTarget();
  const key = sessionAliasKey(target);
  if (!key || !nsModal.sessionName) return;
  const name = nsModal.sessionName.value.trim();
  if (name || nsModal.nameTouched || nsModal.editingRecentKey) setSessionAlias(key, name);
}

function editedRecentSessionPayload() {
  const type = String(nsModal.sessionType || '').toLowerCase();
  if (type === 'serial') {
    const port = String(nsModal.selectedPort || '').trim();
    if (!port) return null;
    return {
      type,
      port,
      baudrate: Number(nsModal.baudSelect?.value || 115200),
      bytesize: Number(nsModal.bytesizeSelect?.value || 8),
      parity: nsModal.paritySelect?.value || 'N',
      stopbits: Number(nsModal.stopbitsSelect?.value || 1),
      lineEnding: nsModal.lineSelect?.value || 'crlf',
      flowControl: {
        rtscts: nsModal.rtsctsToggle?.checked === true,
        xonxoff: nsModal.xonxoffToggle?.checked === true,
      },
    };
  }
  if (type === 'ssh') {
    const host = (nsModal.sshHost?.value || '').trim();
    if (!host) return null;
    return {
      type,
      host,
      sshPort: Number(nsModal.sshPort?.value || 22),
      username: (nsModal.sshUser?.value || '').trim(),
      command: visibleStartupCommand(nsModal.sshCommand?.value) || SSH_LOGIN_SHELL_COMMAND,
      strictHostKeyChecking: nsModal.sshStrictCheck?.checked ?? true,
      getPty: nsModal.sshGetPty?.checked === true,
    };
  }
  if (type === 'telnet') {
    const host = (nsModal.telnetHost?.value || '').trim();
    const command = (nsModal.telnetCommand?.value || '').trim();
    if (!host || !command) return null;
    return {
      type,
      host,
      telnetPort: Number(nsModal.telnetPort?.value || 23),
      username: (nsModal.telnetUser?.value || '').trim(),
      command,
      prompt: (nsModal.telnetPrompt?.value || '').trim() || '# ',
      loginPrompt: (nsModal.telnetLoginPrompt?.value || '').trim() || 'login: ',
      passwordPrompt: (nsModal.telnetPasswordPrompt?.value || '').trim() || 'Password: ',
      encoding: nsModal.telnetEncoding?.value || 'utf-8',
    };
  }
  return null;
}

async function saveEditedRecentSession(options = {}) {
  const originalKey = String(nsModal.editingRecentKey || '');
  if (!originalKey) return false;
  const body = editedRecentSessionPayload();
  if (!body) return false;

  try {
    const result = await requestJson(`/api/recent-sessions/${encodeURIComponent(originalKey)}`, {
      method: 'PUT',
      body,
    });
    const entry = result?.entry;
    if (!entry) throw new Error('The server did not return the saved session.');
    const savedKey = recentEntryDedupKey(entry);
    state.recentSessions = [
      entry,
      ...(state.recentSessions || []).filter((item) => {
        const key = recentEntryDedupKey(item);
        return key !== originalKey && key !== savedKey;
      }),
    ];
    nsModal.editingRecentKey = savedKey;
    applyModalSessionName();
    renderRecentDrawerSessions();
    renderHomeViewIfActive();
    if (options.close !== false) closeNewSessionModal();
    if (options.report !== false) {
      appendTerminal(`[app] Saved session parameters: ${recentEntryLabels(entry).name}`);
    }
    return true;
  } catch (error) {
    appendTerminal(`[app] Save session parameters failed: ${error.message}`);
    return false;
  }
}

// Legacy wrapper for port list clicks (serial only)
function selectModalPort(port) {
  nsModal.selectedPort = port;
  if (nsModal.sessionType !== 'serial') switchNsSessionType('serial');
  fillModalSessionName({ type: 'serial', port });
  renderModalPorts();
  renderModalRecents();
  updateModalConnect();
}

function updateModalConnect() {
  if (!nsModal.connectBtn) return;

  const type = nsModal.sessionType;
  if (type === 'ssh') {
    const host = (nsModal.sshHost?.value || '').trim();
    nsModal.connectBtn.disabled = !host;
    updateSshModalSummary();
  } else if (type === 'telnet') {
    const host = (nsModal.telnetHost?.value || '').trim();
    const cmd = (nsModal.telnetCommand?.value || '').trim();
    nsModal.connectBtn.disabled = !host || !cmd;
  } else if (type === 'rdp') {
    nsModal.connectBtn.disabled = !(nsModal.rdpHost?.value || '').trim();
  } else {
    nsModal.connectBtn.disabled = !nsModal.selectedPort;
  }
  if (nsModal.saveBtn) {
    nsModal.saveBtn.disabled = !nsModal.editingRecentKey || nsModal.connectBtn.disabled;
  }

  if (nsModal.selectedInfo && nsModal.selectedLabel) {
    if (type === 'ssh') {
      const host = (nsModal.sshHost?.value || '').trim();
      if (host) {
        const port = nsModal.sshPort?.value || '22';
        const user = (nsModal.sshUser?.value || '').trim();
        nsModal.selectedLabel.textContent = `ssh ${user ? user + '@' : ''}${host}:${port}`;
        nsModal.selectedInfo.classList.remove('hidden');
      } else { nsModal.selectedInfo.classList.add('hidden'); }
    } else if (type === 'telnet') {
      const host = (nsModal.telnetHost?.value || '').trim();
      if (host) {
        const port = nsModal.telnetPort?.value || '23';
        nsModal.selectedLabel.textContent = `telnet ${host}:${port}`;
        nsModal.selectedInfo.classList.remove('hidden');
      } else { nsModal.selectedInfo.classList.add('hidden'); }
    } else if (type === 'rdp') {
      const host = (nsModal.rdpHost?.value || '').trim();
      if (host) {
        const port = nsModal.rdpPort?.value || '3389';
        nsModal.selectedLabel.textContent = `rdp ${host}:${port}`;
        nsModal.selectedInfo.classList.remove('hidden');
      } else { nsModal.selectedInfo.classList.add('hidden'); }
    } else if (nsModal.selectedPort) {
      const baud = nsModal.baudSelect?.value || '115200';
      const bits = nsModal.bytesizeSelect?.value || '8';
      const parity = nsModal.paritySelect?.value || 'N';
      const stop = nsModal.stopbitsSelect?.value || '1';
      const flow = [];
      if (nsModal.rtsctsToggle?.checked) flow.push('RTS/CTS');
      if (nsModal.xonxoffToggle?.checked) flow.push('XON/XOFF');
      const flowStr = flow.length ? ' ' + flow.join(' ') : '';
      nsModal.selectedLabel.textContent = `${nsModal.selectedPort}  @  ${baud}  ${bits}${parity}${stop}${flowStr}`;
      nsModal.selectedInfo.classList.remove('hidden');
    } else {
      nsModal.selectedInfo.classList.add('hidden');
    }
  }
}

function updateSshModalSummary() {
  const host = (nsModal.sshHost?.value || '').trim();
  const port = nsModal.sshPort?.value || '22';
  const user = (nsModal.sshUser?.value || '').trim();
  const auth = nsModal.sshAuthMethod?.value || 'password';
  const command = visibleStartupCommand(nsModal.sshCommand?.value);
  const target = host ? `${user ? user + '@' : ''}${host}:${port}` : 'No host selected';
  const authLabel = auth === 'agent' ? 'agent/config' : auth === 'key' ? 'key file' : 'password';
  const effectiveAuthLabel = auth === 'prompt' ? 'terminal prompt' : authLabel;
  if (nsModal.sshSummaryText) {
    nsModal.sshSummaryText.textContent = host
      ? `ssh ${target} · ${effectiveAuthLabel} · ${command || 'login shell'}`
      : 'Enter host to preview connection.';
  }
  if (nsModal.sshBrowseFilesBtn) {
    nsModal.sshBrowseFilesBtn.disabled = !host;
  }
}

async function connectFromModal() {
  if (nsModal.editingRecentKey) {
    const saved = await saveEditedRecentSession({ close: false, report: false });
    if (!saved) return;
  }
  // Named before connecting, so the new session shows its name from the start.
  applyModalSessionName();
  if (nsModal.sessionType === 'ssh') { await connectSshFromModal(); return; }
  if (nsModal.sessionType === 'telnet') { await connectTelnetFromModal(); return; }
  if (nsModal.sessionType === 'rdp') { await launchRdpFromModal(); return; }

  if (!nsModal.selectedPort) return;

  // Update state.serialConfig from modal selections
  state.serialConfig.baudrate = Number(nsModal.baudSelect?.value || 115200);
  state.serialConfig.bytesize = Number(nsModal.bytesizeSelect?.value || 8);
  state.serialConfig.parity = nsModal.paritySelect?.value || 'N';
  state.serialConfig.stopbits = Number(nsModal.stopbitsSelect?.value || 1);
  state.serialConfig.lineEnding = nsModal.lineSelect?.value || 'crlf';
  state.serialConfig.rtscts = nsModal.rtsctsToggle?.checked || false;
  state.serialConfig.xonxoff = nsModal.xonxoffToggle?.checked || false;

  const portInfo = nsModal.ports.find((item) => item.device === nsModal.selectedPort);
  closeNewSessionModal();
  await connectPort({
    portOverride: nsModal.selectedPort,
    portInfo,
    baudrate: state.serialConfig.baudrate,
    bytesize: state.serialConfig.bytesize,
    parity: state.serialConfig.parity,
    stopbits: state.serialConfig.stopbits,
    lineEnding: state.serialConfig.lineEnding,
    rtscts: state.serialConfig.rtscts,
    xonxoff: state.serialConfig.xonxoff,
  });

}

async function connectTelnetFromModal() {
  const host = (nsModal.telnetHost?.value || '').trim();
  const command = (nsModal.telnetCommand?.value || '').trim();
  if (!host || !command) return;

  const body = {
    host,
    port: Number(nsModal.telnetPort?.value || 23),
    command,
    username: (nsModal.telnetUser?.value || '').trim(),
    password: nsModal.telnetPassword?.value || '',
    prompt: (nsModal.telnetPrompt?.value || '').trim() || '# ',
    loginPrompt: (nsModal.telnetLoginPrompt?.value || '').trim() || 'login: ',
    passwordPrompt: (nsModal.telnetPasswordPrompt?.value || '').trim() || 'Password: ',
    encoding: nsModal.telnetEncoding?.value || 'utf-8',
  };

  closeNewSessionModal();
  try {
    const result = await requestJson('/api/telnet/connect', { method: 'POST', body });
    adoptOpenedSession(result);
    appendTerminal(`[app] Telnet connected: ${host}. Session: ${result.sessionId}`);
    await refreshSessions();
  } catch (err) {
    appendTerminal(`[app] Telnet connect failed: ${err.message}`);
  }
}

async function launchRdpFromModal() {
  const host = (nsModal.rdpHost?.value || '').trim();
  if (!host) return;

  // Show the native command first, then launch
  const body = {
    host,
    port: Number(nsModal.rdpPort?.value || 3389),
    username: (nsModal.rdpUser?.value || '').trim(),
    password: nsModal.rdpPassword?.value || '',
    fullscreen: nsModal.rdpFullscreen?.checked || false,
  };

  try {
    const result = await requestJson('/api/rdp/preview', { method: 'POST', body });
    appendTerminal(`[app] RDP client command (run it in your terminal to connect): ${result.clientCommand}`);
  } catch (err) {
    appendTerminal(`[app] RDP preview failed: ${err.message}`);
  }
}

async function previewRdpCommand() {
  const host = (nsModal.rdpHost?.value || '').trim();
  if (!host || !nsModal.rdpCommandText || !nsModal.rdpCommandDisplay) return;

  try {
    const result = await requestJson('/api/rdp/preview', {
      method: 'POST',
      body: {
        host,
        port: Number(nsModal.rdpPort?.value || 3389),
        username: (nsModal.rdpUser?.value || '').trim(),
        fullscreen: nsModal.rdpFullscreen?.checked || false,
      },
    });
    nsModal.rdpCommandText.textContent = result.clientCommand || '';
    nsModal.rdpCommandDisplay.classList.remove('hidden');
  } catch { /* preview not critical */ }
}

async function connectSshFromModal() {
  const host = (nsModal.sshHost?.value || '').trim();
  const command = visibleStartupCommand(nsModal.sshCommand?.value) || SSH_LOGIN_SHELL_COMMAND;
  if (!host) return;

  const body = {
    host,
    port: Number(nsModal.sshPort?.value || 22),
    command,
    username: (nsModal.sshUser?.value || '').trim(),
    strictHostKeyChecking: nsModal.sshStrictCheck?.checked ?? true,
    getPty: nsModal.sshGetPty?.checked || false,
  };

  const authMethod = nsModal.sshAuthMethod?.value || 'password';
  if (authMethod === 'password') {
    body.password = nsModal.sshPassword?.value || '';
  } else if (authMethod === 'key') {
    body.keyFile = (nsModal.sshKeyFile?.value || '').trim();
  } else if (authMethod === 'prompt') {
    body.username = '';
    body.promptLogin = true;
  }

  try {
    const result = await requestJson('/api/ssh/connect', { method: 'POST', body });
    closeNewSessionModal();
    adoptOpenedSession(result);
    appendTerminal(`[app] SSH session created: ${host}:${body.port}. Session: ${result.sessionId}`);
    await refreshSessions();
    // Auto-switch to explorer sidebar for SSH sessions. Idempotent on purpose:
    // this is a side effect of connecting, so an already-open explorer must not
    // be toggled shut under the user (expandSidebarBlock would).
    const session = (state.sessionsCache || []).find((item) => item.sessionId === result.sessionId);
    void refreshExplorerForSshSession(session);
  } catch (err) {
    appendTerminal(`[app] SSH connect failed: ${err.message}`);
  }
}

/**
 * Puts a session the user just opened on screen as the active terminal.
 *
 * Every "open" path -- New Session (SSH/Telnet), Duplicate, Reconnect from
 * Recent, and any future transport -- goes through here with the connect
 * response, before the session list refresh lands: the new instance must be
 * the active tab immediately, even while it is still `connecting` (e.g. at its
 * login prompt) and even when the strip already overflows. A state event that
 * beat the response keeps its state; the response fills in everything else.
 */
function adoptOpenedSession(result) {
  if (!result?.sessionId) return;
  if (!Array.isArray(state.sessionsCache)) state.sessionsCache = [];
  const cached = state.sessionsCache.find((item) => item.sessionId === result.sessionId);
  if (cached) {
    Object.assign(cached, result, { state: cached.state || result.state });
  } else {
    state.sessionsCache.push({ ...result });
  }
  if (state.sessionId && state.sessionId !== result.sessionId) cancelReconnect('switch session');
  activateSessionById(result.sessionId);
}

function activateSessionById(sessionId) {
  if (!sessionId) return;
  const info = (state.sessionsCache || []).find((s) => s.sessionId === sessionId);
  const sessionState = String(info?.state || '').toLowerCase();
  if (!info || (sessionState !== 'connected' && sessionState !== 'connecting')) return;
  if (!terminalMap.has(sessionId)) createSessionTerminal(sessionId, info.port);
  state.sessionId = sessionId;
  if (state.activeTab !== 'terminal') {
    setActiveTab('terminal');
  }
  activateSessionTerminal(sessionId);
  refreshActiveSessionItemClass();
  updateFooterStatus();
  updatePortLeds();
}

// ─────────────────────────────────────────────────────────────────────

async function importScriptFromFile(event) {
  const input = event?.target;
  const file = input?.files?.[0];
  if (!file) {
    return;
  }
  try {
    const text = await file.text();
    if (els.scriptLines) {
      els.scriptLines.value = text;
    }
    appendTerminal(`[app] script loaded from file: ${file.name}`);
  } catch (error) {
    appendTerminal(`[app] failed to load script file: ${error.message}`);
  } finally {
    if (input) {
      input.value = '';
    }
  }
}

async function exportTerminalLog() {
  const context = getEffectiveTerminalContext();
  const exportText = Array.isArray(context.ranges) && context.ranges.length > 0
    ? buildLineNumberedRangeText(context.ranges)
    : String(context.text || '');
  const exportedContent = buildConsoleExportContent(exportText, {
    tab: 'output',
    ranges: context.ranges || [],
  });

  const serialName = resolveSerialNameForExport();
  const defaultName = `${sanitizeFileToken(serialName)}-${timeStampForFileCompact()}.log`;

  // Try native save dialog first (Electron), fall back to browser download
  let savePath;
  if (window.probexDesktop?.showSaveDialog) {
    const result = await window.probexDesktop.showSaveDialog({
      title: 'Export Terminal Log',
      defaultPath: defaultName,
      filters: [
        { name: 'Log Files', extensions: ['log'] },
        { name: 'Text Files', extensions: ['txt'] },
        { name: 'All Files', extensions: ['*'] },
      ],
    });
    if (result.canceled || !result.filePath) {
      return; // user cancelled the dialog
    }
    savePath = result.filePath;
  } else {
    // Browser fallback (e.g. loaded outside Electron)
    const rangeSuffix = buildRangeFileSuffix('output', context.ranges || []);
    const fileName = `${sanitizeFileToken(serialName)}${rangeSuffix}-${timeStampForFile()}.log`;
    downloadTextFile(exportedContent, fileName, 'text/plain;charset=utf-8');
    appendTerminal('[app] log exported via browser download.');
    return;
  }

  try {
    const saved = await requestJson('/api/export/log', {
      method: 'POST',
      body: {
        content: exportedContent,
        outputPath: savePath,
        serialPort: serialName,
      },
    });
    if (Array.isArray(context.ranges) && context.ranges.length > 0) {
      appendTerminal(`[app] exported terminal log (${context.ranges.length} range(s)) -> ${saved.outputPath}`);
    } else {
      appendTerminal(`[app] exported terminal log -> ${saved.outputPath}`);
    }
  } catch (error) {
    appendTerminal(`[app] export terminal log failed: ${error.message}`);
    // Fallback to browser download
    const fallbackName = savePath ? String(savePath).split(/[/\\]/).pop() || defaultName : defaultName;
    downloadTextFile(exportedContent, String(fallbackName || defaultName), 'text/plain;charset=utf-8');
    appendTerminal('[app] fallback: log exported via browser download.');
  }
}

async function copyTerminalLog() {
  const context = getEffectiveTerminalContext();
  const text = Array.isArray(context.ranges) && context.ranges.length > 0
    ? buildLineNumberedRangeText(context.ranges)
    : String(context.text || '');

  if (!text) {
    appendTerminal('[app] no terminal content to copy.');
    return;
  }

  try {
    await navigator.clipboard.writeText(text);
    const label = context.ranges?.length
      ? `${context.ranges.length} range(s) copied`
      : 'full terminal log copied';
    appendTerminal(`[app] ${label} to clipboard (${text.length.toLocaleString()} chars).`);
  } catch (err) {
    // Clipboard API might fail — use fallback
    const ta = document.createElement('textarea');
    ta.value = text;
    ta.style.position = 'fixed';
    ta.style.left = '-9999px';
    document.body.appendChild(ta);
    ta.select();
    try {
      document.execCommand('copy');
      appendTerminal(`[app] terminal log copied to clipboard (${text.length.toLocaleString()} chars).`);
    } catch {
      appendTerminal('[app] copy to clipboard failed.');
    }
    document.body.removeChild(ta);
  }
}

async function exportVisibleConsole() {
  const isEvents = state.activeConsoleTab === 'output';
  const tab = isEvents ? 'events' : 'ai';
  const exportText = isEvents ? formatAppEvents(filteredAppEvents()) : state.aiTraceText;
  const exportedContent = buildConsoleExportContent(exportText, { tab });
  const serialName = resolveSerialNameForExport();
  const fileName = `probex-${tab}-${timeStampForFileCompact()}.log`;
  const outputDir = String(els.exportDirInput?.value || '').trim();
  try {
    const saved = await requestJson('/api/export/log', {
      method: 'POST',
      body: {
        content: exportedContent,
        outputDir: outputDir || undefined,
        fileName,
        serialPort: serialName,
      },
    });
    appendTerminal(`[app] exported ${tab} log -> ${saved.outputPath}`);
    await saveProfile();
  } catch (error) {
    appendTerminal(`[app] export ${tab} log failed: ${error.message}`);
    downloadTextFile(exportedContent, `probex-${tab}-${timeStampForFile()}.log`, 'text/plain;charset=utf-8');
    appendTerminal(`[app] fallback export completed via browser download.`);
  }
}

async function exportAiPrompt() {
  setBusy(true, 'Exporting AI prompt');
  const context = getEffectiveTerminalContext();
  try {
    const payload = await requestJson('/api/analysis/build-prompt', {
      method: 'POST',
      body: {
        sessionId: state.sessionId || 'adhoc',
        logText: context.text,
        metadata: {
          port: resolveSerialNameForExport(),
          baudrate: state.serialConfig.baudrate,
          range: context.range || undefined,
          ranges: context.ranges || undefined,
        },
      },
    });
    downloadTextFile(payload.prompt || '', `probex-prompt-${timeStampForFile()}.md`, 'text/markdown;charset=utf-8');
    appendAiTrace(`[ai] prompt exported (${payload.lineCount} lines)`);
  } catch (error) {
    appendTerminal(`[app] export prompt failed: ${error.message}`);
  } finally {
    setBusy(false);
  }
}

// Unreachable since the History/Context block (and with it the drop zone) was
// removed. Kept rather than deleted because app/desktop is not tracked by git,
// so there is nothing to recover it from; the POST it makes is still accepted by
// /api/context/import. If a drop target comes back, this is the handler.
async function importContextsFromDrop(event) {
  const files = Array.from(event?.dataTransfer?.files || []);
  if (!files.length) {
    return;
  }
  const candidates = files.slice(0, 8);
  let importedCount = 0;
  for (const file of candidates) {
    try {
      const text = await file.text();
      await requestJson('/api/context/import', {
        method: 'POST',
        body: {
          kind: inferContextKindByFileName(file.name),
          source: 'desktop-drop',
          path: file.name,
          content: text.slice(0, 512000),
        },
      });
      importedCount += 1;
    } catch (error) {
      appendTerminal(`[app] context import failed (${file.name}): ${error.message}`);
    }
  }
  if (importedCount > 0) {
    appendTerminal(`[app] Imported ${importedCount} context file(s).`);
    await refreshContexts();
  }
}

function inferContextKindByFileName(name) {
  const value = String(name || '').toLowerCase();
  if (value.endsWith('.log')) {
    return 'remote-log';
  }
  if (value.endsWith('.md') || value.endsWith('.txt')) {
    return 'notes';
  }
  return 'file';
}

function scheduleReconnect(reason = 'unknown') {
  const cfg = state.serialConfig;
  if (cfg.autoReconnect === false) {
    return;
  }

  const maxAttempts = Math.max(1, Number(cfg.reconnectMaxAttempts || 5));
  if (state.reconnectAttempt >= maxAttempts) {
    return;
  }

  const config = state.lastSerialConfig || readSerialProfile();
  const targetPort = config.port || '';
  if (!targetPort) {
    return;
  }

  // Don't reconnect if a connected session already exists for this port
  if (Array.isArray(state.sessionsCache)) {
    const hasConnected = state.sessionsCache.some((s) =>
      s.port === targetPort && String(s.state || '').toLowerCase() === 'connected'
    );
    if (hasConnected) return;
  }

  cancelReconnect('reschedule');
  const delayMs = Math.max(250, Number(cfg.reconnectDelayMs || 2200));
  state.reconnectAttempt += 1;
  state.reconnectDueAt = Date.now() + delayMs;

  updateFooterStatus();

  state.reconnectIntervalId = setInterval(() => {
    const remainingMs = Math.max(0, state.reconnectDueAt - Date.now());
    
  }, 250);

  state.reconnectTimerId = setTimeout(() => {
    clearReconnectIntervalOnly();
    if (Date.now() <= state.suppressReconnectUntil) {
      
      return;
    }
    void connectPort({ portOverride: targetPort, fromReconnect: true });
  }, delayMs);
}

function cancelReconnect(reason = 'canceled') {
  if (state.reconnectTimerId) {
    clearTimeout(state.reconnectTimerId);
    state.reconnectTimerId = null;
  }
  clearReconnectIntervalOnly();
  state.reconnectDueAt = 0;
  
  if (reason !== 'connecting' && !state.sessionId) {
    updateFooterStatus();
  }
}

function clearReconnectIntervalOnly() {
  if (state.reconnectIntervalId) {
    clearInterval(state.reconnectIntervalId);
    state.reconnectIntervalId = null;
  }
}

function suppressReconnectFor(ms) {
  state.suppressReconnectUntil = Date.now() + Math.max(0, Number(ms || 0));
}

function downloadTextFile(content, filename, mimeType = 'text/plain;charset=utf-8') {
  const blob = new Blob([String(content || '')], { type: mimeType });
  const url = URL.createObjectURL(blob);
  const link = document.createElement('a');
  link.href = url;
  link.download = filename;
  link.style.display = 'none';
  document.body.appendChild(link);
  link.click();
  document.body.removeChild(link);
  URL.revokeObjectURL(url);
}

function timeStampForFile() {
  return new Date().toISOString().replace(/[:.]/g, '-');
}

function timeStampForFileCompact() {
  const now = new Date();
  const year = now.getFullYear();
  const month = String(now.getMonth() + 1).padStart(2, '0');
  const day = String(now.getDate()).padStart(2, '0');
  const hour = String(now.getHours()).padStart(2, '0');
  const minute = String(now.getMinutes()).padStart(2, '0');
  const second = String(now.getSeconds()).padStart(2, '0');
  return `${year}${month}${day}-${hour}${minute}${second}`;
}

function resolveSerialNameForExport() {
  if (state.sessionId && Array.isArray(state.sessionsCache)) {
    const session = state.sessionsCache.find((item) => item.sessionId === state.sessionId);
    if (session?.port) {
      return String(session.port);
    }
  }
  return 'serial';
}

function sanitizeFileToken(value) {
  const source = String(value || '');
  const candidate = source.split('/').filter(Boolean).pop() || source;
  return candidate
    .replace(/[^a-zA-Z0-9._-]/g, '-')
    .replace(/-+/g, '-')
    .replace(/^[-_.]+|[-_.]+$/g, '') || 'serial';
}

// ── Quick Commands (redesigned) ───────────────────────────────────────

const QC_CATEGORIES = {
  at: { label: 'AT Commands', icon: 'radio', builtin: true },
  linux: { label: 'Linux Commands', icon: 'console', builtin: true },
  custom: { label: 'Custom', icon: 'pencil', builtin: false },
};

const QC_BUILTIN_COMMANDS = [
  // AT commands
  { id: 'at_cgmi', name: 'AT+CGMI', category: 'at', command: 'AT+CGMI', description: 'Request manufacturer identification', tags: ['device', 'info'] },
  { id: 'at_cgmm', name: 'AT+CGMM', category: 'at', command: 'AT+CGMM', description: 'Request model identification', tags: ['device', 'info'] },
  { id: 'at_cgmr', name: 'AT+CGMR', category: 'at', command: 'AT+CGMR', description: 'Request revision identification', tags: ['device', 'info'] },
  { id: 'at_cimi', name: 'AT+CIMI', category: 'at', command: 'AT+CIMI', description: 'Request IMSI', tags: ['device', 'sim'] },
  { id: 'at_csq', name: 'AT+CSQ', category: 'at', command: 'AT+CSQ', description: 'Signal quality report', tags: ['network', 'signal'] },
  { id: 'at_creg', name: 'AT+CREG?', category: 'at', command: 'AT+CREG?', description: 'Network registration status', tags: ['network', 'status'] },
  { id: 'at_cgreg', name: 'AT+CGREG?', category: 'at', command: 'AT+CGREG?', description: 'GPRS registration status', tags: ['network', 'data'] },
  { id: 'at_cops', name: 'AT+COPS?', category: 'at', command: 'AT+COPS?', description: 'Operator selection', tags: ['network', 'operator'] },
  { id: 'at_cpin', name: 'AT+CPIN?', category: 'at', command: 'AT+CPIN?', description: 'PIN status', tags: ['sim', 'security'] },
  { id: 'at_cmgf', name: 'AT+CMGF=1', category: 'at', command: 'AT+CMGF=1', description: 'Set SMS text mode', tags: ['sms'] },
  { id: 'at_cmgs', name: 'AT+CMGS', category: 'at', command: 'AT+CMGS="{number}"', description: 'Send SMS (follow with text + Ctrl+Z)', tags: ['sms'] },
  { id: 'at_cmgl', name: 'AT+CMGL="ALL"', category: 'at', command: 'AT+CMGL="ALL"', description: 'List all SMS messages', tags: ['sms'] },
  { id: 'at_clcc', name: 'AT+CLCC', category: 'at', command: 'AT+CLCC', description: 'List current calls', tags: ['voice', 'call'] },
  { id: 'at_at', name: 'AT', category: 'at', command: 'AT', description: 'Basic attention — check modem is alive', tags: ['basic'] },
  { id: 'at_ati', name: 'ATI', category: 'at', command: 'ATI', description: 'Request product information', tags: ['device', 'info'] },
  { id: 'at_gmr', name: 'AT+GMR', category: 'at', command: 'AT+GMR', description: 'Request TA firmware version', tags: ['device', 'firmware'] },
  { id: 'at_cfun', name: 'AT+CFUN=1,1', category: 'at', command: 'AT+CFUN=1,1', description: 'Full functionality + reset', tags: ['power', 'reset'] },
  { id: 'at_cbc', name: 'AT+CBC', category: 'at', command: 'AT+CBC', description: 'Battery charge status', tags: ['power'] },
  { id: 'at_cclk', name: 'AT+CCLK?', category: 'at', command: 'AT+CCLK?', description: 'Real-time clock', tags: ['time'] },
  { id: 'at_cnmi', name: 'AT+CNMI=2,1,0,0,0', category: 'at', command: 'AT+CNMI=2,1,0,0,0', description: 'New message indication to TE', tags: ['sms'] },

  // Linux commands
  { id: 'linux_ls', name: 'ls -la', category: 'linux', command: 'ls -la', description: 'List directory contents with details', tags: ['files', 'system'] },
  { id: 'linux_lsblk', name: 'lsblk', category: 'linux', command: 'lsblk', description: 'List block devices', tags: ['storage', 'hardware'] },
  { id: 'linux_ps', name: 'ps aux', category: 'linux', command: 'ps aux', description: 'List all running processes', tags: ['process', 'system'] },
  { id: 'linux_top', name: 'top -n 1', category: 'linux', command: 'top -n 1', description: 'Snapshot of system processes', tags: ['process', 'system'] },
  { id: 'linux_ifconfig', name: 'ifconfig', category: 'linux', command: 'ifconfig', description: 'Network interface configuration', tags: ['network'] },
  { id: 'linux_ip_addr', name: 'ip addr', category: 'linux', command: 'ip addr', description: 'Show IP addresses', tags: ['network'] },
  { id: 'linux_ping', name: 'ping -c 4 {host}', category: 'linux', command: 'ping -c 4 {host}', description: 'Ping a host 4 times', tags: ['network', 'diagnostic'] },
  { id: 'linux_cat', name: 'cat {file}', category: 'linux', command: 'cat {file}', description: 'Print file contents', tags: ['files'] },
  { id: 'linux_grep', name: 'grep -i "{pattern}" {file}', category: 'linux', command: 'grep -i "{pattern}" {file}', description: 'Search file for pattern', tags: ['files', 'search'] },
  { id: 'linux_dmesg', name: 'dmesg | tail -50', category: 'linux', command: 'dmesg | tail -50', description: 'Last 50 kernel messages', tags: ['kernel', 'diagnostic'] },
  { id: 'linux_logread', name: 'logread | tail -50', category: 'linux', command: 'logread | tail -50', description: 'Last 50 system log lines (OpenWrt)', tags: ['kernel', 'diagnostic'] },
  { id: 'linux_free', name: 'free -m', category: 'linux', command: 'free -m', description: 'Memory usage in MB', tags: ['memory', 'system'] },
  { id: 'linux_df', name: 'df -h', category: 'linux', command: 'df -h', description: 'Disk usage', tags: ['storage'] },
  { id: 'linux_mount', name: 'mount', category: 'linux', command: 'mount', description: 'Show mounted filesystems', tags: ['storage'] },
  { id: 'linux_uname', name: 'uname -a', category: 'linux', command: 'uname -a', description: 'Kernel and system info', tags: ['system', 'info'] },
  { id: 'linux_uptime', name: 'uptime', category: 'linux', command: 'uptime', description: 'System uptime and load average', tags: ['system'] },
  { id: 'linux_netstat', name: 'netstat -tlnp', category: 'linux', command: 'netstat -tlnp', description: 'Listening TCP ports', tags: ['network'] },
  { id: 'linux_iptables', name: 'iptables -L -n', category: 'linux', command: 'iptables -L -n', description: 'Firewall rules', tags: ['network', 'security'] },
];

const QC_RECENT_MAX = 5;

function qcAllCommands() {
  const userCmds = (state.profile.quickCommands || []).map((cmd) => {
    // Upgrade legacy string commands
    if (typeof cmd === 'string') return qcLegacyUpgrade(cmd);
    return cmd;
  });
  // Merge builtins — user commands with same id override builtins
  const userIds = new Set(userCmds.map((c) => c.id));
  const builtins = QC_BUILTIN_COMMANDS.filter((b) => !userIds.has(b.id));
  return [...builtins, ...userCmds];
}

function qcLegacyUpgrade(cmdStr) {
  const id = 'cmd_' + Math.random().toString(36).slice(2, 8);
  const isAt = /^AT/i.test(cmdStr);
  return { id, name: cmdStr, category: isAt ? 'at' : 'custom', command: cmdStr, description: '', params: [], tags: [], favorite: false, lastUsed: null };
}

function qcFilteredCommands(filterText) {
  const all = qcAllCommands();
  if (!filterText) return all;
  const q = filterText.toLowerCase();
  return all.filter((c) =>
    (c.name || '').toLowerCase().includes(q) ||
    (c.command || '').toLowerCase().includes(q) ||
    (c.description || '').toLowerCase().includes(q) ||
    (c.tags || []).some((t) => t.toLowerCase().includes(q))
  );
}

function qcGroupByCategory(cmds) {
  const groups = { at: [], linux: [], custom: [] };
  for (const cmd of cmds) {
    const cat = cmd.category || 'custom';
    (groups[cat] || (groups.custom)).push(cmd);
  }
  return groups;
}

function qcSortedGroup(cmds) {
  return cmds.sort((a, b) => {
    // Favorites first
    if ((a.favorite || a._qfav) && !(b.favorite || b._qfav)) return -1;
    if (!(a.favorite || a._qfav) && (b.favorite || b._qfav)) return 1;
    return (a.name || '').localeCompare(b.name || '');
  });
}

// Migrate legacy profile.quickCommands from strings to objects
function qcMigrateProfile() {
  if (!Array.isArray(state.profile.quickCommands)) {
    state.profile.quickCommands = [];
    return;
  }
  const migrated = [];
  let changed = false;
  for (const item of state.profile.quickCommands) {
    if (typeof item === 'string') {
      migrated.push(qcLegacyUpgrade(item));
      changed = true;
    } else {
      migrated.push(item);
    }
  }
  if (changed) {
    state.profile.quickCommands = migrated;
    saveProfile().catch(() => {});
  }
}

function renderQuickCommands() {
  if (!els.quickCommandList) return;

  const filterText = (els.qcSearch?.value || '').trim();
  const filtered = qcFilteredCommands(filterText);
  const groups = qcGroupByCategory(filtered);

  // Build favorites section from user commands
  const userCmds = (state.profile.quickCommands || []).filter((c) => typeof c !== 'string' && c.favorite);

  // Build recent from lastUsed
  const recent = (state.profile.quickCommands || [])
    .filter((c) => typeof c !== 'string' && c.lastUsed)
    .sort((a, b) => (b.lastUsed || '').localeCompare(a.lastUsed || ''))
    .slice(0, QC_RECENT_MAX);

  let html = '';

  // Favorites section
  if (userCmds.length && !filterText) {
    html += '<div class="qc-favorites"><div class="qc-fav-head">' + iconMarkup('star-fill') + 'Favorites</div>';
    for (const cmd of userCmds) {
      html += qcItemHtml(cmd);
    }
    html += '</div>';
  }

  // Recent section
  if (recent.length && !filterText) {
    html += '<div class="qc-favorites"><div class="qc-fav-head">' + iconMarkup('clock') + 'Recent</div>';
    for (const cmd of recent) {
      html += qcItemHtml(cmd);
    }
    html += '</div>';
  }

  // Category sections
  const catOrder = filterText ? Object.keys(groups).filter((k) => groups[k].length) : ['at', 'linux', 'custom'];
  for (const cat of catOrder) {
    const cmds = groups[cat];
    if (!cmds || !cmds.length) continue;
    const sorted = qcSortedGroup(cmds);
    const info = QC_CATEGORIES[cat] || QC_CATEGORIES.custom;
    html += `<div class="qc-category" data-qc-cat="${cat}">`;
    html += `<div class="qc-cat-head" data-qc-toggle="${cat}"><span class="qc-cat-arrow">${iconMarkup('chevron-down')}</span>${iconMarkup(info.icon)} ${info.label} <span class="qc-cat-count">(${sorted.length})</span></div>`;
    html += '<div class="qc-cat-body">';
    for (const cmd of sorted) {
      html += qcItemHtml(cmd);
    }
    html += `<button class="qc-cat-add-btn" data-qc-add-cat="${cat}">+ Add</button>`;
    html += '</div></div>';
  }

  if (!filterText && !userCmds.length && !recent.length && !groups.at.length && !groups.linux.length && !groups.custom.length) {
    html = '<div class="empty-note">No commands. Add custom commands or use the built-in library.</div>';
  } else if (filterText && !Object.values(groups).some((g) => g.length)) {
    html = '<div class="empty-note">No commands match filter.</div>';
  }

  els.quickCommandList.innerHTML = html;

  // Bind events
  els.quickCommandList.querySelectorAll('.qc-cat-head').forEach((head) => {
    head.addEventListener('click', () => {
      const cat = head.dataset.qcToggle;
      const section = head.closest('.qc-category');
      if (section) section.classList.toggle('collapsed');
    });
  });

  els.quickCommandList.querySelectorAll('.qc-item').forEach((item) => {
    item.addEventListener('click', (e) => {
      const cmdId = item.dataset.qcId;
      if (cmdId) qcExecuteCommand(cmdId);
    });
    item.addEventListener('contextmenu', (e) => {
      e.preventDefault();
      e.stopPropagation();
      const cmdId = item.dataset.qcId;
      if (cmdId) showQcContextMenu(e.clientX, e.clientY, cmdId);
    });
  });

  // Per-category Add buttons
  els.quickCommandList.querySelectorAll('.qc-cat-add-btn').forEach((btn) => {
    btn.addEventListener('click', (e) => {
      e.stopPropagation();
      const cat = btn.dataset.qcAddCat || 'custom';
      openQcEditor(null, cat);
    });
  });
}

function qcItemHtml(cmd) {
  const isFav = !!(cmd.favorite || cmd._qfav);
  const hint = cmd.description || (cmd.tags || []).slice(0, 2).join(', ');
  return `
    <div class="qc-item${isFav ? ' qc-fav-item' : ''}" data-qc-id="${escapeHtml(cmd.id)}" title="${escapeHtml(cmd.description || cmd.command)}">
      <span class="qc-star${isFav ? '' : ' dim'}">${iconMarkup(isFav ? 'star-fill' : 'star')}</span>
      <span class="qc-cmd-name">${escapeHtml(cmd.name || cmd.command)}</span>
      <span class="qc-cmd-hint">${escapeHtml(hint)}</span>
    </div>`;
}

function qcFindCommand(cmdId) {
  // Check builtins first
  const builtin = QC_BUILTIN_COMMANDS.find((c) => c.id === cmdId);
  if (builtin) return { ...builtin, _qfav: false };

  // Check user commands
  const userCmds = state.profile.quickCommands || [];
  const user = userCmds.find((c) => typeof c !== 'string' && c.id === cmdId);
  if (user) return user;

  return null;
}

async function qcExecuteCommand(cmdId) {
  const cmd = qcFindCommand(cmdId);
  if (!cmd) return;

  const commandStr = cmd.command || cmd.name || '';

  // Check for parameters {param}
  const paramMatches = commandStr.match(/\{(\w+)\}/g);
  if (paramMatches && paramMatches.length > 0) {
    qcOpenParamModal(cmd);
    return;
  }

  // Update lastUsed
  qcMarkUsed(cmdId, cmd);

  // Send directly
  if (els.terminalInput) {
    els.terminalInput.value = commandStr;
  }
  await sendCommand();
  renderQuickCommands();
}

function qcMarkUsed(cmdId, cmd) {
  if (cmd._qfav !== undefined) {
    // Builtin — track via state.profile.quickCommands
    const idx = (state.profile.quickCommands || []).findIndex((c) => typeof c !== 'string' && c.id === cmdId);
    if (idx >= 0) {
      state.profile.quickCommands[idx].lastUsed = new Date().toISOString();
    } else {
      // Create a shadow user entry for tracking
      state.profile.quickCommands.push({ ...cmd, lastUsed: new Date().toISOString() });
    }
  } else {
    cmd.lastUsed = new Date().toISOString();
  }
  saveProfile().catch(() => {});
}

// ── Parameter modal ──────────────────────────────────────────────────

let qcParamCmd = null;

function qcOpenParamModal(cmd) {
  qcParamCmd = cmd;
  const modal = document.getElementById('qc-param-modal');
  const title = document.getElementById('qc-param-title');
  const fields = document.getElementById('qc-param-fields');
  if (!modal || !title || !fields) return;

  title.textContent = cmd.name || cmd.command;
  const commandStr = cmd.command || cmd.name || '';
  const paramMatches = commandStr.match(/\{(\w+)\}/g) || [];

  fields.innerHTML = paramMatches.map((p, i) => {
    const pName = p.replace(/[{}]/g, '');
    const label = pName.replace(/_/g, ' ').replace(/\b\w/g, (c) => c.toUpperCase());
    return `
      <label class="sms-field">
        <span>${escapeHtml(label)}</span>
        <input class="compact-input qc-param-input" data-param="${escapeHtml(p)}" type="text" placeholder="${escapeHtml(pName)}">
      </label>`;
  }).join('');

  modal.classList.remove('hidden');

  document.getElementById('qc-param-close')?.addEventListener('click', qcCloseParamModal, { once: true });
  document.getElementById('qc-param-cancel')?.addEventListener('click', qcCloseParamModal, { once: true });
  document.getElementById('qc-param-send')?.addEventListener('click', qcSendParamCommand, { once: true });
  modal.addEventListener('click', (e) => { if (e.target === modal) qcCloseParamModal(); }, { once: true });
}

function qcCloseParamModal() {
  document.getElementById('qc-param-modal')?.classList.add('hidden');
  qcParamCmd = null;
}

async function qcSendParamCommand() {
  if (!qcParamCmd) return;
  let commandStr = qcParamCmd.command || qcParamCmd.name || '';
  document.querySelectorAll('.qc-param-input').forEach((input) => {
    const param = input.dataset.param;
    const value = input.value || '';
    commandStr = commandStr.replace(param, value);
  });

  qcMarkUsed(qcParamCmd.id, qcParamCmd);

  if (els.terminalInput) {
    els.terminalInput.value = commandStr;
  }
  await sendCommand();
  qcCloseParamModal();
  renderQuickCommands();
}

// ── Context menu ─────────────────────────────────────────────────────

let qcContextCmdId = null;

function showQcContextMenu(x, y, cmdId) {
  qcContextCmdId = cmdId;
  const menu = document.getElementById('qc-context-menu');
  if (!menu) return;

  const cmd = qcFindCommand(cmdId);
  const isFav = cmd ? !!(cmd.favorite) : false;
  const isBuiltin = cmd ? (cmd._qfav !== undefined) : false;

  menu.querySelectorAll('[data-qc-action]').forEach((btn) => {
    const action = btn.dataset.qcAction;
    if (action === 'favorite') btn.innerHTML = iconMarkup(isFav ? 'star' : 'star-fill') + (isFav ? 'Unfavorite' : 'Favorite');
    if (action === 'edit' || action === 'delete') btn.style.display = isBuiltin ? 'none' : '';
  });

  menu.classList.remove('hidden');
  menu.style.left = Math.min(x, window.innerWidth - 170) + 'px';
  menu.style.top = Math.min(y, window.innerHeight - 200) + 'px';

  menu.querySelectorAll('[data-qc-action]').forEach((btn) => {
    btn.onclick = (e) => {
      e.stopPropagation();
      const action = btn.dataset.qcAction;
      if (action === 'send') qcExecuteCommand(cmdId);
      else if (action === 'favorite') qcToggleFavorite(cmdId);
      else if (action === 'copy') qcCopyCommand(cmdId);
      else if (action === 'edit') openQcEditor(cmdId);
      else if (action === 'delete') qcDeleteCommand(cmdId);
      hideQcContextMenu();
    };
  });
}

function hideQcContextMenu() {
  document.getElementById('qc-context-menu')?.classList.add('hidden');
  qcContextCmdId = null;
}

async function qcToggleFavorite(cmdId) {
  const cmd = qcFindCommand(cmdId);
  if (!cmd) return;

  if (cmd._qfav !== undefined) {
    // Builtin — add to user commands
    const existing = (state.profile.quickCommands || []).find((c) => typeof c !== 'string' && c.id === cmdId);
    if (existing) {
      existing.favorite = !existing.favorite;
    } else {
      state.profile.quickCommands.push({ ...cmd, favorite: true, lastUsed: null });
    }
  } else {
    cmd.favorite = !cmd.favorite;
  }
  renderQuickCommands();
  await saveProfile();
}

function qcCopyCommand(cmdId) {
  const cmd = qcFindCommand(cmdId);
  if (!cmd) return;
  const text = cmd.command || cmd.name || '';
  if (navigator.clipboard?.writeText) {
    navigator.clipboard.writeText(text).catch(() => {});
  }
}

// ── Management modal ─────────────────────────────────────────────────

let qcManageEditId = null;

function initQcManageModal() {
  document.getElementById('qc-manage-close')?.addEventListener('click', closeQcManageModal);
  document.getElementById('qc-manage-add')?.addEventListener('click', () => openQcEditor(null));
  document.getElementById('qc-manage-import')?.addEventListener('click', () => {
    document.getElementById('qc-manage-import-file')?.click();
  });
  document.getElementById('qc-manage-export')?.addEventListener('click', qcExportCommands);

  const fileInput = document.getElementById('qc-manage-import-file');
  if (fileInput) {
    fileInput.addEventListener('change', (e) => {
      const file = e.target?.files?.[0];
      if (!file) return;
      const reader = new FileReader();
      reader.onload = () => {
        try {
          const imported = JSON.parse(reader.result);
          qcImportCommands(imported);
        } catch (err) {
          appendTerminal(`[app] Quick command import failed: ${err.message}`);
        }
      };
      reader.readAsText(file);
      fileInput.value = ''; // allow re-import of same file
    });
  }

  // Edit form buttons — bind once
  document.getElementById('qc-edit-save')?.addEventListener('click', qcSaveEdit);
  document.getElementById('qc-edit-cancel')?.addEventListener('click', () => {
    document.getElementById('qc-manage-form')?.classList.add('hidden');
    qcManageEditId = null;
  });

  const modal = document.getElementById('qc-manage-modal');
  if (modal) {
    modal.addEventListener('click', (e) => {
      if (e.target === modal) closeQcManageModal();
    });
  }
}

function openQcManageModal() {
  const modal = document.getElementById('qc-manage-modal');
  if (!modal) return;
  modal.classList.remove('hidden');
  qcManageEditId = null;
  document.getElementById('qc-manage-form')?.classList.add('hidden');
  qcRenderManageList();
}

function closeQcManageModal() {
  document.getElementById('qc-manage-modal')?.classList.add('hidden');
  qcManageEditId = null;
}

function qcRenderManageList() {
  const list = document.getElementById('qc-manage-list');
  if (!list) return;

  const userCmds = (state.profile.quickCommands || []).filter((c) => typeof c !== 'string');
  if (!userCmds.length) {
    list.innerHTML = '<div class="empty-note">No custom commands. Click "+ Add Command" to create one.</div>';
    return;
  }

  list.innerHTML = userCmds.map((cmd) => `
    <div class="qc-manage-item">
      <div class="qc-manage-item-info">
        <span class="qc-manage-item-name">${escapeHtml(cmd.name || cmd.command)}${cmd.favorite ? ' ' + iconMarkup('star-fill') : ''}</span>
        <span class="qc-manage-item-meta">
          <span>${escapeHtml(cmd.category || 'custom')}</span>
          ${cmd.lastUsed ? `<span>Last: ${escapeHtml(cmd.lastUsed.slice(0, 10))}</span>` : ''}
        </span>
      </div>
      <div class="qc-manage-item-actions">
        <button class="icon-btn qc-mgr-edit" data-qc-edit="${escapeHtml(cmd.id)}" title="Edit">${iconMarkup('pencil')}</button>
        <button class="icon-btn qc-mgr-del" data-qc-del="${escapeHtml(cmd.id)}" title="Delete">${iconMarkup('trash')}</button>
      </div>
    </div>
  `).join('');

  list.querySelectorAll('[data-qc-edit]').forEach((btn) => {
    btn.addEventListener('click', () => openQcEditor(btn.dataset.qcEdit));
  });
  list.querySelectorAll('[data-qc-del]').forEach((btn) => {
    btn.addEventListener('click', () => qcDeleteCommand(btn.dataset.qcDel));
  });
}

function openQcEditor(cmdId, defaultCategory) {
  qcManageEditId = cmdId;
  const form = document.getElementById('qc-manage-form');
  const modal = document.getElementById('qc-manage-modal');
  if (!form) return;
  // Open the manage modal so the editor is visible
  if (modal) modal.classList.remove('hidden');

  let cmd = null;
  if (cmdId) {
    cmd = (state.profile.quickCommands || []).find((c) => typeof c !== 'string' && c.id === cmdId);
  }

  document.getElementById('qc-edit-name').value = cmd ? (cmd.name || '') : '';
  document.getElementById('qc-edit-category').value = cmd ? (cmd.category || 'custom') : (defaultCategory || 'custom');
  document.getElementById('qc-edit-command').value = cmd ? (cmd.command || '') : '';
  document.getElementById('qc-edit-desc').value = cmd ? (cmd.description || '') : '';
  document.getElementById('qc-edit-tags').value = cmd ? ((cmd.tags || []).join(', ')) : '';
  document.getElementById('qc-edit-favorite').checked = cmd ? !!cmd.favorite : false;
  qcSetEditError('');

  form.classList.remove('hidden');
  form.scrollIntoView?.({ block: 'nearest' });
  const focusTarget = document.getElementById(cmdId ? 'qc-edit-name' : 'qc-edit-command');
  focusTarget?.focus?.({ preventScroll: true });
}

function qcSetEditError(message) {
  const error = document.getElementById('qc-edit-error');
  if (!error) return;
  error.textContent = message;
  error.hidden = !message;
}

async function qcSaveEdit() {
  qcSetEditError('');
  const data = {
    name: (document.getElementById('qc-edit-name')?.value || '').trim(),
    category: document.getElementById('qc-edit-category')?.value || 'custom',
    command: (document.getElementById('qc-edit-command')?.value || '').trim(),
    description: (document.getElementById('qc-edit-desc')?.value || '').trim(),
    tags: (document.getElementById('qc-edit-tags')?.value || '').split(',').map((t) => t.trim()).filter(Boolean),
    favorite: document.getElementById('qc-edit-favorite')?.checked || false,
  };

  if (!data.command) {
    qcSetEditError('Command is required.');
    document.getElementById('qc-edit-command')?.focus?.();
    return false;
  }
  // The display name is cosmetic. A command with no explicit name is still a
  // valid quick command and uses its command text in the list.
  data.name = data.name || data.command;

  const previous = Array.isArray(state.profile.quickCommands) ? state.profile.quickCommands : [];
  const cmds = previous.filter((c) => typeof c !== 'string');

  if (qcManageEditId) {
    const idx = cmds.findIndex((c) => c.id === qcManageEditId);
    if (idx >= 0) {
      cmds[idx] = { ...cmds[idx], ...data };
    }
  } else {
    const id = 'cmd_' + Date.now().toString(36) + '_' + Math.random().toString(36).slice(2, 6);
    cmds.push({ id, ...data, lastUsed: null });
  }

  state.profile.quickCommands = cmds;
  renderQuickCommands();
  qcRenderManageList();

  const saveButton = document.getElementById('qc-edit-save');
  if (saveButton) saveButton.disabled = true;
  const saved = await saveProfile();
  if (saveButton) saveButton.disabled = false;
  if (!saved) {
    state.profile.quickCommands = previous;
    renderQuickCommands();
    qcRenderManageList();
    qcSetEditError('Could not save quick command.');
    return false;
  }

  document.getElementById('qc-manage-form')?.classList.add('hidden');
  qcManageEditId = null;
  return true;
}

async function qcDeleteCommand(cmdId) {
  state.profile.quickCommands = (state.profile.quickCommands || []).filter(
    (c) => typeof c === 'string' || c.id !== cmdId
  );
  renderQuickCommands();
  qcRenderManageList();
  await saveProfile();
}

function qcExportCommands() {
  const userCmds = (state.profile.quickCommands || []).filter((c) => typeof c !== 'string');
  const json = JSON.stringify(userCmds, null, 2);
  const blob = new Blob([json], { type: 'application/json' });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = 'probex-quick-commands.json';
  document.body.appendChild(a);
  a.click();
  document.body.removeChild(a);
  URL.revokeObjectURL(url);
  appendTerminal(`[app] Exported ${userCmds.length} quick commands.`);
}

function qcImportCommands(imported) {
  const arr = Array.isArray(imported) ? imported : [imported];
  const existing = (state.profile.quickCommands || []).filter((c) => typeof c !== 'string');
  const existingIds = new Set(existing.map((c) => c.id));
  let added = 0, updated = 0;
  for (const item of arr) {
    if (!item.id || !item.command) continue;
    if (existingIds.has(item.id)) {
      const idx = existing.findIndex((c) => c.id === item.id);
      if (idx >= 0) { existing[idx] = { ...existing[idx], ...item }; updated++; }
    } else {
      existing.push(item);
      existingIds.add(item.id);
      added++;
    }
  }
  state.profile.quickCommands = existing;
  saveProfile().catch(() => {});
  renderQuickCommands();
  qcRenderManageList();
  appendTerminal(`[app] Imported ${added} new, ${updated} updated quick commands.`);
}

function connectSocket() {
  const socket = new WebSocket(wsUrl);
  socket.addEventListener('open', () => {
    appendTerminal('[app] realtime channel connected.');
  });
  socket.addEventListener('close', () => {
    appendTerminal('[app] realtime channel closed; retrying...');
    setTimeout(connectSocket, 1500);
  });
  socket.addEventListener('message', (event) => {
    let payload;
    try {
      payload = typeof event.data === 'string' ? JSON.parse(event.data) : event.data;
    } catch {
      return;
    }
    if (!payload || typeof payload !== 'object') return;
    handleSocketMessage(payload);
  });
}

async function handleSocketMessage(payload) {
  if (typeof payload.type === 'string' && payload.type.startsWith('agent.')) {
    handleAgentEvent(payload);
    return;
  }
  if (payload.type === 'ssh.ready' && payload.session?.sessionId) {
    const session = payload.session;
    const cached = (state.sessionsCache || []).find((item) => item.sessionId === session.sessionId);
    if (cached) Object.assign(cached, session);
    else state.sessionsCache.push(session);
    updateFooterStatus();
    await refreshExplorerForSshSession(session);
    return;
  }
  if (payload.type === 'serial.data' && (payload.data || payload.bytes)) {
    // An idle main panel adopts whichever session speaks first, which is how it
    // learns about a session it never saw created.
    if (!state.sessionId && payload.sessionId) {
      state.sessionId = String(payload.sessionId);
    }
    const targetSessionId = payload.sessionId || state.sessionId || '';
    if (payload.gap > 0) {
      // The display channel dropped chunks to keep the core reading; the raw
      // capture on disk is complete. Say so instead of silently skipping.
      enqueueTerminalData(targetSessionId, `\r\n\x1b[33m[probeX] 显示不完整：界面跳过了 ${payload.gap} 段数据（磁盘 capture 完整）\x1b[0m\r\n`, { timestamps: false });
    }
    const decoded = payload.bytes
      ? decodeSessionBytes(targetSessionId, payload.bytes)
      : decodeBase64Utf8(payload.data);
    enqueueTerminalData(targetSessionId, decoded);
    return;
  }
  if (payload.type === 'recording.state') {
    rememberRecordingResult(payload);
    void loadRecordings();
    return;
  }
  if (payload.type === 'recording.error') {
    appendTerminal(`[app] Capture error: ${payload.message || 'unknown'}`);
    return;
  }
  if (payload.type === 'session.state') {
    if (payload.state === 'closed') {
      state.explorer.pathBySession.delete(payload.sessionId);
      state.explorer.shownSessions.delete(payload.sessionId);
    }
    recordAppEvent(`[app] Session ${String(payload.state || 'unknown')}.`, String(payload.sessionId || ''));
    // Immediately patch the matching session in cache so badge updates instantly.
    var sid = payload.sessionId;
    var cached = (state.sessionsCache || []).find(function(s) { return s.sessionId === sid; });
    if (cached) {
      cached.state = payload.state;
      if (payload.code !== undefined) { cached.exitCode = payload.code; }
      if (payload.message) { cached.lastError = payload.message; }
      // Auto-switch to explorer sidebar when SSH session connects
      if (payload.state === 'connected') {
        if (cached.type === 'ssh') {
          void refreshExplorerForSshSession(cached);
        } else if (!cached.type) {
          // Stub entry without type — refresh now to determine if this is an SSH session
          await refreshSessionsImmediate();
          var refreshed = (state.sessionsCache || []).find(function(s) { return s.sessionId === sid; });
          if (refreshed && refreshed.type === 'ssh') {
            void refreshExplorerForSshSession(refreshed);
          }
        }
      }
    } else if (sid) {
      // Not yet in cache — add a stub so the badge has something to show.
      state.sessionsCache.push({ sessionId: sid, state: payload.state, port: '', lastError: payload.message || '' });
      // If connected event arrived before any prior state, refresh to determine session type
      if (payload.state === 'connected') {
        await refreshSessionsImmediate();
        var refreshed2 = (state.sessionsCache || []).find(function(s) { return s.sessionId === sid; });
        if (refreshed2 && refreshed2.type === 'ssh') {
          void refreshExplorerForSshSession(refreshed2);
        }
      }
    }
    void syncExplorerWithActiveSession();
    if ((payload.state === 'failed' || payload.state === 'disconnected' || payload.state === 'closed')
      && payload.sessionId === state.sessionId
      && Date.now() > state.suppressReconnectUntil) {
      state.sessionId = '';
      // The monitored port went away — a yanked cable, a device that reset, a
      // failure. Nothing is arriving from it any more, so tracking has to stop
      // rather than sit at "Active" against a stream that no longer exists. The
      // hits captured so far survive and stay jumpable: this path keeps the
      // terminal buffer, and the auto-reconnect below may bring the link back.
      logMonitorStopForSession(`session ${payload.state}`);
      autoReplyStopForSession(`session ${payload.state}`);
      scheduleReconnect(`session ${payload.state}`);
    }
    // Debounce: WebSocket can fire multiple state messages rapidly during
    // connect/disconnect/delete. Coalesce them into a single refresh.
    refreshSessionsDebounced();
    updateFooterStatus();
    if (!state.aiPanelCollapsed) {
      // An attachment is only valid while its session is connected; the server
      // detaches it on close, and this keeps the panel from promising access
      // to a port that just went away.
      renderMcpAttachSession();
      void loadMcpAttachments();
    }
    return;
  }
  if (payload.type === 'context.received') {
    // No sidebar block shows these any more; the summary card is the whole
    // acknowledgement, and the refresh keeps openInAnalysis's ids current.
    updateSummary('Bridge', 'Context received', payload.path || payload.contextId);
    void refreshContexts();
    return;
  }
  if (payload.type === 'analysis.focus' && payload.analysisId) {
    updateSummary('Analysis', payload.analysisId, `${payload.contextIds?.length || 0} contexts`);
    appendAiTrace(`[ai] focus ${payload.analysisId} (${payload.contextIds?.length || 0} contexts)`);
    // The bridge asked the app to show this analysis; leaving the panel shut
    // would acknowledge the push somewhere the user cannot see it.
    openAnalysisDock('ai');
    return;
  }
  if (payload.type === 'session.stderr' && payload.message) {
    // A bridge that fails to open a port reports here, asynchronously, long
    // after the connect call returned 200.
    appendTerminal(`[stderr] ${payload.message.trim()}`);
  }
  if (payload.type === 'highlightRules' && Array.isArray(payload.rules)) {
    loadHighlightRules(payload.rules);
    appendTerminal(`[app] highlight rules reloaded (${payload.rules.length} rules)`);
  }
  if (payload.type === 'failure.detected' && payload.pattern) {
    var p = payload.pattern;
    appendAiTrace('[event] ' + (p.name || 'Unknown') + (p.lineNumber ? ' at line ' + p.lineNumber : '') + ': ' + (p.line || ''));
  }
}

function formatSerialTimestamp(at) {
  const date = new Date(at);
  const pad = (value, width = 2) => String(value).padStart(width, '0');
  return `[${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} `
    + `${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}.${pad(date.getMilliseconds(), 3)}] `;
}

function formatSerialTimestampChunk(sessionId, text, receivedAt, enabled, onTimestamp = null) {
  let stream = serialTimestampStates.get(sessionId);
  if (!stream) {
    stream = { lineStart: true, linePrefix: '', escape: '' };
    serialTimestampStates.set(sessionId, stream);
  }
  const value = String(text || '');
  if (!enabled && !stream.escape && !/[\x1b\x90\x98\x9b\x9d-\x9f]/.test(value)) {
    const lastNewline = value.lastIndexOf('\n');
    const tail = value.slice(lastNewline + 1);
    if (lastNewline >= 0) {
      stream.lineStart = true;
      stream.linePrefix = '';
    }
    if (stream.lineStart && /[\t\x20-\x7e\xa0-\uffff]/.test(tail)) stream.lineStart = false;
    return value;
  }

  const parts = [];
  let start = 0;
  let prefix = '';
  // Keep escape sequences intact even when they span reads, and track line
  // starts while disabled so enabling midway through a line waits for the next.
  for (let index = 0; index < value.length; index += 1) {
    const code = value.charCodeAt(index);
    const char = value[index];
    if (stream.escape === 'esc') {
      if (char === '[') stream.escape = 'csi';
      else if (char === ']') stream.escape = 'osc';
      else if ('PX^_'.includes(char)) stream.escape = 'string';
      else if (code === 0x1b || (code >= 0x20 && code <= 0x2f)) continue;
      else stream.escape = '';
    } else if (stream.escape === 'csi') {
      if (code === 0x1b) stream.escape = 'esc';
      else if (code >= 0x40 && code <= 0x7e) stream.escape = '';
    } else if (stream.escape === 'osc' || stream.escape === 'string') {
      if (code === 0x9c || (stream.escape === 'osc' && code === 0x07)) stream.escape = '';
      else if (code === 0x1b) stream.escape += '-esc';
    } else if (stream.escape === 'osc-esc' || stream.escape === 'string-esc') {
      if (char === '\\' || code === 0x9c) stream.escape = '';
      else if (code !== 0x1b) stream.escape = stream.escape.slice(0, -4);
    } else if (code === 0x1b) {
      stream.escape = 'esc';
    } else if (code === 0x9b) {
      stream.escape = 'csi';
    } else if (code === 0x9d) {
      stream.escape = 'osc';
    } else if (code === 0x90 || code === 0x98 || code === 0x9e || code === 0x9f) {
      stream.escape = 'string';
    } else if (code === 0x0a) {
      stream.lineStart = true;
      stream.linePrefix = '';
    } else if (code === 0x09 || (code >= 0x20 && code !== 0x7f && (code < 0x80 || code >= 0xa0))) {
      if (stream.lineStart && enabled) {
        if (!prefix) prefix = formatSerialTimestamp(receivedAt);
        stream.linePrefix = prefix;
        parts.push(value.slice(start, index), prefix);
        if (onTimestamp) onTimestamp(index, prefix);
        start = index;
      }
      stream.lineStart = false;
    }
  }
  if (!parts.length) return value;
  parts.push(value.slice(start));
  return parts.join('');
}

function discardTerminalQueueChars(batch, count) {
  while (count > 0 && batch.chunks.length) {
    const first = batch.chunks[0];
    const removed = Math.min(count, first.text.length);
    count -= removed;
    batch.length -= removed;
    if (removed === first.text.length) batch.chunks.shift();
    else first.text = first.text.slice(removed);
  }
}

function enqueueTerminalData(sessionId, text, { timestamps = true } = {}) {
  const key = String(sessionId || '');
  const value = String(text || '');
  if (!value) return;
  const batch = terminalDataQueue.get(key) || { chunks: [], length: 0, trimmed: false };
  const enabled = timestamps && state.terminalTimestamps;
  const receivedAt = enabled ? Date.now() : 0;
  const last = batch.chunks[batch.chunks.length - 1];
  if (last && last.enabled === enabled && (!enabled || last.receivedAt === receivedAt)) {
    last.text += value;
  } else {
    batch.chunks.push({ text: value, receivedAt, enabled });
  }
  batch.length += value.length;
  if (batch.length > MAX_TERMINAL_TEXT_CHARS) {
    discardTerminalQueueChars(batch, batch.length - MAX_TERMINAL_TEXT_CHARS);
    let beforeNewline = 0;
    for (const chunk of batch.chunks) {
      const newline = chunk.text.indexOf('\n');
      if (newline >= 0) {
        discardTerminalQueueChars(batch, beforeNewline + newline + 1);
        break;
      }
      beforeNewline += chunk.text.length;
    }
    batch.trimmed = true;
  }
  terminalDataQueue.set(key, batch);
  scheduleTerminalDataFlush();
}

// A timer, not requestAnimationFrame. WebKitGTK (the Linux webview) often
// delivers that frame 50-400ms late while its compositor is still finishing the
// previous one, so every echoed keystroke sat in this queue that long and typing
// fell behind. Chunks that arrive before the timer runs still form one batch,
// and xterm paints on its own frame anyway.
function scheduleTerminalDataFlush() {
  if (terminalDataFlushTimer) return;
  terminalDataFlushTimer = setTimeout(flushTerminalDataQueue, 0);
}

function flushTerminalDataQueue() {
  terminalDataFlushTimer = 0;
  const batches = Array.from(terminalDataQueue.entries());
  terminalDataQueue.clear();
  for (const [sessionId, batch] of batches) {
    if (sessionId && !terminalMap.has(sessionId)) {
      terminalDataQueue.set(sessionId, batch);
      continue;
    }
    const text = batch.chunks.map((chunk) => chunk.text).join('');
    const isSerial = String(getActiveSessionInfo(sessionId)?.type || '').toLowerCase() === 'serial';
    if (batch.trimmed) serialTimestampStates.delete(sessionId);
    const isActive = !sessionId || sessionId === state.activeTerminalKey;
    const initialPrefix = isSerial ? serialTimestampStates.get(sessionId)?.linePrefix || '' : '';
    const timestamps = isSerial && isActive && (initialPrefix || batch.chunks.some((chunk) => chunk.enabled)) ? {
      initialPrefix,
      insertions: [],
    } : null;
    let offset = 0;
    const displayText = isSerial
      ? batch.chunks.map((chunk) => {
        const formatted = formatSerialTimestampChunk(
          sessionId, chunk.text, chunk.receivedAt, chunk.enabled,
          timestamps && ((index, prefix) => timestamps.insertions.push({ offset: offset + index, prefix })),
        );
        offset += chunk.text.length;
        return formatted;
      }).join('')
      : text;
    if (isActive) {
      appendTerminal(displayText, false);
      // The chunk is opened BEFORE the write so its marker pins the row the
      // write starts on; the tracker is fed once xterm has applied it, at which
      // point the buffer says where each line landed.
      writeMonitoredTerminal(xterm, displayText, text, timestamps);
      // Auto Reply needs no buffer positions, so it reads the raw chunk here
      // rather than from the applied-write callback below — that callback never
      // runs when the terminal is not ready yet, and a prompt must still be
      // answered. It follows the write so a hint drawn for a prompt in this
      // chunk is queued after the prompt's own text, not before it.
      autoReplyFeedRaw(text);
      // New output moves every match below it, so a count taken before this
      // chunk would name rows that no longer hold the term. Debounced inside.
      scheduleFindRefresh();
      continue;
    }
    const entry = terminalMap.get(sessionId);
    if (entry) {
      entry.xterm?.write(displayText);
      entry.text = appendBoundedText(entry.text || '', displayText, false, MAX_TERMINAL_TEXT_CHARS);
    }
  }
}

function setSendMode(mode) {
  state.sendMode = mode;
  els.textMode?.classList.toggle('is-active', mode === 'text');
  els.hexMode?.classList.toggle('is-active', mode === 'hex');
  updateSummary('Mode', mode.toUpperCase(), state.sessionId || 'No active session');
  updateFooterStatus();
}

function setActiveTab(tab) {
  // Analysis is a dock now, so the old mode name is an alias for "open the
  // panel" and leaves the workspace tab alone. Keeping the alias means every
  // caller from before the dock -- the VS Code bridge, the app menu, the
  // palette -- keeps working without knowing the feature moved.
  if (tab === 'analysis' || tab === 'logs') {
    openAnalysisDock();
    return;
  }
  const validTabs = ['home', 'terminal', 'iperf', 'sms-pdu', 'file-xfer', 'editor', 'usb-tree'];
  const nextTab = validTabs.includes(tab) ? tab : 'terminal';
  state.activeTab = nextTab;
  if (TOOL_RAIL_ACTIONS.has(nextTab)) rememberLastTool(nextTab);
  els.panels.forEach((item) => {
    item.classList.toggle('is-active', item.dataset.panel === nextTab);
    item.style.removeProperty('display');
  });
  if (els.workspace) {
    els.workspace.dataset.activeTab = nextTab;
  }
  // Show mode group only on terminal tab
  if (els.modeGroup) {
    els.modeGroup.style.display = nextTab === 'terminal' ? '' : 'none';
  }
  // The rail is the only way to switch modes now, so the current mode keeps
  // its rail button lit — editor included, since opening a file lands there
  // without the rail being touched.
  highlightRailAction(nextTab);
  // Every route into the mode — rail, app menu, command palette — lands here,
  // so the availability probe lives here too rather than on one entry point.
  if (nextTab === 'iperf' && !iperfState().statusChecked) {
    void refreshIperfStatus();
  }
  if (nextTab === 'iperf') {
    // The result card and the chart are already painted; a visit just has to
    // redraw the command preview (it follows the form, not the tab) and give the
    // chart its real width, which is zero while the panel is display:none.
    syncIperfCommand();
    if (iperfState().chartSeries?.length) {
      renderIperfChart(iperfState().chartSeries, iperfState().chartOptions || {});
    }
  }
  // First visit loads; later visits reuse what is already on screen, because the
  // backend caches for 15s and a rescan on every tab switch would be a bus read
  // the user did not ask for.
  if (nextTab === 'usb-tree' && !state.usbTree) {
    void loadUsbTree();
  }
  // The start view's lists are read from state, so arriving is also the moment
  // to repaint them: recents and ports both move while other modes are on
  // screen, and a stale "Scanning…" on the card nobody was looking at is the
  // whole bug this prevents.
  if (nextTab === 'home') {
    renderHomeView();
    if (homePortsWatchStarted) { void pollHomePorts(); }
  }
  updateSummary('Tab', nextTab, state.sessionId || 'No active session');
  updateFooterStatus();
}

function renderSessions(sessions) {
  if (!els.sessionList) {
    return;
  }
  // Deduplicate: per port keep the connected session or the most recent failed one
  const deduped = deduplicateSessions(sessions);
  if (!deduped.length) {
    els.sessionList.innerHTML = '<div class="empty-note">No active session.</div>';
    updateFooterStatus();
    return;
  }
  els.sessionList.innerHTML = deduped.map((session) => {
    const stateLabel = String(session.state || '').toLowerCase();
    const isConnected = stateLabel === 'connected';
    const isFailed = stateLabel === 'failed' || stateLabel === 'closed';
    const isRemote = session.type === 'ssh' || session.type === 'telnet';
    const alias = sessionAliasFor(session);
    const targetName = escapeHtml(liveSessionTargetName(session));
    const displayName = alias ? escapeHtml(alias) : targetName;
    const startupCommand = isRemote ? visibleStartupCommand(session.command) : '';
    const displayMeta = (alias ? targetName + ' · ' : '') + (startupCommand
      ? `${escapeHtml(session.state || '')} · ${escapeHtml(startupCommand)}`
      : escapeHtml(session.state || ''));
    return `
    <div class="session-item ${session.sessionId === state.sessionId ? 'is-active' : ''}" data-session-id="${escapeHtml(session.sessionId)}" role="button" tabindex="0">
      <span class="session-status-dot ${isConnected ? 'on' : isFailed ? 'off' : 'mid'}"></span>
      <span class="session-main">
        <span class="session-name">${displayName}</span>
        <span class="session-meta">${displayMeta}</span>
      </span>
      <span class="session-actions">
        <button class="icon-btn session-open-btn" data-open-session="${escapeHtml(session.sessionId)}" title="Open View">${iconMarkup('external-link')}</button>
        ${!isConnected ? `<button class="icon-btn session-retry-btn" data-retry-session="${escapeHtml(session.sessionId)}" title="Retry (R)">${iconMarkup('refresh')}</button>` : ''}
        ${!isConnected ? `<button class="icon-btn session-delete-btn" data-delete-session="${escapeHtml(session.sessionId)}" title="Remove">${iconMarkup('trash')}</button>` : ''}
      </span>
    </div>
  `;
  }).join('');
  els.sessionList.querySelectorAll('[data-session-id]').forEach((button) => {
    button.addEventListener('click', () => {
      const sid = button.getAttribute('data-session-id') || '';
      if (!sid) return;
      selectSessionForView(sid);
    });
    button.addEventListener('keydown', (event) => {
      if (event.key === 'Enter' || event.key === ' ') {
        event.preventDefault();
        const sid = button.getAttribute('data-session-id') || '';
        if (!sid) return;
        selectSessionForView(sid);
      }
      if (event.key === 'r' || event.key === 'R') {
        const sid = button.getAttribute('data-session-id') || '';
        if (sid) { event.preventDefault(); void retrySession(sid); }
      }
      if (event.key === 'Delete' || event.key === 'Backspace') {
        const sid = button.getAttribute('data-session-id') || '';
        event.preventDefault();
        void deleteSession(sid, sessions);
      }
    });
  });
  els.sessionList.querySelectorAll('[data-retry-session]').forEach((button) => {
    button.addEventListener('click', (event) => {
      event.preventDefault();
      event.stopPropagation();
      const sid = button.getAttribute('data-retry-session') || '';
      void retrySession(sid);
    });
  });
  els.sessionList.querySelectorAll('[data-open-session]').forEach((button) => {
    button.addEventListener('click', (event) => {
      event.preventDefault();
      event.stopPropagation();
      const sid = button.getAttribute('data-open-session') || '';
      selectSessionForView(sid);
    });
  });
  els.sessionList.querySelectorAll('[data-delete-session]').forEach((button) => {
    button.addEventListener('click', (event) => {
      event.preventDefault();
      event.stopPropagation();
      button.disabled = true;
      void deleteSession(button.getAttribute('data-delete-session') || '', sessions);
    });
  });
}

function selectSessionForView(sessionId) {
  if (!sessionId) {
    return;
  }
  const info = (state.sessionsCache || []).find((s) => s.sessionId === sessionId);
  if (!info) {
    return;
  }

  if (state.sessionId !== sessionId) {
    cancelReconnect('switch session');
  }

  const stateLabel = String(info.state || '').toLowerCase();
  if (!terminalMap.has(sessionId)) {
    const created = createSessionTerminal(sessionId, info.port);
    if (created?.xterm && stateLabel !== 'connected') {
      const notice = '\x1b[33m[info] Session is not connected. Press R to retry, or click refresh.\x1b[0m';
      created.xterm.writeln(notice);
    }
  }

  state.sessionId = sessionId;
  activateSessionTerminal(sessionId);
  refreshActiveSessionItemClass();
  updateFooterStatus();

  // Activating a session only swaps which terminal the main panel holds; it does
  // not put that panel on screen. Picking a session -- "Open View" or the row
  // itself -- therefore has to move the main area too, or the click from another
  // mode (USB tree, editor, iperf) changes nothing the user can see. The
  // Analysis dock, being a dock, survives the move: it is open over the
  // terminal just the same.
  if (state.activeTab !== 'terminal') {
    setActiveTab('terminal');
  }

  if (stateLabel === 'failed' || stateLabel === 'connecting' || stateLabel === 'closed' || stateLabel === 'disconnected') {
    appendTerminal(`[app] viewing ${info.port || sessionId} (${stateLabel}). Press R to retry or refresh sessions.`);
  }
}

function refreshActiveSessionItemClass() {
  if (!els.sessionList) return;
  els.sessionList.querySelectorAll('[data-session-id]').forEach((el) => {
    const sid = el.getAttribute('data-session-id') || '';
    el.classList.toggle('is-active', sid === state.sessionId);
  });
  // Also refresh drawer list if visible
  if (els.drawerSessionList) {
    els.drawerSessionList.querySelectorAll('[data-session-id]').forEach((el) => {
      const sid = el.getAttribute('data-session-id') || '';
      el.classList.toggle('is-active', sid === state.sessionId);
    });
  }
  // Also refresh session control device cards
  if (els.sessionCtrlCards) {
    els.sessionCtrlCards.querySelectorAll('.device-card').forEach((card) => {
      const sid = card.getAttribute('data-device-sid') || '';
      card.classList.toggle('is-active', sid === state.sessionId);
    });
  }
}

function retrySession(sessionId) {
  if (!sessionId) return;
  const session = (state.sessionsCache || []).find((item) => item.sessionId === sessionId);
  if (!session) return;
  const type = String(session.type || 'serial').toLowerCase();
  if (type === 'ssh') {
    openRetrySshModal(session);
    return;
  }
  if (type === 'telnet') {
    openRetryTelnetModal(session);
    return;
  }
  void connectPort({
    portOverride: session.port,
    baudrate: session.baudrate,
    bytesize: session.bytesize,
    parity: session.parity,
    stopbits: session.stopbits,
    xonxoff: !!(session.flowControl && session.flowControl.xonxoff),
    rtscts: !!(session.flowControl && session.flowControl.rtscts),
    dsrdtr: !!(session.flowControl && session.flowControl.dsrdtr),
  });
}

async function openRetrySshModal(session) {
  await openNewSessionModal('ssh');
  if (nsModal.sshHost) nsModal.sshHost.value = session.host || '';
  if (nsModal.sshPort) nsModal.sshPort.value = String(session.sshPort || 22);
  if (nsModal.sshUser) nsModal.sshUser.value = session.username || '';
  if (nsModal.sshCommand) nsModal.sshCommand.value = visibleStartupCommand(session.command);
  if (nsModal.sshAuthMethod) nsModal.sshAuthMethod.value = session.username ? 'password' : 'prompt';
  if (nsModal.sshPassword) nsModal.sshPassword.value = '';
  if (nsModal.sshKeyFile) nsModal.sshKeyFile.value = '';
  if (nsModal.sshStrictCheck) nsModal.sshStrictCheck.checked = false;
  if (nsModal.sshGetPty) nsModal.sshGetPty.checked = true;
  updateSshAuthFields();
  updateModalConnect();
  nsModal.sshPassword?.focus();
}

async function openRetryTelnetModal(session) {
  await openNewSessionModal('telnet');
  if (nsModal.telnetHost) nsModal.telnetHost.value = session.host || '';
  if (nsModal.telnetPort) nsModal.telnetPort.value = String(session.telnetPort || 23);
  if (nsModal.telnetUser) nsModal.telnetUser.value = session.username || '';
  if (nsModal.telnetCommand) nsModal.telnetCommand.value = session.command || '';
  if (nsModal.telnetPassword) nsModal.telnetPassword.value = '';
  updateModalConnect();
  nsModal.telnetPassword?.focus();
}

async function refreshDrawerSessions() {
  try {
    const payload = await requestJson('/api/sessions');
    const sessions = payload.sessions || [];
    state.sessionsCache = sessions;
    ensureActiveSessionSelection(sessions);
    renderDrawerSessions(sessions);
    renderRecentDrawerSessions();
    renderSessionControls(sessions);
    updateFooterStatus();
    renderMcpAttachSession();
  } catch (error) {
    console.error('[refreshDrawerSessions]', error.message);
  }
}

function renderDrawerSessions(sessions) {
  if (!els.drawerSessionList) return;
  // A repaint mid-drag would pull the dragged row out from under the pointer;
  // the drag repaints from state once it ends.
  if (sessionRowDrag) { sessionRowDrag.repaint = true; return; }
  const deduped = applySessionOrder(deduplicateSessions(sessions), liveSessionOrderKey);
  if (!deduped.length) {
    els.drawerSessionList.innerHTML = '<div class="empty-note">No active sessions.<br>Click + New Session to connect.</div>';
    return;
  }
  els.drawerSessionList.innerHTML = deduped.map((session) => {
    const stateLabel = String(session.state || '').toLowerCase();
    const isConnected = stateLabel === 'connected';
    const isFailed = stateLabel === 'failed' || stateLabel === 'closed';
    const isRemote = session.type === 'ssh' || session.type === 'telnet';
    const alias = sessionAliasFor(session);
    const targetName = escapeHtml(liveSessionTargetName(session));
    const displayName = alias ? escapeHtml(alias) : targetName;
    // Duplicates share a name, so the meta line carries the session id tail.
    const idTag = escapeHtml(sessionInstanceTag(session, deduped));
    // The meta line names the transport state, not the startup command: every
    // SSH session launched without one carries the login-shell sentinel, which
    // says nothing about *this* session and crowded out the state. A command the
    // user actually typed still shows, since that is what distinguishes it.
    // A renamed session leads its meta with the target it replaced.
    const startupCommand = isRemote ? visibleStartupCommand(session.command) : '';
    const displayMeta = (alias ? targetName + ' · ' : '') + (isRemote
      ? `${escapeHtml(session.state || '')}${idTag}${startupCommand ? ' · ' + escapeHtml(startupCommand) : ''}`
      : `${escapeHtml(session.state || '')}${idTag} · ${session.baudrate || ''} baud`);
    return `
    <div class="session-item ${session.sessionId === state.sessionId ? 'is-active' : ''}" data-session-id="${escapeHtml(session.sessionId)}" data-order-key="${escapeHtml(liveSessionOrderKey(session))}" role="button" tabindex="0" title="Double-click to open · right-click for actions">
      ${sessionDragHandleMarkup(isConnected ? 'on' : isFailed ? 'off' : 'mid')}
      <span class="session-main">
        <span class="session-name">${displayName}</span>
        <span class="session-meta">${displayMeta}</span>
      </span>
    </div>
  `;
  }).join('');
}

function renderRecentDrawerSessions() {
  if (!els.drawerRecentList || !els.drawerRecentLabel) return;
  if (sessionRowDrag) { sessionRowDrag.repaint = true; return; }

  // Show recent sessions that are NOT currently active
  const activeSessionIds = new Set((state.sessionsCache || []).map(function (s) {
    return s.sessionId;
  }));
  const inactiveRecents = applySessionOrder((state.recentSessions || []).filter(function (entry) {
    return !activeSessionIds.has(entry.lastSessionId || '');
  }), recentSessionOrderKey);

  if (!inactiveRecents.length) {
    els.drawerRecentLabel.classList.add('hidden');
    els.drawerRecentList.innerHTML = '';
    return;
  }

  els.drawerRecentLabel.classList.remove('hidden');
  els.drawerRecentList.innerHTML = inactiveRecents.map(function (entry) {
    var labels = recentEntryLabels(entry);
    var displayName = escapeHtml(labels.name);
    var displayMeta = escapeHtml(labels.meta);

    var lastTime = '';
    try {
      if (entry.lastConnectedAt) {
        lastTime = new Date(entry.lastConnectedAt).toLocaleString(void 0, {
          month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit',
        });
      }
    } catch (e) { /* ignore */ }
    // A recent SSH entry with no command of its own has no meta at all; the
    // time then starts the line rather than dangling after a separator.
    if (lastTime) displayMeta += (displayMeta ? ' · ' : '') + escapeHtml(lastTime);

    var dedupKey = recentEntryDedupKey(entry);
    return '<div class="session-item recent-session-item" data-recent-key="' + escapeHtml(dedupKey) + '" data-order-key="' + escapeHtml(recentSessionOrderKey(entry)) + '" role="button" tabindex="0" title="Double-click to reconnect · right-click for actions">'
      + sessionDragHandleMarkup('recent')
      + '<span class="session-main">'
        + '<span class="session-name">' + displayName + '</span>'
        + '<span class="session-meta">' + displayMeta + '</span>'
      + '</span>'
    + '</div>';
  }).join('');
}

// ── Session drawer rows: double-click, context menu, drag to reorder ──
//
// Rows carry no buttons: double-click is the primary action (open the view,
// or reconnect a recent entry), right-click lists the rest, and the status
// dot is the drag handle for reordering. Everything is delegated from the two
// list containers, which are repainted on every session refresh.

let sessionRowDrag = null;

function sessionDragHandleMarkup(dotClass) {
  return `<span class="session-drag-handle" title="Drag to reorder"><span class="session-status-dot ${dotClass}"></span></span>`;
}

function liveSessionOrderKey(session) {
  const type = String(session?.type || 'serial').toLowerCase();
  if (type === 'ssh' || type === 'telnet') {
    return `live:${type}:${session.host || session.port || session.sessionId}`;
  }
  return `live:${type}:${session?.port || session?.sessionId || ''}`;
}

function recentSessionOrderKey(entry) {
  return 'recent:' + recentEntryDedupKey(entry);
}

function applySessionOrder(items, keyOf) {
  const order = Array.isArray(state.sessionOrder) ? state.sessionOrder : [];
  if (!order.length) return items;
  const rank = new Map(order.map((key, index) => [key, index]));
  return items
    .map((item, index) => ({ item, index, rank: rank.has(keyOf(item)) ? rank.get(keyOf(item)) : Number.MAX_SAFE_INTEGER }))
    .sort((a, b) => (a.rank - b.rank) || (a.index - b.index))
    .map((entry) => entry.item);
}

/** Records the DOM order of one list as the preferred order, keeping the
    other list's keys untouched, and persists it. */
function persistSessionListOrder(list) {
  const keys = Array.from(list.querySelectorAll(':scope > .session-item[data-order-key]'))
    .map((row) => row.getAttribute('data-order-key') || '')
    .filter((key, index, all) => key && all.indexOf(key) === index);
  if (!keys.length) return;
  const prefix = keys[0].split(':')[0] + ':';
  const others = (state.sessionOrder || []).filter((key) => !key.startsWith(prefix) || !keys.includes(key));
  // Listed rows first, then remembered keys of rows not currently shown.
  state.sessionOrder = keys.concat(others).slice(0, 200);
  void saveProfile();
}

function hideSessionContextMenu() {
  els.sessionContextMenu?.classList.add('hidden');
}

function showSessionContextMenu(x, y, specs) {
  const menu = els.sessionContextMenu;
  if (!menu) return;
  hideFileContextMenu();
  hideLineContextMenu();
  menu.innerHTML = specs.map((spec, index) => {
    if (spec.sep) return '<div class="file-context-menu-sep"></div>';
    const hint = spec.hint ? `<span class="file-context-menu-hint">${escapeHtml(spec.hint)}</span>` : '';
    return `<button class="file-context-menu-item${spec.danger ? ' is-danger' : ''}" data-menu-index="${index}" type="button" role="menuitem"${spec.disabled ? ' disabled' : ''}>${escapeHtml(spec.label)}${hint}</button>`;
  }).join('');
  menu.classList.remove('hidden');
  const width = menu.offsetWidth || 190;
  const height = menu.offsetHeight || 160;
  menu.style.left = `${Math.max(4, Math.min(x, window.innerWidth - width - 8))}px`;
  menu.style.top = `${Math.max(4, Math.min(y, window.innerHeight - height - 8))}px`;
  menu.querySelectorAll('.file-context-menu-item').forEach((item) => {
    item.addEventListener('click', (event) => {
      event.stopPropagation();
      const spec = specs[Number(item.dataset.menuIndex)];
      hideSessionContextMenu();
      if (spec && !spec.disabled && typeof spec.run === 'function') spec.run();
    });
  });
  menu.querySelector('.file-context-menu-item:not(:disabled)')?.focus();
}

function liveSessionMenuSpecs(sessionId) {
  const session = (state.sessionsCache || []).find((item) => item.sessionId === sessionId);
  if (!session) return [];
  const isConnected = String(session.state || '').toLowerCase() === 'connected';
  const name = session.type === 'ssh' || session.type === 'telnet'
    ? `${session.type}://${session.host || session.port || sessionId}`
    : String(session.port || sessionId);
  const specs = [{ label: 'Open View', hint: 'Double-click', run: () => selectSessionForView(sessionId) }];
  if (isConnected) {
    specs.push({ label: 'Disconnect', run: () => void disconnectDeviceCard(sessionId) });
  } else {
    specs.push({ label: 'Reconnect', hint: 'R', run: () => void retrySession(sessionId) });
  }
  const isRemote = session.type === 'ssh' || session.type === 'telnet';
  specs.push({
    label: 'Duplicate',
    // A serial port is opened exclusively, so a second session on it cannot exist.
    hint: isRemote ? '' : 'SSH / Telnet only',
    disabled: !isRemote,
    run: () => void duplicateSession(sessionId),
  });
  specs.push({ sep: true });
  specs.push({ label: 'Rename…', hint: 'F2', run: () => void renameLiveSession(sessionId) });
  specs.push({ label: 'Copy Name', run: () => void navigator.clipboard?.writeText(name).catch(() => {}) });
  specs.push({ sep: true });
  specs.push({
    label: 'Remove',
    hint: 'Del',
    danger: true,
    disabled: isConnected,
    run: () => void deleteSession(sessionId, state.sessionsCache),
  });
  return specs;
}

/** Opens a second connection with the same target and options as an existing
    SSH/Telnet session. Passwords are never kept client-side, so SSH asks for
    one in the new terminal exactly like a reconnect from Recent does. */
async function duplicateSession(sessionId) {
  const session = (state.sessionsCache || []).find((item) => item.sessionId === sessionId);
  if (!session) return;
  const type = String(session.type || '').toLowerCase();
  if (type !== 'ssh' && type !== 'telnet') return;
  const portFromLabel = Number(String(session.port || '').split(':').pop()) || 0;
  const body = type === 'ssh'
    ? {
      host: session.host,
      port: session.sshPort || portFromLabel || 22,
      username: session.username || '',
      command: session.command || SSH_LOGIN_SHELL_COMMAND,
      strictHostKeyChecking: session.strictHostKeyChecking === true,
      getPty: session.getPty !== false,
    }
    : {
      host: session.host,
      port: session.telnetPort || session.sshPort || portFromLabel || 23,
      username: session.username || '',
      command: session.command || '',
      prompt: session.prompt || '# ',
      loginPrompt: session.loginPrompt || 'login: ',
      passwordPrompt: session.passwordPrompt || 'Password: ',
      encoding: session.encoding || 'utf-8',
    };
  try {
    const result = await requestJson(`/api/${type}/connect`, { method: 'POST', body });
    adoptOpenedSession(result);
    appendTerminal(`[app] Duplicated ${type}://${session.host}. Session: ${result.sessionId}`);
    await refreshSessions();
  } catch (error) {
    appendTerminal(`[app] Duplicate failed: ${error.message}`);
  }
}

function recentSessionMenuSpecs(key) {
  return [
    { label: 'Reconnect', hint: 'Double-click', run: () => void reconnectFromRecent(key) },
    { label: 'Edit Parameters…', run: () => void openRecentSessionModal(key) },
    { label: 'Rename…', hint: 'F2', run: () => void renameRecentSession(key) },
    { sep: true },
    { label: 'Remove from History', hint: 'Del', danger: true, run: () => void removeRecentHistoryEntry(key) },
  ];
}

async function openRecentSessionModal(key) {
  const entry = (state.recentSessions || []).find((item) => recentEntryDedupKey(item) === key);
  if (!entry) return;
  await openNewSessionModal(entry.type, { editKey: key });
}

function sessionRowMenuSpecs(row) {
  const sid = row.getAttribute('data-session-id');
  if (sid) return liveSessionMenuSpecs(sid);
  const key = row.getAttribute('data-recent-key');
  return key ? recentSessionMenuSpecs(key) : [];
}

function activateSessionRow(row) {
  const sid = row.getAttribute('data-session-id');
  if (sid) { selectSessionForView(sid); return; }
  const key = row.getAttribute('data-recent-key');
  if (key) void reconnectFromRecent(key);
}

function moveSessionRowBy(row, delta) {
  const list = row.parentElement;
  if (!list) return;
  const sibling = delta < 0 ? row.previousElementSibling : row.nextElementSibling;
  if (!sibling || !sibling.classList.contains('session-item')) return;
  if (delta < 0) list.insertBefore(row, sibling);
  else list.insertBefore(sibling, row);
  row.focus();
  persistSessionListOrder(list);
}

function endSessionRowDrag(commit) {
  const drag = sessionRowDrag;
  if (!drag) return;
  sessionRowDrag = null;
  const rows = Array.from(drag.list.querySelectorAll(':scope > .session-item'));
  rows.forEach((row) => row.classList.remove('is-dragging', 'drag-before', 'drag-after'));
  drag.list.classList.remove('is-reordering');
  if (commit && drag.moved && drag.target && drag.target !== drag.row) {
    drag.list.insertBefore(drag.row, drag.after ? drag.target.nextSibling : drag.target);
    persistSessionListOrder(drag.list);
  }
  if (drag.repaint) {
    renderDrawerSessions(state.sessionsCache || []);
    renderRecentDrawerSessions();
  }
}

function bindSessionRowList(list) {
  if (!list) return;
  const rowOf = (event) => (event.target.closest ? event.target.closest('.session-item') : null);

  list.addEventListener('dblclick', (event) => {
    const row = rowOf(event);
    if (!row || event.target.closest('.session-drag-handle')) return;
    event.preventDefault();
    activateSessionRow(row);
  });

  list.addEventListener('contextmenu', (event) => {
    const row = rowOf(event);
    if (!row) return;
    event.preventDefault();
    event.stopPropagation();
    row.focus();
    const specs = sessionRowMenuSpecs(row);
    if (specs.length) showSessionContextMenu(event.clientX, event.clientY, specs);
  });

  list.addEventListener('keydown', (event) => {
    const row = rowOf(event);
    if (!row || event.target !== row) return;
    if (event.key === 'Enter' || event.key === ' ') {
      event.preventDefault();
      activateSessionRow(row);
    } else if (event.key === 'ContextMenu' || (event.shiftKey && event.key === 'F10')) {
      event.preventDefault();
      const rect = row.getBoundingClientRect();
      const specs = sessionRowMenuSpecs(row);
      if (specs.length) showSessionContextMenu(rect.left + 12, rect.bottom - 4, specs);
    } else if (event.altKey && (event.key === 'ArrowUp' || event.key === 'ArrowDown')) {
      event.preventDefault();
      moveSessionRowBy(row, event.key === 'ArrowUp' ? -1 : 1);
    } else if ((event.key === 'r' || event.key === 'R') && row.hasAttribute('data-session-id')) {
      event.preventDefault();
      void retrySession(row.getAttribute('data-session-id') || '');
    } else if (event.key === 'F2') {
      event.preventDefault();
      const sid = row.getAttribute('data-session-id');
      if (sid) void renameLiveSession(sid);
      else void renameRecentSession(row.getAttribute('data-recent-key') || '');
    } else if (event.key === 'Delete' || event.key === 'Backspace') {
      event.preventDefault();
      const sid = row.getAttribute('data-session-id');
      if (sid) void deleteSession(sid, state.sessionsCache);
      else void removeRecentHistoryEntry(row.getAttribute('data-recent-key') || '');
    }
  });

  list.addEventListener('pointerdown', (event) => {
    if (event.button !== 0) return;
    const handle = event.target.closest ? event.target.closest('.session-drag-handle') : null;
    const row = handle ? handle.closest('.session-item') : null;
    if (!row || row.parentElement !== list) return;
    event.preventDefault();
    hideSessionContextMenu();
    try { handle.setPointerCapture(event.pointerId); } catch { /* ignore */ }
    sessionRowDrag = { list, row, startY: event.clientY, moved: false, target: null, after: false, repaint: false };
  });

  list.addEventListener('pointermove', (event) => {
    const drag = sessionRowDrag;
    if (!drag || drag.list !== list) return;
    if (!drag.moved) {
      if (Math.abs(event.clientY - drag.startY) < 4) return;
      drag.moved = true;
      drag.row.classList.add('is-dragging');
      list.classList.add('is-reordering');
    }
    const rows = Array.from(list.querySelectorAll(':scope > .session-item'));
    rows.forEach((row) => row.classList.remove('drag-before', 'drag-after'));
    let target = null;
    let after = false;
    for (const row of rows) {
      const rect = row.getBoundingClientRect();
      if (event.clientY < rect.top + rect.height / 2) { target = row; break; }
    }
    if (!target) { target = rows[rows.length - 1]; after = true; }
    drag.target = target;
    drag.after = after;
    // Dropping a row next to itself is a no-op, so no indicator for it.
    const noop = target === drag.row
      || (!after && target.previousElementSibling === drag.row)
      || (after && target.nextElementSibling === drag.row);
    if (!noop) target.classList.add(after ? 'drag-after' : 'drag-before');
  });

  list.addEventListener('pointerup', () => { if (sessionRowDrag?.list === list) endSessionRowDrag(true); });
  list.addEventListener('pointercancel', () => { if (sessionRowDrag?.list === list) endSessionRowDrag(false); });
  list.addEventListener('scroll', hideSessionContextMenu, { passive: true });
}

function bindSessionDrawerLists() {
  bindSessionRowList(els.drawerSessionList);
  bindSessionRowList(els.drawerRecentList);
  document.addEventListener('click', hideSessionContextMenu);
  document.addEventListener('contextmenu', (event) => {
    if (!els.sessionContextMenu?.contains(event.target)) hideSessionContextMenu();
  });
  window.addEventListener('blur', hideSessionContextMenu);
  window.addEventListener('resize', hideSessionContextMenu);
  document.addEventListener('keydown', (event) => {
    if (event.key === 'Escape') hideSessionContextMenu();
  });
}

/**
 * The startup command worth putting in front of the user, or '' when there is
 * none. An empty command and the login-shell sentinel mean "no command given",
 * and echoing the sentinel back reads like noise -- `${SHELL` and all -- rather
 * than information about the session. Anything else was typed by the user and
 * is what tells two sessions on the same host apart.
 */
function visibleStartupCommand(command) {
  const value = String(command || '').trim();
  if (!value || value === SSH_LOGIN_SHELL_COMMAND) return '';
  return value;
}

/**
 * The display name, meta and glyph for a recent-session entry. Shared by the
 * session drawer's rows and the home view's rows so the same session reads
 * identically in both lists. Raw strings; callers escape. A user-given name
 * replaces the target as the name, and the target moves to the front of meta.
 */
function recentEntryLabels(entry) {
  var labels = recentEntryTargetLabels(entry);
  var alias = sessionAliasFor(entry);
  if (!alias) return labels;
  return {
    name: alias,
    meta: labels.name + (labels.meta ? ' · ' + labels.meta : ''),
    icon: labels.icon,
  };
}

function recentEntryTargetLabels(entry) {
  var typeLabel = String(entry.type || '').toLowerCase();
  if (typeLabel === 'serial') {
    return { name: entry.port || '', meta: (entry.baudrate || '') + ' baud', icon: 'usb' };
  }
  if (typeLabel === 'ssh') {
    return {
      name: 'ssh://' + ((entry.username ? entry.username + '@' : '') + (entry.host || '') + ':' + (entry.sshPort || 22)),
      meta: visibleStartupCommand(entry.command),
      icon: 'link',
    };
  }
  if (typeLabel === 'telnet') {
    return {
      name: 'telnet://' + ((entry.host || '') + ':' + (entry.telnetPort || 23)),
      meta: visibleStartupCommand(entry.command),
      icon: 'link',
    };
  }
  return { name: entry.port || entry.host || '', meta: '', icon: 'link' };
}

/** The Assistant card says how many outside agents may currently reach a port. */
function renderHomeAssistantCard() {
  const count = Array.isArray(state.mcpAttachments) ? state.mcpAttachments.length : 0;
  if (els.homeAssistantStatus) {
    els.homeAssistantStatus.textContent = count
      ? `${count} external agent${count === 1 ? '' : 's'} attached`
      : 'External agents · none attached';
  }
  els.homeAssistantDot?.classList.toggle('on', count > 0);
}

/**
 * Repaints the quick-navigation start view from state: the version line, the
 * two status cards and the recent-session list. Called on entering the view
 * (setActiveTab) and after boot and after any refresh that moves what it
 * shows -- a pure read of state, so callers need not diff anything first.
 */
function renderHomeView() {
  if (els.homeVersion) {
    els.homeVersion.textContent = 'v' + (window.probexDesktop?.appVersion || '—');
  }
  renderHomeAssistantCard();
  const portCount = state.portCatalog ? state.portCatalog.size : 0;
  if (els.homePortsStatus) {
    els.homePortsStatus.textContent = portCount === 1 ? '1 port detected' : `${portCount} ports detected`;
  }
  els.homePortsDot?.classList.toggle('on', portCount > 0);

  if (!els.homeRecentList) return;
  // Active sessions are excluded for the same reason as in the drawer: a row
  // that reconnects what is already connected is a row that drops the log the
  // user is reading.
  const activeSessionIds = new Set((state.sessionsCache || []).map((s) => s.sessionId));
  const recents = (state.recentSessions || [])
    .filter((entry) => !activeSessionIds.has(entry.lastSessionId || ''))
    .slice(0, 6);
  if (els.homeRecentNote) {
    els.homeRecentNote.textContent = recents.length ? `Recent · ${recents.length}` : 'Recent';
  }
  if (!recents.length) {
    els.homeRecentList.innerHTML = '<div class="home-empty">No recent sessions. Connect a device and it will be waiting here next time.</div>';
    return;
  }
  els.homeRecentList.innerHTML = recents.map((entry) => {
    const labels = recentEntryLabels(entry);
    const key = recentEntryDedupKey(entry);
    // A row with nothing to say in its tag (an SSH host with the default login
    // shell) drops the tag rather than leaving an empty slot that shifts the
    // label off the row's right edge.
    const tag = labels.meta ? `<span class="home-nav-tag">${escapeHtml(labels.meta)}</span>` : '';
    return `<button type="button" class="home-nav-row" data-recent-key="${escapeHtml(key)}" title="Reconnect ${escapeHtml(labels.name)}">`
      + `<svg class="icon"><use href="#i-${labels.icon}"/></svg>`
      + `<span class="home-nav-label">${escapeHtml(labels.name)}</span>`
      + tag
      + '</button>';
  }).join('');
}

/** Repaints the home view only when it is the view on screen. Port scans and
    session refreshes feed the drawer's lists anyway; the home view reads the
    same state, so this keeps the two in step without polling. */
function renderHomeViewIfActive() {
  if (state.activeTab === 'home') renderHomeView();
}

/**
 * Wiring for the start view. Both lists are delegated from their container --
 * the rows are repainted on every render, so per-row listeners would die with
 * the repaint that added them. Navigation rows go through the same functions
 * the rail uses, so "Explorer" here behaves exactly like the rail's Explorer.
 */
function bindHomeView() {
  els.homeNewSessionBtn?.addEventListener('click', () => void openNewSessionModal());
  els.homeAssistantCard?.addEventListener('click', () => {
    revealAgentAccess();
  });
  els.homePortsCard?.addEventListener('click', () => void refreshPorts());
  els.homeNavList?.addEventListener('click', (event) => {
    const row = event.target.closest ? event.target.closest('[data-home-nav]') : null;
    if (!row) return;
    const nav = row.getAttribute('data-home-nav') || '';
    // Explorer and Analysis live in the sidebar column and the dock rather
    // than in the workspace, so their rail handlers own what "open" means for
    // them; everything else on the list is a plain mode switch.
    if (nav === 'explorer' || nav === 'analysis') {
      void runRailAction(nav);
    } else {
      setActiveTab(nav);
    }
  });
  els.homeRecentList?.addEventListener('click', (event) => {
    const row = event.target.closest ? event.target.closest('[data-recent-key]') : null;
    if (!row) return;
    void reconnectFromRecent(row.getAttribute('data-recent-key') || '');
  });
  els.homeOpenDrawerBtn?.addEventListener('click', () => void runRailAction('sessions'));
  els.homeSettingsLink?.addEventListener('click', () => openSettingsModal());
  els.homeAboutLink?.addEventListener('click', () => openAboutModal());
  els.homeShortcutsLink?.addEventListener('click', () => openShortcutsModal());
}

function recentEntryDedupKey(entry) {
  if (entry.type === 'serial') {
    return 'serial:' + (entry.port || '').trim() + ':' + (entry.baudrate || 115200);
  }
  if (entry.type === 'ssh') {
    return 'ssh:' + (entry.host || '').trim() + ':' + (entry.sshPort || 22) + ':' + (entry.username || '').trim();
  }
  if (entry.type === 'telnet') {
    return 'telnet:' + (entry.host || '').trim() + ':' + (entry.telnetPort || 23);
  }
  return '';
}

// ── Session names (aliases) ──────────────────────────────────────────

const SESSION_ALIAS_MAX_LENGTH = 64;
const SESSION_ALIAS_MAX_ENTRIES = 200;

function sanitizeSessionAliases(value) {
  const out = {};
  if (!value || typeof value !== 'object' || Array.isArray(value)) return out;
  for (const [rawKey, rawName] of Object.entries(value)) {
    const key = String(rawKey || '').trim();
    const name = String(rawName ?? '').trim().slice(0, SESSION_ALIAS_MAX_LENGTH).trim();
    if (!key || !name) continue;
    out[key] = name;
    if (Object.keys(out).length >= SESSION_ALIAS_MAX_ENTRIES) break;
  }
  return out;
}

/**
 * The key a session name is stored under. It names the target, not the
 * session instance or its parameters, so a live session and its Recent entry
 * share one name, a name survives a reconnect, and a serial port keeps its
 * name across baud rates. Works on live sessions and on recent entries.
 */
function sessionAliasKey(item) {
  if (!item) return '';
  const type = String(item.type || 'serial').toLowerCase();
  const portFromLabel = Number(String(item.port || '').split(':').pop()) || 0;
  if (type === 'ssh') {
    const host = String(item.host || '').trim();
    if (!host) return '';
    return `ssh:${host}:${Number(item.sshPort) || portFromLabel || 22}:${String(item.username || '').trim()}`;
  }
  if (type === 'telnet') {
    const host = String(item.host || '').trim();
    if (!host) return '';
    return `telnet:${host}:${Number(item.telnetPort) || Number(item.sshPort) || portFromLabel || 23}`;
  }
  const port = String(item.port || '').trim();
  return port ? `serial:${port}` : '';
}

function sessionAliasFor(item) {
  const key = sessionAliasKey(item);
  return key ? String((state.sessionAliases || {})[key] || '') : '';
}

/** Stores (or, with an empty name, clears) the name for a target key and
    repaints every list that shows session names. */
function setSessionAlias(key, name) {
  if (!key) return;
  const value = String(name ?? '').trim().slice(0, SESSION_ALIAS_MAX_LENGTH).trim();
  const next = { ...(state.sessionAliases || {}) };
  if (value) next[key] = value;
  else delete next[key];
  if (next[key] === (state.sessionAliases || {})[key]) return;
  state.sessionAliases = sanitizeSessionAliases(next);
  repaintSessionNames();
  void saveProfile();
}

function repaintSessionNames() {
  const sessions = state.sessionsCache || [];
  renderSessions(sessions);
  renderDrawerSessions(sessions);
  renderRecentDrawerSessions();
  renderSessionControls(sessions);
  updateTerminalSessionBadge();
  renderHomeViewIfActive();
  if (nsModal.el && !nsModal.el.classList.contains('hidden')) renderModalRecents();
}

async function promptRenameSession(item, targetLabel) {
  const key = sessionAliasKey(item);
  if (!key) return;
  const name = await promptExplorerInput({
    label: 'Rename Session',
    title: targetLabel || key,
    value: sessionAliasFor(item),
    placeholder: targetLabel || 'Session name',
    confirmLabel: 'Rename',
    note: 'Leave empty to show the original name.',
    validate: (value) => (value.length > SESSION_ALIAS_MAX_LENGTH
      ? `Name is limited to ${SESSION_ALIAS_MAX_LENGTH} characters.` : ''),
  });
  if (name === null) return;
  setSessionAlias(key, name);
}

function renameLiveSession(sessionId) {
  const session = (state.sessionsCache || []).find((item) => item.sessionId === sessionId);
  if (!session) return Promise.resolve();
  return promptRenameSession(session, liveSessionTargetName(session));
}

function renameRecentSession(key) {
  const entry = (state.recentSessions || []).find((item) => recentEntryDedupKey(item) === key);
  if (!entry) return Promise.resolve();
  return promptRenameSession(entry, recentEntryTargetLabels(entry).name);
}

/** The transport-level name of a live session ("ssh://host", "/dev/ttyUSB0"). */
function liveSessionTargetName(session) {
  const isRemote = session.type === 'ssh' || session.type === 'telnet';
  return isRemote
    ? `${session.type}://${session.host || session.port || session.sessionId}`
    : String(session.port || session.sessionId || '');
}

async function reconnectFromRecent(key) {
  if (!key) return;
  var entry = (state.recentSessions || []).find(function (e) {
    return recentEntryDedupKey(e) === key;
  });
  if (!entry) return;

  if (entry.type === 'serial') {
    // Update serial config from saved entry
    if (entry.baudrate) state.serialConfig.baudrate = Number(entry.baudrate);
    if (entry.bytesize) state.serialConfig.bytesize = Number(entry.bytesize);
    if (entry.parity) state.serialConfig.parity = String(entry.parity);
    if (entry.stopbits) state.serialConfig.stopbits = Number(entry.stopbits);
    if (entry.lineEnding) state.serialConfig.lineEnding = String(entry.lineEnding);
    void connectPort({
      portOverride: entry.port,
      baudrate: entry.baudrate,
      bytesize: entry.bytesize,
      parity: entry.parity,
      stopbits: entry.stopbits,
      lineEnding: entry.lineEnding,
      xonxoff: !!(entry.flowControl && entry.flowControl.xonxoff),
      rtscts: !!(entry.flowControl && entry.flowControl.rtscts),
      dsrdtr: !!(entry.flowControl && entry.flowControl.dsrdtr),
    });
  } else if (entry.type === 'ssh') {
    try {
      var body = {
        host: entry.host,
        port: entry.sshPort || 22,
        username: entry.username || '',
        command: entry.command || SSH_LOGIN_SHELL_COMMAND,
        strictHostKeyChecking: entry.strictHostKeyChecking === true,
        getPty: entry.getPty !== false,
      };
      var result = await requestJson('/api/ssh/connect', { method: 'POST', body: body });
      adoptOpenedSession(result);
      appendTerminal('[app] SSH reconnected: ' + entry.host + '. Session: ' + result.sessionId);
      await refreshSessions();
      // Auto-switch to explorer sidebar for SSH reconnects (idempotent).
      var sess = (state.sessionsCache || []).find(function(s) { return s.sessionId === result.sessionId; });
      void refreshExplorerForSshSession(sess);
    } catch (err) {
      appendTerminal('[app] SSH reconnect failed: ' + err.message);
    }
  } else if (entry.type === 'telnet') {
    try {
      var body = {
        host: entry.host,
        port: entry.telnetPort || 23,
        username: entry.username || '',
        command: entry.command || '',
        prompt: entry.prompt || '# ',
        loginPrompt: entry.loginPrompt || 'login: ',
        passwordPrompt: entry.passwordPrompt || 'Password: ',
        encoding: entry.encoding || 'utf-8',
      };
      var result = await requestJson('/api/telnet/connect', { method: 'POST', body: body });
      adoptOpenedSession(result);
      appendTerminal('[app] Telnet reconnected: ' + entry.host + '. Session: ' + result.sessionId);
      await refreshSessions();
    } catch (err) {
      appendTerminal('[app] Telnet reconnect failed: ' + err.message);
    }
  }
}

async function removeRecentHistoryEntry(key) {
  if (!key) return;
  try {
    await requestJson('/api/recent-sessions/' + encodeURIComponent(key), { method: 'DELETE' });
    state.recentSessions = (state.recentSessions || []).filter(function (e) {
      return recentEntryDedupKey(e) !== key;
    });
    renderRecentDrawerSessions();
  } catch (error) {
    console.error('[removeRecentHistoryEntry]', error.message);
  }
}

async function deleteSession(sessionId, sessions) {
  if (!sessionId) return;
  suppressReconnectFor(1500);
  cancelReconnect('session removed');
  state.sessionsCache = (state.sessionsCache || []).filter((session) => session.sessionId !== sessionId);
  renderSessions(state.sessionsCache);
  renderDrawerSessions(state.sessionsCache);
  renderSessionControls(state.sessionsCache);
  try {
    await requestJson(`/api/sessions/${encodeURIComponent(sessionId)}`, { method: 'DELETE' });
  } catch (error) {
    // Session may already be gone on the server — that's fine
    if (!String(error.message).includes('not found')) {
      appendTerminal(`[app] remove session failed: ${error.message}`);
    }
  }
  if (state.sessionId === sessionId) {
    state.sessionId = '';
    destroySessionTerminal(sessionId);
    updateFooterStatus();
  } else {
    destroySessionTerminal(sessionId);
  }
  await refreshSessionsImmediate();
  refreshActiveSessionItemClass();
}

function destroySessionTerminal(sessionId) {
  terminalDataQueue.delete(sessionId);
  serialTimestampStates.delete(sessionId);
  const entry = terminalMap.get(sessionId);
  if (!entry) return;
  try { entry.observer?.disconnect(); } catch { /* ignore */ }
  try { entry.xterm?.dispose?.(); } catch { /* ignore */ }
  try { entry.slot?.remove?.(); } catch { /* ignore */ }
  terminalMap.delete(sessionId);
  // The monitor was reading this session's stream and its hits are anchored to
  // this buffer — both are gone, so it must not keep reporting Active, and the
  // hits it captured must stop claiming they can be jumped to.
  logMonitorReleaseTerminal(entry.xterm);
  if (state.activeTerminalKey === sessionId) {
    logMonitorStopForSession('terminal closed');
    autoReplyStopForSession('terminal closed');
    state.activeTerminalKey = '';
    const fallback = terminalMap.get('');
    if (fallback) {
      activateSessionTerminal('');
    }
  }
}

// ── Session Controls Cards ─────────────────────────────────────────────

function bindSessionCtrlCardDelegation() {
  if (!els.sessionCtrlCards) return;
  els.sessionCtrlCards.addEventListener('click', (event) => {
    const btn = event.target.closest('button');
    if (!btn) return;
    const sid = btn.getAttribute('data-device-sid') || '';
    
    if (btn.classList.contains('device-card-action')) {
      if (btn.classList.contains('action-disc')) {
        event.preventDefault();
        void disconnectDeviceCard(sid);
      } else if (btn.classList.contains('action-record-start')) {
        event.preventDefault();
        void startRecording(sid);
      } else if (btn.classList.contains('action-record-stop')) {
        event.preventDefault();
        void stopRecording(btn.getAttribute('data-recording-id') || '');
      } else if (btn.classList.contains('action-record-open')) {
        event.preventDefault();
        void openAppPath('recordings');
      } else if (btn.classList.contains('action-retry')) {
        event.preventDefault();
        void retrySession(sid);
      } else if (btn.classList.contains('action-remove')) {
        event.preventDefault();
        void deleteSession(sid, state.sessionsCache);
      }
    }
  });
  
  // Click on card header selects the device
  els.sessionCtrlCards.addEventListener('click', (event) => {
    const card = event.target.closest('.device-card');
    if (!card) return;
    // If the click was on a button, don't select the card
    if (event.target.closest('button')) return;
    const sid = card.getAttribute('data-device-sid') || '';
    if (sid) selectSessionForView(sid);
  });
}

async function disconnectDeviceCard(sessionId) {
  return disconnectSession(sessionId);
}

// ── Capture recordings ──
//
// Capture records every byte a session receives from Start to Stop into one
// .bin in the backend, independent of the terminal scrollback (whose line
// numbers restart once it fills). A serial recording survives the port
// dropping: when the same port reconnects, the backend appends to the same
// file, so an unattended stress run that resets the module stays one file.

const RECORDING_POLL_MS = 1000;

function recordingState() {
  state.recordings = state.recordings || [];
  state.recordingResults = state.recordingResults || {};
  return state;
}

function recordingSignature() {
  return (state.recordings || []).map((r) => `${r.recordingId}:${r.state}:${r.sessionId || ''}`).join('|');
}

async function loadRecordings() {
  recordingState();
  try {
    const payload = await requestJson('/api/recordings');
    const before = recordingSignature();
    const fetchedAt = Date.now();
    state.recordings = (payload.recordings || []).map((r) => ({ ...r, fetchedAt }));
    if (before !== recordingSignature()) {
      renderSessionControls(state.sessionsCache);
    } else {
      updateRecordingStats();
    }
  } catch (error) {
    console.error('[loadRecordings]', error.message);
  }
  syncRecordingPoll();
}

function syncRecordingPoll() {
  const needed = (state.recordings || []).length > 0;
  if (needed && !state.recordingPollId) {
    state.recordingPollId = setInterval(() => void loadRecordings(), RECORDING_POLL_MS);
  } else if (!needed && state.recordingPollId) {
    clearInterval(state.recordingPollId);
    state.recordingPollId = null;
  }
}

function rememberRecordingResult(snapshot) {
  if (!snapshot || snapshot.state !== 'stopped') return;
  recordingState().recordingResults[String(snapshot.port || snapshot.sessionId || '')] = snapshot;
}

async function startRecording(sessionId) {
  if (!sessionId) {
    appendTerminal('[app] No active session — connect a device first.');
    return;
  }
  try {
    const snapshot = await requestJson('/api/recordings', { method: 'POST', body: { sessionId } });
    appendTerminal(`[app] Capture started -> ${snapshot.path}`);
    await loadRecordings();
  } catch (error) {
    appendTerminal(`[app] Capture failed: ${error.message}`);
  }
}

async function stopRecording(recordingId) {
  if (!recordingId) return;
  try {
    const snapshot = await requestJson(`/api/recordings/${encodeURIComponent(recordingId)}/stop`, { method: 'POST', body: {} });
    rememberRecordingResult(snapshot);
    appendTerminal(`[app] Capture saved: ${formatRecordingCount(snapshot.lines)} lines, ${formatRecordingBytes(snapshot.bytes)} -> ${snapshot.path}`);
    updateSummary('Capture', `${formatRecordingBytes(snapshot.bytes)}`, snapshot.path);
  } catch (error) {
    appendTerminal(`[app] Stop capture failed: ${error.message}`);
  }
  await loadRecordings();
  renderSessionControls(state.sessionsCache);
}

/** Palette entry: start a capture on the active session, or stop its running one. */
async function toggleActiveRecording() {
  const running = recordingForSession(getActiveSessionInfo(state.sessionId));
  if (running) {
    await stopRecording(running.recordingId);
  } else {
    await startRecording(state.sessionId);
  }
}

function recordingForSession(session) {
  if (!session) return null;
  const list = state.recordings || [];
  const own = list.find((r) => r.sessionId === session.sessionId);
  if (own) return own;
  if (session.type === 'ssh' || session.type === 'telnet') return null;
  return list.find((r) => r.state === 'waiting' && r.type === 'serial' && r.port && r.port === session.port) || null;
}

function formatRecordingCount(value) {
  const n = Number(value) || 0;
  if (n < 1000) return String(n);
  if (n < 1e6) return `${(n / 1e3).toFixed(n < 1e4 ? 2 : 1)}K`;
  return `${(n / 1e6).toFixed(n < 1e7 ? 2 : 1)}M`;
}

function formatRecordingBytes(value) {
  let n = Number(value) || 0;
  const units = ['B', 'KB', 'MB', 'GB', 'TB'];
  let unit = 0;
  while (n >= 1024 && unit < units.length - 1) { n /= 1024; unit += 1; }
  return unit === 0 ? `${n} B` : `${n.toFixed(n < 10 ? 2 : 1)} ${units[unit]}`;
}

function formatRecordingDuration(ms) {
  const total = Math.max(0, Math.floor((Number(ms) || 0) / 1000));
  const h = Math.floor(total / 3600);
  const m = Math.floor((total % 3600) / 60);
  const s = total % 60;
  const pad = (v) => String(v).padStart(2, '0');
  return h ? `${h}:${pad(m)}:${pad(s)}` : `${pad(m)}:${pad(s)}`;
}

function recordingElapsedMs(recording) {
  if (!recording) return 0;
  const base = Number(recording.durationMs) || 0;
  if (recording.state === 'stopped' || !recording.fetchedAt) return base;
  return base + Math.max(0, Date.now() - recording.fetchedAt);
}

function recordingStatValues(recording) {
  return {
    lines: formatRecordingCount(recording.lines),
    bytes: formatRecordingBytes(recording.bytes),
    duration: formatRecordingDuration(recordingElapsedMs(recording)),
  };
}

/** Refreshes the numbers in place so a running capture does not repaint the buttons under the pointer. */
function updateRecordingStats() {
  if (!els.sessionCtrlCards?.querySelectorAll) return;
  for (const recording of state.recordings || []) {
    const values = recordingStatValues(recording);
    els.sessionCtrlCards.querySelectorAll(`[data-rec-stat][data-recording-id="${recording.recordingId}"]`).forEach((el) => {
      const key = el.getAttribute('data-rec-stat');
      if (values[key] !== undefined) el.textContent = values[key];
    });
  }
}

function recordingFileName(recording) {
  return String(recording?.path || '').split(/[/\\]/).pop() || '';
}

function recordingPanelHtml(recording, { stopped = false } = {}) {
  const id = escapeHtml(recording.recordingId || '');
  const values = recordingStatValues(recording);
  const stat = (key, label) => `
      <div class="rec-stat">
        <span class="rec-stat-value" data-rec-stat="${key}" data-recording-id="${id}">${escapeHtml(values[key])}</span>
        <span class="rec-stat-label">${label}</span>
      </div>`;
  const reconnects = Number(recording.reconnects) || 0;
  const reconnectNote = reconnects
    ? `<span class="rec-file-note">${reconnects} reconnect${reconnects === 1 ? '' : 's'}</span>`
    : '';
  return `
    <div class="rec-panel${stopped ? ' is-stopped' : ''}">
      <div class="rec-stats">
        ${stat('lines', 'Log Lines')}
        ${stat('bytes', 'Received')}
        ${stat('duration', 'Duration')}
      </div>
      <div class="rec-file" title="${escapeHtml(recording.path || '')}"><span class="rec-file-name">${escapeHtml(recordingFileName(recording))}</span>${reconnectNote}</div>
    </div>`;
}

function recordingBadgeHtml(recording, result) {
  if (recording?.state === 'recording') return '<span class="rec-badge is-recording">Recording</span>';
  if (recording?.state === 'waiting') return '<span class="rec-badge is-waiting" title="The port dropped; the capture resumes into the same file when it reconnects.">Waiting for device</span>';
  if (result) return '<span class="rec-badge is-saved">Saved</span>';
  return '';
}

function sessionParamsText(session) {
  if (session.type === 'ssh' || session.type === 'telnet') {
    const user = session.username ? `${session.username}@` : '';
    return `${String(session.type).toUpperCase()} · ${user}${session.host || session.port || ''}`;
  }
  if (!session.baudrate) return '';
  const frame = `${session.bytesize || 8}${String(session.parity || 'N').slice(0, 1).toUpperCase()}${session.stopbits || 1}`;
  return `${session.baudrate} baud · ${frame}`;
}

/** A capture whose session has gone (or is not the one on screen) still needs a Stop button. */
function detachedRecordingCardHtml(recording) {
  const id = escapeHtml(recording.recordingId);
  return `
    <div class="device-card rec-orphan-card" data-recording-card="${id}">
      <div class="device-card-head">
        <span class="device-card-name" title="${escapeHtml(recording.port || '')}">${escapeHtml(recording.port || recording.sessionId || '')}</span>
        ${recordingBadgeHtml(recording)}
      </div>
      ${recordingPanelHtml(recording)}
      <div class="device-card-body">
        <button class="device-card-action action-record-stop" data-recording-id="${id}">Stop Capture</button>
        <button class="device-card-action action-record-open" data-recording-id="${id}">Open Log</button>
      </div>
    </div>`;
}

function renderSessionControls(sessions) {
  if (!els.sessionCtrlCards) return;
  recordingState();
  const deduped = deduplicateSessions(sessions);

  // Only the active session gets a full card; the Sessions drawer lists the rest.
  var activeSession = state.sessionId
    ? deduped.find(function (s) { return s.sessionId === state.sessionId; })
    : null;
  const activeRecording = recordingForSession(activeSession);
  const others = state.recordings.filter((r) => r !== activeRecording);
  const othersHtml = others.map(detachedRecordingCardHtml).join('');

  if (!activeSession) {
    const note = deduped.length
      ? '<div class="empty-note">No session selected.<br>Click a session in the sidebar or Sessions drawer to view controls.</div>'
      : '<div class="empty-note">No active sessions.<br>Connect a device to see controls.</div>';
    els.sessionCtrlCards.innerHTML = note + othersHtml;
    return;
  }

  var sessionsToRender = [activeSession];

  els.sessionCtrlCards.innerHTML = sessionsToRender.map((session) => {
    const stateLabel = String(session.state || '').toLowerCase();
    const isConnected = stateLabel === 'connected';
    const isFailed = stateLabel === 'failed' || stateLabel === 'closed' || stateLabel === 'disconnected';
    const isRemote = session.type === 'ssh' || session.type === 'telnet';
    const sessionAlias = sessionAliasFor(session);
    const displayName = sessionAlias
      ? escapeHtml(sessionAlias)
      : isRemote
        ? `${escapeHtml(session.type || '')}://${escapeHtml(session.host || session.port || session.sessionId)}`
        : escapeHtml(session.port || session.sessionId);
    const stateText = escapeHtml(session.state || 'unknown');
    const typeBadge = isRemote ? `<span class="device-card-type-badge">${escapeHtml((session.type || '?').slice(0, 2).toUpperCase())}</span>` : '';
    const isActive = session.sessionId === state.sessionId;
    const errorText = String(session.lastError || '').trim();
    const errorHtml = errorText
      ? `<div class="device-card-error" title="${escapeHtml(errorText)}">${escapeHtml(errorText)}</div>`
      : '';
    
    // Determine action buttons based on state
    const sid = escapeHtml(session.sessionId);
    const recording = activeRecording;
    const result = recording ? null : state.recordingResults[String(session.port || session.sessionId)];
    let captureHtml = '';
    if (recording) {
      captureHtml = `
        <button class="device-card-action action-record-stop" data-device-sid="${sid}" data-recording-id="${escapeHtml(recording.recordingId)}">Stop Capture</button>
        <button class="device-card-action action-record-open" data-device-sid="${sid}">Open Log</button>`;
    } else if (isConnected) {
      captureHtml = `
        <button class="device-card-action action-record-start" data-device-sid="${sid}" title="Record every byte received from now until you stop, regardless of the terminal buffer">${iconMarkup('scan')}Start Capture</button>
        ${result ? `<button class="device-card-action action-record-open" data-device-sid="${sid}">Open Log</button>` : ''}`;
    }
    let actionsHtml = '';
    if (isConnected) {
      actionsHtml = `
        <button class="device-card-action action-disc" data-device-sid="${sid}">${iconMarkup('power')}Disconnect</button>
      `;
    } else if (isFailed) {
      actionsHtml = `
        <button class="device-card-action action-retry" data-device-sid="${sid}">${iconMarkup('refresh')}Retry</button>
        <button class="device-card-action action-remove" data-device-sid="${sid}">${iconMarkup('trash')}Remove</button>
      `;
    } else {
      actionsHtml = `
        <button class="device-card-action action-retry" data-device-sid="${sid}">${iconMarkup('refresh')}Retry</button>
        <button class="device-card-action action-remove" data-device-sid="${sid}">${iconMarkup('trash')}Remove</button>
      `;
    }
    const params = sessionParamsText(session);
    const shownRecording = recording || result;

    return `
    <div class="device-card${isActive ? ' is-active' : ''}${recording?.state === 'recording' ? ' is-recording' : ''}" data-device-sid="${sid}" role="button" tabindex="0">
      <div class="device-card-head">
        <span class="device-card-status ${escapeHtml(stateLabel)}"></span>
        ${typeBadge}
        <span class="device-card-name" title="${escapeHtml(liveSessionTargetName(session))}">${displayName}</span>
        <span class="device-card-state ${escapeHtml(stateLabel)}">${stateText}</span>
      </div>
      <div class="device-card-sub">
        <span class="device-card-params">${escapeHtml(params)}</span>
        ${recordingBadgeHtml(recording, result)}
      </div>
      ${shownRecording ? recordingPanelHtml(shownRecording, { stopped: !recording }) : ''}
      <div class="device-card-body">
        ${errorHtml}
        ${captureHtml ? `<div class="device-card-row">${captureHtml}</div>` : ''}
        <div class="device-card-row">${actionsHtml}</div>
      </div>
    </div>
    `;
  }).join('') + othersHtml;
}


const STALE_SESSION_STATES = new Set(['failed', 'closed', 'disconnected']);

function isLiveSession(session) {
  return !STALE_SESSION_STATES.has(String(session?.state || '').toLowerCase());
}

function deduplicateSessions(sessions) {
  if (!Array.isArray(sessions) || !sessions.length) return [];
  // Every live session is its own instance and always shown: one endpoint can
  // hold several at once (SSH/Telnet/ADB shells to the same target), and one
  // still connecting -- e.g. sitting at its login prompt -- is exactly the one
  // the user is looking at. Only dead sessions are collapsed: per endpoint they
  // hide behind any live one, and with none live only the latest is kept.
  const byPort = new Map();
  for (const session of sessions) {
    const port = session.port || session.sessionId;
    if (!byPort.has(port)) byPort.set(port, []);
    byPort.get(port).push(session);
  }
  const result = [];
  for (const group of byPort.values()) {
    const live = group.filter(isLiveSession);
    if (live.length) {
      result.push(...live);
    } else {
      result.push(group.reduce((latest, s) => (String(s.sessionId) > String(latest.sessionId) ? s : latest)));
    }
  }
  return result;
}

/** " · #abc123" when another listed session shares this one's endpoint, so
    instances of the same target stay tellable apart; '' otherwise. */
function sessionInstanceTag(session, sessions, separator = ' · ') {
  const key = liveSessionOrderKey(session);
  const twins = (sessions || []).filter((item) => liveSessionOrderKey(item) === key).length;
  return twins > 1 ? `${separator}#${String(session.sessionId).slice(-6)}` : '';
}

async function requestJson(pathname, options = {}) {
  const timeoutMs = Math.max(0, Number(options.timeoutMs) || 0);
  const controller = timeoutMs > 0 ? new AbortController() : null;
  const timer = controller ? setTimeout(() => controller.abort(), timeoutMs) : null;
  try {
    const response = await fetch(`${apiBaseUrl}${pathname}`, {
      method: options.method || 'GET',
      headers: authHeaders({
        'content-type': 'application/json',
        'x-probex-client': 'desktop-renderer',
      }),
      body: options.body ? JSON.stringify(options.body) : undefined,
      signal: options.signal || controller?.signal,
    });
    const payload = await response.json();
    if (!response.ok || payload.error) {
      // Two error shapes reach here: the structured `{error: {code, message}}` the
      // backend uses for refusals, and the flat `{error: "usb tree failed",
      // message: "..."}` the desktop-only routes use. Reading only the first turned
      // every failure of those routes into a bare "HTTP 500", dropping the sentence
      // the backend wrote on purpose -- including the node-not-found message that
      // lists the ports you can actually open.
      const error = new Error(payload.error?.message || payload.message || `HTTP ${response.status}`);
      // Callers that have to tell one refusal from another (SESSION_BUSY vs a
      // dead app) need the code, not just the sentence.
      error.code = payload.error?.code || '';
      error.status = response.status;
      throw error;
    }
    return payload;
  } catch (error) {
    if (controller?.signal.aborted && error?.name === 'AbortError') {
      throw new Error(options.timeoutMessage || `Request timed out after ${Math.round(timeoutMs / 1000)}s.`);
    }
    throw error;
  } finally {
    if (timer !== null) clearTimeout(timer);
  }
}

// ── iPerf3 ───────────────────────────────────────────────────────────────
//
// The page is a measurement workflow, not a form: environment → data path →
// settings → live result → record. Two rules decide what it shows.
//
//   * The app measures nothing itself. Every number comes from iperf3's JSON
//     or text output, the command that produced it is on screen, and the
//     analysis is the server's (iperf-model.js) — the renderer formats and
//     arranges, it does not reinterpret.
//   * A number is shown next to the direction it belongs to. The flow chips in
//     the result are named "client → server" / "server → client"; the path card
//     says which end is this machine. Nothing here calls a direction "up" or
//     "down" without the endpoints saying so.

// The two flow series. Validated categorical slots 1 and 2 (blue, orange) on
// this dark surface; the same values are in styles-iperf.css, and the legend and
// chart read them from here so the two cannot drift.
const IPERF_FLOW_COLORS = { forward: '#338ced', backward: '#e76624', combined: '#8b99ac' };

const IPERF_FLOW_LABELS = {
  clientToServer: 'Client → server',
  serverToClient: 'Server → client',
};

function iperfElements() {
  return els;
}

function bindIperfUi() {
  els.iperfStatusBtn?.addEventListener('click', () => void refreshIperfStatus());
  els.iperfSetupToggle?.addEventListener('click', () => setIperfSetupCollapsed(!iperfState().setupCollapsed));
  els.iperfRunbarStop?.addEventListener('click', () => stopIperfTest());
  els.iperfGetBtn?.addEventListener('click', () => void startIperfInstall(''));
  els.iperfGetZip?.addEventListener('click', () => void pickIperfInstallZip());
  els.iperfRunBtn?.addEventListener('click', () => void runIperfTest());
  els.iperfStopBtn?.addEventListener('click', () => stopIperfTest());
  els.iperfParseJson?.addEventListener('click', () => void parseIperfJsonReport());
  els.iperfClear?.addEventListener('click', () => clearIperfReport());
  els.iperfCopyReport?.addEventListener('click', () => void copyIperfReport());
  els.iperfDownloadReport?.addEventListener('click', () => downloadIperfReport());
  els.iperfSaveReport?.addEventListener('click', () => void saveIperfReport());
  els.iperfOpenExports?.addEventListener('click', () => void openIperfExports());
  els.iperfCopyCommand?.addEventListener('click', () => {
    writeClipboardText(String(state.iperf.command || ''));
    setIperfRunStatus('Command copied', 'ok');
  });
  els.iperfCopyPeer?.addEventListener('click', () => {
    writeClipboardText(String(state.iperf.peerCommand || ''));
    setIperfRunStatus('Peer command copied', 'ok');
  });
  els.iperfProbeBtn?.addEventListener('click', () => void probeIperfPeer());
  els.iperfChartTableToggle?.addEventListener('click', () => setIperfChartTableVisible(!state.iperf.chartTable));
  els.iperfChartReset?.addEventListener('click', () => resetIperfChartView());
  bindIperfChartInteractions();
  els.iperfConsoleClear?.addEventListener('click', () => clearIperfConsole('Output of the next run appears here.'));
  els.iperfConsoleCopy?.addEventListener('click', () => {
    writeClipboardText(iperfState().consoleText.join(''));
    setIperfRunStatus('Output copied', 'ok');
  });
  els.iperfMonitorSample?.addEventListener('click', () => void sampleIperfMonitorNow());
  els.iperfMonitorDevices?.addEventListener('click', () => void refreshIperfAdbDevices());
  els.iperfMonitorSerial?.addEventListener('change', () => {
    iperfState().monitorSerial = String(els.iperfMonitorSerial.value || '');
    saveIperfForm();
  });
  for (const element of [
    els.iperfMonitorEnabled, els.iperfMonitorSource, els.iperfMonitorInterval,
    els.iperfMonitorProcesses, els.iperfMonitorCommand,
  ]) {
    element?.addEventListener('change', () => {
      syncIperfMonitorControls();
      saveIperfForm();
    });
  }
  // Every input that changes the path or the command redraws the summary, so
  // what is about to be sent is always the thing on screen.
  for (const element of [
    els.iperfRole, els.iperfBind, els.iperfHost, els.iperfPort, els.iperfRemoteLabel,
    els.iperfLink, els.iperfDirection, els.iperfProtocol, els.iperfDuration, els.iperfInterval,
    els.iperfParallel, els.iperfBitrate, els.iperfOmit, els.iperfTitle, els.iperfZerocopy,
  ]) {
    element?.addEventListener('change', () => {
      syncIperfCommand();
      saveIperfForm();
    });
    element?.addEventListener('input', () => {
      syncIperfCommand();
    });
  }
  // Enter in a text field starts the test, like submitting a form.
  for (const element of [
    els.iperfHost, els.iperfPort, els.iperfRemoteLabel, els.iperfLink, els.iperfDuration,
    els.iperfInterval, els.iperfParallel, els.iperfBitrate, els.iperfOmit, els.iperfTitle,
  ]) {
    element?.addEventListener('keydown', (event) => {
      if (event.key !== 'Enter' || event.isComposing || iperfState().running) return;
      event.preventDefault();
      void runIperfTest();
    });
  }
  restoreIperfForm();
  syncIperfMonitorControls();
}

function iperfState() {
  state.iperf = state.iperf || {
    statusChecked: false,
    available: false,
    status: null,
    running: false,
    controller: null,
    lastAnalysis: null,
    lastReport: '',
    lastCommand: '',
    lastPath: null,
    liveSeries: [],
    liveStartedAt: 0,
    liveDurationMs: 0,
    chartTable: false,
    chartView: null,
    chartOptions: null,
    chartModel: null,
    chartDrag: null,
    chartBound: false,
    setupCollapsed: false,
    lastError: '',
    consoleText: [],
    consoleHtml: [],
    consoleTimer: null,
    progressTimer: null,
    monitorSerial: '',
    monitorSamples: [],
    monitorDevicesLoaded: false,
    phase: 'idle',
    runToken: 0,
    runId: '',
    runBody: null,
    stopRequested: false,
    stopTimer: null,
    liveRenderTimer: null,
  };
  return state.iperf;
}

function setIperfSetupCollapsed(collapsed) {
  const iperf = iperfState();
  iperf.setupCollapsed = Boolean(collapsed);
  els.iperfStage?.classList.toggle('is-setup-collapsed', iperf.setupCollapsed);
  els.iperfSetupColumn?.classList.toggle('hidden', iperf.setupCollapsed);
  els.iperfSetupToggle?.setAttribute('aria-expanded', String(!iperf.setupCollapsed));
  if (els.iperfSetupToggle) {
    els.iperfSetupToggle.textContent = iperf.setupCollapsed ? 'Show setup' : 'Collapse setup';
  }
}

function syncIperfOutputLayout() {
  const monitorVisible = Boolean(els.iperfMonitorCard && !els.iperfMonitorCard.classList.contains('hidden'));
  els.iperfOutputColumn?.classList.toggle('has-live-monitor', monitorVisible);
}

function setIperfRunbarState(text, tone) {
  if (!els.iperfRunbarState) return;
  els.iperfRunbarState.textContent = String(text || '');
  els.iperfRunbarState.classList.toggle('is-running', tone === 'running');
  els.iperfRunbarState.classList.toggle('is-ok', tone === 'ok');
  els.iperfRunbarState.classList.toggle('is-error', tone === 'error');
}

function setIperfRunbarPath(body = iperfRequestBody()) {
  if (!els.iperfRunbarPath) return;
  if (body.mode === 'server') {
    const local = body.bind || (iperfState().localAddresses || [])[0]?.address || 'this machine';
    els.iperfRunbarPath.textContent = `Peer client → ${local}:${body.port}`;
    return;
  }
  const direction = body.direction === 'reverse' ? '← reverse'
    : body.direction === 'bidir' ? '↔ bidirectional' : '→ forward';
  els.iperfRunbarPath.textContent = `This machine ${direction} ${body.host || '<peer>'}:${body.port} · ${body.duration}s × ${body.parallel}`;
}

function setIperfRunbarThroughput(bits) {
  if (els.iperfRunbarThroughput) {
    els.iperfRunbarThroughput.textContent = Number(bits) > 0 ? formatIperfBits(bits) : '—';
  }
}

function setIperfRunbarMonitor(sample) {
  if (els.iperfRunbarCpu) {
    els.iperfRunbarCpu.textContent = sample?.ok ? formatIperfCpu(sample.cpuUsed) : '—';
  }
  if (els.iperfRunbarWatch) {
    const watched = (sample?.watched || []).filter((entry) => entry.found);
    els.iperfRunbarWatch.textContent = watched.length
      ? watched.slice(0, 3).map((entry) => `${entry.name} ${formatIperfCpu(entry.cpu)}`).join(' · ')
      : (sample?.source ? `${sample.source} · no watched process` : '');
  }
}

function clearIperfRunbarVitals() {
  setIperfRunbarThroughput(0);
  if (els.iperfRunbarCpu) els.iperfRunbarCpu.textContent = '—';
  if (els.iperfRunbarWatch) els.iperfRunbarWatch.textContent = '';
}

// ── environment ──────────────────────────────────────────────────────

async function refreshIperfStatus() {
  const iperf = iperfState();
  setIperfStatus('Checking iperf3…', 'muted');
  setIperfEnv('pending', 'Checking iperf3…');
  try {
    const status = await requestJson('/api/iperf/status');
    iperf.statusChecked = true;
    iperf.available = status.available === true;
    iperf.status = status;
    renderIperfEnvironment(status);
    const versionText = status.versionInfo?.text || status.version || '';
    // The badges stay short; the full reason is said once, in the strip.
    if (status.available) {
      const recommended = status.versionInfo?.recommended === false
        ? ' · older than 3.7: live per-second progress may be unavailable'
        : '';
      setIperfStatus(versionText ? `iperf3 ready · ${versionText}` : 'iperf3 ready', 'ok');
      const source = {
        managed: ' · managed by probeX',
        local: ' · beside probeX',
        env: ' · PROBEX_IPERF3',
      }[status.source] || '';
      setIperfEnv('ok', `${versionText || 'iperf3'}${source} · ${status.executable}${recommended}`, status.versionInfo?.recommended === false ? 'warn' : 'ok');
    } else {
      setIperfStatus('iperf3 unavailable', 'error');
      setIperfEnv('error', status.message || 'iperf3 was not found on PATH');
    }
  } catch (error) {
    iperf.statusChecked = false;
    setIperfStatus('Check failed', 'error');
    setIperfEnv('error', `Environment check failed: ${error.message}`);
  }
  syncIperfCommand();
}

function setIperfEnv(level, detail, tone) {
  if (els.iperfEnv) {
    els.iperfEnv.classList.toggle('is-ok', level === 'ok' && tone !== 'warn');
    els.iperfEnv.classList.toggle('is-warn', level === 'warn' || tone === 'warn');
    els.iperfEnv.classList.toggle('is-error', level === 'error');
  }
  if (els.iperfEnvDetail) {
    els.iperfEnvDetail.textContent = String(detail || '');
    els.iperfEnvDetail.title = String(detail || '');
  }
}

// ── form persistence ─────────────────────────────────────────────────

const IPERF_FORM_STORAGE_KEY = 'probex.iperf.form';
const IPERF_FORM_FIELDS = [
  'iperfRole', 'iperfHost', 'iperfPort', 'iperfRemoteLabel', 'iperfLink', 'iperfDirection',
  'iperfProtocol', 'iperfDuration', 'iperfInterval', 'iperfParallel', 'iperfBitrate',
  'iperfOmit', 'iperfTitle', 'iperfZerocopy',
  'iperfMonitorEnabled', 'iperfMonitorSource', 'iperfMonitorInterval', 'iperfMonitorProcesses',
  'iperfMonitorCommand',
];

function saveIperfForm() {
  const values = {};
  for (const key of IPERF_FORM_FIELDS) {
    const element = els[key];
    if (!element) continue;
    values[key] = element.type === 'checkbox' ? Boolean(element.checked) : String(element.value ?? '');
  }
  // The adb serial is kept apart: its options arrive later, from adb itself.
  values.monitorSerial = String(iperfState().monitorSerial || '');
  try { window.localStorage?.setItem(IPERF_FORM_STORAGE_KEY, JSON.stringify(values)); } catch { /* storage unavailable */ }
}

function restoreIperfForm() {
  let values = null;
  try { values = JSON.parse(window.localStorage?.getItem(IPERF_FORM_STORAGE_KEY) || 'null'); } catch { values = null; }
  if (!values || typeof values !== 'object') return;
  if (typeof values.monitorSerial === 'string') iperfState().monitorSerial = values.monitorSerial;
  for (const key of IPERF_FORM_FIELDS) {
    const element = els[key];
    if (!element || !(key in values)) continue;
    if (element.type === 'checkbox') {
      element.checked = Boolean(values[key]);
    } else if (element.tagName === 'SELECT') {
      // A saved value the select no longer offers is ignored, not forced in.
      const value = String(values[key]);
      if (Array.from(element.options || []).some((option) => option.value === value)) element.value = value;
    } else {
      element.value = String(values[key]);
    }
  }
}

function renderIperfEnvironment(status) {
  const iperf = iperfState();
  // The helper tools are what the endpoint choices depend on: ssh for a remote
  // endpoint, adb for a device endpoint. Saying which is missing is more useful
  // than disabling the control with no explanation.
  if (els.iperfEnvHelpers) {
    const helpers = status.helpers || {};
    const parts = [
      ['ssh', helpers.ssh],
      ['sshpass', helpers.sshpass],
      ['adb', helpers.adb],
    ].map(([name, present]) => `<span class="${present ? 'iperf-helper-ok' : 'iperf-helper-missing'}" title="${escapeHtml(name + (present ? ' found' : ' not found'))}">${escapeHtml(name)}${present ? '' : ' ✗'}</span>`);
    els.iperfEnvHelpers.innerHTML = parts.join('');
  }
  renderIperfManaged(status);
  if (els.iperfInstall) {
    const show = status.available === false && status.install;
    els.iperfInstall.classList.toggle('hidden', !show);
    if (show) renderIperfInstallPlan(status.install);
  }
  // The local-address picker: "Auto" plus every non-loopback IPv4, interface
  // first because that is how the user thinks about which NIC to bind.
  if (els.iperfBind) {
    const current = String(els.iperfBind.value || '');
    const options = ['<option value="">Auto</option>'].concat(
      (status.localAddresses || []).map((entry) => `<option value="${escapeHtml(entry.address)}">${escapeHtml(entry.name)} · ${escapeHtml(entry.address)}</option>`)
    );
    els.iperfBind.innerHTML = options.join('');
    els.iperfBind.value = (status.localAddresses || []).some((entry) => entry.address === current) ? current : '';
  }
  iperfState().localAddresses = status.localAddresses || [];
}

// ── probeX-managed iperf3 (Windows) ──────────────────────────────────

// 3.17 added --json-stream; with it results arrive per interval, so anything
// older is worth replacing.
function iperfManagedOffer(status) {
  const managed = status?.managed;
  if (!managed?.supported) return '';
  if (status.source === 'managed') return '';
  const stuck = (status.skipped || []).find((entry) => entry.source === 'managed');
  if (stuck) {
    const fallback = status.available ? ` Using ${status.executable} for now.` : '';
    return `The downloaded iperf3 did not respond.${fallback} ${stuck.message}`;
  }
  if (!status.available) return 'No usable iperf3 was found. probeX can download iperf3 3.22.1 (1.2 MB) into its data folder.';
  const info = status.versionInfo || {};
  const old = Number(info.major) < 3 || (Number(info.major) === 3 && Number(info.minor) < 17);
  return old ? 'This iperf3 is too old to report results live. probeX can download iperf3 3.22.1 (1.2 MB) into its data folder.' : '';
}

function renderIperfManaged(status) {
  const iperf = iperfState();
  const managed = status?.managed || {};
  const busy = managed.phase === 'downloading' || managed.phase === 'installing' || managed.phase === 'verifying';
  const offer = iperfManagedOffer(status);
  if (!els.iperfGet) return;
  els.iperfGet.classList.toggle('hidden', !offer && !busy && !iperf.installError);
  const stuck = (status?.skipped || []).some((entry) => entry.source === 'managed');
  els.iperfGet.classList.toggle('is-error', (Boolean(iperf.installError) || stuck) && !busy);
  if (els.iperfGetBtn) {
    els.iperfGetBtn.disabled = busy;
    els.iperfGetBtn.textContent = iperf.installError && !busy ? 'Retry' : stuck ? 'Reinstall' : 'Download';
  }
  if (els.iperfGetZip) {
    els.iperfGetZip.disabled = busy;
    els.iperfGetZip.classList.toggle('hidden', !window.probexDesktop?.showOpenDialog);
  }
  const total = Number(managed.total) || 0;
  const percent = managed.phase === 'installing' ? 100
    : total > 0 ? Math.min(100, Math.round((Number(managed.received) || 0) * 100 / total)) : 0;
  els.iperfGetProgress?.classList.toggle('hidden', !busy);
  if (els.iperfGetBar) els.iperfGetBar.style.width = `${percent}%`;
  if (els.iperfGetNote) {
    els.iperfGetNote.textContent = busy
      ? (managed.phase === 'installing' ? 'Verifying and unpacking…'
        : managed.phase === 'verifying' ? 'Checking that Windows can start iperf3…'
          : `Downloading… ${percent}%`)
      : (iperf.installError || offer);
  }
}

async function pickIperfInstallZip() {
  if (!window.probexDesktop?.showOpenDialog) return;
  const result = await window.probexDesktop.showOpenDialog({
    title: 'Choose iperf-3.22.1-win64.zip',
    properties: ['openFile'],
    filters: [{ name: 'Zip', extensions: ['zip'] }],
  });
  const path = result?.filePaths?.[0];
  if (path) await startIperfInstall(path);
}

async function startIperfInstall(zipPath) {
  const iperf = iperfState();
  if (iperf.installing) return;
  iperf.installing = true;
  iperf.installError = '';
  try {
    let managed = await requestJson('/api/iperf/install', {
      method: 'POST',
      body: zipPath ? { zipPath } : {},
    });
    while (managed.phase === 'downloading' || managed.phase === 'installing' || managed.phase === 'verifying') {
      renderIperfManaged({ ...(iperf.status || {}), managed });
      await new Promise((resolve) => setTimeout(resolve, 400));
      managed = await requestJson('/api/iperf/install');
    }
    if (managed.phase === 'error') throw new Error(managed.message || 'iperf3 install failed');
    showEditorToast(managed.message || 'iperf3 installed', 'success');
    await refreshIperfStatus();
  } catch (error) {
    iperf.installError = String(error?.message || error);
    renderIperfManaged(iperf.status || {});
  } finally {
    iperf.installing = false;
  }
}

function renderIperfInstallPlan(plan) {
  if (els.iperfInstallNote) els.iperfInstallNote.textContent = plan.note || '';
  if (!els.iperfInstallCommands) return;
  els.iperfInstallCommands.innerHTML = (plan.commands || []).map((entry) => {
    if (!entry.command) {
      return `<div class="iperf-install-command">`
        + `<span class="iperf-install-command-label">${escapeHtml(entry.label)}</span>`
        + `<span class="iperf-install-command-note">${escapeHtml(entry.note || '')}</span>`
        + `</div>`;
    }
    return `<div class="iperf-install-command">`
      + `<span class="iperf-install-command-label">${escapeHtml(entry.label)}</span>`
      + `<code>${escapeHtml(entry.command)}</code>`
      + `<button class="icon-btn" type="button" data-iperf-copy-install="${escapeHtml(entry.command)}" title="Copy command"><svg class="icon"><use href="#i-copy"/></svg></button>`
      + (entry.note ? `<span class="iperf-install-command-note">${escapeHtml(entry.note)}</span>` : '')
      + `</div>`;
  }).join('');
  els.iperfInstallCommands.querySelectorAll?.('[data-iperf-copy-install]').forEach((button) => {
    button.addEventListener('click', () => writeClipboardText(button.getAttribute('data-iperf-copy-install') || ''));
  });
}

function setIperfStatus(text, level) {
  const value = String(text || '');
  for (const element of [els.iperfStatus, els.iperfHeadStatus]) {
    if (!element) continue;
    element.textContent = value;
    element.classList.toggle('is-error', level === 'error');
    element.classList.toggle('is-ok', level === 'ok');
    element.classList.toggle('is-muted', level === 'muted');
  }
}

// ── data path and command ────────────────────────────────────────────

/** The request body for /api/iperf/*, shared by the run, the preview and the probe. */
function iperfRequestBody() {
  const protocol = String(els.iperfProtocol?.value || 'tcp');
  const direction = String(els.iperfDirection?.value || 'forward');
  const mode = String(els.iperfRole?.value || 'client') === 'server' ? 'server' : 'client';
  const body = {
    mode,
    role: mode,
    host: String(els.iperfHost?.value || '').trim(),
    remoteLabel: String(els.iperfRemoteLabel?.value || '').trim(),
    link: String(els.iperfLink?.value || '').trim(),
    port: Number(els.iperfPort?.value || 5201),
    bind: String(els.iperfBind?.value || '').trim(),
    protocol,
    direction,
    duration: Number(els.iperfDuration?.value || 10),
    interval: Number(els.iperfInterval?.value || 1),
    parallel: Number(els.iperfParallel?.value || 1),
    omit: Number(els.iperfOmit?.value || 0),
    title: String(els.iperfTitle?.value || '').trim(),
    zerocopy: Boolean(els.iperfZerocopy?.checked),
  };
  if (mode === 'server') {
    // The server form waits for one client and stops; a long-lived listener is
    // a different tool (the CLI / iperfctl), not this page's job.
    body.oneOff = true;
    body.waitTimeoutMs = Math.max(60000, (Number(body.duration) || 10) * 60000);
    delete body.direction;
  }
  const bitrate = String(els.iperfBitrate?.value || '').trim();
  if (protocol === 'udp' && bitrate) body.bitrate = bitrate;
  // A TCP run with a bitrate is a rate limit, not an error — iperf3 accepts -b
  // there too, so it is passed through only when the user typed one.
  if (protocol !== 'udp' && bitrate && body.rateLimit !== false) body.bitrate = bitrate;
  const monitor = iperfMonitorSpec();
  if (monitor) body.monitor = monitor;
  return body;
}

/**
 * Redraws the path summary and both command previews.
 *
 * The client argv is built here as a *preview* only; the server builds the
 * authoritative argv and returns it in the `started` event, which then replaces
 * this text. Keeping a preview means the user can inspect the command before a
 * test starts, which is the point of showing it at all.
 */
function syncIperfCommand() {
  const body = iperfRequestBody();
  const isServer = body.mode === 'server';
  if (els.iperfDirection) els.iperfDirection.disabled = isServer;
  if (els.iperfBitrateLabel) els.iperfBitrateLabel.textContent = body.protocol === 'udp' ? 'UDP bitrate' : 'Rate limit (optional)';
  const local = (iperfState().localAddresses || [])[0] || null;
  const localText = body.bind || (local ? local.address : 'this machine');
  const peerText = body.host || (isServer ? '<peer address>' : '<peer host>');
  if (isServer) {
    setIperfPathSummary(`<strong>Peer client</strong> → <strong>this machine (server)</strong> · ${escapeHtml(peerText)} → ${escapeHtml(localText)}`);
  } else if (body.direction === 'bidir') {
    setIperfPathSummary(`<strong>Client</strong> ↔ <strong>Server</strong> · this machine ↔ ${escapeHtml(peerText)} · both directions at once`);
  } else if (body.direction === 'reverse') {
    setIperfPathSummary(`<strong>Server → client</strong> · ${escapeHtml(peerText)} → this machine · <span class="iperf-path-dir">reverse</span>`);
  } else {
    setIperfPathSummary(`<strong>Client → server</strong> · this machine → ${escapeHtml(peerText)} · <span class="iperf-path-dir">forward</span>`);
  }
  const command = iperfPreviewCommand(body);
  const peer = iperfPreviewPeerCommand(body);
  if (els.iperfCommand) els.iperfCommand.textContent = command;
  if (els.iperfPeerCommand) els.iperfPeerCommand.textContent = peer;
  iperfState().command = command;
  iperfState().peerCommand = peer;
  setIperfRunbarPath(body);
  if (els.iperfProbeBtn) els.iperfProbeBtn.disabled = isServer || !body.host;
}

function setIperfPathSummary(html) {
  if (els.iperfPathSummary) els.iperfPathSummary.innerHTML = html;
}

function iperfPreviewArgs(body) {
  const args = body.mode === 'server' ? ['-s', '-1'] : ['-c', body.host || '<peer>'];
  args.push('-J', '-p', String(body.port));
  if (body.mode !== 'server') {
    args.push('-t', String(body.duration), '-i', String(body.interval));
    if (body.parallel > 1) args.push('-P', String(body.parallel));
    if (body.omit > 0) args.push('-O', String(body.omit));
    if (body.protocol === 'udp') args.push('-u');
    if (body.protocol === 'sctp') args.push('--sctp');
    if (body.bitrate) args.push('-b', body.bitrate);
    if (body.direction === 'bidir') args.push('--bidir');
    else if (body.direction === 'reverse') args.push('-R');
    if (body.zerocopy) args.push('-Z');
    if (body.title) args.push('-T', body.title);
  }
  if (body.bind) args.push('-B', body.bind);
  return args;
}

function iperfPreviewCommand(body) {
  return ['iperf3'].concat(iperfPreviewArgs(body)).map(iperfShellArg).join(' ');
}

/** The command the peer must run — the other half of the path. */
function iperfPreviewPeerCommand(body) {
  if (body.mode === 'server') {
    const local = body.bind || ((iperfState().localAddresses || [])[0] || {}).address || '<this-machine-ip>';
    const args = ['-c', local, '-p', String(body.port), '-t', String(body.duration)];
    if (body.parallel > 1) args.push('-P', String(body.parallel));
    if (body.protocol === 'udp') {
      args.push('-u');
      if (body.bitrate) args.push('-b', body.bitrate);
    } else if (body.protocol === 'sctp') {
      args.push('--sctp');
    }
    if (body.direction === 'reverse') args.push('-R');
    if (body.direction === 'bidir') args.push('--bidir');
    return ['iperf3'].concat(args).map(iperfShellArg).join(' ');
  }
  const args = ['-s', '-p', String(body.port)];
  if (body.protocol === 'sctp') args.push('--sctp');
  return ['iperf3'].concat(args).map(iperfShellArg).join(' ');
}

function iperfShellArg(value) {
  const text = String(value);
  return /^[A-Za-z0-9_./:=+@%-]+$/.test(text) ? text : `'${text.replace(/'/g, `'\\''`)}'`;
}

async function probeIperfPeer() {
  const body = iperfRequestBody();
  if (!body.host) {
    setIperfProbeStatus('Enter the peer host first.', 'error');
    els.iperfHost?.focus();
    return;
  }
  setIperfProbeStatus('Probing…', 'muted');
  try {
    const result = await requestJson('/api/iperf/probe', {
      method: 'POST',
      body: { host: body.host, port: body.port, connectTimeoutMs: 3000 },
    });
    const tone = result.listening ? 'ok' : (result.reachable ? 'warn' : 'error');
    const latency = Number.isFinite(result.latencyMs) ? ` · ${result.latencyMs} ms` : '';
    setIperfProbeStatus(`${result.message}${latency}`, tone);
  } catch (error) {
    setIperfProbeStatus(`Probe failed: ${error.message}`, 'error');
  }
}

function setIperfProbeStatus(text, tone) {
  if (!els.iperfProbeStatus) return;
  els.iperfProbeStatus.textContent = String(text || '');
  els.iperfProbeStatus.classList.toggle('is-ok', tone === 'ok');
  els.iperfProbeStatus.classList.toggle('is-warn', tone === 'warn');
  els.iperfProbeStatus.classList.toggle('is-error', tone === 'error');
}

// ── run ──────────────────────────────────────────────────────────────

async function runIperfTest() {
  const iperf = iperfState();
  if (iperf.running || (iperf.phase && iperf.phase !== 'idle')) return;
  if (!iperf.statusChecked) await refreshIperfStatus();
  if (iperf.statusChecked && !iperf.available) {
    // Say why up front instead of letting the spawn fail mid-run.
    renderIperfError(`iperf3 cannot run on this machine: ${iperf.status?.message || 'not found'}`);
    setIperfRunStatus('iperf3 unavailable', 'error');
    return;
  }
  const body = iperfRequestBody();
  if (body.mode === 'client' && !body.host) {
    renderIperfError('Server Host is required.');
    els.iperfHost?.focus();
    return;
  }
  if (body.mode === 'server' && !body.host) {
    // A server needs no host, but the peer command needs to name this machine;
    // without an address the page would show a command the peer cannot use.
    const local = body.bind || ((iperf.localAddresses || [])[0] || {}).address || '';
    if (!local) {
      renderIperfError('Pick a local address first: the peer needs one to connect to.');
      els.iperfBind?.focus();
      return;
    }
  }
  startIperfRun(body);
}

// The run is one state machine. `phase` alone decides which buttons work;
// `finishIperfRun` is the only place a run ends, so every surface (status,
// progress, result card, console, monitor) is settled together. Each run gets
// a token: events from a run that already ended are ignored, so Stop → Run in
// quick succession cannot paint the old run over the new one.
function setIperfPhase(phase, text, tone) {
  const iperf = iperfState();
  iperf.phase = phase;
  iperf.running = phase !== 'idle';
  const busy = phase !== 'idle';
  if (els.iperfRunBtn) els.iperfRunBtn.disabled = busy;
  if (els.iperfParseJson) els.iperfParseJson.disabled = busy;
  if (els.iperfStopBtn) {
    els.iperfStopBtn.classList.toggle('hidden', !busy);
    els.iperfStopBtn.disabled = phase === 'stopping';
    els.iperfStopBtn.textContent = phase === 'stopping' ? 'Stopping…' : 'Stop';
  }
  if (els.iperfRunbarStop) {
    els.iperfRunbarStop.classList.toggle('hidden', !busy);
    els.iperfRunbarStop.disabled = phase === 'stopping';
    els.iperfRunbarStop.textContent = phase === 'stopping' ? 'Stopping…' : 'Stop';
  }
  if (text !== undefined) setIperfRunStatus(text, tone || (busy ? 'running' : ''));
}

function startIperfRun(body) {
  const iperf = iperfState();
  const token = (iperf.runToken || 0) + 1;
  iperf.runToken = token;
  iperf.runId = '';
  iperf.runBody = body;
  iperf.stopRequested = false;
  iperf.lastError = '';
  iperf.liveSeries = [];
  iperf.chartView = null;
  iperf.lastLiveBits = 0;
  iperf.liveStartedAt = Date.now();
  iperf.liveDurationMs = Math.max(1000, (Number(body.duration) || 10) * 1000);
  clearIperfRunbarVitals();
  setIperfRunbarPath(body);
  setIperfSetupCollapsed(true);
  setIperfPhase('starting', body.mode === 'server' ? 'Starting server…' : `Connecting to ${body.host}:${body.port}…`);
  renderIperfEmptyResult('Test running…');
  if (els.iperfResultMeta) els.iperfResultMeta.textContent = 'Starting…';
  showIperfProgress(0, body.mode === 'server' ? 'Waiting for the peer…' : 'Connecting…');
  clearIperfConsole('');
  resetIperfMonitorView(Boolean(body.monitor));
  if (body.monitor) setIperfMonitorStatus('Waiting for the first sample…', 'running');
  if (els.iperfConsoleMeta) els.iperfConsoleMeta.textContent = 'Starting…';
  const controller = new AbortController();
  iperf.controller = controller;
  let terminalEvent = null;
  const current = () => iperfState().runToken === token;
  requestSseStream('/api/iperf/stream', body, {
    signal: controller.signal,
    onEvent(event, data) {
      if (!current()) return;
      if (event === 'started') {
        iperf.runId = String(data?.runId || '');
        iperf.lastPath = data?.path || null;
        if (data?.commandText && els.iperfCommand) els.iperfCommand.textContent = data.commandText;
        appendIperfConsole('command', `$ ${data?.commandText || 'iperf3'}\n`);
        if (!data?.live) {
          // Old Windows builds (3.1.x) cannot flush per interval into a pipe:
          // the numbers only arrive when iperf3 exits. Say so instead of
          // leaving an empty console looking broken.
          appendIperfConsole('note', 'This iperf3 has no --forceflush, so its output is buffered and arrives when the test ends. iperf3 3.7+ streams it live.\n');
        }
        if (els.iperfConsoleMeta) {
          els.iperfConsoleMeta.textContent = data?.mode === 'text-pty' ? 'Live · via terminal' : (data?.live ? 'Live' : 'Buffered by iperf3');
        }
        if (iperf.stopRequested) {
          // Stop was pressed before the id was known; deliver it now.
          void requestIperfStop(token);
          return;
        }
        if (body.mode === 'server') {
          setIperfPhase('running', `Listening on port ${body.port} · waiting for the peer`);
          showIperfProgress(0, 'Waiting for the peer…');
        } else {
          // Spawning iperf3 only proves that the process exists. The test has
          // not started carrying traffic until the server accepts the control
          // connection; a refused or timed-out connection must not advance a
          // duration clock that makes the run look active.
          setIperfPhase('running', `Connecting to ${body.host}:${body.port}…`);
          showIperfProgress(0, 'Connecting…');
        }
        return;
      }
      if (event === 'output') {
        if (data?.text) appendIperfConsole(data.stream === 'stderr' ? 'stderr' : 'stdout', String(data.text));
        if (body.mode === 'server' && !iperf.progressTimer && iperf.phase === 'running' && data?.stream === 'stdout'
          && /Accepted connection|connected to/i.test(String(data.text))) {
          setIperfRunStatus('Peer connected · running', 'running');
          startIperfProgressClock();
        }
        return;
      }
      if (event === 'monitor') {
        appendIperfMonitorSample(data);
        return;
      }
      if (event === 'peer') {
        if (data?.remoteHost && els.iperfResultMeta) {
          els.iperfResultMeta.textContent = `Connected to ${data.remoteHost}${data.protocol ? ` · ${data.protocol}` : ''}`;
        }
        // `peer` comes from iperf3's test_start record: both ends completed the
        // control handshake. That is the point where traffic can be counted.
        if (!iperf.progressTimer) {
          setIperfRunStatus('Peer connected · running', 'running');
          startIperfProgressClock();
        }
        return;
      }
      if (event === 'interval') {
        // Older text-mode builds do not emit a separate peer event. The first
        // interval is equally direct evidence that traffic is flowing.
        if (!iperf.progressTimer) {
          setIperfRunStatus('Running · live', 'running');
          startIperfProgressClock();
        }
        appendIperfLiveInterval(data);
        return;
      }
      // `stderr` is already in the console; the outcome is decided at the end.
      if (event === 'result' || event === 'error') {
        terminalEvent = { event, data };
        return;
      }
      if (event === 'done') {
        terminalEvent = terminalEvent || { event, data };
      }
    },
  }).then(() => {
    if (!current()) return;
    if (terminalEvent?.event === 'result' && terminalEvent.data?.analysis) {
      finishIperfRun(token, terminalEvent.data.cancelled === true ? 'stopped' : 'completed', terminalEvent.data);
    } else {
      const data = terminalEvent?.data || {};
      const stopped = data.cancelled === true || iperf.stopRequested;
      finishIperfRun(token, stopped ? 'stopped' : 'failed', data,
        data.message || 'iperf3 ended without reporting a result.');
    }
  }).catch((error) => {
    if (!current()) return;
    if (error && error.name === 'AbortError') {
      finishIperfRun(token, 'stopped', {}, 'Stopped before iperf3 reported a result.');
      return;
    }
    finishIperfRun(token, 'failed', {}, error?.message || String(error));
  });
}

/** The single exit of a run: `kind` is completed | stopped | failed. */
function finishIperfRun(token, kind, data, message) {
  const iperf = iperfState();
  if (iperf.runToken !== token || iperf.phase === 'idle') return;
  if (iperf.stopTimer) clearTimeout(iperf.stopTimer);
  iperf.stopTimer = null;
  iperf.controller = null;
  iperf.runId = '';
  if (iperf.liveRenderTimer) clearTimeout(iperf.liveRenderTimer);
  iperf.liveRenderTimer = null;
  stopIperfProgressClock();
  hideIperfProgress();
  const payload = data || {};
  const partial = kind === 'stopped' && Boolean(payload.analysis);
  if (kind === 'completed' || partial) {
    renderIperfResult(payload);
    finishIperfConsole({ event: 'result', data: payload });
  } else {
    finishIperfConsole({ event: 'error', data: { message: kind === 'stopped' ? 'Stopped.' : message } });
  }
  if (payload.monitor) renderIperfMonitorSummary(payload.monitor);
  else if (iperf.runBody?.monitor) setIperfMonitorStatus(kind === 'stopped' ? 'Stopped' : 'No samples', kind === 'failed' ? 'error' : '');

  if (kind === 'completed') {
    const code = Number(payload.exitCode) || 0;
    setIperfPhase('idle', code === 0 ? 'Completed' : `Completed · iperf3 exit ${code}`, 'ok');
    return;
  }
  if (kind === 'stopped') {
    if (!partial) {
      // Keep the live chart if intervals arrived; otherwise say plainly.
      if (iperf.liveSeries.length) setIperfChartData(iperf.liveSeries, { live: false });
      else renderIperfEmptyResult('Stopped before iperf3 reported a result.');
    }
    if (els.iperfResultMeta) els.iperfResultMeta.textContent = partial ? 'Stopped · partial result' : 'Stopped';
    setIperfPhase('idle', partial ? 'Stopped · partial result kept' : 'Stopped', '');
    return;
  }
  const friendly = iperfFriendlyError(message, iperf.runBody || {});
  iperf.lastError = friendly;
  renderIperfError(friendly);
  if (els.iperfResultMeta) els.iperfResultMeta.textContent = 'Failed';
  setIperfPhase('idle', 'Failed · see the result card and Live output', 'error');
}

/** iperf3's own sentence, turned into what to do next. */
function iperfFriendlyError(message, body) {
  const raw = String(message || '').trim();
  const text = raw.replace(/^iperf3:\s*error\s*-\s*/i, '');
  const target = `${body.host || 'the peer'}:${body.port || 5201}`;
  const rules = [
    [/connection refused/i, `No iperf3 server is listening on ${target}. Start "iperf3 -s -p ${body.port || 5201}" on the peer (Probe peer checks it), then run again.`],
    [/server is busy/i, `The server at ${target} is busy with another test. Wait for it to finish or restart it.`],
    [/no route to host|network is unreachable|host is unreachable/i, `No route to ${body.host || 'the peer'}. Check the cable, interface, IP and route table.`],
    [/timed out|timeout/i, `No answer from ${target}. Check the address and that a firewall is not dropping the port.`],
    [/name or service not known|nodename nor servname|could not resolve|no address associated/i, `The host name "${body.host}" did not resolve.`],
    [/address already in use|unable to start listener/i, `Port ${body.port || 5201} is already in use on this machine. Close the other iperf3 server or pick another port.`],
    [/control socket has closed|unable to receive control message|connection reset|broken pipe/i, 'The peer closed the test early (server restarted, crashed or killed).'],
    [/permission denied|access is denied|os error 5/i, 'iperf3 could not be started (access denied). Press Recheck and see the environment strip.'],
  ];
  const hit = rules.find(([pattern]) => pattern.test(raw));
  if (!hit) return text || 'iperf3 failed.';
  return text && text !== hit[1] ? `${hit[1]}\niperf3: ${text}` : hit[1];
}

async function requestIperfStop(token) {
  const iperf = iperfState();
  if (iperf.runToken !== token) return;
  // If iperf3 does not wind down in time, drop the stream: the server kills
  // the process tree when the response closes.
  if (!iperf.stopTimer) {
    iperf.stopTimer = setTimeout(() => {
      if (iperf.runToken === token && iperf.phase !== 'idle') iperf.controller?.abort();
    }, 6000);
  }
  try {
    const result = await requestJson('/api/iperf/stop', { method: 'POST', body: { runId: iperf.runId } });
    // `stopped: false` means the run already ended; its done event is on the way.
    if (result?.stopped === false && iperf.runToken === token && iperf.phase !== 'idle') {
      setIperfRunStatus('Finishing…', 'running');
    }
  } catch {
    if (iperf.runToken === token) iperf.controller?.abort();
  }
}

function stopIperfTest() {
  const iperf = iperfState();
  if (iperf.phase === 'idle' || iperf.phase === 'stopping' || !iperf.phase) return;
  iperf.stopRequested = true;
  const token = iperf.runToken;
  setIperfPhase('stopping', 'Stopping…');
  showIperfProgress(0, 'Stopping…');
  stopIperfProgressClock();
  // Before `started` there is no id yet; the started handler sends the stop.
  if (iperf.runId) void requestIperfStop(token);
  else if (!iperf.stopTimer) {
    iperf.stopTimer = setTimeout(() => {
      if (iperf.runToken === token && iperf.phase !== 'idle') iperf.controller?.abort();
    }, 6000);
  }
}

function appendIperfLiveInterval(data) {
  const iperf = iperfState();
  const series = data?.series || null;
  if (!series) return;
  iperf.liveSeries.push(series);
  iperf.lastLiveBits = series.clientToServer + series.serverToClient;
  setIperfRunbarThroughput(iperf.lastLiveBits);
  updateIperfProgressClock();
  // A long run can deliver thousands of intervals; repaint at most ~4×/s.
  if (!iperf.liveRenderTimer) {
    iperf.liveRenderTimer = setTimeout(() => {
      iperf.liveRenderTimer = null;
      if (!iperf.liveSeries.length) return;
      renderIperfLiveSummary(iperf.liveSeries[iperf.liveSeries.length - 1], iperf.liveSeries.length);
      setIperfChartData(iperf.liveSeries, { live: true, plannedSeconds: iperf.liveDurationMs / 1000 });
    }, 250);
  }
}

/** Average and peak of the live intervals, per direction and in total. */
function iperfLiveStats(points) {
  const totals = points.map((point) => point.clientToServer + point.serverToClient);
  const avg = (values) => (values.length ? values.reduce((sum, value) => sum + value, 0) / values.length : 0);
  return {
    avg: avg(totals),
    peak: Math.max(0, ...totals),
    min: totals.length ? Math.min(...totals) : 0,
    avgForward: avg(points.map((point) => point.clientToServer)),
    avgBackward: avg(points.map((point) => point.serverToClient)),
    retransmits: points.reduce((sum, point) => sum + (Number(point.retransmits) || 0), 0),
    elapsed: points.length ? Number(points[points.length - 1].end) || 0 : 0,
  };
}

// ── result rendering ─────────────────────────────────────────────────

function renderIperfEmptyResult(message) {
  if (els.iperfSummary) els.iperfSummary.textContent = message;
  if (els.iperfFlows) els.iperfFlows.classList.add('hidden');
  if (els.iperfFindings) els.iperfFindings.innerHTML = '';
  if (els.iperfChartBlock) els.iperfChartBlock.classList.add('hidden');
  if (els.iperfResultMeta) els.iperfResultMeta.textContent = 'No test yet';
  setIperfReportActions(false);
}

function renderIperfLiveSummary(series, count) {
  const iperf = iperfState();
  const last = series;
  const total = last.clientToServer + last.serverToClient;
  const dataPath = iperf.lastPath || iperfDataPathFromForm();
  const stats = iperfLiveStats(iperf.liveSeries || [series]);
  const bidirectional = !last.combined && (stats.avgForward > 0 && stats.avgBackward > 0);
  if (els.iperfSummary) {
    els.iperfSummary.innerHTML = [
      '<div class="iperf-kpi-row">',
      iperfKpi('Now', formatIperfBits(total), { headline: true, sub: `${formatIperfSeconds(stats.elapsed)} · ${count} interval${count === 1 ? '' : 's'}` }),
      iperfKpi('Average', formatIperfBits(stats.avg), {
        sub: bidirectional ? `↑ ${formatIperfBits(stats.avgForward)} · ↓ ${formatIperfBits(stats.avgBackward)}` : '',
      }),
      iperfKpi('Peak', formatIperfBits(stats.peak), { sub: `min ${formatIperfBits(stats.min)}` }),
      last.packets
        ? iperfKpi('Loss', formatIperfPercent(last.lostPercent), { sub: last.jitterMs ? `jitter ${formatIperfMs(last.jitterMs)}` : '' })
        : iperfKpi('Retransmits', String(stats.retransmits), { sub: `last ${Number(last.retransmits) || 0}` }),
      '</div>',
    ].join('');
  }
  if (els.iperfFlows) {
    els.iperfFlows.classList.add('hidden');
  }
  if (els.iperfResultMeta) {
    const link = dataPath?.link ? ` · ${dataPath.link}` : '';
    els.iperfResultMeta.textContent = `Running${link}`;
  }
}

function renderIperfResult(payload) {
  const iperf = iperfState();
  const analysis = payload.analysis || {};
  iperf.lastAnalysis = analysis;
  iperf.lastReport = String(payload.report || '');
  iperf.lastPath = payload.path || iperf.lastPath || iperfDataPathFromForm();
  iperf.liveSeries = [];
  const primary = analysis.primary || {};
  setIperfRunbarThroughput(primary.bitsPerSecond);
  const flows = analysis.directions || {};
  const forward = flows.clientToServer || null;
  const backward = flows.serverToClient || null;

  if (els.iperfResultMeta) {
    const bits = [
      analysis.protocol || '',
      analysis.role === 'server' ? 'this machine was the server' : 'this machine was the client',
      analysis.durationSeconds ? `${formatIperfSeconds(analysis.durationSeconds)} test` : '',
    ].filter(Boolean);
    els.iperfResultMeta.textContent = bits.join(' · ') || 'Result';
  }

  if (els.iperfSummary) {
    const kpis = [
      iperfKpi('Throughput', formatIperfBits(primary.bitsPerSecond), {
        headline: true,
        sub: iperfDirectionLabel(analysis),
      }),
      iperfKpi('Transfer', formatIperfBytes(primary.bytes), {
        sub: primary.seconds ? `over ${formatIperfSeconds(primary.seconds)}` : '',
      }),
    ];
    if (analysis.intervalStats?.count) {
      kpis.push(iperfKpi('Peak interval', formatIperfBits(analysis.intervalStats.max), {
        sub: `avg ${formatIperfBits(analysis.intervalStats.avg)}`,
      }));
    }
    if (String(analysis.protocol).toUpperCase() === 'UDP') {
      kpis.push(iperfKpi('Loss', `${formatIperfPercent(primary.lostPercent)}`, {
        sub: `${primary.lostPackets || 0}/${primary.packets || 0} packets`,
      }));
      kpis.push(iperfKpi('Jitter', formatIperfMs(primary.jitterMs)));
    } else {
      kpis.push(iperfKpi('Retransmits', String(primary.retransmits || 0)));
    }
    if (analysis.cpu && analysis.cpu.localTotal !== null) {
      kpis.push(iperfKpi('IPerf CPU', `${Number(analysis.cpu.localTotal).toFixed(0)}%`, { sub: 'local process' }));
    }
    els.iperfSummary.innerHTML = `<div class="iperf-kpi-row">${kpis.join('')}</div>`;
  }

  renderIperfFlows(analysis);
  renderIperfFindings(analysis.findings || []);
  setIperfChartData(buildIperfChartSeries(analysis));
  if (els.iperfReport) {
    els.iperfReport.textContent = iperf.lastReport || 'No report content.';
    els.iperfReport.classList.remove('hidden');
  }
  setIperfReportActions(Boolean(iperf.lastReport));
}

function renderIperfLiveOrResult() {
  const iperf = iperfState();
  if (iperf.lastAnalysis) renderIperfResult({ analysis: iperf.lastAnalysis, report: iperf.lastReport, path: iperf.lastPath });
}

function iperfKpi(label, value, options = {}) {
  return `<span class="iperf-kpi${options.headline ? ' is-headline' : ''}">`
    + `<span class="iperf-kpi-label">${escapeHtml(label)}</span>`
    + `<strong>${escapeHtml(value)}</strong>`
    + (options.sub ? `<span class="iperf-kpi-sub">${escapeHtml(options.sub)}</span>` : '')
    + `</span>`;
}

/**
 * The two flows, each named by direction and each with its own colour key —
 * the same colours the chart uses, so the card and the curve are read as one.
 * A bidirectional run with no split in the JSON shows one combined chip that
 * says so rather than two identical halves.
 */
function renderIperfFlows(analysis) {
  if (!els.iperfFlows) return;
  const flows = analysis.directions || {};
  const forward = flows.clientToServer || null;
  const backward = flows.serverToClient || null;
  if (!forward && !backward) {
    els.iperfFlows.classList.add('hidden');
    return;
  }
  els.iperfFlows.classList.remove('hidden');
  const chips = [];
  if (forward?.combined) {
    chips.push(iperfFlowChip('forward', 'Both directions', forward, 'combined by iperf3'));
  } else {
    if (forward) chips.push(iperfFlowChip('forward', IPERF_FLOW_LABELS.clientToServer, forward));
    if (backward) chips.push(iperfFlowChip('backward', IPERF_FLOW_LABELS.serverToClient, backward));
  }
  els.iperfFlows.innerHTML = chips.join('');
}

function iperfFlowChip(kind, label, flow, note) {
  const measured = flow.receiverMeasured ? 'receiver-measured' : (flow.senderMeasured ? 'sender-measured' : '');
  const meta = [
    formatIperfBytes(flow.bytes),
    flow.packets ? `loss ${formatIperfPercent(flow.lostPercent)}` : '',
    flow.retransmits ? `${flow.retransmits} retrans` : '',
    note || measured,
  ].filter(Boolean).join(' · ');
  return `<div class="iperf-flow">`
    + `<div class="iperf-flow-head"><span class="iperf-flow-key is-${kind}"></span>${escapeHtml(label)}</div>`
    + `<div class="iperf-flow-value">${escapeHtml(formatIperfBits(flow.bitsPerSecond))}</div>`
    + (meta ? `<div class="iperf-flow-meta">${escapeHtml(meta)}</div>` : '')
    + `</div>`;
}

function renderIperfFindings(findings) {
  if (!els.iperfFindings) return;
  const iconByLevel = {
    ok: '<path d="M20 6 9 17l-5-5"/>',
    warning: '<path d="M12 9v4"/><path d="M12 17h.01"/><path d="M10.3 3.9 1.8 18a2 2 0 0 0 1.7 3h17a2 2 0 0 0 1.7-3L13.7 3.9a2 2 0 0 0-3.4 0z"/>',
    error: '<circle cx="12" cy="12" r="9"/><path d="M12 8v4.5"/><path d="M12 16h.01"/>',
    info: '<circle cx="12" cy="12" r="9"/><path d="M12 11v5"/><path d="M12 8h.01"/>',
  };
  els.iperfFindings.innerHTML = (findings || []).map((finding) => {
    const level = ['ok', 'warning', 'error'].includes(finding.level) ? finding.level : 'info';
    const text = typeof finding === 'string' ? finding : finding.text;
    return `<div class="iperf-finding is-${level}">`
      + `<svg class="iperf-finding-icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${iconByLevel[level]}</svg>`
      + `<span>${escapeHtml(text)}</span>`
      + `</div>`;
  }).join('');
}

function renderIperfError(message) {
  const iperf = iperfState();
  if (els.iperfSummary) {
    els.iperfSummary.innerHTML = `<div class="iperf-error">${escapeHtml(message)}</div>`;
  }
  if (els.iperfFlows) els.iperfFlows.classList.add('hidden');
  if (els.iperfFindings) els.iperfFindings.innerHTML = '';
  if (els.iperfChartBlock) els.iperfChartBlock.classList.add('hidden');
  if (!iperf.lastAnalysis) setIperfReportActions(false);
}

function iperfDirectionLabel(analysis) {
  if (analysis.bidirectional) return 'both directions combined';
  if (analysis.reverse) return 'server → client';
  return 'client → server';
}

// ── chart ────────────────────────────────────────────────────────────
//
// An inline SVG line chart over the intervals. Two series at most (the two
// flows), 2px lines, a hairline grid, a crosshair tooltip listing both series,
// and a table view of the same numbers — the chart never gates a value.
//
// The y axis is a single linear scale in bits/s. No dual axis: throughput and
// loss are different measures, and the loss numbers live in the table and the
// KPI tiles instead of a second y scale.

function buildIperfChartSeries(analysis) {
  const points = Array.isArray(analysis.series) ? analysis.series : [];
  return points.map((point) => ({
    start: point.start,
    end: point.end,
    clientToServer: Number(point.clientToServer) || 0,
    serverToClient: Number(point.serverToClient) || 0,
    combined: point.combined === true,
    retransmits: point.retransmits || 0,
    lostPercent: point.lostPercent || 0,
    jitterMs: point.jitterMs || 0,
  }));
}

function setIperfChartData(series, options = {}) {
  const iperf = iperfState();
  iperf.chartSeries = Array.isArray(series) ? series : [];
  iperf.chartOptions = { ...options };
  if (!els.iperfChartBlock) return;
  const points = iperf.chartSeries;
  const hasData = points.some((point) => point.clientToServer > 0 || point.serverToClient > 0);
  els.iperfChartBlock.classList.toggle('hidden', !hasData);
  if (!hasData) {
    if (els.iperfChart) els.iperfChart.innerHTML = '';
    return;
  }
  renderIperfChart(points, options);
  renderIperfChartLegend(points);
  // The table is only rebuilt live when it is on screen.
  if (!options.live || iperf.chartTable) renderIperfIntervalTable(points);
}

function renderIperfChartLegend(points) {
  if (!els.iperfChartLegend) return;
  const hasForward = points.some((point) => point.clientToServer > 0);
  const hasBackward = points.some((point) => point.serverToClient > 0);
  const combined = points.some((point) => point.combined);
  const items = [];
  if (combined) items.push(['is-combined', 'Both directions']);
  else {
    if (hasForward) items.push(['is-forward', IPERF_FLOW_LABELS.clientToServer]);
    if (hasBackward) items.push(['is-backward', IPERF_FLOW_LABELS.serverToClient]);
  }
  // A single series needs no legend box — the card's KPI already says what is
  // plotted — but keeping the one item here names the direction explicitly,
  // which is the whole point of the page.
  els.iperfChartLegend.innerHTML = items.map(([kind, label]) => `<span class="iperf-legend-item"><span class="iperf-legend-swatch ${kind}"></span>${escapeHtml(label)}</span>`).join('');
}

function iperfChartFullEnd(points, options = {}) {
  const times = (points || []).map((point) => Number(point.end) || 0);
  const planned = options.live ? Number(options.plannedSeconds) || 0 : 0;
  return Math.max(1, planned, ...times);
}

function normalizeIperfChartView(view, fullEnd) {
  const full = Math.max(1, Number(fullEnd) || 1);
  let start = Number(view?.start);
  let end = Number(view?.end);
  if (!Number.isFinite(start) || !Number.isFinite(end) || end <= start) {
    start = 0;
    end = full;
  }
  const followEnd = view?.followEnd === true || end >= full - 0.001;
  let span = Math.max(0.5, Math.min(full, end - start));
  if (followEnd) {
    end = full;
    start = Math.max(0, end - span);
  } else {
    start = Math.max(0, Math.min(full - span, start));
    end = start + span;
  }
  span = end - start;
  return { start, end, followEnd: end >= full - 0.001, fullEnd: full };
}

function currentIperfChartView(fullEnd) {
  const iperf = iperfState();
  iperf.chartView = normalizeIperfChartView(iperf.chartView, fullEnd);
  return iperf.chartView;
}

function zoomIperfChartView(view, anchor, factor, fullEnd) {
  const current = normalizeIperfChartView(view, fullEnd);
  const full = current.fullEnd;
  const oldSpan = current.end - current.start;
  const nextSpan = Math.max(0.5, Math.min(full, oldSpan * Math.max(0.05, Number(factor) || 1)));
  const at = Math.max(current.start, Math.min(current.end, Number(anchor) || current.start));
  const ratio = (at - current.start) / Math.max(0.000001, oldSpan);
  let start = at - ratio * nextSpan;
  start = Math.max(0, Math.min(full - nextSpan, start));
  const end = start + nextSpan;
  return { start, end, followEnd: end >= full - 0.001, fullEnd: full };
}

function panIperfChartView(view, deltaSeconds, fullEnd) {
  const current = normalizeIperfChartView(view, fullEnd);
  const span = current.end - current.start;
  const start = Math.max(0, Math.min(current.fullEnd - span, current.start + (Number(deltaSeconds) || 0)));
  const end = start + span;
  return { start, end, followEnd: end >= current.fullEnd - 0.001, fullEnd: current.fullEnd };
}

function updateIperfChartZoomUi(view) {
  const iperf = iperfState();
  const full = Math.max(1, Number(view?.fullEnd) || 1);
  const zoomed = Boolean(view && (view.start > 0.001 || view.end < full - 0.001));
  if (els.iperfChart) {
    els.iperfChart.classList.toggle('is-zoomed', zoomed);
    els.iperfChart.setAttribute('aria-label', zoomed
      ? `Throughput per interval, showing ${formatIperfSeconds(view.start)} to ${formatIperfSeconds(view.end)}`
      : 'Throughput per interval, full test');
  }
  if (els.iperfChartReset) {
    els.iperfChartReset.disabled = !zoomed;
    els.iperfChartReset.title = zoomed
      ? `Show the full ${formatIperfSeconds(full)} run`
      : 'The full run is already visible';
  }
}

function resetIperfChartView() {
  const iperf = iperfState();
  const full = iperfChartFullEnd(iperf.chartSeries || [], iperf.chartOptions || {});
  iperf.chartView = { start: 0, end: full, followEnd: true, fullEnd: full };
  hideIperfChartTooltip();
  renderIperfChart(iperf.chartSeries || [], iperf.chartOptions || {});
}

function hideIperfChartTooltip() {
  const crosshair = els.iperfChart?.querySelector?.('svg .iperf-crosshair');
  if (crosshair) crosshair.setAttribute('opacity', '0');
  els.iperfChartTooltip?.classList.add('hidden');
}

/**
 * Draws the chart in the current x-axis window. Width/height come from the
 * element's own client size, so the curve tracks the card. Wheel zoom and drag
 * pan only change chartView; data remains the untouched interval series.
 */
function renderIperfChart(points, options = {}) {
  const host = els.iperfChart;
  if (!host) return;
  const iperf = iperfState();
  iperf.chartOptions = { ...options };
  const width = Math.max(240, Math.round(host.clientWidth || 480));
  const height = Math.max(140, Math.round(host.clientHeight || 190));
  const margin = { top: 10, right: 10, bottom: 20, left: 48 };
  const plotW = width - margin.left - margin.right;
  const plotH = height - margin.top - margin.bottom;
  const fullEnd = iperfChartFullEnd(points, options);
  const view = currentIperfChartView(fullEnd);
  const viewStart = view.start;
  const viewEnd = view.end;
  const viewSpan = Math.max(0.5, viewEnd - viewStart);
  const visible = points.filter((point) => {
    const end = Number(point.end) || 0;
    const start = Number.isFinite(Number(point.start)) ? Number(point.start) : end;
    return end >= viewStart && start <= viewEnd;
  });
  const scalePoints = visible.length ? visible : points;
  const values = [];
  for (const point of scalePoints) {
    if (point.combined) values.push(point.clientToServer);
    else values.push(point.clientToServer, point.serverToClient);
  }
  const maxValue = Math.max(1, ...values);
  const yMax = niceIperfAxisMax(maxValue);
  const x = (time) => margin.left + ((Math.max(viewStart, Math.min(viewEnd, time)) - viewStart) / viewSpan) * plotW;
  const y = (value) => margin.top + plotH - (Math.max(0, value) / yMax) * plotH;
  const ticks = niceIperfTicks(yMax, 4);
  const svg = [];
  svg.push(`<svg viewBox="0 0 ${width} ${height}" preserveAspectRatio="none" role="img" aria-label="${escapeHtml(`Throughput per interval, showing ${formatIperfSeconds(viewStart)} to ${formatIperfSeconds(viewEnd)}`)}">`);
  svg.push(`<defs><clipPath id="iperf-plot-clip"><rect x="${margin.left}" y="${margin.top}" width="${plotW}" height="${plotH}"/></clipPath></defs>`);
  for (const tick of ticks) {
    const yPos = y(tick);
    svg.push(`<line class="iperf-grid-line" x1="${margin.left}" y1="${yPos.toFixed(1)}" x2="${width - margin.right}" y2="${yPos.toFixed(1)}"/>`);
    svg.push(`<text class="iperf-axis-label" x="${margin.left - 6}" y="${(yPos + 3).toFixed(1)}" text-anchor="end">${escapeHtml(formatIperfBits(tick))}</text>`);
  }
  const xTickCount = 5;
  for (let index = 0; index <= xTickCount; index += 1) {
    const seconds = viewStart + (viewSpan / xTickCount) * index;
    const xPos = x(seconds);
    svg.push(`<line class="iperf-grid-line" x1="${xPos.toFixed(1)}" y1="${margin.top}" x2="${xPos.toFixed(1)}" y2="${margin.top + plotH}"/>`);
    const label = viewSpan < 10 ? seconds.toFixed(1) : String(Math.round(seconds));
    svg.push(`<text class="iperf-axis-label" x="${xPos.toFixed(1)}" y="${height - 6}" text-anchor="middle">${escapeHtml(`${label}s`)}</text>`);
  }
  const linePath = (key) => points
    .map((point, index) => `${index === 0 ? 'M' : 'L'}${x(point.end).toFixed(1)},${y(point[key]).toFixed(1)}`)
    .join(' ');
  const areaPath = (key) => points.length
    ? `M${x(points[0].end).toFixed(1)},${y(0).toFixed(1)} `
      + points.map((point) => `L${x(point.end).toFixed(1)},${y(point[key]).toFixed(1)}`).join(' ')
      + ` L${x(points[points.length - 1].end).toFixed(1)},${y(0).toFixed(1)} Z`
    : '';
  const combined = points.some((point) => point.combined);
  svg.push(`<g clip-path="url(#iperf-plot-clip)">`);
  if (combined) {
    svg.push(`<path class="iperf-area is-forward" d="${areaPath('clientToServer')}"/>`);
    svg.push(`<path class="iperf-line is-combined" d="${linePath('clientToServer')}"/>`);
  } else {
    if (points.some((point) => point.clientToServer > 0)) {
      svg.push(`<path class="iperf-area is-forward" d="${areaPath('clientToServer')}"/>`);
      svg.push(`<path class="iperf-line is-forward" d="${linePath('clientToServer')}"/>`);
    }
    if (points.some((point) => point.serverToClient > 0)) {
      svg.push(`<path class="iperf-area is-backward" d="${areaPath('serverToClient')}"/>`);
      svg.push(`<path class="iperf-line is-backward" d="${linePath('serverToClient')}"/>`);
    }
  }
  for (const [key, cls] of combined
    ? [['clientToServer', 'is-combined']]
    : [['clientToServer', 'is-forward'], ['serverToClient', 'is-backward']]) {
    const last = points[points.length - 1];
    if (!last || !(last[key] > 0)) continue;
    svg.push(`<circle cx="${x(last.end).toFixed(1)}" cy="${y(last[key]).toFixed(1)}" r="4" fill="${IPERF_FLOW_COLORS[cls === 'is-combined' ? 'combined' : (cls === 'is-forward' ? 'forward' : 'backward')]}" stroke="#05090d" stroke-width="2"/>`);
  }
  if (options.live && visible.length) {
    const totals = visible.map((point) => (combined ? point.clientToServer : point.clientToServer + point.serverToClient));
    const average = totals.reduce((sum, value) => sum + value, 0) / totals.length;
    const avgY = y(average).toFixed(1);
    svg.push(`<line class="iperf-avg-line" x1="${margin.left}" y1="${avgY}" x2="${width - margin.right}" y2="${avgY}"/>`);
    svg.push(`<text class="iperf-axis-label iperf-avg-label" x="${width - margin.right - 4}" y="${(Number(avgY) - 4).toFixed(1)}" text-anchor="end">avg ${escapeHtml(formatIperfBits(average))}</text>`);
    const last = visible[visible.length - 1];
    const key = last.clientToServer >= last.serverToClient || combined ? 'clientToServer' : 'serverToClient';
    svg.push(`<circle class="iperf-live-pulse" cx="${x(last.end).toFixed(1)}" cy="${y(last[key]).toFixed(1)}" r="4"/>`);
  }
  svg.push('</g>');
  if (options.live && points.length) {
    svg.push(`<text class="iperf-live-tag" x="${margin.left + 6}" y="${margin.top + 11}">● LIVE${viewEnd < fullEnd - 0.001 ? ' · HISTORY' : ''}</text>`);
  }
  svg.push(`<line class="iperf-crosshair" x1="0" y1="${margin.top}" x2="0" y2="${margin.top + plotH}" opacity="0"/>`);
  svg.push(`<rect class="iperf-hit" x="${margin.left}" y="${margin.top}" width="${plotW}" height="${plotH}"/>`);
  svg.push('</svg>');
  host.innerHTML = svg.join('');
  iperf.chartModel = {
    points,
    width,
    height,
    margin,
    plotW,
    plotH,
    viewStart,
    viewEnd,
    viewSpan,
    fullEnd,
    combined,
    timeToX: x,
    valueToY: y,
    maxTime: fullEnd,
  };
  updateIperfChartZoomUi(view);
  hideIperfChartTooltip();
}

function iperfChartPointer(event) {
  const model = iperfState().chartModel;
  const host = els.iperfChart;
  if (!model || !host) return null;
  const rect = host.getBoundingClientRect();
  const sx = rect.width ? ((event.clientX - rect.left) / rect.width) * model.width : 0;
  const sy = rect.height ? ((event.clientY - rect.top) / rect.height) * model.height : 0;
  const inside = sx >= model.margin.left - 2
    && sx <= model.margin.left + model.plotW + 2
    && sy >= model.margin.top - 2
    && sy <= model.margin.top + model.plotH + 2;
  const ratio = Math.max(0, Math.min(1, (sx - model.margin.left) / Math.max(1, model.plotW)));
  return { model, rect, sx, sy, inside, time: model.viewStart + ratio * model.viewSpan };
}

function updateIperfChartHover(event) {
  const pointer = iperfChartPointer(event);
  const host = els.iperfChart;
  const tooltip = els.iperfChartTooltip;
  if (!pointer || !tooltip || !pointer.inside) { hideIperfChartTooltip(); return; }
  const { model, rect, sx, time } = pointer;
  const candidates = model.points.filter((point) => point.end >= model.viewStart && point.start <= model.viewEnd);
  if (!candidates.length) { hideIperfChartTooltip(); return; }
  let point = candidates[0];
  for (const candidate of candidates) {
    const candidateEnd = Math.min(model.viewEnd, Math.max(model.viewStart, Number(candidate.end) || 0));
    const bestEnd = Math.min(model.viewEnd, Math.max(model.viewStart, Number(point.end) || 0));
    if (Math.abs(candidateEnd - time) < Math.abs(bestEnd - time)) point = candidate;
  }
  const crosshair = host.querySelector('svg .iperf-crosshair');
  if (!crosshair) return;
  const pointX = model.timeToX(Math.min(model.viewEnd, Math.max(model.viewStart, point.end)));
  crosshair.setAttribute('x1', pointX.toFixed(1));
  crosshair.setAttribute('x2', pointX.toFixed(1));
  crosshair.setAttribute('opacity', '1');
  const rows = [];
  const total = point.clientToServer + point.serverToClient;
  if (model.combined) rows.push(iperfTooltipRow('combined', 'Both directions', total));
  else {
    rows.push(iperfTooltipRow('forward', IPERF_FLOW_LABELS.clientToServer, point.clientToServer));
    if (point.serverToClient > 0) rows.push(iperfTooltipRow('backward', IPERF_FLOW_LABELS.serverToClient, point.serverToClient));
  }
  if (point.retransmits) rows.push(`<div class="iperf-tip-row"><span class="iperf-tip-name">Retransmits</span><span class="iperf-tip-value">${point.retransmits}</span></div>`);
  if (point.packets) rows.push(`<div class="iperf-tip-row"><span class="iperf-tip-name">Loss</span><span class="iperf-tip-value">${formatIperfPercent(point.lostPercent)}</span></div>`);
  tooltip.innerHTML = `<div class="iperf-tip-time">${escapeHtml(`${formatIperfSeconds(point.start)} – ${formatIperfSeconds(point.end)}`)}</div>${rows.join('')}`;
  tooltip.classList.remove('hidden');
  const left = Math.min(rect.width - 168, Math.max(4, (pointX / model.width) * rect.width + 10));
  const top = Math.max(4, Math.min(rect.height - 70, (model.valueToY(total) / model.height) * rect.height - 10));
  tooltip.style.left = `${left}px`;
  tooltip.style.top = `${top}px`;
}

function bindIperfChartInteractions() {
  const iperf = iperfState();
  const host = els.iperfChart;
  if (!host || iperf.chartBound) return;
  iperf.chartBound = true;
  host.addEventListener('wheel', (event) => {
    const pointer = iperfChartPointer(event);
    if (!pointer?.inside || !iperf.chartModel) return;
    event.preventDefault();
    const factor = event.deltaY < 0 ? 0.8 : 1.25;
    iperf.chartView = zoomIperfChartView(iperf.chartView, pointer.time, factor, iperf.chartModel.fullEnd);
    hideIperfChartTooltip();
    renderIperfChart(iperf.chartSeries || [], iperf.chartOptions || {});
  }, { passive: false });
  host.addEventListener('pointerdown', (event) => {
    const pointer = iperfChartPointer(event);
    if (!pointer?.inside || event.button !== 0 || !iperf.chartModel) return;
    event.preventDefault();
    iperf.chartDrag = {
      pointerId: event.pointerId,
      clientX: event.clientX,
      view: { ...normalizeIperfChartView(iperf.chartView, iperf.chartModel.fullEnd) },
    };
    host.classList.add('is-panning');
    try { host.setPointerCapture?.(event.pointerId); } catch { /* pointer already gone */ }
    hideIperfChartTooltip();
  });
  host.addEventListener('pointermove', (event) => {
    const drag = iperf.chartDrag;
    if (drag && drag.pointerId === event.pointerId && iperf.chartModel) {
      const deltaPx = event.clientX - drag.clientX;
      const deltaSeconds = -(deltaPx / Math.max(1, iperf.chartModel.plotW)) * (drag.view.end - drag.view.start);
      iperf.chartView = panIperfChartView(drag.view, deltaSeconds, iperf.chartModel.fullEnd);
      renderIperfChart(iperf.chartSeries || [], iperf.chartOptions || {});
      return;
    }
    updateIperfChartHover(event);
  });
  const endDrag = (event) => {
    if (!iperf.chartDrag || iperf.chartDrag.pointerId !== event.pointerId) return;
    iperf.chartDrag = null;
    host.classList.remove('is-panning');
    try { host.releasePointerCapture?.(event.pointerId); } catch { /* capture already released */ }
    updateIperfChartHover(event);
  };
  host.addEventListener('pointerup', endDrag);
  host.addEventListener('pointercancel', endDrag);
  host.addEventListener('pointerleave', (event) => {
    if (!iperf.chartDrag) hideIperfChartTooltip();
    else updateIperfChartHover(event);
  });
  host.addEventListener('dblclick', (event) => {
    const pointer = iperfChartPointer(event);
    if (pointer?.inside) resetIperfChartView();
  });
}

function iperfTooltipRow(kind, label, value) {
  return `<div class="iperf-tip-row">`
    + `<span class="iperf-tip-key" style="background:${IPERF_FLOW_COLORS[kind]}"></span>`
    + `<span class="iperf-tip-name">${escapeHtml(label)}</span>`
    + `<span class="iperf-tip-value">${escapeHtml(formatIperfBits(value))}</span>`
    + `</div>`;
}

function niceIperfAxisMax(maxValue) {
  if (!Number.isFinite(maxValue) || maxValue <= 0) return 1;
  const magnitude = 10 ** Math.floor(Math.log10(maxValue));
  const steps = [1, 2, 2.5, 5, 10];
  for (const step of steps) {
    const candidate = step * magnitude;
    if (candidate >= maxValue * 1.05) return candidate;
  }
  return 10 * magnitude;
}

function niceIperfTicks(maxValue, count) {
  const step = niceIperfAxisMax(maxValue) / Math.max(1, count);
  const ticks = [];
  for (let value = 0; value <= niceIperfAxisMax(maxValue) + step * 0.001; value += step) {
    ticks.push(value);
  }
  return ticks;
}

function renderIperfIntervalTable(points) {
  if (!els.iperfIntervalTable) return;
  const rows = points.map((point) => {
    const total = point.clientToServer + point.serverToClient;
    const cells = [
      `${formatIperfSeconds(point.start)} – ${formatIperfSeconds(point.end)}`,
      point.combined ? formatIperfBits(total) : formatIperfBits(point.clientToServer),
      point.combined ? '—' : formatIperfBits(point.serverToClient),
      point.retransmits || 0,
      point.packets ? formatIperfPercent(point.lostPercent) : '—',
      point.jitterMs ? formatIperfMs(point.jitterMs) : '—',
    ];
    return `<tr>${cells.map((cell) => `<td>${escapeHtml(cell)}</td>`).join('')}</tr>`;
  });
  els.iperfIntervalTable.innerHTML = '<thead><tr>'
    + ['Interval', 'Client → server', 'Server → client', 'Retrans', 'Loss', 'Jitter']
      .map((label) => `<th>${escapeHtml(label)}</th>`).join('')
    + '</tr></thead><tbody>' + rows.join('') + '</tbody>';
}

function setIperfChartTableVisible(visible) {
  const iperf = iperfState();
  iperf.chartTable = Boolean(visible);
  if (els.iperfChartTableWrap) els.iperfChartTableWrap.classList.toggle('hidden', !iperf.chartTable);
  if (els.iperfChart) els.iperfChart.classList.toggle('hidden', iperf.chartTable);
  if (els.iperfChartTableToggle) {
    els.iperfChartTableToggle.setAttribute('aria-pressed', String(iperf.chartTable));
    els.iperfChartTableToggle.textContent = iperf.chartTable ? 'Chart' : 'Table';
  }
  if (iperf.chartTable) renderIperfIntervalTable(iperf.chartSeries || []);
  else renderIperfChart(iperf.chartSeries || [], { live: iperf.phase === 'running', plannedSeconds: iperf.liveDurationMs / 1000 });
}

// ── run status and progress ──────────────────────────────────────────

function setIperfRunStatus(text, tone) {
  if (!els.iperfRunStatus) return;
  els.iperfRunStatus.textContent = String(text || '');
  els.iperfRunStatus.classList.toggle('is-running', tone === 'running');
  els.iperfRunStatus.classList.toggle('is-ok', tone === 'ok');
  els.iperfRunStatus.classList.toggle('is-error', tone === 'error');
  setIperfRunbarState(text, tone);
}

function showIperfProgress(percent, label) {
  if (!els.iperfProgress) return;
  const value = Math.max(0, Math.min(100, Math.round(Number(percent) || 0)));
  els.iperfProgress.classList.remove('hidden');
  els.iperfProgress.setAttribute('aria-valuenow', String(value));
  if (els.iperfProgressBar) els.iperfProgressBar.style.width = `${value}%`;
  if (els.iperfProgressLabel) els.iperfProgressLabel.textContent = label || `${value}%`;
  els.iperfRunbarProgress?.classList.remove('hidden');
  if (els.iperfRunbarProgressBar) els.iperfRunbarProgressBar.style.width = `${value}%`;
}

function hideIperfProgress() {
  els.iperfProgress?.classList.add('hidden');
  if (els.iperfProgressBar) els.iperfProgressBar.style.width = '0%';
  els.iperfRunbarProgress?.classList.add('hidden');
  if (els.iperfRunbarProgressBar) els.iperfRunbarProgressBar.style.width = '0%';
}

// The bar follows the clock, not the intervals: an iperf3 that buffers its
// output (or a quiet server) would otherwise sit at 0 % for the whole run.
function startIperfProgressClock() {
  const iperf = iperfState();
  stopIperfProgressClock();
  iperf.liveStartedAt = Date.now();
  iperf.lastLiveBits = 0;
  updateIperfProgressClock();
  iperf.progressTimer = setInterval(updateIperfProgressClock, 500);
}

function stopIperfProgressClock() {
  const iperf = iperfState();
  if (iperf.progressTimer) clearInterval(iperf.progressTimer);
  iperf.progressTimer = null;
}

function updateIperfProgressClock() {
  const iperf = iperfState();
  if (iperf.phase !== 'running') return;
  const total = Math.max(1, iperf.liveDurationMs / 1000);
  const elapsed = Math.max(0, (Date.now() - iperf.liveStartedAt) / 1000);
  const percent = Math.min(99, Math.round((elapsed / total) * 100));
  const rate = iperf.lastLiveBits ? ` · ${formatIperfBits(iperf.lastLiveBits)}` : '';
  const label = elapsed >= total
    ? `Finishing…${rate}`
    : `${percent}% · ${Math.floor(elapsed)}s / ${Math.round(total)}s${rate}`;
  showIperfProgress(percent, label);
}

// ── live output ──────────────────────────────────────────────────────

const IPERF_CONSOLE_LIMIT = 400000;

function clearIperfConsole(placeholder) {
  const iperf = iperfState();
  iperf.consoleText = [];
  iperf.consoleHtml = [];
  if (iperf.consoleTimer) clearTimeout(iperf.consoleTimer);
  iperf.consoleTimer = null;
  if (els.iperfConsole) els.iperfConsole.textContent = placeholder || '';
}

function appendIperfConsole(kind, text) {
  const iperf = iperfState();
  const value = String(text || '');
  if (!value) return;
  iperf.consoleText.push(value);
  iperf.consoleHtml.push(kind === 'stdout' ? escapeHtml(value) : `<span class="is-${kind}">${escapeHtml(value)}</span>`);
  let size = iperf.consoleText.reduce((sum, chunk) => sum + chunk.length, 0);
  while (size > IPERF_CONSOLE_LIMIT && iperf.consoleText.length > 1) {
    size -= iperf.consoleText.shift().length;
    iperf.consoleHtml.shift();
  }
  // Repaint at most every 80 ms: iperf3 can write many small chunks.
  if (!iperf.consoleTimer) iperf.consoleTimer = setTimeout(flushIperfConsole, 80);
}

function flushIperfConsole() {
  const iperf = iperfState();
  iperf.consoleTimer = null;
  if (!els.iperfConsole) return;
  els.iperfConsole.innerHTML = iperf.consoleHtml.join('');
  if (els.iperfConsoleFollow?.checked !== false) els.iperfConsole.scrollTop = els.iperfConsole.scrollHeight;
}

function finishIperfConsole(terminal) {
  const data = terminal?.data || {};
  if (terminal?.event === 'result' || terminal?.event === 'done') {
    const code = data.exitCode ?? 0;
    appendIperfConsole(code === 0 ? 'note' : 'stderr', `\n[iperf3 exited with code ${code}${data.cancelled ? ', stopped' : ''}]\n`);
    if (els.iperfConsoleMeta) els.iperfConsoleMeta.textContent = `Finished · exit ${code}`;
  } else {
    appendIperfConsole('stderr', `\n[${data.message || 'iperf3 ended without results.'}]\n`);
    if (els.iperfConsoleMeta) els.iperfConsoleMeta.textContent = 'Failed';
  }
  flushIperfConsole();
}

// ── monitor ──────────────────────────────────────────────────────────

const IPERF_MONITOR_COLORS = ['#e76624', '#2bd995', '#c678dd', '#e2ab2f', '#56b6c2', '#ff7a90'];

/** `body.monitor` for the stream, or null when monitoring is off. */
function iperfMonitorSpec(force) {
  if (!force && !els.iperfMonitorEnabled?.checked) return null;
  const source = String(els.iperfMonitorSource?.value || 'adb') === 'local' ? 'local' : 'adb';
  const spec = {
    enabled: true,
    source,
    intervalSec: Math.max(1, Number(els.iperfMonitorInterval?.value || 2) || 2),
    processes: String(els.iperfMonitorProcesses?.value || '').split(',').map((item) => item.trim()).filter(Boolean),
  };
  if (source === 'adb') {
    spec.serial = String(els.iperfMonitorSerial?.value || '');
    const command = String(els.iperfMonitorCommand?.value || '').trim();
    if (command) spec.command = command;
  }
  return spec;
}

function syncIperfMonitorControls() {
  const iperf = iperfState();
  const enabled = Boolean(els.iperfMonitorEnabled?.checked);
  const adb = String(els.iperfMonitorSource?.value || 'adb') !== 'local';
  if (els.iperfMonitorSerial) els.iperfMonitorSerial.disabled = !adb;
  if (els.iperfMonitorDevices) els.iperfMonitorDevices.disabled = !adb;
  if (els.iperfMonitorCommand) els.iperfMonitorCommand.disabled = !adb;
  if (!iperf.running) {
    const every = Math.max(1, Number(els.iperfMonitorInterval?.value || 2) || 2);
    setIperfMonitorStatus(enabled ? `On · every ${every}s during the run` : 'Off', enabled ? 'ok' : '');
  }
  if (enabled && adb && !iperf.monitorDevicesLoaded) void refreshIperfAdbDevices();
}

function setIperfMonitorStatus(text, tone) {
  if (!els.iperfMonitorStatus) return;
  els.iperfMonitorStatus.textContent = String(text || '');
  els.iperfMonitorStatus.classList.toggle('is-ok', tone === 'ok');
  els.iperfMonitorStatus.classList.toggle('is-error', tone === 'error');
  els.iperfMonitorStatus.classList.toggle('is-running', tone === 'running');
}

async function refreshIperfAdbDevices() {
  const iperf = iperfState();
  iperf.monitorDevicesLoaded = true;
  if (!els.iperfMonitorSerial) return;
  try {
    const result = await requestJson('/api/iperf/adb-devices');
    const devices = Array.isArray(result.devices) ? result.devices : [];
    const wanted = iperf.monitorSerial || String(els.iperfMonitorSerial.value || '');
    els.iperfMonitorSerial.innerHTML = ['<option value="">Default adb device</option>'].concat(devices.map((device) => {
      const label = `${device.serial}${device.model ? ` · ${device.model}` : ''}${device.state && device.state !== 'device' ? ` (${device.state})` : ''}`;
      return `<option value="${escapeHtml(device.serial)}">${escapeHtml(label)}</option>`;
    })).join('');
    if (devices.some((device) => device.serial === wanted)) els.iperfMonitorSerial.value = wanted;
    if (result.available === false) setIperfMonitorStatus(result.message || 'adb not found', 'error');
    else if (!devices.length) setIperfMonitorStatus('No adb device attached', 'error');
  } catch (error) {
    setIperfMonitorStatus(`adb devices failed: ${error.message}`, 'error');
  }
}

async function sampleIperfMonitorNow() {
  const spec = iperfMonitorSpec(true);
  setIperfMonitorStatus('Sampling…', 'running');
  if (els.iperfMonitorSample) els.iperfMonitorSample.disabled = true;
  try {
    const sample = await requestJson('/api/iperf/monitor/sample', { method: 'POST', body: spec });
    if (!iperfState().running) resetIperfMonitorView(true);
    appendIperfMonitorSample({ ...sample, index: 1, elapsedMs: 0 });
    setIperfMonitorStatus(sample.ok ? `Sampled in ${sample.latencyMs} ms` : (sample.message || 'Sample failed'), sample.ok ? 'ok' : 'error');
  } catch (error) {
    setIperfMonitorStatus(`Sample failed: ${error.message}`, 'error');
  } finally {
    if (els.iperfMonitorSample) els.iperfMonitorSample.disabled = false;
  }
}

function resetIperfMonitorView(show) {
  const iperf = iperfState();
  iperf.monitorSamples = [];
  els.iperfMonitorCard?.classList.toggle('hidden', !show);
  if (els.iperfMonitorMeta) els.iperfMonitorMeta.textContent = show ? 'Waiting for the first sample…' : 'No sample yet';
  if (els.iperfMonitorKpis) els.iperfMonitorKpis.innerHTML = '';
  if (els.iperfMonitorTable) els.iperfMonitorTable.innerHTML = '';
  if (els.iperfMonitorChart) els.iperfMonitorChart.innerHTML = '';
  if (els.iperfMonitorLegend) els.iperfMonitorLegend.innerHTML = '';
  if (els.iperfMonitorCustom) els.iperfMonitorCustom.textContent = '—';
  if (!show) setIperfRunbarMonitor(null);
  syncIperfOutputLayout();
}

function appendIperfMonitorSample(sample) {
  if (!sample) return;
  const iperf = iperfState();
  iperf.monitorSamples.push(sample);
  if (iperf.monitorSamples.length > 2000) iperf.monitorSamples.shift();
  els.iperfMonitorCard?.classList.remove('hidden');
  syncIperfOutputLayout();
  renderIperfMonitorSample(sample);
  setIperfRunbarMonitor(sample);
  renderIperfMonitorChart(iperf.monitorSamples);
  if (iperf.running) {
    setIperfMonitorStatus(sample.ok ? `Sample ${sample.index} · ${sample.latencyMs} ms` : (sample.message || 'Sample failed'), sample.ok ? 'running' : 'error');
  }
}

function formatIperfCpu(value) {
  return Number.isFinite(value) ? `${Number(value).toFixed(1)} %` : '—';
}

function renderIperfMonitorSample(sample) {
  const seconds = Math.round((Number(sample.elapsedMs) || 0) / 1000);
  if (els.iperfMonitorMeta) {
    els.iperfMonitorMeta.textContent = sample.ok
      ? `${sample.source} · sample ${sample.index} at ${seconds}s`
      : `${sample.source} · ${sample.message || 'sample failed'}`;
  }
  if (!sample.ok) return;
  const watched = Array.isArray(sample.watched) ? sample.watched : [];
  if (els.iperfMonitorKpis) {
    els.iperfMonitorKpis.innerHTML = [
      iperfKpi('CPU used', formatIperfCpu(sample.cpuUsed), { headline: true, sub: sample.cpuLine ? String(sample.cpuLine).slice(0, 60) : '' }),
    ].concat(watched.slice(0, 4).map((entry) => iperfKpi(entry.name, entry.found ? formatIperfCpu(entry.cpu) : 'not running', {
      sub: entry.found ? `pid ${entry.pids.join(', ')}${entry.mem ? ` · ${entry.mem}` : ''}` : '',
    }))).join('');
  }
  if (els.iperfMonitorTable) {
    const rows = ['<tr><th>Process</th><th>PID</th><th>CPU</th><th>Mem</th></tr>'];
    if (sample.memLine) rows.push(`<tr class="is-section"><td colspan="4">${escapeHtml(sample.memLine)}</td></tr>`);
    if (watched.length) rows.push('<tr class="is-section"><td colspan="4">Watched</td></tr>');
    for (const entry of watched) {
      if (!entry.found) {
        rows.push(`<tr><td>${escapeHtml(entry.name)}</td><td class="is-missing" colspan="3">not running</td></tr>`);
        continue;
      }
      for (const row of entry.rows || []) rows.push(iperfMonitorRow(row));
    }
    if ((sample.top || []).length) rows.push('<tr class="is-section"><td colspan="4">Top</td></tr>');
    for (const row of sample.top || []) rows.push(iperfMonitorRow(row));
    els.iperfMonitorTable.innerHTML = rows.join('');
  }
  if (els.iperfMonitorCustom) {
    els.iperfMonitorCustom.textContent = sample.custom == null ? '—' : String(sample.custom || '(no output)');
  }
}

function iperfMonitorRow(row) {
  const cpu = Number(row.cpu);
  const hot = Number.isFinite(cpu) && cpu >= 50;
  return `<tr><td title="${escapeHtml(row.name)}">${escapeHtml(String(row.name).slice(0, 48))}</td><td>${escapeHtml(row.pid)}</td>`
    + `<td class="${hot ? 'is-hot' : ''}">${escapeHtml(formatIperfCpu(row.cpu))}</td><td>${escapeHtml(row.mem || '')}</td></tr>`;
}

function renderIperfMonitorChart(samples) {
  if (!els.iperfMonitorChart) return;
  const good = samples.filter((sample) => sample.ok);
  if (good.length < 2) {
    els.iperfMonitorChart.innerHTML = '';
    if (els.iperfMonitorLegend) els.iperfMonitorLegend.innerHTML = '';
    return;
  }
  const names = [];
  for (const sample of good) {
    for (const entry of sample.watched || []) if (!names.includes(entry.name)) names.push(entry.name);
  }
  const series = [{ name: 'CPU used', color: '#338ced', values: good.map((s) => [s.elapsedMs / 1000, s.cpuUsed]) }]
    .concat(names.map((name, index) => ({
      name,
      color: IPERF_MONITOR_COLORS[index % IPERF_MONITOR_COLORS.length],
      values: good.map((s) => [s.elapsedMs / 1000, ((s.watched || []).find((w) => w.name === name) || {}).cpu]),
    })));
  const width = 600;
  const height = 120;
  const pad = { l: 34, r: 8, t: 8, b: 18 };
  const maxT = Math.max(1, ...good.map((s) => s.elapsedMs / 1000));
  const maxY = Math.max(10, ...series.flatMap((line) => line.values.map(([, v]) => (Number.isFinite(v) ? v : 0))));
  const yTop = maxY > 100 ? Math.ceil(maxY / 50) * 50 : 100;
  const x = (t) => pad.l + (t / maxT) * (width - pad.l - pad.r);
  const y = (v) => pad.t + (1 - v / yTop) * (height - pad.t - pad.b);
  const grid = [0, 0.5, 1].map((f) => {
    const value = Math.round(yTop * f);
    return `<line x1="${pad.l}" x2="${width - pad.r}" y1="${y(value)}" y2="${y(value)}" stroke="rgba(140,160,180,0.15)"/>`
      + `<text x="${pad.l - 4}" y="${y(value) + 3}" text-anchor="end" font-size="9" fill="#74879e">${value}%</text>`;
  }).join('');
  const lines = series.map((line) => {
    const points = line.values.filter(([, v]) => Number.isFinite(v)).map(([t, v]) => `${x(t).toFixed(1)},${y(v).toFixed(1)}`);
    return points.length ? `<polyline fill="none" stroke="${line.color}" stroke-width="1.6" points="${points.join(' ')}"/>` : '';
  }).join('');
  const axis = `<text x="${width - pad.r}" y="${height - 4}" text-anchor="end" font-size="9" fill="#74879e">${Math.round(maxT)}s</text>`;
  els.iperfMonitorChart.innerHTML = `<svg viewBox="0 0 ${width} ${height}" preserveAspectRatio="none" role="img">${grid}${lines}${axis}</svg>`;
  if (els.iperfMonitorLegend) {
    els.iperfMonitorLegend.innerHTML = series.map((line) => `<span class="iperf-legend-item"><span class="iperf-legend-swatch" style="background:${line.color}"></span>${escapeHtml(line.name)}</span>`).join('');
  }
}

function renderIperfMonitorSummary(summary) {
  if (!summary || !els.iperfMonitorMeta) return;
  const failed = summary.failed ? ` · ${summary.failed} failed` : '';
  els.iperfMonitorMeta.textContent = `${summary.samples} samples${failed} · CPU avg ${formatIperfCpu(summary.cpuAvg)}, max ${formatIperfCpu(summary.cpuMax)}`;
  setIperfMonitorStatus(`Done · ${summary.samples} samples`, summary.samples ? 'ok' : 'error');
}

// ── reports and imported JSON ────────────────────────────────────────

function setIperfReportActions(enabled) {
  const on = Boolean(enabled);
  [els.iperfCopyReport, els.iperfDownloadReport, els.iperfSaveReport].forEach((button) => {
    if (button) button.disabled = !on;
  });
}

async function copyIperfReport() {
  const report = String(iperfState().lastReport || '');
  if (!report) return;
  writeClipboardText(report);
  setIperfRunStatus('Report copied', 'ok');
}

function downloadIperfReport() {
  const report = String(iperfState().lastReport || '');
  if (!report) return;
  downloadTextFile(report, `iperf3-report-${timeStampForFileCompact()}.md`, 'text/markdown;charset=utf-8');
  setIperfRunStatus('Report downloaded', 'ok');
}

async function saveIperfReport() {
  const report = String(iperfState().lastReport || '');
  if (!report) return;
  setIperfRunStatus('Saving…', 'running');
  try {
    const saved = await requestJson('/api/iperf/save-report', { method: 'POST', body: { report } });
    setIperfRunStatus(`Saved · ${saved.outputPath}`, 'ok');
  } catch (error) {
    setIperfRunStatus(`Save failed: ${error.message}`, 'error');
  }
}

async function openIperfExports() {
  try {
    await requestJson('/api/system/open-path', { method: 'POST', body: { kind: 'exports' } });
  } catch (error) {
    setIperfRunStatus(`Open failed: ${error.message}`, 'error');
  }
}

async function parseIperfJsonReport() {
  const rawJson = String(els.iperfJsonInput?.value || '').trim();
  if (!rawJson) {
    renderIperfError('Paste iperf3 JSON output first.');
    return;
  }
  setIperfBusy(true, 'Analyzing JSON…');
  try {
    const payload = await requestJson('/api/iperf/report', {
      method: 'POST',
      body: {
        rawJson,
        role: iperfRequestBody().mode,
        reverse: String(els.iperfDirection?.value || '') === 'reverse',
      },
    });
    iperfState().chartView = null;
    renderIperfResult(payload);
    setIperfRunStatus('Analyzed imported JSON', 'ok');
  } catch (error) {
    renderIperfError(`JSON analysis failed: ${error.message}`);
    setIperfRunStatus('Import failed', 'error');
  } finally {
    setIperfBusy(false);
  }
}

function setIperfBusy(busy, label) {
  if (busy) {
    setIperfRunStatus(label || 'Working…', 'running');
    if (els.iperfSummary) els.iperfSummary.textContent = label || 'Working…';
  }
  if (els.iperfParseJson) els.iperfParseJson.disabled = Boolean(busy);
  if (els.iperfClear) els.iperfClear.disabled = Boolean(busy);
}

function clearIperfReport() {
  const iperf = iperfState();
  iperf.lastAnalysis = null;
  iperf.lastReport = '';
  iperf.liveSeries = [];
  iperf.chartView = null;
  clearIperfRunbarVitals();
  setIperfSetupCollapsed(false);
  if (els.iperfJsonInput) els.iperfJsonInput.value = '';
  renderIperfEmptyResult('Run a test, or import iperf3 JSON below, to see the measurement.');
  renderIperfFindings([]);
  if (els.iperfReport) {
    els.iperfReport.textContent = '';
    els.iperfReport.classList.add('hidden');
  }
  setIperfRunStatus('Idle', '');
}

// ── formatting ───────────────────────────────────────────────────────

function formatIperfBits(value) {
  const number = Number(value) || 0;
  const units = ['bps', 'Kbps', 'Mbps', 'Gbps', 'Tbps'];
  let scaled = number;
  let unit = 0;
  while (Math.abs(scaled) >= 1000 && unit < units.length - 1) { scaled /= 1000; unit += 1; }
  return `${scaled.toFixed(scaled >= 100 ? 0 : scaled >= 10 ? 1 : 2)} ${units[unit]}`;
}

function formatIperfBytes(value) {
  const number = Number(value) || 0;
  const units = ['B', 'KiB', 'MiB', 'GiB', 'TiB'];
  let scaled = number;
  let unit = 0;
  while (Math.abs(scaled) >= 1024 && unit < units.length - 1) { scaled /= 1024; unit += 1; }
  return `${scaled.toFixed(scaled >= 100 ? 0 : scaled >= 10 ? 1 : 2)} ${units[unit]}`;
}

function formatIperfPercent(value) {
  const number = Number(value) || 0;
  return `${number.toFixed(number >= 10 ? 1 : 2)}%`;
}

function formatIperfSeconds(value) {
  const number = Number(value) || 0;
  return `${number.toFixed(number >= 10 ? 1 : 2)}s`;
}

function formatIperfMs(value) {
  const number = Number(value) || 0;
  return `${number.toFixed(number >= 10 ? 1 : 2)} ms`;
}

/** The path from the form, for labelling a live run before its `started` event. */
function iperfDataPathFromForm() {
  const body = iperfRequestBody();
  return {
    local: { label: 'This machine', address: body.bind || '', role: body.mode },
    remote: { label: body.remoteLabel || 'Peer', address: body.host, role: body.mode === 'server' ? 'client' : 'server' },
    link: body.link,
    direction: body.direction || 'forward',
  };
}

/**
 * POST an SSE endpoint and dispatch each event. `streamSse` owns the send-file
 * abort slot, so this one keeps its own AbortController — the run's Stop button
 * must not also cancel a file transfer.
 */
async function requestSseStream(pathname, body, options = {}) {
  const response = await fetch(`${apiBaseUrl}${pathname}`, {
    method: 'POST',
    headers: authHeaders({ 'content-type': 'application/json', 'x-probex-client': 'desktop-renderer' }),
    body: JSON.stringify(body || {}),
    signal: options.signal,
  });
  if (!response.ok) {
    let detail = `HTTP ${response.status}`;
    try {
      const payload = await response.json();
      detail = payload?.error?.message || payload?.message || detail;
    } catch { /* non-JSON error body */ }
    throw new Error(detail);
  }
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let buffer = '';
  const onEvent = typeof options.onEvent === 'function' ? options.onEvent : function () {};
  for (;;) {
    const { value, done } = await reader.read();
    if (done) break;
    buffer += decoder.decode(value, { stream: true });
    const blocks = buffer.split('\n\n');
    buffer = blocks.pop();
    for (const block of blocks) {
      const nameMatch = block.match(/^event: (.+)$/m);
      if (!nameMatch) continue;
      const dataMatch = block.match(/^data: (.+)$/m);
      let data = null;
      if (dataMatch) {
        try {
          data = JSON.parse(dataMatch[1]);
        } catch {
          data = null;
        }
      }
      onEvent(nameMatch[1], data);
    }
  }
}


// ── USB device tree ──────────────────────────────────────────────────────
//
// Read-only, and deliberately so: nothing in this section opens a port,
// asserts DTR or writes to a device. The one action that leaves the page hands
// a tty name to the existing new-session modal.
//
// Two rules shape the rendering, and both come from the backend rather than
// being invented here:
//
//   * `role_basis` is shown with every role label. A label with its evidence
//     stripped off is exactly the guess this feature replaced.
//   * Descriptors render from `fields` alone. There is no per-type branching,
//     so a descriptor type this page has never heard of shows its table
//     correctly; unknown types come through with an empty `fields` and a note.
//
// The list is rebuilt wholesale on every change and driven by event delegation
// on the container, so there is no per-row listener to leak on a re-render.

const USB_DEFAULT_EXPANDED_KINDS = ['host', 'hub', 'port', 'device', 'interface'];

function usbTreeState() {
  state.usbTree = state.usbTree || null;
  state.usbTreeSelected = state.usbTreeSelected || '';
  state.usbTreeExpanded = state.usbTreeExpanded || new Set();
  state.usbTreeDetails = state.usbTreeDetails || new Map();
  state.usbTreeFilterText = state.usbTreeFilterText || '';
  state.usbTreeDefaultsApplied = state.usbTreeDefaultsApplied || false;
  state.usbTreeView = state.usbTreeView || 'devices';
  state.usbTreeShowOther = state.usbTreeShowOther || false;
  state.usbTreeShowEmptyPorts = state.usbTreeShowEmptyPorts || false;
  return state;
}

// Icon key -> [sprite symbol, legend label]. A function rather than a module
// const for the same boot-order reason as usbSplitLimits below.
function usbIconMeta() {
  return {
    host: ['i-usb-host', '主机控制器'],
    hub: ['i-usb-hub', '集线器'],
    port: ['i-usb-port', 'USB 端口'],
    module: ['i-usb-module', '模组'],
    device: ['i-usb', 'USB 设备'],
    at: ['i-usb-at', 'AT 命令'],
    modem: ['i-usb-modem', 'Modem 拨号'],
    diag: ['i-usb-diag', 'DIAG 诊断'],
    nmea: ['i-usb-nmea', 'NMEA 定位'],
    net: ['i-usb-net', '网卡'],
    adb: ['i-usb-adb', 'ADB'],
    serial: ['i-usb-serial', '串口'],
    bt: ['i-usb-bt', '蓝牙'],
    audio: ['i-usb-audio', '音频'],
    storage: ['i-usb-storage', '存储'],
    hid: ['i-usb-hid', 'HID'],
    video: ['i-usb-video', '视频'],
    printer: ['i-usb-printer', '打印机'],
    unknown: ['i-usb-unknown', '未知'],
  };
}

// The icon an interface gets from its role. A role the backend could not name
// still gets the serial or network glyph when the interface carries a tty or a
// netdev, because that much is a fact rather than a guess.
function usbRoleIconKey(role, hasTty, hasNet) {
  const direct = {
    at: 'at', diag: 'diag', modem: 'modem', nmea: 'nmea', adb: 'adb',
    data: 'net', ethernet: 'net', bridge: 'serial', 'cdc-acm': 'serial',
    bluetooth: 'bt', audio: 'audio', storage: 'storage', hid: 'hid',
    video: 'video', printer: 'printer', hub: 'hub',
  }[role];
  if (hasNet && direct !== 'adb') return 'net';
  if (direct) return direct;
  if (hasTty) return 'serial';
  return 'unknown';
}

// A device is drawn as a module when any of its interfaces is a modem-style
// function; otherwise it takes its interfaces' icon when they agree.
function usbDeviceIconKey(keys) {
  if (keys.some(function (key) { return ['at', 'diag', 'modem', 'nmea', 'adb'].includes(key); })) return 'module';
  const distinct = Array.from(new Set(keys.filter(function (key) { return key !== 'unknown'; })));
  if (distinct.length === 1) return distinct[0];
  if (distinct.includes('serial')) return 'serial';
  if (distinct.includes('net')) return 'net';
  return 'device';
}

function usbInterfaceIconKey(node) {
  const role = ((node.roles || [])[0] || {}).kind;
  return usbRoleIconKey(role, (node.tty || []).length > 0, (node.net || []).length > 0);
}

function usbNodeIconKey(node) {
  if (node.kind === 'host' || node.kind === 'hub' || node.kind === 'port') return node.kind;
  if (node.kind === 'interface') return usbInterfaceIconKey(node);
  return usbDeviceIconKey((node.children || [])
    .filter(function (child) { return child.kind === 'interface'; })
    .map(usbInterfaceIconKey));
}

function usbSummaryIconKey(entry) {
  return usbDeviceIconKey((entry.interfaces || []).map(function (iface) {
    return usbRoleIconKey(iface.role, (iface.tty || []).length > 0, (iface.net || []).length > 0);
  }));
}

function usbIconHtml(key, title) {
  const meta = usbIconMeta()[key] || usbIconMeta().unknown;
  return '<span class="usb-ico is-' + escapeHtml(key) + '" title="' + escapeHtml(title || meta[1]) + '" aria-hidden="true">'
    + '<svg class="icon"><use href="#' + meta[0] + '"/></svg></span>';
}

function usbSpeedText(speed) {
  const mbps = Number(speed);
  if (!Number.isFinite(mbps) || mbps <= 0) return '';
  return mbps >= 1000 ? (mbps / 1000) + ' Gbps' : mbps + ' Mbps';
}

function usbTtyChipsHtml(names) {
  return (names || []).map(function (name) {
    return '<button type="button" class="usb-dev-tty" data-usb-open="' + escapeHtml(name)
      + '" title="Open a serial session on ' + escapeHtml(name) + '">' + escapeHtml(name) + '</button>';
  }).join('');
}

function usbNetChipsHtml(names) {
  return (names || []).map(function (name) {
    return '<span class="usb-dev-net" title="Network interface">' + escapeHtml(name) + '</span>';
  }).join('');
}

// The topology as drawn, which is not the topology as enumerated. Two layers
// of the raw tree carry no information a reader acts on, and together they
// doubled the depth of every branch:
//  - a hub's own interface node (`接口 0 · driver=hub`), which only exists to
//    hold the hub's ports -- its ports are lifted onto the hub;
//  - a port holding exactly one device, which is drawn as that device's row
//    with a `P<n>` chip, the way USBView prints `[Port3] : Device`.
// Empty ports are dropped unless asked for. Ids are untouched, so expansion,
// selection and the detail pane keep working on the real nodes.
function usbDisplayNodes(nodes, showEmpty) {
  const out = [];
  (nodes || []).forEach(function (node) {
    const children = node.children || [];
    const isHubInterface = node.kind === 'interface' && (
      ((node.roles || [])[0] || {}).kind === 'hub'
      || (children.length > 0 && children.every(function (child) { return child.kind === 'port'; })));
    if (isHubInterface) {
      usbDisplayNodes(children, showEmpty).forEach(function (item) { out.push(item); });
      return;
    }
    if (node.kind === 'port' && children.length === 1) {
      out.push({ node: children[0], port: node, children: usbDisplayNodes(children[0].children, showEmpty) });
      return;
    }
    if (node.kind === 'port' && children.length === 0 && !showEmpty) return;
    out.push({ node: node, port: null, children: usbDisplayNodes(children, showEmpty) });
  });
  return out;
}

async function loadUsbTree(force) {
  usbTreeState();
  if (els.usbTreeMeta) els.usbTreeMeta.textContent = 'Scanning…';
  try {
    const payload = await requestJson('/api/usb/tree' + (force ? '?force=1' : ''));
    state.usbTree = payload;
    // Cached node details are dropped because a rescan is usually a rescan for a
    // reason: a cable moved. Keeping them would show the previous descriptors
    // for a device that may have been replaced by a different one on the same
    // port. The selection is dropped with the same reasoning -- if the node is
    // gone, leaving its facts on screen presents stale data as current.
    state.usbTreeDetails = new Map();
    const selected = state.usbTreeSelected;
    if (!usbTreeHasNode(payload, selected)) {
      clearUsbSelection();
    }
    applyDefaultUsbExpansion(payload);
    renderUsbTree();
    setUsbTreeStatus();
    if (selected && state.usbTreeSelected === selected) {
      // Still on the bus, so the pane stays open -- but it has to be refilled:
      // the details were just dropped, and the device behind this node id may
      // have been re-enumerated into something else.
      await selectUsbNode(selected);
    }
  } catch (error) {
    state.usbTree = null;
    if (els.usbTreeList) {
      els.usbTreeList.innerHTML = '<div class="usb-detail-empty">USB 设备树读取失败：'
        + escapeHtml(error.message || String(error)) + '</div>';
    }
    if (els.usbTreeMeta) els.usbTreeMeta.textContent = 'Unavailable';
    if (els.usbTreeHeadStatus) els.usbTreeHeadStatus.textContent = 'Unavailable';
  }
}

function applyDefaultUsbExpansion(tree) {
  // Everything that can hold something is open on a first visit, which is what
  // USBView does and what makes the page useful without a click.
  //
  // The kinds are listed rather than inferred, and `interface`/`port` are in the
  // list because leaving them out strands the whole device layer: a hub's ports
  // hang off the hub's *interface* node, and every device hangs off a port. With
  // only host/hub/device open, the tree showed four hosts and their root hubs
  // and none of the devices -- every tty on the machine hidden behind one
  // collapsed `接口 0`.
  //
  // Keyed on a flag and not on `state.usbTreeExpanded.size`, because collapsing
  // everything leaves that set empty -- so a refresh afterwards would read as a
  // first visit and silently undo what the user just asked for.
  if (state.usbTreeDefaultsApplied) return;
  state.usbTreeDefaultsApplied = true;
  (tree.hosts || []).forEach(function walk(node) {
    if (USB_DEFAULT_EXPANDED_KINDS.includes(node.kind)) {
      state.usbTreeExpanded.add(node.id);
    }
    (node.children || []).forEach(walk);
  });
}

// Is this id still in the tree? Used after a rescan to notice that the node the
// reader had selected is no longer on the bus.
function usbTreeHasNode(tree, nodeId) {
  return !!usbFindNode(tree, nodeId);
}

function usbFindNode(tree, nodeId) {
  if (!tree || !nodeId) return null;
  let found = null;
  (function walk(nodes) {
    (nodes || []).forEach(function (node) {
      if (found) return;
      if (node.id === nodeId) found = node;
      else walk(node.children);
    });
  })(tree.hosts || []);
  return found;
}

function clearUsbSelection() {
  state.usbTreeSelected = '';
  if (els.usbTreeDetailBody) {
    els.usbTreeDetailBody.innerHTML = '';
    els.usbTreeDetailBody.classList.add('hidden');
  }
  if (els.usbTreeDetailEmpty) els.usbTreeDetailEmpty.classList.remove('hidden');
}

function setUsbTreeStatus() {
  const tree = state.usbTree;
  if (!tree) return;
  const devices = [];
  (function collect(nodes) {
    nodes.forEach(function (node) {
      if (node.kind === 'device' || node.kind === 'hub') devices.push(node);
      collect(node.children || []);
    });
  })(tree.hosts || []);
  const ports = [];
  (function collectTty(nodes) {
    nodes.forEach(function (node) {
      if (node.kind === 'interface' || node.kind === 'device') {
        (node.tty || []).forEach(function (name) { if (!ports.includes(name)) ports.push(name); });
      }
      collectTty(node.children || []);
    });
  })(tree.hosts || []);

  let text = devices.length + ' 个设备 · ' + ports.length + ' 个串口';
  const portless = (tree.devices || []).filter(function (entry) { return entry.status === 'no-serial'; });
  if (portless.length) text += ' · ' + portless.length + ' 个模块无串口';
  if (els.usbTreeMeta) els.usbTreeMeta.textContent = text;
  if (els.usbTreeHeadStatus) els.usbTreeHeadStatus.textContent = text;
}

// Function-scoped rather than module consts: the boot sequence calls the init
// before this part of the file has been evaluated.
function usbSplitLimits() {
  // v2 stores a fraction of the split, not pixels: a pixel width saved on a
  // full-screen window put the divider in the wrong place once the window was
  // snapped to half the screen.
  return { storageKey: 'probex.usbTree.listRatio.v2', listMin: 220, detailMin: 260 };
}

// The list width is a pixel value clamped to what the split can hold, so a
// width saved on a wide window cannot squeeze the detail pane off a narrow one.
function clampUsbListWidth(width, total) {
  const limits = usbSplitLimits();
  const max = Math.max(limits.listMin, total - limits.detailMin);
  return Math.round(Math.min(max, Math.max(limits.listMin, width)));
}

function setUsbListWidth(width, persist) {
  const split = els.usbTreeSplitHandle?.parentElement;
  if (!split) return;
  if (width == null) {
    split.style.removeProperty('--usb-list-w');
    if (persist) window.localStorage?.removeItem(usbSplitLimits().storageKey);
    return;
  }
  const total = split.getBoundingClientRect().width;
  if (!(total > 0)) return;
  const ratio = clampUsbListWidth(width, total) / total;
  split.style.setProperty('--usb-list-w', (ratio * 100).toFixed(2) + '%');
  if (persist) window.localStorage?.setItem(usbSplitLimits().storageKey, ratio.toFixed(4));
}

function initUsbSplitResize() {
  const handle = els.usbTreeSplitHandle;
  const list = els.usbTreeList;
  if (!handle || !list) return;
  const stored = Number(window.localStorage?.getItem(usbSplitLimits().storageKey));
  if (Number.isFinite(stored) && stored > 0 && stored < 1) {
    handle.parentElement?.style.setProperty('--usb-list-w', (stored * 100).toFixed(2) + '%');
  }

  let dragging = false;
  let startX = 0;
  let startW = 0;
  handle.addEventListener('mousedown', function (event) {
    dragging = true;
    startX = event.clientX;
    startW = list.getBoundingClientRect().width;
    handle.classList.add('is-dragging');
    document.body.style.cursor = 'col-resize';
    document.body.style.userSelect = 'none';
    event.preventDefault();
  });
  document.addEventListener('mousemove', function (event) {
    if (!dragging) return;
    setUsbListWidth(startW + event.clientX - startX, false);
  });
  document.addEventListener('mouseup', function () {
    if (!dragging) return;
    dragging = false;
    handle.classList.remove('is-dragging');
    document.body.style.cursor = '';
    document.body.style.userSelect = '';
    setUsbListWidth(list.getBoundingClientRect().width, true);
  });
  handle.addEventListener('dblclick', function () { setUsbListWidth(null, true); });
  handle.addEventListener('keydown', function (event) {
    const step = event.shiftKey ? 64 : 16;
    if (event.key === 'ArrowLeft' || event.key === 'ArrowRight') {
      const width = list.getBoundingClientRect().width;
      setUsbListWidth(width + (event.key === 'ArrowLeft' ? -step : step), true);
      event.preventDefault();
    }
  });
}

function usbFilterMatches(node, needle) {
  if (!needle) return true;
  const haystack = [
    node.label, node.id, node.product, node.manufacturer, node.serial,
    node.driver, node.class_triple, node.vid_pid, (node.tty || []).join(' '), (node.net || []).join(' '),
    (node.roles || []).map(function (role) { return role.label + ' ' + role.kind; }).join(' '),
  ].map(function (value) { return String(value || '').toLowerCase(); }).join(' ');
  return haystack.includes(needle);
}

//: Ids that should be drawn: a row is drawn when it matches on its own or
//: because something under it does. Building the set first is what keeps a
//: match's ancestors visible without also dragging in its siblings. A merged
//: port row also matches on its port, so "端口 3" still finds the device in it.
function usbVisibleIds(items, needle) {
  const visible = new Set();
  (items || []).forEach(function walk(item) {
    let hit = usbFilterMatches(item.node, needle) || (item.port ? usbFilterMatches(item.port, needle) : false);
    (item.children || []).forEach(function (child) {
      if (walk(child)) hit = true;
    });
    if (hit) visible.add(item.node.id);
    return hit;
  });
  return visible;
}

// Every line that says the picture is incomplete, in one place. A warning is not
// a detail to swallow: it means the enumeration skipped something, and a tree
// drawn without it reads as the whole bus. `configuration_note` is the same kind
// of statement about one device's descriptors -- sysfs caches only the active
// configuration, so a multi-configuration device would otherwise have its partial
// descriptor set read as the complete one.
function usbTreeCaveats(tree) {
  const caveats = [];
  if (tree.detail_note) caveats.push(String(tree.detail_note));
  if (tree.configuration_note) caveats.push(String(tree.configuration_note));
  (tree.warnings || []).forEach(function (warning) {
    caveats.push('枚举警告：' + String(warning));
  });
  return caveats;
}

function renderUsbTree() {
  const tree = state.usbTree;
  if (!tree || !els.usbTreeList) return;
  usbTreeState();
  syncUsbViewControls();
  renderUsbCaveats(tree);
  renderUsbLegend(tree);
  if (usbDeviceViewActive()) {
    renderUsbDevices(tree);
    return;
  }

  const needle = String(state.usbTreeFilterText || '').trim().toLowerCase();
  const display = usbDisplayNodes(tree.hosts || [], state.usbTreeShowEmptyPorts);
  const visible = usbVisibleIds(display, needle);

  // The connector lines are collected in the walk, because what they depend on
  // is only resolved here: collapsing and filtering decide which siblings are
  // drawn, and only a drawn sibling is something a line can travel down to.
  // `lasts` holds one flag per ancestor level, saying whether that ancestor was
  // the last of *its* drawn siblings -- which is exactly what decides vertical
  // from blank, since nothing can follow the last one.
  const rows = [];
  (function walk(items, lasts) {
    const drawn = (items || []).filter(function (item) { return visible.has(item.node.id); });
    drawn.forEach(function (item, index) {
      const isLast = index === drawn.length - 1;
      rows.push({ item: item, node: item.node, isLast: isLast, lasts: lasts });
      // While a filter is on, the expansion state is read but not obeyed: the
      // whole matching branch is drawn. Otherwise typing "ttyUSB" would show the
      // ancestors of a match and stop at the collapsed node holding it -- a result
      // with the thing you searched for missing from it. This is deliberately a
      // read rather than an expand, so clearing the filter puts the tree back
      // exactly as the reader had it.
      if (!needle && !state.usbTreeExpanded.has(item.node.id)) return;
      walk(item.children, lasts.concat([isLast]));
    });
  })(display, []);

  els.usbTreeList.innerHTML = rows.length
    ? rows.map(usbRowHtml).join('')
    : '<div class="usb-detail-empty">没有匹配的节点。</div>';
}

// One chip per icon kind actually on the bus, so the strip explains exactly
// what the reader can see and nothing else.
function renderUsbLegend(tree) {
  if (!els.usbTreeLegend) return;
  const seen = new Set();
  (function walk(nodes) {
    (nodes || []).forEach(function (node) {
      if (node.kind === 'interface' && ((node.roles || [])[0] || {}).kind !== 'hub') {
        seen.add(usbInterfaceIconKey(node));
      }
      walk(node.children);
    });
  })(tree.hosts || []);
  const order = ['at', 'modem', 'diag', 'nmea', 'net', 'adb', 'serial', 'bt', 'audio', 'storage', 'hid', 'video', 'printer', 'unknown'];
  const meta = usbIconMeta();
  const chips = order.filter(function (key) { return seen.has(key); }).map(function (key) {
    return '<span class="usb-legend-item">' + usbIconHtml(key) + escapeHtml(meta[key][1]) + '</span>';
  });
  els.usbTreeLegend.innerHTML = chips.join('');
  els.usbTreeLegend.classList.toggle('hidden', chips.length === 0);
}

function renderUsbCaveats(tree) {
  const caveats = usbTreeCaveats(tree);
  if (els.usbTreeNote) {
    els.usbTreeNote.innerHTML = caveats.map(function (text) {
      return '<div class="usb-note-line">' + escapeHtml(text) + '</div>';
    }).join('');
    els.usbTreeNote.classList.toggle('hidden', caveats.length === 0);
  }
}

// The device view needs the backend's per-device summaries (`devices`); an older
// CLI that does not send them keeps the topology view rather than an empty page.
function usbDeviceViewActive() {
  return state.usbTreeView === 'devices' && Array.isArray((state.usbTree || {}).devices);
}

function syncUsbViewControls() {
  const devices = usbDeviceViewActive();
  els.usbTreeViewDevices?.classList.toggle('is-active', devices);
  els.usbTreeViewTopology?.classList.toggle('is-active', !devices);
  els.usbTreeViewDevices?.setAttribute('aria-pressed', devices ? 'true' : 'false');
  els.usbTreeViewTopology?.setAttribute('aria-pressed', devices ? 'false' : 'true');
  // Expand/collapse only mean something for the nested topology.
  els.usbTreeExpand?.classList.toggle('hidden', devices);
  els.usbTreeCollapse?.classList.toggle('hidden', devices);
  els.usbTreeEmptyPorts?.classList.toggle('hidden', devices);
  els.usbTreeEmptyPorts?.classList.toggle('is-active', !!state.usbTreeShowEmptyPorts);
  els.usbTreeEmptyPorts?.setAttribute('aria-pressed', state.usbTreeShowEmptyPorts ? 'true' : 'false');
  if (els.usbTreeList) {
    els.usbTreeList.setAttribute('role', devices ? 'list' : 'tree');
    els.usbTreeList.classList.toggle('is-device-view', devices);
  }
}

function setUsbTreeView(view) {
  usbTreeState();
  state.usbTreeView = view === 'topology' ? 'topology' : 'devices';
  renderUsbTree();
}

function usbDeviceMatches(entry, needle) {
  if (!needle) return true;
  const parts = [
    entry.label, entry.id, entry.usb_path, entry.vid_pid, entry.manufacturer,
    entry.product, entry.serial, entry.location, entry.hint,
    (entry.tty || []).join(' '), (entry.net || []).join(' '),
  ];
  (entry.interfaces || []).forEach(function (iface) {
    parts.push(iface.name, iface.driver, iface.role_label, iface.role,
      (iface.tty || []).join(' '), (iface.net || []).join(' '));
  });
  return parts.map(function (value) { return String(value || '').toLowerCase(); }).join(' ').includes(needle);
}

// One card per physical device: which module it is, where it is plugged in, and
// every interface it exposes with its tty / netdev / role. This answers "which
// ttyUSB belongs to which module" at a glance, which the bus topology buries
// under host controllers, root hubs and hub interfaces.
function renderUsbDevices(tree) {
  const needle = String(state.usbTreeFilterText || '').trim().toLowerCase();
  const all = (tree.devices || []).filter(function (entry) { return usbDeviceMatches(entry, needle); });
  const sections = [
    { status: 'no-serial', title: '已连接但没有串口', items: [] },
    { status: 'serial', title: '串口设备', items: [] },
    { status: 'other', title: '其他 USB 设备', items: [] },
  ];
  all.forEach(function (entry) {
    const section = sections.find(function (item) { return item.status === entry.status; }) || sections[2];
    section.items.push(entry);
  });

  const html = sections.map(function (section) {
    if (!section.items.length) return '';
    const collapsible = section.status === 'other' && !needle;
    const open = !collapsible || state.usbTreeShowOther;
    const head = '<div class="usb-dev-section-title' + (collapsible ? ' is-toggle' : '') + '"'
      + (collapsible ? ' data-usb-other-toggle="1"' : '') + '>'
      + (collapsible ? '<span class="usb-dev-caret">' + (open ? '▾' : '▸') + '</span>' : '')
      + escapeHtml(section.title) + ' <span class="usb-dev-count">' + section.items.length + '</span></div>';
    const cards = open ? section.items.map(usbDeviceCardHtml).join('') : '';
    return '<div class="usb-dev-section is-' + section.status + '">' + head + cards + '</div>';
  }).join('');

  els.usbTreeList.innerHTML = html
    || '<div class="usb-detail-empty">' + (needle ? '没有匹配的设备。' : '没有发现 USB 设备。') + '</div>';
}

function usbDeviceCardHtml(entry) {
  const selected = entry.id === state.usbTreeSelected;
  const sub = [
    entry.manufacturer,
    entry.serial ? 'SN ' + entry.serial : '',
    usbSpeedText(entry.speed),
  ].filter(Boolean).join(' · ');

  const ifaces = (entry.interfaces || []).map(function (iface) {
    const ifSelected = iface.id === state.usbTreeSelected;
    const weak = iface.role_confidence && iface.role_confidence !== 'high';
    const iconKey = usbRoleIconKey(iface.role, (iface.tty || []).length > 0, (iface.net || []).length > 0);
    const role = iface.role_label
      ? '<span class="usb-role is-' + escapeHtml(iconKey) + (weak ? ' is-weak' : '') + '">' + escapeHtml(iface.role_label)
        + (weak ? '·' + usbConfidenceText(iface.role_confidence) : '') + '</span>'
      : '';
    const endpoints = [usbTtyChipsHtml(iface.tty), usbNetChipsHtml(iface.net)].filter(Boolean);
    if (!endpoints.length) {
      endpoints.push('<span class="usb-dev-none">' + (iface.driver ? '—' : '无驱动') + '</span>');
    }
    return '<div class="usb-dev-iface' + (ifSelected ? ' is-selected' : '') + '" data-usb-node="' + escapeHtml(iface.id) + '">'
      + usbIconHtml(iconKey, iface.role_label)
      + '<span class="usb-dev-ifnum">If ' + escapeHtml(iface.number != null ? String(iface.number) : '?') + '</span>'
      + '<span class="usb-dev-endpoints">' + endpoints.join('') + '</span>'
      + role
      + '<span class="usb-dev-ifname" title="' + escapeHtml([iface.name, iface.class_triple, iface.driver ? 'driver=' + iface.driver : ''].filter(Boolean).join(' · ')) + '">'
      + escapeHtml(iface.name || iface.class_triple || '') + (iface.driver ? ' · ' + escapeHtml(iface.driver) : '') + '</span>'
      + '</div>';
  }).join('');

  return '<div class="usb-dev-card is-' + escapeHtml(entry.status || 'other') + (selected ? ' is-selected' : '') + '"'
    + ' data-usb-node="' + escapeHtml(entry.id) + '" role="listitem">'
    + '<div class="usb-dev-head">'
    + usbIconHtml(usbSummaryIconKey(entry))
    + '<span class="usb-dev-name">' + escapeHtml(entry.label || entry.id) + '</span>'
    + (entry.vid_pid ? '<span class="usb-dev-chip">' + escapeHtml(entry.vid_pid) + '</span>' : '')
    + '<span class="usb-dev-chip is-path" title="' + escapeHtml(entry.location || '') + '">USB ' + escapeHtml(entry.usb_path || entry.id) + '</span>'
    + '</div>'
    + (sub ? '<div class="usb-dev-sub">' + escapeHtml(sub) + '</div>' : '')
    + (entry.location ? '<div class="usb-dev-loc">' + escapeHtml(entry.location) + '</div>' : '')
    + (ifaces ? '<div class="usb-dev-ifaces">' + ifaces + '</div>' : '')
    + (entry.hint ? '<div class="usb-dev-hint">' + escapeHtml(entry.hint) + '</div>' : '')
    + '</div>';
}

function usbDevicesAsText(tree) {
  const lines = [];
  (tree.devices || []).filter(function (entry) { return entry.status !== 'other'; }).forEach(function (entry) {
    lines.push((entry.label || entry.id) + '  ' + [entry.vid_pid, 'USB ' + (entry.usb_path || entry.id), entry.serial ? 'SN ' + entry.serial : '']
      .filter(Boolean).join(' · '));
    if (entry.location) lines.push('  @ ' + entry.location);
    (entry.interfaces || []).forEach(function (iface) {
      const endpoints = (iface.tty || []).concat(iface.net || []).join(',') || '-';
      lines.push('  If ' + iface.number + '  ' + endpoints + '  ' + (iface.role_label || '')
        + (iface.name ? '  (' + iface.name + ')' : '') + (iface.driver ? '  driver=' + iface.driver : ''));
    });
    if (entry.hint) lines.push('  ! ' + entry.hint);
  });
  return lines.join('\n');
}

function usbRowHtml(entry) {
  const node = entry.node;
  const item = entry.item || { node: node, port: null, children: node.children || [] };
  const port = item.port;
  const children = item.children || [];
  const expanded = state.usbTreeExpanded.has(node.id);
  const toggle = children.length
    ? (expanded ? '▾' : '▸')
    : '·';
  const selected = node.id === state.usbTreeSelected;
  const iconKey = usbNodeIconKey(node);
  const emptyPort = node.kind === 'port' && !(node.children || []).length;

  const roles = (node.roles || []).map(function (role) {
    const weak = role.confidence && role.confidence !== 'high';
    // The basis lines go in the tooltip one per line. Each is escaped first and
    // the separator is joined in afterwards: `escapeHtml` would turn an `&#10;`
    // passed through it into the literal text "&#10;", and a raw newline in an
    // attribute value is collapsed to a space by the parser before the tooltip
    // ever sees it. The entity is the only spelling that survives both.
    const title = (role.basis || []).map(escapeHtml).join('&#10;');
    return '<span class="usb-role is-' + escapeHtml(iconKey) + (weak ? ' is-weak' : '') + '" title="' + title + '">'
      + escapeHtml(role.label || role.kind) + (weak ? '·' + usbConfidenceText(role.confidence) : '')
      + '</span>';
  }).join('');

  // Interfaces always show their own tty/netdev. A device or hub only shows the
  // aggregate while collapsed: open, the same names are on the interface rows
  // right below, and repeating them there is noise.
  const showEndpoints = node.kind === 'interface' || !expanded || !children.length;
  const endpoints = showEndpoints
    ? usbTtyChipsHtml(node.tty) + (node.kind === 'interface' || node.kind === 'device' ? usbNetChipsHtml(node.net) : '')
    : '';

  const portChip = port
    ? '<span class="usb-port-chip" title="' + escapeHtml([port.label, port.state].filter(Boolean).join(' · ')) + '">'
      + 'P' + escapeHtml(port.port_number != null ? String(port.port_number) : '?') + '</span>'
    : '';

  // The toggle marker is on the triangle, not on the row: the click handler
  // asks `closest('[data-usb-toggle]')`, so putting it on the row would make
  // every click in the row -- including on the label -- a toggle, and no node
  // with children could ever be selected.
  const toggleHtml = '<span class="usb-toggle' + (children.length ? '' : ' is-empty') + '"'
    + (children.length ? ' data-usb-toggle="' + escapeHtml(node.id) + '"' : '')
    + '>' + toggle + '</span>';

  return '<div class="usb-row is-kind-' + escapeHtml(node.kind) + (selected ? ' is-selected' : '') + (emptyPort ? ' is-dim' : '')
    + '" data-usb-node="' + escapeHtml(node.id) + '"'
    + ' role="treeitem" aria-selected="' + (selected ? 'true' : 'false') + '"'
    + (children.length ? ' aria-expanded="' + (expanded ? 'true' : 'false') + '"' : '') + '>'
    + usbGuidesHtml(entry)
    + toggleHtml
    + usbIconHtml(iconKey)
    + portChip
    + '<span class="usb-node-label" title="' + escapeHtml(node.label || node.id) + '">' + escapeHtml(node.label || node.id) + '</span>'
    + endpoints
    + roles
    + '<span class="usb-node-summary">' + escapeHtml(emptyPort ? '空' : usbRowSummary(node)) + '</span>'
    + '</div>';
}


// The lines that make a flat indented list read as a tree, drawn as boxes rather
// than as `├─` characters: the column of a box is fixed, so a font without the
// box-drawing glyphs cannot shift the whole level sideways, and the label stays
// the only text in the row.
//
// One box per ancestor level, then the row's own connector -- which is why the
// host controllers get one too rather than being drawn bare: a child of the
// first host draws a vertical in column 0 that has to land under something, and
// the host's own connector is what it lands under. An ancestor's box is a
// full-height vertical (`is-line`) when a drawn sibling still follows it, and
// empty when it does not -- that empty case is what stops a line hanging in
// mid-air under a parent with nothing left below it. The own connector turns
// right at the row's centre, and closes with `is-elbow` when this is the last
// drawn sibling, so the line stops instead of continuing down.
function usbGuidesHtml(entry) {
  const parts = entry.lasts.map(function (isLast) {
    // A vertical travels down through this row only if a drawn sibling still
    // follows that ancestor. For the last one, nothing does, and the column is
    // left empty -- which is what keeps a line from ending in mid-air.
    return '<span class="usb-guide' + (isLast ? '' : ' is-line') + '"></span>';
  });
  parts.push('<span class="usb-guide ' + (entry.isLast ? 'is-elbow' : 'is-branch') + '"></span>');
  return '<span class="usb-guides" aria-hidden="true">' + parts.join('') + '</span>';
}

function usbConfidenceText(confidence) {
  return { high: '高', medium: '中', low: '低' }[confidence] || confidence;
}

function usbNodeSummary(node) {
  const parts = [];
  if (node.state && node.state !== 'configured') parts.push(node.state);
  if (node.vid_pid && (node.kind === 'device' || node.kind === 'hub')) parts.push(node.vid_pid);
  if (node.class_triple) parts.push(node.class_triple);
  if (node.driver) parts.push('driver=' + node.driver);
  return parts.join(' · ');
}

// The muted tail of a topology row. Shorter than usbNodeSummary: the netdev is
// already a chip on the row, and for a device the class triple says less than
// its link speed.
function usbRowSummary(node) {
  const parts = [];
  if (node.state && node.state !== 'configured') parts.push(node.state);
  if (node.kind === 'interface') {
    if (node.class_triple) parts.push(node.class_triple);
    if (node.driver) parts.push(node.driver);
  } else {
    if (node.vid_pid && (node.kind === 'device' || node.kind === 'hub')) parts.push(node.vid_pid);
    const speed = usbSpeedText(node.speed);
    if (speed) parts.push(speed);
  }
  return parts.join(' · ');
}

async function toggleUsbNode(nodeId) {
  usbTreeState();
  if (state.usbTreeExpanded.has(nodeId)) {
    state.usbTreeExpanded.delete(nodeId);
  } else {
    state.usbTreeExpanded.add(nodeId);
  }
  renderUsbTree();
}

async function selectUsbNode(nodeId) {
  usbTreeState();
  state.usbTreeSelected = nodeId;
  renderUsbTree();
  if (els.usbTreeDetailEmpty) els.usbTreeDetailEmpty.classList.add('hidden');
  if (els.usbTreeDetailBody) {
    els.usbTreeDetailBody.classList.remove('hidden');
    els.usbTreeDetailBody.innerHTML = '<div class="usb-detail-empty">读取节点详情…</div>';
  }

  try {
    let detail = state.usbTreeDetails.get(nodeId);
    if (!detail) {
      // Fetched one node at a time: the whole tree carries no descriptor
      // tables because that response would be ~35x the size.
      detail = await requestJson('/api/usb/tree?node=' + encodeURIComponent(nodeId));
      state.usbTreeDetails.set(nodeId, detail);
    }
    if (state.usbTreeSelected !== nodeId) return;
    renderUsbNodeDetail(detail);
  } catch (error) {
    if (els.usbTreeDetailBody) {
      els.usbTreeDetailBody.innerHTML = '<div class="usb-detail-empty">节点详情读取失败：'
        + escapeHtml(error.message || String(error)) + '</div>';
    }
  }
}

// `keepEmpty` separates the two kinds of row this builds. A fact row is skipped
// when empty, because "no serial number" and "this node has no serial-number
// concept" look the same in a fact list and neither is worth a blank line. A
// descriptor row is never skipped: the field table's whole job is to show the
// descriptor's byte layout in order, so a dropped row makes the table lie about
// the layout -- and it would take the field's note down with it.
function usbFieldRow(name, value, note, keepEmpty) {
  if (!value && !keepEmpty) return '';
  return '<div class="usb-field-name">' + escapeHtml(name) + '</div>'
    + '<div class="usb-field-value">' + escapeHtml(value)
    + (note ? ' <span class="usb-field-note">' + escapeHtml(note) + '</span>' : '')
    + '</div>';
}

function renderUsbNodeDetail(node) {
  if (!els.usbTreeDetailBody) return;
  const sections = [];

  const treeNode = usbFindNode(state.usbTree, node.id) || node;
  const head = '<div class="usb-detail-head">'
    + usbIconHtml(usbNodeIconKey(treeNode))
    + '<span class="usb-detail-title">' + escapeHtml(node.label || node.id) + '</span>'
    + '<span class="usb-detail-id">' + escapeHtml(node.id) + ' · ' + escapeHtml(node.kind) + '</span>'
    + '</div>';
  sections.push(head);

  // Keyed on the node having ports, not on its kind. A `port` node carries the
  // tty of the device plugged into it, and that is exactly the node a reader
  // arriving from the physical socket is looking at -- requiring device or
  // interface left the one obvious "open this" button off the row they picked.
  const ports = node.tty || [];
  if (ports.length) {
    const buttons = ports.map(function (name) {
      return '<button class="icon-btn has-label" data-usb-open="' + escapeHtml(name) + '">'
        + '<svg class="icon"><use href="#i-terminal"/></svg>' + escapeHtml(name) + '</button>';
    }).join('');
    sections.push('<div class="usb-detail-actions">' + buttons + '</div>');
  }

  const fields = [
    usbFieldRow('VID:PID', node.vid_pid),
    usbFieldRow('总线 / 地址', [node.bus, node.address].filter(function (v) { return v != null; }).join(' / ')),
    usbFieldRow('物理端口', node.port_number != null ? String(node.port_number) : ''),
    usbFieldRow('接口号', node.interface_number != null ? String(node.interface_number) : ''),
    usbFieldRow('类别', node.class_triple),
    usbFieldRow('驱动', node.driver),
    usbFieldRow('速率', usbSpeedText(node.speed)),
    usbFieldRow('状态', node.state),
    usbFieldRow('厂商', node.manufacturer),
    usbFieldRow('产品', node.product),
    usbFieldRow('序列号', node.serial),
    // The tty names, which is what the reader takes away from here. This row
    // used to read `node.device_node_id`, a field the backend has never emitted,
    // so it was always empty and always dropped -- the one fact the pane is for,
    // silently missing from it.
    usbFieldRow('串口设备', (node.tty || []).join(' ')),
    usbFieldRow('网卡', (node.net || []).join(' ')),
  ].filter(Boolean).join('');
  const summary = ((state.usbTree || {}).devices || []).find(function (entry) { return entry.id === node.id; });
  if (summary && summary.hint) {
    sections.push('<div class="usb-section"><div class="usb-section-title">为什么没有串口</div>'
      + '<div class="usb-caveat">' + escapeHtml(summary.hint) + '</div></div>');
  }
  if (fields) {
    sections.push('<div class="usb-section"><div class="usb-section-title">Facts</div>'
      + '<div class="usb-fields">' + fields + '</div></div>');
  }

  // A composite device has no function of its own; what it offers is the list
  // of its interfaces, each with its port or netdev and what it was judged to be.
  if (summary && (summary.interfaces || []).length) {
    const rows = summary.interfaces.map(function (iface) {
      const endpoints = (iface.tty || []).concat(iface.net || []).join(' ') || (iface.driver ? '—' : '无驱动');
      const weak = iface.role_confidence && iface.role_confidence !== 'high';
      const role = iface.role_label
        ? escapeHtml(iface.role_label) + (weak ? ' · ' + escapeHtml(usbConfidenceText(iface.role_confidence)) : '')
        : '';
      return '<li data-usb-node="' + escapeHtml(iface.id) + '">'
        + '<b>If ' + escapeHtml(iface.number != null ? String(iface.number) : '?') + '</b> '
        + escapeHtml(endpoints) + (role ? ' · ' + role : '')
        + (iface.name ? ' · ' + escapeHtml(iface.name) : '')
        + (iface.driver ? ' · driver=' + escapeHtml(iface.driver) : '')
        + '</li>';
    }).join('');
    sections.push('<div class="usb-section"><div class="usb-section-title">接口 '
      + '<span class="usb-field-note">' + summary.interfaces.length + '</span></div>'
      + '<ul class="usb-basis">' + rows + '</ul></div>');
  }

  (node.roles || []).forEach(function (role) {
    const basis = (role.basis || []).map(function (line) {
      return '<li>' + escapeHtml(line) + '</li>';
    }).join('');
    sections.push('<div class="usb-section">'
      + '<div class="usb-section-title">角色 · ' + escapeHtml(role.label || role.kind)
      + ' <span class="usb-field-note">置信度 ' + escapeHtml(usbConfidenceText(role.confidence)) + '</span></div>'
      + '<ul class="usb-basis">' + basis + '</ul>'
      + (role.note ? '<div class="usb-caveat">' + escapeHtml(role.note) + '</div>' : '')
      + '</div>');
  });

  if ((node.notes || []).length) {
    sections.push('<div class="usb-section"><div class="usb-section-title">说明</div>'
      + '<ul class="usb-basis">' + node.notes.map(function (note) {
        return '<li>' + escapeHtml(note) + '</li>';
      }).join('') + '</ul></div>');
  }

  if ((node.descriptors || []).length) {
    sections.push('<div class="usb-section"><div class="usb-section-title">Descriptors</div>'
      + node.descriptors.map(usbDescriptorHtml).join('') + '</div>');
  } else if (state.usbTree && state.usbTree.detail_level !== 'full') {
    // The platform, not the device: say which of the two it is rather than
    // leaving an empty box the reader would have to interpret.
    sections.push('<div class="usb-section"><div class="usb-section-title">Descriptors</div>'
      + '<div class="usb-caveat">'
      + escapeHtml(state.usbTree.detail_note || '此平台不提供原始描述符。') + '</div></div>');
  }

  els.usbTreeDetailBody.innerHTML = sections.join('');
}

function usbDescriptorHtml(descriptor) {
  const rows = (descriptor.fields || []).map(function (field) {
    return usbFieldRow(field.name, field.value, field.note, true);
  }).join('');
  const table = rows
    ? '<div class="usb-descriptor-body"><div class="usb-fields">' + rows + '</div></div>'
    : '<div class="usb-descriptor-body"><div class="usb-caveat">'
      + escapeHtml(descriptor.note || '未识别的描述符类型，仅显示原始字节。') + '</div></div>';

  const children = (descriptor.children || []).map(usbDescriptorHtml).join('');
  return '<div class="usb-descriptor">'
    + '<div class="usb-descriptor-head"><span>' + escapeHtml(descriptor.type_name) + '</span>'
    + '<span class="usb-field-note">offset ' + descriptor.offset + ' · ' + descriptor.length + ' bytes</span></div>'
    + table
    + (descriptor.raw_hex
      ? '<pre class="usb-descriptor-raw">' + escapeHtml(descriptor.raw_hex) + '</pre>'
      : '')
    + children
    + '</div>';
}

function usbTreeAsText() {
  const tree = state.usbTree;
  if (!tree) return '';
  const lines = [];
  // The same shape the page draws, in `tree`'s own glyphs, so a paste into a
  // ticket carries the hierarchy rather than a flat list of indented lines. The
  // whole tree is dumped, not the drawn subset: a copy that silently dropped the
  // collapsed branches would be the one artefact where the reader cannot see
  // that something is missing. The host controllers take a connector like every
  // other node, so that a vertical inside one host's subtree lands under the
  // line of the host it belongs to -- the same reason the page draws one there.
  (function walk(nodes, prefix) {
    (nodes || []).forEach(function (node, index) {
      const isLast = index === (nodes || []).length - 1;
      const summary = usbNodeSummary(node);
      const roles = (node.roles || []).map(function (role) {
        return '[' + (role.label || role.kind) + '·' + usbConfidenceText(role.confidence) + ']';
      }).join(' ');
      lines.push(prefix + (isLast ? '└─ ' : '├─ ') + (node.label || node.id)
        + (summary ? '  · ' + summary : '')
        + (roles ? '  ' + roles : '')
        + ((node.tty || []).length ? '  tty=' + node.tty.join(',') : ''));
      walk(node.children, prefix + (isLast ? '   ' : '│  '));
    });
  })(tree.hosts, '');
  const body = lines.join('\n');
  // The same caveats the page shows, so a pasted tree carries its own limits
  // with it -- the paste is usually where the reader loses the on-screen note.
  const caveats = usbTreeCaveats(tree);
  return caveats.length ? body + '\n\n' + caveats.join('\n') : body;
}

function expandAllUsbNodes(expand) {
  usbTreeState();
  state.usbTreeExpanded = new Set();
  if (expand) {
    (function walk(nodes) {
      (nodes || []).forEach(function (node) {
        if ((node.children || []).length) state.usbTreeExpanded.add(node.id);
        walk(node.children);
      });
    })(state.usbTree ? state.usbTree.hosts : []);
  } else {
    ((state.usbTree || {}).hosts || []).forEach(function (host) {
      state.usbTreeExpanded.add(host.id);
    });
  }
  renderUsbTree();
}

function bindUsbTree() {
  // One delegated listener per control, so a re-render never leaves a stale
  // handler behind on a row that no longer exists.
  els.usbTreeList?.addEventListener('click', function (event) {
    const openButton = event.target.closest('[data-usb-open]');
    if (openButton) {
      void openSessionOnUsbPort(openButton.getAttribute('data-usb-open'));
      return;
    }
    if (event.target.closest('[data-usb-other-toggle]')) {
      usbTreeState();
      state.usbTreeShowOther = !state.usbTreeShowOther;
      renderUsbTree();
      return;
    }
    const row = event.target.closest('[data-usb-node]');
    if (!row) return;
    const nodeId = row.getAttribute('data-usb-node');
    // The disclosure triangle toggles without changing the selection; the rest
    // of the row selects.
    if (event.target.closest('[data-usb-toggle]')) {
      void toggleUsbNode(nodeId);
      return;
    }
    void selectUsbNode(nodeId);
  });

  // Open a session on one of a node's ports. Reuses the existing new-session
  // modal and port picker rather than opening a port from this page.
  els.usbTreeDetailBody?.addEventListener('click', function (event) {
    const button = event.target.closest('[data-usb-open]');
    if (!button) {
      const target = event.target.closest('[data-usb-node]');
      if (target) void selectUsbNode(target.getAttribute('data-usb-node'));
      return;
    }
    void openSessionOnUsbPort(button.getAttribute('data-usb-open'));
  });

  initUsbSplitResize();
  els.usbTreeRefresh?.addEventListener('click', function () { void loadUsbTree(true); });
  els.usbTreeViewDevices?.addEventListener('click', function () { setUsbTreeView('devices'); });
  els.usbTreeViewTopology?.addEventListener('click', function () { setUsbTreeView('topology'); });
  els.usbTreeExpand?.addEventListener('click', function () { expandAllUsbNodes(true); });
  els.usbTreeCollapse?.addEventListener('click', function () { expandAllUsbNodes(false); });
  els.usbTreeEmptyPorts?.addEventListener('click', function () {
    usbTreeState();
    state.usbTreeShowEmptyPorts = !state.usbTreeShowEmptyPorts;
    renderUsbTree();
  });
  els.usbTreeCopy?.addEventListener('click', function () {
    const text = usbDeviceViewActive() ? usbDevicesAsText(state.usbTree) : usbTreeAsText();
    if (text && navigator.clipboard?.writeText) {
      navigator.clipboard.writeText(text).catch(function () {});
    }
  });
  els.usbTreeFilter?.addEventListener('input', function () {
    usbTreeState();
    state.usbTreeFilterText = els.usbTreeFilter.value || '';
    renderUsbTree();
  });
}

async function openSessionOnUsbPort(device) {
  await openNewSessionModal('serial');
  selectModalPort(device);
}

function updateSummary(key, value) {
  if (!els.analysisSummary) {
    return;
  }
  els.analysisSummary.innerHTML = rowHtml(key, value);
}

function rowHtml(key, value) {
  return `<div class="summary-row"><span class="summary-key">${escapeHtml(key)}</span><span class="summary-value">${escapeHtml(String(value || ''))}</span></div>`;
}

// The status bar carries the app's one port indicator: a state-colored dot
// plus the active session's port and baud. The old per-port LED row in the top
// bar duplicated this at a glance and said nothing the dot does not.
function renderFooterSession() {
  if (!els.footerSession) return;

  if (!state.sessionId) {
    els.footerSession.className = 'status-item status-session state-idle';
    els.footerSession.innerHTML = '<span class="status-dot"></span><span class="status-session-text">No session</span>';
    els.footerSession.title = 'No session';
    return;
  }

  const info = getActiveSessionInfo();
  const entry = terminalMap.get(state.sessionId);
  const stateLabel = String(info?.state || '').toLowerCase() || 'connecting';
  const sessionType = String(info?.type || '').toLowerCase();
  const port = info?.port || entry?.port || '';
  const baud = info?.baudrate || state.serialConfig.baudrate || '';
  const isRemote = sessionType === 'ssh' || sessionType === 'telnet';

  let stateClass = 'state-idle';
  if (stateLabel === 'connected') {
    stateClass = 'state-connected';
  } else if (stateLabel === 'connecting') {
    stateClass = 'state-connecting';
  } else if (stateLabel === 'failed' || stateLabel === 'closed' || stateLabel === 'disconnected') {
    stateClass = 'state-failed';
  }

  // Serial sessions read as /dev/ttyUSB0:115200. Remote sessions have no baud
  // and no device node, so their endpoint is the whole label.
  let label;
  if (!port) {
    label = state.sessionId.replace(/^sess_/, '').slice(0, 12);
  } else if (isRemote) {
    label = port;
  } else {
    label = `${port}:${baud || '?'}`;
  }

  els.footerSession.className = `status-item status-session ${stateClass}`;
  els.footerSession.innerHTML = `<span class="status-dot"></span><span class="status-session-text">${escapeHtml(label)}</span>`;
  els.footerSession.title = isRemote
    ? `${sessionType.toUpperCase()} ${port} — ${stateLabel}`
    : `${port || state.sessionId}${baud ? ` @ ${baud}` : ''} — ${stateLabel}`;
}

function setBusy(isBusy, label = 'Running') {
  state.isBusy = isBusy;
  updateFooterStatus();
}

function updateFooterStatus() {
  if (els.footerRuntime) {
    els.footerRuntime.innerHTML = state.isBusy
      ? '<span class="status-dot"></span>probeX <b>busy</b>'
      : '<span class="status-dot"></span>probeX';
  }
  renderFooterSession();
  updateFooterMarkers();
  if (els.footerMode) {
    els.footerMode.textContent = state.sendMode.toUpperCase();
  }
  if (els.footerPlatform) {
    els.footerPlatform.textContent = 'Linux';
  }
  updateTerminalSessionBadge();
  syncExplorerWithActiveSession();
  updateExplorerCloseButton();
}

function updateExplorerCloseButton() {
  updateExplorerTarget();
  if (!els.explorerCloseSession) return;
  const bound = explorerBoundSession();
  els.explorerCloseSession.disabled = !bound;
  els.explorerCloseSession.title = bound
    ? `Close SSH session ${explorerTargetLabel(bound)}`
    : 'No SSH session bound to Explorer';
}

const TERMINAL_SESSION_TAB_LIMIT = 3;

function terminalSessionDisplay(session, peers) {
  var sessionId = String(session?.sessionId || '');
  var stateLabel = String(session?.state || '').toLowerCase();
  var portLabel = String(session?.port || '');
  var baud = session?.baudrate || '';
  var entry = terminalMap.get(sessionId);

  if (!portLabel && entry?.port) portLabel = entry.port;
  if (!stateLabel) stateLabel = 'connecting';
  if (!baud) baud = state.serialConfig.baudrate || '?';
  if (!portLabel) portLabel = sessionId.replace(/^sess_/, '').slice(0, 12) || sessionId;

  var sessionType = String(session?.type || '').toLowerCase();
  var isRemoteSession = sessionType === 'ssh' || sessionType === 'telnet';
  var shortPort = portLabel.replace(/^\/dev\//, '');
  var displayText = isRemoteSession ? shortPort : shortPort + ' @ ' + baud;
  var titleText = isRemoteSession
    ? sessionType.toUpperCase() + ' ' + portLabel + ' - ' + stateLabel
    : portLabel + ' @ ' + baud + ' - ' + stateLabel;

  if (!isRemoteSession && stateLabel === 'connected' && isLikelyAtPort(portLabel)) {
    displayText = shortPort + ' @ ' + baud + ' AT';
  }
  // Instances of one endpoint would otherwise share a label, leaving no way to
  // tell which pill is the terminal on screen.
  var instanceTag = sessionInstanceTag(session, peers || [], '');
  if (stateLabel === 'connecting') {
    displayText = isRemoteSession ? shortPort + ' connecting' : shortPort + ' @ ' + baud + ' connecting';
  } else if (stateLabel === 'failed' || stateLabel === 'closed' || stateLabel === 'disconnected') {
    displayText = shortPort + ' (' + stateLabel + ')';
  }
  if (instanceTag) titleText += ' (' + instanceTag + ')';
  // A user-given name stands in for the port/host; the title keeps the target.
  var alias = sessionAliasFor(session);
  if (alias) {
    if (stateLabel === 'connecting') displayText = alias + ' connecting';
    else if (stateLabel === 'failed' || stateLabel === 'closed' || stateLabel === 'disconnected') displayText = alias + ' (' + stateLabel + ')';
    else displayText = alias;
    titleText = alias + ' · ' + titleText;
  }

  return {
    sessionId,
    stateLabel,
    displayText,
    instanceTag,
    titleText,
    className: 'terminal-session-badge terminal-session-tab state-'
      + (stateLabel.replace(/[^a-z0-9_-]/g, '') || 'unknown'),
  };
}

function terminalSessionTabSessions() {
  var sessions = applySessionOrder(
    deduplicateSessions(state.sessionsCache || []),
    liveSessionOrderKey,
  ).filter(function(session) { return Boolean(session?.sessionId); });

  // A connect event can make the active session visible before the sessions
  // refresh lands. Keep that tab present instead of briefly falling back to
  // "No session" while the terminal itself is already usable.
  if (state.sessionId && !sessions.some(function(session) {
    return session.sessionId === state.sessionId;
  })) {
    sessions.push({ sessionId: state.sessionId, state: 'connecting', port: terminalMap.get(state.sessionId)?.port || '' });
  }
  return sessions;
}

function splitTerminalSessionTabs(sessions) {
  if (sessions.length <= TERMINAL_SESSION_TAB_LIMIT) {
    return { visible: sessions, hidden: [] };
  }

  var activeIndex = sessions.findIndex(function(session) {
    return session.sessionId === state.sessionId;
  });
  if (activeIndex >= 0 && activeIndex < TERMINAL_SESSION_TAB_LIMIT) {
    return {
      visible: sessions.slice(0, TERMINAL_SESSION_TAB_LIMIT),
      hidden: sessions.slice(TERMINAL_SESSION_TAB_LIMIT),
    };
  }

  // Keep the active terminal one click away. The last slot goes to it when it
  // falls beyond the limit; the menu then holds every session not on display.
  var visible = sessions.slice(0, TERMINAL_SESSION_TAB_LIMIT - 1);
  if (activeIndex >= 0) visible.push(sessions[activeIndex]);
  else visible = sessions.slice(0, TERMINAL_SESSION_TAB_LIMIT);
  var visibleIds = new Set(visible.map(function(session) { return session.sessionId; }));
  return {
    visible,
    hidden: sessions.filter(function(session) { return !visibleIds.has(session.sessionId); }),
  };
}

function renderTerminalSessionTab(session, peers) {
  var display = terminalSessionDisplay(session, peers);
  var isActive = display.sessionId === state.sessionId;
  return `<span class="${display.className}${isActive ? ' is-active' : ''}" data-session-tab="${escapeHtml(display.sessionId)}" role="tab" tabindex="0" aria-selected="${isActive ? 'true' : 'false'}" title="${escapeHtml(display.titleText)}">`
    + `<span class="terminal-session-badge-text">${escapeHtml(display.displayText)}</span>`
    + (display.instanceTag ? `<span class="terminal-session-instance">${escapeHtml(display.instanceTag)}</span>` : '')
    + `<button class="session-close-btn" type="button" data-close-terminal-session="${escapeHtml(display.sessionId)}" title="Disconnect ${escapeHtml(display.displayText)}" aria-label="Disconnect ${escapeHtml(display.displayText)}">${iconMarkup('x')}</button>`
    + '</span>';
}

function showTerminalSessionOverflow(trigger, sessions, peers) {
  if (!trigger || !sessions.length) return;
  var rect = trigger.getBoundingClientRect();
  var specs = sessions.map(function(session) {
    var display = terminalSessionDisplay(session, peers || sessions);
    return {
      label: display.displayText + (display.instanceTag ? ' ' + display.instanceTag : ''),
      hint: display.stateLabel,
      run: function() { selectSessionForView(display.sessionId); },
    };
  });
  showSessionContextMenu(rect.left, rect.bottom + 4, specs);
}

function bindTerminalSessionTabs() {
  var tabs = els.terminalSessionTabs;
  if (!tabs) return;

  function activateTab(target) {
    var tab = target?.closest?.('[data-session-tab]');
    if (!tab || !tabs.contains(tab)) return;
    var sessionId = tab.getAttribute('data-session-tab') || '';
    if (sessionId) selectSessionForView(sessionId);
  }

  tabs.addEventListener('click', function(event) {
    var close = event.target.closest?.('[data-close-terminal-session]');
    if (close && tabs.contains(close)) {
      event.preventDefault();
      event.stopPropagation();
      void disconnectSession(close.getAttribute('data-close-terminal-session') || '');
      return;
    }

    var overflow = event.target.closest?.('[data-session-overflow]');
    if (overflow && tabs.contains(overflow)) {
      event.preventDefault();
      event.stopPropagation();
      var all = terminalSessionTabSessions();
      showTerminalSessionOverflow(overflow, splitTerminalSessionTabs(all).hidden, all);
      return;
    }

    activateTab(event.target);
  });

  tabs.addEventListener('keydown', function(event) {
    if (event.key !== 'Enter' && event.key !== ' ') return;
    var tab = event.target.closest?.('[data-session-tab]');
    if (!tab || event.target.closest?.('[data-close-terminal-session]')) return;
    event.preventDefault();
    activateTab(tab);
  });
}

function updateTerminalSessionBadge() {
  var tabs = els.terminalSessionTabs;
  if (!tabs) return;

  var sessions = terminalSessionTabSessions();
  if (!sessions.length) {
    tabs.innerHTML = '<span class="terminal-session-badge no-session" title="No active session">No session</span>';
    return;
  }

  var split = splitTerminalSessionTabs(sessions);
  tabs.innerHTML = split.visible.map(function(session) { return renderTerminalSessionTab(session, sessions); }).join('')
    + (split.hidden.length
      ? `<button class="terminal-session-more" type="button" data-session-overflow title="${split.hidden.length} more open session${split.hidden.length === 1 ? '' : 's'}" aria-haspopup="menu">+${split.hidden.length}${iconMarkup('chevron-down')}</button>`
      : '');
}

function setTerminal(value) {
  state.terminalText = clampTextBuffer(value, MAX_TERMINAL_TEXT_CHARS);
  if (els.terminalFallback) {
    els.terminalFallback.textContent = state.terminalText;
    els.terminalFallback.scrollTop = els.terminalFallback.scrollHeight;
  }
}

function clearTerminalBuffer() {
  clearLineSelection();
  lastLineNumberHtml = '';
  scheduleLiveLineNumberRefresh();
  setTerminal('');
}

function appendTerminal(value, addNewline = true) {
  const next = appendBoundedText(state.terminalText, value, addNewline, MAX_TERMINAL_TEXT_CHARS);
  setTerminal(next);
  // Raw device chunks use addNewline=false and never enter the application log.
  if (addNewline) { recordAppEvent(value); }
}

function recordAppEvent(value, sessionId = state.sessionId || '') {
  const event = ProbexAnalysis.appEventFromNotice(value, sessionId);
  if (!event) { return; }
  state.events.items.push(event);
  if (state.events.items.length > 2000) {
    const excess = state.events.items.length - 2000;
    state.events.items.splice(0, excess);
    state.events.dropped += excess;
  }
  if (state.analysisDock.open && state.activeConsoleTab === 'output') { scheduleConsoleRender(); }
}

function filteredAppEvents() {
  const { query, level, session, items } = state.events;
  const needle = query.trim().toLowerCase();
  return items.filter((event) => (
    (!level || event.level === level)
    && (session !== 'current' || event.sessionId === (state.sessionId || ''))
    && (!needle || `${event.timestamp} ${event.level} ${event.source} ${event.sessionId} ${event.message}`.toLowerCase().includes(needle))
  ));
}

function formatAppEvents(events) {
  return events.map((event) => `${event.timestamp}  ${event.level.padEnd(5)}  [${event.source}] [${event.sessionId || 'app'}] ${event.message}`).join('\n');
}

function renderAppEvents() {
  const events = filteredAppEvents();
  const content = formatAppEvents(events) || 'No application events match the current filters.';
  const scrollTop = els.analysisConsole.scrollTop;
  if (els.analysisConsole.textContent !== content) { els.analysisConsole.textContent = content; }
  els.analysisConsole.scrollTop = state.events.follow ? els.analysisConsole.scrollHeight : scrollTop;
  els.eventsFollow?.setAttribute('aria-pressed', String(state.events.follow));
  if (els.eventsFollow) { els.eventsFollow.textContent = state.events.follow ? 'Following' : 'Paused'; }
  if (els.eventsCount) {
    els.eventsCount.textContent = `${events.length} / ${state.events.items.length} events${state.events.dropped ? ` · ${state.events.dropped} older discarded` : ''}`;
  }
}

/**
 * Sends keystrokes to a session's device.
 *
 * `targetSessionId` defaults to the active session, which is what every caller
 * meant before the sidebar could hold a session of its own; the mirror passes
 * its bound id explicitly so typing there cannot land in the main panel's port.
 */
// Each send is its own HTTP request, and concurrent requests may reach the
// backend in any order. Keystrokes have to arrive in the order they were typed
// -- a reordered password is silently wrong -- so sends to one session queue
// behind each other.
const rawSendChains = new Map();

async function sendRawData(text, targetSessionId) {
  const sessionId = targetSessionId || resolveActiveSessionId();
  if (!sessionId) {
    return;
  }
  const previous = rawSendChains.get(sessionId);
  const current = previous
    ? previous.then(() => sendRawDataNow(text, sessionId))
    : sendRawDataNow(text, sessionId);
  rawSendChains.set(sessionId, current);
  try {
    await current;
  } finally {
    if (rawSendChains.get(sessionId) === current) { rawSendChains.delete(sessionId); }
  }
}

async function sendRawDataNow(text, sessionId) {
  const activeSession = getActiveSessionInfo(sessionId);
  const protocol = activeSession?.type || 'serial';
  try {
    if (protocol === 'ssh' || protocol === 'telnet') {
      await requestJson(`/api/${protocol}/${encodeURIComponent(sessionId)}/send-text`, {
        method: 'POST',
        body: { text },
      });
    } else {
      const payload = toBase64Utf8(text);
      await requestJson(`/api/serial/${encodeURIComponent(sessionId)}/send-raw`, {
        method: 'POST',
        body: { base64: payload },
      });
    }
  } catch (error) {
    appendTerminal(`[app] raw input failed: ${error.message}`);
    writeToTerminals(`\r\n\x1b[31m[raw error] ${error.message}\x1b[0m\r\n`);
  }
}

function getActiveSessionInfo(sessionId = state.sessionId) {
  if (!sessionId) return null;
  return (state.sessionsCache || []).find((session) => session.sessionId === sessionId) || null;
}

function ensureActiveSessionSelection(sessions) {
  if (!Array.isArray(sessions) || !sessions.length) {
    state.sessionId = '';
    return;
  }
  if (state.sessionId && sessions.some((session) => session.sessionId === state.sessionId)) {
    return;
  }
  const connected = sessions.find((session) =>
    String(session.state || '').toLowerCase() === 'connected'
  );
  state.sessionId = connected?.sessionId || sessions[0].sessionId || '';
}

function resolveActiveSessionId() {
  if (state.sessionId) {
    return state.sessionId;
  }
  if (Array.isArray(state.sessionsCache) && state.sessionsCache.length) {
    const connected = state.sessionsCache.find((session) =>
      String(session.state || '').toLowerCase() === 'connected'
    );
    if (connected) {
      state.sessionId = connected.sessionId;
      return state.sessionId;
    }
  }
  return '';
}

function writeLiveTerminal(text, onApplied) {
  if (!xterm || typeof xterm.write !== 'function') {
    return;
  }
  // `onApplied` runs once xterm has parsed this write. xterm applies writes in
  // order, so the buffer a callback observes contains exactly this write and
  // everything before it — which is what lets the monitor read where each line
  // landed. Called synchronously with a callback when the write was empty, in
  // which case there is nothing to observe; the monitor tolerates that.
  if (typeof onApplied === 'function') {
    xterm.write(String(text || ''), () => { onApplied(); });
  } else {
    xterm.write(String(text || ''));
  }
  scheduleLiveLineNumberRefresh();
}

/**
 * Writes app-generated prose (banners, notices) to the active terminal.
 *
 * Separate from flushTerminalDataQueue on purpose: that one is the device data
 * hot path and must not pay a second map lookup per chunk. Nothing here goes
 * through the highlight wrapper, so callers pass text the device never sent.
 */
function writeToTerminals(text) {
  const value = String(text || '');
  if (xterm && typeof xterm.write === 'function') { xterm.write(value); }
  scheduleLiveLineNumberRefresh();
}

/**
 * Clears the active terminal. Every clear path routes through here.
 */
function clearTerminals() {
  clearTerminalBuffer();
  const stream = serialTimestampStates.get(state.activeTerminalKey);
  if (stream) {
    stream.lineStart = true;
    stream.linePrefix = '';
  }
  const reset = '\x1b[H\x1b[2J\x1b[3J';
  const marker = '\x1b[2m[cleared]\x1b[0m\r\n';
  if (xterm && typeof xterm.write === 'function') {
    xterm.write(reset);
    xterm.write(marker);
  }
}

// ── Highlight engine (v3) ────────────────────────────────────────────────
//
// Strategy:
//   1. Each xterm.write() call processes data immediately — no RAF buffering.
//      A small carry-over buffer holds partial lines across calls.
//   2. Non-SGR ANSI (cursor, erase, mode) acts as a SEGMENT BOUNDARY.
//      Text between non-SGR sequences is safe to highlight; the non-SGR
//      codes themselves pass through unchanged to xterm.js.
//   3. Within safe segments, we process line-by-line. For each line we
//      PRESERVE existing device SGR colors while injecting our highlight
//      SGR on top.
//   4. The result: device colors stay intact, custom highlights appear
//      on top, cursor/position codes never get corrupted.

function compileHighlightRules(rules) {
  if (!Array.isArray(rules)) { return []; }
  return rules.map(function(rule) {
    if (!rule || typeof rule.text !== 'string' || !rule.text.trim()) { return undefined; }
    var text = rule.text.trim();
    var source = escapeRegex(text);
    // `\b` only works next to a word char: `\broot@OpenWrt:\b` can never match
    // because `:` is followed by `~`. Anchor only the edges that are word chars.
    if (rule.wholeWord) {
      if (/^\w/.test(text)) { source = '\\b' + source; }
      if (/\w$/.test(text)) { source = source + '\\b'; }
    }
    try {
      return {
        pattern: new RegExp(source, rule.caseSensitive ? 'g' : 'gi'),
        sgr: ruleToSgr(rule),
        prefix: rule.caseSensitive ? text : text.toLowerCase(),
        caseSensitive: Boolean(rule.caseSensitive),
      };
    } catch (_) { return undefined; }
  }).filter(Boolean).slice(0, 200);
}

function escapeRegex(text) {
  return String(text).replace(/[\\^$.*+?()[\]{}|]/g, '\\$&');
}

function ruleToSgr(rule) {
  var codes = [];
  if (rule.bold) { codes.push('1'); }
  if (typeof rule.foreground === 'string') {
    var fg = hexToRgb(rule.foreground);
    if (fg) { codes.push('38;2;' + fg.r + ';' + fg.g + ';' + fg.b); }
  }
  if (typeof rule.background === 'string') {
    var bg = hexToRgb(rule.background);
    if (bg) { codes.push('48;2;' + bg.r + ';' + bg.g + ';' + bg.b); }
  }
  return codes.length > 0 ? codes.join(';') : '1;33';
}

function hexToRgb(value) {
  var match = /^#([0-9a-fA-F]{6})$/.exec(String(value || ''));
  if (!match) { return undefined; }
  var num = parseInt(match[1], 16);
  return { r: (num >> 16) & 255, g: (num >> 8) & 255, b: num & 255 };
}

function normalizeHighlightRule(value, index) {
  if (!value || typeof value !== 'object') { return undefined; }
  var text = typeof value.text === 'string' ? value.text : '';
  if (!text.trim()) { return undefined; }
  var rule = { text: text.trim() };
  if (typeof value.style === 'string' && HIGHLIGHT_STYLE_PRESETS.hasOwnProperty(value.style)) {
    var preset = HIGHLIGHT_STYLE_PRESETS[value.style];
    if (preset.foreground) { rule.foreground = preset.foreground; }
    if (preset.background) { rule.background = preset.background; }
    if (preset.bold !== undefined) { rule.bold = preset.bold; }
  }
  if (typeof value.foreground === 'string') { rule.foreground = value.foreground; }
  if (typeof value.background === 'string') { rule.background = value.background; }
  if (typeof value.bold === 'boolean') { rule.bold = value.bold; }
  if (typeof value.caseSensitive === 'boolean') { rule.caseSensitive = value.caseSensitive; }
  if (typeof value.wholeWord === 'boolean') { rule.wholeWord = value.wholeWord; }
  return rule;
}

function loadHighlightRules(rulesJson) {
  var normalized = (Array.isArray(rulesJson) ? rulesJson : [])
    .map(function(item, index) { return normalizeHighlightRule(item, index); })
    .filter(Boolean);
  state.highlightRules = compileHighlightRules(normalized);
}

// Returns true if text contains any non-SGR ANSI (cursor, erase, mode, etc).
// Used for deciding when to split segments.
function hasNonSgrAnsi(text) {
  ANSI_NON_SGR_PATTERN.lastIndex = 0;
  var result = ANSI_NON_SGR_PATTERN.test(String(text || ''));
  ANSI_NON_SGR_PATTERN.lastIndex = 0;
  return result;
}

function highlightAttentionWords(line) {
  return String(line || '').replace(/\b[A-Za-z][A-Za-z0-9_.+-]{1,31}\b/g, function(word) {
    if (ATTENTION_WORDS.has(word.toLowerCase())) {
      return '\x1b[1;37;41m' + word + '\x1b[0m';
    }
    return word;
  });
}

// Apply custom highlight rules to a plain-text string.
// Returns the string with SGR codes injected around matches.
function applyHighlightRulesToText(text) {
  if (!text || state.highlightRules.length === 0) return text;

  var segments = [{ text: String(text), colored: false }];
  for (var i = 0; i < state.highlightRules.length; i++) {
    var rule = state.highlightRules[i];
    var next = [];
    for (var s = 0; s < segments.length; s++) {
      var seg = segments[s];
      if (seg.colored || !seg.text) { next.push(seg); continue; }
      var lastIdx = 0, matched = false;
      rule.pattern.lastIndex = 0;
      var m = rule.pattern.exec(seg.text);
      while (m) {
        matched = true;
        if (m.index > lastIdx) {
          next.push({ text: seg.text.slice(lastIdx, m.index), colored: false });
        }
        next.push({ text: '\x1b[' + rule.sgr + 'm' + m[0] + '\x1b[0m', colored: true });
        lastIdx = m.index + m[0].length;
        m = rule.pattern.exec(seg.text);
      }
      if (!matched) {
        next.push(seg);
      } else if (lastIdx < seg.text.length) {
        next.push({ text: seg.text.slice(lastIdx), colored: false });
      }
    }
    segments = next;
  }
  return segments.map(function(seg) {
    if (seg.colored || !seg.text) return seg.text;
    return highlightAttentionWords(seg.text);
  }).join('');
}

// Highlight one line while preserving its existing SGR color codes.
// Splits the line at SGR boundaries, highlights each text segment,
// and re-applies the SGR after each highlight reset so device colors
// stay intact.
function highlightLinePreserveSgr(line) {
  if (!line || state.highlightRules.length === 0) return line;

  // Fast path: no SGR codes in this line — highlight the whole thing
  ANSI_SGR_PATTERN.lastIndex = 0;
  if (!ANSI_SGR_PATTERN.test(line)) {
    ANSI_SGR_PATTERN.lastIndex = 0;
    var clean = line.replace(/\r$/, ''); // strip trailing CR for matching
    var highlighted = applyHighlightRulesToText(clean);
    return line.endsWith('\r') ? highlighted + '\r' : highlighted;
  }
  ANSI_SGR_PATTERN.lastIndex = 0;

  // Line has device SGR codes — process each text segment between them
  var out = '';
  var cursor = 0;
  ANSI_SGR_PATTERN.lastIndex = 0;
  var m;
  while ((m = ANSI_SGR_PATTERN.exec(line)) !== null) {
    // Text before this SGR code — highlight it
    if (m.index > cursor) {
      out += applyHighlightRulesToText(line.slice(cursor, m.index));
    }
    // Pass through the original SGR code
    out += m[0];
    cursor = m.index + m[0].length;
  }
  // Remaining text after the last SGR code
  if (cursor < line.length) {
    out += applyHighlightRulesToText(line.slice(cursor));
  }
  ANSI_SGR_PATTERN.lastIndex = 0;
  return out;
}

// ── Write wrapper — no buffering, non-SGR-aware segmentation ─────────────

function createHighlightWriteWrapper(origWrite) {
  // carryOver holds text that doesn't end with a newline — it will be
  // prepended to the next write() call so patterns can match across
  // chunk boundaries.
  //
  // A write's callback is released as soon as everything the wrapper emitted
  // for it is applied — never held for the carried tail. The device feed
  // (writeMonitoredTerminal) waits for each callback before sending more, so
  // holding it would stall the stream until the carry timer fired, and the tail
  // would be flushed half-matched. The log monitor buffers unfinished lines
  // itself, so it does not need the tail in the buffer.
  var carryOver = '';
  var flushTimer = null;
  // Whether visible text has already been written on the current line.
  var lineDirty = false;
  // When the carry-over tail started being held back for a partial match.
  var holdSince = 0;
  var CARRY_FLUSH_MS = 60;
  var CARRY_HOLD_MAX_MS = 400;
  // Until this time an unterminated chunk is treated as the device echoing a
  // keystroke and is written at once. Holding it for the carry timer delayed
  // every typed character by ~60ms, and up to CARRY_HOLD_MAX_MS when the key
  // happened to start a rule (`t` → timeout, `e` → ERROR, `l` → login:).
  var interactiveUntil = 0;
  var INTERACTIVE_ECHO_MS = 500;

  function visibleText(text) {
    return String(text || '').replace(ANSI_ANY_PATTERN, '');
  }

  function trackLineState(text) {
    var idx = Math.max(text.lastIndexOf('\n'), text.lastIndexOf('\r'));
    if (idx >= 0) {
      lineDirty = visibleText(text.slice(idx + 1)).length > 0;
    } else if (!lineDirty && visibleText(text).length > 0) {
      lineDirty = true;
    }
  }

  function writeApplied(text, onApplied) {
    trackLineState(text);
    if (typeof onApplied === 'function') { origWrite(text, onApplied); } else { origWrite(text); }
  }

  // A device prompt such as `root@OpenWrt:~# ` has no line terminator and may
  // arrive split across reads that are further apart than CARRY_FLUSH_MS.
  // Flushing the first half would make the match impossible, so keep holding
  // a tail that could still grow into a rule match — only while nothing has
  // been shown on this line yet, so interactive echo after a prompt is never
  // delayed.
  function carryMayCompleteMatch() {
    if (lineDirty || !carryOver) return false;
    var vis = visibleText(carryOver);
    if (!vis) return false;
    var lower = vis.toLowerCase();
    for (var i = 0; i < state.highlightRules.length; i++) {
      var rule = state.highlightRules[i];
      if (!rule.prefix) continue;
      var hay = rule.caseSensitive ? vis : lower;
      var maxLen = Math.min(hay.length, rule.prefix.length - 1);
      for (var len = maxLen; len > 0; len--) {
        if (rule.prefix.startsWith(hay.slice(hay.length - len))) return true;
      }
    }
    return false;
  }

  function flushCarryOver(force) {
    if (flushTimer !== null) { clearTimeout(flushTimer); flushTimer = null; }
    if (!carryOver) { holdSince = 0; return; }
    if (!force && carryMayCompleteMatch()) {
      var now = Date.now();
      if (!holdSince) { holdSince = now; }
      if (now - holdSince < CARRY_HOLD_MAX_MS) {
        scheduleCarryOverFlush();
        return;
      }
    }
    holdSince = 0;
    var text = carryOver;
    carryOver = '';
    writeApplied(highlightLinePreserveSgr(text));
  }

  function scheduleCarryOverFlush() {
    if (flushTimer !== null) return;
    flushTimer = setTimeout(function() { flushCarryOver(false); }, CARRY_FLUSH_MS);
  }

  function write(data, onApplied) {
    if (!data) {
      // Routed through xterm so it still fires after every earlier write.
      if (typeof onApplied === 'function') { origWrite('', onApplied); }
      return;
    }

    // No highlight rules — pure passthrough
    if (state.highlightRules.length === 0) {
      if (carryOver) {
        writeApplied(carryOver);
        carryOver = '';
      }
      if (flushTimer !== null) { clearTimeout(flushTimer); flushTimer = null; }
      holdSince = 0;
      trackLineState(String(data));
      origWrite(data, onApplied);
      return;
    }

    var text = carryOver + String(data);

    // Step 1: Split at non-SGR ANSI boundaries.
    // Non-SGR sequences (cursor, erase, mode) must NOT be modified.
    // Text between them is safe to highlight.
    var out = '';
    var lastIdx = 0;
    ANSI_NON_SGR_PATTERN.lastIndex = 0;
    var m;
    while ((m = ANSI_NON_SGR_PATTERN.exec(text)) !== null) {
      if (m.index > lastIdx) {
        out += highlightSafeSegment(text.slice(lastIdx, m.index));
      }
      out += m[0]; // pass through non-SGR sequence unchanged
      lastIdx = m.index + m[0].length;
    }

    // Step 2: Process the remainder (no non-SGR codes in it)
    var remainder = text.slice(lastIdx);

    // Carry over partial last line for cross-chunk pattern matching.
    // A line ends at \n or \r (serial devices often use \r alone).
    // Previous code only looked for \n, causing single-char echoes to
    // get stuck in carryOver (they typically end with \r or no terminator).
    var nlIdx = Math.max(remainder.lastIndexOf('\n'), remainder.lastIndexOf('\r'));
    if (nlIdx >= 0) {
      out += highlightSafeSegment(remainder.slice(0, nlIdx + 1));
      carryOver = remainder.slice(nlIdx + 1);
      // Fresh data ended with a line terminator — cancel any pending flush
      if (flushTimer !== null) { clearTimeout(flushTimer); flushTimer = null; }
      holdSince = 0;
    } else {
      carryOver = remainder;
    }

    // Echo of a keystroke: a short chunk with no line terminator right after
    // the user typed. Bulk output still keeps its tail for cross-chunk matching.
    var echo = carryOver && Date.now() < interactiveUntil && !/[\r\n]/.test(String(data));

    // Safety: if carryOver grows excessively, force-flush it with this write
    if (echo || carryOver.length > 8192) {
      if (flushTimer !== null) { clearTimeout(flushTimer); flushTimer = null; }
      holdSince = 0;
      out += highlightLinePreserveSgr(carryOver);
      carryOver = '';
    }

    if (out) {
      writeApplied(out, onApplied);
    } else if (typeof onApplied === 'function') {
      origWrite('', onApplied);
    }

    // Schedule a short flush for carryOver — handles interactive echoes
    // that arrive one character at a time with no line terminator.
    if (carryOver) {
      scheduleCarryOverFlush();
    }
  }

  // Process a segment known to contain no non-SGR ANSI.
  // Line-by-line, preserving device SGR colors.
  function highlightSafeSegment(text) {
    if (!text) return text;
    var out = '';
    var i = 0;
    while (i < text.length) {
      var nl = text.indexOf('\n', i);
      if (nl === -1) {
        out += highlightLinePreserveSgr(text.slice(i));
        break;
      }
      // Include the newline in the line processing
      out += highlightLinePreserveSgr(text.slice(i, nl + 1));
      i = nl + 1;
    }
    return out;
  }

  // App prose that must land exactly where the device cursor is — the Auto
  // Reply hint on a prompt line that has not been terminated yet. The carried
  // tail is flushed first (forced: it may be held back waiting for a highlight
  // match that this prompt will never grow into), then the text goes straight
  // to xterm. Going through write() would leave the hint in carryOver, ready to
  // be spliced into the next device line and re-highlighted as if it were
  // device output.
  function writeUnwrapped(text, onApplied) {
    var value = String(text || '');
    if (!value) {
      // Routed through xterm so it still fires after every earlier write.
      if (typeof onApplied === 'function') { origWrite('', onApplied); }
      return;
    }
    flushCarryOver(true);
    writeApplied(value, onApplied);
  }

  write.probexRawWrite = writeUnwrapped;
  write.probexNoteInput = function() { interactiveUntil = Date.now() + INTERACTIVE_ECHO_MS; };

  return write;
}


function scheduleLiveLineNumberRefresh() {
  if (lineNumberRefreshFrame) {
    return;
  }
  lineNumberRefreshFrame = requestAnimationFrame(() => {
    lineNumberRefreshFrame = 0;
    renderLiveLineNumbers();
  });
}

function renderLiveLineNumbers() {
  // The terminal the numbers describe, resolved the same way the jump, the
  // marks and the rail resolve it — one source for the viewport, so a row drawn
  // here and the same row scrolled to there can never disagree.
  const term = activeTerminalForJump();
  if (!els.xtermLineNumbers || !term) {
    return;
  }
  const buffer = term.buffer?.active;
  const rows = Math.max(1, Number(term.rows || 1));
  const viewportY = Math.max(0, Number(buffer?.viewportY || 0));
  const start = viewportY + 1;
  const end = start + rows - 1;
  state.xtermViewportStart = start;
  state.xtermViewportEnd = end;
  // Measured off the same terminal for the same reason: the row height has to
  // come from the rows this loop is about to number.
  syncXtermLineHeight(term);
  logMonitorSyncHighlights();
  // The row-aligned rail and gutter follow the same buffer and rendered geometry.
  scheduleTrackRailRender();

  const ranges = getAllSelectedRanges();
  const markRows = new Set(activeLineMarkEntries().map((entry) => entry.row + 1));
  const html = [];
  for (let lineNo = start; lineNo <= end; lineNo += 1) {
    const hitIndex = findRangeIndexForLine(ranges, lineNo);
    const isSelected = hitIndex >= 0;
    const range = isSelected ? ranges[hitIndex] : null;
    const isStart = Boolean(range && range.start === lineNo);
    const isEnd = Boolean(range && range.end === lineNo);
    const classes = ['xterm-line-number'];
    if (state.lineSelection.pendingAnchor === lineNo) {
      classes.push('is-pending-anchor');
    }
    if (markRows.has(lineNo)) {
      classes.push('is-marked');
    }
    if (isLineJumpTarget(lineNo)) {
      classes.push('is-jump-target');
    }
    if (isSelected) {
      classes.push('is-selected', `r${hitIndex % 4}`);
      if (isStart) {
        classes.push('range-start');
      }
      if (isEnd) {
        classes.push('range-end');
      }
      if (!isStart && !isEnd) {
        classes.push('in-range');
      }
    }
    html.push(`<div class="${classes.join(' ')}" data-line-no="${lineNo}">${String(lineNo).padStart(5, ' ')}</div>`);
  }
  const nextHtml = html.join('');
  if (nextHtml !== lastLineNumberHtml) {
    els.xtermLineNumbers.innerHTML = nextHtml;
    lastLineNumberHtml = nextHtml;
  }
  // Piggybacks on the gutter repaint, which already runs on scroll, resize and
  // render — so the landing row stays glued to its line instead of drifting.
  renderLineJumpMarker();
}

function bindLineNumberSelection() {
  if (!els.xtermLineNumbers) {
    return;
  }
  els.xtermLineNumbers.addEventListener('mousedown', (event) => {
    if (event.button !== 0) {
      return;
    }
    const lineNo = resolveLineNumberFromEvent(event);
    if (!lineNo) {
      return;
    }
    event.preventDefault();
    state.lineSelection.appendMode = event.ctrlKey || event.metaKey;
    if (event.shiftKey && state.lineSelection.active) {
      state.lineSelection.end = lineNo;
      state.lineSelection.active = true;
      commitActiveLineSelection();
      state.lineSelection.pendingAnchor = 0;
      renderLiveLineNumbers();
      syncLineSelectionControls();
      return;
    }
    state.lineSelection.anchor = lineNo;
    state.lineSelection.start = lineNo;
    state.lineSelection.end = lineNo;
    state.lineSelection.active = true;
    state.lineSelection.dragging = true;
    state.lineSelection.dragStartLine = lineNo;
    state.lineSelection.dragMoved = false;
    els.xtermLineNumbers.classList.add('is-selecting');
    renderLiveLineNumbers();
    syncLineSelectionControls();
  });

  window.addEventListener('mousemove', (event) => {
    if (!state.lineSelection.dragging) {
      return;
    }
    const lineNo = resolveLineNumberFromPoint(event.clientY);
    if (!lineNo) {
      return;
    }
    if (lineNo !== state.lineSelection.dragStartLine) {
      state.lineSelection.dragMoved = true;
    }
    state.lineSelection.end = lineNo;
    renderLiveLineNumbers();
    syncLineSelectionControls();
  });

  window.addEventListener('mouseup', () => {
    if (!state.lineSelection.dragging) {
      return;
    }
    const clickedLine = Number(state.lineSelection.dragStartLine || state.lineSelection.anchor || 0);
    const wasDragSelection = state.lineSelection.dragMoved
      || state.lineSelection.start !== state.lineSelection.end;

    if (wasDragSelection) {
      commitActiveLineSelection();
      state.lineSelection.pendingAnchor = 0;
    } else if (clickedLine > 0) {
      handleLineNumberSingleClick(clickedLine);
    }

    state.lineSelection.dragging = false;
    state.lineSelection.dragStartLine = 0;
    state.lineSelection.dragMoved = false;
    state.lineSelection.appendMode = false;
    els.xtermLineNumbers?.classList.remove('is-selecting');
    renderLiveLineNumbers();
    syncLineSelectionControls();
  });

  els.xtermLineNumbers.addEventListener('dblclick', () => {
    clearLineSelection();
    syncLineSelectionControls();
  });

  // Right-click opens the gutter menu. The handlers above claim the left button
  // only, so click / shift-click / drag range selection is untouched; the
  // mouseup handler skips right-release because `dragging` is never set for it.
  els.xtermLineNumbers.addEventListener('contextmenu', (event) => {
    const lineNo = resolveLineNumberFromEvent(event);
    if (!lineNo) {
      return;
    }
    event.preventDefault();
    event.stopPropagation();
    showLineNumberContextMenu(event.clientX, event.clientY, lineNo);
  });
}

function handleLineNumberSingleClick(lineNo) {
  const ranges = getCommittedSelectedRanges();
  const boundaryRangeIndex = findRangeBoundaryIndex(ranges, lineNo);
  if (boundaryRangeIndex >= 0) {
    ranges.splice(boundaryRangeIndex, 1);
    state.lineSelection.ranges = mergeRanges(ranges);
    if (state.lineSelection.pendingAnchor === lineNo) {
      state.lineSelection.pendingAnchor = 0;
    }
    state.lineSelection.active = false;
    state.lineSelection.start = 0;
    state.lineSelection.end = 0;
    return;
  }

  const pendingAnchor = Number(state.lineSelection.pendingAnchor || 0);
  if (pendingAnchor > 0 && pendingAnchor !== lineNo) {
    ranges.push({ start: pendingAnchor, end: lineNo });
    state.lineSelection.ranges = mergeRanges(ranges);
    state.lineSelection.pendingAnchor = 0;
    state.lineSelection.active = false;
    state.lineSelection.start = 0;
    state.lineSelection.end = 0;
    return;
  }

  if (pendingAnchor === lineNo) {
    state.lineSelection.pendingAnchor = 0;
    state.lineSelection.active = false;
    state.lineSelection.start = 0;
    state.lineSelection.end = 0;
    return;
  }

  state.lineSelection.pendingAnchor = lineNo;
  state.lineSelection.anchor = lineNo;
  state.lineSelection.start = lineNo;
  state.lineSelection.end = lineNo;
  state.lineSelection.active = true;
}

function resolveLineNumberFromEvent(event) {
  const target = event.target instanceof Element
    ? event.target.closest('[data-line-no]')
    : null;
  if (target) {
    const lineNo = Number(target.getAttribute('data-line-no'));
    return Number.isFinite(lineNo) ? lineNo : 0;
  }
  return resolveLineNumberFromPoint(event.clientY);
}

function resolveLineNumberFromPoint(clientY) {
  if (!els.xtermLineNumbers) {
    return 0;
  }
  const rect = els.xtermLineNumbers.getBoundingClientRect();
  if (!rect.height) {
    return 0;
  }
  const rowHeight = getXtermCellHeight();
  const y = Math.max(0, Math.min(rect.height - 1, clientY - rect.top));
  const rowIndex = Math.floor(y / rowHeight);
  const lineNo = state.xtermViewportStart + rowIndex;
  return Math.max(state.xtermViewportStart, Math.min(state.xtermViewportEnd, lineNo));
}

// ── Go to line ────────────────────────────────────────────────────────
//
// Gutter numbers are buffer rows + 1 (see the hit-position mapping note above),
// so a jump is a scroll to `lineNo - 1` — clamped to the retained buffer, since
// a number the user read off the gutter can outlive the rows it named once
// scrollback trims behind it.

function activeTerminalEntry() {
  return terminalMap.get(state.activeTerminalKey) || terminalMap.get('') || null;
}

function activeTerminalForJump() {
  return activeTerminalEntry()?.xterm || logMonitorActiveTerminal() || xterm || null;
}

// How many lines the gutter can currently address: rows + scrollback. Zero when
// no terminal has a buffer yet.
function terminalLineCount(term) {
  const buffer = (term || activeTerminalForJump())?.buffer?.active;
  const length = Number(buffer?.length || 0);
  return Number.isFinite(length) && length > 0 ? length : 0;
}

function goToTerminalLine(lineNo) {
  const term = activeTerminalForJump();
  const max = terminalLineCount(term);
  if (!term || !max) {
    appendTerminal('[app] no terminal buffer to jump in yet.');
    return;
  }
  const requested = Math.max(1, Math.floor(Number(lineNo) || 0));
  const target = Math.max(1, Math.min(max, requested));
  if (requested !== target) {
    appendTerminal(`[app] line ${requested} is outside the buffer (1-${max}) — jumped to ${target}.`);
  }
  scrollTerminalToRow(term, target - 1);
  flashLineJumpTarget(target);
}

// Puts `row` on screen, centred when the buffer allows it — the landing line
// reads better with its context on both sides.
//
// Centring alone cannot promise the row is visible: `scrollToLine` clamps to the
// end of the buffer, and the parser may trim the scrollback between the caller
// resolving the row and this scrolling to it, which slides the row out from
// under the computed target. So the result is checked and the viewport is pinned
// to the row if it is not there — a jump is only worth anything if it lands on
// the line it names.
function scrollTerminalToRow(term, row) {
  if (!term || typeof term.scrollToLine !== 'function' || !Number.isFinite(row) || row < 0) {
    return false;
  }
  const rows = Math.max(1, Number(term.rows || 1));
  const baseY = Math.max(0, Number(term.buffer?.active?.baseY || 0));
  try { term.scrollToLine(Math.max(0, Math.min(baseY, row - Math.floor(rows / 2)))); } catch (_) { return false; }
  const viewportY = Math.max(0, Number(term.buffer?.active?.viewportY || 0));
  if (row >= viewportY && row <= viewportY + rows - 1) {
    return true;
  }
  try { term.scrollToLine(Math.max(0, Math.min(baseY, row))); } catch (_) { return false; }
  return true;
}

function flashLineJumpTarget(lineNo) {
  state.lineJump.targetLine = lineNo;
  state.lineJump.targetKey = state.activeTerminalKey;
  if (state.lineJump.markerTimer) {
    clearTimeout(state.lineJump.markerTimer);
  }
  state.lineJump.markerTimer = setTimeout(() => {
    state.lineJump.markerTimer = 0;
    state.lineJump.targetLine = 0;
    state.lineJump.targetKey = '';
    renderLiveLineNumbers();
  }, 2600);
  renderLiveLineNumbers();
}

// A jump target means nothing in a buffer that is no longer on screen, so the
// number alone is not enough — the terminal it was measured in is part of it.
function isLineJumpTarget(lineNo) {
  return state.lineJump.targetLine === lineNo
    && state.lineJump.targetKey === state.activeTerminalKey;
}

function renderLineJumpMarker() {
  const marker = els.lineJumpMarker;
  if (!marker) {
    return;
  }
  const term = activeTerminalForJump();
  const lineNo = state.lineJump.targetLine;
  if (!term || !lineNo || state.lineJump.targetKey !== state.activeTerminalKey) {
    marker.classList.add('hidden');
    return;
  }
  const hostRect = els.xtermHost?.getBoundingClientRect();
  const rowsRect = term.element?.querySelector('.xterm-rows')?.getBoundingClientRect();
  const buffer = term.buffer?.active;
  if (!hostRect || !rowsRect || rowsRect.height <= 0 || !buffer) {
    marker.classList.add('hidden');
    return;
  }
  const row = lineNo - 1;
  const rows = Math.max(1, Number(term.rows || 1));
  const viewportY = Math.max(0, Number(buffer.viewportY || 0));
  if (row < viewportY || row > viewportY + rows - 1) {
    marker.classList.add('hidden');
    return;
  }
  const rowHeight = rowsRect.height / rows;
  marker.style.top = `${rowsRect.top - hostRect.top + (row - viewportY) * rowHeight}px`;
  marker.style.height = `${rowHeight}px`;
  marker.classList.remove('hidden');
}

// ── Line marks ────────────────────────────────────────────────────────
//
// A mark answers the question a running log keeps asking: "that line I cared
// about went past — where is it now?" It holds an xterm marker rather than a row
// number, so it moves with its line as output pushes the buffer down, and it
// reports -1 only once the row has left the buffer entirely (scrollback
// trimmed, or a terminal that is gone). That is the one way a mark is lost, and
// it is announced rather than silent — see handleLineMarkDisposed.
//
// Marks are scoped to the buffer they were made in: the same row number means
// unrelated text in another session's terminal, so a mark is only drawn and only
// reachable while its own terminal is the one on screen.

// The row a mark sits on right now, or -1. This is the only place that touches
// `marker.line` — reading it off a disposed terminal throws — and it refreshes
// the mark's last known line so a lost mark can still be named.
function lineMarkRow(mark) {
  if (!mark?.marker) { return -1; }
  let row = -1;
  try { row = Number(mark.marker.line); } catch (_) { row = -1; }
  if (!Number.isFinite(row) || row < 0) { return -1; }
  mark.lastLine = row + 1;
  return row;
}

// Marks on the terminal being drawn, each paired with the row it is on now, in
// buffer order. Resolved once per repaint so the gutter, the menu and the
// stepper can never disagree about where a mark currently is.
function activeLineMarkEntries() {
  const term = activeTerminalForJump();
  const entries = [];
  for (const mark of state.lineMarks.items) {
    if (mark.term !== term) { continue; }
    const row = lineMarkRow(mark);
    if (row < 0) { continue; }
    entries.push({ mark, row });
  }
  entries.sort((a, b) => a.row - b.row);
  return entries;
}

function activeLineMarks() {
  return activeLineMarkEntries().map((entry) => entry.mark);
}

function lineMarkAtLine(lineNo) {
  const entry = activeLineMarkEntries().find((item) => item.row + 1 === lineNo);
  return entry ? entry.mark : null;
}

function lineMarkById(id) {
  return state.lineMarks.items.find((mark) => mark.id === id) || null;
}

// The text of a line, read from the terminal that owns it rather than from
// whichever terminal happens to be active: the snippet is captured at mark time
// and is the only thing left to name the line by once it scrolls away.
function terminalLineText(term, lineNo) {
  try {
    const line = term?.buffer?.active?.getLine?.(lineNo - 1);
    if (line && typeof line.translateToString === 'function') {
      return String(line.translateToString(true) || '');
    }
  } catch (_) { /* terminal went away */ }
  return '';
}

function lineMarkSnippet(term, lineNo) {
  const text = terminalLineText(term, lineNo).replace(/\s+/g, ' ').trim();
  return text.length > 34 ? `${text.slice(0, 34)}…` : text;
}

// Is the buffer this mark lives in still around? Closing a session disposes its
// terminal and takes its marks with it — that is not a lost mark and does not
// deserve a notice. A trimmed scrollback does.
function lineMarkTerminalAlive(mark) {
  if (activeTerminalEntry()?.xterm === mark.term) { return true; }
  let alive = false;
  terminalMap.forEach((entry) => {
    if (entry?.xterm === mark.term) { alive = true; }
  });
  return alive;
}

function addLineMark(lineNo) {
  const term = activeTerminalForJump();
  const max = terminalLineCount(term);
  if (!term || !max || typeof term.registerMarker !== 'function') {
    appendTerminal('[app] no terminal buffer to mark yet.');
    return null;
  }
  const target = Math.max(1, Math.min(max, Math.floor(Number(lineNo) || 0)));
  const existing = lineMarkAtLine(target);
  if (existing) { return existing; }

  // The offset is relative to the cursor's row, which is the row xterm adds it
  // to. Read it before registering: the cursor row is what the marker is pinned
  // against, and it does not move when the viewport is scrolled.
  const buffer = term.buffer?.active;
  const cursorRow = Math.max(0, Number(buffer?.baseY || 0))
    + Math.max(0, Number(buffer?.cursorY || 0));
  let marker = null;
  try { marker = term.registerMarker((target - 1) - cursorRow); } catch (_) { marker = null; }
  if (!marker || typeof marker.onDispose !== 'function') {
    appendTerminal(`[app] line ${target} could not be marked — it is already gone from the buffer.`);
    return null;
  }

  state.lineMarks.seq += 1;
  const mark = {
    id: `mark-${state.lineMarks.seq}`,
    term,
    marker,
    lastLine: target,
    snippet: lineMarkSnippet(term, target),
  };
  state.lineMarks.items.push(mark);
  marker.onDispose(() => handleLineMarkDisposed(mark));
  appendTerminal(`[app] marked line ${target}${mark.snippet ? ` — ${mark.snippet}` : ''}. F2 jumps between marks.`);
  renderLiveLineNumbers();
  scheduleAnalysisRefresh();
  return mark;
}

// Unmarking drops the record first and disposes the marker second: the dispose
// handler then finds a mark that is already gone and stays quiet, instead of
// reporting the removal as a lost mark.
function removeLineMark(mark, options = {}) {
  const index = state.lineMarks.items.indexOf(mark);
  if (index < 0) { return false; }
  state.lineMarks.items.splice(index, 1);
  try { mark.marker?.dispose?.(); } catch (_) { /* terminal already gone */ }
  if (!options.silent) {
    appendTerminal(`[app] mark on line ${mark.lastLine} removed.`);
  }
  renderLiveLineNumbers();
  scheduleAnalysisRefresh();
  return true;
}

function clearLineMarks(options = {}) {
  const marks = activeLineMarks();
  if (!marks.length) {
    if (!options.silent) { appendTerminal('[app] no marks on this terminal.'); }
    return 0;
  }
  for (const mark of marks) { removeLineMark(mark, { silent: true }); }
  if (!options.silent) {
    appendTerminal(`[app] cleared ${marks.length} mark${marks.length === 1 ? '' : 's'}.`);
  }
  return marks.length;
}

// The row left the buffer: the scrollback was trimmed past it, or the buffer
// itself was cleared. The mark cannot be kept, so it is reported with the two
// things that make it findable again — the number it had and what was on it.
function handleLineMarkDisposed(mark) {
  const index = state.lineMarks.items.indexOf(mark);
  if (index < 0) { return; }
  state.lineMarks.items.splice(index, 1);
  if (lineMarkTerminalAlive(mark)) {
    const limit = clampScrollback(state.profile?.settings?.scrollback);
    appendTerminal(`[app] mark dropped — line ${mark.lastLine}${mark.snippet ? ` "${mark.snippet}"` : ''} left the buffer (scrollback keeps ${limit.toLocaleString()} lines; raise it in Settings to hold marks longer).`);
  }
  renderLiveLineNumbers();
  scheduleAnalysisRefresh();
}

function jumpToLineMark(mark) {
  const row = lineMarkRow(mark);
  if (row < 0) {
    appendTerminal('[app] that mark is no longer in the buffer.');
    return;
  }
  const lineNo = row + 1;
  // A mark's row belongs to the buffer it was made in: after a session switch
  // the same row number points at another device's text, so the mark's own
  // terminal does the scrolling.
  if (mark.term !== activeTerminalForJump()) {
    scrollTerminalToRow(mark.term, row);
    appendTerminal(`[app] mark is in another terminal — line ${lineNo}.`);
    return;
  }
  // Straight to the row that was just resolved, with no round trip through the
  // line number: the number is for the user to read, the row is what is true.
  scrollTerminalToRow(mark.term, row);
  flashLineJumpTarget(lineNo);
}

// Next/previous mark relative to what is on screen: forward takes the first mark
// below the last visible row, backwards the last one above the first visible
// row. A mark already on screen is therefore skipped by Next rather than being
// the answer to it — it needs no jumping to — and both ends wrap, so one key
// cycles the marks instead of dead-ending after the last one.
function stepLineMark(direction) {
  const entries = activeLineMarkEntries();
  if (!entries.length) {
    appendTerminal('[app] no marks to jump to — right-click a line number to mark one.');
    return;
  }
  const term = activeTerminalForJump();
  const rows = Math.max(1, Number(term?.rows || 1));
  const viewportY = Math.max(0, Number(term?.buffer?.active?.viewportY || 0));
  const viewportEnd = viewportY + rows - 1;
  const step = direction < 0 ? -1 : 1;
  const found = step > 0
    ? entries.find((entry) => entry.row > viewportEnd)
    : entries.slice().reverse().find((entry) => entry.row < viewportY);
  const fallback = step > 0 ? entries[0] : entries[entries.length - 1];
  jumpToLineMark((found || fallback).mark);
}

// Accepts what a user copies off the gutter or reads out of a report: `1200`,
// `L1200`, `#1200`. Grouping characters are stripped, because the range hint
// next to the field prints them (`1 - 15,000`) and so do the exported reports.
function parseLineJumpInput(value) {
  const text = String(value || '').trim().replace(/[\s,_]/g, '').replace(/^[Ll#]/, '');
  if (!/^\d+$/.test(text)) {
    return 0;
  }
  const lineNo = Number(text);
  return Number.isFinite(lineNo) && lineNo > 0 ? lineNo : 0;
}

function openLineJumpBar(prefillLine) {
  if (!els.lineJumpBar) {
    return;
  }
  if (state.activeTab !== 'terminal') {
    setActiveTab('terminal');
  }
  hideLineContextMenu();
  const max = terminalLineCount();
  const wasOpen = state.lineJump.barOpen;
  state.lineJump.barOpen = true;
  if (els.lineJumpRange) {
    els.lineJumpRange.textContent = max ? `1 - ${max.toLocaleString()}` : 'no buffer';
  }
  els.lineJumpBar.classList.remove('hidden');
  const input = els.lineJumpInput;
  if (input) {
    const seed = Math.max(0, Math.floor(Number(prefillLine) || 0));
    // A second Ctrl+G on an already-open bar only re-focuses it: the number
    // being typed is worth more than anything we would seed it with.
    if (!wasOpen || seed > 0) {
      input.value = seed > 0 ? String(seed) : '';
    }
    input.classList.remove('is-invalid');
    input.focus();
    input.select();
  }
}

function closeLineJumpBar() {
  state.lineJump.barOpen = false;
  els.lineJumpBar?.classList.add('hidden');
  els.lineJumpInput?.classList.remove('is-invalid');
}

function submitLineJump() {
  const input = els.lineJumpInput;
  if (!input) {
    return;
  }
  const lineNo = parseLineJumpInput(input.value);
  if (!lineNo) {
    input.classList.add('is-invalid');
    return;
  }
  input.classList.remove('is-invalid');
  closeLineJumpBar();
  goToTerminalLine(lineNo);
}

// Whether a window-level key binding may act on this event. The F1/F2 mark
// steppers below still need it; the Ctrl+G binding that used to live here does
// not, and was moved into the shared shortcut table.
//
// It had to move because it disagreed with that table. It ran on the capture
// phase and rejected only `shiftKey`, so inside a terminal it claimed bare
// Ctrl+G -- swallowing the BEL (0x07) a device is entitled to and opening the
// go-to-line bar instead. That is exactly the bug the shared table exists to
// prevent, and once the table knows the key, a second opinion on the same key
// is a second place to get it wrong.
function lineJumpShortcutApplies(event) {
  const target = event.target;
  if (target instanceof Element && els.xtermHost?.contains(target)) {
    return true;
  }
  if (target instanceof HTMLElement
    && (target.isContentEditable || ['INPUT', 'TEXTAREA', 'SELECT'].includes(target.tagName))) {
    return false;
  }
  return true;
}

function bindLineJump() {
  els.lineJumpGoBtn?.addEventListener('click', () => submitLineJump());
  els.lineJumpCloseBtn?.addEventListener('click', () => closeLineJumpBar());
  els.lineJumpInput?.addEventListener('keydown', (event) => {
    if (event.key === 'Enter') {
      event.preventDefault();
      event.stopPropagation();
      submitLineJump();
      return;
    }
    if (event.key === 'Escape') {
      event.preventDefault();
      event.stopPropagation();
      closeLineJumpBar();
    }
  });

  // F1 / F2 walk the marks. Held back until the active terminal actually has
  // one: these are real keys a device may want, and swallowing them for a
  // feature nobody is using yet is a worse trade than the menu advertising the
  // shortcut only once it works.
  window.addEventListener('keydown', (event) => {
    const direction = lineMarkStepForKey(event.key);
    if (!direction || event.altKey || !lineJumpShortcutApplies(event)) {
      return;
    }
    if (!activeLineMarks().length) {
      return;
    }
    event.preventDefault();
    event.stopPropagation();
    stepLineMark(direction);
  }, true);
}

// F1 back, F2 forward. Kept as its own function so the binding is one readable
// line and the mapping can be pinned by a test.
function lineMarkStepForKey(key) {
  if (key === 'F2') { return 1; }
  if (key === 'F1') { return -1; }
  return 0;
}

// ── Find in terminal ──────────────────────────────────────────────────
//
// Ported from the VS Code extension's find bar, which scans the xterm buffer
// itself rather than going through @xterm/addon-search. That is not an
// oversight to be corrected on the way over: the extension's package.json lists
// the addon, but its node_modules never had it, so the buffer scan below is the
// code path that actually runs there. Reusing the proven path also keeps the
// desktop app's dependencies at one xterm addon instead of two.
//
// The scan reads the *rendered* buffer, so a match is reported at the row the
// gutter numbers -- which is the same row Ctrl+G jumps to. That agreement is
// the point: the line numbers are a first-class concept here, so the find bar
// reports them rather than inventing its own numbering.
const FIND_STATE_IDLE = { needle: '', matches: [], activeIndex: -1, refreshTimer: 0 };

function findMatchesFor(term) {
  const text = String(term || '');
  if (!text) { return []; }
  const buffer = activeTerminalForClipboard()?.buffer?.active;
  if (!buffer) { return []; }
  const needle = text.toLowerCase();
  const matches = [];
  // buffer.length, not baseY: the search covers the whole scrollback, including
  // the lines scrolled out of view. Landing on an off-screen match is exactly
  // what the jump is for.
  for (let row = 0; row < buffer.length; row += 1) {
    const line = buffer.getLine(row);
    if (!line) { continue; }
    const haystack = (typeof line.translateToString === 'function'
      ? line.translateToString(true)
      : line.translateBufferLineToString(true)).toLowerCase();
    let col = haystack.indexOf(needle);
    while (col >= 0) {
      matches.push({ row, col, length: text.length });
      // Step by at least one, or a zero-length needle would spin here forever.
      col = haystack.indexOf(needle, col + Math.max(1, needle.length));
    }
  }
  return matches;
}

function openFindBar() {
  if (!els.findBar) { return; }
  if (state.activeTab !== 'terminal') { setActiveTab('terminal'); }
  hideFileContextMenu();
  hideLineContextMenu();
  els.findBar.classList.remove('hidden');
  const input = els.findInput;
  if (!input) { return; }
  // A re-open keeps the term and the position: iterating on a search that is
  // already half right is the common case, and re-typing it every time is the
  // tax the command palette exists to remove. The text is selected so a single
  // keystroke still replaces it.
  input.focus();
  input.select();
  if (input.value) { runFind('next', true); } else { renderFindStatus(0, 0, null); }
}

function closeFindBar() {
  els.findBar?.classList.add('hidden');
  state.find = { ...FIND_STATE_IDLE };
  // Drop the highlight on the way out: leaving the last match painted reads as
  // a selection the user made, and the next click would copy it.
  const term = activeTerminalForClipboard();
  if (term && typeof term.clearSelection === 'function') { term.clearSelection(); }
  if (term && typeof term.focus === 'function') { term.focus(); }
}

// `direction` is 'next' | 'previous'. `incremental` restarts from the top for a
// freshly typed term instead of stepping on from wherever the last one landed.
function runFind(direction, incremental = false) {
  const needle = String(els.findInput?.value || '');
  if (!needle) {
    state.find = { ...FIND_STATE_IDLE };
    renderFindStatus(0, 0, null);
    return 0;
  }
  const matches = findMatchesFor(needle);
  if (!matches.length) {
    state.find = { needle, matches, activeIndex: -1 };
    activeTerminalForClipboard()?.clearSelection?.();
    renderFindStatus(0, 0, null);
    return 0;
  }
  const restarted = state.find.needle !== needle || incremental || state.find.activeIndex < 0;
  let activeIndex;
  if (restarted) {
    // Searching backwards should start at the bottom, so that the first hit the
    // user sees is the one nearest the cursor they are looking at.
    activeIndex = direction === 'previous' ? matches.length - 1 : 0;
  } else {
    const delta = direction === 'previous' ? -1 : 1;
    activeIndex = (state.find.activeIndex + delta + matches.length) % matches.length;
  }
  state.find = { needle, matches, activeIndex };
  const match = matches[activeIndex];
  const term = activeTerminalForClipboard();
  // select() is what makes the match visible; scrollTerminalToRow centres it in
  // the viewport the same way Ctrl+G centres a line, so a hit and a jump land
  // identically on screen.
  if (term && typeof term.select === 'function') {
    term.select(match.col, match.row, match.length);
  }
  scrollTerminalToRow(term, match.row);
  renderFindStatus(activeIndex + 1, matches.length, match.row + 1);
  return matches.length;
}

// The row is 1-based here because every line number the user sees is: the
// gutter, the go-to-line range and the mark list all count from 1.
function renderFindStatus(ordinal, total, lineNo) {
  const el = els.findStatus;
  if (!el) { return; }
  if (!total) {
    el.textContent = '0/0';
    el.classList.add('is-empty');
    return;
  }
  el.textContent = lineNo ? `${ordinal}/${total} · L${lineNo.toLocaleString()}` : `${ordinal}/${total}`;
  el.classList.remove('is-empty');
}

// Counting has to follow the log, since the terminal keeps receiving data while
// the bar is open and the scrollback keeps trimming. Debounced: a burst of
// serial output would otherwise re-scan the whole buffer per chunk.
function scheduleFindRefresh() {
  if (!els.findBar || els.findBar.classList.contains('hidden')) { return; }
  if (!String(els.findInput?.value || '')) { return; }
  if (state.find.refreshTimer) { clearTimeout(state.find.refreshTimer); }
  state.find.refreshTimer = setTimeout(() => {
    state.find.refreshTimer = 0;
    refreshFindCount();
  }, 300);
}

// Re-counts without moving the selection: the user is reading a match, and a new
// line arriving elsewhere in the buffer must not yank them off it.
function refreshFindCount() {
  const needle = String(els.findInput?.value || '');
  if (!needle) { return; }
  const matches = findMatchesFor(needle);
  const activeIndex = matches.length
    ? Math.min(Math.max(state.find.activeIndex, 0), matches.length - 1)
    : -1;
  state.find = {
    needle,
    matches,
    activeIndex,
    refreshTimer: state.find.refreshTimer,
  };
  const lineNo = activeIndex >= 0 ? matches[activeIndex].row + 1 : null;
  renderFindStatus(activeIndex + 1, matches.length, lineNo);
}

function bindFind() {
  els.findPrevBtn?.addEventListener('click', () => runFind('previous'));
  els.findNextBtn?.addEventListener('click', () => runFind('next'));
  els.findCloseBtn?.addEventListener('click', () => closeFindBar());
  els.findInput?.addEventListener('input', () => runFind('next', true));
  els.findInput?.addEventListener('keydown', (event) => {
    if (event.key === 'Enter') {
      event.preventDefault();
      event.stopPropagation();
      runFind(event.shiftKey ? 'previous' : 'next');
      return;
    }
    if (event.key === 'Escape') {
      event.preventDefault();
      event.stopPropagation();
      closeFindBar();
    }
  });
}

function showLineNumberContextMenu(x, y, lineNo) {
  const menu = els.lineContextMenu;
  if (!menu) {
    return;
  }
  const max = terminalLineCount();
  const disabled = max ? '' : ' disabled';
  const marked = lineMarkAtLine(lineNo);
  const marks = activeLineMarkEntries();
  // Marks are pills rather than rows — a long debugging session stacks up a lot
  // of them, and a row each would push the actions off the top of the menu. The
  // line quoted on the pill is where the mark sits NOW, and the text it was made
  // on is the pill's tooltip.
  menu.innerHTML = `
    <div class="line-context-menu-label">Line ${lineNo}${max ? ` / ${max.toLocaleString()}` : ''}</div>
    <button class="line-context-menu-item" data-line-action="mark" type="button"${disabled}>${marked ? 'Unmark this line' : 'Mark this line'}<span class="line-context-menu-key">${iconMarkup(marked ? 'star-fill' : 'star')}</span></button>
    <button class="line-context-menu-item" data-line-action="select" type="button"${disabled}>Select this line</button>
    <button class="line-context-menu-item" data-line-action="copy" type="button"${disabled}>Copy line text</button>
    <button class="line-context-menu-item" data-line-action="goto" type="button">Go to line…<span class="line-context-menu-key">${terminalShortcutLabel('G')}</span></button>
    ${marks.length ? `
      <div class="line-context-menu-label is-separated">Marks · ${marks.length}</div>
      <div class="line-mark-pills">
        ${marks.map((entry) => `
          <span class="line-mark-pill">
            <button class="line-mark-pill-jump" data-mark-action="jump" data-mark-id="${entry.mark.id}" type="button" title="${escapeHtml(entry.mark.snippet || 'marked line')}">${iconMarkup('star-fill')}L${entry.row + 1}</button>
            <button class="line-mark-pill-remove" data-mark-action="remove" data-mark-id="${entry.mark.id}" type="button" title="Remove mark">${iconMarkup('x')}</button>
          </span>
        `).join('')}
      </div>
      <div class="line-context-menu-row">
        <button class="line-context-menu-item" data-line-action="prev-mark" type="button">Previous<span class="line-context-menu-key">F1</span></button>
        <button class="line-context-menu-item" data-line-action="next-mark" type="button">Next<span class="line-context-menu-key">F2</span></button>
      </div>
      <button class="line-context-menu-item" data-line-action="clear-marks" type="button">Clear marks</button>
    ` : ''}
  `;
  menu.classList.remove('hidden');

  const width = menu.offsetWidth || 190;
  const height = menu.offsetHeight || 160;
  menu.style.left = `${Math.max(4, Math.min(x, window.innerWidth - width - 8))}px`;
  menu.style.top = `${Math.max(4, Math.min(y, window.innerHeight - height - 8))}px`;

  menu.querySelectorAll('[data-line-action]').forEach((item) => {
    item.addEventListener('click', (event) => {
      event.stopPropagation();
      const action = item.dataset.lineAction;
      hideLineContextMenu();
      if (action === 'mark') {
        // Left open on purpose: marking is a toggle, and the list of marks (and
        // the entry's own label) only makes sense once the menu shows the state
        // the click just produced.
        if (marked) {
          removeLineMark(marked);
        } else {
          addLineMark(lineNo);
        }
        showLineNumberContextMenu(x, y, lineNo);
      } else if (action === 'select') {
        selectSingleLine(lineNo);
      } else if (action === 'copy') {
        void copyLineTextToClipboard(lineNo);
      } else if (action === 'goto') {
        openLineJumpBar(lineNo);
      } else if (action === 'next-mark') {
        stepLineMark(1);
      } else if (action === 'prev-mark') {
        stepLineMark(-1);
      } else if (action === 'clear-marks') {
        clearLineMarks();
      }
    });
  });

  menu.querySelectorAll('[data-mark-action]').forEach((item) => {
    item.addEventListener('click', (event) => {
      event.stopPropagation();
      const mark = lineMarkById(item.dataset.markId);
      hideLineContextMenu();
      if (!mark) { return; }
      if (item.dataset.markAction === 'jump') {
        jumpToLineMark(mark);
      } else {
        removeLineMark(mark);
      }
    });
  });
}

function hideLineContextMenu() {
  els.lineContextMenu?.classList.add('hidden');
}

// Commits a one-line range, replacing whatever was selected: this is the way to
// start a fresh selection (shift-click then extends it) and to hand a single
// line to Copy / Export AI Prompt.
function selectSingleLine(lineNo) {
  const max = terminalLineCount();
  if (!max) {
    return;
  }
  const target = Math.max(1, Math.min(max, lineNo));
  state.lineSelection.pendingAnchor = 0;
  state.lineSelection.anchor = target;
  state.lineSelection.start = target;
  state.lineSelection.end = target;
  state.lineSelection.active = false;
  state.lineSelection.dragging = false;
  state.lineSelection.dragStartLine = 0;
  state.lineSelection.dragMoved = false;
  state.lineSelection.appendMode = false;
  state.lineSelection.ranges = [{ start: target, end: target }];
  renderLiveLineNumbers();
  syncLineSelectionControls();
}

function copyLineTextToClipboard(lineNo) {
  const text = getLineTextByNumber(lineNo);
  if (!text.trim()) {
    appendTerminal(`[app] line ${lineNo} is empty.`);
    return;
  }
  if (!navigator.clipboard?.writeText) {
    appendTerminal('[app] clipboard is unavailable.');
    return;
  }
  navigator.clipboard.writeText(text).then(() => {
    appendTerminal(`[app] copied line ${lineNo} (${text.length} chars).`);
  }).catch(() => {
    appendTerminal(`[app] could not copy line ${lineNo}.`);
  });
}

function normalizeLineSelection() {
  if (!state.lineSelection.active) {
    return { active: false, start: 0, end: 0 };
  }
  const start = Math.min(state.lineSelection.start, state.lineSelection.end);
  const end = Math.max(state.lineSelection.start, state.lineSelection.end);
  return { active: true, start, end };
}

function commitActiveLineSelection() {
  const active = normalizeLineSelection();
  if (!active.active) {
    return;
  }
  const current = getCommittedSelectedRanges();
  const shouldAppend = state.lineSelection.appendMode || current.length > 0;
  if (shouldAppend) {
    current.push({ start: active.start, end: active.end });
    state.lineSelection.ranges = mergeRanges(current);
  } else {
    state.lineSelection.ranges = [{ start: active.start, end: active.end }];
  }
  state.lineSelection.appendMode = false;
}

function getCommittedSelectedRanges() {
  return state.lineSelection.ranges.map((range) => ({
    start: Number(range.start),
    end: Number(range.end),
  })).filter((range) => Number.isFinite(range.start) && Number.isFinite(range.end));
}

function findRangeBoundaryIndex(ranges, lineNo) {
  for (let i = 0; i < ranges.length; i += 1) {
    const range = ranges[i];
    if (lineNo === range.start || lineNo === range.end) {
      return i;
    }
  }
  return -1;
}

function getAllSelectedRanges() {
  const committed = Array.isArray(state.lineSelection.ranges) ? state.lineSelection.ranges : [];
  const current = committed.map((range) => ({
    start: Number(range.start),
    end: Number(range.end),
  })).filter((range) => Number.isFinite(range.start) && Number.isFinite(range.end));
  const active = normalizeLineSelection();
  if (active.active && state.lineSelection.dragging) {
    current.push({ start: active.start, end: active.end });
  }
  return mergeRanges(current);
}

function mergeRanges(ranges) {
  if (!Array.isArray(ranges) || !ranges.length) {
    return [];
  }
  const sorted = ranges
    .map((range) => ({
      start: Math.max(1, Math.min(Number(range.start), Number(range.end))),
      end: Math.max(1, Math.max(Number(range.start), Number(range.end))),
    }))
    .sort((a, b) => a.start - b.start);
  const merged = [sorted[0]];
  for (let i = 1; i < sorted.length; i += 1) {
    const prev = merged[merged.length - 1];
    const next = sorted[i];
    if (next.start <= prev.end + 1) {
      prev.end = Math.max(prev.end, next.end);
    } else {
      merged.push(next);
    }
  }
  return merged;
}

function findRangeIndexForLine(ranges, lineNo) {
  for (let i = 0; i < ranges.length; i += 1) {
    const range = ranges[i];
    if (lineNo >= range.start && lineNo <= range.end) {
      return i;
    }
  }
  return -1;
}

function clearLineSelection() {
  state.lineSelection.pendingAnchor = 0;
  state.lineSelection.anchor = 0;
  state.lineSelection.start = 0;
  state.lineSelection.end = 0;
  state.lineSelection.active = false;
  state.lineSelection.dragging = false;
  state.lineSelection.dragStartLine = 0;
  state.lineSelection.dragMoved = false;
  state.lineSelection.appendMode = false;
  state.lineSelection.ranges = [];
  els.xtermLineNumbers?.classList.remove('is-selecting');
  if (els.clearLineSelectionHeadBtn) {
    els.clearLineSelectionHeadBtn.classList.add('hidden');
  }
  renderLiveLineNumbers();
}

// Reflect the current line selection into the chrome. Selections are already
// visible in the line-number gutter, so the only thing to sync is whether the
// clear-range affordances are offered. `#scan-result` stays reserved for scan
// output and is deliberately left untouched here.
function syncLineSelectionControls() {
  const ranges = getAllSelectedRanges();
  const pendingAnchor = Number(state.lineSelection.pendingAnchor || 0);

  // Toggle header clear-range button (terminal head)
  const hasActiveRanges = ranges.length > 0 || pendingAnchor > 0;
  if (els.clearLineSelectionHeadBtn) {
    els.clearLineSelectionHeadBtn.classList.toggle('hidden', !hasActiveRanges);
  }
  // Toggle overflow menu clear-range item
  if (els.headerClearRangeBtn) {
    els.headerClearRangeBtn.classList.toggle('hidden', !hasActiveRanges);
  }
}

function getEffectiveTerminalText() {
  const context = getEffectiveTerminalContext();
  return context.text;
}

function getEffectiveTerminalContext() {
  const ranges = getAllSelectedRanges();
  if (!ranges.length) {
    return { text: state.terminalText, range: null, ranges: [] };
  }
  const xtermRangeText = ranges.map((range) => extractSelectedRangeTextFromXterm(range.start, range.end)).filter((part) => part.trim()).join('\n');
  if (xtermRangeText.trim()) {
    const enrichedRanges = ranges.map((range) => ({
      start: range.start,
      end: range.end,
      lineCount: range.end - range.start + 1,
    }));
    return {
      text: xtermRangeText,
      range: enrichedRanges.length === 1 ? enrichedRanges[0] : null,
      ranges: enrichedRanges,
    };
  }
  const lines = String(state.terminalText || '').split(/\r\n|\r|\n/);
  if (!lines.length) {
    return { text: state.terminalText, range: null, ranges: [] };
  }
  const parts = [];
  const enrichedRanges = [];
  ranges.forEach((range) => {
    const startIndex = Math.max(0, range.start - 1);
    const endIndex = Math.min(lines.length - 1, range.end - 1);
    if (endIndex < startIndex) {
      return;
    }
    parts.push(lines.slice(startIndex, endIndex + 1).join('\n'));
    enrichedRanges.push({
      start: range.start,
      end: range.end,
      lineCount: range.end - range.start + 1,
    });
  });
  if (!parts.length) {
    return { text: state.terminalText, range: null, ranges: [] };
  }
  return {
    text: parts.join('\n'),
    range: enrichedRanges.length === 1 ? enrichedRanges[0] : null,
    ranges: enrichedRanges,
  };
}

function extractSelectedRangeTextFromXterm(startLine, endLine) {
  if (!xterm?.buffer?.active) {
    return '';
  }
  const from = Math.max(1, Math.min(startLine, endLine));
  const to = Math.max(1, Math.max(startLine, endLine));
  const lines = [];
  for (let lineNo = from; lineNo <= to; lineNo += 1) {
    const line = xterm.buffer.active.getLine(lineNo - 1);
    if (!line) {
      continue;
    }
    lines.push(line.translateToString(true));
  }
  return lines.join('\n');
}

function buildLineNumberedRangeText(ranges) {
  if (!Array.isArray(ranges) || !ranges.length) {
    return '';
  }
  const blocks = [];
  ranges.forEach((range, index) => {
    const start = Math.max(1, Number(range.start || 0));
    const end = Math.max(start, Number(range.end || start));
    const rows = [];
    for (let lineNo = start; lineNo <= end; lineNo += 1) {
      const text = getLineTextByNumber(lineNo);
      rows.push(`L${String(lineNo).padStart(5, '0')} | ${text}`);
    }
    blocks.push(`# Range ${index + 1}: L${start}-L${end}\n${rows.join('\n')}`);
  });
  return blocks.join('\n\n');
}

function getLineTextByNumber(lineNo) {
  if (xterm?.buffer?.active) {
    const line = xterm.buffer.active.getLine(lineNo - 1);
    if (line) {
      return line.translateToString(true);
    }
  }
  const lines = String(state.terminalText || '').split(/\r\n|\r|\n/);
  return lines[Math.max(0, lineNo - 1)] || '';
}

function buildConsoleExportContent(content, options = {}) {
  const tab = options.tab || 'output';
  const port = resolveSerialNameForExport();
  const baudrate = state.serialConfig.baudrate;
  const headerLines = [
    '# probeX Desktop Log',
    `# Console: ${tab}`,
    ...(tab === 'events' ? [] : [`# Port: ${port}`, `# Baudrate: ${baudrate}`]),
    `# Exported: ${new Date().toISOString()}`,
  ];
  const ranges = Array.isArray(options.ranges) ? options.ranges : [];
  if (ranges.length > 0) {
    headerLines.push(`# Export Mode: range (${ranges.length} range${ranges.length > 1 ? 's' : ''})`);
    ranges.forEach((range, index) => {
      headerLines.push(`#   Range ${index + 1}: lines ${range.start}-${range.end}`);
    });
  }
  headerLines.push('');
  return `${headerLines.join('\n')}${String(content || '').trimEnd()}\n`;
}

function buildRangeFileSuffix(tab, ranges) {
  if (tab !== 'output' || !Array.isArray(ranges) || ranges.length === 0) {
    return '';
  }
  if (ranges.length === 1) {
    return `-L${ranges[0].start}-L${ranges[0].end}`;
  }
  return `-R${ranges.length}`;
}

// The height of one row of `term`, or 0 when nothing can answer for it.
//
// Always the *given* terminal's own cell: `els.xtermHost` holds every session's
// terminal at once, and the one that booted the panel keeps its place at the
// front of the DOM while a session's terminal is on screen. Measuring the host
// therefore found that hidden element, whose rows are 0 tall inside a
// `display: none` slot, and every caller fell back to its last known number.
//
// xterm's renderer dimension is the row height by definition — it is the value
// xterm writes onto every row element — and it survives a panel that is not on
// screen, where no DOM measurement can be taken at all.
function measureTerminalCellHeight(term) {
  const dims = term?._core?._renderService?.dimensions;
  const rendered = Number(dims?.css?.cell?.height || 0);
  if (rendered > 0) {
    return rendered;
  }
  const rowsEl = term?.element?.querySelector('.xterm-rows');
  if (!rowsEl) {
    return 0;
  }
  const rows = Math.max(1, Number(term?.rows || 1));
  const height = rowsEl.getBoundingClientRect().height / rows;
  return Number.isFinite(height) && height > 0 ? height : 0;
}

function syncXtermLineHeight(term) {
  const nextHeight = measureTerminalCellHeight(term) || getXtermCellHeight();
  if (!nextHeight || !els.xtermLineNumbers) {
    return;
  }
  if (Math.abs(nextHeight - state.xtermCellHeight) < 0.25) {
    return;
  }
  state.xtermCellHeight = nextHeight;
  els.xtermLineNumbers.style.setProperty('--xterm-cell-height', `${nextHeight}px`);
}

function getXtermCellHeight() {
  return state.xtermCellHeight > 0 ? state.xtermCellHeight : 15;
}

function setAiTrace(value) {
  state.aiTraceText = clampTextBuffer(value, MAX_AI_TRACE_TEXT_CHARS);
  if (state.analysisDock.open && state.activeConsoleTab === 'ai') {
    scheduleConsoleRender();
  }
}

function appendAiTrace(value, addNewline = true) {
  const next = appendBoundedText(state.aiTraceText, value, addNewline, MAX_AI_TRACE_TEXT_CHARS);
  setAiTrace(next);
}

function scheduleConsoleRender() {
  if (consoleRenderFrame) {
    return;
  }
  consoleRenderFrame = requestAnimationFrame(() => {
    consoleRenderFrame = 0;
    renderConsole();
  });
}

/**
 * Does the active dock view render its content into #analysis-console? True for
 * Events and AI Trace; false for the rendered detail views.
 * Kept beside the list it reads so the shortcut handler
 * and renderConsole use one definition of "the console is on screen".
 */
function analysisConsoleShowsText() {
  return !DETAIL_CONSOLE_TABS.includes(state.activeConsoleTab);
}

function scheduleAnalysisRefresh() {
  // The snapshot walks the whole scrollback. Its only consumers live in the
  // dock, and opening the dock takes a fresh one, so skip it while shut.
  if (!state.analysisDock.open) { return; }
  if (state.analysis.refreshTimer) { return; }
  state.analysis.refreshTimer = setTimeout(() => {
    state.analysis.refreshTimer = 0;
    refreshAnalysisSnapshot();
    if (state.analysisDock.open) { scheduleConsoleRender(); }
  }, 120);
}

// Reads the logical line starting at `row` and what the analysis finds in it.
function scanAnalysisLine(term, buffer, row, end) {
  const start = row;
  let line = '';
  for (; row < end; row += 1) {
    const wraps = row + 1 < end && buffer.getLine(row + 1)?.isWrapped;
    line += buffer.getLine(row)?.translateToString(!wraps) || '';
    if (!wraps) { break; }
  }
  const entry = { row: start, line, term, buffer };
  const problems = ProbexAnalysis.matchProblems(line).map((problem) => ({ ...entry, ...problem }));
  const markers = ProbexAnalysis.matchMarkers(line)
    .map((marker) => ({ ...entry, ...marker, source: ProbexAnalysis.phaseLabel(marker.phase) }));
  return { entry, problems, markers, next: row + 1 };
}

// Start row of the logical (possibly wrapped) line that contains `row`.
function analysisLogicalLineStart(buffer, row) {
  let start = Math.max(0, row);
  while (start > 0 && buffer.getLine(start)?.isWrapped) { start -= 1; }
  return start;
}

// Drops entries that scrolled out of the buffer and renumbers the rest. Each
// list is in row order, so the dropped ones are a prefix.
function shiftAnalysisRows(list, shift) {
  let drop = 0;
  while (drop < list.length && list[drop].row < shift) { drop += 1; }
  if (drop) { list.splice(0, drop); }
  for (const entry of list) { entry.row -= shift; }
}

function truncateAnalysisRows(list, fromRow) {
  let keep = list.length;
  while (keep > 0 && list[keep - 1].row >= fromRow) { keep -= 1; }
  list.length = keep;
}

/**
 * Re-scans only what can have changed since the last snapshot.
 *
 * Rows above the screen (`baseY`) are scrollback: escape sequences cannot
 * rewrite them, so the lines, problems and markers found there are kept and
 * only renumbered when xterm trims the top of a full scrollback. Walking the
 * whole buffer on every refresh cost tens of milliseconds per 120ms tick with a
 * full scrollback, which showed up as stutter while the dock was open.
 *
 * A marker pinned to the end of the cached region measures the trim. Anything
 * that invalidates the cache -- another terminal or buffer (alt screen), a
 * reflow on a width change, or a clear that disposes the marker -- falls back
 * to a full scan.
 */
function refreshAnalysisSnapshot() {
  const analysis = state.analysis;
  const term = activeTerminalForJump();
  const buffer = term?.buffer?.active;
  analysis.term = term;
  const length = terminalLineCount(term);
  const previous = analysis.scan;
  analysis.scan = null;
  if (!length || typeof buffer?.getLine !== 'function') {
    previous?.anchor?.dispose?.();
    analysis.lines = [];
    analysis.problems = [];
    analysis.markers = [];
    updateAnalysisBadges();
    return;
  }
  let from = 0;
  if (previous && previous.term === term && previous.buffer === buffer && previous.cols === term.cols
      && previous.anchor && !previous.anchor.isDisposed) {
    const shift = previous.anchorRow - previous.anchor.line;
    const kept = previous.stableEnd - shift;
    if (shift >= 0 && kept > 0 && kept <= length) {
      if (shift > 0) {
        shiftAnalysisRows(analysis.lines, shift);
        shiftAnalysisRows(analysis.problems, shift);
        shiftAnalysisRows(analysis.markers, shift);
        // The trim can cut a wrapped line in half; what is left of it now
        // starts the buffer and reads as a line of its own.
        if (buffer.getLine(0)?.isWrapped) {
          const scanned = scanAnalysisLine(term, buffer, 0, length);
          analysis.lines.unshift(scanned.entry);
          analysis.problems.unshift(...scanned.problems);
          analysis.markers.unshift(...scanned.markers);
        }
      }
      // A taller window can pull scrollback rows back onto the screen.
      from = Math.min(kept, analysisLogicalLineStart(buffer, buffer.baseY));
    }
  }
  previous?.anchor?.dispose?.();
  if (from > 0) {
    truncateAnalysisRows(analysis.lines, from);
    truncateAnalysisRows(analysis.problems, from);
    truncateAnalysisRows(analysis.markers, from);
  } else {
    analysis.lines = [];
    analysis.problems = [];
    analysis.markers = [];
  }
  for (let row = from; row < length;) {
    const scanned = scanAnalysisLine(term, buffer, row, length);
    analysis.lines.push(scanned.entry);
    analysis.problems.push(...scanned.problems);
    analysis.markers.push(...scanned.markers);
    row = scanned.next;
  }
  const cursorRow = buffer.baseY + buffer.cursorY;
  while (analysis.lines.length && analysis.lines.at(-1).row > cursorRow && !analysis.lines.at(-1).line) {
    analysis.lines.pop();
  }
  const stableEnd = analysisLogicalLineStart(buffer, buffer.baseY);
  const anchor = stableEnd > 0 && typeof term.registerMarker === 'function'
    ? term.registerMarker(stableEnd - cursorRow) : null;
  if (anchor && anchor.line === stableEnd) {
    analysis.scan = { term, buffer, cols: term.cols, anchor, anchorRow: stableEnd, stableEnd };
  } else {
    anchor?.dispose?.();
  }
  updateAnalysisBadges();
}

function analysisMarkerEntries() {
  const entries = [...state.analysis.markers];
  const term = activeTerminalForJump();
  for (const match of state.logMonitor.matches) {
    const resolved = logMonitorResolvePosition(match.position);
    if (resolved.term !== term || resolved.row < 0) { continue; }
    entries.push({
      row: resolved.row, term, buffer: term.buffer.active, line: match.line, source: 'Log Monitor',
      name: logMonitorGroupsForMatch(match).map((group) => group.name || group.text).join(', ') || 'Monitor hit',
    });
  }
  for (const { mark, row } of activeLineMarkEntries()) {
    entries.push({ row, term, buffer: term.buffer.active, name: mark.snippet || 'Manual mark', source: 'Manual', line: terminalLineText(term, row + 1) });
  }
  return entries.sort((a, b) => a.row - b.row);
}

function disposeAnalysisAnchors() {
  for (const marker of state.analysis.anchors) { marker?.dispose(); }
  state.analysis.anchors = [];
  state.analysis.renderedTerm = null;
  state.analysis.renderedBuffer = null;
}

function jumpToAnalysisEntry(entry, marker) {
  const term = activeTerminalForJump();
  if (term !== entry.term) {
    appendTerminal('[analysis] This result belongs to another terminal. Select its session first.');
    return;
  }
  if (term?.buffer?.active !== entry.buffer) {
    appendTerminal('[analysis] The terminal buffer has changed. Refresh the results and try again.');
    return;
  }
  if (state.analysisDock.maximized) { setAnalysisDockMaximized(false); }
  setActiveTab('terminal');
  const row = marker && !marker.isDisposed ? marker.line : -1;
  if (row < 0 || !scrollTerminalToRow(term, row)) {
    appendTerminal('[analysis] This line is no longer available. Refresh the results and try again.');
    return;
  }
  flashLineJumpTarget(row + 1);
}

function renderAnalysisResults() {
  if (!els.analysisDetail) { return; }
  if (!state.analysisDock.open) {
    disposeAnalysisAnchors();
    return;
  }
  els.analysisConsole?.classList.add('hidden');
  els.analysisDetail.classList.remove('hidden');
  const analysis = state.analysis;
  const tab = state.activeConsoleTab;
  let entries = [];
  let note = '';
  let summary = '';
  let filterError = false;
  if (tab === 'filter') {
    const filter = analysis.filter;
    const compiled = ProbexAnalysis.compileFilter(filter);
    filterError = Boolean(compiled.error);
    els.analysisFilterCase?.setAttribute('aria-pressed', String(filter.caseSensitive));
    els.analysisFilterRegex?.setAttribute('aria-pressed', String(filter.regex));
    els.analysisFilterEnabled?.setAttribute('aria-pressed', String(filter.enabled));
    if (els.analysisFilterState) { els.analysisFilterState.textContent = filter.enabled ? 'On' : 'Off'; }
    els.analysisFilterInput?.setAttribute('aria-invalid', String(Boolean(compiled.error)));
    if (compiled.error) { note = compiled.error; }
    else if (!filter.enabled) { note = 'Filter is off. Enter a query or turn it on to filter the retained terminal output.'; }
    else if (!compiled.terms.length) { note = 'Enter words, "quoted phrases", or -exclude terms. All include terms must match.'; }
    else {
      entries = analysis.lines.filter((entry) => compiled.test(entry.line));
      if (!entries.length) { note = 'No matching lines in the retained terminal output.'; }
    }
    if (els.analysisFilterCount) {
      els.analysisFilterCount.textContent = `${entries.length} matches · ${analysis.lines.length} lines`;
    }
  } else {
    const query = analysis.query.trim().toLowerCase();
    const source = tab === 'problems' ? analysis.problems : analysisMarkerEntries();
    entries = source.filter((entry) => (
      (!query || `${entry.name} ${entry.source || ''} ${entry.line}`.toLowerCase().includes(query))
      && (tab !== 'problems' || !analysis.severity || entry.severity === analysis.severity)
    ));
    if (tab === 'problems') {
      entries.sort((a, b) => ProbexAnalysis.SEVERITY_ORDER.indexOf(a.severity)
        - ProbexAnalysis.SEVERITY_ORDER.indexOf(b.severity) || a.row - b.row);
    }
    summary = `${entries.length} ${tab} · ${analysis.lines.length} retained lines · Current terminal`;
    if (!entries.length) {
      note = source.length ? 'No results match the current search.'
        : tab === 'problems' ? 'No problems detected. Known failures, errors and warnings appear here as output arrives.'
          : 'No markers detected. Boot stages, manual marks and Log Monitor hits appear here.';
    }
  }
  // Only displayed rows own anchors; counts still cover all retained matches.
  const shown = tab === 'problems' ? entries.slice(0, 200) : entries.slice(-200);
  let html = summary ? `<div class="analysis-results-summary">${escapeHtml(summary)}</div>` : '';
  if (entries.length > shown.length) {
    html += `<div class="analysis-results-summary">Showing ${shown.length} of ${entries.length} results. Narrow the search to see others.</div>`;
  }
  if (note) {
    html += `<div class="analysis-empty"${filterError ? ' role="alert"' : ''}>${escapeHtml(note)}</div>`;
  }
  for (let index = 0; index < shown.length; index += 1) {
    const entry = shown[index];
    html += `<button type="button" class="analysis-result" data-analysis-index="${index}" title="${escapeHtml(entry.line)}">`;
    html += `<span class="analysis-result-line">L${entry.row + 1}</span>`;
    if (entry.name) {
      html += `<span class="analysis-result-kind ${entry.severity ? `scan-sev-${entry.severity.toLowerCase()}` : ''}">${escapeHtml(entry.severity || entry.source)}</span>`;
      html += `<span class="analysis-result-name">${escapeHtml(entry.name)}</span>`;
    }
    html += `<span class="analysis-result-text">${escapeHtml(entry.line)}</span>`;
    if (entry.hint) { html += `<span class="analysis-result-hint">${escapeHtml(entry.hint)}</span>`; }
    html += '</button>';
  }
  if (els.analysisDetail.innerHTML === html && analysis.renderedTerm === analysis.term
      && analysis.renderedBuffer === analysis.term?.buffer?.active
      && analysis.anchors.every((marker) => marker && !marker.isDisposed)) { return; }
  disposeAnalysisAnchors();
  els.analysisDetail.innerHTML = html;
  analysis.renderedTerm = analysis.term;
  analysis.renderedBuffer = analysis.term?.buffer?.active;
  els.analysisDetail.querySelectorAll('[data-analysis-index]').forEach((button) => {
    const entry = shown[Number(button.dataset.analysisIndex)];
    const buffer = entry.term?.buffer?.active;
    const marker = buffer && entry.term?.registerMarker?.(entry.row - (buffer.baseY + buffer.cursorY));
    analysis.anchors.push(marker);
    button.addEventListener('click', () => jumpToAnalysisEntry(entry, marker));
  });
}

function renderConsole() {
  if (!els.analysisConsole) {
    return;
  }
  const tab = state.activeConsoleTab;
  const isFilter = tab === 'filter';
  const isSearchable = ['problems', 'markers', 'scan'].includes(tab);
  const isEvents = tab === 'output';
  els.eventsToolbar?.classList.toggle('hidden', !isEvents);
  els.analysisFilterBar?.classList.toggle('hidden', !isFilter);
  els.analysisSearchBar?.classList.toggle('hidden', !isSearchable);
  els.analysisSeverity?.classList.toggle('hidden', !['problems', 'scan'].includes(tab));
  els.analysisProblemSource?.classList.toggle('hidden', !['problems', 'scan'].includes(tab));
  if (els.analysisProblemSource) { els.analysisProblemSource.value = tab === 'scan' ? 'scan' : 'problems'; }
  els.analysisDockBody?.classList.toggle('has-analysis-toolbar', isFilter || isSearchable || isEvents);
  if (!analysisConsoleShowsText()) {
    if (['problems', 'markers', 'filter'].includes(tab)) { renderAnalysisResults(); }
    else if (tab === 'scan') { renderScanTab(); } else { renderMonitorTab(); }
    return;
  }
  // Show text console, hide detail view
  els.analysisConsole.classList.remove('hidden');
  if (els.analysisDetail) {
    els.analysisDetail.classList.add('hidden');
  }
  if (isEvents) { renderAppEvents(); return; }
  els.analysisConsole.textContent = state.aiTraceText;
  els.analysisConsole.scrollTop = els.analysisConsole.scrollHeight;
}

function renderMonitorTab() {
  // Hide text console, show detail view
  if (els.analysisConsole) els.analysisConsole.classList.add('hidden');
  if (!els.analysisDetail) return;
  els.analysisDetail.classList.remove('hidden');

  const matches = state.logMonitor.matches;
  const keywords = state.logMonitor.keywords;
  const totalHits = keywords.reduce((sum, kw) => sum + kw.hits, 0);

  let html = '<div class="monitor-tab">';

  // Stats bar
  html += '<div class="monitor-stats-bar">';
  html += `<span class="monitor-stat">Strings: <strong>${keywords.length}</strong></span>`;
  html += `<span class="monitor-stat">Hits: <strong>${totalHits}</strong></span>`;
  html += `<span class="monitor-stat">Lines: <strong>${state.logMonitor.totalLines}</strong></span>`;
  html += `<span class="monitor-stat">Status: <strong class="${state.logMonitor.enabled ? 'monitor-active' : 'monitor-idle'}">${state.logMonitor.enabled ? '<span class="status-dot"></span>Active' : '<span class="status-dot is-idle"></span>Idle'}</strong></span>`;
  html += '</div>';

  if (!matches.length) {
    html += '<div class="empty-note" style="margin-top:16px;">No matches yet. Add strings in the Log Monitor sidebar and start tracking.</div>';
  } else {
    html += '<div class="monitor-timeline">';
    html += '<div class="monitor-timeline-head">';
    html += '<span class="monitor-col-ln">Line</span>';
    html += '<span class="monitor-col-kw">Strings</span>';
    html += '<span class="monitor-col-text">Matched Line</span>';
    html += '</div>';
    const recent = matches.slice(-200);
    for (let i = recent.length - 1; i >= 0; i--) {
      const m = recent[i];
      const lineLabel = logMonitorLineLabel(m.position);
      html += `<button type="button" class="monitor-timeline-row" data-match-index="${matches.length - recent.length + i}">`;
      html += `<span class="monitor-col-ln">${lineLabel}</span>`;
      html += `<span class="monitor-col-kw">${logMonitorGroupLabels(m)}</span>`;
      html += `<span class="monitor-col-text">${escapeHtml(m.line.length > 100 ? m.line.slice(0, 100) + '…' : m.line)}</span>`;
      html += '</button>';
    }
    html += '</div>';
  }
  html += '</div>';
  els.analysisDetail.innerHTML = html;
  els.analysisDetail.querySelectorAll('[data-match-index]').forEach((button) => {
    button.addEventListener('click', () => {
      const match = state.logMonitor.matches[Number(button.dataset.matchIndex)];
      if (match) { jumpToTrackMatch(match); }
    });
  });
}

function renderScanTab() {
  if (els.analysisConsole) els.analysisConsole.classList.add('hidden');
  if (!els.analysisDetail) return;
  els.analysisDetail.classList.remove('hidden');

  const scan = state.latestScan;
  const query = state.analysis.query.trim().toLowerCase();
  const filteredEvents = (scan?.events || []).filter((event) => (
    (!state.analysis.severity || event.severity === state.analysis.severity)
    && (!query || `${event.name} ${event.line}`.toLowerCase().includes(query))
  ));
  let html = '<div class="monitor-tab">';

  if (!scan) {
    html += '<div class="empty-note" style="margin-top:16px;">No scan results. Run "Scan Log for Failures" (' + terminalShortcutLabel('S') + ') to analyze the current log.</div>';
  } else if (!filteredEvents.length) {
    html += `<div class="monitor-stats-bar"><span class="monitor-stat">Scanned: <strong>${scan.scannedLines || 0}</strong> lines</span></div>`;
    html += `<div class="empty-note" style="margin-top:16px;">${scan.events?.length ? 'No scan results match the current search.' : 'No known failure patterns detected.'}</div>`;
  } else {
    // Group by severity
    const groups = { Critical: [], High: [], Medium: [], Low: [] };
    for (const ev of filteredEvents) {
      const sev = ev.severity || 'Low';
      if (groups[sev]) groups[sev].push(ev);
      else groups.Low.push(ev);
    }

    html += `<div class="monitor-stats-bar">`;
    html += `<span class="monitor-stat">Scanned: <strong>${scan.scannedLines || 0}</strong> lines</span>`;
    html += `<span class="monitor-stat">Events: <strong>${filteredEvents.length}</strong></span>`;
    html += '<span class="monitor-stat">Last manual scan · line numbers refer to the scanned text</span>';
    html += '</div>';

    for (const [severity, events] of Object.entries(groups)) {
      if (!events.length) continue;
      const sevClass = severity.toLowerCase();
      html += `<div class="scan-severity-group">`;
      html += `<div class="scan-severity-head scan-sev-${sevClass}">${severity} (${events.length})</div>`;
      for (const ev of events) {
        html += `<div class="scan-event-card">`;
        html += `<div class="scan-event-name">${escapeHtml(ev.name)} <span class="scan-event-ln">@L${ev.lineNumber}</span></div>`;
        html += `<div class="scan-event-line"><code>${escapeHtml(ev.line.length > 120 ? ev.line.slice(0, 120) + '…' : ev.line)}</code></div>`;
        if (ev.hint) {
          html += `<div class="scan-event-hint">💡 ${escapeHtml(ev.hint)}</div>`;
        }
        html += '</div>';
      }
      html += '</div>';
    }
  }
  html += '</div>';
  els.analysisDetail.innerHTML = html;
}

function setConsoleTab(tab, { focus = false } = {}) {
  if (tab === 'device' || tab === 'events') { tab = 'output'; }
  disposeAnalysisAnchors();
  state.activeConsoleTab = tab;
  if (['problems', 'markers', 'filter'].includes(tab)) { refreshAnalysisSnapshot(); }
  let active = null;
  const visibleTab = els.consoleTabs.some((item) => item.dataset.consoleTab === tab)
    ? tab : tab === 'scan' ? 'problems' : tab === 'monitor' ? 'markers' : tab;
  els.consoleTabs.forEach((item) => {
    const selected = item.dataset.consoleTab === visibleTab;
    item.classList.toggle('is-active', selected);
    // The three pieces of the tab pattern move together, or the roles describe a
    // state the panel is not in: aria-selected names the chosen view, only the
    // chosen tab stays in the tab order (roving tabindex), and the panel points
    // back at the tab that labels it. All of it is written here, the single
    // place a tab can change.
    item.setAttribute('aria-selected', selected ? 'true' : 'false');
    item.setAttribute('tabindex', selected ? '0' : '-1');
    if (selected) { active = item; }
  });
  if (els.analysisDockBody && active?.id) {
    els.analysisDockBody.setAttribute('aria-labelledby', active.id);
  }
  if (focus) { active?.focus?.(); }
  scheduleConsoleRender();
}

// The assistant panel takes ~320px (or its dragged width) out of the workspace. Below this much
// left over, the terminal is too cramped to read, so the sidebar — which is
// 272px of navigation, not debug surface — folds instead of the terminal.
const MIN_WORKSPACE_WITH_PANEL = 560;

// True only while WE folded the sidebar for the panel. Keeping it separate from
// state.sidebarCollapsed means closing the panel restores the sidebar only when
// opening it was the thing that folded it, never overriding a manual choice.
let sidebarFoldedForPanel = false;

function toggleConsolePanel() {
  state.aiPanelCollapsed = !state.aiPanelCollapsed;
  els.aiPanel?.classList.toggle('is-collapsed', state.aiPanelCollapsed);
  els.appShell?.classList.toggle('ai-panel-collapsed', state.aiPanelCollapsed);
  if (els.toggleConsoleBtn) {
    setButtonIcon(els.toggleConsoleBtn, state.aiPanelCollapsed ? 'chevron-right' : 'chevron-down');
  }

  if (state.aiPanelCollapsed) {
    if (sidebarFoldedForPanel) {
      sidebarFoldedForPanel = false;
      setSidebarCollapsed(false);
    }
  } else if (!state.sidebarCollapsed) {
    // Measure instead of predicting: CSS owns the column widths, and the class
    // above has already been applied, so this reads what the panel really left
    // behind rather than recomputing the grid arithmetic here.
    const left = els.workspace ? els.workspace.getBoundingClientRect().width : Infinity;
    if (left < MIN_WORKSPACE_WITH_PANEL) {
      sidebarFoldedForPanel = true;
      setSidebarCollapsed(true);
    }
  }

  if (!state.aiPanelCollapsed) {
    void refreshAgentAccess();
  }

  // Re-fit xterm terminals so they fill the reclaimed space.
  fitAllTerminals();
}

// ── Settings categories ────────────────────────────────────────────────
// The dialog sorts its controls into sidebar sections; the nav picks which
// section's groups are on screen. The header search cuts across that: while
// a query is live every section with a match shows at once, so the result
// list reads top to bottom instead of hiding behind the nav.
function setSettingsSection(sectionId) {
  document.querySelectorAll('#settings-nav .settings-nav-item').forEach((item) => {
    const active = item.dataset.settingsSection === sectionId;
    item.classList.toggle('is-active', active);
    if (active) item.setAttribute('aria-current', 'true');
    else item.removeAttribute('aria-current');
  });
  document.querySelectorAll('#settings-content .settings-section').forEach((section) => {
    section.classList.toggle('is-active', section.dataset.settingsSection === sectionId);
  });
}

function filterSettingsSections(query) {
  const q = String(query || '').trim().toLowerCase();
  const content = els.settingsContent;
  if (!content) return;
  content.classList.toggle('is-searching', Boolean(q));
  let matches = 0;
  content.querySelectorAll('.settings-section').forEach((section) => {
    let sectionHits = 0;
    section.querySelectorAll('.settings-group').forEach((group) => {
      const head = group.querySelector('.settings-group-head');
      // A hit on the group title counts as a hit on every row it holds.
      const headHit = Boolean(q)
        && String(head ? head.textContent : '').toLowerCase().includes(q);
      let groupHits = 0;
      group.querySelectorAll('.settings-row, .settings-block').forEach((row) => {
        const hit = !q || headHit || String(row.textContent).toLowerCase().includes(q);
        row.classList.toggle('hidden', Boolean(q) && !hit);
        if (hit) groupHits += 1;
      });
      group.classList.toggle('hidden', Boolean(q) && groupHits === 0);
      sectionHits += groupHits;
    });
    section.classList.toggle('has-match', sectionHits > 0);
    matches += sectionHits;
  });
  if (els.settingsEmptyNote) {
    const empty = Boolean(q) && matches === 0;
    els.settingsEmptyNote.classList.toggle('hidden', !empty);
    if (empty) els.settingsEmptyNote.textContent = `No settings match "${String(query).trim()}".`;
  }
}

function openSettingsModal() {
  refreshSettingsElementRefs();
  // Sync reconnect fields from state
  if (els.settingAutoReconnect) els.settingAutoReconnect.checked = state.serialConfig.autoReconnect;
  if (els.settingReconnectDelay) els.settingReconnectDelay.value = state.serialConfig.reconnectDelayMs;
  if (els.settingReconnectAttempts) els.settingReconnectAttempts.value = state.serialConfig.reconnectMaxAttempts;
  els.settingsModal?.classList.remove('hidden');
  // Render highlight rules editor
  renderHighlightRules();
  // Land on the search field: the dialog is modal, so keystrokes belong to
  // the settings page rather than whatever sat under it.
  els.settingsSearchInput?.focus();
}

function closeSettingsModal() {
  els.settingsModal?.classList.add('hidden');
  // Restore rail highlight to the currently active tab
  highlightRailAction(state.activeTab);
}

function getPaletteCommands() {
  return [
    // ── Session / Connection ──────────────────────────────────────────────
    { id: 'new-session', title: 'New Serial Session', description: 'Open serial connection dialog', shortcut: 'Ctrl+N', action: () => void openNewSessionModal() },
    { id: 'connect', title: 'Connect Serial Port', description: 'Reconnect last port', action: () => void connectPort() },
    { id: 'disconnect', title: 'Disconnect Serial Port', description: 'Close active serial session', action: () => void disconnectPort() },
    { id: 'ssh-connect', title: 'New SSH Session', description: 'Open SSH connection dialog', action: () => void openNewSessionModal('ssh') },
    { id: 'telnet-connect', title: 'New Telnet Session', description: 'Open Telnet connection dialog', action: () => void openNewSessionModal('telnet') },
    { id: 'rdp-connect', title: 'New RDP Session', description: 'Open RDP connection dialog', action: () => void openNewSessionModal('rdp') },
    { id: 'refresh-ports', title: 'Refresh Serial Ports', description: 'Rescan available serial ports', action: () => void refreshPorts() },
    { id: 'close-session', title: 'Close Session', description: 'Remove active session from list', action: () => void closeSession() },

    // ── Terminal / Display ────────────────────────────────────────────────
    { id: 'clear-xterm', title: 'Clear Terminal', description: 'Clear xterm display', shortcut: terminalShortcutLabel('L'), action: () => { runAppShortcut('clear'); } },
    { id: 'clear', title: 'Clear Output Buffer', description: 'Clear terminal log buffer', action: () => { clearTerminalBuffer(); } },
    { id: 'toggle-at', title: 'Toggle AT Panel', description: 'Show or hide AT command composer', action: () => { setAtPanelVisible(!state.atPanelVisible); void saveProfile(); } },
    { id: 'toggle-sidebar', title: 'Toggle Sidebar', description: 'Collapse or expand the sidebar', action: () => toggleSidebar() },
    { id: 'toggle-ai', title: 'Toggle AI Panel', description: 'Show or hide Neuro Assistant', action: () => toggleConsolePanel() },
    { id: 'text-mode', title: 'Text Send Mode', description: 'Switch to text command mode', action: () => setSendMode('text') },
    { id: 'hex-mode', title: 'HEX Send Mode', description: 'Switch to hex command mode', action: () => setSendMode('hex') },

    // ── Data / Analysis ───────────────────────────────────────────────────
    { id: 'capture', title: 'Start / Stop Capture', description: 'Record everything the active session receives to a .bin until stopped', action: () => void toggleActiveRecording() },
    { id: 'export-log', title: 'Export Terminal Log', description: 'Export terminal log to file', action: () => void exportTerminalLog() },
    { id: 'export-ai', title: 'Export AI Prompt File', description: 'Download markdown prompt for external AI', action: () => void exportAiPrompt() },
    { id: 'scan', title: 'Scan Log for Failures', description: 'Run pattern matching analysis', shortcut: 'Ctrl+Shift+S', action: () => void scanCurrentLog() },
    { id: 'monitor-toggle', title: 'Toggle Log Monitor', description: 'Start/stop keyword monitoring', shortcut: 'Ctrl+Shift+M', action: () => logMonitorToggle() },
    { id: 'monitor-export', title: 'Export Monitor Report', description: 'Save monitor results as markdown', action: () => void logMonitorExport() },
    { id: 'auto-reply-toggle', title: 'Toggle Auto Reply', description: 'Answer matched prompts on the active session automatically', action: () => autoReplyToggle() },
    { id: 'clear-range', title: 'Clear Line Selections', description: 'Clear all line-number range selections', action: () => { clearLineSelection(); syncLineSelectionControls(); } },
    { id: 'go-to-line', title: 'Go to Line…', description: 'Jump the terminal to a line number', shortcut: terminalShortcutLabel('G'), action: () => { runAppShortcut('go-to-line'); } },
    { id: 'find-in-terminal', title: 'Find in Terminal…', description: 'Search the whole scrollback and jump between matches', shortcut: terminalShortcutLabel('F'), action: () => openFindBar() },
    { id: 'next-line-mark', title: 'Jump to Next Mark', description: 'Walk forward through the lines marked in the terminal', shortcut: 'F2', action: () => stepLineMark(1) },
    { id: 'previous-line-mark', title: 'Jump to Previous Mark', description: 'Walk back through the lines marked in the terminal', shortcut: 'F1', action: () => stepLineMark(-1) },
    { id: 'clear-line-marks', title: 'Clear Line Marks', description: 'Drop every mark made on the active terminal', action: () => clearLineMarks() },

    // ── Navigation ───────────────────────────────────────────────────────
    { id: 'go-home', title: 'Go to Home', description: 'Open the quick-navigation start view', action: () => setActiveTab('home') },
    { id: 'tab-terminal', title: 'Terminal Tab', description: 'Switch to terminal view', shortcut: 'Ctrl+1', action: () => setActiveTab('terminal') },
    { id: 'tab-analysis', title: 'Toggle Analysis Panel', description: 'Show or hide the analysis panel below the workspace', shortcut: 'Ctrl+2', action: () => toggleAnalysisDock() },
    { id: 'sms-pdu', title: 'SMS PDU Tool', description: 'Encode / decode SMS PDU hex strings', action: () => { setActiveTab('sms-pdu'); highlightRailAction('sms-pdu'); } },
    { id: 'file-xfer', title: 'File Transfer', description: 'FTP / SFTP file operations', action: () => { setActiveTab('file-xfer'); highlightRailAction('file-xfer'); } },
    { id: 'usb-tree', title: 'USB Device Tree', description: 'Topology, serial roles and the evidence behind them', action: () => { setActiveTab('usb-tree'); highlightRailAction('usb-tree'); } },
    { id: 'usb-tree-refresh', title: 'Rescan USB Bus', description: 'Rebuild the USB device tree', action: () => { setActiveTab('usb-tree'); highlightRailAction('usb-tree'); void loadUsbTree(true); } },
    { id: 'focus-input', title: 'Focus Command Input', description: 'Jump to AT command input', shortcut: terminalShortcutLabel('K'), action: () => { runAppShortcut('focus-input'); } },

    // ── Settings ──────────────────────────────────────────────────────────
    { id: 'settings', title: 'Open Settings', description: 'Open runtime preferences', shortcut: 'Ctrl+3', action: () => openSettingsModal() },
  ];
}

function openCommandPalette() {
  closeAppMenu();
  state.paletteOpen = true;
  state.paletteIndex = 0;
  els.paletteShell?.classList.remove('hidden');
  if (els.paletteInput) {
    els.paletteInput.value = '';
    renderCommandPaletteList();
    els.paletteInput.focus();
  }
}

function closeCommandPalette() {
  state.paletteOpen = false;
  els.paletteShell?.classList.add('hidden');
  // Restore focus to the terminal
  if (xterm && typeof xterm.focus === 'function') {
    setTimeout(function() { xterm.focus(); }, 30);
  }
}

function renderCommandPaletteList() {
  if (!els.paletteList) return;
  const keyword = (els.paletteInput?.value || '').trim().toLowerCase();
  const items = getPaletteCommands().filter((item) => {
    if (!keyword) return true;
    return item.title.toLowerCase().includes(keyword)
      || item.description.toLowerCase().includes(keyword)
      || (item.shortcut || '').toLowerCase().includes(keyword);
  });
  if (!items.length) {
    els.paletteList.innerHTML = '<div class="empty-note">No matching command.</div>';
    return;
  }
  state.paletteIndex = Math.min(state.paletteIndex, items.length - 1);
  els.paletteList.innerHTML = items.map((item, index) => `
    <button class="palette-item ${index === state.paletteIndex ? 'is-active' : ''}" data-palette-id="${escapeHtml(item.id)}">
      <span class="palette-title">${escapeHtml(item.title)}</span>
      <span class="palette-desc">${escapeHtml(item.description)}${item.shortcut ? '<span class="palette-shortcut">' + escapeHtml(item.shortcut) + '</span>' : ''}</span>
    </button>
  `).join('');
  els.paletteList.querySelectorAll('[data-palette-id]').forEach((button) => {
    button.addEventListener('click', () => runPaletteCommand(button.getAttribute('data-palette-id') || ''));
  });
}

function handlePaletteKeydown(event) {
  const keyword = (els.paletteInput?.value || '').trim().toLowerCase();
  const items = getPaletteCommands().filter((item) => {
    if (!keyword) return true;
    return item.title.toLowerCase().includes(keyword)
      || item.description.toLowerCase().includes(keyword)
      || (item.shortcut || '').toLowerCase().includes(keyword);
  });
  if (!items.length) {
    if (event.key === 'Escape') closeCommandPalette();
    return;
  }
  if (event.key === 'ArrowDown') {
    event.preventDefault();
    state.paletteIndex = (state.paletteIndex + 1) % items.length;
    renderCommandPaletteList();
    return;
  }
  if (event.key === 'ArrowUp') {
    event.preventDefault();
    state.paletteIndex = (state.paletteIndex - 1 + items.length) % items.length;
    renderCommandPaletteList();
    return;
  }
  if (event.key === 'Enter') {
    event.preventDefault();
    closeCommandPalette();
    items[state.paletteIndex].action();
    return;
  }
  if (event.key === 'Escape') {
    event.preventDefault();
    closeCommandPalette();
  }
}

function runPaletteCommand(commandId) {
  const item = getPaletteCommands().find((candidate) => candidate.id === commandId);
  if (!item) {
    return;
  }
  closeCommandPalette();
  item.action();
}

// ── SMS PDU ────────────────────────────────────────────────────────────

async function encodeSmsPdu() {
  const da = (els.smsEncodeDa?.value || '').trim();
  const text = els.smsEncodeText?.value || '';

  if (!da || !text) {
    updateSmsEncodeResult(null, 'Please enter both destination number and message text.');
    return;
  }

  const body = { da, text };
  const smsc = (els.smsEncodeSmsc?.value || '').trim();
  if (smsc) body.smsc = smsc;
  const dcs = els.smsEncodeDcs?.value || '';
  if (dcs) body.dcs = dcs;

  try {
    const result = await requestJson('/api/sms/encode', { method: 'POST', body });
    updateSmsEncodeResult(result, null);
  } catch (err) {
    updateSmsEncodeResult(null, `Encode failed: ${err.message}`);
  }
}

function updateSmsEncodeResult(result, error) {
  const block = els.smsEncodeResult;
  if (!block) return;

  if (error) {
    block.classList.remove('hidden');
    if (els.smsEncodePduHex) els.smsEncodePduHex.textContent = error;
    if (els.smsEncodeMeta) els.smsEncodeMeta.innerHTML = '';
    return;
  }

  block.classList.remove('hidden');
  if (els.smsEncodePduHex) els.smsEncodePduHex.textContent = result.pdu || '';
  if (els.smsEncodeMeta) {
    els.smsEncodeMeta.innerHTML = [
      { key: 'TP-MR', val: result.tp_mr ?? '' },
      { key: 'TP-DCS', val: `0x${(result.tp_dcs ?? 0).toString(16).toUpperCase().padStart(2, '0')}` },
      { key: 'DCS Label', val: result.tp_dcs_label || '' },
      { key: 'TP-UDL', val: result.tp_udl ?? '' },
      { key: 'TP-UD (hex)', val: result.tp_ud_hex || '' },
      { key: 'SMSC (hex)', val: result.smsc_hex || '' },
    ].map(({ key, val }) => `<span class="sms-meta-key">${escapeHtml(key)}</span><span>${escapeHtml(String(val))}</span>`).join('');
  }
}

async function decodeSmsPdu() {
  const pduHex = (els.smsDecodePdu?.value || '').trim();
  if (!pduHex) {
    updateSmsDecodeResult(null, 'Please enter a PDU hex string.');
    return;
  }

  try {
    const result = await requestJson('/api/sms/decode', { method: 'POST', body: { pduHex } });
    updateSmsDecodeResult(result, null);
  } catch (err) {
    updateSmsDecodeResult(null, `Decode failed: ${err.message}`);
  }
}

function updateSmsDecodeResult(result, error) {
  const block = els.smsDecodeResult;
  const fields = els.smsDecodeFields;
  if (!block || !fields) return;

  if (error) {
    block.classList.remove('hidden');
    fields.innerHTML = `<span class="sms-field-key">Error</span><span class="sms-field-val" style="color:var(--danger)">${escapeHtml(error)}</span>`;
    return;
  }

  block.classList.remove('hidden');
  const rows = [
    { key: 'SMSC', val: result.smsc || '(none)' },
    { key: 'Sender (TP-OA)', val: result.sender || '' },
    { key: 'Sender TON/NPI', val: result.sender_ton_npi !== undefined ? `0x${result.sender_ton_npi.toString(16).toUpperCase().padStart(2, '0')}` : '' },
    { key: 'Timestamp (SCTS)', val: result.scts || '' },
    { key: 'TP-DCS', val: `0x${(result.tp_dcs ?? 0).toString(16).toUpperCase().padStart(2, '0')}` },
    { key: 'DCS Label', val: result.tp_dcs_label || '' },
    { key: 'Text', val: result.text || '' },
  ];
  fields.innerHTML = rows.map(({ key, val }) => `<span class="sms-field-key">${escapeHtml(key)}</span><span class="sms-field-val">${escapeHtml(String(val))}</span>`).join('');
}

function copySmsPduToClipboard(text) {
  if (!text) return;
  if (navigator.clipboard?.writeText) {
    navigator.clipboard.writeText(text).catch(() => {});
  }
  // Fallback: use a temporary textarea
  const ta = document.createElement('textarea');
  ta.value = text;
  ta.style.position = 'fixed';
  ta.style.left = '-9999px';
  document.body.appendChild(ta);
  ta.select();
  try { document.execCommand('copy'); } catch { /* ignore */ }
  document.body.removeChild(ta);
}

// ── File Transfer (FTP / SFTP) ─────────────────────────────────────────

function fxProto() {
  const activeTab = document.querySelector('[data-xfer-proto].is-active');
  return activeTab?.dataset.xferProto || 'ftp';
}

function fxBuildBody() {
  const proto = fxProto();
  const body = {
    host: (els.fxHost?.value || '').trim(),
    port: Number(els.fxPort?.value || (proto === 'sftp' ? 22 : 21)),
    username: (els.fxUser?.value || '').trim(),
    password: els.fxPassword?.value || '',
  };
  if (proto === 'sftp') {
    const keyFile = (els.fxKeyFile?.value || '').trim();
    if (keyFile) body.keyFile = keyFile;
    if (state.fileTransfer.mode === 'ssh' && state.fileTransferSshSessionId) {
      body.sshSessionId = state.fileTransferSshSessionId;
      body.requireSshSession = true;
    }
    body.strictHostKeyChecking = els.fxStrictCheck?.checked ?? true;
  } else {
    body.passive = els.fxPassive?.checked ?? true;
  }
  return { proto, body };
}

function hydrateFileTransferFromSshModal() {
  setFxProto('sftp');
  if (els.fxHost) els.fxHost.value = (nsModal.sshHost?.value || '').trim();
  if (els.fxPort) els.fxPort.value = nsModal.sshPort?.value || '22';
  if (els.fxUser) els.fxUser.value = (nsModal.sshUser?.value || '').trim();
  const auth = nsModal.sshAuthMethod?.value || 'password';
  if (els.fxPassword) els.fxPassword.value = auth === 'password' ? nsModal.sshPassword?.value || '' : '';
  if (els.fxKeyFile) els.fxKeyFile.value = auth === 'key' ? (nsModal.sshKeyFile?.value || '').trim() : '';
  if (els.fxStrictCheck) els.fxStrictCheck.checked = nsModal.sshStrictCheck?.checked ?? false;
  state.fileTransferSshSessionId = '';
  state.fileTransfer.mode = 'manual';
  resetFxTargetView();
  updateExplorerTarget();
  updateFxConnectionStatus();
}

function isConnectedSsh(session) {
  return session?.type === 'ssh' && String(session.state || '').toLowerCase() === 'connected';
}

function explorerIdleMessage() {
  const current = (state.sessionsCache || []).find((session) => session.sessionId === state.sessionId);
  if (!state.sessionId || !current) return 'No terminal selected. Explorer shows the files of the selected SSH terminal.';
  if (current.type !== 'ssh') return 'The current terminal is not SSH. Switch to an SSH tab to browse its files.';
  const stateLabel = String(current.state || 'connecting').toLowerCase();
  // `connecting` covers the login prompt: SSH only turns `connected` once it
  // has an authenticated shell.
  if (stateLabel === 'connected' || stateLabel === 'connecting') return 'Waiting for SSH login to finish…';
  return `SSH session ${stateLabel}. Reconnect it to browse its files.`;
}

function explorerReadySession() {
  const current = (state.sessionsCache || []).find((session) => session.sessionId === state.sessionId);
  return isConnectedSsh(current) && current.fileTransferReady !== false ? current : null;
}

function captureExplorerSession() {
  const session = explorerReadySession();
  return session ? { id: session.sessionId, generation: state.explorer.sessionGeneration } : null;
}

function explorerSessionMatches(target) {
  return Boolean(target && explorerReadySession()?.sessionId === target.id
    && state.explorer.sessionGeneration === target.generation);
}

function ensureExplorerSession(target) {
  if (explorerSessionMatches(target)) return true;
  const message = target
    ? 'The active SSH session changed during the operation. Check the original server before retrying.'
    : explorerIdleMessage();
  setExplorerStatus(message, 'error');
  showEditorToast(message, 'error');
  return false;
}

function explorerBuildBody({ checkOperation = true } = {}) {
  const session = explorerReadySession();
  if (!session) throw new Error(explorerIdleMessage());
  if (checkOperation && state.explorer.operationSessionId
    && (state.explorer.operationSessionId !== session.sessionId
      || state.explorer.operationGeneration !== state.explorer.sessionGeneration)) {
    throw new Error('The active SSH session changed during the operation. Check the original server before retrying.');
  }
  if (!session.host) throw new Error('The selected SSH session has no host.');
  return {
    proto: 'sftp',
    body: {
      host: session.host,
      port: Number(session.sshPort || 22),
      username: session.username || '',
      password: '',
      sshSessionId: session.sessionId,
      requireSshSession: true,
    },
  };
}

function resetExplorerSessionState() {
  const explorer = state.explorer;
  explorer.sessionGeneration++;
  hideFileContextMenu();
  explorer.selectedPath = '';
  explorer.selectedPaths.clear();
  explorer.anchorPath = '';
  explorer.clipboard = null;
  explorer.dragStage.clear();
  explorer.dragging = null;
}

function syncExplorerWithActiveSession() {
  const ready = explorerReadySession();
  const current = (state.sessionsCache || []).find((session) => session.sessionId === state.sessionId);
  const key = ready ? `ssh:${ready.sessionId}` : `idle:${state.sessionId || ''}:${current?.type || ''}:${current?.state || ''}`;
  if (key === state.explorer.viewKey) return undefined;
  state.explorer.viewKey = key;
  const previous = state.explorer.boundSessionId;
  if (previous && previous !== ready?.sessionId && els.explorerPath?.value) {
    state.explorer.pathBySession.set(previous, els.explorerPath.value);
  }
  if (previous !== (ready?.sessionId || '')) resetExplorerSessionState();
  if (!ready) {
    if (previous) {
      state.explorer.boundSessionId = '';
      explorerBrowseRequestId++;
    }
    if (state.fileTransfer.mode === 'ssh' && state.fileTransferSshSessionId) {
      state.fileTransferSshSessionId = '';
      resetFxTargetView('The selected SSH session is not available for file transfer.');
      updateFxConnectionStatus(explorerIdleMessage());
    }
    renderExplorerTree([], explorerIdleMessage());
    updateExplorerCloseButton();
    return undefined;
  }
  if (!state.explorer.shownSessions.has(ready.sessionId)) {
    state.explorer.shownSessions.add(ready.sessionId);
    setBlockExpanded('sidebar-explorer');
  }
  state.explorer.boundSessionId = ready.sessionId;
  if (state.fileTransfer.mode !== 'manual') hydrateFileTransferFromSession(ready);
  updateExplorerCloseButton();
  return explorerBrowse(state.explorer.pathBySession.get(ready.sessionId) || '.');
}

function explorerBoundSession() {
  const id = state.explorer.boundSessionId;
  return id ? (state.sessionsCache || []).find((session) => session.sessionId === id) || { sessionId: id } : null;
}

function explorerTargetLabel(session) {
  if (!session) return '';
  const host = session.host || els.fxHost?.value || session.sessionId;
  const user = session.username || els.fxUser?.value || '';
  const port = Number(session.sshPort || 22);
  return `${user ? `${user}@` : ''}${host}${port !== 22 ? `:${port}` : ''}`;
}

function updateExplorerTarget() {
  const el = els.explorerTarget;
  if (!el) return;
  const bound = explorerBoundSession();
  const sshCount = (state.sessionsCache || []).filter(isConnectedSsh).length;
  if (!bound) {
    el.textContent = sshCount ? 'SSH: current terminal is not SSH' : 'SSH: none';
    el.title = '';
    el.classList?.toggle('is-stale', false);
    return;
  }
  const stateLabel = String(bound.state || 'connected').toLowerCase();
  const stale = stateLabel !== 'connected';
  el.textContent = `SSH: ${explorerTargetLabel(bound)}${stale ? ` (${stateLabel})` : ''}`;
  el.title = `Explorer is browsing ${explorerTargetLabel(bound)} [${bound.sessionId}]`;
  el.classList?.toggle('is-stale', stale);
}

function hydrateFileTransferFromActiveSsh() {
  const active = explorerReadySession();
  if (!active) {
    updateFxConnectionStatus(explorerIdleMessage());
    return false;
  }
  const path = state.explorer.boundSessionId === active.sessionId ? els.explorerPath?.value || '.' : '.';
  hydrateFileTransferFromSession(active);
  if (els.fxCurrentPath) els.fxCurrentPath.value = path;
  if (els.fxListPath) els.fxListPath.value = path;
  suggestFxUploadPath();
  return true;
}

function hydrateFileTransferFromSession(session) {
  if (!session || session.type !== 'ssh') return false;
  const changed = state.fileTransfer.mode !== 'ssh'
    || state.fileTransferSshSessionId !== session.sessionId
    || (els.fxHost?.value || '') !== (session.host || '')
    || (els.fxPort?.value || '') !== String(session.sshPort || 22)
    || (els.fxUser?.value || '') !== (session.username || '');
  setFxProto('sftp');
  if (els.fxHost) els.fxHost.value = session.host || '';
  if (els.fxPort) els.fxPort.value = String(session.sshPort || 22);
  if (els.fxUser) els.fxUser.value = session.username || '';
  if (els.fxPassword) els.fxPassword.value = '';
  if (els.fxKeyFile) els.fxKeyFile.value = '';
  state.fileTransferSshSessionId = session.sessionId || '';
  state.fileTransfer.mode = 'ssh';
  if (changed) resetFxTargetView();
  updateExplorerCloseButton();
  updateFxConnectionStatus('Using active SSH connection.');
  return true;
}

// Connect/ready notifications only matter when they concern the selected terminal.
function refreshExplorerForSshSession() {
  return syncExplorerWithActiveSession();
}

function hydrateExplorerFromActiveSsh() {
  if (!explorerReadySession()) {
    renderExplorerTree([], explorerIdleMessage());
    return false;
  }
  return true;
}

let explorerBrowseRequestId = 0;

async function explorerBrowse(pathOverride = null) {
  const requestId = ++explorerBrowseRequestId;
  const ready = explorerReadySession();
  if (!ready) {
    renderExplorerTree([], explorerIdleMessage());
    return;
  }
  if (state.explorer.boundSessionId !== ready.sessionId) {
    const previous = state.explorer.boundSessionId;
    if (previous && els.explorerPath?.value) state.explorer.pathBySession.set(previous, els.explorerPath.value);
    resetExplorerSessionState();
    state.explorer.boundSessionId = ready.sessionId;
    updateExplorerCloseButton();
  }
  if (state.fileTransfer.mode !== 'manual' && state.fileTransferSshSessionId !== ready.sessionId) {
    hydrateFileTransferFromSession(ready);
  }
  const pathValue = String(pathOverride ?? (els.explorerPath?.value || '.')).trim() || '.';
  if (els.explorerPath) els.explorerPath.value = pathValue;
  const mirrorFx = state.fileTransfer.mode === 'ssh' && state.fileTransferSshSessionId === ready.sessionId;
  const fxRequestId = mirrorFx ? ++state.fileTransfer.browseId : 0;
  if (mirrorFx) {
    state.fileTransfer.listedPath = '';
    if (els.fxCurrentPath) els.fxCurrentPath.value = pathValue;
    if (els.fxListPath) els.fxListPath.value = pathValue;
    renderFxTree([], 'Loading...');
  }
  renderExplorerTree([], 'Loading...');
  try {
    const { body } = explorerBuildBody({ checkOperation: false });
    body.path = pathValue;
    const result = await requestJsonWithTimeout('/api/sftp/list', { method: 'POST', body }, 22000);
    if (requestId !== explorerBrowseRequestId) return;
    if (!Array.isArray(result.entries)) throw new Error('The server returned an invalid directory listing.');
    if (els.explorerPath) els.explorerPath.value = result.path || body.path;
    resetExplorerTree(result.entries);
    renderExplorerTree(null, '');
    if (mirrorFx && fxRequestId === state.fileTransfer.browseId
      && state.fileTransfer.mode === 'ssh' && state.fileTransferSshSessionId === ready.sessionId) {
      if (els.fxCurrentPath) els.fxCurrentPath.value = result.path || body.path;
      if (els.fxListPath) els.fxListPath.value = result.path || body.path;
      state.fileTransfer.listedPath = result.path || body.path;
      renderFxTree(result.entries, '');
      showFxOutput(els.fxListOutput, formatFxListing(result.entries));
      suggestFxUploadPath();
    }
  } catch (err) {
    if (requestId !== explorerBrowseRequestId) return;
    renderExplorerTree([], explorerErrorMessage(err));
    if (mirrorFx && fxRequestId === state.fileTransfer.browseId) {
      renderFxTree([], explorerErrorMessage(err));
    }
  }
}

function explorerErrorMessage(err) {
  const message = String(err?.message || err || '');
  if (/timed out|timeout/i.test(message)) {
    return 'SFTP browse timed out. Check password/key, network, and SFTP service.';
  }
  if (/permission denied|authentication|password|publickey|batchmode/i.test(message)) {
    return 'SFTP authentication failed. Reconnect the SSH session, or set the credentials in File Transfer.';
  }
  return `Error: ${message}`;
}

async function requestJsonWithTimeout(pathname, options = {}, timeoutMs = 20000) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const response = await fetch(`${apiBaseUrl}${pathname}`, {
      method: options.method || 'GET',
      headers: authHeaders({
        'content-type': 'application/json',
        'x-probex-client': 'desktop-renderer',
      }),
      body: options.body ? JSON.stringify(options.body) : undefined,
      signal: controller.signal,
    });
    const payload = await response.json();
    if (!response.ok || payload.error) {
      throw new Error(payload.error?.message || `HTTP ${response.status}`);
    }
    return payload;
  } catch (error) {
    if (error && error.name === 'AbortError') {
      throw new Error(options.timeoutMessage || 'SFTP browse timed out. Check password/key, network, and SFTP service.');
    }
    throw error;
  } finally {
    clearTimeout(timer);
  }
}

function explorerBrowseParent() {
  const current = (els.explorerPath?.value || '.').trim() || '.';
  void explorerBrowse(parentRemotePath(current));
}

async function followTerminalFolder() {
  const enabled = !state.explorer.followTerminal;
  state.explorer.followTerminal = enabled;
  state.explorer.followGeneration++;
  const generation = state.explorer.followGeneration;
  els.explorerFollowTerminal?.classList.toggle('is-active', enabled);
  els.explorerFollowTerminal?.setAttribute('aria-pressed', String(enabled));
  els.explorerFollowTerminal?.setAttribute('title', enabled
    ? 'Following terminal folder — click to stop before browsing other folders'
    : 'Follow terminal folder (toggle automatic tracking)');
  if (state.explorer.followTimer !== null) clearInterval(state.explorer.followTimer);
  state.explorer.followTimer = null;
  if (!enabled) return;
  await syncTerminalFolder();
  if (state.explorer.followTerminal && state.explorer.followGeneration === generation) {
    state.explorer.followTimer = setInterval(() => void syncTerminalFolder(), 1500);
  }
}

async function syncTerminalFolder() {
  const follow = state.explorer;
  if (!follow.followTerminal || follow.followPending) return;
  const active = getActiveSessionInfo();
  if (!active || active.type !== 'ssh' || active.state !== 'connected') return;
  const generation = follow.followGeneration;
  follow.followPending = true;
  try {
    const result = await requestJson('/api/ssh/cwd', {
      method: 'POST',
      body: { sshSessionId: active.sessionId },
    });
    if (!follow.followTerminal || generation !== follow.followGeneration || state.sessionId !== active.sessionId) return;
    const cwd = result.cwd;
    if (typeof cwd !== 'string' || !cwd.startsWith('/')) throw new Error('SSH returned an invalid terminal directory.');
    if (state.explorer.boundSessionId === active.sessionId && els.explorerPath?.value === cwd) return;
    await explorerBrowse(cwd);
  } catch (err) {
    if (follow.followTerminal && generation === follow.followGeneration && state.sessionId === active.sessionId) {
      renderExplorerTree([], 'Failed to query terminal CWD: ' + (err.message || String(err)));
      void followTerminalFolder();
    }
  } finally {
    follow.followPending = false;
  }
}

function renderExplorerTree(entries, message) {
  if (!els.explorerTree) return;
  if (Array.isArray(entries)) {
    resetExplorerTree(entries);
  }
  // Rebuilt on every pass, including the ones that keep the cached listings:
  // the row order arrow keys and shift-ranges walk is what is on screen now,
  // and appending to a list left over from the previous pass would count rows
  // twice.
  state.explorer.flat = [];
  state.explorer.index = new Map();
  const items = state.explorer.roots;
  if (message) {
    els.explorerTree.innerHTML = `<div class="explorer-empty">${escapeHtml(message)}</div>`;
    setExplorerStatus('');
    return;
  }
  if (!items.length) {
    els.explorerTree.innerHTML = '<div class="explorer-empty">No files in this directory.</div>';
    setExplorerStatus('');
    return;
  }
  els.explorerTree.innerHTML = '';
  appendExplorerRows(items, 0);
  // A folder springing open mid-drag redraws the rows; the drop region has
  // to be painted onto the new ones.
  if (state.explorer.dropTarget || state.explorer.dragging) applyExplorerDropHighlight();
  if (!state.explorer.dragHint) renderExplorerSelectionStatus();
}

function renderMaterialFileIcon(entry, options = {}) {
  const icon = getMaterialFileIcon(entry, options);
  const color = MATERIAL_FILE_ICON_COLORS[icon.type] || MATERIAL_FILE_ICON_COLORS.file;
  const title = icon.label ? `<title>${escapeHtml(icon.label)}</title>` : '';
  const glyph = icon.glyph ? `<span class="material-file-icon-glyph">${escapeHtml(icon.glyph)}</span>` : '';
  return `
    <span class="material-file-icon material-file-icon-${escapeHtml(icon.type)}" style="--file-icon-color: ${escapeHtml(color)}" aria-hidden="true">
      <svg viewBox="0 0 24 24" focusable="false">
        ${title}
        ${icon.isFolder
          ? `<path class="material-folder-back" d="M2.5 6.6c0-1 .8-1.8 1.8-1.8h5.1c.6 0 1.1.3 1.5.8l1 1.2h7.8c1 0 1.8.8 1.8 1.8v1.1h-19V6.6Z"/>
             <path class="material-folder-front" d="M2.4 9.2c.1-.9.9-1.6 1.8-1.6h15.6c1.1 0 1.9.9 1.7 2l-1.1 7.8c-.1.9-.9 1.6-1.8 1.6H3.1c-1.1 0-1.9-.9-1.7-2l1-7.8Z"/>`
          : `<path class="material-file-page" d="M5.5 2.8h8.4l4.6 4.6v13.8h-13V2.8Z"/>
             <path class="material-file-fold" d="M13.8 2.8v4.7h4.7"/>`
        }
      </svg>
      ${glyph}
    </span>
  `;
}

function getMaterialFileIcon(entry, options = {}) {
  if (entry?.isDir) {
    return {
      type: options.expanded ? 'folderOpen' : 'folder',
      label: options.expanded ? 'Open folder' : 'Folder',
      isFolder: true,
      glyph: options.expanded ? '' : '',
    };
  }
  const name = baseRemoteName(String(entry?.path || '')).toLowerCase();
  const namedType = MATERIAL_FILE_ICON_NAMES.get(name);
  const ext = fileExtension(name);
  const type = namedType || MATERIAL_FILE_ICON_EXTENSIONS.get(ext) || 'file';
  const glyphMap = {
    js: 'JS',
    ts: 'TS',
    json: '{}',
    html: '<>',
    css: '#',
    python: 'Py',
    shell: '$',
    config: '*',
    markdown: 'M',
    image: '',
    archive: '',
    binary: '',
    database: '',
    lock: '',
    code: '</>',
    file: '',
  };
  return {
    type,
    label: `${type} file`,
    isFolder: false,
    glyph: glyphMap[type] || '',
  };
}

function fileExtension(name) {
  const value = String(name || '');
  if (!value || value === '.' || value === '..') return '';
  const idx = value.lastIndexOf('.');
  if (idx <= 0 || idx === value.length - 1) return '';
  return value.slice(idx + 1);
}

function resetExplorerTree(entries) {
  state.explorer.roots = Array.isArray(entries) ? entries : [];
  state.explorer.children = new Map();
  state.explorer.expanded = new Set();
  state.explorer.loading = new Set();
  state.explorer.errors = new Map();
  // The selection is left alone on purpose: a re-list of the same folder must
  // not drop it. Batch actions read the index, so a row that is gone (or
  // folded away) simply isn't in the next action's list.
}

function appendExplorerRows(items, depth) {
  items.forEach((entry) => {
    const remotePath = String(entry.path || '');
    const isExpanded = state.explorer.expanded.has(remotePath);
    const isLoading = state.explorer.loading.has(remotePath);
    const isSelected = state.explorer.selectedPaths.has(remotePath);
    const row = document.createElement('button');
    row.type = 'button';
    row.className = 'explorer-row' + (entry.isDir ? ' is-dir' : ' is-file') + (isSelected ? ' is-selected' : '');
    row.style.setProperty('--depth', String(depth));
    row.dataset.path = remotePath;
    row.draggable = true;
    row.setAttribute('role', 'treeitem');
    row.setAttribute('aria-selected', isSelected ? 'true' : 'false');
    row.innerHTML = `
      <span class="explorer-twist">${entry.isDir ? (isLoading ? '…' : iconMarkup(isExpanded ? 'chevron-down' : 'chevron-right')) : ''}</span>
      <span class="explorer-icon">${renderMaterialFileIcon(entry, { expanded: isExpanded })}</span>
      <span class="explorer-name">${escapeHtml(baseRemoteName(remotePath))}</span>
      <span class="explorer-meta">${escapeHtml(formatFxMeta(entry))}</span>
    `;
    state.explorer.index.set(remotePath, entry);
    state.explorer.flat.push(remotePath);
    row.addEventListener('click', (event) => {
      const additive = event.ctrlKey || event.metaKey;
      const range = event.shiftKey;
      selectExplorerRows(entry, { additive, range });
      // Ctrl/Shift-click is a selection gesture, not a navigation one.
      if (!additive && !range && entry.isDir) void toggleExplorerDir(entry);
    });
    row.addEventListener('dblclick', () => {
      if (entry.isDir) {
        void explorerBrowse(remotePath);
      } else {
        void openFileInEditor(remotePath);
      }
    });
    row.addEventListener('contextmenu', (event) => {
      event.preventDefault();
      event.stopPropagation();
      showFileContextMenu(event.clientX, event.clientY, entry);
    });
    // Drop targeting lives on the tree (bindExplorerDropZone), so a file row
    // or a folder's empty filler is as good an aim as the folder row itself.
    row.addEventListener('dragstart', (event) => explorerDragStart(event, entry));
    row.addEventListener('dragend', clearExplorerDropTargets);
    els.explorerTree.appendChild(row);
    if (entry.isDir && isExpanded) {
      const error = state.explorer.errors?.get(remotePath);
      if (error) {
        const errorRow = document.createElement('div');
        errorRow.className = 'explorer-empty explorer-child-empty';
        errorRow.style.setProperty('--depth', String(depth + 1));
        errorRow.dataset.dropDir = remotePath;
        errorRow.textContent = error;
        els.explorerTree.appendChild(errorRow);
        return;
      }
      const children = state.explorer.children.get(remotePath) || [];
      if (children.length) {
        appendExplorerRows(children, depth + 1);
      } else if (!isLoading) {
        const empty = document.createElement('div');
        empty.className = 'explorer-empty explorer-child-empty';
        empty.style.setProperty('--depth', String(depth + 1));
        empty.dataset.dropDir = remotePath;
        empty.textContent = 'No files in this directory.';
        els.explorerTree.appendChild(empty);
      }
    }
  });
}

async function toggleExplorerDir(entry) {
  const remotePath = String(entry.path || '');
  if (!remotePath || !entry.isDir) return;
  if (state.explorer.expanded.has(remotePath)) {
    state.explorer.expanded.delete(remotePath);
    // Rows under a folded folder are off screen; the selection goes with them.
    pruneExplorerSelectionBelow(remotePath);
    renderExplorerTree(null, '');
    return;
  }
  state.explorer.expanded.add(remotePath);
  if (state.explorer.children.has(remotePath)) {
    renderExplorerTree(null, '');
    return;
  }
  state.explorer.loading.add(remotePath);
  renderExplorerTree(null, '');
  const generation = state.explorer.sessionGeneration;
  try {
    const { body } = explorerBuildBody();
    body.path = remotePath;
    const result = await requestJsonWithTimeout('/api/sftp/list', { method: 'POST', body }, 22000);
    if (generation !== state.explorer.sessionGeneration) return;
    state.explorer.errors?.delete(remotePath);
    state.explorer.children.set(remotePath, result.entries || []);
  } catch (err) {
    if (generation !== state.explorer.sessionGeneration) return;
    state.explorer.errors?.set(remotePath, explorerErrorMessage(err));
    state.explorer.children.delete(remotePath);
  } finally {
    if (generation === state.explorer.sessionGeneration) {
      state.explorer.loading.delete(remotePath);
      renderExplorerTree(null, '');
    }
  }
}

function selectExplorerEntry(entry) {
  const remotePath = String(entry.path || '');
  if (!remotePath) return;
  state.explorer.selectedPath = remotePath;
  if (entry.isDir) {
    if (els.explorerPath) els.explorerPath.value = remotePath;
    return;
  }
  if (state.fileTransfer.mode !== 'ssh' || state.fileTransferSshSessionId !== explorerReadySession()?.sessionId) return;
  if (els.fxDownloadRemote) els.fxDownloadRemote.value = remotePath;
  if (els.fxDeleteRemote) els.fxDeleteRemote.value = remotePath;
}

// ═══════════════════════════════════════════════════════════════
//  Explorer: selection, context menu, file operations
// ═══════════════════════════════════════════════════════════════

// Per-file cap on the local copies kept ready for a drag out to the desktop:
// the copy is fetched on selection, so a huge file would be both slow and a
// surprise. Above the cap (or 0 = off) the Download… item is the way out.
// Declared before the clamps near the top, which read it at boot.
const EXPLORER_DRAG_STAGE_DEFAULT_MB = 16;

function explorerDragStageBytes() {
  const profile = state.profile?.settings || {};
  const mb = profile.explorerDragStageMb === undefined || profile.explorerDragStageMb === null
    ? EXPLORER_DRAG_STAGE_DEFAULT_MB
    : Number(profile.explorerDragStageMb);
  if (!Number.isFinite(mb) || mb <= 0) return 0;
  return Math.floor(mb * 1024 * 1024);
}

function explorerCurrentDir() {
  return (els.explorerPath?.value || '.').trim() || '.';
}

// The folder a keyboard or toolbar action lands in, as in VS Code: the
// focused folder, the folder holding the focused file, else the browsed one.
function explorerFocusDir() {
  const entry = explorerEntry(state.explorer.selectedPath);
  if (!entry || !state.explorer.selectedPaths.has(String(entry.path))) return explorerCurrentDir();
  if (entry.isDir) return String(entry.path);
  const parent = parentRemotePath(String(entry.path));
  return explorerEntry(parent)?.isDir ? parent : explorerCurrentDir();
}

function explorerCollapseAll() {
  if (!state.explorer.expanded.size) return;
  state.explorer.expanded.forEach((pathValue) => pruneExplorerSelectionBelow(pathValue));
  state.explorer.expanded.clear();
  renderExplorerTree(null, '');
}

// Type-to-navigate: printable keys typed in quick succession build a prefix,
// and focus moves to the next row whose name starts with it.
function explorerTypeAhead(key) {
  const now = Date.now();
  const ahead = state.explorer.typeAhead;
  const fresh = now - ahead.at > 900 || [...ahead.text].every((ch) => ch === key);
  const text = fresh ? key : ahead.text + key;
  state.explorer.typeAhead = { text, at: now };
  const flat = state.explorer.flat;
  if (!flat.length) return;
  const needle = text.toLowerCase();
  const start = Math.max(0, flat.indexOf(state.explorer.selectedPath));
  // A repeated single letter cycles through matches; a longer prefix keeps
  // the current row if it still matches.
  const offset = text.length === 1 ? 1 : 0;
  for (let step = 0; step < flat.length; step += 1) {
    const pathValue = flat[(start + offset + step) % flat.length];
    if (baseRemoteName(pathValue).toLowerCase().startsWith(needle)) {
      explorerFocusRow(pathValue);
      return;
    }
  }
}

function explorerFocusRow(pathValue, extend = false) {
  const entry = explorerEntry(pathValue);
  if (!entry) return;
  selectExplorerRows(entry, extend ? { range: true } : {});
  els.explorerTree?.querySelector(`.explorer-row[data-path="${cssEscapeAttribute(pathValue)}"]`)
    ?.scrollIntoView({ block: 'nearest' });
}

function explorerEntry(pathValue) {
  return state.explorer.index.get(String(pathValue || '')) || null;
}

function explorerSelectedEntries() {
  const out = [];
  state.explorer.selectedPaths.forEach((pathValue) => {
    const entry = state.explorer.index.get(pathValue);
    if (entry) out.push(entry);
  });
  // Selection follows draw order, so a batch lists the way the tree reads.
  const order = new Map(state.explorer.flat.map((pathValue, index) => [pathValue, index]));
  out.sort((a, b) => (order.get(a.path) ?? 0) - (order.get(b.path) ?? 0));
  return out;
}

// The selection an action on `entry` should apply to: the whole selection when
// the row is part of it, otherwise just that row.
function explorerSelectionFor(entry) {
  const pathValue = String(entry?.path || '');
  if (pathValue && state.explorer.selectedPaths.has(pathValue)) {
    const selected = explorerSelectedEntries();
    if (selected.length) return selected;
  }
  return pathValue ? [entry] : [];
}

function setExplorerStatus(text, tone = '') {
  const el = els.explorerStatus;
  if (!el) return;
  el.classList.remove('is-busy', 'is-ok', 'is-error');
  if (tone) el.classList.add(`is-${tone}`);
  el.textContent = text || '';
}

function renderExplorerSelectionStatus() {
  const total = state.explorer.flat.length;
  const count = state.explorer.selectedPaths.size;
  if (count > 1) {
    setExplorerStatus(`${count} of ${total} selected · Ctrl+C/Ctrl+X to clipboard, Delete to remove`);
    return;
  }
  if (count === 1) {
    const entry = explorerSelectedEntries()[0];
    if (entry) {
      const staged = state.explorer.dragStage.get(String(entry.path || ''));
      setExplorerStatus(staged ? `${baseRemoteName(entry.path)} · ready to drag out` : baseRemoteName(entry.path));
      return;
    }
  }
  const clip = state.explorer.clipboard;
  if (clip?.paths?.length) {
    setExplorerStatus(`${clip.paths.length} in clipboard (${clip.mode})`, 'ok');
    return;
  }
  // With no button row, the menu is the only way to upload, download or create
  // anything, so the idle status line is where the gesture gets named.
  setExplorerStatus(total ? `${total} items · right-click for actions` : 'Right-click the tree for actions');
}

// ── Selection ─────────────────────────────────────────────────────────

function applyExplorerSelection() {
  if (!els.explorerTree) return;
  els.explorerTree.querySelectorAll('.explorer-row').forEach((row) => {
    const selected = state.explorer.selectedPaths.has(row.dataset.path || '');
    row.classList.toggle('is-selected', selected);
    row.setAttribute('aria-selected', selected ? 'true' : 'false');
  });
  renderExplorerSelectionStatus();
}

function selectExplorerRows(entry, options = {}) {
  const pathValue = String(entry?.path || '');
  if (!pathValue) return;
  const selected = state.explorer.selectedPaths;
  if (options.range && state.explorer.anchorPath) {
    const from = state.explorer.flat.indexOf(state.explorer.anchorPath);
    const to = state.explorer.flat.indexOf(pathValue);
    if (from >= 0 && to >= 0) {
      selected.clear();
      const [lo, hi] = from <= to ? [from, to] : [to, from];
      for (let index = lo; index <= hi; index += 1) selected.add(state.explorer.flat[index]);
      applyExplorerSelection();
      selectExplorerEntry(entry);
      scheduleExplorerDragStaging(explorerSelectedEntries());
      return;
    }
  }
  if (options.additive) {
    if (selected.has(pathValue)) selected.delete(pathValue);
    else selected.add(pathValue);
  } else {
    selected.clear();
    selected.add(pathValue);
  }
  state.explorer.anchorPath = pathValue;
  applyExplorerSelection();
  selectExplorerEntry(entry);
  scheduleExplorerDragStaging(explorerSelectedEntries());
}

function clearExplorerSelection() {
  state.explorer.selectedPaths.clear();
  state.explorer.anchorPath = '';
  applyExplorerSelection();
}

// Collapsing or deleting a directory takes its rows off screen; keeping them
// selected would leave later batch actions pointed at rows nobody can see.
function pruneExplorerSelectionBelow(prefix) {
  const pathValue = String(prefix || '');
  if (!pathValue) return;
  state.explorer.selectedPaths.forEach((selected) => {
    if (selected === pathValue || selected.startsWith(`${pathValue}/`)) {
      state.explorer.selectedPaths.delete(selected);
    }
  });
  if (state.explorer.anchorPath === pathValue || state.explorer.anchorPath.startsWith(`${pathValue}/`)) {
    state.explorer.anchorPath = '';
  }
}

function moveExplorerSelection(delta, extend) {
  const flat = state.explorer.flat;
  if (!flat.length) return;
  const current = state.explorer.selectedPath;
  let index = flat.indexOf(current);
  if (index < 0) index = delta > 0 ? -1 : flat.length;
  const next = Math.min(flat.length - 1, Math.max(0, index + delta));
  const entry = explorerEntry(flat[next]);
  if (!entry) return;
  if (extend) selectExplorerRows(entry, { range: true });
  else selectExplorerRows(entry, {});
  const row = els.explorerTree?.querySelector(`.explorer-row[data-path="${cssEscapeAttribute(flat[next])}"]`);
  row?.scrollIntoView({ block: 'nearest' });
}

function explorerSelectAll() {
  state.explorer.selectedPaths = new Set(state.explorer.flat);
  if (!state.explorer.anchorPath && state.explorer.flat.length) {
    state.explorer.anchorPath = state.explorer.flat[0];
  }
  applyExplorerSelection();
  scheduleExplorerDragStaging(explorerSelectedEntries());
}

function cssEscapeAttribute(value) {
  return String(value || '').replace(/["\\]/g, '\\$&');
}

// ── Input modal (Electron renderers have no window.prompt) ────────────

let explorerInputResolve = null;
let explorerInputValidate = null;

function promptExplorerInput(options = {}) {
  return new Promise((resolve) => {
    const modal = els.explorerInputModal;
    const field = els.explorerInputField;
    if (!modal || !field) { resolve(null); return; }
    // A second prompt while one is open supersedes it rather than stacking.
    if (explorerInputResolve) {
      const pending = explorerInputResolve;
      explorerInputResolve = null;
      pending(null);
    }
    explorerInputResolve = resolve;
    explorerInputValidate = typeof options.validate === 'function' ? options.validate : explorerNameError;
    if (els.explorerInputLabel) els.explorerInputLabel.textContent = options.label || 'Explorer';
    if (els.explorerInputTitle) els.explorerInputTitle.textContent = options.title || '';
    if (els.explorerInputConfirm) els.explorerInputConfirm.textContent = options.confirmLabel || 'OK';
    if (els.explorerInputError) els.explorerInputError.textContent = options.note || '';
    field.value = options.value || '';
    field.placeholder = options.placeholder || '';
    modal.classList.remove('hidden');
    field.focus();
    field.select();
  });
}

function closeExplorerInput(value) {
  els.explorerInputModal?.classList.add('hidden');
  const resolve = explorerInputResolve;
  explorerInputResolve = null;
  if (resolve) resolve(value);
}

function setExplorerInputError(text) {
  if (els.explorerInputError) els.explorerInputError.textContent = text || '';
}

// Trailing spaces and path separators are what actually break a remote name;
// everything else the shell and SFTP accept.
function explorerNameError(name) {
  const value = String(name || '').trim();
  if (!value) return 'Name is required.';
  if (value === '.' || value === '..') return 'That name is reserved.';
  if (/[/\\]/.test(value)) return 'Name cannot contain "/" or "\\".';
  if (value.includes('\0')) return 'Name contains an invalid character.';
  return '';
}

function bindExplorerInputModal() {
  const confirm = () => {
    const value = (els.explorerInputField?.value || '').trim();
    const error = (explorerInputValidate || explorerNameError)(value);
    if (error) { setExplorerInputError(error); return; }
    closeExplorerInput(value);
  };
  els.explorerInputConfirm?.addEventListener('click', confirm);
  els.explorerInputCancel?.addEventListener('click', () => closeExplorerInput(null));
  els.explorerInputClose?.addEventListener('click', () => closeExplorerInput(null));
  els.explorerInputModal?.addEventListener('click', (event) => {
    if (event.target === els.explorerInputModal) closeExplorerInput(null);
  });
  els.explorerInputField?.addEventListener('keydown', (event) => {
    event.stopPropagation();
    if (event.key === 'Enter') { event.preventDefault(); confirm(); }
    if (event.key === 'Escape') { event.preventDefault(); closeExplorerInput(null); }
  });
}

// ── Status, progress and the shared operation runner ─────────────────

function explorerProgress(done, total, verb, name) {
  setExplorerStatus(`${verb} ${done}/${total}${name ? ` · ${name}` : ''}`, 'busy');
}

// One file operation at a time: the CLI runs a fresh process per entry, and
// two batches racing over the same directory would interleave their listings.
async function explorerRun(label, task, target = captureExplorerSession()) {
  if (state.explorer.busy) {
    setExplorerStatus('Another file operation is still running…', 'error');
    return false;
  }
  if (!ensureExplorerSession(target)) return false;
  state.explorer.busy = true;
  state.explorer.operationSessionId = target.id;
  state.explorer.operationGeneration = target.generation;
  setExplorerStatus(label, 'busy');
  try {
    await task();
    if (!ensureExplorerSession(target)) return false;
    return true;
  } catch (error) {
    setExplorerStatus(String(error?.message || error), 'error');
    showEditorToast(`Explorer: ${String(error?.message || error)}`, 'error');
    return false;
  } finally {
    state.explorer.busy = false;
    state.explorer.operationSessionId = '';
    state.explorer.operationGeneration = 0;
  }
}

async function explorerList(dirPath) {
  const { body } = explorerBuildBody();
  body.path = dirPath;
  const result = await requestJsonWithTimeout('/api/sftp/list', { method: 'POST', body }, 22000);
  return result;
}

async function explorerSftp(pathname, body, timeoutMs = 60000) {
  const { body: target } = explorerBuildBody();
  if (body.sshSessionId !== target.sshSessionId) {
    throw new Error('The active SSH session changed during the operation. Check the original server before retrying.');
  }
  return requestJsonWithTimeout(`/api/sftp/${pathname}`, { method: 'POST', body }, timeoutMs);
}

// Re-lists the folder on screen without the browse pass: `explorerBrowse`
// resets the tree, which would fold every expanded folder back up after each
// rename or upload.
async function explorerReloadRoots(target) {
  if (!explorerSessionMatches(target)) return;
  const dir = explorerCurrentDir();
  try {
    const result = await explorerList(dir);
    if (!explorerSessionMatches(target)) return;
    state.explorer.roots = result.entries || [];
    state.explorer.errors?.delete(dir);
  } catch (error) {
    if (!explorerSessionMatches(target)) return;
    state.explorer.roots = [];
    state.explorer.errors?.set(dir, explorerErrorMessage(error));
  }
  renderExplorerTree(null, '');
}

// A directory that is on screen keeps its contents; one that was never listed
// has nothing stale to fix.
async function explorerRefreshDirs(dirPaths, target) {
  const wanted = new Set((dirPaths || []).filter(Boolean).map(String));
  for (const dir of wanted) {
    if (!explorerSessionMatches(target)) return;
    if (dir === explorerCurrentDir()) {
      await explorerReloadRoots(target);
      continue;
    }
    if (!state.explorer.children.has(dir)) continue;
    try {
      const result = await explorerList(dir);
      if (!explorerSessionMatches(target)) return;
      state.explorer.children.set(dir, result.entries || []);
      state.explorer.errors?.delete(dir);
    } catch (error) {
      if (!explorerSessionMatches(target)) return;
      state.explorer.errors?.set(dir, explorerErrorMessage(error));
      state.explorer.children.delete(dir);
    }
  }
  if (explorerSessionMatches(target)) renderExplorerTree(null, '');
}

async function explorerRefreshAfter(paths, target = captureExplorerSession()) {
  if (!explorerSessionMatches(target)) return;
  const dirs = new Set([explorerCurrentDir()]);
  (paths || []).forEach((pathValue) => {
    const entry = explorerEntry(pathValue);
    dirs.add(entry?.isDir ? String(entry.path) : parentRemotePath(pathValue));
  });
  await explorerRefreshDirs([...dirs], target);
}

// Cached listings under a path that no longer exists (or moved) would render
// rows for entries the server no longer has.
function explorerForgetSubtree(prefix) {
  const pathValue = String(prefix || '');
  if (!pathValue) return;
  const under = (key) => key === pathValue || key.startsWith(`${pathValue}/`);
  [...state.explorer.children.keys()].forEach((key) => { if (under(key)) state.explorer.children.delete(key); });
  [...state.explorer.expanded].forEach((key) => { if (under(key)) state.explorer.expanded.delete(key); });
  [...(state.explorer.errors?.keys() || [])].forEach((key) => { if (under(key)) state.explorer.errors.delete(key); });
  pruneExplorerSelectionBelow(pathValue);
}

// Names already present in a directory, for the overwrite prompts below.
async function explorerNamesIn(dirPath) {
  try {
    const result = await explorerList(dirPath);
    return new Set((result.entries || []).map((entry) => baseRemoteName(String(entry.path || ''))));
  } catch {
    // An unreadable directory is not a reason to block; the operation itself
    // will report whatever the server says.
    return new Set();
  }
}

async function confirmExplorerOverwrite(dirPath, names) {
  const existing = await explorerNamesIn(dirPath);
  const clashes = [...new Set(names)].filter((name) => existing.has(name));
  if (!clashes.length) return true;
  const shown = clashes.slice(0, 4).join(', ');
  const rest = clashes.length > 4 ? ` and ${clashes.length - 4} more` : '';
  return window.confirm(`${dirPath} already contains ${shown}${rest}. Replace?`);
}

// ── Operations ────────────────────────────────────────────────────────

function joinLocalPath(dir, name) {
  const base = String(dir || '').replace(/[\\/]+$/, '');
  const sep = base.includes('\\') && !base.includes('/') ? '\\' : '/';
  return `${base}${sep}${name}`;
}

async function explorerUploadPaths(localPaths, remoteDir, recursive, target = captureExplorerSession()) {
  if (!ensureExplorerSession(target)) return false;
  const targets = localPaths.map((localPath) => ({
    localPath,
    name: baseLocalName(localPath),
  }));
  const confirmed = await confirmExplorerOverwrite(remoteDir, targets.map((t) => t.name));
  if (!ensureExplorerSession(target) || !confirmed) return false;
  const ok = await explorerRun(`Uploading ${targets.length} item(s) to ${remoteDir}…`, async () => {
    for (let index = 0; index < targets.length; index += 1) {
      const target = targets[index];
      explorerProgress(index + 1, targets.length, 'Uploading', target.name);
      await explorerSftp('upload', {
        ...explorerBuildBody().body,
        localPath: target.localPath,
        remotePath: joinRemotePath(remoteDir, target.name),
        recursive,
      }, 15 * 60 * 1000);
    }
  }, target);
  if (ok) {
    showEditorToast(`Uploaded ${targets.length} item(s) to ${remoteDir}.`, 'success');
    await explorerRefreshAfter([remoteDir], target);
    if (explorerSessionMatches(target)) renderExplorerSelectionStatus();
  }
  return ok;
}

async function explorerUploadDialog(remoteDir, kind) {
  if (!window.probexDesktop?.showOpenDialog) return;
  const target = captureExplorerSession();
  if (!ensureExplorerSession(target)) return;
  const isDir = kind === 'dir';
  const result = await window.probexDesktop.showOpenDialog({
    title: isDir ? 'Choose Folder to Upload' : 'Choose Files to Upload',
    properties: isDir ? ['openDirectory', 'multiSelections'] : ['openFile', 'multiSelections'],
    filters: [{ name: 'All Files', extensions: ['*'] }],
  });
  const paths = result?.filePaths || [];
  if (!paths.length) return;
  if (!ensureExplorerSession(target)) return;
  await explorerUploadPaths(paths, remoteDir || explorerCurrentDir(), isDir, target);
}

async function explorerStatLocalPaths(paths) {
  if (!window.probexDesktop?.statPaths) return [];
  try {
    return await checkLocalPaths(paths);
  } catch (error) {
    const message = String(error?.message || error);
    setExplorerStatus(message, 'error');
    showEditorToast(message, 'error');
    return null;
  }
}

// Download: a single file gets a Save dialog (its name is the user's to
// choose), anything else lands inside a chosen folder.
async function explorerDownloadEntries(entries) {
  const items = (entries || []).filter(Boolean);
  if (!items.length) { setExplorerStatus('Select a file or folder first.', 'error'); return; }
  const target = captureExplorerSession();
  if (!ensureExplorerSession(target)) return;
  const singleFile = items.length === 1 && !items[0].isDir;
  let destFile = '';
  let destDir = '';
  if (singleFile) {
    const result = await window.probexDesktop.showSaveDialog({
      title: 'Save Downloaded File',
      defaultPath: baseRemoteName(items[0].path) || 'download.bin',
      filters: [{ name: 'All Files', extensions: ['*'] }],
    });
    destFile = result?.filePath || '';
    if (!destFile) return;
  } else {
    const result = await window.probexDesktop.showOpenDialog({
      title: 'Choose Download Folder',
      properties: ['openDirectory', 'createDirectory'],
    });
    destDir = result?.filePaths?.[0] || '';
    if (!destDir) return;
  }
  if (!ensureExplorerSession(target)) return;
  const used = new Set();
  const localPaths = items.map((entry) => {
    if (singleFile) return destFile;
    const name = baseRemoteName(entry.path) || 'download';
    // Two remote entries can share a basename; keep both instead of one
    // silently replacing the other.
    let candidate = joinLocalPath(destDir, name);
    for (let suffix = 2; used.has(candidate); suffix += 1) {
      candidate = joinLocalPath(destDir, `${suffix}-${name}`);
    }
    used.add(candidate);
    return candidate;
  });
  if (!singleFile && window.probexDesktop?.statPaths) {
    const stats = await explorerStatLocalPaths(localPaths);
    if (!stats) return;
    if (!ensureExplorerSession(target)) return;
    const clashes = stats.filter((stat) => stat.exists).map((stat) => baseLocalName(stat.path));
    if (clashes.length) {
      const shown = clashes.slice(0, 4).join(', ');
      const rest = clashes.length > 4 ? ` and ${clashes.length - 4} more` : '';
      if (!window.confirm(`${destDir} already contains ${shown}${rest}. Replace?`)) return;
    }
  }
  const ok = await explorerRun(`Downloading ${items.length} item(s)…`, async () => {
    for (let index = 0; index < items.length; index += 1) {
      const entry = items[index];
      explorerProgress(index + 1, items.length, 'Downloading', baseRemoteName(entry.path));
      await explorerSftp('download', {
        ...explorerBuildBody().body,
        remotePath: String(entry.path),
        localPath: localPaths[index],
        recursive: Boolean(entry.isDir),
      }, 30 * 60 * 1000);
    }
  }, target);
  if (ok) {
    showEditorToast(`Downloaded ${items.length} item(s)${singleFile ? ` to ${destFile}` : ` to ${destDir}`}.`, 'success');
    renderExplorerSelectionStatus();
  }
}

async function explorerDeleteEntries(entries) {
  const items = (entries || []).filter(Boolean);
  if (!items.length) return;
  const target = captureExplorerSession();
  if (!ensureExplorerSession(target)) return;
  const hasDir = items.some((entry) => entry.isDir);
  const label = items.length === 1 ? baseRemoteName(items[0].path) : `${items.length} items`;
  const extra = hasDir ? ' Folders are removed with everything inside them.' : '';
  if (!window.confirm(`Delete ${label}?${extra}`)) return;
  const ok = await explorerRun(`Deleting ${items.length} item(s)…`, async () => {
    for (let index = 0; index < items.length; index += 1) {
      const entry = items[index];
      explorerProgress(index + 1, items.length, 'Deleting', baseRemoteName(entry.path));
      await explorerSftp('delete', {
        ...explorerBuildBody().body,
        remotePath: String(entry.path),
        recursive: Boolean(entry.isDir),
      }, 15 * 60 * 1000);
    }
  }, target);
  if (!ok) return;
  items.forEach((entry) => {
    state.explorer.dragStage.delete(String(entry.path));
    explorerForgetSubtree(String(entry.path));
  });
  showEditorToast(`Deleted ${items.length} item(s).`, 'success');
  await explorerRefreshAfter(items.map((entry) => String(entry.path)), target);
  if (explorerSessionMatches(target)) renderExplorerSelectionStatus();
}

async function explorerCreateEntry(dirPath, kind) {
  const target = captureExplorerSession();
  if (!ensureExplorerSession(target)) return;
  const isDir = kind === 'dir';
  const targetDir = dirPath || explorerCurrentDir();
  const name = await promptExplorerInput({
    label: isDir ? 'New Folder' : 'New File',
    title: targetDir,
    confirmLabel: isDir ? 'Create' : 'Create',
    placeholder: isDir ? 'folder-name' : 'file-name.txt',
  });
  if (!name) return;
  if (!ensureExplorerSession(target)) return;
  const remotePath = joinRemotePath(targetDir, name);
  const existing = await explorerNamesIn(targetDir);
  if (!ensureExplorerSession(target)) return;
  if (existing.has(name)) {
    setExplorerStatus(`"${name}" already exists in ${targetDir}.`, 'error');
    showEditorToast(`"${name}" already exists.`, 'error');
    return;
  }
  const ok = await explorerRun(`${isDir ? 'Creating folder' : 'Creating file'} ${name}…`, async () => {
    if (isDir) {
      await explorerSftp('mkdir', { ...explorerBuildBody().body, remotePath, parents: false });
      return;
    }
    // A new file is an empty write: SFTP has no create primitive of its own.
    await explorerSftp('write', { ...explorerBuildBody().body, remotePath, content: '' });
  }, target);
  if (!ok) return;
  showEditorToast(`${isDir ? 'Created folder' : 'Created file'} ${name}.`, 'success');
  state.explorer.expanded.add(targetDir);
  await explorerRefreshAfter([remotePath], target);
  if (!explorerSessionMatches(target)) return;
  const created = explorerEntry(remotePath);
  if (created) {
    state.explorer.selectedPaths = new Set([remotePath]);
    state.explorer.anchorPath = remotePath;
    selectExplorerEntry(created);
  }
  renderExplorerSelectionStatus();
}

async function explorerRenameEntry(entry) {
  const remotePath = String(entry?.path || '');
  if (!remotePath) return;
  const target = captureExplorerSession();
  if (!ensureExplorerSession(target)) return;
  const currentName = baseRemoteName(remotePath);
  const name = await promptExplorerInput({
    label: 'Rename',
    title: remotePath,
    value: currentName,
    confirmLabel: 'Rename',
  });
  if (!name || name === currentName) return;
  if (!ensureExplorerSession(target)) return;
  const parent = parentRemotePath(remotePath);
  const newPath = joinRemotePath(parent, name);
  const existing = await explorerNamesIn(parent);
  if (!ensureExplorerSession(target)) return;
  if (existing.has(name)) {
    setExplorerStatus(`"${name}" already exists in ${parent}.`, 'error');
    return;
  }
  const ok = await explorerRun(`Renaming ${currentName}…`, async () => {
    await explorerSftp('rename', { ...explorerBuildBody().body, remotePath, newPath });
  }, target);
  if (!ok) return;
  state.explorer.dragStage.delete(remotePath);
  explorerForgetSubtree(remotePath);
  showEditorToast(`Renamed to ${name}.`, 'success');
  await explorerRefreshAfter([remotePath, newPath], target);
  if (!explorerSessionMatches(target)) return;
  state.explorer.selectedPaths = new Set([newPath]);
  state.explorer.anchorPath = newPath;
  const renamed = explorerEntry(newPath);
  if (renamed) selectExplorerEntry(renamed);
  renderExplorerSelectionStatus();
}

function explorerSetClipboard(mode, entries) {
  const items = (entries || []).filter(Boolean);
  if (!items.length) return;
  state.explorer.clipboard = {
    mode,
    paths: items.map((entry) => String(entry.path)),
    dir: items.length ? parentRemotePath(String(items[0].path)) : explorerCurrentDir(),
  };
  setExplorerStatus(`${items.length} item(s) ${mode === 'cut' ? 'cut' : 'copied'} · Ctrl+V to paste`, 'ok');
}

function explorerClipboardLabel() {
  const clip = state.explorer.clipboard;
  if (clip?.paths?.length) return `Paste ${clip.paths.length} item(s)`;
  if (explorerOsClipboard.length) return `Paste ${explorerOsClipboard.length} file(s) from OS`;
  return 'Paste';
}

// Files copied in the OS file manager are the other half of paste: the in-app
// clipboard holds remote paths, this holds local ones. Read on demand, since
// only the main process can see the clipboard's file list.
let explorerOsClipboard = [];

async function refreshExplorerOsClipboard() {
  if (!window.probexDesktop?.readClipboardFiles) { explorerOsClipboard = []; return []; }
  try {
    const paths = await window.probexDesktop.readClipboardFiles();
    explorerOsClipboard = Array.isArray(paths) ? paths.filter(Boolean) : [];
  } catch {
    explorerOsClipboard = [];
  }
  return explorerOsClipboard;
}

async function explorerPasteInto(targetDir) {
  const target = captureExplorerSession();
  if (!ensureExplorerSession(target)) return;
  const clip = state.explorer.clipboard;
  const dest = targetDir || explorerCurrentDir();
  if (!clip?.paths?.length) {
    // Nothing copied in the explorer: try the files the OS has on its
    // clipboard, which is how a file from the desktop gets in.
    const localPaths = await refreshExplorerOsClipboard();
    if (!ensureExplorerSession(target)) return;
    if (!localPaths.length) { setExplorerStatus('Clipboard is empty.', 'error'); return; }
    const stats = await explorerStatLocalPaths(localPaths);
    if (!stats) return;
    if (!ensureExplorerSession(target)) return;
    const isDir = new Map(stats.map((stat) => [stat.path, Boolean(stat.isDir)]));
    const files = localPaths.filter((pathValue) => !isDir.get(pathValue));
    const dirs = localPaths.filter((pathValue) => isDir.get(pathValue));
    if (files.length && !(await explorerUploadPaths(files, dest, false, target))) return;
    if (dirs.length) await explorerUploadPaths(dirs, dest, true, target);
    return;
  }
  if (clip.mode === 'cut' && clip.dir === dest) {
    setExplorerStatus('Source and destination are the same folder.', 'error');
    return;
  }
  if (clip.mode === 'copy' && clip.dir === dest) {
    setExplorerStatus('Copy needs a different destination folder.', 'error');
    return;
  }
  const moves = clip.paths.map((pathValue) => ({
    from: pathValue,
    // A cut keeps the entry name; a copy that would land on an existing name
    // is the user's call, asked once below.
    to: joinRemotePath(dest, baseRemoteName(pathValue)),
  })).filter((pair) => pair.from !== pair.to);
  if (!moves.length) { setExplorerStatus('Nothing to paste here.', 'error'); return; }
  const names = moves.map((pair) => baseRemoteName(pair.to));
  const confirmed = await confirmExplorerOverwrite(dest, names);
  if (!ensureExplorerSession(target) || !confirmed) return;
  const verb = clip.mode === 'cut' ? 'move' : 'copy';
  const ok = await explorerRun(`${clip.mode === 'cut' ? 'Moving' : 'Copying'} ${moves.length} item(s) to ${dest}…`, async () => {
    for (let index = 0; index < moves.length; index += 1) {
      const pair = moves[index];
      explorerProgress(index + 1, moves.length, clip.mode === 'cut' ? 'Moving' : 'Copying', baseRemoteName(pair.to));
      await explorerSftp(verb, {
        ...explorerBuildBody().body,
        remotePath: pair.from,
        newPath: pair.to,
        recursive: true,
      }, 30 * 60 * 1000);
    }
  }, target);
  if (!ok) return;
  if (clip.mode === 'cut') {
    moves.forEach((pair) => {
      state.explorer.dragStage.delete(pair.from);
      explorerForgetSubtree(pair.from);
    });
    state.explorer.clipboard = null;
  }
  showEditorToast(`${clip.mode === 'cut' ? 'Moved' : 'Copied'} ${moves.length} item(s) to ${dest}.`, 'success');
  state.explorer.selectedPaths = new Set(moves.map((pair) => pair.to));
  await explorerRefreshAfter([dest, ...moves.map((pair) => pair.from)], target);
  if (explorerSessionMatches(target)) renderExplorerSelectionStatus();
}

// ── Context menu ──────────────────────────────────────────────────────

function showFileContextMenu(x, y, entry) {
  const menu = els.fileContextMenu;
  if (!menu) return;
  const target = entry ? explorerEntry(entry.path) || entry : null;
  // Right-clicking outside the selection selects that row first, so the menu
  // always describes what it will act on.
  if (target && !state.explorer.selectedPaths.has(String(target.path || ''))) {
    selectExplorerRows(target, {});
  }
  const selected = target ? explorerSelectionFor(target) : [];
  const many = selected.length > 1;
  const dirTarget = target
    ? (target.isDir ? String(target.path) : parentRemotePath(String(target.path)))
    : explorerCurrentDir();
  const editorList = state.editorPrefs._editorList;
  const editors = Array.isArray(editorList) && editorList.length ? editorList : [];
  const files = selected.filter((item) => !item.isDir);

  const specs = [];
  if (target) {
    specs.push({
      label: many ? `Download ${selected.length} items…` : 'Download…',
      run: () => void explorerDownloadEntries(selected),
    });
    specs.push({ label: 'Upload Files…', run: () => void explorerUploadDialog(dirTarget, 'file') });
    specs.push({ label: 'Upload Folder…', run: () => void explorerUploadDialog(dirTarget, 'dir') });
  } else {
    specs.push({ label: 'Upload Files…', run: () => void explorerUploadDialog(dirTarget, 'file') });
    specs.push({ label: 'Upload Folder…', run: () => void explorerUploadDialog(dirTarget, 'dir') });
    specs.push({ label: 'Download This Folder…', run: () => void explorerDownloadEntries([{ path: dirTarget, isDir: true }]) });
  }
  specs.push({ sep: true });
  specs.push({ label: 'New Folder…', run: () => void explorerCreateEntry(dirTarget, 'dir') });
  specs.push({ label: 'New File…', run: () => void explorerCreateEntry(dirTarget, 'file') });
  if (target && !many && files.length === 1) {
    specs.push({ sep: true, label: 'Open with' });
    specs.push({ label: 'Open in Editor', run: () => void openFileInEditor(String(files[0].path)) });
    specs.push({
      label: 'Default editor',
      run: () => void openRemoteFileInExternalEditor(String(files[0].path), undefined),
    });
    if (editors.length) {
      editors.forEach((editor) => {
        specs.push({
          label: editor.label || editor.name,
          kind: editor.kind === 'terminal' ? 'terminal' : 'gui',
          disabled: !editor.available,
          run: () => void openRemoteFileInExternalEditor(String(files[0].path), editor.name),
        });
      });
    } else {
      specs.push({ label: 'Detect editors…', run: () => void detectAvailableEditors(true) });
    }
  }
  specs.push({ sep: true });
  if (target) {
    specs.push({ label: 'Cut', hint: 'Ctrl+X', run: () => explorerSetClipboard('cut', selected) });
    specs.push({ label: 'Copy', hint: 'Ctrl+C', run: () => explorerSetClipboard('copy', selected) });
  }
  specs.push({
    label: explorerClipboardLabel(),
    hint: 'Ctrl+V',
    disabled: !state.explorer.clipboard?.paths?.length && !explorerOsClipboard.length,
    run: () => void explorerPasteInto(dirTarget),
  });
  const pasteIndex = specs.length - 1;
  specs.push({
    label: 'Copy Path',
    disabled: !target,
    run: () => void copyExplorerPath(target ? String(target.path) : dirTarget),
  });
  if (target) {
    specs.push({ sep: true });
    specs.push({
      label: 'Rename…',
      hint: 'F2',
      disabled: many,
      run: () => void explorerRenameEntry(target),
    });
    specs.push({
      label: many ? `Delete ${selected.length} items` : 'Delete',
      hint: 'Del',
      danger: true,
      run: () => void explorerDeleteEntries(selected),
    });
  } else {
    specs.push({ sep: true });
    specs.push({ label: 'Select All', hint: 'Ctrl+A', run: () => explorerSelectAll() });
    specs.push({ label: 'Refresh', run: () => void explorerBrowse(explorerCurrentDir()) });
  }

  menu.innerHTML = specs.map((spec, index) => {
    if (spec.sep) {
      const header = spec.label ? `<div class="file-context-menu-label">${escapeHtml(spec.label)}</div>` : '';
      return `${header}<div class="file-context-menu-sep"></div>`;
    }
    const hint = spec.hint ? `<span class="file-context-menu-hint">${escapeHtml(spec.hint)}</span>` : '';
    const kind = spec.kind ? `<span class="file-context-menu-kind">${escapeHtml(spec.kind)}</span>` : '';
    return `<button class="file-context-menu-item${spec.danger ? ' is-danger' : ''}" data-menu-index="${index}" type="button"${spec.disabled ? ' disabled' : ''}>${escapeHtml(spec.label)}${kind}${hint}</button>`;
  }).join('');
  menu.classList.remove('hidden');

  const menuWidth = menu.offsetWidth || 190;
  const menuHeight = menu.offsetHeight || 200;
  const left = Math.min(x, window.innerWidth - menuWidth - 8);
  const top = Math.min(y, window.innerHeight - menuHeight - 8);
  menu.style.left = `${Math.max(4, left)}px`;
  menu.style.top = `${Math.max(4, top)}px`;

  menu.querySelectorAll('.file-context-menu-item').forEach((item) => {
    item.addEventListener('click', () => {
      const spec = specs[Number(item.dataset.menuIndex)];
      hideFileContextMenu();
      if (spec && !spec.disabled && typeof spec.run === 'function') spec.run();
    });
  });

  // The OS clipboard can only be read from the main process, so the paste item
  // is corrected a moment after the menu paints rather than blocking on it.
  if (!state.explorer.clipboard?.paths?.length) {
    void refreshExplorerOsClipboard().then((paths) => {
      if (!paths.length || menu.classList.contains('hidden')) return;
      const spec = specs[pasteIndex];
      const item = menu.querySelector(`.file-context-menu-item[data-menu-index="${pasteIndex}"]`);
      if (!spec || !item) return;
      spec.label = explorerClipboardLabel();
      spec.disabled = false;
      item.firstChild.textContent = spec.label;
      item.disabled = false;
    });
  }
}

async function copyExplorerPath(pathValue) {
  const value = String(pathValue || '');
  if (!value) return;
  try {
    await navigator.clipboard.writeText(value);
    setExplorerStatus(`Copied ${value}`, 'ok');
  } catch (error) {
    setExplorerStatus(`Copy failed: ${error.message}`, 'error');
  }
}

async function explorerShowBackgroundMenu(x, y) {
  showFileContextMenu(x, y, null);
}

// ── Keyboard ──────────────────────────────────────────────────────────

function bindExplorerKeyboard() {
  const tree = els.explorerTree;
  if (!tree) return;
  tree.addEventListener('keydown', (event) => {
    const mod = event.ctrlKey || event.metaKey;
    const key = event.key;
    if (key === 'ArrowDown' || key === 'ArrowUp') {
      event.preventDefault();
      moveExplorerSelection(key === 'ArrowDown' ? 1 : -1, event.shiftKey);
      return;
    }
    if (key === 'ArrowRight') {
      const entry = explorerEntry(state.explorer.selectedPath);
      if (!entry) return;
      event.preventDefault();
      if (entry.isDir && !state.explorer.expanded.has(String(entry.path))) void toggleExplorerDir(entry);
      else moveExplorerSelection(1, false);
      return;
    }
    if (key === 'ArrowLeft') {
      const entry = explorerEntry(state.explorer.selectedPath);
      if (!entry) return;
      event.preventDefault();
      if (entry.isDir && state.explorer.expanded.has(String(entry.path))) {
        void toggleExplorerDir(entry);
        return;
      }
      const parent = explorerEntry(parentRemotePath(String(entry.path)));
      if (parent) selectExplorerRows(parent, {});
      return;
    }
    if (mod && (key === 'a' || key === 'A')) { event.preventDefault(); explorerSelectAll(); return; }
    if (mod && (key === 'c' || key === 'C')) {
      const selected = explorerSelectedEntries();
      if (!selected.length) return;
      event.preventDefault();
      event.stopPropagation();
      explorerSetClipboard('copy', selected);
      return;
    }
    if (mod && (key === 'x' || key === 'X')) {
      const selected = explorerSelectedEntries();
      if (!selected.length) return;
      event.preventDefault();
      event.stopPropagation();
      explorerSetClipboard('cut', selected);
      return;
    }
    if (mod && (key === 'v' || key === 'V')) {
      event.preventDefault();
      event.stopPropagation();
      void explorerPasteInto(explorerFocusDir());
      return;
    }
    if (key === 'Home' || key === 'End') {
      const flat = state.explorer.flat;
      if (!flat.length) return;
      event.preventDefault();
      explorerFocusRow(key === 'Home' ? flat[0] : flat[flat.length - 1], event.shiftKey);
      return;
    }
    if (key === 'PageDown' || key === 'PageUp') {
      const rowHeight = tree.querySelector('.explorer-row')?.offsetHeight || 24;
      const page = Math.max(1, Math.floor((tree.clientHeight || rowHeight) / rowHeight) - 1);
      event.preventDefault();
      moveExplorerSelection(key === 'PageDown' ? page : -page, event.shiftKey);
      return;
    }
    if (key === 'F2') {
      const entry = explorerEntry(state.explorer.selectedPath);
      if (!entry || state.explorer.selectedPaths.size > 1) return;
      event.preventDefault();
      void explorerRenameEntry(entry);
      return;
    }
    if (key === 'Delete') {
      const selected = explorerSelectedEntries();
      if (!selected.length) return;
      event.preventDefault();
      void explorerDeleteEntries(selected);
      return;
    }
    if (key === 'Enter') {
      const entry = explorerEntry(state.explorer.selectedPath);
      if (!entry) return;
      event.preventDefault();
      if (entry.isDir) void toggleExplorerDir(entry);
      else void openFileInEditor(String(entry.path));
      return;
    }
    if (key === 'Escape') { clearExplorerSelection(); return; }
    if (key.length === 1 && !mod && !event.altKey && key.trim()) {
      event.preventDefault();
      explorerTypeAhead(key);
    }
  });
}

// ── Drag and drop ─────────────────────────────────────────────────────
//
// Modelled on VS Code's explorer: the folder under the pointer is the target
// (a file row stands for the folder it lives in, blank space for the folder
// being browsed), that folder's whole region lights up, a collapsed folder
// springs open after a short hover, and the tree scrolls when the pointer
// nears its top or bottom edge. Everything hangs off listeners on the tree
// itself, so rows re-rendered mid-drag (a folder springing open) keep working.

const EXPLORER_DRAG_MIME = 'application/x-probex-explorer';
const EXPLORER_DRAG_EXPAND_MS = 600;
const EXPLORER_DRAG_SCROLL_EDGE = 28;
const EXPLORER_DRAG_SCROLL_STEP = 14;
let explorerDragStageTimer = null;
const explorerDragExpand = { path: '', timer: null };

function scheduleExplorerDragStaging(entries, delayMs = 250) {
  if (explorerDragStageTimer) clearTimeout(explorerDragStageTimer);
  const target = captureExplorerSession();
  explorerDragStageTimer = setTimeout(() => {
    explorerDragStageTimer = null;
    if (!explorerSessionMatches(target)) return;
    void stageExplorerDragOut(entries).catch(() => {});
  }, delayMs);
}

// Keeps local copies of the selection so a drag out to the desktop can hand
// the window manager real files. Bounded by the per-file cap, and skipped
// entirely when the cap is 0. Directories have no cheap size, so they stage
// only when a drag out actually asks for them (`includeDirs`).
async function stageExplorerDragOut(entries, options = {}) {
  const cap = explorerDragStageBytes();
  if (!cap || !window.probexDesktop?.startDrag || state.explorer.busy) return;
  const includeDirs = Boolean(options.includeDirs);
  const items = (entries || []).filter((entry) => {
    if (!entry || state.explorer.dragStage.has(String(entry.path))) return false;
    if (entry.isDir) return includeDirs;
    const size = Number(entry.size);
    return Number.isFinite(size) && size <= cap;
  });
  if (!items.length) return;
  const total = items.reduce((sum, entry) => sum + (entry.isDir ? 0 : Number(entry.size)), 0);
  if (total > cap) return;
  const generation = state.explorer.sessionGeneration;
  try {
    const result = await explorerSftp('stage', {
      ...explorerBuildBody().body,
      items: items.map((entry) => ({ remotePath: String(entry.path), isDir: Boolean(entry.isDir) })),
    }, 5 * 60 * 1000);
    if (generation !== state.explorer.sessionGeneration) return;
    const localPaths = result.localPaths || [];
    items.forEach((entry, index) => {
      if (localPaths[index]) {
        state.explorer.dragStage.set(String(entry.path), { localPath: localPaths[index], stagedAt: Date.now() });
      }
    });
    renderExplorerSelectionStatus();
  } catch {
    // Staging is an optimisation for one gesture; Download… still works.
  }
}

// The pointer left the window before the copies were on disk (a folder, or a
// file picked up too fast). The gesture can't wait, so the copies are fetched
// now and the next drag out of the window carries them.
async function prepareExplorerDragOut(entries, target) {
  const cap = explorerDragStageBytes();
  if (!cap) {
    setExplorerStatus('Drag-out is off (Settings → File Explorer); use Download… instead.', 'error');
    return;
  }
  const tooBig = entries.find((entry) => !entry.isDir && !(Number(entry.size) <= cap));
  const total = entries.reduce((sum, entry) => sum + (entry.isDir ? 0 : Number(entry.size) || 0), 0);
  if (tooBig || total > cap) {
    const mb = Math.round(cap / (1024 * 1024));
    setExplorerStatus(`Over the ${mb} MB drag-out cap; use Download… instead.`, 'error');
    return;
  }
  setExplorerStatus(`Preparing ${entries.length} item(s) for drag-out…`, 'busy');
  await stageExplorerDragOut(entries, { includeDirs: true }).catch(() => {});
  if (!explorerSessionMatches(target)) return;
  const ready = entries.every((entry) => state.explorer.dragStage.has(String(entry.path)));
  if (ready) setExplorerStatus('Ready · drag the selection out of the window again to drop it.', 'ok');
  else setExplorerStatus('Could not prepare the drag-out; use Download… instead.', 'error');
}

// A directory can be huge, so it stages on demand: dragstart kicks the copy
// off and the native drag starts only if it lands before the pointer leaves.
function readExplorerDragPaths(event) {
  try {
    const raw = event.dataTransfer?.getData(EXPLORER_DRAG_MIME);
    if (raw) {
      const parsed = JSON.parse(raw);
      const paths = Array.isArray(parsed?.paths) ? parsed.paths.map(String) : [];
      if (paths.length) {
        if (!ensureExplorerSession(parsed.target)) return null;
        return paths;
      }
    }
  } catch { /* fall through to the in-flight record */ }
  const dragging = state.explorer.dragging;
  if (!dragging?.entries?.length) return [];
  if (!ensureExplorerSession(dragging.target)) return null;
  return dragging.entries.map((entry) => String(entry.path));
}

// VS Code drags a small label ("name" or "3 items") rather than a snapshot
// of the row, which in a narrow sidebar is mostly empty space.
function setExplorerDragImage(event, entries) {
  try {
    if (!event.dataTransfer?.setDragImage || !document.body?.appendChild) return;
    const ghost = document.createElement('div');
    ghost.className = 'explorer-drag-image';
    ghost.textContent = entries.length === 1 ? baseRemoteName(String(entries[0].path)) : `${entries.length} items`;
    document.body.appendChild(ghost);
    event.dataTransfer.setDragImage(ghost, -10, -10);
    setTimeout(() => ghost.remove(), 0);
  } catch { /* the default row snapshot is fine */ }
}

function explorerDragStart(event, entry) {
  const target = captureExplorerSession();
  if (!ensureExplorerSession(target)) { event.preventDefault(); return; }
  const entries = explorerSelectionFor(entry);
  state.explorer.dragging = { entries, target };
  try {
    event.dataTransfer.effectAllowed = 'copyMove';
    event.dataTransfer.setData(EXPLORER_DRAG_MIME, JSON.stringify({ paths: entries.map((item) => String(item.path)), target }));
    event.dataTransfer.setData('text/plain', entries.map((item) => String(item.path)).join('\n'));
  } catch { /* a platform that refuses custom types still gets the drop below */ }
  setExplorerDragImage(event, entries);
  // Dimming the sources inside dragstart would end up in the drag snapshot.
  setTimeout(() => { if (state.explorer.dragging) applyExplorerDropHighlight(); }, 0);
  void stageExplorerDragOut(entries).catch(() => {});
  scheduleNativeDragOut(entries, target);
}

// The desktop drop needs the copies already on disk, and the gesture can't be
// paused to wait, so the native drag is started the moment the pointer leaves
// the window. Inside the window the same gesture stays an in-app move/copy.
function scheduleNativeDragOut(entries, target) {
  if (!window.probexDesktop?.startDrag) return;
  const onLeave = async (leaveEvent) => {
    if (leaveEvent.relatedTarget) return;
    cleanup();
    if (!explorerSessionMatches(target)) return;
    const staged = entries.map((entry) => state.explorer.dragStage.get(String(entry.path))).filter(Boolean);
    if (staged.length !== entries.length || !staged.length) {
      void prepareExplorerDragOut(entries, target);
      return;
    }
    const result = await window.probexDesktop.startDrag({ files: staged.map((item) => item.localPath) });
    if (!explorerSessionMatches(target)) return;
    if (result?.ok) setExplorerStatus('Drop on the target to copy the staged file(s).', 'ok');
    else if (result?.error) setExplorerStatus(String(result.error), 'error');
  };
  const cleanup = () => {
    document.removeEventListener('dragleave', onLeave, true);
    document.removeEventListener('dragend', cleanup, true);
    document.removeEventListener('drop', cleanup, true);
  };
  document.addEventListener('dragleave', onLeave, true);
  document.addEventListener('dragend', cleanup, true);
  document.addEventListener('drop', cleanup, true);
}

// 'internal' for our own rows, 'files' for a drag from the OS, '' otherwise.
// The MIME type list is readable during dragover (the payload is not), so it
// decides; the in-flight record covers webviews that hide custom types.
function explorerDragKind(event) {
  const types = Array.from(event?.dataTransfer?.types || []);
  if (types.includes(EXPLORER_DRAG_MIME)) return 'internal';
  if (state.explorer.dragging && !types.includes('Files')) return 'internal';
  if (types.includes('Files')) return 'files';
  return '';
}

function explorerDropIsCopy(event) {
  return Boolean(event?.ctrlKey || event?.altKey);
}

// The folder a drop at `node` lands in: a folder row is itself, a file row is
// the folder holding it, and anything else is the folder being browsed.
function explorerDropDirFor(node) {
  const root = explorerCurrentDir();
  const el = node?.nodeType === 3 ? node.parentElement : node;
  const row = el?.closest?.('.explorer-row');
  if (row) {
    const entry = explorerEntry(row.dataset.path);
    if (!entry) return root;
    if (entry.isDir) return String(entry.path);
    const parent = parentRemotePath(String(entry.path));
    return explorerEntry(parent)?.isDir ? parent : root;
  }
  const holder = el?.closest?.('[data-drop-dir]');
  return holder?.dataset?.dropDir || root;
}

// Why our own rows can't land in `dest`, or '' when they can.
function explorerDropRejection(sources, dest) {
  if (sources.some((src) => dest === src || dest.startsWith(`${src.replace(/\/+$/, '')}/`))) {
    return 'Cannot move a folder into itself.';
  }
  if (sources.every((src) => parentRemotePath(src) === dest)) return 'Already in that folder.';
  return '';
}

function setExplorerDropTarget(dir) {
  const next = dir || null;
  if (state.explorer.dropTarget === next) return;
  state.explorer.dropTarget = next;
  applyExplorerDropHighlight();
}

// The target folder's row and every visible row under it share one tint, so
// the drop region reads as a block; the browsed folder tints the whole tree.
function applyExplorerDropHighlight() {
  const tree = els.explorerTree;
  if (!tree) return;
  const dir = state.explorer.dropTarget;
  const isRoot = Boolean(dir) && !explorerEntry(dir)?.isDir;
  tree.classList?.toggle('is-drop-target', isRoot);
  const prefix = dir ? `${dir.replace(/\/+$/, '')}/` : '';
  const dragged = new Set((state.explorer.dragging?.entries || []).map((entry) => String(entry.path)));
  tree.querySelectorAll?.('.explorer-row, [data-drop-dir]')?.forEach((el) => {
    const isRow = el.classList.contains('explorer-row');
    const own = (isRow ? el.dataset.path : el.dataset.dropDir) || '';
    const scoped = Boolean(dir) && !isRoot;
    const head = scoped && isRow && own === dir;
    const inside = scoped && !head && (own.startsWith(prefix) || (!isRow && own === dir));
    el.classList.toggle('is-drop-target', head);
    el.classList.toggle('is-drop-zone', inside);
    if (isRow) el.classList.toggle('is-drag-source', dragged.has(own));
  });
}

function setExplorerDragHint(text) {
  if (text === state.explorer.dragHint || state.explorer.busy) return;
  state.explorer.dragHint = text;
  setExplorerStatus(text, text ? 'busy' : '');
}

function cancelExplorerDragExpand() {
  if (explorerDragExpand.timer) clearTimeout(explorerDragExpand.timer);
  explorerDragExpand.timer = null;
  explorerDragExpand.path = '';
}

// Hovering a collapsed folder opens it, so a drop can reach any depth
// without letting go first.
function armExplorerDragExpand(node) {
  const el = node?.nodeType === 3 ? node.parentElement : node;
  const pathValue = el?.closest?.('.explorer-row.is-dir')?.dataset?.path || '';
  if (pathValue === explorerDragExpand.path) return;
  cancelExplorerDragExpand();
  const entry = explorerEntry(pathValue);
  if (!entry?.isDir || state.explorer.expanded.has(pathValue)) return;
  explorerDragExpand.path = pathValue;
  explorerDragExpand.timer = setTimeout(() => {
    explorerDragExpand.timer = null;
    if (state.explorer.dropTarget !== pathValue || state.explorer.expanded.has(pathValue)) return;
    void toggleExplorerDir(entry);
  }, EXPLORER_DRAG_EXPAND_MS);
}

function autoScrollExplorerTree(event) {
  const tree = els.explorerTree;
  if (!tree?.getBoundingClientRect) return;
  const rect = tree.getBoundingClientRect();
  if (event.clientY < rect.top + EXPLORER_DRAG_SCROLL_EDGE) tree.scrollTop -= EXPLORER_DRAG_SCROLL_STEP;
  else if (event.clientY > rect.bottom - EXPLORER_DRAG_SCROLL_EDGE) tree.scrollTop += EXPLORER_DRAG_SCROLL_STEP;
}

function explorerTreeDragOver(event) {
  const kind = explorerDragKind(event);
  if (!kind) return;
  autoScrollExplorerTree(event);
  const dir = explorerDropDirFor(event.target);
  armExplorerDragExpand(event.target);
  const label = dir === explorerCurrentDir() ? dir : baseRemoteName(dir);
  if (kind === 'internal') {
    const sources = (state.explorer.dragging?.entries || []).map((entry) => String(entry.path));
    const rejection = sources.length ? explorerDropRejection(sources, dir) : '';
    if (rejection) {
      if (event.dataTransfer) event.dataTransfer.dropEffect = 'none';
      setExplorerDropTarget(null);
      setExplorerDragHint(rejection);
      return;
    }
    const copy = explorerDropIsCopy(event);
    event.preventDefault();
    if (event.dataTransfer) event.dataTransfer.dropEffect = copy ? 'copy' : 'move';
    setExplorerDropTarget(dir);
    const count = sources.length === 1 ? baseRemoteName(sources[0]) : `${sources.length} items`;
    setExplorerDragHint(`${copy ? 'Copy' : 'Move'} ${count} to ${label}${copy ? '' : ' · hold Ctrl to copy'}`);
    return;
  }
  event.preventDefault();
  if (event.dataTransfer) event.dataTransfer.dropEffect = 'copy';
  setExplorerDropTarget(dir);
  setExplorerDragHint(`Upload to ${label}`);
}

function clearExplorerDropTargets() {
  const hadHint = Boolean(state.explorer.dragHint);
  state.explorer.dragging = null;
  state.explorer.dropTarget = null;
  cancelExplorerDragExpand();
  state.explorer.dragHint = '';
  els.explorerTree?.classList?.remove('is-drop-target');
  els.explorerTree?.querySelectorAll?.('.is-drop-target, .is-drop-zone, .is-drag-source')
    ?.forEach((el) => el.classList.remove('is-drop-target', 'is-drop-zone', 'is-drag-source'));
  if (hadHint && !state.explorer.busy) renderExplorerSelectionStatus();
}

// What was dropped, read synchronously: the DataTransfer is emptied once the
// drop handler yields.
function explorerDropSnapshot(event) {
  const dt = event?.dataTransfer;
  const files = Array.from(dt?.files || []);
  let entries = [];
  try {
    entries = Array.from(dt?.items || [])
      .filter((item) => item.kind === 'file')
      .map((item) => (typeof item.webkitGetAsEntry === 'function' ? item.webkitGetAsEntry() : null));
  } catch {
    entries = [];
  }
  return { files, entries };
}

async function explorerDrop(event, targetDir) {
  event.preventDefault();
  event.stopPropagation();
  const snapshot = explorerDropSnapshot(event);
  const target = captureExplorerSession();
  if (!ensureExplorerSession(target)) { clearExplorerDropTargets(); return; }
  const mode = explorerDropIsCopy(event) ? 'copy' : 'move';
  const internalPaths = readExplorerDragPaths(event);
  if (!internalPaths) { clearExplorerDropTargets(); return; }
  clearExplorerDropTargets();
  const localPaths = internalPaths.length ? [] : await explorerDroppedLocalPaths(snapshot);
  if (!ensureExplorerSession(target)) return;
  if (internalPaths.length) {
    const dest = targetDir || explorerCurrentDir();
    const rejection = explorerDropRejection(internalPaths, dest);
    if (rejection) { setExplorerStatus(rejection, 'error'); return; }
    const moves = internalPaths
      .filter((pathValue) => dest !== pathValue && !dest.startsWith(`${pathValue}/`))
      .map((pathValue) => ({ from: pathValue, to: joinRemotePath(dest, baseRemoteName(pathValue)) }))
      .filter((pair) => pair.from !== pair.to && parentRemotePath(pair.from) !== dest);
    if (!moves.length) { setExplorerStatus('Already in that folder.', 'error'); return; }
    const confirmed = await confirmExplorerOverwrite(dest, moves.map((pair) => baseRemoteName(pair.to)));
    if (!ensureExplorerSession(target) || !confirmed) return;
    const verb = mode === 'copy' ? 'copy' : 'move';
    const ok = await explorerRun(`${mode === 'copy' ? 'Copying' : 'Moving'} ${moves.length} item(s) to ${dest}…`, async () => {
      for (let index = 0; index < moves.length; index += 1) {
        const pair = moves[index];
        explorerProgress(index + 1, moves.length, mode === 'copy' ? 'Copying' : 'Moving', baseRemoteName(pair.to));
        await explorerSftp(verb, {
          ...explorerBuildBody().body,
          remotePath: pair.from,
          newPath: pair.to,
          recursive: true,
        }, 30 * 60 * 1000);
      }
    }, target);
    if (!ok) return;
    if (mode === 'move') {
      moves.forEach((pair) => {
        state.explorer.dragStage.delete(pair.from);
        explorerForgetSubtree(pair.from);
      });
    }
    showEditorToast(`${mode === 'copy' ? 'Copied' : 'Moved'} ${moves.length} item(s) to ${dest}.`, 'success');
    state.explorer.selectedPaths = new Set(moves.map((pair) => pair.to));
    await explorerRefreshAfter([dest, ...moves.map((pair) => pair.from)], target);
    if (explorerSessionMatches(target)) renderExplorerSelectionStatus();
    return;
  }
  if (localPaths.length) {
    // Dropped from the OS file manager: directories come along recursively.
    const dirs = await explorerStatLocalPaths(localPaths);
    if (!dirs) return;
    if (!ensureExplorerSession(target)) return;
    const isDir = new Map(dirs.map((stat) => [stat.path, Boolean(stat.isDir)]));
    const remoteDir = targetDir || explorerCurrentDir();
    const recursive = localPaths.some((pathValue) => isDir.get(pathValue));
    if (recursive) {
      // Upload in two passes so a mixed drop doesn't upload files recursively
      // and directories flat.
      const filePaths = localPaths.filter((pathValue) => !isDir.get(pathValue));
      const dirPaths = localPaths.filter((pathValue) => isDir.get(pathValue));
      if (filePaths.length && !(await explorerUploadPaths(filePaths, remoteDir, false, target))) return;
      if (dirPaths.length) await explorerUploadPaths(dirPaths, remoteDir, true, target);
      return;
    }
    await explorerUploadPaths(localPaths, remoteDir, false, target);
  }
}

async function explorerDroppedLocalPaths(snapshot) {
  const files = snapshot?.files || [];
  const entries = snapshot?.entries || [];
  if (!files.length && !entries.some(Boolean)) return [];
  const desktop = window.probexDesktop;
  const direct = files.map((file) => (desktop?.getPathForFile ? desktop.getPathForFile(file) : ''));
  if (files.length && direct.every(Boolean)) return direct;
  // A webview that does not expose the OS path of a dropped file (Tauri) hands
  // the bytes to the core instead, which stages a local copy to upload from.
  // Folders only come through as FileSystemEntry trees, so those are walked.
  try {
    if (desktop?.stageDroppedEntries && entries.length && entries.every(Boolean)) {
      setExplorerStatus(`Reading ${entries.length} dropped item(s)…`, 'busy');
      const staged = await desktop.stageDroppedEntries(entries);
      return staged.filter(Boolean);
    }
    if (desktop?.stageDroppedFiles) {
      const staged = await desktop.stageDroppedFiles(files.filter((_, i) => !direct[i]));
      return [...direct.filter(Boolean), ...staged.filter(Boolean)];
    }
  } catch (error) {
    setExplorerStatus(`Cannot read dropped item: ${error?.message || error}`, 'error');
    return [];
  }
  return direct.filter(Boolean);
}

function bindExplorerDropZone() {
  const tree = els.explorerTree;
  if (!tree) return;
  tree.addEventListener('dragenter', (event) => {
    if (explorerDragKind(event)) event.preventDefault();
  });
  tree.addEventListener('dragover', explorerTreeDragOver);
  tree.addEventListener('dragleave', (event) => {
    if (event.relatedTarget && tree.contains(event.relatedTarget)) return;
    // WebKit reports no relatedTarget for moves between children, so the
    // pointer position decides whether the drag really left the tree.
    if (!event.relatedTarget) {
      const rect = tree.getBoundingClientRect();
      if (event.clientX > rect.left && event.clientX < rect.right
        && event.clientY > rect.top && event.clientY < rect.bottom) return;
    }
    setExplorerDropTarget(null);
    cancelExplorerDragExpand();
    setExplorerDragHint('');
    if (!state.explorer.busy) renderExplorerSelectionStatus();
  });
  tree.addEventListener('drop', (event) => {
    void explorerDrop(event, explorerDropDirFor(event.target));
  });
  // The source row may be re-rendered away mid-drag (a folder springing
  // open), and then its own dragend never reaches the tree.
  document.addEventListener('dragend', () => {
    if (state.explorer.dragging || state.explorer.dropTarget) clearExplorerDropTargets();
  }, true);
  tree.addEventListener('contextmenu', (event) => {
    if (event.target?.closest?.('.explorer-row')) return; // rows have their own menu
    event.preventDefault();
    void explorerShowBackgroundMenu(event.clientX, event.clientY);
  });
}

// ═══════════════════════════════════════════════════════════════
//  Remote File Editor
// ═══════════════════════════════════════════════════════════════

function editorBuildBody() {
  return { proto: 'sftp', body: { ...(state.editor.target || {}) } };
}

function sameEditorTarget(left, right) {
  return ['host', 'port', 'username', 'password', 'keyFile', 'sshSessionId', 'strictHostKeyChecking', 'requireSshSession']
    .every((key) => left?.[key] === right?.[key]);
}

function renderEditorChrome(note = '') {
  if (els.editorPath) {
    els.editorPath.textContent = state.editor.path || 'No file open';
    els.editorPath.title = (state.editor.local && state.editor.localTitle) || state.editor.path || '';
  }
  let status = note;
  if (!status) {
    if (state.editor.loading) status = 'Loading…';
    else if (!state.editor.open) status = '';
    else if (state.editor.local) status = state.editor.localNote || 'Read-only local file';
    else if (state.editor.dirty) status = 'Unsaved changes';
    else status = 'Saved';
  }
  if (els.editorStatus) {
    els.editorStatus.textContent = status;
    els.editorStatus.classList.toggle('is-dirty', state.editor.dirty);
    els.editorStatus.classList.toggle('is-loading', state.editor.loading);
    els.editorStatus.classList.toggle('is-error', /fail|error/i.test(status));
  }
  const remoteActionsOff = !state.editor.open || state.editor.loading || state.editor.local;
  if (els.editorSaveBtn) els.editorSaveBtn.disabled = remoteActionsOff;
  if (els.editorReloadBtn) els.editorReloadBtn.disabled = remoteActionsOff;
  const hasContent = state.editor.open && !state.editor.loading;
  const showViewer = hasContent && state.editor.local;
  if (els.editorEmpty) els.editorEmpty.classList.toggle('hidden', hasContent);
  if (els.editorTextarea) els.editorTextarea.classList.toggle('hidden', !hasContent || showViewer);
  if (els.editorLogViewer) els.editorLogViewer.classList.toggle('hidden', !showViewer);
  if (showViewer) renderEditorLogRows();
}

async function openFileInEditor(remotePath, targetOverride = null) {
  const pathValue = String(remotePath || '').trim();
  if (!pathValue) return;
  let target;
  try {
    target = targetOverride || explorerBuildBody();
  } catch (error) {
    setExplorerStatus(String(error?.message || error), 'error');
    return;
  }
  if (target.proto !== 'sftp' || !target.body?.host) {
    setExplorerStatus('No SSH/SFTP target configured to read this file.', 'error');
    return;
  }
  if (state.editor.open && state.editor.dirty
    && (state.editor.path !== pathValue || !sameEditorTarget(state.editor.target, target.body))) {
    if (!confirm(`Discard unsaved changes to ${state.editor.path}?`)) return;
  }
  const requestId = ++state.editor.requestId;
  state.editor.open = true;
  state.editor.local = false;
  state.editor.localNote = '';
  state.editor.log = null;
  state.editor.path = pathValue;
  state.editor.target = { ...target.body };
  state.editor.content = '';
  state.editor.savedContent = '';
  state.editor.dirty = false;
  state.editor.loading = true;
  if (els.editorTextarea) els.editorTextarea.value = '';
  setActiveTab('editor');
  renderEditorChrome();
  const { proto, body } = editorBuildBody();
  if (proto !== 'sftp' || !body.host) {
    state.editor.loading = false;
    renderEditorChrome('No SSH/SFTP target configured. Use an active SSH session or fill the SFTP target.');
    return;
  }
  body.remotePath = pathValue;
  try {
    const result = await requestJsonWithTimeout('/api/sftp/read', { method: 'POST', body }, 22000);
    if (requestId !== state.editor.requestId) return;
    state.editor.content = result.content ?? '';
    state.editor.savedContent = state.editor.content;
    if (els.editorTextarea) els.editorTextarea.value = state.editor.content;
    state.editor.loading = false;
    renderEditorChrome();
    if (els.editorTextarea) els.editorTextarea.focus();
  } catch (err) {
    if (requestId !== state.editor.requestId) return;
    state.editor.loading = false;
    renderEditorChrome(`Open failed: ${editorErrorMessage(err)}`);
  }
}

// Dropped local files are streamed into a line array and shown by a virtual
// viewer, so only the rows on screen exist in the DOM. Mutable for tests.
const editorLocalLimits = {
  maxBytes: 256 * 1024 * 1024,
  chunkBytes: 4 * 1024 * 1024,
  // Beyond this a row is clipped on screen; search still sees the whole line.
  maxRenderChars: 4000,
};
const EDITOR_LOG_ROW_PX = 18;
// Browsers cap element heights (~33M px in Chromium); past this the scrollbar
// maps proportionally onto the line range instead of one pixel per pixel.
const EDITOR_LOG_MAX_SCROLL_PX = 8_000_000;

function emptyEditorLog() {
  return { lines: [], encoding: 'utf-8', query: '', caseSensitive: false, matches: [], current: -1, focusLine: -1 };
}

function formatEditorBytes(bytes) {
  const value = Number(bytes) || 0;
  if (value >= 1024 * 1024) return `${(value / (1024 * 1024)).toFixed(1)} MB`;
  if (value >= 1024) return `${(value / 1024).toFixed(1)} KB`;
  return `${value} B`;
}

// Most bytes are control characters other than tab/CR/LF/ESC: not a log.
function looksBinary(bytes) {
  const sample = bytes.subarray(0, 64 * 1024);
  if (!sample.length) return false;
  let control = 0;
  for (const byte of sample) {
    if (byte < 0x20 && byte !== 0x09 && byte !== 0x0a && byte !== 0x0d && byte !== 0x1b) control += 1;
  }
  return control / sample.length > 0.3;
}

// UTF-8 unless the head is not valid UTF-8, which for module logs means GBK.
function detectLogEncoding(bytes) {
  try {
    new TextDecoder('utf-8', { fatal: true }).decode(bytes.subarray(0, 256 * 1024), { stream: true });
    return 'utf-8';
  } catch {
    try { new TextDecoder('gb18030'); return 'gb18030'; } catch { return 'utf-8'; }
  }
}

function cleanLogText(text) {
  return String(text || '')
    .replace(/\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)/g, '')
    .replace(/\x1b\[[0-?]*[ -/]*[@-~]/g, '')
    .replace(/\x1b[@-Z\\-_]/g, '')
    .replace(/\r+\n/g, '\n')
    .replace(/\n\r/g, '\n')
    .replace(/\r/g, '\n')
    .replace(/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/g, '');
}

// A capture's lines.jsonl record ({"line","ts","text"}) as "[ts] text".
function captureRecordText(row) {
  let record;
  try { record = JSON.parse(row); } catch { return null; }
  if (!record || typeof record !== 'object' || typeof record.text !== 'string') return null;
  return record.ts ? `[${record.ts}] ${record.text}` : record.text;
}

// Splits decoded text into display lines. `push(text)` gets more text,
// `finish(truncated)` flushes the tail.
function createLogLineSink(fileName) {
  const lines = [];
  const jsonl = /\.jsonl$/i.test(fileName);
  let carry = '';
  const pushRaw = (raw) => {
    if (jsonl) {
      if (!raw.trim()) return;
      const formatted = captureRecordText(raw);
      if (formatted !== null) { lines.push(formatted); return; }
    }
    const cleaned = cleanLogText(raw.replace(/^\r+|\r+$/g, ''));
    for (const line of cleaned.split('\n')) lines.push(line);
  };
  return {
    lines,
    push(text) {
      carry += text;
      const parts = carry.split('\n');
      carry = parts.pop();
      for (const part of parts) pushRaw(part);
    },
    finish(truncated) {
      // A cut file may end mid-record; a complete one ends mid-line at most.
      if (carry && !(truncated && jsonl)) pushRaw(carry);
      carry = '';
    },
  };
}

async function openLocalFileInEditor(file) {
  if (!file) return;
  if (state.editor.open && state.editor.dirty) {
    if (!confirm(`Discard unsaved changes to ${state.editor.path}?`)) return;
  }
  const requestId = ++state.editor.requestId;
  const name = String(file.name || 'dropped file');
  const size = Number(file.size) || 0;
  state.editor.open = true;
  state.editor.local = true;
  state.editor.localNote = '';
  state.editor.localTitle = `Local file: ${name} (${formatEditorBytes(size)})`;
  state.editor.path = name;
  state.editor.target = null;
  state.editor.content = '';
  state.editor.savedContent = '';
  state.editor.dirty = false;
  state.editor.loading = true;
  state.editor.log = emptyEditorLog();
  if (els.editorTextarea) els.editorTextarea.value = '';
  setActiveTab('editor');
  renderEditorChrome();
  const fail = (message) => {
    state.editor.loading = false;
    state.editor.open = false;
    state.editor.local = false;
    state.editor.path = '';
    state.editor.log = emptyEditorLog();
    renderEditorChrome(message);
  };
  try {
    const limit = editorLocalLimits.maxBytes;
    const truncated = size > limit;
    const readable = Math.min(size, limit);
    const sink = createLogLineSink(name);
    let decoder = null;
    for (let offset = 0; offset < readable || (offset === 0 && readable === 0); ) {
      const end = Math.min(readable, offset + editorLocalLimits.chunkBytes);
      const bytes = new Uint8Array(await file.slice(offset, end).arrayBuffer());
      if (requestId !== state.editor.requestId) return;
      if (!decoder) {
        if (looksBinary(bytes)) {
          fail(`Open failed: ${name} is a binary file, not a text log.`);
          return;
        }
        state.editor.log.encoding = detectLogEncoding(bytes);
        decoder = new TextDecoder(state.editor.log.encoding, { fatal: false });
      }
      offset = end;
      sink.push(decoder.decode(bytes, { stream: offset < readable }));
      if (readable > editorLocalLimits.chunkBytes) {
        renderEditorChrome(`Loading… ${Math.floor((offset / readable) * 100)}%`);
      }
      if (offset >= readable) break;
    }
    sink.finish(truncated);
    const lines = sink.lines;
    if (!truncated && lines.length > 1 && lines[lines.length - 1] === '') lines.pop();
    state.editor.log.lines = lines;
    state.editor.loading = false;
    const encoding = state.editor.log.encoding === 'utf-8' ? '' : ` · ${state.editor.log.encoding.toUpperCase()}`;
    state.editor.localNote = truncated
      ? `Read-only · first ${formatEditorBytes(limit)} of ${formatEditorBytes(size)}${encoding}`
      : `Read-only · ${lines.length.toLocaleString('en-US')} lines${encoding}`;
    if (els.editorLogSearch) els.editorLogSearch.value = '';
    if (els.editorLogGoto) els.editorLogGoto.value = '';
    renderEditorChrome();
    // Reset once visible: a hidden scroller ignores scrollTop and keeps the last file's offset.
    if (els.editorLogScroll) els.editorLogScroll.scrollTop = 0;
    renderEditorLogRows();
    updateEditorLogSearchUi();
    els.editorLogScroll?.focus?.();
  } catch (err) {
    if (requestId !== state.editor.requestId) return;
    fail(`Open failed: ${String(err?.message || err)}`);
  }
}

// ── Virtual log viewer ───────────────────────────────────────────────

function editorLogGeometry() {
  const lines = state.editor.log?.lines || [];
  const viewport = Math.max(EDITOR_LOG_ROW_PX, Number(els.editorLogScroll?.clientHeight) || 600);
  const total = lines.length * EDITOR_LOG_ROW_PX;
  const spacer = Math.min(total, EDITOR_LOG_MAX_SCROLL_PX);
  const maxReal = Math.max(0, spacer - viewport);
  const maxVirtual = Math.max(0, total - viewport);
  return { viewport, total, spacer, maxReal, maxVirtual };
}

function editorLogVirtualTop(geometry = editorLogGeometry()) {
  const scrollTop = Number(els.editorLogScroll?.scrollTop) || 0;
  if (geometry.maxReal <= 0) return 0;
  return Math.min(geometry.maxVirtual, (scrollTop / geometry.maxReal) * geometry.maxVirtual);
}

function editorLogFirstVisibleLine() {
  return Math.floor(editorLogVirtualTop() / EDITOR_LOG_ROW_PX);
}

function highlightLogLine(text, query, caseSensitive) {
  if (!query) return escapeHtml(text);
  const hay = caseSensitive ? text : text.toLowerCase();
  const needle = caseSensitive ? query : query.toLowerCase();
  let out = '';
  let from = 0;
  for (let at = hay.indexOf(needle); at >= 0; at = hay.indexOf(needle, at + needle.length)) {
    out += `${escapeHtml(text.slice(from, at))}<mark>${escapeHtml(text.slice(at, at + needle.length))}</mark>`;
    from = at + needle.length;
  }
  return out + escapeHtml(text.slice(from));
}

function renderEditorLogRows() {
  const log = state.editor.log;
  const rowsEl = els.editorLogRows;
  if (!log || !rowsEl) return;
  const geometry = editorLogGeometry();
  if (els.editorLogSpacer) els.editorLogSpacer.style.height = `${geometry.spacer}px`;
  const virtualTop = editorLogVirtualTop(geometry);
  const first = Math.floor(virtualTop / EDITOR_LOG_ROW_PX);
  const offset = virtualTop - first * EDITOR_LOG_ROW_PX;
  const count = Math.ceil(geometry.viewport / EDITOR_LOG_ROW_PX) + 2;
  const last = Math.min(log.lines.length, first + count);
  const scrollTop = Number(els.editorLogScroll?.scrollTop) || 0;
  const digits = String(log.lines.length || 1).length;
  rowsEl.style.transform = `translateY(${scrollTop - offset}px)`;
  rowsEl.style.setProperty?.('--editor-log-gutter', `${digits + 1}ch`);
  const query = log.query;
  let html = '';
  for (let index = first; index < last; index += 1) {
    const full = log.lines[index];
    const clipped = full.length > editorLocalLimits.maxRenderChars;
    const text = clipped ? full.slice(0, editorLocalLimits.maxRenderChars) : full;
    const classes = ['editor-log-row'];
    if (index === log.focusLine) classes.push('is-current');
    html += `<div class="${classes.join(' ')}" data-line="${index + 1}">`
      + `<span class="editor-log-gutter">${index + 1}</span>`
      + `<span class="editor-log-text">${highlightLogLine(text, query, log.caseSensitive)}${clipped ? '<span class="editor-log-clip">…</span>' : ''}</span></div>`;
  }
  rowsEl.innerHTML = html;
}

// Scroll so 0-based `index` sits in the middle of the viewport.
function scrollEditorLogToLine(index) {
  const log = state.editor.log;
  if (!log?.lines.length) return;
  const line = Math.max(0, Math.min(log.lines.length - 1, Math.floor(index)));
  log.focusLine = line;
  const geometry = editorLogGeometry();
  const wanted = line * EDITOR_LOG_ROW_PX - (geometry.viewport - EDITOR_LOG_ROW_PX) / 2;
  const virtual = Math.max(0, Math.min(geometry.maxVirtual, wanted));
  if (els.editorLogScroll) {
    els.editorLogScroll.scrollTop = geometry.maxVirtual > 0 ? (virtual / geometry.maxVirtual) * geometry.maxReal : 0;
  }
  renderEditorLogRows();
}

function runEditorLogSearch() {
  const log = state.editor.log;
  if (!log) return;
  log.query = String(els.editorLogSearch?.value || '');
  log.caseSensitive = Boolean(els.editorLogCase?.checked);
  log.matches = [];
  log.current = -1;
  if (log.query) {
    const needle = log.caseSensitive ? log.query : log.query.toLowerCase();
    for (let index = 0; index < log.lines.length; index += 1) {
      const line = log.caseSensitive ? log.lines[index] : log.lines[index].toLowerCase();
      if (line.includes(needle)) log.matches.push(index);
    }
  }
  if (log.matches.length) {
    // Start from the first hit at or below what is on screen.
    const top = editorLogFirstVisibleLine();
    const next = log.matches.findIndex((line) => line >= top);
    log.current = next >= 0 ? next : 0;
    scrollEditorLogToLine(log.matches[log.current]);
  } else {
    renderEditorLogRows();
  }
  updateEditorLogSearchUi();
}

function stepEditorLogMatch(direction) {
  const log = state.editor.log;
  if (!log) return;
  if (String(els.editorLogSearch?.value || '') !== log.query
    || Boolean(els.editorLogCase?.checked) !== log.caseSensitive) {
    runEditorLogSearch();
    return;
  }
  if (!log.matches.length) return;
  log.current = (log.current + direction + log.matches.length) % log.matches.length;
  scrollEditorLogToLine(log.matches[log.current]);
  updateEditorLogSearchUi();
}

function updateEditorLogSearchUi() {
  const log = state.editor.log;
  if (!els.editorLogCount) return;
  if (!log?.query) els.editorLogCount.textContent = '';
  else if (!log.matches.length) els.editorLogCount.textContent = 'No matches';
  else els.editorLogCount.textContent = `${log.current + 1} / ${log.matches.length.toLocaleString('en-US')}`;
  els.editorLogCount.classList?.toggle('is-error', Boolean(log?.query) && !log.matches.length);
}

function goToEditorLogLine() {
  const log = state.editor.log;
  const value = parseInt(String(els.editorLogGoto?.value || '').replace(/[,\s]/g, ''), 10);
  if (!log?.lines.length || !Number.isFinite(value)) return;
  scrollEditorLogToLine(value - 1);
}

function editorLogViewerActive() {
  return Boolean(state.activeTab === 'editor' && state.editor.open && state.editor.local && !state.editor.loading);
}

function focusEditorLogInput(input) {
  input?.focus?.();
  input?.select?.();
}

function bindEditorLogViewer() {
  let frame = 0;
  els.editorLogScroll?.addEventListener('scroll', () => {
    if (frame) return;
    frame = requestAnimationFrame(() => { frame = 0; renderEditorLogRows(); }) || 0;
    if (!frame) renderEditorLogRows();
  });
  let searchTimer = 0;
  els.editorLogSearch?.addEventListener('input', () => {
    clearTimeout(searchTimer);
    searchTimer = setTimeout(runEditorLogSearch, 250);
  });
  els.editorLogSearch?.addEventListener('keydown', (event) => {
    if (event.key === 'Enter') {
      event.preventDefault();
      clearTimeout(searchTimer);
      stepEditorLogMatch(event.shiftKey ? -1 : 1);
    } else if (event.key === 'Escape') {
      els.editorLogScroll?.focus?.();
    }
  });
  els.editorLogCase?.addEventListener('change', runEditorLogSearch);
  els.editorLogPrev?.addEventListener('click', () => stepEditorLogMatch(-1));
  els.editorLogNext?.addEventListener('click', () => stepEditorLogMatch(1));
  els.editorLogGoto?.addEventListener('keydown', (event) => {
    if (event.key !== 'Enter') return;
    event.preventDefault();
    goToEditorLogLine();
  });
  if (typeof ResizeObserver === 'function' && els.editorLogScroll) {
    new ResizeObserver(() => { if (editorLogViewerActive()) renderEditorLogRows(); }).observe(els.editorLogScroll);
  }
}

function editorDragHasFiles(event) {
  const types = event?.dataTransfer?.types;
  return Boolean(types && Array.from(types).includes('Files'));
}

function bindEditorDropZone() {
  const stage = els.editorStage;
  if (!stage) return;
  const setActive = (on) => stage.classList.toggle('is-drop-target', on);
  stage.addEventListener('dragenter', (event) => {
    if (!editorDragHasFiles(event)) return;
    event.preventDefault();
    setActive(true);
  });
  stage.addEventListener('dragover', (event) => {
    if (!editorDragHasFiles(event)) return;
    event.preventDefault();
    if (event.dataTransfer) event.dataTransfer.dropEffect = 'copy';
    setActive(true);
  });
  stage.addEventListener('dragleave', (event) => {
    if (event.relatedTarget && stage.contains(event.relatedTarget)) return;
    // WebKit reports no relatedTarget for moves between children.
    if (!event.relatedTarget && typeof stage.getBoundingClientRect === 'function') {
      const rect = stage.getBoundingClientRect();
      if (event.clientX > rect.left && event.clientX < rect.right
        && event.clientY > rect.top && event.clientY < rect.bottom) return;
    }
    setActive(false);
  });
  stage.addEventListener('drop', (event) => {
    if (!editorDragHasFiles(event)) return;
    event.preventDefault();
    setActive(false);
    const file = event.dataTransfer?.files?.[0];
    if (file) void openLocalFileInEditor(file);
  });
}

function markEditorDirty() {
  if (!state.editor.open || state.editor.local) return;
  state.editor.content = els.editorTextarea ? els.editorTextarea.value : '';
  state.editor.dirty = state.editor.content !== state.editor.savedContent;
  renderEditorChrome();
}

function closeEditor() {
  if (state.editor.open && state.editor.dirty) {
    if (!confirm(`Discard unsaved changes to ${state.editor.path || 'file'}?`)) return;
  }
  state.editor.open = false;
  state.editor.requestId++;
  state.editor.local = false;
  state.editor.localNote = '';
  state.editor.log = null;
  state.editor.path = '';
  state.editor.target = null;
  state.editor.content = '';
  state.editor.savedContent = '';
  state.editor.dirty = false;
  state.editor.loading = false;
  if (els.editorTextarea) els.editorTextarea.value = '';
  renderEditorChrome();
}

async function saveEditorFile() {
  if (!state.editor.open || state.editor.local) return;
  const pathValue = state.editor.path;
  if (!pathValue) return;
  const requestId = state.editor.requestId;
  state.editor.content = els.editorTextarea ? els.editorTextarea.value : '';
  const { proto, body } = editorBuildBody();
  if (proto !== 'sftp' || !body.host) {
    renderEditorChrome('No SSH/SFTP target configured.');
    return;
  }
  body.remotePath = pathValue;
  body.content = state.editor.content;
  state.editor.loading = true;
  renderEditorChrome('Saving…');
  try {
    await requestJsonWithTimeout('/api/sftp/write', { method: 'POST', body }, 30000);
    if (requestId !== state.editor.requestId) return;
    state.editor.savedContent = body.content;
    state.editor.dirty = false;
    state.editor.loading = false;
    renderEditorChrome();
  } catch (err) {
    if (requestId !== state.editor.requestId) return;
    state.editor.loading = false;
    renderEditorChrome(`Save failed: ${editorErrorMessage(err)}`);
  }
}

async function reloadEditorFile() {
  if (!state.editor.open || !state.editor.path || state.editor.local) return;
  if (state.editor.dirty) {
    if (!confirm(`Discard unsaved changes to ${state.editor.path}?`)) return;
  }
  await openFileInEditor(state.editor.path, editorBuildBody());
}

function editorErrorMessage(err) {
  const message = String(err?.message || err || '');
  if (/timed out|timeout/i.test(message)) return 'SFTP operation timed out.';
  if (/permission denied|authentication|password|publickey|batchmode/i.test(message)) {
    return 'SFTP authentication failed. Reconnect the SSH session, or set the credentials in File Transfer.';
  }
  return message;
}

function setFxProto(proto) {
  const nextProto = proto === 'sftp' ? 'sftp' : 'ftp';
  document.querySelectorAll('[data-xfer-proto]').forEach((tab) => {
    tab.classList.toggle('is-active', tab.dataset.xferProto === nextProto);
  });
  const isSftp = nextProto === 'sftp';
  els.fxSftpExtra?.classList.toggle('hidden', !isSftp);
  els.fxFtpExtra?.classList.toggle('hidden', isSftp);
  if (els.fxPort && (!els.fxPort.value || els.fxPort.value === '21' || els.fxPort.value === '22')) {
    els.fxPort.value = isSftp ? '22' : '21';
  }
  updateFxConnectionStatus();
}

function updateFxConnectionStatus(note = '') {
  if (els.fxConnectionMode) {
    els.fxConnectionMode.textContent = state.fileTransfer.mode === 'ssh' ? 'Active SSH' : 'Manual target';
  }
  if (!els.fxConnectionLabel) return;
  const { proto, body } = fxBuildBody();
  if (!body.host) {
    els.fxConnectionLabel.textContent = note || 'No remote target selected.';
    els.fxConnectionLabel.title = els.fxConnectionLabel.textContent;
    return;
  }
  const target = fxTargetLabel(proto, body);
  els.fxConnectionLabel.textContent = note ? `${target} · ${note}` : target;
  els.fxConnectionLabel.title = els.fxConnectionLabel.textContent;
}

function fxTargetLabel(proto, body) {
  return `${proto}://${body.username ? `${body.username}@` : ''}${body.host}:${body.port}`;
}

function fxTargetError(proto, body) {
  if (!body.host) return 'Please enter a host.';
  if (!Number.isInteger(body.port) || body.port < 1 || body.port > 65535) {
    return 'Port must be between 1 and 65535.';
  }
  if (state.fileTransfer.mode === 'ssh') {
    const session = (state.sessionsCache || []).find((item) => item.sessionId === body.sshSessionId);
    if (proto !== 'sftp' || !isConnectedSsh(session) || session.fileTransferReady === false) {
      return 'The selected SSH session is not available for file transfer.';
    }
    if (body.host !== session.host || body.port !== Number(session.sshPort || 22)
      || body.username !== (session.username || '')) {
      return 'The selected SSH session does not match the requested target.';
    }
  }
  return '';
}

function onFxTargetEdited() {
  state.fileTransfer.mode = 'manual';
  state.fileTransferSshSessionId = '';
  resetFxTargetView();
  updateFxConnectionStatus();
}

function invalidateFxPath(message) {
  state.fileTransfer.browseId++;
  state.fileTransfer.listedPath = '';
  renderFxTree([], message);
}

function resetFxTargetView(message = 'Connect and refresh to browse remote files.') {
  const fx = state.fileTransfer;
  fx.revision++;
  fx.browseId++;
  fx.listedPath = '';
  fx.selectedPath = '';
  fx.suggestedUploadRemote = '';
  if (els.fxCurrentPath) els.fxCurrentPath.value = '.';
  if (els.fxListPath) els.fxListPath.value = '.';
  if (els.fxFilter) els.fxFilter.value = '';
  if (els.fxUploadRemote) els.fxUploadRemote.value = '';
  if (els.fxDownloadRemote) els.fxDownloadRemote.value = '';
  if (els.fxDownloadLocal) els.fxDownloadLocal.value = '';
  if (els.fxDeleteRemote) els.fxDeleteRemote.value = '';
  [els.fxListOutput, els.fxUploadOutput, els.fxDownloadOutput, els.fxDeleteOutput].forEach((el) => {
    if (!el) return;
    el.textContent = '';
    el.classList.add('hidden');
  });
  renderFxTree([], message);
  suggestFxUploadPath();
}

async function fxBrowse(pathOverride = null) {
  const requestId = ++state.fileTransfer.browseId;
  const { proto, body } = fxBuildBody();
  const targetError = fxTargetError(proto, body);
  if (targetError) {
    renderFxTree([], targetError);
    showFxOutput(els.fxListOutput, targetError, 'error');
    return;
  }
  const pathValue = pathOverride ?? (els.fxCurrentPath?.value || els.fxListPath?.value || '.');
  body.path = String(pathValue || '.').trim() || '.';
  if (state.fileTransfer.listedPath !== body.path && els.fxFilter) els.fxFilter.value = '';
  state.fileTransfer.listedPath = '';
  if (els.fxCurrentPath) els.fxCurrentPath.value = body.path;
  if (els.fxListPath) els.fxListPath.value = body.path;
  renderFxTree([], 'Loading...');
  try {
    const result = await requestJsonWithTimeout(`/api/${proto}/list`, {
      method: 'POST',
      body,
      timeoutMessage: 'Directory listing timed out. Check the target and network.',
    }, 22000);
    if (requestId !== state.fileTransfer.browseId) return;
    if (!Array.isArray(result.entries)) throw new Error('The server returned an invalid directory listing.');
    if (els.fxCurrentPath) els.fxCurrentPath.value = result.path || body.path;
    if (els.fxListPath) els.fxListPath.value = result.path || body.path;
    state.fileTransfer.listedPath = result.path || body.path;
    renderFxTree(result.entries, '');
    showFxOutput(els.fxListOutput, formatFxListing(result.entries));
    suggestFxUploadPath();
  } catch (err) {
    if (requestId !== state.fileTransfer.browseId) return;
    const message = `Error: ${err.message}`;
    renderFxTree([], localizeFxOutput(message));
    showFxOutput(els.fxListOutput, message, 'error');
  }
}

function fxBrowseParent() {
  const current = (els.fxCurrentPath?.value || '.').trim() || '.';
  void fxBrowse(parentRemotePath(current));
}

async function fxList() {
  await fxBrowse((els.fxListPath?.value || '').trim() || '.');
}

function suggestFxUploadPath() {
  if (!els.fxUploadRemote) return;
  const current = els.fxUploadRemote.value.trim();
  if (current && current !== state.fileTransfer.suggestedUploadRemote) return;
  const filename = baseLocalName((els.fxUploadLocal?.value || '').trim());
  const directory = (els.fxCurrentPath?.value || '.').trim() || '.';
  const suggested = filename ? joinRemotePath(directory, filename) : '';
  els.fxUploadRemote.value = suggested;
  state.fileTransfer.suggestedUploadRemote = suggested;
}

async function chooseUploadLocalFile() {
  if (!window.probexDesktop?.showOpenDialog) {
    els.fxUploadLocal?.focus();
    return;
  }
  try {
    const result = await window.probexDesktop.showOpenDialog({
      title: 'Choose File to Upload',
      properties: ['openFile'],
      filters: [{ name: 'All Files', extensions: ['*'] }],
    });
    const filePath = result?.filePaths?.[0] || '';
    if (!filePath) return;
    if (els.fxUploadLocal) els.fxUploadLocal.value = filePath;
    suggestFxUploadPath();
  } catch (error) {
    showFxOutput(els.fxUploadOutput, `Error: ${error.message}`, 'error');
  }
}

async function chooseDownloadLocalFile() {
  const remotePath = (els.fxDownloadRemote?.value || '').trim();
  if (!window.probexDesktop?.showSaveDialog) {
    els.fxDownloadLocal?.focus();
    return;
  }
  try {
    const result = await window.probexDesktop.showSaveDialog({
      title: 'Save Downloaded File',
      defaultPath: remotePath ? baseRemoteName(remotePath) : 'download.bin',
      filters: [{ name: 'All Files', extensions: ['*'] }],
    });
    const filePath = result?.filePath || '';
    if (!filePath) return;
    if (els.fxDownloadLocal) els.fxDownloadLocal.value = filePath;
  } catch (error) {
    showFxOutput(els.fxDownloadOutput, `Error: ${error.message}`, 'error');
  }
}

async function fxUpload() {
  if (state.fileTransfer.busy) return;
  const { proto, body } = fxBuildBody();
  const localPath = (els.fxUploadLocal?.value || '').trim();
  const remotePath = (els.fxUploadRemote?.value || '').trim();
  const targetError = fxTargetError(proto, body);
  if (targetError || !localPath || !remotePath) {
    showFxOutput(els.fxUploadOutput, targetError || 'Please fill host, local path, and remote path.', 'error');
    return;
  }
  body.localPath = localPath;
  body.remotePath = remotePath;
  const revision = state.fileTransfer.revision;
  const browseId = state.fileTransfer.browseId;
  setFxBusy('upload');
  try {
    if (!confirmFxUpload(proto, body)) return;
    els.fxUploadOutput?.classList.add('hidden');
    setFxTransferProgress('upload', true, null, fxTargetLabel(proto, body));
    const result = await streamFxTransfer('upload', proto, body);
    showFxOperationOutput(els.fxUploadOutput, result.output || 'Upload successful.', 'success', proto, body, revision);
    if (revision === state.fileTransfer.revision && browseId === state.fileTransfer.browseId) {
      await fxBrowse(els.fxCurrentPath?.value || '.');
    }
  } catch (err) {
    showFxOperationOutput(els.fxUploadOutput, `Error: ${err.message}`, 'error', proto, body, revision);
  } finally {
    setFxTransferProgress('upload', false);
    setFxBusy('');
  }
}

async function fxDownload() {
  if (state.fileTransfer.busy) return;
  const { proto, body } = fxBuildBody();
  const remotePath = (els.fxDownloadRemote?.value || '').trim();
  const localPath = (els.fxDownloadLocal?.value || '').trim();
  const targetError = fxTargetError(proto, body);
  if (targetError || !remotePath || !localPath) {
    showFxOutput(els.fxDownloadOutput, targetError || 'Please fill host, remote path, and local path.', 'error');
    return;
  }
  body.remotePath = remotePath;
  body.localPath = localPath;
  const revision = state.fileTransfer.revision;
  setFxBusy('download');
  try {
    if (!(await confirmFxDownloadDestination(localPath))) return;
    if (revision !== state.fileTransfer.revision) {
      throw new Error('The transfer target changed. Review the paths and try again.');
    }
    els.fxDownloadOutput?.classList.add('hidden');
    setFxTransferProgress('download', true, null, fxTargetLabel(proto, body));
    const result = await streamFxTransfer('download', proto, body);
    showFxOperationOutput(els.fxDownloadOutput, result.output || 'Download successful.', 'success', proto, body, revision);
  } catch (err) {
    showFxOperationOutput(els.fxDownloadOutput, `Error: ${err.message}`, 'error', proto, body, revision);
  } finally {
    setFxTransferProgress('download', false);
    setFxBusy('');
  }
}

function comparableFxPath(value) {
  const path = String(value || '.').trim();
  const normalized = path.replace(/^\.\//, '').replace(/\/+$/, '');
  return normalized || (path.startsWith('/') ? '/' : '.');
}

function confirmFxUpload(proto, body) {
  const parent = parentRemotePath(body.remotePath);
  const hasListing = state.fileTransfer.listedPath
    && comparableFxPath(state.fileTransfer.listedPath) === comparableFxPath(parent);
  const existing = hasListing && state.fileTransfer.entries.find((entry) => (
    comparableFxPath(entry.path) === comparableFxPath(body.remotePath)
  ));
  if (existing?.isDir) throw new Error('The remote destination is a folder. Choose a file path.');
  if (existing) {
    return window.confirm(`Replace remote file ${body.remotePath} on ${fxTargetLabel(proto, body)}?`);
  }
  if (!hasListing) {
    return window.confirm(`Upload to ${fxTargetLabel(proto, body)} at ${body.remotePath}? Existing files may be replaced.`);
  }
  return true;
}

async function confirmFxDownloadDestination(localPath) {
  if (!window.probexDesktop?.statPaths) {
    return window.confirm(`Download to ${localPath}? An existing file will be replaced.`);
  }
  const stats = await checkLocalPaths([localPath]);
  if (stats[0].isDir) throw new Error('The local destination is a folder. Choose a file path.');
  return !stats[0].exists || window.confirm(`Replace existing local file ${localPath}?`);
}

async function checkLocalPaths(paths) {
  const stats = await window.probexDesktop.statPaths(paths);
  if (!Array.isArray(stats) || stats.length !== paths.length) throw new Error('Could not check local paths.');
  stats.forEach((stat, index) => {
    if (stat?.error) throw new Error(`Could not check local path ${paths[index]}: ${stat.error}`);
    if (!stat || typeof stat.exists !== 'boolean' || typeof stat.isDir !== 'boolean') {
      throw new Error('Could not check local paths.');
    }
  });
  return stats;
}

function setFxBusy(kind) {
  state.fileTransfer.busy = kind;
  const busy = Boolean(kind);
  [
    els.fxHost, els.fxPort, els.fxUser, els.fxPassword, els.fxKeyFile, els.fxStrictCheck, els.fxPassive,
    els.fxUseActiveSsh, els.fxCurrentPath, els.fxFilter, els.fxRefreshBtn, els.fxUpBtn, els.fxListPath,
    els.fxListBtn, els.fxUploadLocal, els.fxUploadRemote, els.fxUploadLocalBrowse, els.fxUploadBtn,
    els.fxDownloadRemote, els.fxDownloadLocal, els.fxDownloadLocalBrowse, els.fxDownloadBtn,
    els.fxDeleteRemote, els.fxDeleteBtn,
  ].forEach((el) => { if (el) el.disabled = busy; });
  document.querySelectorAll('[data-xfer-proto]').forEach((tab) => { tab.disabled = busy; });
  els.fxTree?.querySelectorAll('.fx-tree-row').forEach((row) => { row.disabled = busy; });
  els.fxTree?.setAttribute('aria-busy', String(busy));
  if (els.fxDeleteBtn) els.fxDeleteBtn.textContent = kind === 'delete' ? 'Deleting…' : 'Delete';
}

async function streamFxTransfer(kind, proto, body) {
  const result = await streamSse(`/api/${proto}/${kind}-stream`, body, {
    controller: new AbortController(),
    onEvent(event, data) {
      if (event === 'progress') setFxTransferProgress(kind, true, data, fxTargetLabel(proto, body));
    },
  });
  const terminal = result.events.find((item) => ['done', 'cancelled', 'error'].includes(item.event));
  if (terminal?.event === 'error') throw new Error(terminal.data?.message || 'Transfer failed.');
  if (terminal?.event === 'cancelled') throw new Error('Transfer was interrupted; the destination may be incomplete.');
  if (terminal?.event !== 'done' || terminal.data?.ok !== true) {
    throw new Error('Transfer ended without confirmation. Check the destination before retrying.');
  }
  return terminal.data;
}

function setFxTransferProgress(kind, active, data = null, target = '') {
  const isUpload = kind === 'upload';
  const progress = isUpload ? els.fxUploadProgress : els.fxDownloadProgress;
  progress?.classList.toggle('hidden', !active);
  if (!active || !progress) return;
  const done = Number(data?.bytesDone);
  const total = Number(data?.bytesTotal);
  const known = Number.isFinite(done) && done >= 0 && Number.isFinite(total) && total > 0;
  const percent = known ? Math.max(0, Math.min(100, Math.floor(done / total * 100))) : 0;
  progress.classList.toggle('is-indeterminate', !known);
  const bar = progress.querySelector('.fx-progress-bar');
  if (bar) bar.style.width = known ? `${percent}%` : '';
  if (known) progress.setAttribute('aria-valuenow', String(percent));
  else progress.removeAttribute('aria-valuenow');
  const labelEl = progress?.querySelector('span');
  if (labelEl) {
    const verb = isUpload ? 'Uploading' : 'Downloading';
    labelEl.textContent = known
      ? `${verb} ${formatByteSize(done)} / ${formatByteSize(total)} · ${percent}%`
      : Number.isFinite(done) && done > 0
        ? `${verb} ${formatByteSize(done)} · total unknown`
        : isUpload ? 'Starting upload…' : 'Starting download…';
  }
  const targetEl = progress.querySelector('.fx-progress-target');
  if (targetEl) {
    targetEl.textContent = target;
    targetEl.title = target;
  }
}

async function fxDelete() {
  if (state.fileTransfer.busy) return;
  const { proto, body } = fxBuildBody();
  const remotePath = (els.fxDeleteRemote?.value || '').trim();
  const targetError = fxTargetError(proto, body);
  if (targetError || !remotePath) {
    showFxOutput(els.fxDeleteOutput, targetError || 'Please fill host and remote path.', 'error');
    return;
  }
  if (!window.confirm(`Delete ${remotePath} from ${fxTargetLabel(proto, body)}? This cannot be undone.`)) return;
  body.remotePath = remotePath;
  const revision = state.fileTransfer.revision;
  const browseId = state.fileTransfer.browseId;
  setFxBusy('delete');
  try {
    const result = await requestJsonWithTimeout(`/api/${proto}/delete`, {
      method: 'POST',
      body,
      timeoutMessage: 'Delete timed out. Check the remote path before retrying.',
    }, 60000);
    if (result.ok !== true) throw new Error('The server did not confirm deletion.');
    showFxOperationOutput(els.fxDeleteOutput, result.output || 'Delete successful.', 'success', proto, body, revision);
    if (revision === state.fileTransfer.revision && browseId === state.fileTransfer.browseId) {
      if (els.fxDeleteRemote) els.fxDeleteRemote.value = '';
      if (els.fxDownloadRemote?.value === remotePath) {
        els.fxDownloadRemote.value = '';
        if (els.fxDownloadLocal) els.fxDownloadLocal.value = '';
      }
      await fxBrowse(els.fxCurrentPath?.value || '.');
    }
  } catch (err) {
    showFxOperationOutput(els.fxDeleteOutput, `Error: ${err.message}`, 'error', proto, body, revision);
  } finally {
    setFxBusy('');
  }
}

function showFxOutput(el, text, tone = '') {
  if (!el) return;
  el.textContent = localizeFxOutput(text);
  el.classList.toggle('is-error', tone === 'error');
  el.classList.toggle('is-success', tone === 'success');
  el.classList.remove('hidden');
}

function showFxOperationOutput(el, text, tone, proto, body, revision) {
  showFxOutput(el, text, tone);
  if (el && revision !== state.fileTransfer.revision) {
    const label = window.probexI18n?.t?.('Operation target:') ?? 'Operation target:';
    el.textContent += `\n${label} ${fxTargetLabel(proto, body)} · ${body.remotePath}`;
  }
}

function localizeFxOutput(text) {
  const translate = (value) => window.probexI18n?.t?.(value) ?? value;
  const value = String(text || '');
  if (value.startsWith('Error: ')) return `${translate('Error:')} ${translate(value.slice(7))}`;
  return translate(value);
}

function renderFxTree(entries, message) {
  const fx = state.fileTransfer;
  fx.entries = Array.isArray(entries) ? entries : [];
  fx.message = message || '';
  if (!fx.entries.some((entry) => String(entry.path || '') === fx.selectedPath)) fx.selectedPath = '';
  renderFxTreeRows();
}

function renderFxTreeRows() {
  if (!els.fxTree) return;
  const fx = state.fileTransfer;
  const items = fx.entries;
  const filter = (els.fxFilter?.value || '').trim().toLocaleLowerCase();
  const visible = items.filter((entry) => baseRemoteName(entry.path || '').toLocaleLowerCase().includes(filter));
  visible.sort((a, b) => Number(Boolean(b.isDir)) - Number(Boolean(a.isDir))
    || baseRemoteName(a.path || '').localeCompare(baseRemoteName(b.path || ''), undefined, { numeric: true, sensitivity: 'base' }));
  if (els.fxTreeCount) els.fxTreeCount.textContent = fx.message ? '' : `${visible.length} / ${items.length} items`;
  updateFxSelection();
  if (fx.message) {
    els.fxTree.innerHTML = `<div class="fx-tree-empty">${escapeHtml(fx.message)}</div>`;
    return;
  }
  if (!visible.length) {
    const message = items.length ? 'No matching files.' : 'No files in this directory.';
    els.fxTree.innerHTML = `<div class="fx-tree-empty">${message}</div>`;
    return;
  }
  els.fxTree.innerHTML = '';
  visible.forEach((entry) => {
    const pathValue = String(entry.path || '');
    const row = document.createElement('button');
    row.type = 'button';
    row.className = 'fx-tree-row' + (entry.isDir ? ' is-dir' : ' is-file');
    row.dataset.path = pathValue;
    row.title = pathValue;
    row.disabled = Boolean(fx.busy);
    row.classList.toggle('is-selected', fx.selectedPath === pathValue);
    row.setAttribute('aria-pressed', String(fx.selectedPath === pathValue));
    row.innerHTML = `
      <span class="fx-tree-icon">${renderMaterialFileIcon(entry)}</span>
      <span class="fx-tree-name">${escapeHtml(baseRemoteName(pathValue))}</span>
      <span class="fx-tree-meta">${escapeHtml(formatFxMeta(entry))}</span>
    `;
    row.addEventListener('click', () => selectFxEntry(entry));
    const open = () => {
      selectFxEntry(entry);
      if (entry.isDir) void fxBrowse(pathValue);
      else {
        const target = fxBuildBody();
        const error = fxTargetError(target.proto, target.body);
        if (error) showFxOutput(els.fxDownloadOutput, error, 'error');
        else if (target.proto === 'sftp') void openFileInEditor(pathValue, target);
        else showFxOutput(els.fxDownloadOutput, 'The editor supports SFTP files only. Select a local destination to download this file.');
      }
    };
    row.addEventListener('dblclick', open);
    row.addEventListener('keydown', (event) => {
      if (event.key === 'Enter') { event.preventDefault(); open(); }
    });
    els.fxTree.appendChild(row);
  });
}

function selectFxEntry(entry) {
  const remotePath = String(entry.path || '');
  if (!remotePath) return;
  state.fileTransfer.selectedPath = remotePath;
  updateFxSelection();
  if (entry.isDir) {
    if (els.fxDownloadRemote) els.fxDownloadRemote.value = '';
    if (els.fxDownloadLocal) els.fxDownloadLocal.value = '';
    if (els.fxDeleteRemote) els.fxDeleteRemote.value = '';
    return;
  }
  const previous = (els.fxDownloadRemote?.value || '').trim();
  if (previous && previous !== remotePath && els.fxDownloadLocal) els.fxDownloadLocal.value = '';
  if (els.fxDownloadRemote) els.fxDownloadRemote.value = remotePath;
  if (els.fxDeleteRemote) els.fxDeleteRemote.value = remotePath;
}

function updateFxSelection() {
  const selected = state.fileTransfer.selectedPath;
  if (els.fxSelection) els.fxSelection.textContent = selected ? `Selected: ${selected}` : 'No item selected.';
  els.fxTree?.querySelectorAll('.fx-tree-row').forEach((row) => {
    const active = row.dataset.path === selected;
    row.classList.toggle('is-selected', active);
    row.setAttribute('aria-pressed', String(active));
  });
}

function formatFxListing(entries) {
  const items = Array.isArray(entries) ? entries : [];
  if (!items.length) return 'No files.';
  return items.map((entry) => {
    const kind = entry.isDir ? 'dir ' : 'file';
    const size = entry.size === null || entry.size === undefined ? '' : String(entry.size).padStart(8, ' ');
    return `${kind}  ${entry.path}${size ? '  ' + size : ''}`;
  }).join('\n');
}

function formatFxMeta(entry) {
  if (entry.isDir) return 'Folder';
  if (entry.size === null || entry.size === undefined) return '';
  const size = Number(entry.size);
  if (!Number.isFinite(size)) return '';
  if (size >= 1024 * 1024) return `${(size / 1024 / 1024).toFixed(1)} MB`;
  if (size >= 1024) return `${(size / 1024).toFixed(1)} KB`;
  return `${size} B`;
}

function parentRemotePath(value) {
  const pathValue = String(value || '.').replace(/\/+$/, '');
  if (!pathValue || pathValue === '.' || pathValue === '/') return pathValue === '/' ? '/' : '.';
  const idx = pathValue.lastIndexOf('/');
  if (idx <= 0) return pathValue.startsWith('/') ? '/' : '.';
  return pathValue.slice(0, idx);
}

function baseRemoteName(value) {
  const pathValue = String(value || '').replace(/\/+$/, '');
  if (!pathValue || pathValue === '/') return pathValue || '/';
  const idx = pathValue.lastIndexOf('/');
  return idx >= 0 ? pathValue.slice(idx + 1) : pathValue;
}

function baseLocalName(value) {
  const normalized = String(value || '').replace(/\\/g, '/');
  return normalized ? baseRemoteName(normalized) : '';
}

function joinRemotePath(dir, name) {
  const filename = String(name || '').trim();
  if (!filename) return String(dir || '.');
  const base = String(dir || '.').trim();
  if (base === '.' || !base) return filename;
  if (base === '/') return `/${filename}`;
  return `${base.replace(/\/+$/, '')}/${filename}`;
}

function appendBoundedText(base, value, addNewline, maxChars) {
  const lhs = String(base || '');
  const rhs = String(value || '');
  const joined = lhs + (lhs && addNewline ? '\n' : '') + rhs;
  return clampTextBuffer(joined, maxChars);
}

function clampTextBuffer(text, maxChars) {
  const value = String(text || '');
  const limit = Math.max(4096, Number(maxChars) || 0);
  if (value.length <= limit) {
    return value;
  }
  const trimmed = value.slice(value.length - limit);
  const firstBreak = trimmed.indexOf('\n');
  return firstBreak >= 0 ? trimmed.slice(firstBreak + 1) : trimmed;
}

// One streaming decoder per session, so a multi-byte UTF-8 character split
// across two chunks is still decoded as one character.
const sessionByteDecoders = new Map();

function decodeSessionBytes(sessionId, bytes) {
  let decoder = sessionByteDecoders.get(sessionId);
  if (!decoder) {
    decoder = new TextDecoder('utf-8', { fatal: false });
    sessionByteDecoders.set(sessionId, decoder);
  }
  return decoder.decode(bytes, { stream: true });
}

function decodeBase64Utf8(value) {
  const raw = atob(value);
  const bytes = Uint8Array.from(raw, (char) => char.charCodeAt(0));
  return new TextDecoder('utf-8', { fatal: false }).decode(bytes);
}

function toBase64Utf8(value) {
  const bytes = new TextEncoder().encode(String(value || ''));
  let binary = '';
  for (let i = 0; i < bytes.length; i += 1) {
    binary += String.fromCharCode(bytes[i]);
  }
  return btoa(binary);
}

function escapeHtml(value) {
  return String(value)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

// ── Icon set ─────────────────────────────────────────────────
// Every glyph in the shell is a <symbol> in the sprite at the top of
// index.html, referenced as <svg class="icon"><use href="#i-name"/></svg>.
// `iconMarkup` builds one for the HTML templates below; `setButtonIcon` swaps
// the reference on an already-rendered button. Both exist because the old code
// wrote glyphs into `textContent`, which silently wiped anything else the
// button held.
function iconMarkup(name, extraClass) {
  const cls = extraClass ? `icon ${extraClass}` : 'icon';
  return `<svg class="${cls}" aria-hidden="true"><use href="#i-${name}"/></svg>`;
}

function setButtonIcon(button, name) {
  if (!button) { return; }
  const use = typeof button.querySelector === 'function' ? button.querySelector('use') : null;
  if (!use) { return; }
  use.setAttribute('href', `#i-${name}`);
}


// ═══════════════════════════════════════════════════════════════
//  Decode Popup — numeral base conversion on hover/selection
// ═══════════════════════════════════════════════════════════════

// ── Utilities ────────────────────────────────────────────────
function toBinString(value, bitWidth) {
  let bin = BigInt(value).toString(2);
  if (bin.length > bitWidth) { bin = bin.slice(bin.length - bitWidth); }
  while (bin.length < bitWidth) { bin = '0' + bin; }
  const parts = [];
  for (let i = 0; i < bin.length; i += 4) { parts.push(bin.substring(i, i + 4)); }
  return parts.join(' ');
}

function inferBitWidth(value) {
  if (value <= 255n) { return 8; }
  if (value <= 65535n) { return 16; }
  const bits = BigInt(value).toString(2).length;
  return Math.max(32, Math.ceil(bits / 4) * 4);
}

function parseBigIntBase(text, base) {
  const digits = String(text || '').toUpperCase();
  let result = 0n;
  const radix = BigInt(base);
  for (let i = 0; i < digits.length; i++) {
    const code = digits.charCodeAt(i);
    const digit = code >= 48 && code <= 57 ? code - 48 : code - 55;
    if (digit < 0 || digit >= base) { return null; }
    result = result * radix + BigInt(digit);
  }
  return result;
}

function formatSignedInt(value, bitWidth) {
  const mask = (1n << BigInt(bitWidth)) - 1n;
  const unsigned = value & mask;
  const signBit = 1n << BigInt(bitWidth - 1);
  if (unsigned & signBit) {
    const signed = unsigned - (1n << BigInt(bitWidth));
    return signed.toString(10);
  }
  return unsigned.toString(10);
}

function formatNumeralInterpretation(label, value) {
  const bw = inferBitWidth(value);
  const lines = [];
  if (label !== 'BIN') { lines.push('BIN: ' + toBinString(value, bw)); }
  if (label !== 'HEX') { lines.push('HEX: 0x' + value.toString(16).toUpperCase()); }
  if (label !== 'DEC') { lines.push('DEC: ' + value.toString(10)); }
  // Signed interpretations
  const signedParts = [];
  if (bw <= 32) {
    for (const w of [8, 16, 32]) {
      if (w >= bw) { signedParts.push('i' + w + ': ' + formatSignedInt(value, w)); }
    }
  }
  if (signedParts.length) { lines.push(signedParts.join('  ')); }
  return { label: label, main: lines.join('\n'), signed: signedParts.join('  ') };
}

function previewValues(values, formatter) {
  let preview = values.slice(0, 64).map(formatter).join(', ');
  if (values.length > 64) { preview += ', ...'; }
  return preview;
}

function formatNumeralListInterpretation(label, values) {
  const lines = ['As ' + label];
  if (label !== 'BIN') {
    lines.push('BIN: ' + previewValues(values, (v) => toBinString(v, inferBitWidth(v))));
  }
  if (label !== 'HEX') {
    lines.push('HEX: ' + previewValues(values, (v) => '0x' + v.toString(16).toUpperCase()));
  }
  if (label !== 'DEC') {
    lines.push('DEC: ' + previewValues(values, (v) => v.toString(10)));
  }
  return lines.join('\n');
}

function formatHexList(hexTokens, values) {
  const byteLike = hexTokens.every((t) => t.length <= 2);
  let hexPreview = hexTokens.slice(0, 64).map((t) => t.padStart(byteLike ? 2 : t.length, '0')).join(' ');
  if (hexTokens.length > 64) { hexPreview += ' ...'; }
  const lines = [
    'Count: ' + hexTokens.length,
    'Hex: ' + hexPreview,
    'Dec: ' + previewValues(values, (v) => v.toString(10)),
  ];
  if (byteLike) {
    let ascii = values.slice(0, 64).map((v) => {
      const code = Number(v);
      return code >= 32 && code <= 126 ? String.fromCharCode(code) : '.';
    }).join('');
    if (values.length > 64) { ascii += '...'; }
    lines.push('ASCII: ' + ascii);
  }
  return { type: byteLike ? 'HEX bytes' : 'HEX list', text: lines.join('\n'), signed: '' };
}

// ── Decoders ─────────────────────────────────────────────────
function numeralDecode(text) {
  const trimmed = text.trim().replace(/\r?\n/g, ' ');
  const tokens = trimmed.split(/[\s,;]+/).filter(Boolean);
  if (!tokens.length) { return null; }

  // Multi-token sequences
  if (tokens.length > 1) {
    const allHexPrefixed = tokens.every((t) => /^0[xX][0-9A-Fa-f]+$/.test(t));
    const allBinPrefixed = tokens.every((t) => /^0[bB][01]+$/.test(t));
    const allRawBinary = tokens.every((t) => /^[01]{4,}$/.test(t));
    const allDecimal = tokens.every((t) => /^\d+$/.test(t));
    const allBareHexWithLetters = tokens.every((t) => /^[0-9A-Fa-f]+$/.test(t))
      && tokens.some((t) => /[A-Fa-f]/.test(t));
    const allByteLikeBareHex = tokens.every((t) => /^[0-9A-Fa-f]{1,2}$/.test(t));

    if (allBinPrefixed) {
      const vals = tokens.map((t) => parseBigIntBase(t.substring(2), 2));
      if (vals.some((v) => v === null)) { return null; }
      return { type: 'BIN list', text: formatNumeralListInterpretation('BIN', vals), signed: '' };
    }
    if (allRawBinary) {
      const asBin = tokens.map((t) => parseBigIntBase(t, 2));
      const asDec = tokens.map((t) => parseBigIntBase(t, 10));
      if (asBin.some((v) => v === null) || asDec.some((v) => v === null)) { return null; }
      return {
        type: 'Number list',
        text: ['Count: ' + tokens.length, formatNumeralListInterpretation('BIN', asBin), formatNumeralListInterpretation('DEC', asDec)].join('\n\n'),
        signed: '',
      };
    }
    if (allHexPrefixed || allBareHexWithLetters || allByteLikeBareHex) {
      const hTokens = tokens.map((t) => t.replace(/^0[xX]/, '').toUpperCase());
      const hVals = hTokens.map((t) => parseBigIntBase(t, 16));
      if (hVals.some((v) => v === null)) { return null; }
      return formatHexList(hTokens, hVals);
    }
    if (allDecimal) {
      const dVals = tokens.map((t) => parseBigIntBase(t, 10));
      if (dVals.some((v) => v === null)) { return null; }
      return { type: 'DEC list', text: ['Count: ' + tokens.length, formatNumeralListInterpretation('DEC', dVals)].join('\n'), signed: '' };
    }
    return null;
  }

  // Single value
  const input = tokens[0];
  let interpretations = [];

  if (/^0[xX][0-9A-Fa-f]+$/.test(input)) {
    interpretations.push({ label: 'HEX', value: parseBigIntBase(input.substring(2), 16) });
  } else if (/^0[bB][01]+$/.test(input)) {
    interpretations.push({ label: 'BIN', value: parseBigIntBase(input.substring(2), 2) });
  } else if (/^[01]{4,}$/.test(input)) {
    // Ambiguous: binary or decimal — show both
    interpretations.push({ label: 'BIN', value: parseBigIntBase(input, 2) });
    interpretations.push({ label: 'DEC', value: parseBigIntBase(input, 10) });
  } else if (/^[0-9A-Fa-f]+$/.test(input) && /[A-Fa-f]/.test(input)) {
    interpretations.push({ label: 'HEX', value: parseBigIntBase(input, 16) });
  } else if (/^\d+$/.test(input)) {
    interpretations.push({ label: 'DEC', value: parseBigIntBase(input, 10) });
  } else {
    return null;
  }

  interpretations = interpretations.filter((item) => item.value !== null);
  if (!interpretations.length) { return null; }

  const results = interpretations.map((item) => formatNumeralInterpretation(item.label, item.value));
  return {
    type: results.length > 1 ? 'Number' : results[0].label,
    text: results.map((r) => r.main).join('\n\n'),
    signed: results.map((r) => r.signed).filter(Boolean).join('  '),
  };
}

function timestampDecode(text) {
  const trimmed = text.trim();
  const match = trimmed.match(/^(\d{10})$/);
  if (!match) { return null; }
  const ts = parseInt(match[1], 10);
  if (ts < 946684800 || ts > 4102444800) { return null; }
  const d = new Date(ts * 1000);
  const pad = (n) => n < 10 ? '0' + n : '' + n;
  const utc = d.getUTCFullYear() + '-' + pad(d.getUTCMonth() + 1) + '-' + pad(d.getUTCDate())
    + ' ' + pad(d.getUTCHours()) + ':' + pad(d.getUTCMinutes()) + ':' + pad(d.getUTCSeconds()) + ' UTC';
  const local = d.getFullYear() + '-' + pad(d.getMonth() + 1) + '-' + pad(d.getDate())
    + ' ' + pad(d.getHours()) + ':' + pad(d.getMinutes()) + ':' + pad(d.getSeconds()) + ' Local';
  return { type: 'Timestamp', text: utc + '\n' + local, signed: '' };
}

function decodeSelected(text) {
  const input = text.length > 200 ? text.substring(0, 200) : text;
  const decoders = [numeralDecode, timestampDecode];
  const results = [];
  for (const decoder of decoders) {
    const result = decoder(input);
    if (result) { results.push(result); }
  }
  return results;
}

// ── Popup management ─────────────────────────────────────────
let decodePopupMode = '';
let decodePopupPinned = false;
let lastHoverToken = '';
let lastDecodePointer = null;
let decodePopupDrag = { active: false, startX: 0, startY: 0, origLeft: 0, origTop: 0 };
const DECODE_POPUP_EDGE = 8;
const DECODE_POPUP_GAP = 12;

function buildDecodeResultHtml(results) {
  let html = '';
  for (const r of results) {
    html += '<div class="decode-row">';
    html += '<span class="decode-label">' + escapeHtml(r.type) + '</span>';
    html += '<span class="decode-value">' + escapeHtml(r.text).replace(/\n/g, '<br>') + '</span>';
    html += '<button class="decode-copy-btn" data-copy="' + escapeHtml(r.text) + '" title="Copy value">' + iconMarkup('copy') + '</button>';
    html += '</div>';
  }
  return html;
}

function clampDecodePopupPosition(left, top, popupW, popupH) {
  const viewportW = Math.max(0, window.innerWidth || document.documentElement?.clientWidth || 0);
  const viewportH = Math.max(0, window.innerHeight || document.documentElement?.clientHeight || 0);
  const maxLeft = Math.max(DECODE_POPUP_EDGE, viewportW - popupW - DECODE_POPUP_EDGE);
  const maxTop = Math.max(DECODE_POPUP_EDGE, viewportH - popupH - DECODE_POPUP_EDGE);
  return {
    left: Math.min(maxLeft, Math.max(DECODE_POPUP_EDGE, left)),
    top: Math.min(maxTop, Math.max(DECODE_POPUP_EDGE, top)),
  };
}

function positionDecodePopupAtPointer(x, y, popupW, popupH) {
  let left = x + DECODE_POPUP_GAP;
  let top = y - popupH - DECODE_POPUP_EDGE;
  if (top < DECODE_POPUP_EDGE) { top = y + DECODE_POPUP_GAP; }
  return clampDecodePopupPosition(left, top, popupW, popupH);
}

function showDecodePopup(results, x, y, mode) {
  if (!els.decodePopup || !els.decodePopupResults) { return; }
  els.decodePopupResults.innerHTML = buildDecodeResultHtml(results);
  els.decodePopup.classList.remove('hidden');
  els.decodePopup.style.display = 'block';
  decodePopupMode = mode || '';

  const popupW = els.decodePopup.offsetWidth || 220;
  const popupH = els.decodePopup.offsetHeight || 60;
  const { left, top } = positionDecodePopupAtPointer(x, y, popupW, popupH);
  els.decodePopup.style.left = left + 'px';
  els.decodePopup.style.top = top + 'px';
}

function hideDecodePopup(force) {
  if (!force && decodePopupPinned) { return; }
  if (!els.decodePopup) { return; }
  els.decodePopup.style.display = 'none';
  els.decodePopup.classList.add('hidden');
  decodePopupMode = '';
  lastHoverToken = '';
}

// ── Token extraction from terminal ───────────────────────────
function getCellSize() {
  if (xterm && xterm._core && xterm._core._renderService) {
    const cell = xterm._core._renderService.dimensions.css.cell;
    if (cell && cell.width > 0 && cell.height > 0) { return cell; }
  }
  const el = els.xtermHost;
  if (!el) { return { width: 8, height: 17 }; }
  const measure = document.createElement('span');
  measure.textContent = 'W';
  measure.style.cssText = 'position:absolute;visibility:hidden;font-family:var(--mono);font-size:12px;';
  el.appendChild(measure);
  const rect = measure.getBoundingClientRect();
  measure.remove();
  return { width: rect.width || 8, height: rect.height || 17 };
}

function getFirstVisibleBufferRow() {
  if (!xterm || !xterm.buffer) { return 0; }
  const buffer = xterm.buffer.active;
  const maxFirst = Math.max(0, buffer.length - xterm.rows);
  if (typeof buffer.viewportY === 'number') {
    const origin = Math.max(0, (buffer.baseY || 0) - maxFirst);
    return Math.max(0, Math.min(maxFirst, buffer.viewportY - origin));
  }
  if (xtermViewportEl) {
    return Math.max(0, Math.min(maxFirst, Math.floor(xtermViewportEl.scrollTop / (state.xtermCellHeight || 15))));
  }
  return 0;
}

function findNumeralTokenAtColumn(text, col) {
  const value = String(text || '');
  const pattern = /0[xX][0-9A-Fa-f]{1,16}|0[bB][01]+|\b[0-9A-Fa-f]*[A-Fa-f][0-9A-Fa-f]{1,15}\b|\b[01]{4,}\b|\b\d+\b/g;
  let match;
  while ((match = pattern.exec(value)) !== null) {
    const start = match.index;
    const end = start + match[0].length;
    if (col >= start && col <= end) {
      return match[0];
    }
  }
  return '';
}

function getNumeralTokenAtMouse(event) {
  if (!xterm || !xterm.buffer) { return ''; }
  const cell = getCellSize();
  if (!cell.width || !cell.height) { return ''; }
  const terminalEl = els.xtermHost;
  if (!terminalEl) { return ''; }
  const rect = terminalEl.getBoundingClientRect();
  const style = window.getComputedStyle(terminalEl);
  const x = event.clientX - rect.left - parseFloat(style.paddingLeft || '0');
  const y = event.clientY - rect.top - parseFloat(style.paddingTop || '0');
  if (x < 0 || y < 0) { return ''; }
  const col = Math.floor(x / cell.width);
  const row = getFirstVisibleBufferRow() + Math.floor(y / cell.height);
  const buffer = xterm.buffer.active;
  if (!buffer || row < 0 || row >= buffer.length) { return ''; }
  const line = buffer.getLine(row);
  if (!line) { return ''; }
  const text = line.translateToString ? line.translateToString(true) : line.translateBufferLineToString(true);
  return findNumeralTokenAtColumn(text, col);
}

// ── Trigger functions ────────────────────────────────────────
let hoverDecodeTimer = null;

function rememberDecodePointer(event) {
  if (!event || typeof event.clientX !== 'number' || typeof event.clientY !== 'number') { return; }
  lastDecodePointer = { x: event.clientX, y: event.clientY };
}

function tryDecodeHover(event) {
  if (!state.decodeEnabled || !event) { return; }
  if (xterm && typeof xterm.hasSelection === 'function' && xterm.hasSelection()) { return; }
  if (hoverDecodeTimer) { clearTimeout(hoverDecodeTimer); }

  hoverDecodeTimer = setTimeout(() => {
    hoverDecodeTimer = null;
    // A double-click can start this timer before xterm has committed the
    // selection. Re-check when it fires so the hover path cannot replace the
    // selection popup after the user has already chosen that interaction.
    if (xterm && typeof xterm.hasSelection === 'function' && xterm.hasSelection()) { return; }
    const token = getNumeralTokenAtMouse(event);
    if (!token) {
      if (decodePopupMode === 'hover') { hideDecodePopup(); }
      return;
    }
    if (token === lastHoverToken && decodePopupMode === 'hover'
      && els.decodePopup && els.decodePopup.style.display === 'block') {
      return;
    }
    const results = decodeSelected(token);
    if (results.length > 0) {
      lastHoverToken = token;
      showDecodePopup(results, event.clientX, event.clientY, 'hover');
    } else if (decodePopupMode === 'hover') {
      hideDecodePopup();
    }
  }, 150);
}

function tryDecodeSelection(event) {
  if (!state.decodeEnabled) { return; }
  setTimeout(() => {
    if (!xterm || typeof xterm.getSelection !== 'function') { return; }
    const sel = xterm.getSelection();
    if (!sel || sel.trim().length === 0) { return; }
    const eventPoint = event && typeof event.clientX === 'number'
      ? { x: event.clientX, y: event.clientY } : null;
    let point = eventPoint || lastDecodePointer;
    if (!point) {
      const el = els.xtermHost || document.body;
      const rect = el.getBoundingClientRect();
      point = { x: rect.left + Math.min(rect.width - 24, 220), y: rect.top + 24 };
    }
    const results = decodeSelected(sel);
    if (results.length > 0) {
      showDecodePopup(results, point.x, point.y, 'selection');
    }
  }, 40);
}

// ── Copy handler ─────────────────────────────────────────────
function handleDecodeCopyClick(event) {
  const btn = event.target.closest('.decode-copy-btn');
  if (!btn) { return; }
  const text = btn.getAttribute('data-copy') || '';
  navigator.clipboard.writeText(text).then(() => {
    btn.classList.add('copied');
    setButtonIcon(btn, 'check');
    setTimeout(() => {
      btn.classList.remove('copied');
      setButtonIcon(btn, 'copy');
    }, 1200);
  }).catch(() => { /* clipboard unavailable */ });
}

// ── Event wiring ─────────────────────────────────────────────
function bindDecodePopup() {
  if (!els.decodeToggleBtn) { return; }

  // Toggle button
  els.decodeToggleBtn.addEventListener('click', () => {
    state.decodeEnabled = !state.decodeEnabled;
    if (state.decodeEnabled) {
      els.decodeToggleBtn.classList.add('active');
      if (xterm && typeof xterm.focus === 'function') {
        try { xterm.focus(); } catch (e) { /* ignore */ }
      }
    } else {
      els.decodeToggleBtn.classList.remove('active');
      hideDecodePopup(true);
    }
  });

  // Hover on terminal
  if (els.xtermHost) {
    els.xtermHost.addEventListener('mousemove', (event) => {
      tryDecodeHover(event);
    });

    els.xtermHost.addEventListener('mousedown', rememberDecodePointer);

    els.xtermHost.addEventListener('mouseleave', (event) => {
      if (hoverDecodeTimer) { clearTimeout(hoverDecodeTimer); hoverDecodeTimer = null; }
      if (els.decodePopup?.contains(event.relatedTarget)) { return; }
      if (decodePopupMode === 'hover') { hideDecodePopup(); }
    });

    els.xtermHost.addEventListener('mouseup', (event) => {
      rememberDecodePointer(event);
      tryDecodeSelection(event);
    });
  }

  // xterm.js selection change
  if (xterm && typeof xterm.onSelectionChange === 'function') {
    xterm.onSelectionChange(() => { tryDecodeSelection(); });
  }

  // Close button
  if (els.decodePopupCloseBtn) {
    els.decodePopupCloseBtn.addEventListener('click', (event) => {
      event.stopPropagation();
      hideDecodePopup(true);
    });
  }

  // Pin button
  if (els.decodePopupPinBtn) {
    els.decodePopupPinBtn.addEventListener('click', (event) => {
      event.stopPropagation();
      decodePopupPinned = !decodePopupPinned;
      if (decodePopupPinned) {
        els.decodePopupPinBtn.classList.add('pinned');
        els.decodePopup.classList.add('pinned');
      } else {
        els.decodePopupPinBtn.classList.remove('pinned');
        els.decodePopup.classList.remove('pinned');
      }
    });
  }

  // Copy buttons inside popup
  if (els.decodePopupResults) {
    els.decodePopupResults.addEventListener('click', handleDecodeCopyClick);
  }

  // Hover popups live outside the terminal in the DOM, so moving onto the
  // popup leaves the host. Once there, keep the popup alive until the pointer
  // really leaves both surfaces; this is what makes pin, copy and drag usable.
  els.decodePopup.addEventListener('mouseleave', (event) => {
    if (decodePopupMode !== 'hover' || decodePopupPinned) { return; }
    if (els.xtermHost?.contains(event.relatedTarget)) { return; }
    hideDecodePopup();
  });

  // ── Drag popup by header ──────────────────────────────────
  if (els.decodePopup) {
    const header = els.decodePopup.querySelector('.decode-popup-header');
    let dragRaf = null;
    let dragPw = 220;
    let dragPh = 60;

    if (header) {
      header.addEventListener('mousedown', (event) => {
        if (event.target.closest('button')) { return; }
        event.preventDefault();
        const popupRect = els.decodePopup.getBoundingClientRect();
        dragPw = popupRect.width || 220;
        dragPh = popupRect.height || 60;
        decodePopupDrag.active = true;
        decodePopupDrag.startX = event.clientX;
        decodePopupDrag.startY = event.clientY;
        decodePopupDrag.origLeft = popupRect.left;
        decodePopupDrag.origTop = popupRect.top;
        els.decodePopup.style.cursor = 'grabbing';
      });
    }

    document.addEventListener('mousemove', (event) => {
      if (!decodePopupDrag.active) { return; }
      if (dragRaf) { return; }
      dragRaf = requestAnimationFrame(() => {
        dragRaf = null;
        const dx = event.clientX - decodePopupDrag.startX;
        const dy = event.clientY - decodePopupDrag.startY;
        const { left: newLeft, top: newTop } = clampDecodePopupPosition(
          decodePopupDrag.origLeft + dx,
          decodePopupDrag.origTop + dy,
          dragPw,
          dragPh,
        );
        els.decodePopup.style.left = newLeft + 'px';
        els.decodePopup.style.top = newTop + 'px';
      });
    });

    document.addEventListener('mouseup', () => {
      if (!decodePopupDrag.active) { return; }
      decodePopupDrag.active = false;
      els.decodePopup.style.cursor = '';
    });
  }

  // Escape key
  document.addEventListener('keydown', (event) => {
    if (event.key === 'Escape' && els.decodePopup && els.decodePopup.style.display === 'block') {
      hideDecodePopup();
    }
  });

  // Click outside (document-level)
  document.addEventListener('mouseup', (event) => {
    if (!els.decodePopup || !state.decodeEnabled) { return; }
    if (decodePopupPinned) { return; }
    if (event.target && els.decodePopup.contains(event.target)) { return; }
    // Let selection-based decode fire first, then dismiss if not used
    setTimeout(() => {
      if (decodePopupMode === 'hover' && els.decodePopup.style.display === 'block') {
        hideDecodePopup();
      }
    }, 60);
  });
}

function setValue(element, value) {
  if (element) {
    element.value = String(value);
  }
}

function setChecked(element, value) {
  if (element) {
    element.checked = value;
  }
}

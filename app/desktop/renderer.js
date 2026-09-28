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
const DEFAULT_SCROLLBACK = 20000;

// Terminal font size, mirroring `probex.webviewFontSize`. The desktop app has no
// host editor to inherit from, so unlike the extension the size is absolute and
// 12 — the value the constructor used to hardcode — stays the default.
const MIN_TERMINAL_FONT_SIZE = 8;
const MAX_TERMINAL_FONT_SIZE = 32;
const DEFAULT_TERMINAL_FONT_SIZE = 12;
const TERMINAL_FONT_SIZE_STEP = 1;

// Sidebar drag limits. The floor is not cosmetic: a session row carries three
// fixed-width icon buttons (open / retry / remove) plus a status dot, and only
// its name is allowed to give. A sidebar narrower than the floor clips those
// buttons off the right edge instead of reflowing the row, so the floor is what
// keeps them reachable. See resolveSidebarWidth().
const MIN_SIDEBAR_W = 180;
const MAX_SIDEBAR_W = 480;
const SIDEBAR_SNAP_CLOSE_W = 130; // dragged to or below this, the sidebar collapses
const SIDEBAR_SNAP_OPEN_DELTA = 24; // drag right this far to reopen a collapsed sidebar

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
];
// The rail button that owns a sidebar block instead of the main area. The other
// rail buttons are main-area modes and light `is-active`; this one lights the
// `is-sidebar-active` dot and must not claim the mode light (see
// bindActivityRail).
const RAIL_SIDEBAR_BLOCK = {
  explorer: 'sidebar-explorer',
};

// The rail buttons that set their own light. Explorer lights the
// `is-sidebar-active` dot from setBlockExpanded, and Sessions lights (or
// unlights, back to the main-area mode) with its drawer -- so bindActivityRail
// must not re-apply the clicked action over the top of them, or the click that
// closes the drawer would leave the Sessions button lit over an empty column.
const RAIL_SELF_LIT_ACTIONS = new Set(['sessions'].concat(Object.keys(RAIL_SIDEBAR_BLOCK)));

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
const MAX_DEVICE_TEXT_CHARS = 260000;
const MAX_AI_TRACE_TEXT_CHARS = 260000;
const UI_BUILD_ID = 'sidebar-port-picker-20260925-1';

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
  deviceText: '',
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
  activeTab: 'terminal',
  // Which sidebar block owns the column, or '' for the menu of headers. In
  // memory only: boot is always the menu, so there is nothing to restore and
  // nothing to persist (see setBlockExpanded).
  sidebarExpandedBlock: '',
  activeConsoleTab: 'output',
  aiPanelCollapsed: true,
  // AI drive mode. `aiAuthorized` is the switch the user flips; `agent` is the
  // task currently holding the port. Both are per-session and in memory only:
  // the grant dies with the session and with the app, so it can never be a
  // standing permission the user forgot they gave.
  aiAuthorized: false,
  agent: null,
  // The composer's placeholder as index.html wrote it, captured before the
  // first lock replaces it so restoring cannot drift from the markup.
  aiDrivePlaceholder: null,
  // Last line of agent narration, so the run's final `result` text -- usually
  // the same paragraph -- is not printed twice under two labels.
  agentLastMessage: '',
  // Handovers already announced. The exit handler is the only emitter today,
  // but a duplicate "AI 已交还" card would read as a second handover that never
  // happened, so the guarantee is made here rather than assumed.
  agentHandovers: new Set(),
  atPanelVisible: false,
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
  explorer: {
    roots: [],
    children: new Map(),
    expanded: new Set(),
    loading: new Set(),
    errors: new Map(),
    selectedPath: '',
  },
  sidebarCollapsed: false,
  activeTerminalKey: '',
  highlightRules: [],
  // Folded by default: an unfolded rule list dominates the settings page.
  highlightRulesCollapsed: true,
  highlightCarryLength: 128,
  // Decode popup
  decodeEnabled: false,
  // Log Monitor
  logMonitor: {
    enabled: false,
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
  // AI Assistant conversation history
  aiHistory: [],
  // Remote file editor
  editor: {
    open: false,
    path: '',
    content: '',
    savedContent: '',
    dirty: false,
    loading: false,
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
  portLeds: document.getElementById('port-leds'),
  panels: Array.from(document.querySelectorAll('[data-panel]')),
  analysisConsole: document.getElementById('analysis-console'),
  terminalInput: document.getElementById('terminal-input'),
  xtermHost: document.getElementById('xterm-host'),
  xtermLineNumbers: document.getElementById('xterm-line-numbers'),
  lineJumpBar: document.getElementById('line-jump-bar'),
  lineJumpInput: document.getElementById('line-jump-input'),
  lineJumpRange: document.getElementById('line-jump-range'),
  lineJumpGoBtn: document.getElementById('line-jump-go'),
  lineJumpCloseBtn: document.getElementById('line-jump-close'),
  lineJumpMarker: document.getElementById('line-jump-marker'),
  lineContextMenu: document.getElementById('line-context-menu'),
  clearLineSelectionHeadBtn: document.getElementById('clear-line-selection-head'),
  aiPanel: document.getElementById('ai-assistant-panel'),
  chatThread: document.getElementById('chat-thread'),
  aiToolSelect: document.getElementById('ai-tool-select'),
  aiQuestionInput: document.getElementById('ai-question-input'),
  aiSendBtn: document.getElementById('ai-send-btn'),
  ctxHw: document.getElementById('ctx-hw'),
  ctxLog: document.getElementById('ctx-log'),
  aiDriveToggle: document.getElementById('ai-drive-toggle'),
  aiAgentBanner: document.getElementById('ai-agent-banner'),
  aiAgentStop: document.getElementById('ai-agent-stop'),
  sendCommandBtn: document.getElementById('send-command'),
  consoleTabs: Array.from(document.querySelectorAll('[data-console-tab]')),
  toggleConsoleBtn: document.getElementById('toggle-console'),
  openPaletteBtn: document.getElementById('open-command-palette'),
  paletteShell: document.getElementById('command-palette'),
  paletteInput: document.getElementById('palette-input'),
  paletteList: document.getElementById('palette-list'),
  settingsModal: document.getElementById('settings-modal'),
  settingsModalClose: document.getElementById('settings-modal-close'),
  analysisSummary: document.getElementById('analysis-summary'),
  settingsSaveStatus: document.getElementById('settings-save-status'),
  textMode: document.getElementById('at-text-mode'),
  hexMode: document.getElementById('at-hex-mode'),
  quickCommandList: document.getElementById('quick-command-list'),
  qcSearch: document.getElementById('qc-search'),
  qcManageBtn: document.getElementById('qc-manage-btn'),
  qcAddNewBtn: document.getElementById('qc-add-new-btn'),
  recentPortsRow: document.getElementById('recent-ports-row'),
  captureSessionBtn: document.getElementById('capture-session'),
  closeSessionBtn: document.getElementById('close-session'),
  closeTerminalSessionBtn: document.getElementById('close-terminal-session'),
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
  settingTerminalFontSize: document.getElementById('setting-terminal-font-size'),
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
  sidebarToggleBtn: document.getElementById('collapse-sidebar-btn'),
  explorerTarget: document.getElementById('explorer-target'),
  explorerPath: document.getElementById('explorer-path'),
  explorerPassword: document.getElementById('explorer-password'),
  explorerKeyFile: document.getElementById('explorer-key-file'),
  explorerTree: document.getElementById('explorer-tree'),
  explorerRefresh: document.getElementById('explorer-refresh'),
  explorerUp: document.getElementById('explorer-up'),
  explorerUseActiveSsh: document.getElementById('explorer-use-active-ssh'),
  explorerCloseSession: document.getElementById('explorer-close-session'),
  explorerFollowTerminal: document.getElementById('explorer-follow-terminal'),
  explorerUpload: document.getElementById('explorer-upload'),
  explorerDownload: document.getElementById('explorer-download'),

  // Session drawer
  sessionDrawer: document.getElementById('session-drawer'),
  drawerSessionList: document.getElementById('drawer-session-list'),
  drawerRecentLabel: document.getElementById('drawer-recent-label'),
  drawerRecentList: document.getElementById('drawer-recent-list'),
  drawerRefreshBtn: document.getElementById('drawer-refresh-sessions'),
  drawerCloseBtn: document.getElementById('drawer-close-session-panel'),
  drawerNewSessionBtn: document.getElementById('drawer-new-session'),

  // Header toolbar
  atStatusPill: document.getElementById('at-status-pill'),
  modeGroup: document.getElementById('mode-group'),
  headerMoreBtn: document.getElementById('header-more-btn'),
  headerOverflowMenu: document.getElementById('header-overflow-menu'),
  headerClearTerminalBtn: document.getElementById('header-clear-terminal'),
  headerClearRangeBtn: document.getElementById('header-clear-range'),
  headerExportLogBtn: document.getElementById('header-export-log'),
  headerExportAiPromptBtn: document.getElementById('header-export-ai-prompt'),
  headerFocusAnalysisBtn: document.getElementById('header-focus-analysis'),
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
  fxConnectionLabel: document.getElementById('fx-connection-label'),
  fxUseActiveSsh: document.getElementById('fx-use-active-ssh'),
  fxKeyFile: document.getElementById('fx-key-file'),
  fxStrictCheck: document.getElementById('fx-strict-check'),
  fxPassive: document.getElementById('fx-passive'),
  fxSftpExtra: document.getElementById('fx-sftp-extra'),
  fxFtpExtra: document.getElementById('fx-ftp-extra'),
  fxCurrentPath: document.getElementById('fx-current-path'),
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
  // Remote file editor
  editorPath: document.getElementById('editor-path'),
  editorStatus: document.getElementById('editor-status'),
  editorSaveBtn: document.getElementById('editor-save-btn'),
  editorReloadBtn: document.getElementById('editor-reload-btn'),
  editorCloseBtn: document.getElementById('editor-close-btn'),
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
  usbTreeDetailEmpty: document.getElementById('usb-tree-detail-empty'),
  usbTreeDetailBody: document.getElementById('usb-tree-detail-body'),
  usbTreeFilter: document.getElementById('usb-tree-filter'),
  usbTreeExpand: document.getElementById('usb-tree-expand'),
  usbTreeCollapse: document.getElementById('usb-tree-collapse'),
  usbTreeCopy: document.getElementById('usb-tree-copy'),
  usbTreeRefresh: document.getElementById('usb-tree-refresh'),
  // Session badge in terminal head
  terminalSessionBadge: document.getElementById('terminal-session-badge'),
  terminalSessionBadgeText: document.getElementById('terminal-session-badge-text'),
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
  analysisDetail: document.getElementById('analysis-detail'),
};

// These four are the ACTIVE session's terminal.
let xterm = null;
let xtermFit = null;
let xtermResizeObserver = null;
let xtermViewportEl = null;
let lineNumberRefreshFrame = 0;
let consoleRenderFrame = 0;
let terminalDataFlushFrame = 0;
const terminalDataQueue = new Map();
let lastLineNumberHtml = '';

const nsModal = {
  el: null,
  portList: null,
  recentWrap: null,
  recentList: null,
  selectedInfo: null,
  selectedLabel: null,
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
  portSignature: '',
  sessionType: 'serial',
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
  loadHighlightRules(DEFAULT_HIGHLIGHT_RULES);

  // Apply initial collapsed state for AI panel
  if (state.aiPanelCollapsed) {
    els.appShell?.classList.add('ai-panel-collapsed');
  }

  initXterm();
  initSidebarResize();
  initWindowResizeHandler();
  initNewSessionModal();
  updateFxConnectionStatus();
  syncAtPanelButton();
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
    appendTerminal('[app] Capture and Ask AI will not work until the API server is running.');
    addChatMessage({ role: 'system', meta: 'error', content: errMsg });
    console.error('[boot] API health check failed:', error.message);
  }

  appendTerminal('[app] Refreshing serial ports...');
  addChatMessage({
    role: 'system',
    meta: 'runtime',
    markdown: false,
    content: 'probeX desktop initialized. Connect a serial port and start with an AT command.',
  });

  connectSocket();

  // Bind manage modal events once
  initQcManageModal();

  await loadProfile();
  await refreshPorts();
  await refreshSessions();
  await loadRecentSessions();
  await refreshContexts();

  // Open on the session browser. The refresh above has already filled the
  // drawer, and bindActivityRail() highlighted Terminal earlier in boot —
  // so this overrides it once the list is actually populated.
  setSessionDrawerVisible(true);
  highlightRailAction('sessions');

  // Populate the editor preference UI + context menu (non-blocking).
  void detectAvailableEditors(false);
}

function refreshSettingsElementRefs() {
  els.exportDirInput = document.getElementById('export-dir-input');
  els.settingAutoOpenAtPanel = document.getElementById('setting-auto-open-at-panel');
  els.settingAtPanelVisible = document.getElementById('setting-at-panel-visible');
  els.settingAutoReconnect = document.getElementById('setting-auto-reconnect');
  els.settingReconnectDelay = document.getElementById('setting-reconnect-delay');
  els.settingReconnectAttempts = document.getElementById('setting-reconnect-attempts');
  els.settingsSaveStatus = document.getElementById('settings-save-status');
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
  els.lineContextMenu = document.getElementById('line-context-menu');
}

// Title bar buttons for the frameless Linux window. The bridge only exists in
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

function bindUi() {
  bindWindowControls();
  document.getElementById('refresh-ports')?.addEventListener('click', refreshPorts);
  // Session control card actions delegated via els.sessionCtrlCards
  bindSessionCtrlCardDelegation();
  document.getElementById('send-command')?.addEventListener('click', sendCommand);
  // "Ask AI" button now focuses the AI input for natural-language questions
  document.getElementById('build-prompt')?.addEventListener('click', () => {
    focusAiInput();
  });
  // Quick Commands: management modal
  els.qcManageBtn?.addEventListener('click', openQcManageModal);
  els.qcAddNewBtn?.addEventListener('click', () => openQcEditor(null));
  els.qcSearch?.addEventListener('input', () => renderQuickCommands());
  els.captureSessionBtn?.addEventListener('click', captureSessionLog);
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
  els.settingScrollback?.addEventListener('change', () => {
    const value = clampScrollback(els.settingScrollback.value);
    els.settingScrollback.value = String(value);
    state.profile.settings.scrollback = value;
    applyScrollbackToTerminals(value);
    void saveProfile();
  });
  els.settingTerminalFontSize?.addEventListener('change', () => {
    // setTerminalFontSize clamps and writes the input back, so a typed 500 lands
    // as 32 in the box rather than staying on screen as a value nothing honours.
    setTerminalFontSize(els.settingTerminalFontSize.value);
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
  els.closeTerminalSessionBtn?.addEventListener('click', () => void disconnectPort());

  bindPanelWheelBoundaries();
  bindActivityRail();
  bindLineNumberSelection();
  bindLineJump();
  bindSessionDrawerButtons();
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

  // AI Assistant input handling
  els.aiQuestionInput?.addEventListener('keydown', (event) => {
    if (event.key === 'Enter' && !event.shiftKey) {
      event.preventDefault();
      void askAi();
    }
  });
  els.aiSendBtn?.addEventListener('click', () => void askAi());

  // AI drive mode: the switch, and the only way back out of a running task.
  els.aiDriveToggle?.addEventListener('change', () => {
    state.aiAuthorized = Boolean(els.aiDriveToggle.checked);
    updateAgentDriveUi();
    appendAiTrace(`[ai] drive mode ${state.aiAuthorized ? 'on' : 'off'}`);
    if (state.aiAuthorized && !state.sessionId) {
      addChatMessage({
        role: 'system',
        meta: 'warning',
        content: '还没有串口会话：AI 现在可以接管，但要先连上串口才能操作。',
      });
    }
  });
  els.aiAgentStop?.addEventListener('click', () => void stopAgentTask());
  updateAgentDriveUi();

  // Load available AI tools
  loadAiTools();

  // Hide quick command context menu on outside click
  document.addEventListener('click', () => hideQcContextMenu());

  els.textMode?.addEventListener('click', () => setSendMode('text'));
  els.hexMode?.addEventListener('click', () => setSendMode('hex'));

  els.consoleTabs.forEach((tab) => {
    tab.addEventListener('click', () => setConsoleTab(tab.dataset.consoleTab || 'output'));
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
      setFxProto(tab.dataset.xferProto || 'ftp');
    });
  });
  [els.fxHost, els.fxPort, els.fxUser, els.fxPassword, els.fxKeyFile].forEach((input) => {
    input?.addEventListener('input', () => updateFxConnectionStatus());
  });
  els.fxListBtn?.addEventListener('click', () => void fxList());
  els.fxRefreshBtn?.addEventListener('click', () => void fxBrowse());
  els.fxUpBtn?.addEventListener('click', () => void fxBrowseParent());
  els.fxUseActiveSsh?.addEventListener('click', () => {
    const ok = hydrateFileTransferFromActiveSsh();
    if (ok) void fxBrowse();
  });
  els.fxCurrentPath?.addEventListener('keydown', (event) => {
    if (event.key === 'Enter') void fxBrowse();
  });
  els.fxUploadLocal?.addEventListener('input', () => {
    const filename = baseLocalName(els.fxUploadLocal?.value || '');
    const currentPath = (els.fxCurrentPath?.value || els.fxListPath?.value || '.').trim() || '.';
    if (filename && els.fxUploadRemote && !els.fxUploadRemote.value.trim()) {
      els.fxUploadRemote.value = joinRemotePath(currentPath, filename);
    }
  });
  els.fxUploadLocalBrowse?.addEventListener('click', () => void chooseUploadLocalFile());
  els.fxDownloadLocalBrowse?.addEventListener('click', () => void chooseDownloadLocalFile());
  els.fxUploadBtn?.addEventListener('click', () => void fxUpload());
  els.fxDownloadBtn?.addEventListener('click', () => void fxDownload());
  els.fxDeleteBtn?.addEventListener('click', () => void fxDelete());
  els.explorerRefresh?.addEventListener('click', () => void explorerBrowse());
  els.explorerUp?.addEventListener('click', () => void explorerBrowseParent());
  els.explorerUseActiveSsh?.addEventListener('click', () => {
    if (hydrateExplorerFromActiveSsh()) void explorerBrowse();
  });
  els.explorerCloseSession?.addEventListener('click', closeSession);
  els.explorerFollowTerminal?.addEventListener('click', () => void followTerminalFolder());
  els.explorerPath?.addEventListener('keydown', (event) => {
    if (event.key === 'Enter') void explorerBrowse();
  });
  els.explorerPassword?.addEventListener('input', syncExplorerCredentialsToFileTransfer);
  els.explorerKeyFile?.addEventListener('input', syncExplorerCredentialsToFileTransfer);
  els.explorerUpload?.addEventListener('click', () => {
    setActiveTab('file-xfer');
    void chooseUploadLocalFile();
  });
  els.explorerDownload?.addEventListener('click', () => {
    setActiveTab('file-xfer');
    if ((state.explorer.selectedPath || '') && els.fxDownloadRemote && !els.fxDownloadRemote.value.trim()) {
      els.fxDownloadRemote.value = state.explorer.selectedPath;
    }
    if (els.fxDownloadRemote?.value.trim()) {
      void chooseDownloadLocalFile();
    } else {
      els.fxDownloadRemote?.focus();
    }
  });

  els.editorSaveBtn?.addEventListener('click', () => void saveEditorFile());
  els.editorReloadBtn?.addEventListener('click', () => void reloadEditorFile());
  els.editorCloseBtn?.addEventListener('click', closeEditor);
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
    if (isCtrlOrMeta && event.key.toLowerCase() === 'k') {
      event.preventDefault();
      els.terminalInput?.focus();
      els.terminalInput?.select();
      return;
    }
    if (isCtrlOrMeta && event.key.toLowerCase() === 'l') {
      event.preventDefault();
      clearTerminals();
      return;
    }
    if (isCtrlOrMeta && event.key.toLowerCase() === 'p') {
      event.preventDefault();
      openCommandPalette();
      return;
    }
    if (isCtrlOrMeta && event.key === 'Enter') {
      event.preventDefault();
      void sendCommand();
      return;
    }
    if (isCtrlOrMeta && event.key === '1') {
      event.preventDefault();
      setActiveTab('terminal');
      return;
    }
    if (isCtrlOrMeta && event.key === '2') {
      event.preventDefault();
      setActiveTab('analysis');
      return;
    }
    if (isCtrlOrMeta && event.key === '3') {
      event.preventDefault();
      openSettingsModal();
      return;
    }
    if (isCtrlOrMeta && event.shiftKey && event.key.toLowerCase() === 'm') {
      event.preventDefault();
      logMonitorToggle();
      return;
    }
    if (isCtrlOrMeta && event.shiftKey && event.key.toLowerCase() === 's') {
      event.preventDefault();
      void scanCurrentLog();
      return;
    }
    if (isCtrlOrMeta && !event.shiftKey && event.key.toLowerCase() === 's') {
      if (state.editor.open) {
        event.preventDefault();
        void saveEditorFile();
        return;
      }
    }
    if (isCtrlOrMeta && event.key.toLowerCase() === 'f') {
      event.preventDefault();
      if (state.activeTab === 'analysis') {
        els.analysisConsole?.focus();
      }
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

    // Ctrl+Shift+C — copy terminal selection to clipboard
    if (event.ctrlKey && event.shiftKey && event.key.toLowerCase() === 'c') {
      event.preventDefault();
      var text = '';
      // The main panel's xterm is the only selection surface now.
      if (xterm && typeof xterm.getSelection === 'function') {
        text = xterm.getSelection();
      }
      if (!text) {
        text = window.getSelection().toString();
      }
      if (text) {
        if (navigator.clipboard && navigator.clipboard.writeText) {
          navigator.clipboard.writeText(text).catch(function() {
            try { document.execCommand('copy'); } catch (e) { /* ignore */ }
          });
        } else {
          try { document.execCommand('copy'); } catch (e) { /* ignore */ }
        }
        appendTerminal('[app] copied selection to clipboard (' + text.length.toLocaleString() + ' chars).');
      }
      return;
    }

    // Ctrl+Shift+V — paste clipboard into terminal
    if (event.ctrlKey && event.shiftKey && event.key.toLowerCase() === 'v') {
      event.preventDefault();
      if (navigator.clipboard && navigator.clipboard.readText) {
        navigator.clipboard.readText().then(function(text) {
          if (text) {
            var activeSessionId = resolveActiveSessionId();
            if (activeSessionId) {
              void sendRawData(text);
            } else {
              // No active session — paste into terminal input field
              var input = els.terminalInput;
              if (input) {
                input.focus();
                var start = input.selectionStart;
                var end = input.selectionEnd;
                input.value = input.value.slice(0, start) + text + input.value.slice(end);
                var newPos = start + text.length;
                input.setSelectionRange(newPos, newPos);
              }
            }
          }
        }).catch(function() { /* clipboard read failed — silent no-op */ });
      }
      return;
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
 * Whether the sidebar is showing the terminal's own panel: the four-block menu,
 * with no block expanded over it and the session drawer shut. The column itself
 * is the terminal's panel because the blocks it stacks -- Session Controls,
 * Quick Commands, Log Monitor, Explorer -- are all terminal work, which is why
 * the terminal button owns the column rather than a block inside it.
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
 * click collapses the whole sidebar -- the four-block menu is what the click
 * opened, so folding the column is how it goes away.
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
    els.chatThread,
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
}

function bindHeaderToolbar() {
  // AT status pill toggle
  els.atStatusPill?.addEventListener('click', () => {
    setAtPanelVisible(!state.atPanelVisible);
    void saveProfile();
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
  const drawerWasOpen = Boolean(els.sessionDrawer
    && !els.sessionDrawer.classList.contains('hidden'));

  if (action !== 'sessions') {
    // Hide session drawer when switching to another rail action
    setSessionDrawerVisible(false);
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
  if (action === 'analysis') {
    setActiveTab('analysis');
    updateSummary('Analysis', 'Ready', 'Use Scan / Ask AI / Focus Analysis');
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
    button.classList.toggle('is-active', button.getAttribute('data-rail-action') === action);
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

function snapTerminalHeight(term) {
  if (!term || !term.element) return;
  try {
    var cellH = 0;
    var rows = term.rows || 0;
    // Try the internal API first (same path FitAddon uses)
    if (term._core && term._core._renderService && term._core._renderService.dimensions) {
      var dims = term._core._renderService.dimensions;
      if (dims.css && dims.css.cell && dims.css.cell.height > 0) {
        cellH = dims.css.cell.height;
      }
    }
    // Fallback: measure from the xterm-rows element
    if ((!cellH || cellH <= 0) && rows > 0) {
      var rowsEl = term.element.querySelector('.xterm-rows');
      if (rowsEl) {
        var h = rowsEl.getBoundingClientRect().height;
        if (h > 0) cellH = h / rows;
      }
    }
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
    cursorBlink: true,
    convertEol: true,
    scrollback,
    fontFamily: 'JetBrains Mono, Cascadia Code, Consolas, monospace',
    fontSize: clampTerminalFontSize(state.profile?.settings?.fontSize),
    // Only present when the caller picked a grid. xterm validates every option
    // it is handed and logs "cols must be numeric, value: undefined" for an
    // explicit undefined, so an unconditional `cols`/`rows` would put two
    // errors in the console on every boot and bury the real ones.
    ...(Number.isFinite(cols) ? { cols } : {}),
    ...(Number.isFinite(rows) ? { rows } : {}),
    // Spread, so no two terminals ever share one options object.
    theme: { ...XTERM_THEME },
  });

  const FitAddonClass = (window.FitAddon && window.FitAddon.FitAddon) || window.FitAddon;
  let fit = null;
  if (typeof FitAddonClass === 'function') {
    fit = new FitAddonClass();
    term.loadAddon(fit);
  }

  term.open(slot);
  // The slot may start hidden; this fits once its session is activated and the
  // panel actually gives the terminal a box.
  fitAndSnapTerminal(term, fit);

  if (highlight) {
    const origWrite = term.write.bind(term);
    term.write = createHighlightWriteWrapper(origWrite);
  }

  if (typeof onData === 'function') { term.onData(onData); }

  // xterm translates Ctrl+<key> into a control byte and hands it to onData, so a
  // Ctrl+= would reach the device as well as zoom if the shortcut only lived in
  // the document keydown handler. This hook runs before that translation: return
  // false and xterm drops the key entirely. It deliberately does not apply the
  // zoom itself -- the event still bubbles to the document handler, which is the
  // single place that changes the size, so the two paths cannot double-step.
  if (typeof term.attachCustomKeyEventHandler === 'function') {
    term.attachCustomKeyEventHandler((event) => {
      if (event.type !== 'keydown') { return true; }
      return resolveTerminalZoomAction(event) === null;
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
    clearTimeout(resizeTimer);
    resizeTimer = setTimeout(fitAllTerminals, RESIZE_DEBOUNCE_MS);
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
    appendTerminal('[app] xterm.js is not available. Falling back to plain output.');
    return;
  }

  // Startup slot — shared for pre-connection messages
  const main = createTerminalInstance({
    host: els.xtermHost,
    slotAttr: '__startup__',
    scrollback: clampScrollback(state.profile?.settings?.scrollback),
    highlight: true,
    onData: (chunk) => {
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

  xterm.onRender(() => {
    scheduleLiveLineNumberRefresh();
  });

  xterm.onResize(() => {
    scheduleLiveLineNumberRefresh();
  });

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
  writeToTerminals('\x1b[36mprobeX interactive terminal ready.\x1b[0m\r\n');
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
  entry.xterm.writeln(`\x1b[36m[session] ${port || sessionId}\x1b[0m`);
  return entry;
}

function activateSessionTerminal(sessionId) {
  const currentKey = state.activeTerminalKey;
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

  scheduleLiveLineNumberRefresh();
  if (xterm && typeof xterm.focus === 'function') xterm.focus();
}

function syncAtPanelButton() {
  if (els.atStatusPill) {
    els.atStatusPill.classList.toggle('is-active', state.atPanelVisible);
    els.atStatusPill.title = state.atPanelVisible ? 'AT Panel On' : 'AT Panel Off';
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

function autoOpenAtPanelForPort(port) {
  const value = String(port || '').trim();
  if (!value) {
    return;
  }
  if (!isAutoOpenAtPanelEnabled()) {
    return;
  }
  if (isLikelyAtPort(value)) {
    setAtPanelVisible(true);
  }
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
  if (String(portObj.role || '').toLowerCase() === 'at') {
    return true;
  }
  const label = [
    portObj.device,
    portObj.friendly_name,
    portObj.description,
    portObj.name,
    portObj.interface,
    portObj.subsystem,
  ].map((item) => String(item || '').toLowerCase()).join(' ');
  return /\bat\b|modem|serial-at|at\s*port/.test(label);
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

async function refreshPorts() {
  await loadPortsTwoPass(function (payload, info) {
    if (!payload) {
      appendTerminal(`[app] refresh ports failed: ${info.error.message}`);
      return;
    }
    const ports = payload.ports || [];
    state.portCatalog = new Map(ports.map((port) => [String(port.device || ''), port]));
    if (info.level === 'fast') {
      appendTerminal(`[app] serial ports: ${ports.length}`);
    }
    renderRecentPorts();
  }, { force: true });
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
    renderPortLeds();
    updateExplorerCloseButton();
  } catch (error) {
    appendTerminal(`[app] refresh sessions failed: ${error.message}`);
  }
  // Also refresh recent sessions to keep the list up to date
  try {
    const recentPayload = await requestJson('/api/recent-sessions');
    state.recentSessions = sanitizeRecentSessions(recentPayload.recentSessions || []);
    renderRecentDrawerSessions();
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

  // Merge options with state.serialConfig (options from modal override defaults)
  const cfg = state.serialConfig;
  const config = {
    port,
    baudrate: options.baudrate ?? cfg.baudrate,
    bytesize: options.bytesize ?? cfg.bytesize,
    parity: options.parity ?? cfg.parity,
    stopbits: options.stopbits ?? cfg.stopbits,
    dtr: options.dtr ?? cfg.dtr,
    rts: options.rts ?? cfg.rts,
    xonxoff: options.xonxoff ?? cfg.xonxoff,
    rtscts: options.rtscts ?? cfg.rtscts,
    dsrdtr: options.dsrdtr ?? cfg.dsrdtr,
  };

  cancelReconnect('connecting');

  try {
    const payload = await requestJson('/api/serial/connect', {
      method: 'POST',
      body: config,
    });
    state.sessionId = payload.sessionId;
    state.reconnectAttempt = 0;
    resetAgentDriveAuthorization();
    // Save the config used for reconnect
    state.serialConfig = { ...cfg, ...config };
    state.lastSerialConfig = { ...state.serialConfig };

    // Push session into sessionsCache immediately so badge has data
    state.sessionsCache = (state.sessionsCache || []).filter(
      (s) => s.sessionId !== payload.sessionId
    );
    state.sessionsCache.push(payload);
    renderPortLeds();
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
    appendTerminal(`[app] opening ${port} @ ${payload.baudrate}`);
    writeToTerminals(`\r\n\x1b[32m[connect] ${port} @ ${payload.baudrate}\x1b[0m\r\n`);
    addChatMessage({ role: 'system', meta: 'session', content: `Connected to ${port} @ ${payload.baudrate}` });
    rememberRecentPort(port);
    await saveProfile();
    await refreshSessions();
    autoOpenAtPanelForPort(port);
  } catch (error) {
    renderPortLeds();
    appendTerminal(`[app] connect failed: ${error.message}`);
    if (options.fromReconnect === true) {
      scheduleReconnect(`connect failed: ${error.message}`);
    }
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

async function disconnectPort() {
  if (!state.sessionId) {
    appendTerminal('[app] no active session.');
    return;
  }
  try {
    suppressReconnectFor(3000);
    cancelReconnect('manual disconnect');
    const sessionId = state.sessionId;
    const session = getActiveSessionInfo(sessionId);
    const protocol = session && (session.type === 'ssh' || session.type === 'telnet') ? session.type : 'serial';
    await requestJson(`/api/${protocol}/${encodeURIComponent(sessionId)}/disconnect`, { method: 'POST', body: {} });
    appendTerminal(`[app] disconnected ${sessionId}`);
    state.sessionId = '';
    destroySessionTerminal(sessionId);
    renderPortLeds();
    updateFooterStatus();
    writeToTerminals('\r\n\x1b[33m[disconnect] session disconnected\x1b[0m\r\n');
    addChatMessage({ role: 'system', meta: 'session', content: 'Session disconnected.' });
    await refreshSessions();
  } catch (error) {
    renderPortLeds();
    appendTerminal(`[app] disconnect failed: ${error.message}`);
  }
}

/**
 * Sends the text currently in the composer to the active session.
 *
 * The chat log, the `[tx]` line and the busy state all describe this one
 * session, so they ride along with the send rather than being the caller's job.
 */
async function sendCommand() {
  const input = els.terminalInput;
  const sessionId = state.sessionId;
  if (!sessionId) {
    appendTerminal('[app] connect a serial session before sending.');
    return;
  }
  // Checked on the send path and not only in the composer: a locked input is an
  // affordance, not a guarantee.
  if (agentTaskRunning()) {
    appendTerminal('[app] AI 正在操作这个会话，先停止再手动发送。');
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
  addChatMessage({ role: 'user', meta: state.sendMode === 'hex' ? 'hex command' : 'command', content: text });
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
    addChatMessage({ role: 'system', meta: 'tx', content: `Sent via ${endpoint}` });
  } catch (error) {
    appendTerminal(`[app] send failed: ${error.message}`);
    addChatMessage({ role: 'system', meta: 'error', content: `Send failed: ${error.message}` });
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

async function buildPrompt() {
  const buildPromptBtn = document.getElementById('build-prompt');
  appendTerminal('[app] Building AI prompt…');
  setBusy(true, 'Generating AI response');
  appendAiTrace('[ai] build-prompt requested');
  if (buildPromptBtn) {
    buildPromptBtn.disabled = true;
    buildPromptBtn.textContent = 'Thinking…';
  }
  const context = getEffectiveTerminalContext();
  console.log('[buildPrompt] context.text length:', context.text ? context.text.length : 0, 'apiBaseUrl:', apiBaseUrl);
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
    console.log('[buildPrompt] payload received, lineCount:', payload.lineCount);
    updateSummary('Prompt', `${payload.lineCount} lines`, payload.promptPath || 'Generated in memory');
    appendTerminal(`[app] AI prompt ready (${payload.lineCount} lines) -> ${payload.promptPath || 'rendered in assistant'}`);
    await streamAssistantMarkdown(payload.prompt || 'No prompt output returned by backend.');
    appendAiTrace(`[ai] prompt generated (${payload.lineCount} lines)`);
  } catch (error) {
    console.error('[buildPrompt] error:', error.message);
    appendTerminal(`[app] build prompt failed: ${error.message}`);
    addChatMessage({ role: 'system', meta: 'error', content: `AI build failed: ${error.message}` });
    appendAiTrace(`[ai] build failed: ${error.message}`);
  } finally {
    setBusy(false);
    if (buildPromptBtn) {
      buildPromptBtn.disabled = false;
      buildPromptBtn.textContent = 'Ask AI';
    }
  }
}

// ═══════════════════════════════════════════════════════════════════════════
// AI Assistant — ask, stream, render, send commands
// ═══════════════════════════════════════════════════════════════════════════

async function loadAiTools() {
  try {
    const status = await requestJson('/api/ai/status');
    const sel = els.aiToolSelect;
    if (!sel) return;
    sel.innerHTML = '';
    for (const name of (status.available || [])) {
      const opt = document.createElement('option');
      opt.value = name;
      opt.textContent = name === 'claude' ? 'Claude' : name === 'codex' ? 'Codex' : name === 'copilot' ? 'Copilot' : name;
      if (name === status.default) opt.selected = true;
      sel.appendChild(opt);
    }
    if (!status.available || status.available.length === 0) {
      const opt = document.createElement('option');
      opt.value = 'claude';
      opt.textContent = 'Claude (not found)';
      sel.appendChild(opt);
    }
  } catch {
    // keep defaults
  }
}

async function askAi() {
  const question = (els.aiQuestionInput?.value || '').trim();
  if (!question) return;

  if (!state.sessionId) {
    addChatMessage({ role: 'system', meta: 'warning', content: 'Connect a serial session before asking AI questions.' });
    return;
  }

  // With the switch on, the same box hands the question to an agent that can
  // actually drive the port -- the difference between "tell me what to type"
  // and "go find out". Everything else about the panel stays the same.
  if (state.aiAuthorized) {
    if (els.aiQuestionInput) els.aiQuestionInput.value = '';
    await runAgentTask(question);
    return;
  }

  // Clear input
  if (els.aiQuestionInput) els.aiQuestionInput.value = '';

  // Show user question
  addChatMessage({ role: 'user', meta: 'question', content: question });

  // Create streaming answer bubble
  const streamEntry = addChatMessage({ role: 'assistant', meta: 'thinking', content: '…', markdown: false });
  const streamBubble = streamEntry?.bubble;
  const streamContent = streamEntry?.contentEl;
  if (streamBubble) streamBubble.classList.add('streaming');

  const tool = els.aiToolSelect?.value || 'claude';
  setBusy(true, 'Asking AI…');

  try {
    const response = await fetch(`${apiBaseUrl}/api/ai/ask`, {
      method: 'POST',
      headers: authHeaders({ 'Content-Type': 'application/json' }),
      body: JSON.stringify({
        question,
        sessionId: state.sessionId,
        tool,
        includeHwinfo: els.ctxHw?.checked ?? true,
        includeLog: els.ctxLog?.checked ?? true,
        logLines: 200,
        workspacePaths: (state.profile && state.profile.workspacePaths) || [],
        previousHistory: state.aiHistory ? state.aiHistory.slice(-10) : [],
      }),
    });

    if (!response.ok) {
      throw new Error(`Server returned ${response.status}`);
    }

    const reader = response.body.getReader();
    const decoder = new TextDecoder();
    let buffer = '';
    let currentEvent = '';
    let answerText = '';
    let result = null;

    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });

      const lines = buffer.split('\n');
      buffer = lines.pop() || '';

      for (const line of lines) {
        if (line.startsWith('event: ')) {
          currentEvent = line.slice(7).trim();
        } else if (line.startsWith('data: ') && currentEvent) {
          let data;
          try { data = JSON.parse(line.slice(6)); } catch { continue; }

          if (currentEvent === 'status') {
            // Update the bubble's meta label to show current phase
            if (streamBubble) {
              const metaEl = streamBubble.querySelector('.bubble-meta');
              if (metaEl) metaEl.textContent = data.message || data.phase;
            }
          } else if (currentEvent === 'answer_chunk' && streamContent) {
            answerText += (data.text || '');
            streamContent.innerHTML = renderRichMarkdown(answerText);
            scrollChatToEnd();
          } else if (currentEvent === 'result') {
            result = data;
          } else if (currentEvent === 'error') {
            addChatMessage({ role: 'system', meta: 'ai error', content: data.message || 'Unknown error' });
          }
          currentEvent = '';
        }
      }
    }

    // Replace streaming bubble with final result
    if (streamBubble && result) {
      streamBubble.classList.remove('streaming');
      const metaEl = streamBubble.querySelector('.bubble-meta');
      if (metaEl) metaEl.textContent = 'ai response';

      // Build final HTML
      streamBubble.querySelector('.bubble-content').innerHTML = renderAiResult(result);
      scrollChatToEnd();
      bindCommandCardButtons(streamBubble);

      // Save to conversation history
      if (!state.aiHistory) state.aiHistory = [];
      state.aiHistory.push({ question, answer: result.answer, commands: result.commands, ts: Date.now() });
      if (state.aiHistory.length > 20) state.aiHistory.shift();
    }
  } catch (error) {
    if (streamBubble) {
      streamBubble.classList.remove('streaming');
      streamBubble.classList.add('chat-bubble-error');
      if (streamContent) streamContent.innerHTML = `<p style="color:#ef4444;">AI request failed: ${escapeHtml(error.message)}</p>`;
    }
    appendAiTrace(`[ai] ask failed: ${error.message}`);
  } finally {
    setBusy(false);
  }
}

// ── AI drive mode ────────────────────────────────────────────────────────
//
// With the switch on, a question goes to a local agent that drives this
// session's own port instead of answering about it. Every write it makes is
// announced back over the same WebSocket the human's commands travel on, so the
// terminal stays the single record of what was done to the device -- the agent
// is not a second channel that only shows up in the chat.
//
// Two separate things are easy to conflate here, so they are kept apart:
//   · `state.aiAuthorized` -- the switch. It changes where the *next* question
//     goes and nothing else. With it on and no task running, the port is still
//     entirely the human's.
//   · `state.agent` -- a task that is holding the port right now. Only this
//     locks the composer.

/** How a run ended, in the words the server sends. */
const AGENT_END_REASONS = {
  completed: '完成',
  budget: '达到预算上限',
  stopped_by_user: '手动停止',
  failed: '失败',
  spawn_failed: '启动失败',
};

/**
 * Whether a task is holding the port the composer writes to.
 *
 * The hold belongs to one session and the composer writes to whichever session
 * is active, so a task on another session leaves the composer alone. Saying
 * otherwise would lock the human out of a port nobody took.
 */
function agentTaskRunning() {
  return Boolean(state.agent && state.agent.agentId && state.agent.sessionId === state.sessionId);
}

/** Reflects the switch and any running task in the controls that depend on them. */
function updateAgentDriveUi() {
  const locked = agentTaskRunning();

  if (els.aiSendBtn) {
    els.aiSendBtn.textContent = state.aiAuthorized ? '执行' : 'Ask';
    els.aiSendBtn.title = state.aiAuthorized
      ? '让 AI 接管串口完成这个任务'
      : '只回答，不碰串口';
  }

  if (els.terminalInput) {
    if (state.aiDrivePlaceholder === null && els.terminalInput.placeholder) {
      state.aiDrivePlaceholder = els.terminalInput.placeholder;
    }
    // Only the write side is disabled. Scrolling, searching and copying stay
    // live: when the AI wedges the module, watching it happen is the whole
    // point, and a frozen log would take that away exactly when it matters.
    els.terminalInput.disabled = locked;
    els.terminalInput.placeholder = locked
      ? 'AI 操作中：串口输入已锁定，停止后可继续'
      : (state.aiDrivePlaceholder || 'Type command… Enter to send, ↑/↓ history');
  }
  if (els.sendCommandBtn) {
    els.sendCommandBtn.disabled = locked;
  }
  if (els.aiAgentBanner) {
    els.aiAgentBanner.classList.toggle('hidden', !locked);
  }
  // The switch is not a kill switch: flipping it off mid-run would leave a live
  // agent holding a grant the UI no longer shows. Stopping is the banner's job.
  if (els.aiDriveToggle) {
    els.aiDriveToggle.disabled = locked;
  }
}

/**
 * Drops the drive grant itself.
 *
 * Called wherever the session it was granted for goes away. The switch is a
 * grant to one port for as long as that port is open here, so carrying it into
 * the next session would be a standing permission the user never gave.
 */
function resetAgentDriveAuthorization() {
  state.aiAuthorized = false;
  if (els.aiDriveToggle) {
    els.aiDriveToggle.checked = false;
  }
  updateAgentDriveUi();
}

/** Drops the local hold on the port. Safe to call more than once. */
function releaseAgentTask() {
  state.agent = null;
  state.agentLastMessage = '';
  if (els.aiAgentStop) {
    els.aiAgentStop.disabled = false;
  }
  updateAgentDriveUi();
}

async function runAgentTask(question) {
  if (!state.sessionId) {
    addChatMessage({ role: 'system', meta: 'warning', content: '先连接一个串口会话，再让 AI 操作。' });
    return;
  }
  if (agentTaskRunning()) {
    addChatMessage({ role: 'system', meta: 'warning', content: '已有一个 AI 任务在这个会话上运行，先停止它。' });
    return;
  }

  addChatMessage({ role: 'user', meta: 'question', content: question });

  let payload;
  try {
    payload = await requestJson('/api/agent/run', {
      method: 'POST',
      body: { sessionId: state.sessionId, question },
    });
  } catch (error) {
    // The server's own words: SESSION_BUSY names the task that holds the port,
    // and a missing `claude` binary says so. Both are things the human acts on.
    addChatMessage({ role: 'system', meta: 'ai error', content: `AI 任务没能启动：${error.message}` });
    appendAiTrace(`[ai] agent run failed: ${error.message}`);
    return;
  }

  // `agent.started` may already have arrived -- the broadcast goes out inside
  // the request, before this response. Setting it here too is what makes the
  // ordering irrelevant.
  state.agent = {
    agentId: payload.agentId,
    sessionId: payload.sessionId || state.sessionId,
    question,
    commands: [],
    startedAt: Date.now(),
  };
  updateAgentDriveUi();
  setBusy(true, 'AI 操作中');
  addChatMessage({
    role: 'system',
    meta: 'ai run',
    content: `AI 已接管串口，最多 ${payload.wallMs ? Math.round(payload.wallMs / 1000) : '?'} 秒 / ${payload.maxToolCalls || '?'} 次工具调用。期间输入框锁定，随时可以停止收回。`,
  });
}

async function stopAgentTask() {
  const agent = state.agent;
  if (!agent) {
    return;
  }
  if (els.aiAgentStop) {
    els.aiAgentStop.disabled = true;
  }
  try {
    await requestJson(`/api/agent/${encodeURIComponent(agent.agentId)}/stop`, { method: 'POST' });
  } catch (error) {
    // Releasing the composer is not contingent on the request landing. A stop
    // button that only works when the server agrees is not a stop button.
    appendTerminal(`[app] 停止 AI 任务时出错：${error.message}`);
  }
  releaseAgentTask();
}

/**
 * A chat bubble whose content is markup this file built.
 *
 * `addChatMessage` cannot serve these: it escapes content in both markdown and
 * plain mode, and a card needs real elements (buttons, a command list). So the
 * elements are built here instead -- which means every value that came from the
 * model or the device is escaped at the point it is interpolated.
 */
function addAgentCard(meta, extraClass = '') {
  if (!els.chatThread) {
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
  els.chatThread.appendChild(bubble);
  scrollChatToEnd();
  return { bubble, contentEl };
}

/** One line summarising a tool call's arguments, for the chat. */
function describeToolInput(input) {
  if (!input || typeof input !== 'object') {
    return '';
  }
  const parts = [];
  if (input.text) { parts.push(String(input.text)); }
  if (input.hex) { parts.push(`hex ${String(input.hex)}`); }
  if (input.capture) { parts.push(`capture ${String(input.capture)}`); }
  if (input.pattern) { parts.push(`/${String(input.pattern)}/`); }
  if (input.duration_s) { parts.push(`${String(input.duration_s)}s`); }
  if (input.port) { parts.push(String(input.port)); }
  const text = parts.join(' · ');
  return text.length > 200 ? `${text.slice(0, 197)}…` : text;
}

function renderAgentConfirmCard(payload) {
  const card = addAgentCard('ai 需要你确认', 'agent-confirm');
  if (!card) {
    return;
  }
  const hint = payload.hint ? escapeHtml(String(payload.hint)) : '';
  // From the server's own number, never a copy of it: a duplicated timeout is a
  // promise that goes wrong silently the day the server changes its mind.
  const window_ = Number(payload.expiresInMs) > 0
    ? `${Math.round(Number(payload.expiresInMs) / 60000)} 分钟内`
    : '超时前';
  card.contentEl.innerHTML = [
    `<p class="agent-confirm-line">AI 想发送一条被判定为「${escapeHtml(String(payload.risk || 'dangerous'))}」的命令：</p>`,
    `<pre class="agent-confirm-cmd">${escapeHtml(String(payload.command || ''))}</pre>`,
    hint ? `<p class="agent-confirm-hint">${hint}</p>` : '',
    '<div class="agent-confirm-actions">',
    '<button type="button" class="agent-confirm-allow">允许发送</button>',
    '<button type="button" class="agent-confirm-deny">拒绝</button>',
    '</div>',
    `<p class="agent-confirm-note">${window_}没有回答就当作拒绝，命令不会发到设备。</p>`,
  ].join('');
  scrollChatToEnd();

  const actions = card.contentEl.querySelector('.agent-confirm-actions');
  const note = card.contentEl.querySelector('.agent-confirm-note');

  const answer = async (allow) => {
    actions.querySelectorAll('button').forEach((button) => { button.disabled = true; });
    let verdict;
    try {
      const response = await requestJson(
        `/api/agent/${encodeURIComponent(payload.agentId)}/confirm`,
        { method: 'POST', body: { requestId: payload.requestId, allow } },
      );
      verdict = response.ok
        ? (allow ? '已允许，命令已发出。' : '已拒绝，命令没有发到设备。')
        : '这次确认已经失效（超时或已被回答），按拒绝处理。';
    } catch (error) {
      verdict = `确认没有送达：${error.message}。按拒绝处理。`;
    }
    actions.remove();
    note.textContent = verdict;
  };

  actions.querySelector('.agent-confirm-allow')?.addEventListener('click', () => void answer(true));
  actions.querySelector('.agent-confirm-deny')?.addEventListener('click', () => void answer(false));
  focusAiInput();
}

/** The card that says the port is yours again. */
function renderAgentHandoverCard(payload) {
  const reason = AGENT_END_REASONS[payload.reason] || payload.reason || '未知';
  const sent = (payload.toolCalls || [])
    .filter((call) => typeof call.tool === 'string' && call.tool.endsWith('serial_send'))
    .map((call) => (call.input && (call.input.text || call.input.hex)) || '')
    .filter(Boolean);
  const commands = sent.length ? sent : ((state.agent && state.agent.commands) || []);

  const card = addAgentCard(`AI 已交还 · ${commands.length} 条命令 · ${reason}`);
  if (!card) {
    return;
  }
  const parts = [];
  if (payload.message) {
    parts.push(`<p>${escapeHtml(String(payload.message))}</p>`);
  }
  parts.push('<ul class="agent-handover-list">');
  if (commands.length) {
    for (const command of commands) {
      parts.push(`<li><code>${escapeHtml(String(command))}</code></li>`);
    }
  } else {
    parts.push('<li class="agent-handover-empty">这一轮没有向设备发送任何命令</li>');
  }
  parts.push('</ul>');
  const elapsed = payload.elapsedMs ? `${Math.round(payload.elapsedMs / 1000)} 秒` : '';
  const turns = payload.turns ? `${payload.turns} 轮` : '';
  const cost = typeof payload.costUsd === 'number' ? `$${payload.costUsd.toFixed(4)}` : '';
  const footer = [elapsed, turns, cost].filter(Boolean).join(' · ');
  if (footer) {
    parts.push(`<p class="agent-handover-foot">${escapeHtml(footer)}</p>`);
  }
  card.contentEl.innerHTML = parts.join('');
  scrollChatToEnd();
}

function handleAgentEvent(payload) {
  switch (payload.type) {
    case 'agent.started': {
      // Also arrives when this renderer did not start the task -- a reload
      // mid-run. Adopting it here is what keeps the composer locked after the
      // page comes back, instead of offering a port the agent still holds.
      if (!agentTaskRunning()) {
        state.agent = {
          agentId: payload.agentId,
          sessionId: payload.sessionId || state.sessionId,
          question: String(payload.question || ''),
          commands: [],
          startedAt: Date.now(),
        };
        updateAgentDriveUi();
        setBusy(true, 'AI 操作中');
      }
      return;
    }

    case 'agent.ready': {
      // A misconfigured MCP server is skipped without failing the run, which
      // presents as an agent that simply refuses to touch the port.
      if (payload.mcpServerErrors) {
        addChatMessage({
          role: 'system',
          meta: 'ai error',
          content: `MCP 服务没能启动，AI 无法操作串口：${JSON.stringify(payload.mcpServerErrors)}`,
        });
      }
      return;
    }

    case 'agent.message': {
      const text = String(payload.text || '');
      if (!text.trim()) {
        return;
      }
      state.agentLastMessage = text.trim();
      addChatMessage({ role: 'assistant', meta: 'ai', content: text, markdown: true });
      return;
    }

    case 'agent.tool_call': {
      const tool = String(payload.tool || '').replace(/^mcp__[^_]+__/, '');
      // serial_send is already announced twice over -- as the `[ai]` line in the
      // terminal and as the command bubble below. A third line would be noise.
      if (tool === 'serial_send') {
        return;
      }
      const detail = describeToolInput(payload.input);
      addChatMessage({
        role: 'assistant',
        meta: 'ai 操作',
        content: detail ? `${tool}：${detail}` : tool,
      });
      return;
    }

    case 'agent.tool_result': {
      // Results are the device's own bytes, which the terminal already shows.
      // Only a failure needs saying out loud, because it changes what the
      // previous line meant.
      if (payload.isError) {
        addChatMessage({
          role: 'system',
          meta: 'ai 操作失败',
          content: String(payload.content || '工具调用失败'),
        });
      }
      return;
    }

    case 'agent.command': {
      const command = String(payload.command || '');
      if (!command) {
        return;
      }
      if (state.agent && Array.isArray(state.agent.commands)) {
        state.agent.commands.push(command);
      }
      // Terminal: the record. Prefixed like `[tx]`, but marked as the AI's, so
      // the human's own commands and the agent's stay comparable in one log.
      appendTerminal(`[ai] ${command}`);
      const entry = addChatMessage({ role: 'assistant', meta: 'ai command', content: command });
      entry?.bubble.classList.add('agent-command-bubble');
      return;
    }

    case 'agent.command_failed': {
      appendTerminal(`[app] AI 命令写入失败：${payload.command || ''}`);
      addChatMessage({
        role: 'system',
        meta: 'ai 操作失败',
        content: `「${String(payload.command || '')}」没有写进串口：${String(payload.message || '')}`,
      });
      return;
    }

    case 'agent.command_denied': {
      appendTerminal(`[app] AI 命令被拒绝：${payload.command || ''}`);
      return;
    }

    case 'agent.confirm_request': {
      renderAgentConfirmCard(payload);
      return;
    }

    case 'agent.result': {
      const text = String(payload.text || '');
      if (!text.trim() || text.trim() === state.agentLastMessage) {
        return;
      }
      addChatMessage({ role: 'assistant', meta: 'ai 结论', content: text, markdown: true });
      return;
    }

    case 'agent.stderr': {
      // The CLI's own chatter, not the device's. It belongs in the AI trace,
      // not in the terminal log that stands as the record of the wire.
      appendAiTrace(`[agent] ${String(payload.message || '').trim()}`);
      return;
    }

    case 'agent.ended': {
      const agentId = String(payload.agentId || '');
      if (state.agentHandovers.has(agentId)) {
        return;
      }
      state.agentHandovers.add(agentId);
      renderAgentHandoverCard(payload);
      releaseAgentTask();
      setBusy(false);
      return;
    }

    default:
      return;
  }
}

function renderAiResult(result) {
  const parts = [];

  // Answer text
  if (result.answer) {
    parts.push('<div class="ai-answer">');
    parts.push(renderRichMarkdown(result.answer));
    parts.push('</div>');
  }

  // Command cards
  if (result.commands && result.commands.length) {
    parts.push('<div class="cmd-cards">');
    for (const c of result.commands) {
      const cmd = escapeHtml(c.cmd || '');
      const desc = escapeHtml(c.desc || '');
      const risk = escapeHtml(c.risk || 'caution');
      parts.push('<div class="cmd-card risk-' + risk + '">');
      parts.push('<div class="cmd-card-body">');
      parts.push('<span class="cmd-risk-badge risk-' + risk + '">' + risk + '</span>');
      parts.push('<span class="cmd-desc">' + desc + '</span>');
      parts.push('<code class="cmd-text">' + cmd + '</code>');
      parts.push('</div>');
      parts.push('<div class="cmd-card-actions">');
      parts.push('<button class="cmd-send-btn" data-cmd="' + cmd + '" data-risk="' + risk + '">⏎ Send</button>');
      parts.push('<button class="cmd-copy-btn" data-cmd="' + cmd + '">' + iconMarkup('copy') + 'Copy</button>');
      parts.push('</div>');
      parts.push('</div>');
    }
    parts.push('</div>');
  }

  // Code references
  if (result.codeRefs && result.codeRefs.length) {
    parts.push('<div class="code-refs"><div class="code-refs-title">📁 Related Code</div>');
    for (const r of result.codeRefs) {
      const file = escapeHtml(r.file || '');
      const line = r.line || 0;
      const snippet = escapeHtml(r.snippet || '');
      parts.push('<div class="code-ref">');
      parts.push('<span class="code-ref-loc">' + file + (line ? ':' + line : '') + '</span>');
      if (snippet) parts.push('<code class="code-ref-snippet">' + snippet + '</code>');
      parts.push('</div>');
    }
    parts.push('</div>');
  }

  // Notes
  if (result.notes) {
    parts.push('<div class="ai-notes">💡 ' + escapeHtml(result.notes) + '</div>');
  }

  return parts.join('');
}

function bindCommandCardButtons(container) {
  if (!container) return;

  // Send buttons
  container.querySelectorAll('.cmd-send-btn').forEach(function (btn) {
    btn.addEventListener('click', function () {
      var cmd = btn.getAttribute('data-cmd') || '';
      var risk = btn.getAttribute('data-risk') || 'caution';

      if (risk === 'dangerous') {
        if (!confirm('⚠️ Dangerous command:\n\n' + cmd + '\n\nSend anyway?')) return;
      }

      // Fill terminal input and send
      if (els.terminalInput) {
        els.terminalInput.value = cmd;
      }
      void sendCommand();
    });
  });

  // Copy buttons
  container.querySelectorAll('.cmd-copy-btn').forEach(function (btn) {
    btn.addEventListener('click', function () {
      var cmd = btn.getAttribute('data-cmd') || '';
      navigator.clipboard.writeText(cmd).catch(function () {
        // Clipboard write failed — silently ignore
      });
    });
  });
}

// ── Existing "Ask AI" button now opens the Assistant input ──────────────
function focusAiInput() {
  if (els.aiQuestionInput) {
    els.aiQuestionInput.focus();
  }
  // Scroll to assistant panel
  if (els.chatThread) {
    scrollChatToEnd();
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
    addChatMessage({ role: 'system', meta: 'script', content: `Script executed: ${payload.lines} lines.` });
  } catch (error) {
    appendTerminal(`[app] send script failed: ${error.message}`);
    addChatMessage({ role: 'system', meta: 'error', content: `Script failed: ${error.message}` });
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
  const controller = new AbortController();
  sendFile.source = controller;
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
    if (sendFile.source === controller) {
      sendFile.source = null;
    }
  }
}

async function captureSessionLog() {
  const captureBtn = els.captureSessionBtn;
  if (!state.sessionId) {
    appendTerminal('[app] No active session — connect a serial port first.');
    addChatMessage({ role: 'system', meta: 'capture', content: 'No active session to capture. Connect a serial port first.' });
    return;
  }
  appendTerminal(`[app] Capturing session ${state.sessionId}…`);
  if (captureBtn) {
    captureBtn.disabled = true;
    captureBtn.textContent = 'Saving…';
  }
  console.log('[captureSessionLog] sessionId:', state.sessionId, 'apiBaseUrl:', apiBaseUrl);
  try {
    const payload = await requestJson(`/api/serial/${encodeURIComponent(state.sessionId)}/capture`, {
      method: 'POST',
      body: {},
    });
    console.log('[captureSessionLog] captured, lineCount:', payload.lineCount);
    appendTerminal(`[app] Captured ${payload.lineCount} lines -> ${payload.outputPath}`);
    updateSummary('Capture', `${payload.lineCount} lines`, payload.outputPath);
    addChatMessage({ role: 'system', meta: 'capture', content: `Captured ${payload.lineCount} lines to ${payload.outputPath}` });
  } catch (error) {
    console.error('[captureSessionLog] error:', error.message);
    appendTerminal(`[app] Capture failed: ${error.message}`);
    addChatMessage({ role: 'system', meta: 'error', content: `Capture failed: ${error.message}` });
  } finally {
    if (captureBtn) {
      captureBtn.disabled = false;
      captureBtn.textContent = 'Capture';
    }
  }
}

async function closeSession() {
  if (!state.sessionId) {
    appendTerminal('[app] no session selected.');
    return;
  }
  try {
    suppressReconnectFor(3000);
    cancelReconnect('session closed');
    await requestJson(`/api/sessions/${encodeURIComponent(state.sessionId)}`, { method: 'DELETE' });
    appendTerminal(`[app] session closed: ${state.sessionId}`);
    state.sessionId = '';
    resetAgentDriveAuthorization();
    // No active session means no stream to monitor. This path leaves the
    // terminal buffer in place, so the hits stay jumpable — only tracking stops.
    logMonitorStopForSession('session closed');
    renderPortLeds();
    updateFooterStatus();
    addChatMessage({ role: 'system', meta: 'session', content: 'Session closed.' });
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
    if (Array.isArray(payload.events) && payload.events.length) {
      const preview = payload.events.slice(0, 3).map((event) => `- ${event.name} @ line ${event.lineNumber}`).join('\n');
      addChatMessage({ role: 'assistant', meta: 'scan', markdown: true, content: `Detected **${payload.events.length}** known patterns:\n\n\`\`\`text\n${preview}\n\`\`\`` });
    } else {
      addChatMessage({ role: 'assistant', meta: 'scan', content: `Scanned ${payload.scannedLines || 0} lines. No known failures.` });
    }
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
    updateFooterStatus(0);
    return;
  }
  const head = events.slice(0, 3).map((event) => `${event.name}@L${event.lineNumber}`).join(' | ');
  setScanResultText(`Matched ${events.length}: ${head}`);
  updateSummary('Scan', `${events.length} events`, head);
  appendAiTrace(`[ai] scan matched ${events.length} events`);
  updateFooterStatus(events.length);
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
    addChatMessage({ role: 'assistant', meta: 'analysis', content: `Analysis ${payload.analysisId} focused with ${payload.contextIds.length} contexts.` });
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

  // Regex mode tracks the whole expression as one keyword; plain mode splits
  // on commas so several keywords can be added at once.
  const texts = isRegex ? [raw] : parseTrackKeywords(raw);
  if (!texts.length) return;

  for (const text of texts) {
    if (isRegex) {
      try {
        new RegExp(text, caseSensitive ? '' : 'i');
      } catch (e) {
        appendTerminal(`[monitor] Invalid regex: ${e.message}`);
        continue;
      }
    }
    state.logMonitor.keywords.push({
      id: `kw_${++logMonitorKeywordIdCounter}`,
      text,
      isRegex,
      caseSensitive,
      hits: 0,
      lastMatch: null,
    });
  }

  input.value = '';
  logMonitorRenderKeywords();
  logMonitorRenderStats();

  // Auto-start if not already running
  if (!state.logMonitor.enabled && state.logMonitor.keywords.length > 0) {
    logMonitorStart();
  }
}

function logMonitorRemoveKeyword(id) {
  const removed = state.logMonitor.keywords.find((keyword) => keyword.id === id);
  state.logMonitor.keywords = state.logMonitor.keywords.filter(k => k.id !== id);
  // Events are stored per matched line, so drop only the removed keyword and
  // keep events that other keywords still cover.
  if (removed) {
    const tracker = logMonitorTracker();
    tracker.matches = tracker.matches
      .map((match) => ({
        ...match,
        matchedKeywords: (match.matchedKeywords || []).filter((text) => text !== removed.text),
      }))
      .filter((match) => match.matchedKeywords.length > 0);
    state.logMonitor.matches = tracker.matches;
  }
  logMonitorRenderKeywords();
  logMonitorRenderStats();
  renderTrackHits();
  scheduleTrackRailRender();

  if (!state.logMonitor.keywords.length) {
    logMonitorStop();
  }
}

function logMonitorStart() {
  if (state.logMonitor.enabled) return;
  state.logMonitor.enabled = true;
  // Nothing is seeded from the screen: line numbers come from the buffer rows
  // each write lands on, so content that was already there needs no handling.
  // Only the half-assembled line is dropped, so tracking starts on a boundary.
  state.logMonitor.pendingLine = '';
  state.logMonitor.pendingPosition = null;
  logMonitorRenderStats();
  if (els.logMonitorToggle) {
    setButtonIcon(els.logMonitorToggle, 'pause');
    els.logMonitorToggle.title = 'Stop monitoring';
  }
  appendTerminal('[monitor] Tracking started.');
}

function logMonitorStop({ silent = false } = {}) {
  if (!state.logMonitor.enabled) { return; }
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

function logMonitorFeedRaw(rawText, chunk) {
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
  const parts = (pendingLine + rawText).split(/\r\n|\r|\n/);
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

  const starts = logMonitorLineStartRows(buffer, fromRow, lastRow, pendingBeganEarlier);
  const positionFor = (index) => {
    if (!chunk) { return null; }
    const row = starts[index];
    const offset = (typeof row === 'number' && fromRow >= 0) ? row - fromRow : 0;
    return { chunk, offset };
  };

  // The rows the lines fed below begin on, so the unfinished tail can be handed
  // the next free one.
  let beginsHere = 0;

  parts.forEach((line, index) => {
    const matchedKeywords = ProbexTracker.matchKeywords(line, state.logMonitor.keywords);
    // The first piece completes the line carried in from the previous write, so
    // it keeps that line's original position rather than starting a new row.
    const completesCarried = pendingBeganEarlier && index === 0;
    const position = completesCarried ? state.logMonitor.pendingPosition : positionFor(beginsHere);
    if (!completesCarried) { beginsHere += 1; }

    const event = tracker.feedLine(line, matchedKeywords, position);
    if (event) {
      state.logMonitor.lastMatchLine = event.lineNumber;
    }
    // Per-keyword counters drive the existing keyword chip badges.
    for (const kw of state.logMonitor.keywords) {
      if (!matchedKeywords.includes(kw.text)) { continue; }
      kw.hits++;
      if (event) { kw.lastMatch = event.lineNumber; }
    }
  });

  // The unfinished tail starts a row of its own only if a break happened in this
  // write; otherwise it is still the line carried in from before. A write with
  // no break at all cannot have started it.
  const tailIsNew = tail !== '' && !(pendingBeganEarlier && parts.length === 0);
  state.logMonitor.pendingPosition = tail === ''
    ? null
    : (tailIsNew ? positionFor(beginsHere) : state.logMonitor.pendingPosition);
  state.logMonitor.pendingLine = tail;

  // Mirror the model back onto the render state the UI reads.
  state.logMonitor.totalLines = tracker.lineCount;
  state.logMonitor.matches = tracker.matches;
  state.logMonitor.discarded = tracker.discarded;
  state.logMonitor.limitWarned = tracker.limitWarned;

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
// Mirrors the extension's rail: nearby hits collapse into brackets spanning
// their context window, each with a clickable dot that jumps the terminal to
// the hit.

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
  railEl.textContent = '';
  const hide = () => { railEl.classList.add('hidden'); };
  const matches = state.logMonitor.matches;
  if (!state.logMonitor.enabled || matches.length === 0) {
    hide();
    return;
  }

  const term = logMonitorActiveTerminal();
  const buffer = term?.buffer?.active;
  const rowsEl = term?.element?.querySelector('.xterm-rows');
  if (!buffer || !rowsEl) {
    hide();
    return;
  }

  // Shown before measuring: the `hidden` class is `display: none`, which zeroes
  // the box, so a hidden rail would always measure 0×0 and re-hide itself
  // forever. Every early return past this point hides it again.
  railEl.classList.remove('hidden');

  const railRect = railEl.getBoundingClientRect();
  const rowsRect = rowsEl.getBoundingClientRect();
  if (railRect.height <= 0 || rowsRect.height <= 0) {
    hide();
    return;
  }
  const rowHeight = rowsRect.height / Math.max(1, term.rows || 1);
  // The rail spans the host box while the rows are inset by the slot padding,
  // so screen rows must be offset to stay aligned with the text.
  const topOffset = rowsRect.top - railRect.top;
  const viewportY = Math.max(0, Number(buffer.viewportY || 0));
  const viewportEnd = viewportY + Math.max(1, term.rows || 1) - 1;
  const rowToY = (row) => topOffset + (row - viewportY + 0.5) * rowHeight;

  // Group visible hits whose context windows touch or overlap.
  const groups = [];
  const maxRendered = 200;
  const startIndex = Math.max(0, matches.length - maxRendered);
  for (let i = startIndex; i < matches.length; i += 1) {
    const match = matches[i];
    const resolved = logMonitorResolvePosition(match.position);
    // Only hits living in the terminal being drawn can be placed on its rail;
    // rows from another buffer would land on unrelated text.
    if (resolved.term && resolved.term !== term) { continue; }
    const row = resolved.row;
    if (row < 0) { continue; }
    const windowStart = Math.max(0, row - state.logMonitor.contextWindow);
    const windowEnd = row + state.logMonitor.contextWindow;
    if (windowEnd < viewportY || windowStart > viewportEnd) { continue; }

    const last = groups.length > 0 ? groups[groups.length - 1] : null;
    if (last && windowStart <= last.end + 1) {
      last.end = Math.max(last.end, windowEnd);
      last.matches.push({ match, row });
      if (match === state.logMonitor.activeEvent) { last.active = true; }
    } else {
      groups.push({
        start: windowStart,
        end: windowEnd,
        matches: [{ match, row }],
        active: match === state.logMonitor.activeEvent,
      });
    }
  }

  if (groups.length === 0) {
    hide();
    return;
  }

  for (const group of groups) {
    const bandStart = Math.max(group.start, viewportY);
    const bandEnd = Math.min(group.end, viewportEnd);
    const top = Math.max(0, rowToY(bandStart) - rowHeight / 2);
    const bottom = Math.min(railEl.clientHeight, rowToY(bandEnd) + rowHeight / 2);
    const target = group.active && state.logMonitor.activeEvent
      ? group.matches.find((item) => item.match === state.logMonitor.activeEvent) || group.matches[0]
      : group.matches[0];
    const keywords = Array.from(new Set(group.matches.flatMap((item) => item.match.matchedKeywords || [])));
    const title = `Jump to ${keywords.join(', ')} lines ${group.start + 1}-${group.end + 1}`
      + ` (${group.matches.length} hit${group.matches.length === 1 ? '' : 's'}, +/-${state.logMonitor.contextWindow} context)`;

    const bracket = document.createElement('div');
    bracket.className = 'track-bracket' + (group.active ? ' active' : '');
    bracket.style.top = `${top}px`;
    bracket.style.height = `${Math.max(18, bottom - top)}px`;

    // Curved right edge that joins the top/bottom arms into a bracket. Appended
    // first so the hit lines and the dot layer on top of it.
    const spine = document.createElement('span');
    spine.className = 'track-bracket-line';
    bracket.appendChild(spine);

    const hitLines = group.matches.map((item) => {
      const span = document.createElement('span');
      span.className = 'track-hit-line';
      span.style.top = `${Math.max(0, Math.min(bottom - top, rowToY(item.row) - top))}px`;
      return span;
    });
    hitLines.forEach((span) => bracket.appendChild(span));

    const dot = document.createElement('button');
    dot.type = 'button';
    dot.className = 'track-bracket-dot' + (group.active ? ' active' : '');
    dot.style.top = `${Math.max(0, Math.min(bottom - top, rowToY(target.row) - top))}px`;
    dot.title = title;
    dot.setAttribute('aria-label', title);
    dot.addEventListener('click', (event) => {
      event.preventDefault();
      event.stopPropagation();
      state.logMonitor.activeEvent = target.match;
      jumpToTrackMatch(target.match);
      scheduleTrackRailRender();
    });
    bracket.appendChild(dot);
    railEl.appendChild(bracket);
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
      <span class="track-hit-kw">${escapeHtml((match.matchedKeywords || []).join(', '))}</span>
      <span class="track-hit-text">${escapeHtml(match.line.trim().slice(0, 120))}</span>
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

function jumpToTrackMatch(match) {
  // Scrolls the terminal that OWNS the hit, not whichever one is active now: a
  // hit captured before a drop or reconnect belongs to a different buffer, where
  // its row would point at unrelated text.
  const { row, term } = logMonitorResolvePosition(match.position);
  if (!term || row < 0 || typeof term.scrollToLine !== 'function') {
    appendTerminal(`[monitor] ${logMonitorLineLabel(match.position)} is no longer in the terminal buffer.`);
    return;
  }
  try {
    term.scrollToLine(row);
  } catch (_) { /* ignore */ }
}


function logMonitorRenderKeywords() {
  if (!els.logMonitorKeywordList) return;
  const keywords = state.logMonitor.keywords;
  if (!keywords.length) {
    els.logMonitorKeywordList.innerHTML = '<div class="empty-note">No keywords. Add keywords above to start tracking.</div>';
    return;
  }
  els.logMonitorKeywordList.innerHTML = keywords.map(kw => `
    <div class="log-monitor-kw-chip" title="${escapeHtml(kw.isRegex ? 'regex' : 'plain')}: ${escapeHtml(kw.text)}${kw.caseSensitive ? ' (case-sensitive)' : ''}">
      <span class="log-monitor-kw-type">${kw.isRegex ? '.*' : 'ab'}</span>
      <span class="log-monitor-kw-text">${escapeHtml(kw.text.length > 28 ? kw.text.slice(0, 28) + '…' : kw.text)}</span>
      <span class="log-monitor-kw-hits">${kw.hits}</span>
      <button class="log-monitor-kw-remove" data-kw-id="${kw.id}" title="Remove keyword">${iconMarkup('trash')}</button>
    </div>
  `).join('');

  // Bind remove buttons
  els.logMonitorKeywordList.querySelectorAll('.log-monitor-kw-remove').forEach(btn => {
    btn.addEventListener('click', () => logMonitorRemoveKeyword(btn.dataset.kwId));
  });
}

function logMonitorRenderStats() {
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
  if (state.logMonitor.lastMatchLine === null) {
    els.logMonitorLastMatch.classList.add('hidden');
    return;
  }
  els.logMonitorLastMatch.classList.remove('hidden');
  const lastMatch = state.logMonitor.matches[state.logMonitor.matches.length - 1];
  if (lastMatch) {
    els.logMonitorLastMatch.innerHTML = `
      <span class="log-monitor-last-label">Last:</span>
      <span class="log-monitor-last-kw">${escapeHtml((lastMatch.matchedKeywords || []).join(', '))}</span>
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
    setSettingsSaveStatus('success', `Profile loaded at ${formatTimeLabel(new Date())}`);
  } catch (error) {
    appendTerminal(`[app] load profile failed: ${error.message}`);
    setSettingsSaveStatus('danger', `Profile load failed: ${error.message}`);
  }
}

async function saveProfile() {
  setSettingsSaveStatus('warning', 'Saving profile…');
  state.profile = {
    serial: readSerialProfile(),
    exports: readExportProfile(),
    settings: readAppSettings(),
    editor: readEditorSettings(),
    quickCommands: state.profile.quickCommands || [],
  };
  try {
    state.profile = await requestJson('/api/profile', { method: 'POST', body: state.profile });
    
    setSettingsSaveStatus('success', `Saved at ${formatTimeLabel(new Date())}`);
  } catch (error) {
    appendTerminal(`[app] save profile failed: ${error.message}`);
    setSettingsSaveStatus('danger', `Save failed: ${error.message}`);
  }
}

function setSettingsSaveStatus(tone, text) {
  if (!els.settingsSaveStatus) {
    return;
  }
  els.settingsSaveStatus.textContent = `${text} · ${UI_BUILD_ID}`;
  els.settingsSaveStatus.classList.remove('success', 'warning', 'danger');
  if (tone === 'success' || tone === 'warning' || tone === 'danger') {
    els.settingsSaveStatus.classList.add(tone);
  }
}

function formatTimeLabel(value) {
  try {
    return value.toLocaleTimeString([], {
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit',
      hour12: false,
    });
  } catch {
    return value.toISOString();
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

function applyAppSettings(settingsProfile) {
  const autoOpenAt = settingsProfile?.autoOpenAtPanel !== false;
  const atPanelVisible = settingsProfile?.atPanelVisible === true;
  setAtPanelVisible(atPanelVisible);
  if (els.settingAutoOpenAtPanel) {
    els.settingAutoOpenAtPanel.checked = autoOpenAt;
  }
  const scrollback = clampScrollback(settingsProfile?.scrollback);
  if (els.settingScrollback) { els.settingScrollback.value = String(scrollback); }
  applyScrollbackToTerminals(scrollback);
  // Font size owns its own applier: it has to refit every terminal, which the
  // scrollback path deliberately does not. `persist: false` because this profile
  // came from the server and echoing it back would be a write per boot.
  setTerminalFontSize(settingsProfile?.fontSize, { persist: false });
  const trackWindow = clampTrackWindowSize(settingsProfile?.trackWindowSize);
  if (els.settingTrackWindow) { els.settingTrackWindow.value = String(trackWindow); }
  if (els.logMonitorContextWindow) { els.logMonitorContextWindow.value = String(trackWindow); }
  state.logMonitor.contextWindow = trackWindow;
  if (els.settingTrackReportDir) { els.settingTrackReportDir.value = String(settingsProfile?.trackReportDir || ''); }
  // The sidebar is a menu of headers on every load, including a config import
  // that reaches applyAppSettings a second time. updateMasterCollapseButton()
  // used to ride along inside applySidebarCollapseState, so it has to be called
  // here or the master collapse button boots with a stale icon and title.
  setBlockExpanded('');
  updateMasterCollapseButton();
  setHighlightCardCollapsed(settingsProfile?.highlightRulesCollapsed !== false);
  // Load highlight rules from profile (override embedded defaults)
  if (Array.isArray(settingsProfile?.highlightRules) && settingsProfile.highlightRules.length > 0) {
    state.rawHighlightRules = settingsProfile.highlightRules;
    loadHighlightRules(settingsProfile.highlightRules);
  }
  // If no profile rules, keep the DEFAULT_HIGHLIGHT_RULES already loaded in boot()
  // Restore log monitor keywords from profile
  if (Array.isArray(settingsProfile?.logMonitorKeywords) && settingsProfile.logMonitorKeywords.length > 0) {
    state.logMonitor.keywords = settingsProfile.logMonitorKeywords.map(kw => ({
      id: `kw_${++logMonitorKeywordIdCounter}`,
      text: String(kw.text || ''),
      isRegex: Boolean(kw.isRegex),
      caseSensitive: Boolean(kw.caseSensitive),
      hits: 0,
      lastMatch: null,
    }));
    logMonitorRenderKeywords();
    logMonitorRenderStats();
  }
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
    autoOpenAtPanel: Boolean(els.settingAutoOpenAtPanel?.checked ?? true),
    atPanelVisible: Boolean(state.atPanelVisible),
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
    // sidebarCollapsedBlocks is deliberately absent: the sidebar accordion does
    // not persist which block is open, so boot is always the menu. The server
    // still sanitizes a legacy key back to [] for profiles that carry one.
    // Load-bearing: saveProfile() replaces state.profile.settings wholesale with
    // this object, so a key missing here is erased from the profile on save.
    highlightRulesCollapsed: Boolean(state.highlightRulesCollapsed),
    highlightRules: readHighlightRulesFromEditor(),
    logMonitorKeywords: state.logMonitor.keywords.map(kw => ({
      text: kw.text,
      isRegex: kw.isRegex,
      caseSensitive: kw.caseSensitive,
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
  const body = editorBuildBody();
  if (body.proto !== 'sftp' || !body.body.host) {
    showEditorToast('No SSH/SFTP target configured to read this file.', 'error');
    return;
  }
  body.body.remotePath = remotePath;
  await openFileInExternalEditor({ remoteBody: body.body, remotePath }, editorName);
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
    if (caseCb?.checked) { rule.caseSensitive = true; }
    if (wordCb?.checked) { rule.wholeWord = true; }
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
  nsModal.portList = document.getElementById('ns-port-list');
  nsModal.recentWrap = document.getElementById('ns-recent-wrap');
  nsModal.recentList = document.getElementById('ns-recent-list');
  nsModal.selectedInfo = document.getElementById('ns-selected-info');
  nsModal.selectedLabel = document.getElementById('ns-selected-label');
  nsModal.connectBtn = document.getElementById('ns-connect');
  nsModal.baudSelect = document.getElementById('ns-baud');
  nsModal.bytesizeSelect = document.getElementById('ns-bytesize');
  nsModal.paritySelect = document.getElementById('ns-parity');
  nsModal.stopbitsSelect = document.getElementById('ns-stopbits');
  nsModal.lineSelect = document.getElementById('ns-line-ending');
  nsModal.rtsctsToggle = document.getElementById('ns-rtscts');
  nsModal.xonxoffToggle = document.getElementById('ns-xonxoff');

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

async function openNewSessionModal(initialType = 'serial') {
  if (!nsModal.el) return;
  nsModal.selectedPort = '';
  nsModal.el.classList.remove('hidden');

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

  // poll for newly plugged ports while the modal is open. Uses the fast
  // pyserial-only pass (forced, so cache TTL cannot hide a fresh plug) — it is
  // cheap enough to run every 2.5s and does not block on module enrichment.
  nsModalPollTimer = setInterval(async () => {
    const before = nsModal.ports.map((p) => p.device).join(',');
    try {
      const payload = await fetchPortPayload({ enrich: false, force: true });
      const after = (payload.ports || []).map((p) => p.device).join(',');
      if (after !== before) {
        nsModal.ports = payload.ports || [];
        nsModal.groups = payload.groups || [];
        nsModal.portSignature = modalPortsSignature(payload);
        renderModalPorts();
      }
    } catch { /* ignore poll errors */ }
  }, 2500);
}

function closeNewSessionModal() {
  nsModal.el?.classList.add('hidden');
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
    const signature = modalPortsSignature(payload);
    if (painted && signature === nsModal.portSignature) {
      return;
    }
    painted = true;
    nsModal.ports = payload.ports || [];
    nsModal.groups = payload.groups || [];
    nsModal.portSignature = signature;
    renderModalPorts();
  });
}

function modalPortsSignature(payload) {
  return (payload.ports || [])
    .map((port) => [port.device, port.displayName, port.roleLabel].join('|'))
    .join(',');
}

function renderModalPorts() {
  if (!nsModal.portList) return;
  if (!nsModal.ports.length) {
    nsModal.portList.innerHTML = '<div class="ns-no-ports">No serial ports detected.</div>';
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
    } else if (type === 'telnet') {
      label = escapeHtml(entry.host || '') + ':' + (entry.telnetPort || 23);
    } else if (type === 'rdp') {
      label = escapeHtml(entry.host || '');
    } else {
      label = escapeHtml(entry.port || entry.host || '');
    }
    return '<button class="ns-recent-chip' + (isSelected ? ' is-selected' : '') + '" data-recent-key="' + escapeHtml(dedupKey) + '">' + label + '</button>';
  }).join('');
  nsModal.recentList.querySelectorAll('[data-recent-key]').forEach(function (btn) {
    btn.addEventListener('click', function () {
      var key = btn.getAttribute('data-recent-key') || '';
      selectModalRecent(key);
    });
  });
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
    if (nsModal.rtsctsToggle) nsModal.rtsctsToggle.checked = !!(entry.flowControl && entry.flowControl.rtscts);
    if (nsModal.xonxoffToggle) nsModal.xonxoffToggle.checked = !!(entry.flowControl && entry.flowControl.xonxoff);
    renderModalPorts();
  } else if (type === 'ssh') {
    switchNsSessionType('ssh');
    if (nsModal.sshHost) nsModal.sshHost.value = entry.host || '';
    if (nsModal.sshPort) nsModal.sshPort.value = String(entry.sshPort || 22);
    if (nsModal.sshUser) nsModal.sshUser.value = entry.username || '';
    if (nsModal.sshCommand && entry.command) nsModal.sshCommand.value = entry.command;
    updateSshAuthFields();
  } else if (type === 'telnet') {
    switchNsSessionType('telnet');
    if (nsModal.telnetHost) nsModal.telnetHost.value = entry.host || '';
    if (nsModal.telnetPort) nsModal.telnetPort.value = String(entry.telnetPort || 23);
    if (nsModal.telnetUser) nsModal.telnetUser.value = entry.username || '';
    if (nsModal.telnetCommand && entry.command) nsModal.telnetCommand.value = entry.command;
  } else if (type === 'rdp') {
    switchNsSessionType('rdp');
    if (nsModal.rdpHost) nsModal.rdpHost.value = entry.host || '';
    if (nsModal.rdpPort) nsModal.rdpPort.value = String(entry.port || 3389);
    if (nsModal.rdpUser) nsModal.rdpUser.value = entry.username || '';
  }

  renderModalRecents();
  updateModalConnect();
}

// Legacy wrapper for port list clicks (serial only)
function selectModalPort(port) {
  nsModal.selectedPort = port;
  if (nsModal.sessionType !== 'serial') switchNsSessionType('serial');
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
  const command = (nsModal.sshCommand?.value || '').trim();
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

  closeNewSessionModal();
  await connectPort({
    portOverride: nsModal.selectedPort,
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
    addChatMessage({ role: 'system', meta: 'telnet', content: `Telnet connected: ${host}. Session: ${result.sessionId}` });
    await refreshSessions();
    activateSessionById(result.sessionId);
  } catch (err) {
    addChatMessage({ role: 'system', meta: 'telnet error', content: `Telnet connect failed: ${err.message}` });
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
    addChatMessage({
      role: 'system', meta: 'rdp',
      content: `RDP client command:\n\`\`\`\n${result.clientCommand}\n\`\`\`\n\nCopy and run this command in your terminal to connect.`
    });
  } catch (err) {
    addChatMessage({ role: 'system', meta: 'rdp error', content: `RDP preview failed: ${err.message}` });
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
  const command = (nsModal.sshCommand?.value || '').trim() || 'exec "${SHELL:-/bin/sh}" -l';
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

  closeNewSessionModal();

  try {
    const result = await requestJson('/api/ssh/connect', { method: 'POST', body });
    addChatMessage({ role: 'system', meta: 'ssh', content: `SSH connected: ${host}. Session: ${result.sessionId}` });
    await refreshSessions();
    hydrateFileTransferFromSession(result);
    // Auto-select the new SSH session
    activateSessionById(result.sessionId);
    // Auto-switch to explorer sidebar for SSH sessions. Idempotent on purpose:
    // this is a side effect of connecting, so an already-open explorer must not
    // be toggled shut under the user (expandSidebarBlock would).
    setBlockExpanded('sidebar-explorer');
    hydrateExplorerFromActiveSsh();
    // If the session is already connected (fast SSH), browse immediately;
    // otherwise the WebSocket 'connected' handler will trigger the browse.
    var sess = (state.sessionsCache || []).find(function(s) { return s.sessionId === result.sessionId; });
    if (sess && sess.state === 'connected') {
      explorerBrowse();
    }
  } catch (err) {
    addChatMessage({ role: 'system', meta: 'ssh error', content: `SSH connect failed: ${err.message}` });
  }
}

function activateSessionById(sessionId) {
  if (!sessionId) return;
  const info = (state.sessionsCache || []).find((s) => s.sessionId === sessionId);
  if (!info || String(info.state || '').toLowerCase() !== 'connected') return;
  if (!terminalMap.has(sessionId)) createSessionTerminal(sessionId, info.port);
  state.sessionId = sessionId;
  activateSessionTerminal(sessionId);
  refreshActiveSessionItemClass();
  updateFooterStatus();
  updatePortLeds();
  if (state.activeTab !== 'terminal') {
    setActiveTab('terminal');
  }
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
    addChatMessage({ role: 'system', meta: 'script', content: `Loaded script file: ${file.name}` });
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
  const context = getEffectiveTerminalContext();
  const payload = state.activeConsoleTab === 'device'
    ? state.deviceText
    : state.activeConsoleTab === 'ai'
      ? state.aiTraceText
      : context.text;
  const tab = state.activeConsoleTab || 'output';
  const rangeList = tab === 'output' ? context.ranges : [];
  const exportText = tab === 'output' && Array.isArray(rangeList) && rangeList.length > 0
    ? buildLineNumberedRangeText(rangeList)
    : String(payload || '');
  const exportedContent = buildConsoleExportContent(exportText, {
    tab,
    ranges: rangeList,
  });
  const serialName = resolveSerialNameForExport();
  const fileName = `${sanitizeFileToken(serialName)}-${timeStampForFileCompact()}.log`;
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
    if (tab === 'output' && Array.isArray(context.ranges) && context.ranges.length > 0) {
      appendTerminal(`[app] exported ${tab} log (${context.ranges.length} range(s)) -> ${saved.outputPath}`);
    } else {
      appendTerminal(`[app] exported ${tab} log -> ${saved.outputPath}`);
    }
    await saveProfile();
  } catch (error) {
    appendTerminal(`[app] export ${tab} log failed: ${error.message}`);
    const rangeSuffix = buildRangeFileSuffix(tab, rangeList || []);
    downloadTextFile(exportedContent, `${sanitizeFileToken(serialName)}${rangeSuffix}-${timeStampForFile()}.log`, 'text/plain;charset=utf-8');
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
    addChatMessage({ role: 'system', meta: 'ai export', content: 'AI prompt exported to local file.' });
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
    addChatMessage({ role: 'system', meta: 'context', content: `Imported ${importedCount} context file(s).` });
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
  
  renderPortLeds();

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
    renderPortLeds();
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
          addChatMessage({ role: 'system', meta: 'qc import', content: `Import failed: ${err.message}` });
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

  form.classList.remove('hidden');
}

function qcSaveEdit() {
  const data = {
    name: (document.getElementById('qc-edit-name')?.value || '').trim(),
    category: document.getElementById('qc-edit-category')?.value || 'custom',
    command: (document.getElementById('qc-edit-command')?.value || '').trim(),
    description: (document.getElementById('qc-edit-desc')?.value || '').trim(),
    tags: (document.getElementById('qc-edit-tags')?.value || '').split(',').map((t) => t.trim()).filter(Boolean),
    favorite: document.getElementById('qc-edit-favorite')?.checked || false,
  };

  if (!data.name || !data.command) return;

  const cmds = state.profile.quickCommands.filter((c) => typeof c !== 'string');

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
  saveProfile().catch(() => {});
  renderQuickCommands();
  qcRenderManageList();

  document.getElementById('qc-manage-form')?.classList.add('hidden');
  qcManageEditId = null;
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
  addChatMessage({ role: 'system', meta: 'qc export', content: `Exported ${userCmds.length} commands.` });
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
  addChatMessage({ role: 'system', meta: 'qc import', content: `Imported ${added} new, ${updated} updated commands.` });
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
      payload = JSON.parse(event.data);
    } catch {
      return;
    }
    handleSocketMessage(payload);
  });
}

async function handleSocketMessage(payload) {
  if (typeof payload.type === 'string' && payload.type.startsWith('agent.')) {
    handleAgentEvent(payload);
    return;
  }
  if (payload.type === 'serial.data' && payload.data) {
    // An idle main panel adopts whichever session speaks first, which is how it
    // learns about a session it never saw created.
    if (!state.sessionId && payload.sessionId) {
      state.sessionId = String(payload.sessionId);
    }
    const decoded = decodeBase64Utf8(payload.data);
    enqueueTerminalData(payload.sessionId || state.sessionId || '', decoded);
    return;
  }
  if (payload.type === 'session.state') {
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
          setBlockExpanded('sidebar-explorer');
          hydrateExplorerFromActiveSsh();
          explorerBrowse();
        } else if (!cached.type) {
          // Stub entry without type — refresh now to determine if this is an SSH session
          await refreshSessionsImmediate();
          var refreshed = (state.sessionsCache || []).find(function(s) { return s.sessionId === sid; });
          if (refreshed && refreshed.type === 'ssh') {
            setBlockExpanded('sidebar-explorer');
            hydrateExplorerFromActiveSsh();
            explorerBrowse();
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
          setBlockExpanded('sidebar-explorer');
          hydrateExplorerFromActiveSsh();
          explorerBrowse();
        }
      }
    }
    if ((payload.state === 'failed' || payload.state === 'disconnected' || payload.state === 'closed')
      && payload.sessionId === state.sessionId
      && Date.now() > state.suppressReconnectUntil) {
      state.sessionId = '';
      // The port this grant was for is gone, so the grant goes with it. The
      // task itself is the server's to end; it reports back as `agent.ended`.
      resetAgentDriveAuthorization();
      // The monitored port went away — a yanked cable, a device that reset, a
      // failure. Nothing is arriving from it any more, so tracking has to stop
      // rather than sit at "Active" against a stream that no longer exists. The
      // hits captured so far survive and stay jumpable: this path keeps the
      // terminal buffer, and the auto-reconnect below may bring the link back.
      logMonitorStopForSession(`session ${payload.state}`);
      scheduleReconnect(`session ${payload.state}`);
    }
    // Debounce: WebSocket can fire multiple state messages rapidly during
    // connect/disconnect/delete. Coalesce them into a single refresh.
    refreshSessionsDebounced();
    renderPortLeds();
    updateFooterStatus();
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
    addChatMessage({
      role: 'system',
      meta: 'failure',
      content: '⚠️ Detected **' + escapeHtml(p.name || 'Unknown') + '**' +
        (p.lineNumber ? ' at line ' + p.lineNumber : '') + '\n\n' +
        '`' + escapeHtml(p.line || '') + '`\n\n' +
        '<button class="analyze-failure-btn" data-event="' + encodeURIComponent(JSON.stringify(p)) + '">' + iconMarkup('zap') + 'Ask AI to analyze</button>',
      markdown: true,
    });
    // Bind the button after DOM insertion
    setTimeout(function () {
      var btn = document.querySelector('.analyze-failure-btn[data-event]');
      if (btn && !btn._bound) {
        btn._bound = true;
        btn.addEventListener('click', function () {
          var eventData;
          try { eventData = JSON.parse(decodeURIComponent(btn.getAttribute('data-event') || '{}')); } catch (e) { eventData = {}; }
          if (els.aiQuestionInput) {
            els.aiQuestionInput.value = 'I detected a ' + (eventData.name || 'failure') +
              ' at line ' + (eventData.lineNumber || '?') +
              ': ' + (eventData.line || '') +
              '. What is this and how do I fix it?';
          }
          focusAiInput();
          // Remove the button to prevent duplicate clicks
          btn.remove();
        });
      }
    }, 50);
  }
}

function enqueueTerminalData(sessionId, text) {
  const key = String(sessionId || '');
  const value = String(text || '');
  if (!value) return;
  terminalDataQueue.set(key, (terminalDataQueue.get(key) || '') + value);
  if (terminalDataFlushFrame) return;
  terminalDataFlushFrame = requestAnimationFrame(flushTerminalDataQueue);
}

function flushTerminalDataQueue() {
  terminalDataFlushFrame = 0;
  const batches = Array.from(terminalDataQueue.entries());
  terminalDataQueue.clear();
  for (const [sessionId, text] of batches) {
    const isActive = !sessionId || sessionId === state.sessionId;
    if (isActive) {
      appendTerminal(text, false);
      appendDeviceLog(text, false);
      // The chunk is opened BEFORE the write so its marker pins the row the
      // write starts on; the tracker is fed once xterm has applied it, at which
      // point the buffer says where each line landed.
      const chunk = logMonitorWantsFeed() ? logMonitorBeginChunk(xterm) : null;
      writeLiveTerminal(text, chunk ? () => logMonitorFeedRaw(text, chunk) : undefined);
      continue;
    }
    const entry = terminalMap.get(sessionId);
    if (entry) {
      entry.xterm?.write(text);
      entry.text = appendBoundedText(entry.text || '', text, false, MAX_TERMINAL_TEXT_CHARS);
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
  const normalizedTab = tab === 'logs' ? 'analysis' : tab;
  const validTabs = ['terminal', 'analysis', 'sms-pdu', 'file-xfer', 'editor', 'usb-tree'];
  const nextTab = validTabs.includes(normalizedTab) ? normalizedTab : 'terminal';
  state.activeTab = nextTab;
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
  if (nextTab === 'terminal' || nextTab === 'analysis' || nextTab === 'sms-pdu' || nextTab === 'file-xfer' || nextTab === 'editor' || nextTab === 'usb-tree') {
    highlightRailAction(nextTab);
  }
  if (nextTab === 'analysis') {
    scheduleConsoleRender();
  }
  // First visit loads; later visits reuse what is already on screen, because the
  // backend caches for 15s and a rescan on every tab switch would be a bus read
  // the user did not ask for.
  if (nextTab === 'usb-tree' && !state.usbTree) {
    void loadUsbTree();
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
    const displayName = isRemote
      ? `${escapeHtml(session.type || '')}://${escapeHtml(session.host || session.port || session.sessionId)}`
      : escapeHtml(session.port || session.sessionId);
    const displayMeta = isRemote
      ? `${escapeHtml(session.state || '')} · ${escapeHtml(session.command || '')}`
      : escapeHtml(session.state || '');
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
  // mode (USB tree, analysis, editor) changes nothing the user can see.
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
  if (nsModal.sshCommand) nsModal.sshCommand.value = session.command || '';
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
  } catch (error) {
    console.error('[refreshDrawerSessions]', error.message);
  }
}

function renderDrawerSessions(sessions) {
  if (!els.drawerSessionList) return;
  const deduped = deduplicateSessions(sessions);
  if (!deduped.length) {
    els.drawerSessionList.innerHTML = '<div class="empty-note">No active sessions.<br>Click + New Session to connect.</div>';
    return;
  }
  els.drawerSessionList.innerHTML = deduped.map((session) => {
    const stateLabel = String(session.state || '').toLowerCase();
    const isConnected = stateLabel === 'connected';
    const isFailed = stateLabel === 'failed' || stateLabel === 'closed';
    const isSsh = session.type === 'ssh';
    const displayName = isSsh
      ? `ssh://${escapeHtml(session.host || session.port || session.sessionId)}`
      : escapeHtml(session.port || session.sessionId);
    const displayMeta = isSsh
      ? `${escapeHtml(session.state || '')} · ${escapeHtml(session.command || '')}`
      : `${escapeHtml(session.state || '')} · ${session.baudrate || ''} baud`;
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
  // Bind session selection
  els.drawerSessionList.querySelectorAll('[data-session-id]').forEach((button) => {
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
  els.drawerSessionList.querySelectorAll('[data-retry-session]').forEach((button) => {
    button.addEventListener('click', (event) => {
      event.preventDefault();
      event.stopPropagation();
      const sid = button.getAttribute('data-retry-session') || '';
      void retrySession(sid);
    });
  });
  els.drawerSessionList.querySelectorAll('[data-open-session]').forEach((button) => {
    button.addEventListener('click', (event) => {
      event.preventDefault();
      event.stopPropagation();
      const sid = button.getAttribute('data-open-session') || '';
      selectSessionForView(sid);
    });
  });
  els.drawerSessionList.querySelectorAll('[data-delete-session]').forEach((button) => {
    button.addEventListener('click', (event) => {
      event.preventDefault();
      event.stopPropagation();
      const sid = button.getAttribute('data-delete-session') || '';
      button.disabled = true;
      void deleteSession(sid, sessions);
    });
  });
}

function renderRecentDrawerSessions() {
  if (!els.drawerRecentList || !els.drawerRecentLabel) return;

  // Show recent sessions that are NOT currently active
  const activeSessionIds = new Set((state.sessionsCache || []).map(function (s) {
    return s.sessionId;
  }));
  const inactiveRecents = (state.recentSessions || []).filter(function (entry) {
    return !activeSessionIds.has(entry.lastSessionId || '');
  });

  if (!inactiveRecents.length) {
    els.drawerRecentLabel.classList.add('hidden');
    els.drawerRecentList.innerHTML = '';
    return;
  }

  els.drawerRecentLabel.classList.remove('hidden');
  els.drawerRecentList.innerHTML = inactiveRecents.map(function (entry) {
    var typeLabel = String(entry.type || '').toLowerCase();
    var displayName = '';
    var displayMeta = '';
    if (typeLabel === 'serial') {
      displayName = escapeHtml(entry.port || '');
      displayMeta = (entry.baudrate || '') + ' baud';
    } else if (typeLabel === 'ssh') {
      displayName = 'ssh://' + escapeHtml((entry.username ? entry.username + '@' : '') + (entry.host || '') + ':' + (entry.sshPort || 22));
      displayMeta = escapeHtml(entry.command || '');
    } else if (typeLabel === 'telnet') {
      displayName = 'telnet://' + escapeHtml((entry.host || '') + ':' + (entry.telnetPort || 23));
      displayMeta = escapeHtml(entry.command || '');
    } else {
      displayName = escapeHtml(entry.port || entry.host || '');
      displayMeta = '';
    }

    var lastTime = '';
    try {
      if (entry.lastConnectedAt) {
        lastTime = new Date(entry.lastConnectedAt).toLocaleString(void 0, {
          month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit',
        });
      }
    } catch (e) { /* ignore */ }

    var dedupKey = recentEntryDedupKey(entry);
    return '<div class="session-item recent-session-item" data-recent-key="' + escapeHtml(dedupKey) + '" role="button" tabindex="0">'
      + '<span class="session-status-dot recent"></span>'
      + '<span class="session-main">'
        + '<span class="session-name">' + displayName + '</span>'
        + '<span class="session-meta">' + escapeHtml(displayMeta) + (lastTime ? ' · ' + escapeHtml(lastTime) : '') + '</span>'
      + '</span>'
      + '<span class="session-actions">'
        + '<button class="icon-btn session-open-btn" data-reconnect-key="' + escapeHtml(dedupKey) + '" title="Reconnect">' + iconMarkup('refresh') + '</button>'
        + '<button class="icon-btn session-delete-btn" data-remove-recent="' + escapeHtml(dedupKey) + '" title="Remove from history">' + iconMarkup('trash') + '</button>'
      + '</span>'
    + '</div>';
  }).join('');

  // Bind reconnect clicks
  els.drawerRecentList.querySelectorAll('[data-reconnect-key]').forEach(function (btn) {
    btn.addEventListener('click', function (event) {
      event.preventDefault();
      event.stopPropagation();
      var key = btn.getAttribute('data-reconnect-key') || '';
      void reconnectFromRecent(key);
    });
  });

  // Bind remove-from-history clicks
  els.drawerRecentList.querySelectorAll('[data-remove-recent]').forEach(function (btn) {
    btn.addEventListener('click', function (event) {
      event.preventDefault();
      event.stopPropagation();
      var key = btn.getAttribute('data-remove-recent') || '';
      void removeRecentHistoryEntry(key);
    });
  });

  // Also bind selection on the entire item row
  els.drawerRecentList.querySelectorAll('[data-recent-key]').forEach(function (row) {
    row.addEventListener('click', function () {
      var key = row.getAttribute('data-recent-key') || '';
      void reconnectFromRecent(key);
    });
  });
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
    void connectPort({
      portOverride: entry.port,
      baudrate: entry.baudrate,
      bytesize: entry.bytesize,
      parity: entry.parity,
      stopbits: entry.stopbits,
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
        command: entry.command || 'exec "${SHELL:-/bin/sh}" -l',
        strictHostKeyChecking: false,
        getPty: true,
      };
      var result = await requestJson('/api/ssh/connect', { method: 'POST', body: body });
      addChatMessage({ role: 'system', meta: 'ssh', content: 'SSH reconnected: ' + entry.host + '. Session: ' + result.sessionId });
      await refreshSessions();
      selectSessionForView(result.sessionId);
      // Auto-switch to explorer sidebar for SSH reconnects (idempotent).
      setBlockExpanded('sidebar-explorer');
      hydrateExplorerFromActiveSsh();
      var sess = (state.sessionsCache || []).find(function(s) { return s.sessionId === result.sessionId; });
      if (sess && sess.state === 'connected') {
        explorerBrowse();
      }
    } catch (err) {
      addChatMessage({ role: 'system', meta: 'ssh error', content: 'SSH reconnect failed: ' + err.message });
    }
  } else if (entry.type === 'telnet') {
    try {
      var body = {
        host: entry.host,
        port: entry.telnetPort || 23,
        username: entry.username || '',
        command: entry.command || '',
      };
      var result = await requestJson('/api/telnet/connect', { method: 'POST', body: body });
      addChatMessage({ role: 'system', meta: 'telnet', content: 'Telnet reconnected: ' + entry.host + '. Session: ' + result.sessionId });
      await refreshSessions();
      selectSessionForView(result.sessionId);
    } catch (err) {
      addChatMessage({ role: 'system', meta: 'telnet error', content: 'Telnet reconnect failed: ' + err.message });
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
  renderPortLeds();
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
    renderPortLeds();
    updateFooterStatus();
  } else {
    destroySessionTerminal(sessionId);
  }
  await refreshSessionsImmediate();
  refreshActiveSessionItemClass();
}

function destroySessionTerminal(sessionId) {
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
      } else if (btn.classList.contains('action-capture')) {
        event.preventDefault();
        void captureDeviceCard(sid);
      } else if (btn.classList.contains('action-retry')) {
        event.preventDefault();
        const port = btn.getAttribute('data-device-port') || '';
        if (port) void connectPort({ portOverride: port });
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
  if (!sessionId) return;
  try {
    suppressReconnectFor(3000);
    cancelReconnect('manual disconnect');
    const session = getActiveSessionInfo(sessionId);
    const protocol = session && (session.type === 'ssh' || session.type === 'telnet') ? session.type : 'serial';
    await requestJson(`/api/${protocol}/${encodeURIComponent(sessionId)}/disconnect`, { method: 'POST', body: {} });
    appendTerminal(`[app] disconnected ${sessionId}`);
    if (state.sessionId === sessionId) {
      state.sessionId = '';
      destroySessionTerminal(sessionId);
      updateFooterStatus();
      writeToTerminals('\r\n\x1b[33m[disconnect] session disconnected\x1b[0m\r\n');
      addChatMessage({ role: 'system', meta: 'session', content: 'Session disconnected.' });
    }
    await refreshSessions();
  } catch (error) {
    appendTerminal(`[app] disconnect failed: ${error.message}`);
  }
}

async function captureDeviceCard(sessionId) {
  if (!sessionId) {
    appendTerminal('[app] No active session — connect a serial port first.');
    return;
  }
  appendTerminal(`[app] Capturing session ${sessionId}…`);
  try {
    const payload = await requestJson(`/api/serial/${encodeURIComponent(sessionId)}/capture`, {
      method: 'POST',
      body: {},
    });
    appendTerminal(`[app] Captured ${payload.lineCount} lines -> ${payload.outputPath}`);
    updateSummary('Capture', `${payload.lineCount} lines`, payload.outputPath);
    addChatMessage({ role: 'system', meta: 'capture', content: `Captured ${payload.lineCount} lines to ${payload.outputPath}` });
  } catch (error) {
    appendTerminal(`[app] Capture failed: ${error.message}`);
    addChatMessage({ role: 'system', meta: 'error', content: `Capture failed: ${error.message}` });
  }
}

function renderSessionControls(sessions) {
  if (!els.sessionCtrlCards) return;
  const deduped = deduplicateSessions(sessions);
  
  if (!deduped.length) {
    els.sessionCtrlCards.innerHTML = '<div class="empty-note">No active sessions.<br>Connect a device to see controls.</div>';
    return;
  }

  // Only render the currently active session's card.
  // For a full list of all sessions use the sidebar Sessions drawer.
  var activeSession = state.sessionId
    ? deduped.find(function (s) { return s.sessionId === state.sessionId; })
    : null;

  if (!activeSession) {
    els.sessionCtrlCards.innerHTML = '<div class="empty-note">No session selected.<br>Click a session in the sidebar or Sessions drawer to view controls.</div>';
    return;
  }

  var sessionsToRender = [activeSession];

  els.sessionCtrlCards.innerHTML = sessionsToRender.map((session) => {
    const stateLabel = String(session.state || '').toLowerCase();
    const isConnected = stateLabel === 'connected';
    const isFailed = stateLabel === 'failed' || stateLabel === 'closed' || stateLabel === 'disconnected';
    const isRemote = session.type === 'ssh' || session.type === 'telnet';
    const displayName = isRemote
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
    let actionsHtml = '';
    if (isConnected) {
      actionsHtml = `
        <button class="device-card-action action-disc" data-device-sid="${escapeHtml(session.sessionId)}">${iconMarkup('power')}Disconnect</button>
        <button class="device-card-action action-capture" data-device-sid="${escapeHtml(session.sessionId)}">${iconMarkup('scan')}Capture</button>
      `;
    } else if (isFailed) {
      actionsHtml = `
        <button class="device-card-action action-retry" data-device-sid="${escapeHtml(session.sessionId)}" data-device-port="${escapeHtml(session.port || '')}">${iconMarkup('refresh')}Retry</button>
        <button class="device-card-action action-remove" data-device-sid="${escapeHtml(session.sessionId)}">${iconMarkup('trash')}Remove</button>
      `;
    } else {
      actionsHtml = `
        <button class="device-card-action action-retry" data-device-sid="${escapeHtml(session.sessionId)}" data-device-port="${escapeHtml(session.port || '')}">${iconMarkup('refresh')}Retry</button>
        <button class="device-card-action action-remove" data-device-sid="${escapeHtml(session.sessionId)}">${iconMarkup('trash')}Remove</button>
      `;
    }
    
    return `
    <div class="device-card${isActive ? ' is-active' : ''}" data-device-sid="${escapeHtml(session.sessionId)}" role="button" tabindex="0">
      <div class="device-card-head">
        <span class="device-card-status ${escapeHtml(stateLabel)}"></span>
        ${typeBadge}
        <span class="device-card-name">${displayName}</span>
        <span class="device-card-state ${escapeHtml(stateLabel)}">${stateText}</span>
      </div>
      <div class="device-card-body">
        ${errorHtml}
        ${actionsHtml}
      </div>
    </div>
    `;
  }).join('');
}


function deduplicateSessions(sessions) {
  if (!Array.isArray(sessions) || !sessions.length) return [];
  // For each unique port, keep the connected session or the most recent non-connected one
  const byPort = new Map();
  for (const session of sessions) {
    const port = session.port || session.sessionId;
    const existing = byPort.get(port);
    if (!existing) {
      byPort.set(port, session);
      continue;
    }
    const existingConnected = String(existing.state || '').toLowerCase() === 'connected';
    const newConnected = String(session.state || '').toLowerCase() === 'connected';
    if (newConnected) {
      byPort.set(port, session); // always prefer connected
    } else if (!existingConnected) {
      // both non-connected: keep the one with the later sessionId
      if (String(session.sessionId) > String(existing.sessionId)) {
        byPort.set(port, session);
      }
    }
  }
  return Array.from(byPort.values());
}

async function requestJson(pathname, options = {}) {
  const response = await fetch(`${apiBaseUrl}${pathname}`, {
    method: options.method || 'GET',
    headers: authHeaders({
      'content-type': 'application/json',
      'x-probex-client': 'desktop-renderer',
    }),
    body: options.body ? JSON.stringify(options.body) : undefined,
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
  return state;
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
  if (!nodeId) return false;
  let found = false;
  (function walk(nodes) {
    (nodes || []).forEach(function (node) {
      if (node.id === nodeId) found = true;
      if (!found) walk(node.children);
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

  const text = devices.length + ' 个设备 · ' + ports.length + ' 个串口';
  if (els.usbTreeMeta) els.usbTreeMeta.textContent = text;
  if (els.usbTreeHeadStatus) els.usbTreeHeadStatus.textContent = text;
}

function usbFilterMatches(node, needle) {
  if (!needle) return true;
  const haystack = [
    node.label, node.id, node.product, node.manufacturer, node.serial,
    node.driver, node.class_triple, node.vid_pid, (node.tty || []).join(' '),
    (node.roles || []).map(function (role) { return role.label + ' ' + role.kind; }).join(' '),
  ].map(function (value) { return String(value || '').toLowerCase(); }).join(' ');
  return haystack.includes(needle);
}

//: Ids that should be drawn: a node is drawn when it matches on its own or
//: because something under it does. Building the set first is what keeps a
//: match's ancestors visible without also dragging in its siblings.
function usbVisibleIds(nodes, needle) {
  const visible = new Set();
  (nodes || []).forEach(function walk(node) {
    let hit = usbFilterMatches(node, needle);
    (node.children || []).forEach(function (child) {
      if (walk(child)) hit = true;
    });
    if (hit) visible.add(node.id);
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

  const caveats = usbTreeCaveats(tree);
  if (els.usbTreeNote) {
    els.usbTreeNote.innerHTML = caveats.map(function (text) {
      return '<div class="usb-note-line">' + escapeHtml(text) + '</div>';
    }).join('');
    els.usbTreeNote.classList.toggle('hidden', caveats.length === 0);
  }

  const needle = String(state.usbTreeFilterText || '').trim().toLowerCase();
  const visible = usbVisibleIds(tree.hosts || [], needle);

  // The connector lines are collected in the walk, because what they depend on
  // is only resolved here: collapsing and filtering decide which siblings are
  // drawn, and only a drawn sibling is something a line can travel down to.
  // `lasts` holds one flag per ancestor level, saying whether that ancestor was
  // the last of *its* drawn siblings -- which is exactly what decides vertical
  // from blank, since nothing can follow the last one.
  const rows = [];
  (function walk(nodes, lasts) {
    const drawn = (nodes || []).filter(function (node) { return visible.has(node.id); });
    drawn.forEach(function (node, index) {
      const isLast = index === drawn.length - 1;
      rows.push({ node: node, isLast: isLast, lasts: lasts });
      // While a filter is on, the expansion state is read but not obeyed: the
      // whole matching branch is drawn. Otherwise typing "ttyUSB" would show the
      // ancestors of a match and stop at the collapsed node holding it -- a result
      // with the thing you searched for missing from it. This is deliberately a
      // read rather than an expand, so clearing the filter puts the tree back
      // exactly as the reader had it.
      if (!needle && !state.usbTreeExpanded.has(node.id)) return;
      walk(node.children, lasts.concat([isLast]));
    });
  })(tree.hosts, []);

  els.usbTreeList.innerHTML = rows.length
    ? rows.map(usbRowHtml).join('')
    : '<div class="usb-detail-empty">没有匹配的节点。</div>';
}

function usbRowHtml(entry) {
  const node = entry.node;
  const children = node.children || [];
  const expanded = state.usbTreeExpanded.has(node.id);
  const toggle = children.length
    ? (expanded ? '▾' : '▸')
    : '·';
  const selected = node.id === state.usbTreeSelected;

  const roles = (node.roles || []).map(function (role) {
    const weak = role.confidence && role.confidence !== 'high';
    // The basis lines go in the tooltip one per line. Each is escaped first and
    // the separator is joined in afterwards: `escapeHtml` would turn an `&#10;`
    // passed through it into the literal text "&#10;", and a raw newline in an
    // attribute value is collapsed to a space by the parser before the tooltip
    // ever sees it. The entity is the only spelling that survives both.
    const title = (role.basis || []).map(escapeHtml).join('&#10;');
    return '<span class="usb-role' + (weak ? ' is-weak' : '') + '" title="' + title + '">'
      + escapeHtml(role.label || role.kind) + (weak ? '·' + usbConfidenceText(role.confidence) : '')
      + '</span>';
  }).join('');

  const tty = (node.tty || []).length
    ? '<span class="usb-tty">' + escapeHtml(node.tty.join(' ')) + '</span>'
    : '';

  // The toggle marker is on the triangle, not on the row: the click handler
  // asks `closest('[data-usb-toggle]')`, so putting it on the row would make
  // every click in the row -- including on the label -- a toggle, and no node
  // with children could ever be selected.
  const toggleHtml = '<span class="usb-toggle' + (children.length ? '' : ' is-empty') + '"'
    + (children.length ? ' data-usb-toggle="' + escapeHtml(node.id) + '"' : '')
    + '>' + toggle + '</span>';

  return '<div class="usb-row' + (selected ? ' is-selected' : '')
    + '" data-usb-node="' + escapeHtml(node.id) + '"'
    + ' role="treeitem" aria-selected="' + (selected ? 'true' : 'false') + '">'
    + usbGuidesHtml(entry)
    + toggleHtml
    + '<span class="usb-node-label">' + escapeHtml(node.label || node.id) + '</span>'
    + '<span class="usb-node-summary">' + escapeHtml(usbNodeSummary(node)) + '</span>'
    + roles + tty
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

  const head = '<div class="usb-detail-head">'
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
    usbFieldRow('速率', node.speed ? node.speed + ' Mbps' : ''),
    usbFieldRow('状态', node.state),
    usbFieldRow('厂商', node.manufacturer),
    usbFieldRow('产品', node.product),
    usbFieldRow('序列号', node.serial),
    // The tty names, which is what the reader takes away from here. This row
    // used to read `node.device_node_id`, a field the backend has never emitted,
    // so it was always empty and always dropped -- the one fact the pane is for,
    // silently missing from it.
    usbFieldRow('串口设备', (node.tty || []).join(' ')),
  ].filter(Boolean).join('');
  if (fields) {
    sections.push('<div class="usb-section"><div class="usb-section-title">Facts</div>'
      + '<div class="usb-fields">' + fields + '</div></div>');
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
    if (!button) return;
    void openSessionOnUsbPort(button.getAttribute('data-usb-open'));
  });

  els.usbTreeRefresh?.addEventListener('click', function () { void loadUsbTree(true); });
  els.usbTreeExpand?.addEventListener('click', function () { expandAllUsbNodes(true); });
  els.usbTreeCollapse?.addEventListener('click', function () { expandAllUsbNodes(false); });
  els.usbTreeCopy?.addEventListener('click', function () {
    const text = usbTreeAsText();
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

function updateSummary(key, value, detail) {
  if (!els.analysisSummary) {
    return;
  }
  els.analysisSummary.innerHTML = [
    rowHtml(key, value),
    rowHtml('Detail', detail),
    rowHtml('Mode', state.sendMode.toUpperCase()),
  ].join('');
}

function rowHtml(key, value) {
  return `<div class="summary-row"><span class="summary-key">${escapeHtml(key)}</span><span class="summary-value">${escapeHtml(String(value || ''))}</span></div>`;
}

function renderPortLeds() {
  if (!els.portLeds) return;
  const sessions = state.sessionsCache || [];
  const deduped = deduplicateSessions(sessions);

  if (!deduped.length) {
    els.portLeds.innerHTML = '<div class="led-unit is-vacant"><span class="port-led empty"></span><span class="led-label">&mdash;</span></div>';
    return;
  }

  // Assign a consistent color per port in rainbow order (stable across re-renders)
  const portColors = ['c0', 'c1', 'c2', 'c3', 'c4', 'c5'];
  let colorIdx = 0;
  const portColorMap = new Map();

  let html = '';
  for (const session of deduped) {
    const stateLabel = String(session.state || 'unknown').toLowerCase();
    const portLabel = escapeHtml(session.port || session.sessionId || '?');
    const shortPort = escapeHtml((session.port || '?').replace(/\/dev\//, ''));
    const isActive = session.sessionId === state.sessionId;

    const portKey = session.port || session.sessionId || '';
    if (!portColorMap.has(portKey)) {
      portColorMap.set(portKey, portColors[colorIdx % portColors.length]);
      colorIdx++;
    }
    const cc = portColorMap.get(portKey);

    if (stateLabel === 'failed') {
      html += `<div class="led-unit is-err${isActive ? ' is-active' : ''}">
        <span class="port-led failed pulse-err" title="${portLabel} — failed"></span>
        <span class="led-label">${shortPort}</span>
      </div>`;
    } else if (stateLabel === 'connected') {
      html += `<div class="led-unit is-live${isActive ? ' is-active' : ''}">
        <span class="port-led on ${cc} pulse-live" title="${portLabel} — connected${isActive ? ' (active)' : ''}"></span>
        <span class="led-label">${shortPort}</span>
      </div>`;
    } else {
      html += `<div class="led-unit${isActive ? ' is-active' : ''}">
        <span class="port-led idle" title="${portLabel} — ${escapeHtml(session.state || 'unknown')}${isActive ? ' (active)' : ''}"></span>
        <span class="led-label">${shortPort}</span>
      </div>`;
    }
  }

  els.portLeds.innerHTML = html;
}

function setBusy(isBusy, label = 'Running') {
  state.isBusy = isBusy;
  updateFooterStatus();
}

function updateFooterStatus(markerCount) {
  if (els.footerRuntime) {
    els.footerRuntime.innerHTML = state.isBusy
      ? '<span class="status-dot"></span>probeX <b>busy</b>'
      : '<span class="status-dot"></span>probeX';
  }
  if (els.footerSession) {
    const sessionLabel = state.sessionId ? state.sessionId : 'No session';
    els.footerSession.innerHTML = `<span class="status-dot"></span>${escapeHtml(sessionLabel)}`;
    els.footerSession.title = sessionLabel;
  }
  if (els.footerMarkers && typeof markerCount === 'number') {
    els.footerMarkers.textContent = `Markers ${markerCount}`;
  }
  if (els.footerMode) {
    els.footerMode.textContent = state.sendMode.toUpperCase();
  }
  if (els.footerPlatform) {
    els.footerPlatform.textContent = 'Linux';
  }
  updateTerminalSessionBadge();
  updateExplorerCloseButton();
  // The port hold is per-session, so switching sessions has to re-evaluate it.
  // This is the one place every session change already passes through.
  updateAgentDriveUi();
}

function updateExplorerCloseButton() {
  if (!els.explorerCloseSession) return;
  const hasSession = Boolean(state.sessionId);
  els.explorerCloseSession.disabled = !hasSession;
  els.explorerCloseSession.title = hasSession ? 'Close current session' : 'No session selected';
  if (els.closeTerminalSessionBtn) {
    // Hide (don't just disable) when there is no session: the clear-range button
    // renders a close glyph in the same header row, so a disabled one next to it
    // reads as a duplicate control. Nothing to close => nothing to show.
    els.closeTerminalSessionBtn.classList.toggle('hidden', !hasSession);
  }
}

// The badge pill also holds the close-session button, so label writes must land
// on the inner text span — writing to the pill itself would drop the button.
function setTerminalSessionBadgeText(text) {
  var target = els.terminalSessionBadgeText || els.terminalSessionBadge;
  if (target) { target.textContent = text; }
}

function updateTerminalSessionBadge() {
  if (!els.terminalSessionBadge) { return; }
  var badge = els.terminalSessionBadge;

  if (!state.sessionId) {
    setTerminalSessionBadgeText('No session');
    badge.className = 'terminal-session-badge no-session';
    badge.title = 'No active session';
    return;
  }

  // Look up session info: prefer sessionsCache, fall back to terminalMap
  var info = (state.sessionsCache || []).find(function(s) { return s.sessionId === state.sessionId; });
  var portLabel = '';
  var stateLabel = '';
  var baud = '';

  if (info) {
    portLabel = info.port || '';
    stateLabel = String(info.state || '').toLowerCase();
    baud = info.baudrate || '';
  }

  // Fallback: terminalMap entry may have port even before sessionsCache is populated
  if (!portLabel) {
    var entry = terminalMap.get(state.sessionId);
    if (entry && entry.port) {
      portLabel = entry.port;
    }
  }
  if (!stateLabel) {
    // If we still have no state, check if the terminal slot has a writeln banner
    stateLabel = 'connecting';
  }
  if (!baud) {
    baud = state.serialConfig.baudrate || '?';
  }

  // Still no port — show a shortened sessionId so it's not raw garbage
  if (!portLabel) {
    var shortId = state.sessionId.replace(/^sess_/, '').slice(0, 12);
    setTerminalSessionBadgeText(shortId);
    badge.className = 'terminal-session-badge state-connecting';
    badge.title = 'Session: ' + state.sessionId;
    return;
  }

  // Normal display path
  var sessionType = String(info?.type || '').toLowerCase();
  var shortPort = portLabel.replace(/^\/dev\//, '');
  var isRemoteSession = sessionType === 'ssh' || sessionType === 'telnet';
  var displayText = isRemoteSession ? shortPort : shortPort + ' @ ' + baud;
  var cssClass = 'terminal-session-badge state-' + stateLabel;
  var titleText = isRemoteSession
    ? sessionType.toUpperCase() + ' ' + portLabel + ' - ' + stateLabel
    : portLabel + ' @ ' + baud + ' - ' + stateLabel;

  // AT port tag
  if (!isRemoteSession && stateLabel === 'connected' && isLikelyAtPort(portLabel)) {
    displayText = shortPort + ' @ ' + baud + ' AT';
  }

  // Add connecting/failed state suffix
  if (stateLabel === 'connecting') {
    displayText = isRemoteSession ? shortPort + ' connecting' : shortPort + ' @ ' + baud + ' connecting';
  } else if (stateLabel === 'failed' || stateLabel === 'closed' || stateLabel === 'disconnected') {
    displayText = shortPort + ' (' + stateLabel + ')';
  }

  setTerminalSessionBadgeText(displayText);
  badge.className = cssClass;
  badge.title = titleText;
}

function setTerminal(value) {
  state.terminalText = clampTextBuffer(value, MAX_TERMINAL_TEXT_CHARS);
  if (state.activeTab === 'analysis' && state.activeConsoleTab === 'output') {
    scheduleConsoleRender();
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
}

/**
 * Sends keystrokes to a session's device.
 *
 * `targetSessionId` defaults to the active session, which is what every caller
 * meant before the sidebar could hold a session of its own; the mirror passes
 * its bound id explicitly so typing there cannot land in the main panel's port.
 */
async function sendRawData(text, targetSessionId) {
  const sessionId = targetSessionId || resolveActiveSessionId();
  if (!sessionId) {
    return;
  }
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
    var source = rule.wholeWord ? '\\b' + escapeRegex(text) + '\\b' : escapeRegex(text);
    try {
      return { pattern: new RegExp(source, rule.caseSensitive ? 'g' : 'gi'), sgr: ruleToSgr(rule) };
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
  var carryOver = '';
  var flushTimer = null;

  function flushCarryOver() {
    if (flushTimer !== null) { clearTimeout(flushTimer); flushTimer = null; }
    if (!carryOver) return;
    var text = carryOver;
    carryOver = '';
    origWrite(highlightLinePreserveSgr(text));
  }

  function scheduleCarryOverFlush() {
    if (flushTimer !== null) return;
    flushTimer = setTimeout(flushCarryOver, 60);
  }

  function write(data) {
    if (!data) return;

    // No highlight rules — pure passthrough
    if (state.highlightRules.length === 0) {
      if (carryOver) { origWrite(carryOver); carryOver = ''; }
      if (flushTimer !== null) { clearTimeout(flushTimer); flushTimer = null; }
      origWrite(data);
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
    } else {
      carryOver = remainder;
    }

    if (out) origWrite(out);

    // Schedule a short flush for carryOver — handles interactive echoes
    // that arrive one character at a time with no line terminator.
    if (carryOver) {
      scheduleCarryOverFlush();
    }

    // Safety: if carryOver grows excessively, force-flush immediately
    if (carryOver.length > 8192) {
      flushCarryOver();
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
  syncXtermLineHeight();
  // The rail positions hits in viewport coordinates, so it must follow scroll
  // and resize as well as new data.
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

// Ctrl+G is bound on the capture phase: xterm would otherwise forward it as BEL
// (0x07) to the serial device before a bubble-phase handler on document ran.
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

  window.addEventListener('keydown', (event) => {
    if (event.key.toLowerCase() !== 'g'
      || !(event.ctrlKey || event.metaKey)
      || event.altKey
      || event.shiftKey) {
      return;
    }
    if (!lineJumpShortcutApplies(event)) {
      return;
    }
    event.preventDefault();
    event.stopPropagation();
    openLineJumpBar(0);
  }, true);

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
    <button class="line-context-menu-item" data-line-action="goto" type="button">Go to line…<span class="line-context-menu-key">Ctrl+G</span></button>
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
// line to Copy / Build AI Prompt.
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
    `# Port: ${port}`,
    `# Baudrate: ${baudrate}`,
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

function syncXtermLineHeight() {
  const nextHeight = measureXtermCellHeight();
  if (!nextHeight || !els.xtermLineNumbers) {
    return;
  }
  if (Math.abs(nextHeight - state.xtermCellHeight) < 0.25) {
    return;
  }
  state.xtermCellHeight = nextHeight;
  els.xtermLineNumbers.style.setProperty('--xterm-cell-height', `${nextHeight}px`);
}

function measureXtermCellHeight() {
  const rowsEl = els.xtermHost?.querySelector('.xterm-rows');
  const rows = Math.max(1, Number(xterm?.rows || 1));
  if (!rowsEl) {
    return getXtermCellHeight();
  }
  const height = rowsEl.getBoundingClientRect().height / rows;
  return Number.isFinite(height) && height > 0 ? height : getXtermCellHeight();
}

function getXtermCellHeight() {
  return state.xtermCellHeight > 0 ? state.xtermCellHeight : 15;
}

function setDeviceConsole(value) {
  state.deviceText = clampTextBuffer(value, MAX_DEVICE_TEXT_CHARS);
  if (state.activeTab === 'analysis' && state.activeConsoleTab === 'device') {
    scheduleConsoleRender();
  }
}

function appendDeviceLog(value, addNewline = true) {
  const next = appendBoundedText(state.deviceText, value, addNewline, MAX_DEVICE_TEXT_CHARS);
  setDeviceConsole(next);
}

function setAiTrace(value) {
  state.aiTraceText = clampTextBuffer(value, MAX_AI_TRACE_TEXT_CHARS);
  if (state.activeTab === 'analysis' && state.activeConsoleTab === 'ai') {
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

function renderConsole() {
  if (!els.analysisConsole) {
    return;
  }
  if (state.activeConsoleTab === 'monitor') {
    renderMonitorTab();
    return;
  }
  if (state.activeConsoleTab === 'scan') {
    renderScanTab();
    return;
  }
  // Show text console, hide detail view
  els.analysisConsole.classList.remove('hidden');
  if (els.analysisDetail) {
    els.analysisDetail.classList.add('hidden');
  }
  const content = state.activeConsoleTab === 'device'
    ? state.deviceText
    : state.activeConsoleTab === 'ai'
      ? state.aiTraceText
      : state.terminalText;
  els.analysisConsole.textContent = content;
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
  html += `<span class="monitor-stat">Keywords: <strong>${keywords.length}</strong></span>`;
  html += `<span class="monitor-stat">Hits: <strong>${totalHits}</strong></span>`;
  html += `<span class="monitor-stat">Lines: <strong>${state.logMonitor.totalLines}</strong></span>`;
  html += `<span class="monitor-stat">Status: <strong class="${state.logMonitor.enabled ? 'monitor-active' : 'monitor-idle'}">${state.logMonitor.enabled ? '<span class="status-dot"></span>Active' : '<span class="status-dot is-idle"></span>Idle'}</strong></span>`;
  html += '</div>';

  if (!matches.length) {
    html += '<div class="empty-note" style="margin-top:16px;">No keyword matches yet. Add keywords in the Log Monitor sidebar and keep tracking.</div>';
  } else {
    html += '<div class="monitor-timeline">';
    html += '<div class="monitor-timeline-head">';
    html += '<span class="monitor-col-ln">Line</span>';
    html += '<span class="monitor-col-kw">Keyword</span>';
    html += '<span class="monitor-col-text">Matched Line</span>';
    html += '</div>';
    const recent = matches.slice(-200);
    for (let i = recent.length - 1; i >= 0; i--) {
      const m = recent[i];
      const lineLabel = logMonitorLineLabel(m.position);
      html += `<div class="monitor-timeline-row" data-line="${lineLabel}">`;
      html += `<span class="monitor-col-ln">${lineLabel}</span>`;
      html += `<span class="monitor-col-kw">${escapeHtml((m.matchedKeywords || []).join(', '))}</span>`;
      html += `<span class="monitor-col-text">${escapeHtml(m.line.length > 100 ? m.line.slice(0, 100) + '…' : m.line)}</span>`;
      html += '</div>';
    }
    html += '</div>';
  }
  html += '</div>';
  els.analysisDetail.innerHTML = html;
}

function renderScanTab() {
  if (els.analysisConsole) els.analysisConsole.classList.add('hidden');
  if (!els.analysisDetail) return;
  els.analysisDetail.classList.remove('hidden');

  const scan = state.latestScan;
  let html = '<div class="monitor-tab">';

  if (!scan) {
    html += '<div class="empty-note" style="margin-top:16px;">No scan results. Run "Scan Log for Failures" (Ctrl+Shift+S) to analyze the current log.</div>';
  } else if (!scan.events || !scan.events.length) {
    html += `<div class="monitor-stats-bar"><span class="monitor-stat">Scanned: <strong>${scan.scannedLines || 0}</strong> lines</span></div>`;
    html += '<div class="empty-note" style="margin-top:16px;">No known failure patterns detected.</div>';
  } else {
    // Group by severity
    const groups = { Critical: [], High: [], Medium: [], Low: [] };
    for (const ev of scan.events) {
      const sev = ev.severity || 'Low';
      if (groups[sev]) groups[sev].push(ev);
      else groups.Low.push(ev);
    }

    html += `<div class="monitor-stats-bar">`;
    html += `<span class="monitor-stat">Scanned: <strong>${scan.scannedLines || 0}</strong> lines</span>`;
    html += `<span class="monitor-stat">Events: <strong>${scan.events.length}</strong></span>`;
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

function setConsoleTab(tab) {
  state.activeConsoleTab = tab;
  els.consoleTabs.forEach((item) => {
    item.classList.toggle('is-active', item.dataset.consoleTab === tab);
  });
  scheduleConsoleRender();
}

// The assistant panel takes up to 320px out of the workspace. Below this much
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

  // Re-fit xterm terminals so they fill the reclaimed space.
  fitAllTerminals();
}

function openSettingsModal() {
  refreshSettingsElementRefs();
  // Sync reconnect fields from state
  if (els.settingAutoReconnect) els.settingAutoReconnect.checked = state.serialConfig.autoReconnect;
  if (els.settingReconnectDelay) els.settingReconnectDelay.value = state.serialConfig.reconnectDelayMs;
  if (els.settingReconnectAttempts) els.settingReconnectAttempts.value = state.serialConfig.reconnectMaxAttempts;
  els.settingsModal?.classList.remove('hidden');
  // Render highlight rules editor
  if (!state.rawHighlightRules || !state.rawHighlightRules.length) {
    // Seed from profile if available, otherwise from embedded defaults
    var profileRules = state.profile.settings?.highlightRules;
    state.rawHighlightRules = (Array.isArray(profileRules) && profileRules.length > 0)
      ? profileRules.slice()
      : DEFAULT_HIGHLIGHT_RULES.map(function(r) { return Object.assign({}, r); });
  }
  renderHighlightRules();
  els.exportDirInput?.focus();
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
    { id: 'clear-xterm', title: 'Clear Terminal', description: 'Clear xterm display', shortcut: 'Ctrl+L', action: () => { clearTerminals(); } },
    { id: 'clear', title: 'Clear Output Buffer', description: 'Clear terminal log buffer', action: () => { clearTerminalBuffer(); } },
    { id: 'toggle-at', title: 'Toggle AT Panel', description: 'Show or hide AT command composer', action: () => { setAtPanelVisible(!state.atPanelVisible); void saveProfile(); } },
    { id: 'toggle-sidebar', title: 'Toggle Sidebar', description: 'Collapse or expand the sidebar', action: () => toggleSidebar() },
    { id: 'toggle-ai', title: 'Toggle AI Panel', description: 'Show or hide Neuro Assistant', action: () => toggleConsolePanel() },
    { id: 'text-mode', title: 'Text Send Mode', description: 'Switch to text command mode', action: () => setSendMode('text') },
    { id: 'hex-mode', title: 'HEX Send Mode', description: 'Switch to hex command mode', action: () => setSendMode('hex') },

    // ── Data / Analysis ───────────────────────────────────────────────────
    { id: 'capture', title: 'Capture Session Log', description: 'Save current buffer to file', action: () => void captureSessionLog() },
    { id: 'export-log', title: 'Export Terminal Log', description: 'Export terminal log to file', action: () => void exportTerminalLog() },
    { id: 'ai', title: 'Build AI Prompt', description: 'Generate AI response from logs', action: () => void buildPrompt() },
    { id: 'export-ai', title: 'Export AI Prompt File', description: 'Download markdown prompt for external AI', action: () => void exportAiPrompt() },
    { id: 'scan', title: 'Scan Log for Failures', description: 'Run pattern matching analysis', shortcut: 'Ctrl+Shift+S', action: () => void scanCurrentLog() },
    { id: 'monitor-toggle', title: 'Toggle Log Monitor', description: 'Start/stop keyword monitoring', shortcut: 'Ctrl+Shift+M', action: () => logMonitorToggle() },
    { id: 'monitor-export', title: 'Export Monitor Report', description: 'Save monitor results as markdown', action: () => void logMonitorExport() },
    { id: 'clear-range', title: 'Clear Line Selections', description: 'Clear all line-number range selections', action: () => { clearLineSelection(); syncLineSelectionControls(); } },
    { id: 'go-to-line', title: 'Go to Line…', description: 'Jump the terminal to a line number', shortcut: 'Ctrl+G', action: () => openLineJumpBar(0) },
    { id: 'next-line-mark', title: 'Jump to Next Mark', description: 'Walk forward through the lines marked in the terminal', shortcut: 'F2', action: () => stepLineMark(1) },
    { id: 'previous-line-mark', title: 'Jump to Previous Mark', description: 'Walk back through the lines marked in the terminal', shortcut: 'F1', action: () => stepLineMark(-1) },
    { id: 'clear-line-marks', title: 'Clear Line Marks', description: 'Drop every mark made on the active terminal', action: () => clearLineMarks() },

    // ── Navigation ────────────────────────────────────────────────────────
    { id: 'tab-terminal', title: 'Terminal Tab', description: 'Switch to terminal view', shortcut: 'Ctrl+1', action: () => setActiveTab('terminal') },
    { id: 'tab-analysis', title: 'Analysis Tab', description: 'Switch to analysis view', shortcut: 'Ctrl+2', action: () => setActiveTab('analysis') },
    { id: 'sms-pdu', title: 'SMS PDU Tool', description: 'Encode / decode SMS PDU hex strings', action: () => { setActiveTab('sms-pdu'); highlightRailAction('sms-pdu'); } },
    { id: 'file-xfer', title: 'File Transfer', description: 'FTP / SFTP file operations', action: () => { setActiveTab('file-xfer'); highlightRailAction('file-xfer'); } },
    { id: 'usb-tree', title: 'USB Device Tree', description: 'Topology, serial roles and the evidence behind them', action: () => { setActiveTab('usb-tree'); highlightRailAction('usb-tree'); } },
    { id: 'usb-tree-refresh', title: 'Rescan USB Bus', description: 'Rebuild the USB device tree', action: () => { setActiveTab('usb-tree'); highlightRailAction('usb-tree'); void loadUsbTree(true); } },
    { id: 'focus-input', title: 'Focus Command Input', description: 'Jump to AT command input', shortcut: 'Ctrl+K', action: () => { els.terminalInput?.focus(); els.terminalInput?.select(); } },

    // ── Settings ──────────────────────────────────────────────────────────
    { id: 'settings', title: 'Open Settings', description: 'Open runtime preferences', shortcut: 'Ctrl+3', action: () => openSettingsModal() },
  ];
}

function openCommandPalette() {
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

function addChatMessage({ role = 'assistant', meta = '', content = '', markdown = false }) {
  if (!els.chatThread) {
    return null;
  }
  const bubble = document.createElement('article');
  bubble.className = `chat-bubble ${role}`;
  const metaEl = document.createElement('div');
  metaEl.className = 'bubble-meta';
  metaEl.textContent = meta || role;
  const contentEl = document.createElement('div');
  contentEl.className = 'bubble-content';
  contentEl.innerHTML = markdown ? renderRichMarkdown(content) : `<p>${escapeHtml(content)}</p>`;
  bubble.append(metaEl, contentEl);
  els.chatThread.appendChild(bubble);
  scrollChatToEnd();
  return { bubble, contentEl };
}

async function streamAssistantMarkdown(markdownText) {
  const output = addChatMessage({ role: 'assistant', meta: 'ai response', content: '', markdown: true });
  if (!output) {
    return;
  }
  const { bubble, contentEl } = output;
  bubble.classList.add('streaming');
  const full = String(markdownText || '');
  let cursor = 0;
  const step = Math.max(18, Math.round(full.length / 48));
  while (cursor < full.length) {
    cursor = Math.min(full.length, cursor + step);
    contentEl.innerHTML = renderRichMarkdown(full.slice(0, cursor));
    scrollChatToEnd();
    await delay(14);
  }
  bubble.classList.remove('streaming');
}

function renderRichMarkdown(text) {
  const source = String(text || '');
  const codeRe = /```([a-zA-Z0-9_-]+)?\n([\s\S]*?)```/g;
  let html = '';
  let cursor = 0;
  let match;

  while ((match = codeRe.exec(source)) !== null) {
    html += paragraphsHtml(source.slice(cursor, match.index));
    const language = (match[1] || 'text').toLowerCase();
    html += codeBlockHtml(language, match[2] || '');
    cursor = match.index + match[0].length;
  }
  html += paragraphsHtml(source.slice(cursor));
  return html || '<p></p>';
}

function paragraphsHtml(text) {
  const value = String(text || '').trim();
  if (!value) {
    return '';
  }
  return value
    .split(/\n{2,}/)
    .map((chunk) => `<p>${escapeHtml(chunk).replace(/\n/g, '<br>')}</p>`)
    .join('');
}

function codeBlockHtml(language, code) {
  return `<div class="code-block"><div class="code-head">${escapeHtml(language)}</div><pre class="code-body"><code>${highlightCode(code, language)}</code></pre></div>`;
}

function highlightCode(code, language) {
  let escaped = escapeHtml(code);
  escaped = escaped.replace(/(#[^\n]*)/g, '<span class="token-comment">$1</span>');
  escaped = escaped.replace(/(\/\/[^\n]*)/g, '<span class="token-comment">$1</span>');
  escaped = escaped.replace(/("[^"]*"|'[^']*')/g, '<span class="token-string">$1</span>');
  escaped = escaped.replace(/\b(\d+(?:\.\d+)?)\b/g, '<span class="token-number">$1</span>');

  const keywordSet = language === 'python'
    ? ['def', 'class', 'return', 'import', 'from', 'if', 'else', 'elif', 'for', 'while', 'try', 'except', 'with', 'as']
    : language === 'json'
      ? ['true', 'false', 'null']
      : ['echo', 'export', 'sudo', 'npm', 'python', 'node', 'if', 'then', 'fi', 'for', 'done'];

  const keywordRe = new RegExp(`\\b(${keywordSet.join('|')})\\b`, 'g');
  return escaped.replace(keywordRe, '<span class="token-keyword">$1</span>');
}

function scrollChatToEnd() {
  if (els.chatThread) {
    els.chatThread.scrollTop = els.chatThread.scrollHeight;
  }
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
    if (state.fileTransferSshSessionId) body.sshSessionId = state.fileTransferSshSessionId;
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
  if (els.fxPassword && auth === 'password') els.fxPassword.value = nsModal.sshPassword?.value || '';
  if (els.fxKeyFile && auth === 'key') els.fxKeyFile.value = (nsModal.sshKeyFile?.value || '').trim();
  if (els.fxStrictCheck) els.fxStrictCheck.checked = nsModal.sshStrictCheck?.checked ?? false;
  if (els.fxCurrentPath) els.fxCurrentPath.value = '.';
  if (els.fxListPath) els.fxListPath.value = '.';
  state.fileTransferSshSessionId = '';
  updateFxConnectionStatus();
}

function hydrateFileTransferFromActiveSsh() {
  const active = (state.sessionsCache || []).find((session) =>
    session.sessionId === state.sessionId && session.type === 'ssh'
  ) || (state.sessionsCache || []).find((session) =>
    session.type === 'ssh' && String(session.state || '').toLowerCase() === 'connected'
  );
  if (!active) {
    updateFxConnectionStatus('No active SSH session found.');
    return false;
  }
  setFxProto('sftp');
  if (els.fxHost) els.fxHost.value = active.host || '';
  if (els.fxPort) els.fxPort.value = String(active.sshPort || 22);
  if (els.fxUser) els.fxUser.value = active.username || '';
  if (els.fxCurrentPath) els.fxCurrentPath.value = '.';
  if (els.fxListPath) els.fxListPath.value = '.';
  state.fileTransferSshSessionId = active.sessionId || '';
  updateFxConnectionStatus('Using active SSH connection.');
  hydrateExplorerFromFileTransfer();
  return true;
}

function hydrateFileTransferFromSession(session) {
  if (!session || session.type !== 'ssh') return false;
  setFxProto('sftp');
  if (els.fxHost) els.fxHost.value = session.host || '';
  if (els.fxPort) els.fxPort.value = String(session.sshPort || 22);
  if (els.fxUser) els.fxUser.value = session.username || '';
  state.fileTransferSshSessionId = session.sessionId || '';
  updateFxConnectionStatus('Using active SSH connection.');
  hydrateExplorerFromFileTransfer();
  return true;
}

function hydrateExplorerFromActiveSsh() {
  const ok = hydrateFileTransferFromActiveSsh();
  if (!ok) {
    renderExplorerTree([], 'No active SSH session found.');
    return false;
  }
  hydrateExplorerFromFileTransfer();
  return true;
}

function hydrateExplorerFromFileTransfer() {
  if (els.explorerPath && els.fxCurrentPath) els.explorerPath.value = els.fxCurrentPath.value || '.';
  if (els.explorerPassword && els.fxPassword) els.explorerPassword.value = els.fxPassword.value || '';
  if (els.explorerKeyFile && els.fxKeyFile) els.explorerKeyFile.value = els.fxKeyFile.value || '';
  updateExplorerTarget();
}

function syncExplorerCredentialsToFileTransfer() {
  setFxProto('sftp');
  if (els.fxPassword && els.explorerPassword) els.fxPassword.value = els.explorerPassword.value || '';
  if (els.fxKeyFile && els.explorerKeyFile) els.fxKeyFile.value = els.explorerKeyFile.value || '';
  updateExplorerTarget();
}

function updateExplorerTarget(note = '') {
  if (!els.explorerTarget) return;
  const host = (els.fxHost?.value || '').trim();
  const port = els.fxPort?.value || '22';
  const user = (els.fxUser?.value || '').trim();
  if (!host) {
    els.explorerTarget.textContent = note || 'No SSH target.';
    return;
  }
  els.explorerTarget.textContent = `${user ? user + '@' : ''}${host}:${port}${note ? ' · ' + note : ''}`;
}

async function explorerBrowse(pathOverride = null) {
  setFxProto('sftp');
  syncExplorerCredentialsToFileTransfer();
  const pathValue = pathOverride ?? (els.explorerPath?.value || els.fxCurrentPath?.value || '.');
  if (els.fxCurrentPath) els.fxCurrentPath.value = String(pathValue || '.').trim() || '.';
  if (els.fxListPath) els.fxListPath.value = els.fxCurrentPath?.value || '.';
  if (els.explorerPath) els.explorerPath.value = els.fxCurrentPath?.value || '.';
  renderExplorerTree([], 'Loading...');
  const { proto, body } = fxBuildBody();
  if (proto !== 'sftp' || !body.host) {
    renderExplorerTree([], 'Use an active SSH session or fill SFTP target first.');
    updateExplorerTarget('No target');
    return;
  }
  body.path = els.explorerPath?.value || '.';
  try {
    const result = await requestJsonWithTimeout('/api/sftp/list', { method: 'POST', body }, 22000);
    if (els.explorerPath) els.explorerPath.value = result.path || body.path;
    if (els.fxCurrentPath) els.fxCurrentPath.value = result.path || body.path;
    if (els.fxListPath) els.fxListPath.value = result.path || body.path;
    resetExplorerTree(result.entries || []);
    renderExplorerTree(null, '');
    renderFxTree(result.entries || [], '');
    showFxOutput(els.fxListOutput, formatFxListing(result.entries || []));
    updateExplorerTarget();
  } catch (err) {
    renderExplorerTree([], explorerErrorMessage(err));
    updateExplorerTarget('Browse failed');
  }
}

function explorerErrorMessage(err) {
  const message = String(err?.message || err || '');
  if (/timed out|timeout/i.test(message)) {
    return 'SFTP browse timed out. Check password/key, network, and SFTP service.';
  }
  if (/permission denied|authentication|password|publickey|batchmode/i.test(message)) {
    return 'SFTP authentication failed. Active SSH reuse may be unavailable here; use fallback password/key and refresh.';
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
      throw new Error('SFTP browse timed out. Check password/key, network, and SFTP service.');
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
  // Find the active SSH session
  const active = (state.sessionsCache || []).find(function (session) {
    return session.type === 'ssh' && String(session.state || '').toLowerCase() === 'connected';
  });
  if (!active || !active.sessionId) {
    renderExplorerTree([], 'No active SSH session found.');
    return;
  }
  // Ensure explorer is hydrated from the active SSH session
  if (!hydrateExplorerFromActiveSsh()) return;
  try {
    var result = await requestJson('/api/ssh/cwd', {
      method: 'POST',
      body: { sshSessionId: active.sessionId },
    });
    var cwd = (result.cwd || '/').trim();
    if (els.explorerPath) els.explorerPath.value = cwd;
    if (els.fxCurrentPath) els.fxCurrentPath.value = cwd;
    if (els.fxListPath) els.fxListPath.value = cwd;
    void explorerBrowse(cwd);
  } catch (err) {
    renderExplorerTree([], 'Failed to query terminal CWD: ' + (err.message || String(err)));
  }
}

function renderExplorerTree(entries, message) {
  if (!els.explorerTree) return;
  if (Array.isArray(entries)) {
    resetExplorerTree(entries);
  }
  const items = state.explorer.roots;
  if (message) {
    els.explorerTree.innerHTML = `<div class="explorer-empty">${escapeHtml(message)}</div>`;
    return;
  }
  if (!items.length) {
    els.explorerTree.innerHTML = '<div class="explorer-empty">No files in this directory.</div>';
    return;
  }
  els.explorerTree.innerHTML = '';
  appendExplorerRows(items, 0);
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
}

function appendExplorerRows(items, depth) {
  items.forEach((entry) => {
    const remotePath = String(entry.path || '');
    const isExpanded = state.explorer.expanded.has(remotePath);
    const isLoading = state.explorer.loading.has(remotePath);
    const row = document.createElement('button');
    row.type = 'button';
    row.className = 'explorer-row' + (entry.isDir ? ' is-dir' : ' is-file') + (state.explorer.selectedPath === remotePath ? ' is-selected' : '');
    row.style.setProperty('--depth', String(depth));
    row.innerHTML = `
      <span class="explorer-twist">${entry.isDir ? (isLoading ? '…' : iconMarkup(isExpanded ? 'chevron-down' : 'chevron-right')) : ''}</span>
      <span class="explorer-icon">${renderMaterialFileIcon(entry, { expanded: isExpanded })}</span>
      <span class="explorer-name">${escapeHtml(baseRemoteName(remotePath))}</span>
      <span class="explorer-meta">${escapeHtml(formatFxMeta(entry))}</span>
    `;
    row.addEventListener('click', () => {
      selectExplorerEntry(entry);
      if (entry.isDir) void toggleExplorerDir(entry);
    });
    row.addEventListener('dblclick', () => {
      if (entry.isDir) {
        void explorerBrowse(remotePath);
      } else {
        void openFileInEditor(remotePath);
      }
    });
    if (!entry.isDir) {
      row.addEventListener('contextmenu', (event) => {
        event.preventDefault();
        event.stopPropagation();
        showFileContextMenu(event.clientX, event.clientY, entry);
      });
    }
    els.explorerTree.appendChild(row);
    if (entry.isDir && isExpanded) {
      const error = state.explorer.errors?.get(remotePath);
      if (error) {
        const errorRow = document.createElement('div');
        errorRow.className = 'explorer-empty explorer-child-empty';
        errorRow.style.setProperty('--depth', String(depth + 1));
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
  const { proto, body } = fxBuildBody();
  if (proto !== 'sftp' || !body.host) {
    state.explorer.loading.delete(remotePath);
    renderExplorerTree(null, '');
    return;
  }
  body.path = remotePath;
  try {
    const result = await requestJsonWithTimeout('/api/sftp/list', { method: 'POST', body }, 22000);
    state.explorer.errors?.delete(remotePath);
    state.explorer.children.set(remotePath, result.entries || []);
  } catch (err) {
    state.explorer.errors?.set(remotePath, explorerErrorMessage(err));
    state.explorer.children.delete(remotePath);
  } finally {
    state.explorer.loading.delete(remotePath);
    renderExplorerTree(null, '');
  }
}

function selectExplorerEntry(entry) {
  const remotePath = String(entry.path || '');
  if (!remotePath) return;
  state.explorer.selectedPath = remotePath;
  if (entry.isDir) {
    if (els.explorerPath) els.explorerPath.value = remotePath;
    if (els.fxCurrentPath) els.fxCurrentPath.value = remotePath;
    if (els.fxListPath) els.fxListPath.value = remotePath;
    return;
  }
  if (els.fxDownloadRemote) els.fxDownloadRemote.value = remotePath;
  if (els.fxDeleteRemote) els.fxDeleteRemote.value = remotePath;
}

// ═══════════════════════════════════════════════════════════════
//  Remote File Editor
// ═══════════════════════════════════════════════════════════════

function editorBuildBody() {
  setFxProto('sftp');
  syncExplorerCredentialsToFileTransfer();
  return fxBuildBody();
}

function renderEditorChrome(note = '') {
  if (els.editorPath) {
    els.editorPath.textContent = state.editor.path || 'No file open';
    els.editorPath.title = state.editor.path || '';
  }
  let status = note;
  if (!status) {
    if (state.editor.loading) status = 'Loading…';
    else if (!state.editor.open) status = '';
    else if (state.editor.dirty) status = 'Unsaved changes';
    else status = 'Saved';
  }
  if (els.editorStatus) {
    els.editorStatus.textContent = status;
    els.editorStatus.classList.toggle('is-dirty', state.editor.dirty);
    els.editorStatus.classList.toggle('is-loading', state.editor.loading);
    els.editorStatus.classList.toggle('is-error', /fail|error/i.test(status));
  }
  if (els.editorSaveBtn) els.editorSaveBtn.disabled = !state.editor.open || state.editor.loading;
  if (els.editorReloadBtn) els.editorReloadBtn.disabled = !state.editor.open || state.editor.loading;
  const hasContent = state.editor.open && !state.editor.loading;
  if (els.editorEmpty) els.editorEmpty.classList.toggle('hidden', hasContent);
  if (els.editorTextarea) els.editorTextarea.classList.toggle('hidden', !hasContent);
}

async function openFileInEditor(remotePath) {
  const pathValue = String(remotePath || '').trim();
  if (!pathValue) return;
  if (state.editor.open && state.editor.dirty && state.editor.path !== pathValue) {
    if (!confirm(`Discard unsaved changes to ${state.editor.path}?`)) return;
  }
  state.editor.open = true;
  state.editor.path = pathValue;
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
    state.editor.content = result.content ?? '';
    state.editor.savedContent = state.editor.content;
    if (els.editorTextarea) els.editorTextarea.value = state.editor.content;
    state.editor.loading = false;
    renderEditorChrome();
    if (els.editorTextarea) els.editorTextarea.focus();
  } catch (err) {
    state.editor.loading = false;
    renderEditorChrome(`Open failed: ${editorErrorMessage(err)}`);
  }
}

function markEditorDirty() {
  if (!state.editor.open) return;
  state.editor.content = els.editorTextarea ? els.editorTextarea.value : '';
  state.editor.dirty = state.editor.content !== state.editor.savedContent;
  renderEditorChrome();
}

function closeEditor() {
  if (state.editor.open && state.editor.dirty) {
    if (!confirm(`Discard unsaved changes to ${state.editor.path || 'file'}?`)) return;
  }
  state.editor.open = false;
  state.editor.path = '';
  state.editor.content = '';
  state.editor.savedContent = '';
  state.editor.dirty = false;
  state.editor.loading = false;
  if (els.editorTextarea) els.editorTextarea.value = '';
  renderEditorChrome();
}

async function saveEditorFile() {
  if (!state.editor.open) return;
  const pathValue = state.editor.path;
  if (!pathValue) return;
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
    state.editor.savedContent = state.editor.content;
    state.editor.dirty = false;
    state.editor.loading = false;
    renderEditorChrome();
  } catch (err) {
    state.editor.loading = false;
    renderEditorChrome(`Save failed: ${editorErrorMessage(err)}`);
  }
}

async function reloadEditorFile() {
  if (!state.editor.open || !state.editor.path) return;
  if (state.editor.dirty) {
    if (!confirm(`Discard unsaved changes to ${state.editor.path}?`)) return;
  }
  await openFileInEditor(state.editor.path);
}

function editorErrorMessage(err) {
  const message = String(err?.message || err || '');
  if (/timed out|timeout/i.test(message)) return 'SFTP operation timed out.';
  if (/permission denied|authentication|password|publickey|batchmode/i.test(message)) {
    return 'SFTP authentication failed. Use active SSH or fallback password/key.';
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
  if (!els.fxConnectionLabel) return;
  const proto = fxProto().toUpperCase();
  const host = (els.fxHost?.value || '').trim();
  const port = els.fxPort?.value || (proto === 'SFTP' ? '22' : '21');
  const user = (els.fxUser?.value || '').trim();
  if (!host) {
    els.fxConnectionLabel.textContent = note || 'No remote target selected.';
    return;
  }
  const target = `${proto.toLowerCase()}://${user ? user + '@' : ''}${host}:${port}`;
  els.fxConnectionLabel.textContent = note ? `${target} · ${note}` : target;
}

async function fxBrowse(pathOverride = null) {
  const { proto, body } = fxBuildBody();
  if (!body.host) {
    renderFxTree([], 'Please enter a host.');
    return;
  }
  const pathValue = pathOverride ?? (els.fxCurrentPath?.value || els.fxListPath?.value || '.');
  body.path = String(pathValue || '.').trim() || '.';
  if (els.fxCurrentPath) els.fxCurrentPath.value = body.path;
  if (els.fxListPath) els.fxListPath.value = body.path;
  renderFxTree([], 'Loading...');
  try {
    const result = await requestJson(`/api/${proto}/list`, { method: 'POST', body });
    if (els.fxCurrentPath) els.fxCurrentPath.value = result.path || body.path;
    if (els.fxListPath) els.fxListPath.value = result.path || body.path;
    renderFxTree(result.entries || [], '');
    showFxOutput(els.fxListOutput, formatFxListing(result.entries || []));
  } catch (err) {
    renderFxTree([], `Error: ${err.message}`);
  }
}

function fxBrowseParent() {
  const current = (els.fxCurrentPath?.value || '.').trim() || '.';
  void fxBrowse(parentRemotePath(current));
}

async function fxList() {
  const { proto, body } = fxBuildBody();
  if (!body.host) { showFxOutput(els.fxListOutput, 'Please enter a host.'); return; }
  body.path = (els.fxListPath?.value || '').trim() || '.';
  try {
    const result = await requestJsonWithTimeout(`/api/${proto}/list`, { method: 'POST', body }, 22000);
    if (els.fxCurrentPath) els.fxCurrentPath.value = result.path || body.path;
    renderFxTree(result.entries || [], '');
    showFxOutput(els.fxListOutput, formatFxListing(result.entries || []));
  } catch (err) { showFxOutput(els.fxListOutput, `Error: ${err.message}`); }
}

async function chooseUploadLocalFile() {
  if (!window.probexDesktop?.showOpenDialog) {
    els.fxUploadLocal?.focus();
    return;
  }
  const result = await window.probexDesktop.showOpenDialog({
    title: 'Choose File to Upload',
    properties: ['openFile'],
    filters: [{ name: 'All Files', extensions: ['*'] }],
  });
  const filePath = result?.filePaths?.[0] || '';
  if (!filePath) return;
  if (els.fxUploadLocal) els.fxUploadLocal.value = filePath;
  const filename = baseLocalName(filePath);
  const currentPath = (els.fxCurrentPath?.value || els.fxListPath?.value || '.').trim() || '.';
  if (filename && els.fxUploadRemote && !els.fxUploadRemote.value.trim()) {
    els.fxUploadRemote.value = joinRemotePath(currentPath, filename);
  }
}

async function chooseDownloadLocalFile() {
  const remotePath = (els.fxDownloadRemote?.value || '').trim();
  if (!window.probexDesktop?.showSaveDialog) {
    els.fxDownloadLocal?.focus();
    return;
  }
  const result = await window.probexDesktop.showSaveDialog({
    title: 'Save Downloaded File',
    defaultPath: baseRemoteName(remotePath) || baseRemoteName(state.explorer.selectedPath) || 'download.bin',
    filters: [{ name: 'All Files', extensions: ['*'] }],
  });
  const filePath = result?.filePath || '';
  if (!filePath) return;
  if (els.fxDownloadLocal) els.fxDownloadLocal.value = filePath;
}

async function fxUpload() {
  const { proto, body } = fxBuildBody();
  const localPath = (els.fxUploadLocal?.value || '').trim();
  const remotePath = (els.fxUploadRemote?.value || '').trim();
  if (!body.host || !localPath || !remotePath) { showFxOutput(els.fxUploadOutput, 'Please fill host, local path, and remote path.'); return; }
  body.localPath = localPath;
  body.remotePath = remotePath;
  setFxTransferProgress('upload', true, `Uploading ${baseLocalName(localPath)}...`);
  try {
    const result = await requestJson(`/api/${proto}/upload`, { method: 'POST', body });
    showFxOutput(els.fxUploadOutput, result.output || 'Upload successful.');
    await fxBrowse(els.fxCurrentPath?.value || els.fxListPath?.value || '.');
  } catch (err) { showFxOutput(els.fxUploadOutput, `Error: ${err.message}`); }
  finally { setFxTransferProgress('upload', false); }
}

async function fxDownload() {
  const { proto, body } = fxBuildBody();
  const remotePath = (els.fxDownloadRemote?.value || '').trim();
  const localPath = (els.fxDownloadLocal?.value || '').trim();
  if (!body.host || !remotePath || !localPath) { showFxOutput(els.fxDownloadOutput, 'Please fill host, remote path, and local path.'); return; }
  body.remotePath = remotePath;
  body.localPath = localPath;
  setFxTransferProgress('download', true, `Downloading ${baseRemoteName(remotePath)}...`);
  try {
    const result = await requestJson(`/api/${proto}/download`, { method: 'POST', body });
    showFxOutput(els.fxDownloadOutput, result.output || 'Download successful.');
  } catch (err) { showFxOutput(els.fxDownloadOutput, `Error: ${err.message}`); }
  finally { setFxTransferProgress('download', false); }
}

function setFxTransferProgress(kind, active, label = '') {
  const isUpload = kind === 'upload';
  const progress = isUpload ? els.fxUploadProgress : els.fxDownloadProgress;
  const button = isUpload ? els.fxUploadBtn : els.fxDownloadBtn;
  const browseButton = isUpload ? els.fxUploadLocalBrowse : els.fxDownloadLocalBrowse;
  progress?.classList.toggle('hidden', !active);
  const labelEl = progress?.querySelector('span');
  if (labelEl && label) labelEl.textContent = label;
  if (button) button.disabled = active;
  if (browseButton) browseButton.disabled = active;
}

async function fxDelete() {
  const { proto, body } = fxBuildBody();
  const remotePath = (els.fxDeleteRemote?.value || '').trim();
  if (!body.host || !remotePath) { showFxOutput(els.fxDeleteOutput, 'Please fill host and remote path.'); return; }
  body.remotePath = remotePath;
  try {
    const result = await requestJson(`/api/${proto}/delete`, { method: 'POST', body });
    showFxOutput(els.fxDeleteOutput, result.output || 'Delete successful.');
    await fxBrowse(els.fxCurrentPath?.value || els.fxListPath?.value || '.');
  } catch (err) { showFxOutput(els.fxDeleteOutput, `Error: ${err.message}`); }
}

function showFxOutput(el, text) {
  if (!el) return;
  el.textContent = text;
  el.classList.remove('hidden');
}

function renderFxTree(entries, message) {
  if (!els.fxTree) return;
  const items = Array.isArray(entries) ? entries : [];
  if (message) {
    els.fxTree.innerHTML = `<div class="fx-tree-empty">${escapeHtml(message)}</div>`;
    return;
  }
  if (!items.length) {
    els.fxTree.innerHTML = '<div class="fx-tree-empty">No files in this directory.</div>';
    return;
  }
  els.fxTree.innerHTML = '';
  items.forEach((entry) => {
    const pathValue = String(entry.path || '');
    const row = document.createElement('button');
    row.type = 'button';
    row.className = 'fx-tree-row' + (entry.isDir ? ' is-dir' : ' is-file');
    row.innerHTML = `
      <span class="fx-tree-icon">${renderMaterialFileIcon(entry)}</span>
      <span class="fx-tree-name">${escapeHtml(baseRemoteName(pathValue))}</span>
      <span class="fx-tree-meta">${escapeHtml(formatFxMeta(entry))}</span>
    `;
    row.addEventListener('click', () => selectFxEntry(entry));
    row.addEventListener('dblclick', () => {
      if (entry.isDir) void fxBrowse(pathValue);
      else void openFileInEditor(pathValue);
    });
    els.fxTree.appendChild(row);
  });
}

function selectFxEntry(entry) {
  const remotePath = String(entry.path || '');
  if (!remotePath) return;
  if (entry.isDir) {
    if (els.fxCurrentPath) els.fxCurrentPath.value = remotePath;
    if (els.fxListPath) els.fxListPath.value = remotePath;
    if (els.fxUploadRemote) els.fxUploadRemote.value = joinRemotePath(remotePath, baseLocalName(els.fxUploadLocal?.value || ''));
    return;
  }
  if (els.fxDownloadRemote) els.fxDownloadRemote.value = remotePath;
  if (els.fxDeleteRemote) els.fxDeleteRemote.value = remotePath;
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
  if (entry.isDir) return 'folder';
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
  return baseRemoteName(normalized);
}

function joinRemotePath(dir, name) {
  const filename = String(name || '').trim();
  if (!filename) return String(dir || '.');
  const base = String(dir || '.').trim();
  if (base === '.' || !base) return filename;
  if (base === '/') return `/${filename}`;
  return `${base.replace(/\/+$/, '')}/${filename}`;
}

function delay(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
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
let decodePopupDrag = { active: false, startX: 0, startY: 0, origLeft: 0, origTop: 0 };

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

function showDecodePopup(results, x, y, mode) {
  if (!els.decodePopup || !els.decodePopupResults) { return; }
  els.decodePopupResults.innerHTML = buildDecodeResultHtml(results);
  els.decodePopup.classList.remove('hidden');
  els.decodePopup.style.display = 'block';
  decodePopupMode = mode || '';

  const host = els.xtermHost || els.decodePopup.parentElement;
  if (!host) { return; }
  const hostRect = host.getBoundingClientRect();
  const popupW = els.decodePopup.offsetWidth || 220;
  const popupH = els.decodePopup.offsetHeight || 60;

  let left = x - hostRect.left + 12;
  let top = y - hostRect.top - popupH - 8;
  if (top < 4) { top = y - hostRect.top + 12; }
  if (left + popupW > hostRect.width - 4) { left = hostRect.width - popupW - 4; }
  if (left < 4) { left = 4; }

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

function tryDecodeHover(event) {
  if (!state.decodeEnabled || !event) { return; }
  if (xterm && typeof xterm.hasSelection === 'function' && xterm.hasSelection()) { return; }
  if (hoverDecodeTimer) { clearTimeout(hoverDecodeTimer); }

  hoverDecodeTimer = setTimeout(() => {
    hoverDecodeTimer = null;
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
    let point = event && typeof event.clientX === 'number'
      ? { x: event.clientX, y: event.clientY } : null;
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

    els.xtermHost.addEventListener('mouseleave', () => {
      if (hoverDecodeTimer) { clearTimeout(hoverDecodeTimer); hoverDecodeTimer = null; }
      if (decodePopupMode === 'hover') { hideDecodePopup(); }
    });

    els.xtermHost.addEventListener('mouseup', (event) => {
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

  // ── Drag popup by header ──────────────────────────────────
  if (els.decodePopup) {
    const header = els.decodePopup.querySelector('.decode-popup-header');
    let dragRaf = null;
    let dragHostRect = null;
    let dragPw = 220;
    let dragPh = 60;

    if (header) {
      header.addEventListener('mousedown', (event) => {
        if (event.target.closest('button')) { return; }
        event.preventDefault();
        const popupRect = els.decodePopup.getBoundingClientRect();
        const host = els.xtermHost || els.decodePopup.parentElement;
        dragHostRect = host ? host.getBoundingClientRect() : { left: 0, top: 0, width: 9999, height: 9999 };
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
        const hr = dragHostRect;
        let newLeft = decodePopupDrag.origLeft - hr.left + dx;
        let newTop = decodePopupDrag.origTop - hr.top + dy;
        if (newLeft < 4) { newLeft = 4; }
        if (newTop < 4) { newTop = 4; }
        if (newLeft + dragPw > hr.width - 4) { newLeft = hr.width - dragPw - 4; }
        if (newTop + dragPh > hr.height - 4) { newTop = hr.height - dragPh - 4; }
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

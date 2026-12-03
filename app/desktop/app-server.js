const cp = require('child_process');
const crypto = require('crypto');
const fs = require('fs');
const http = require('http');
const net = require('net');
const os = require('os');
const path = require('path');
const { URL } = require('url');
const { normalizeStrings } = require('./tracker-model.js');
const {
  iperfArgs,
  iperfTimeoutMs,
  iperfStreamTimeoutMs,
  buildCommandText,
  iperfCapabilitiesFromHelp,
  iperfVersionInfo,
  iperfInstallPlan,
  iperfPeerCommand,
  analyzeIperfJson,
  parseIperf3TextOutput,
  parseIperfTextRow,
  createJsonStreamAssembler,
  normalizeIperfInterval,
  intervalSeries,
  buildIperfReport,
  writeIperfReport,
} = require('./iperf-model.js');
// Single source of truth for the app version — see scripts/bump-version.mjs.
const APP_VERSION = require('./package.json').version;
let nodePty = null;
try {
  nodePty = require('node-pty');
} catch {
  nodePty = null;
}

const DEFAULT_PORT = Number(process.env.PROBEX_APP_PORT || 38471);
const MAX_BODY_BYTES = 8 * 1024 * 1024;
const PROFILE_FILE = 'desktop-profile.json';
const RECENT_SESSIONS_FILE = 'recent-sessions.json';
const API_TOKEN_FILE = 'api-token';
// External MCP attachments: a scoped token bound to a snapshot of connected
// serial sessions, handed to an agent running outside probeX. Deliberately not
// the master API token -- it cannot reach later sessions, the profile, or the
// serial-port enumeration API.
const MCP_ATTACHMENT_DIR = 'mcp';
const MCP_ATTACHMENT_DEFAULT_TTL_MS = 2 * 60 * 60 * 1000;
const MCP_ATTACHMENT_MIN_TTL_MS = 5 * 60 * 1000;
const MCP_ATTACHMENT_MAX_TTL_MS = 24 * 60 * 60 * 1000;
const MCP_ATTACHMENT_TAIL_DEFAULT_BYTES = 16 * 1024;
const MCP_ATTACHMENT_TAIL_MAX_BYTES = 1024 * 1024;
const MCP_ATTACHMENT_TAIL_MAX_LINES = 5000;
const DEFAULT_SCRIPT_DELAY_MS = 200;
const MAX_RECENT_SESSIONS = 20;
const PORT_TREE_CACHE_TTL_MS = 30_000;
const DEFAULT_OLLAMA_BASE_URL = 'http://127.0.0.1:11434';
// Matches the extension's bridge send: 1 KiB per chunk.
const SERIAL_FILE_CHUNK_SIZE = 1024;
const MIN_WEBVIEW_SCROLLBACK = 1000;
const MIN_TRACK_WINDOW_SIZE = 1;
const MAX_TRACK_WINDOW_SIZE = 500;
const DEFAULT_TRACK_WINDOW_SIZE = 10;
// Semantic highlight presets, mirrored from the renderer's
// HIGHLIGHT_STYLE_PRESETS.
const HIGHLIGHT_STYLE_NAMES = ['danger', 'warning', 'success', 'info', 'accent', 'muted'];
// `kind` markers accepted on import, in preference order. New exports write the first
// one (see exportConfigBundle). The second predates the rename to probeX and stays so
// that bundles users already exported keep importing -- the marker is the only part of
// the format that changed.
const CONFIG_BUNDLE_KINDS = ['probex-config', 'ai-serial-config'];
const DEFAULT_WEBVIEW_SCROLLBACK = 10000;
const MAX_WEBVIEW_SCROLLBACK = 200000;
const MIN_WEBVIEW_FONT_SIZE = 8;
const MAX_WEBVIEW_FONT_SIZE = 32;
const DEFAULT_WEBVIEW_FONT_SIZE = 12;
// Per-file cap on the drag-out staging copies the explorer keeps; 0 disables
// staging without disabling the Download action.
const DEFAULT_EXPLORER_DRAG_STAGE_MB = 16;
const MAX_EXPLORER_DRAG_STAGE_MB = 512;
// The Analysis dock remembers whether it was open and how tall it was. The
// renderer clamps again against the window, because 900px is taller than a
// small laptop's workspace; this range only keeps a hand-edited profile sane.
const DEFAULT_ANALYSIS_DOCK_HEIGHT = 280;
const MIN_ANALYSIS_DOCK_HEIGHT = 140;
const MAX_ANALYSIS_DOCK_HEIGHT = 900;
// Auto Reply is a list of prompt/response pairs; the cap matches the renderer's
// so a profile hand-edited past it does not grow the sidebar without bound.
const AUTO_REPLY_MAX_RULES = 50;
const AUTO_REPLY_MAX_DELAY_MS = 60000;

// ── External editor integration ───────────────────────────────────────

const EDITORS = ['nano', 'vi', 'vim', 'emacs', 'gedit', 'kate', 'code'];
const EDITOR_KIND = {
  nano: 'terminal',
  vi: 'terminal',
  vim: 'terminal',
  nvim: 'terminal',
  emacs: 'terminal',
  micro: 'terminal',
  mcedit: 'terminal',
  gedit: 'gui',
  'gnome-text-editor': 'gui',
  kate: 'gui',
  code: 'gui',
  'code-insiders': 'gui',
  subl: 'gui',
  atom: 'gui',
};
const TERMINAL_EMULATORS = [
  'x-terminal-emulator',
  'gnome-terminal',
  'konsole',
  'xfce4-terminal',
  'mate-terminal',
  'xterm',
  'lxterminal',
];
const DEFAULT_FALLBACK_CHAIN = ['vim', 'nano', 'gedit'];
const EDITOR_DETECT_CACHE_MS = 60000;

const editorDetectionCache = {
  editors: [],
  detectedAt: 0,
  platform: process.platform,
};

const { FAILURE_PATTERNS } = require('./analysis-model.js');

// ── Recent sessions persistence (module level) ────────────────────────

function recentSessionsFilePath(userDataPath) {
  return path.join(userDataPath, RECENT_SESSIONS_FILE);
}

function readRecentSessions(userDataPath) {
  try {
    const raw = fs.readFileSync(recentSessionsFilePath(userDataPath), 'utf8');
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? sanitizeRecentSessions(parsed).slice(0, MAX_RECENT_SESSIONS) : [];
  } catch {
    return [];
  }
}

function writeRecentSessions(userDataPath, list) {
  const deduped = deduplicateRecentSessions(sanitizeRecentSessions(list));
  const trimmed = deduped.slice(0, MAX_RECENT_SESSIONS);
  fs.writeFileSync(recentSessionsFilePath(userDataPath), JSON.stringify(trimmed, null, 2), 'utf8');
}

function sanitizeRecentSessions(list) {
  return (Array.isArray(list) ? list : []).filter(function (entry) {
    if (!entry || typeof entry !== 'object') return false;
    if (entry.type === 'serial' && isLikelyRemoteEndpoint(entry.port)) return false;
    return true;
  });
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

function deduplicateRecentSessions(list) {
  const seen = new Set();
  const result = [];
  for (const entry of list) {
    if (!entry || typeof entry !== 'object') continue;
    const key = recentSessionKey(entry);
    if (!key || seen.has(key)) continue;
    seen.add(key);
    result.push(entry);
  }
  return result;
}

function recentSessionKey(entry) {
  if (entry.type === 'serial') {
    const port = String(entry.port || '').trim();
    const baud = entry.baudrate || 115200;
    return port ? `serial:${port}:${baud}` : '';
  }
  if (entry.type === 'ssh') {
    const host = String(entry.host || '').trim();
    const sshPort = entry.sshPort || 22;
    const user = String(entry.username || '').trim();
    return host ? `ssh:${host}:${sshPort}:${user}` : '';
  }
  if (entry.type === 'telnet') {
    const host = String(entry.host || '').trim();
    const telnetPort = entry.telnetPort || 23;
    return host ? `telnet:${host}:${telnetPort}` : '';
  }
  return '';
}

function addRecentSession(userDataPath, sessionPublicInfo) {
  const list = readRecentSessions(userDataPath);
  const key = recentSessionKey(sessionPublicInfo);
  if (!key) return;
  const existing = list.find(function (item) {
    return recentSessionKey(item) === key;
  }) || {};
  // Remove existing entry with same key
  const filtered = list.filter(function (item) {
    return recentSessionKey(item) !== key;
  });
  filtered.unshift({
    ...existing,
    ...sessionPublicInfo,
    lastConnectedAt: new Date().toISOString(),
    connectionCount: (existing.connectionCount || 0) + 1,
  });
  writeRecentSessions(userDataPath, filtered);
}

function updateRecentSession(userDataPath, originalKey, updates) {
  if (!originalKey || !updates || typeof updates !== 'object') return null;
  const list = readRecentSessions(userDataPath);
  const index = list.findIndex(function (item) {
    return recentSessionKey(item) === originalKey;
  });
  if (index < 0) return null;

  const updated = { ...list[index], ...updates };
  const updatedKey = recentSessionKey(updated);
  if (!updatedKey) return null;
  const filtered = list.filter(function (item, itemIndex) {
    return itemIndex !== index && recentSessionKey(item) !== updatedKey;
  });
  filtered.unshift(updated);
  writeRecentSessions(userDataPath, filtered);
  return { entry: updated, key: updatedKey };
}

function removeRecentSession(userDataPath, sessionPublicInfo) {
  const key = recentSessionKey(sessionPublicInfo);
  if (!key) return;
  const list = readRecentSessions(userDataPath);
  const filtered = list.filter(function (item) {
    return recentSessionKey(item) !== key;
  });
  if (filtered.length !== list.length) {
    writeRecentSessions(userDataPath, filtered);
  }
}

function createAppServer(options = {}) {
  const repoRoot = path.resolve(__dirname, '..', '..');
  const userDataPath = options.userDataPath || path.join(os.tmpdir(), 'probex-desktop');
  const resourcesPath = options.resourcesPath || process.resourcesPath || '';
  const preferredPort = Number(options.port || DEFAULT_PORT);
  const sessions = new Map();
  const contexts = new Map();
  const sockets = new Set();
  // Live AI agent tasks, keyed by agentId. Kept separate from `sessions` because
  // an agent is not a device connection -- it is a consumer of one -- and
  // `stop()` has to reap it independently.
  const agents = new Map();
  // Outstanding dangerous-command approvals, keyed by requestId. Instance-scoped
  // rather than module-level so one server's pending prompt can never be
  // answered by another's UI.
  const agentApprovals = new Map();
  // External agent attachments, keyed by attachId. Each holds a scoped token
  // for its connected serial sessions; the token is never the master API token.
  const agentAttachments = new Map();
  // One entry per (repo, resources, enrich) combination so the fast and
  // enriched passes don't evict each other on every refresh.
  const portTreeCache = { entries: new Map(), inflight: new Map() };
  const usbTreeCache = { entries: new Map(), inflight: new Map() };
  // Injectable so tests never hand a real path to the desktop's file manager.
  // `xdg-open` on a headless CI box is merely a missing binary, but on a
  // developer's own machine it pops a window open -- a test must not do that.
  const openPath = options.openPath || openPathWithOs;
  let activePort = preferredPort;

  fs.mkdirSync(userDataPath, { recursive: true });

  const apiToken = resolveApiToken({ explicit: options.token, userDataPath });

  const server = http.createServer(async (req, res) => {
    try {
      await routeRequest({
        req,
        res,
        repoRoot,
        userDataPath,
        resourcesPath,
        sessions,
        contexts,
        sockets,
        portTreeCache,
        usbTreeCache,
        apiToken,
        openPath,
        agents,
        agentApprovals,
        agentAttachments,
        // Read at request time, not at boot: `activePort` may have moved to a
        // fallback port after the preferred one was taken.
        endpoint: `http://127.0.0.1:${activePort}`,
      });
    } catch (error) {
      // Only our own HttpError carries a status. A Node system error also has a
      // `.code` ('ENOENT'), and letting that name the API error would turn a
      // missing file into a made-up error code on routes that never opted in.
      const http = error instanceof HttpError ? error : null;
      sendJson(res, http ? http.status : 500, errorPayload(
        http ? http.code : 'APP_ERROR',
        error instanceof Error ? error.message : String(error),
      ));
    }
  });

  server.on('upgrade', (req, socket) => {
    // Checked by hand rather than with `new URL`: a malformed query string
    // should read as "not authorized", never as an exception on the upgrade path.
    const target = String(req.url || '');
    const split = target.indexOf('?');
    const pathname = split === -1 ? target : target.slice(0, split);
    const query = split === -1 ? '' : target.slice(split + 1);
    const presented = new URLSearchParams(query).get('token');
    if (pathname !== '/ws' || !tokenMatches(apiToken, presented)) {
      socket.destroy();
      return;
    }
    acceptWebSocket(req, socket, sockets);
  });

  return {
    get port() {
      return activePort;
    },
    get url() {
      return `http://127.0.0.1:${activePort}`;
    },
    get token() {
      return apiToken;
    },
    server,
    start() {
      return listenWithFallback(server, preferredPort, (port) => {
        activePort = port;
      });
    },
    stop() {
      // Agents first: an agent holds a reference to a session, and killing the
      // bridge out from under a mid-turn CLI would leave it retrying against a
      // dead pipe.
      for (const agent of agents.values()) {
        stopAgent(agent);
      }
      agents.clear();
      for (const entry of agentApprovals.values()) {
        clearTimeout(entry.timer);
        entry.deny('server_stopped');
      }
      agentApprovals.clear();
      // External attachments die with the app: their MCP configs carry tokens
      // that must not outlive the server that honoured them.
      for (const attachment of Array.from(agentAttachments.values())) {
        removeAgentAttachment({
          attachments: agentAttachments,
          sockets,
          approvals: agentApprovals,
          attachId: attachment.attachId,
          reason: 'server_stopped',
        });
      }
      for (const session of sessions.values()) {
        stopSession(session);
      }
      for (const socket of sockets) {
        socket.destroy();
      }
      server.close();
    },
  };
}

// Resolve the token that every request and WebSocket must present.
//
// Generated once and persisted rather than regenerated per boot: the
// orchestration platform holding this token has no way to re-learn a new one
// on restart, so a fresh token each launch would lock it out.
function resolveApiToken({ explicit, userDataPath }) {
  if (explicit) {
    return String(explicit);
  }
  const fromEnv = (process.env.PROBEX_API_TOKEN || '').trim();
  if (fromEnv) {
    return fromEnv;
  }

  const tokenPath = path.join(userDataPath, API_TOKEN_FILE);
  try {
    const saved = fs.readFileSync(tokenPath, 'utf8').trim();
    if (saved) {
      return saved;
    }
  } catch {
    // Missing or unreadable: fall through and mint a new one.
  }

  const minted = crypto.randomBytes(32).toString('base64url');
  // 0600: the token is the only thing standing between a local process and
  // the hardware, so it should not be world-readable on a shared machine.
  fs.writeFileSync(tokenPath, `${minted}\n`, { mode: 0o600 });
  return minted;
}

function tokenMatches(expected, presented) {
  if (typeof presented !== 'string' || presented.length === 0) {
    return false;
  }
  const a = Buffer.from(String(expected), 'utf8');
  const b = Buffer.from(presented, 'utf8');
  // timingSafeEqual throws on a length mismatch, and the length is not secret.
  if (a.length !== b.length) {
    return false;
  }
  return crypto.timingSafeEqual(a, b);
}

function presentedToken(req) {
  const header = req.headers['x-probex-token'];
  if (typeof header === 'string' && header) {
    return header;
  }
  return '';
}

// ── External agent attachments ────────────────────────────────────────
//
// An attachment is how an agent outside probeX -- Claude Code, Codex, anything
// that speaks MCP -- drives serial sessions the app already holds. It gets its
// own token, bound to the connected sessions and one capability level, instead
// of the master token the UI holds. Detaching is therefore a real revocation:
// the token stops matching anything, without disturbing the human's own access.

function newAttachmentId() {
  return `atc_${Date.now().toString(36)}_${crypto.randomBytes(3).toString('hex')}`;
}

function newAttachmentToken() {
  return `atk_${crypto.randomBytes(32).toString('base64url')}`;
}

function publicAttachment(attachment) {
  return {
    attachId: attachment.attachId,
    sessionId: attachment.sessionId,
    sessionIds: attachment.sessionIds || [attachment.sessionId],
    mode: attachment.mode,
    label: attachment.label,
    createdAt: attachment.createdAt,
    expiresAt: attachment.expiresAt,
    lastUsedAt: attachment.lastUsedAt,
    toolCalls: attachment.toolCalls,
    configPath: attachment.configPath,
    command: buildMcpAttachCommand(attachment.configPath),
  };
}

function buildMcpAttachCommand(configPath) {
  // The quoted path is the only variable part. --strict-mcp-config keeps the
  // agent from silently picking up the project's own .mcp.json, and the tool
  // allowlist makes an accidental tool name a refusal rather than a prompt the
  // headless agent cannot answer.
  return `claude --mcp-config "${configPath}" --strict-mcp-config --allowedTools "mcp__probex__*"`;
}

// The app's attachment vocabulary, in the words the approval path reports. A
// denial caused by the attachment going away is not "a human refused", and the
// agent reading the tool result has to be able to tell the two apart.
const ATTACHMENT_APPROVAL_REASONS = {
  expired: 'attachment_expired',
  detached: 'attachment_detached',
  server_stopped: 'server_stopped',
  session_closed: 'attachment_detached',
  config_missing: 'attachment_detached',
};

// Expired attachments are removed instead of merely ignored: the config file on
// disk still contains a token, and a token that no longer authorizes anything
// is clutter that looks like a live credential.
function pruneExpiredAgentAttachments({ attachments, sockets, approvals, now = Date.now() }) {
  for (const attachment of Array.from(attachments.values())) {
    if (Date.parse(attachment.expiresAt) <= now) {
      removeAgentAttachment({
        attachments,
        sockets,
        approvals,
        attachId: attachment.attachId,
        reason: 'expired',
      });
    }
  }
}

function findAgentAttachment(attachments, presented, approvals) {
  if (typeof presented !== 'string' || !presented) {
    return null;
  }
  // Expiry is checked before matching so a token that just aged out reads as
  // "not authorized", never as "authorized but detached".
  pruneExpiredAgentAttachments({ attachments, approvals });
  for (const attachment of attachments.values()) {
    if (tokenMatches(attachment.token, presented)) {
      return attachment;
    }
  }
  return null;
}

function attachmentAllowsRoute(attachment, method, pathname) {
  if (method !== 'POST') {
    return false;
  }
  const match = pathname.match(/^\/api\/serial\/([^/]+)\/(agent-exec|agent-capture|agent-session)$/);
  if (!match) {
    return false;
  }
  const allowedSessions = attachment.sessionIds || [attachment.sessionId];
  if (!allowedSessions.includes(decodeURIComponent(match[1]))) {
    return false;
  }
  // Read-only attachments can observe and ask what the session is; they cannot
  // put bytes on the wire.
  if (match[2] === 'agent-exec' && attachment.mode !== 'write') {
    return false;
  }
  return true;
}

function touchAgentAttachment(attachment) {
  attachment.lastUsedAt = new Date().toISOString();
  attachment.toolCalls += 1;
}

function removeAgentAttachment({ attachments, sockets, approvals, attachId, reason = 'detached' }) {
  const attachment = attachments.get(attachId);
  if (!attachment) {
    return false;
  }
  attachments.delete(attachId);
  // An attachment's pending approval dies with it. The token that asked for it
  // is no longer accepted, so the card can never be answered honestly again --
  // and the MCP call waiting behind it must be released rather than left to its
  // own timeout. `attachId` is the agent id the attachment used in `agent-exec`.
  for (const sessionId of attachment.sessionIds || [attachment.sessionId]) {
    releaseAgentApprovals({
      approvals,
      sockets,
      agentId: attachId,
      sessionId,
      reason: ATTACHMENT_APPROVAL_REASONS[reason] || 'attachment_detached',
    });
  }
  fs.promises.unlink(attachment.configPath).catch(() => {});
  if (sockets) {
    broadcast(sockets, {
      type: 'agent.detached',
      attachId,
      sessionId: attachment.sessionId,
      sessionIds: attachment.sessionIds || [attachment.sessionId],
      reason,
    });
  }
  return true;
}

function detachSessionAttachments({ attachments, sockets, approvals, sessionId, reason = 'session_closed' }) {
  for (const attachment of Array.from(attachments.values())) {
    if ((attachment.sessionIds || [attachment.sessionId]).includes(sessionId)) {
      removeAgentAttachment({ attachments, sockets, approvals, attachId: attachment.attachId, reason });
    }
  }
}

async function routeRequest(state) {
  const { req, res, repoRoot, userDataPath, resourcesPath, sessions, contexts, sockets, portTreeCache, usbTreeCache, apiToken, agents, agentApprovals, agentAttachments, endpoint } = state;
  const openPath = state.openPath || openPathWithOs;
  const url = new URL(req.url || '/', 'http://127.0.0.1');
  const method = req.method || 'GET';

  if (method === 'OPTIONS') {
    sendCors(res, 204);
    res.end();
    return;
  }

  const presented = presentedToken(req);
  const isMaster = tokenMatches(apiToken, presented);
  // An attach token is checked only when the master token did not match. It is
  // never accepted on its own for anything except the three session routes
  // below -- in particular not for /api/sessions, the profile, or the
  // WebSocket upgrade.
  const attachment = isMaster ? null : findAgentAttachment(agentAttachments, presented, agentApprovals);
  const authorized = isMaster || Boolean(attachment);

  if (method === 'GET' && url.pathname === '/api/health') {
    const cli = cliCommand(repoRoot, resourcesPath);
    const full = {
      ok: true,
      appName: 'probeX',
      version: APP_VERSION,
      platform: process.platform,
      apiPort: serverAddressPort(state),
      cliPath: cli.command,
      cliBundled: cli.bundled,
      cliSource: cli.sourceRoot || '',
      dataDir: userDataPath,
      activeSessions: sessions.size,
      contexts: contexts.size,
    };
    // The one unauthenticated route, so a supervisor can still probe liveness.
    // Anything describing *this machine* -- paths, counts, ports -- is withheld
    // until the caller proves it is allowed to ask, since a stray web page can
    // reach this and would otherwise learn the repo layout and data directory.
    // An attach token is not the master token either: it gets the minimal
    // payload too, so a leaked attachment cannot map the host.
    const { ok, appName, version } = full;
    sendJson(res, 200, isMaster ? full : { ok, appName, version });
    return;
  }

  if (!authorized) {
    sendJson(res, 401, errorPayload(
      'UNAUTHORIZED',
      'Missing or invalid x-probex-token. This API drives real hardware and is not open to local callers that cannot present the token.'
    ));
    return;
  }

  if (attachment) {
    // Scope is checked before the route body runs, so an attach token cannot
    // reach a route that happens to parse before its own auth check would.
    if (!attachmentAllowsRoute(attachment, method, url.pathname)) {
      sendJson(res, 403, errorPayload(
        'ATTACH_SCOPE',
        `Attachment ${attachment.attachId} is limited to ${attachment.mode === 'write' ? 'read/write' : 'read-only'} access on sessions ${(attachment.sessionIds || [attachment.sessionId]).join(', ')}.`
      ));
      return;
    }
  }

  if (method === 'GET' && url.pathname === '/api/capabilities') {
    sendJson(res, 200, {
      serial: { supported: true, supportsHexSend: true, supportsScriptRun: true, supportsRawInput: true },
      context: {
        supportsExternalContextImport: true,
        supportedKinds: ['workspace', 'selection', 'file', 'diagnostics', 'remote-log', 'notes'],
      },
      analysis: { supportsPromptExport: true, supportsFailureScan: true, supportsObserve: false },
      sms: { supported: true },
      ssh: { supported: true, oneShot: true },
      telnet: { supported: true, oneShot: true },
      rdp: { supported: true, externalClient: true },
      ftp: { supported: true },
      sftp: { supported: true },
      iperf3: { supported: true, jsonReport: true, client: true, serverOneOff: true },
    });
    return;
  }

  // ── iperf3 throughput testing / reporting ───────────────────────────
  // iperf3's documented integration seam is its JSON output: `-J` for a single
  // document, `--json-stream` for per-interval events while the test runs. The
  // app keeps the measurement engine external and owns what it can own well:
  // safe argv construction, a recorded data path, result normalization, live
  // progress, and a report that says which way the bytes went.
  if (method === 'GET' && url.pathname === '/api/iperf/status') {
    sendJson(res, 200, iperfStatus({
      hasCommand: (name) => Boolean(findExecutable(name, name === 'iperf3' ? WINDOWS_EXTRA_BIN_DIRS : [])),
      localAddresses: localAddressList(),
    }));
    return;
  }

  if (method === 'POST' && url.pathname === '/api/iperf/run') {
    const body = await readJsonBody(req);
    const result = await runIperf3(body);
    sendJson(res, 200, result);
    return;
  }

  // The live path. Same argv as /run, but iperf3 is spawned with a streaming
  // reader and every interval event is forwarded as SSE, so the page can draw
  // the curve while the test is still running instead of after it ends. The
  // stream also makes Stop possible: closing the response kills the child.
  if (method === 'POST' && url.pathname === '/api/iperf/stream') {
    const body = await readJsonBody(req);
    await streamIperf3(req, res, body);
    return;
  }

  // Opens a TCP connection to the peer's iperf3 port to tell "server running"
  // from "host up, port closed". A refused connection is the common cause of a
  // failed test and the status line should say so before the test is started.
  if (method === 'POST' && url.pathname === '/api/iperf/probe') {
    const body = await readJsonBody(req);
    const host = requiredString(body.host, 'host');
    const port = Number(body.port || 5201);
    if (!Number.isInteger(port) || port < 1 || port > 65535) {
      sendJson(res, 400, errorPayload('BAD_REQUEST', 'Port must be an integer in [1, 65535]'));
      return;
    }
    sendJson(res, 200, await probeIperfPeer(host, port, Number(body.connectTimeoutMs) || 3000));
    return;
  }

  if (method === 'POST' && url.pathname === '/api/iperf/report') {
    const body = await readJsonBody(req);
    const payload = typeof body.rawJson === 'string' && body.rawJson.trim()
      ? JSON.parse(body.rawJson)
      : body.result;
    if (!payload || typeof payload !== 'object') {
      sendJson(res, 400, errorPayload('BAD_REQUEST', 'result or rawJson is required'));
      return;
    }
    const analysis = analyzeIperfJson(payload, { role: body.role, reverse: body.reverse });
    const report = buildIperfReport({ analysis, raw: payload, metadata: body.metadata || {} });
    const saved = body.outputPath || body.outputDir
      ? writeIperfReport(report, body, userDataPath)
      : null;
    sendJson(res, 200, { ok: true, analysis, report, saved });
    return;
  }

  // Writes an already-generated report next to the other exports. The page
  // generates the Markdown itself from the analysis it is showing, so waiting
  // for the user to press Save must not re-derive it from JSON the server no
  // longer has; only the write is performed here.
  if (method === 'POST' && url.pathname === '/api/iperf/save-report') {
    const body = await readJsonBody(req);
    const report = String(body.report || '');
    if (!report.trim()) {
      sendJson(res, 400, errorPayload('BAD_REQUEST', 'report content is required'));
      return;
    }
    const saved = writeIperfReport(report, body, userDataPath);
    sendJson(res, 200, { ok: true, ...saved });
    return;
  }

  if (method === 'GET' && url.pathname === '/api/contexts') {
    sendJson(res, 200, {
      contexts: Array.from(contexts.values()).map((item) => ({
        contextId: item.contextId,
        kind: item.kind,
        source: item.source || 'external',
        path: item.path || '',
        receivedAt: item.receivedAt,
      })),
    });
    return;
  }

  if (method === 'GET' && url.pathname === '/api/profile') {
    sendJson(res, 200, readProfile(userDataPath));
    return;
  }

  if (method === 'POST' && url.pathname === '/api/profile') {
    const body = await readJsonBody(req);
    const profile = sanitizeProfile(body);
    writeProfile(userDataPath, profile);
    sendJson(res, 200, profile);
    return;
  }

  // Config bundle: portable snapshot of quick commands, highlight rules and
  // serial defaults. The `kind` marker and `settings` key names match the VS
  // Code extension so a bundle can be carried between the two frontends.
  if (method === 'GET' && url.pathname === '/api/config/export') {
    sendJson(res, 200, exportConfigBundle(readProfile(userDataPath)));
    return;
  }

  if (method === 'POST' && url.pathname === '/api/config/import') {
    const body = await readJsonBody(req);
    if (!body || typeof body !== 'object' || !CONFIG_BUNDLE_KINDS.includes(body.kind)) {
      sendJson(res, 400, errorPayload('BAD_CONFIG', 'Unsupported config file (missing probex-config marker).'));
      return;
    }
    const current = readProfile(userDataPath);
    const backupPath = writeConfigBackup(userDataPath, current);
    const { profile, summary } = applyConfigBundle(current, body);
    writeProfile(userDataPath, profile);
    sendJson(res, 200, { ok: true, backupPath, imported: summary, profile });
    return;
  }

  // Describes how to launch the bundled MCP server, mirroring the extension's
  // bundled-source resolution plus the README's `.mcp.json` snippet.
  if (method === 'GET' && url.pathname === '/api/mcp/info') {
    const invocation = resolveMcpInvocation(repoRoot, resourcesPath);
    const entry = path.join(invocation.source, 'src', 'mcp_server.py');
    sendJson(res, 200, {
      available: fs.existsSync(entry),
      command: invocation.command,
      args: invocation.args,
      module: invocation.module,
      source: invocation.source,
      pythonPath: invocation.pythonPath,
      tools: ['serial_list_ports', 'serial_send', 'ssh_exec', 'scan_log', 'skill_search'],
      snippet: JSON.stringify(buildMcpConfigSnippet(invocation), null, 2),
    });
    return;
  }

  // Writes a `.mcp.json` into the project root so an AI assistant can pick the
  // server up without hand-editing JSON.
  if (method === 'POST' && url.pathname === '/api/mcp/config') {
    const invocation = resolveMcpInvocation(repoRoot, resourcesPath);
    const target = path.join(repoRoot, '.mcp.json');
    let existing = {};
    if (fs.existsSync(target)) {
      try { existing = JSON.parse(fs.readFileSync(target, 'utf8')); } catch { existing = {}; }
    }
    const merged = {
      ...existing,
      mcpServers: {
        ...(existing.mcpServers && typeof existing.mcpServers === 'object' ? existing.mcpServers : {}),
        ...buildMcpConfigSnippet(invocation).mcpServers,
      },
    };
    fs.writeFileSync(target, `${JSON.stringify(merged, null, 2)}\n`, 'utf8');
    sendJson(res, 200, { ok: true, path: target, snippet: JSON.stringify(merged, null, 2) });
    return;
  }

  // ── External MCP attach ─────────────────────────────────────────────
  // Hands an outside agent a scoped token plus a ready-to-run MCP config for
  // all currently connected serial sessions. Master-token only: an attachment
  // can never mint another attachment, so the scope cannot be widened by the
  // agent itself.
  if (method === 'GET' && url.pathname === '/api/mcp/attachments') {
    pruneExpiredAgentAttachments({ attachments: agentAttachments, sockets, approvals: agentApprovals });
    const attachments = Array.from(agentAttachments.values()).map((attachment) => {
      const sessionIds = attachment.sessionIds || [attachment.sessionId];
      const attachedSessions = sessionIds
        .map((sessionId) => sessions.get(sessionId))
        .filter(Boolean);
      const session = sessions.get(attachment.sessionId);
      return {
        ...publicAttachment(attachment),
        sessionState: session ? session.state : 'missing',
        sessions: attachedSessions.map((item) => ({
          sessionId: item.sessionId,
          port: item.port || null,
          state: item.state,
        })),
      };
    });
    sendJson(res, 200, { attachments });
    return;
  }

  if (method === 'POST' && url.pathname === '/api/mcp/attach') {
    const body = await readJsonBody(req);
    const sessionId = String(body.sessionId || '');
    const session = sessions.get(sessionId);
    if (!session) {
      throw new HttpError(404, 'SESSION_NOT_FOUND', `Session not found: ${sessionId}`);
    }
    if (session.type !== 'serial') {
      throw new HttpError(400, 'ATTACH_UNSUPPORTED_SESSION', `External MCP attach currently supports serial sessions only (session is "${session.type}")`);
    }
    if (session.state !== 'connected') {
      throw new HttpError(409, 'SESSION_NOT_CONNECTED', `Session ${sessionId} is not connected (state: ${session.state})`);
    }
    const targetSessions = Array.from(sessions.values()).filter((item) => (
      item.type === 'serial' && item.state === 'connected'
    ));
    if (!targetSessions.some((item) => item.sessionId === sessionId)) {
      throw new HttpError(409, 'SESSION_NOT_CONNECTED', `Session ${sessionId} is not an available connected serial session`);
    }
    targetSessions.sort((left, right) => (
      left.sessionId === sessionId ? -1 : right.sessionId === sessionId ? 1 : 0
    ));
    const targetSessionIds = targetSessions.map((item) => item.sessionId);
    const mode = body.mode === 'write' ? 'write' : 'read';
    const label = String(body.label || '').trim().slice(0, 80) || 'external agent';
    const ttlMinutes = agentClampInt(
      body.ttlMinutes,
      MCP_ATTACHMENT_MIN_TTL_MS / 60000,
      MCP_ATTACHMENT_MAX_TTL_MS / 60000,
      MCP_ATTACHMENT_DEFAULT_TTL_MS / 60000,
    );

    pruneExpiredAgentAttachments({ attachments: agentAttachments, sockets, approvals: agentApprovals });

    if (mode === 'write') {
      for (const agent of agents.values()) {
        if (targetSessionIds.includes(agent.sessionId)) {
          throw new HttpError(409, 'SESSION_BUSY', `An internal agent task (${agent.agentId}) already holds session ${agent.sessionId}; stop it before attaching an external agent`);
        }
      }
      for (const existing of agentAttachments.values()) {
        const existingSessionIds = existing.sessionIds || [existing.sessionId];
        if (existing.mode === 'write' && existingSessionIds.some((id) => targetSessionIds.includes(id))) {
          throw new HttpError(409, 'ATTACH_EXISTS', `Attachment ${existing.attachId} already has write access to one or more connected serial sessions; detach it first`);
        }
      }
    }

    const attachId = newAttachmentId();
    const token = newAttachmentToken();
    const { configPath, config } = writeRoutedMcpConfig({
      repoRoot,
      resourcesPath,
      userDataPath,
      fileStem: `attach_${attachId}`,
      agentId: attachId,
      sessions: targetSessions,
      currentSessionId: sessionId,
      endpoint,
      token,
    });

    const now = Date.now();
    const attachment = {
      attachId,
      sessionId,
      sessionIds: targetSessionIds,
      mode,
      label,
      token,
      createdAt: new Date(now).toISOString(),
      expiresAt: new Date(now + ttlMinutes * 60000).toISOString(),
      lastUsedAt: null,
      toolCalls: 0,
      configPath,
    };
    agentAttachments.set(attachId, attachment);

    broadcast(sockets, {
      type: 'agent.attached',
      attachId,
      sessionId,
      sessionIds: targetSessionIds,
      mode,
      label,
      expiresAt: attachment.expiresAt,
    });
    sendJson(res, 201, {
      ok: true,
      attachment: publicAttachment(attachment),
      config,
      configPath,
      command: buildMcpAttachCommand(configPath),
      // Shown once so the operator can paste it into the agent's config. It is
      // already in the config file on disk; this saves a second read.
      token,
    });
    return;
  }

  const attachConfigMatch = url.pathname.match(/^\/api\/mcp\/attach\/([^/]+)\/config$/);
  if (method === 'GET' && attachConfigMatch) {
    pruneExpiredAgentAttachments({ attachments: agentAttachments, sockets, approvals: agentApprovals });
    const attachment = agentAttachments.get(attachConfigMatch[1]);
    if (!attachment) {
      throw new HttpError(404, 'ATTACH_NOT_FOUND', 'Unknown or expired attachment');
    }
    let config;
    try {
      config = JSON.parse(fs.readFileSync(attachment.configPath, 'utf8'));
    } catch (error) {
      removeAgentAttachment({ attachments: agentAttachments, sockets, approvals: agentApprovals, attachId: attachment.attachId, reason: 'config_missing' });
      throw new HttpError(410, 'ATTACH_CONFIG_MISSING', `Attachment config is no longer readable (${error.message}); the attachment was detached`);
    }
    sendJson(res, 200, {
      ok: true,
      attachment: publicAttachment(attachment),
      config,
      command: buildMcpAttachCommand(attachment.configPath),
    });
    return;
  }

  const attachMatch = url.pathname.match(/^\/api\/mcp\/attach\/([^/]+)$/);
  if (method === 'DELETE' && attachMatch) {
    const attachId = attachMatch[1];
    if (!removeAgentAttachment({ attachments: agentAttachments, sockets, approvals: agentApprovals, attachId })) {
      throw new HttpError(404, 'ATTACH_NOT_FOUND', `Unknown attachment: ${attachId}`);
    }
    sendJson(res, 200, { ok: true });
    return;
  }

  // Opens one of the app's own directories in the OS file manager. Resolved
  // from the server side by role rather than accepting an arbitrary path.
  if (method === 'POST' && url.pathname === '/api/system/open-path') {
    const body = await readJsonBody(req);
    const kind = String(body.kind || 'data').trim();
    const reportDir = String(readProfile(userDataPath).settings?.trackReportDir || '').trim();
    const exportDir = String(readProfile(userDataPath).exports?.logDir || '').trim();
    const byKind = {
      data: userDataPath,
      exports: exportDir || path.join(userDataPath, 'exports'),
      backups: path.join(userDataPath, 'backups'),
      reports: reportDir || path.join(userDataPath, 'reports'),
      project: repoRoot,
    };
    if (!Object.prototype.hasOwnProperty.call(byKind, kind)) {
      sendJson(res, 400, errorPayload('BAD_REQUEST', `Unknown directory kind: ${kind}`));
      return;
    }
    const target = byKind[kind];
    const resolved = path.isAbsolute(target) ? target : path.resolve(repoRoot, target);
    try {
      fs.mkdirSync(resolved, { recursive: true });
      await openPath(resolved);
    } catch (error) {
      sendJson(res, 500, errorPayload('OPEN_FAILED', error instanceof Error ? error.message : String(error)));
      return;
    }
    sendJson(res, 200, { ok: true, kind, path: resolved });
    return;
  }

  // Writes a keyword-tracker markdown report into the configured report
  // directory (mirrors `probex.trackReportDir`).
  if (method === 'POST' && url.pathname === '/api/tracker/report') {
    const body = await readJsonBody(req);
    const content = String(body.content || '');
    if (!content.trim()) {
      sendJson(res, 400, errorPayload('BAD_REQUEST', 'report content is required'));
      return;
    }
    const profile = readProfile(userDataPath);
    const reportDir = String(profile.settings?.trackReportDir || '').trim();
    if (!reportDir) {
      sendJson(res, 400, errorPayload('NO_REPORT_DIR', 'No tracker report directory configured.'));
      return;
    }
    const outputPath = resolveTrackerReportPath(reportDir, body.filename);
    fs.mkdirSync(path.dirname(outputPath), { recursive: true });
    fs.writeFileSync(outputPath, content, 'utf8');
    sendJson(res, 200, { ok: true, outputPath, bytes: Buffer.byteLength(content) });
    return;
  }

  if (method === 'GET' && url.pathname === '/api/recent-sessions') {
    const activeIds = new Set(Array.from(sessions.keys()));
    const recents = readRecentSessions(userDataPath).map(function (entry) {
      return { ...entry, isActive: activeIds.has(entry.lastSessionId || '') };
    });
    sendJson(res, 200, { recentSessions: recents });
    return;
  }

  const recentUpdateMatch = url.pathname.match(/^\/api\/recent-sessions\/([^/]+)$/);
  if (method === 'PUT' && recentUpdateMatch) {
    const key = decodeURIComponent(recentUpdateMatch[1]);
    const body = await readJsonBody(req);
    const updated = updateRecentSession(userDataPath, key, body);
    if (!updated) {
      sendJson(res, 404, errorPayload('RECENT_SESSION_NOT_FOUND', 'The recent session no longer exists.'));
      return;
    }
    sendJson(res, 200, { ok: true, ...updated });
    return;
  }

  if (method === 'DELETE' && url.pathname === '/api/recent-sessions') {
    writeRecentSessions(userDataPath, []);
    sendJson(res, 200, { ok: true });
    return;
  }

  const recentDeleteMatch = url.pathname.match(/^\/api\/recent-sessions\/([^/]+)$/);
  if (method === 'DELETE' && recentDeleteMatch) {
    const key = decodeURIComponent(recentDeleteMatch[1]);
    const list = readRecentSessions(userDataPath);
    const filtered = list.filter(function (item) {
      return recentSessionKey(item) !== key;
    });
    writeRecentSessions(userDataPath, filtered);
    sendJson(res, 200, { ok: true, removed: filtered.length < list.length });
    return;
  }

  // Cheap hot-plug probe the renderer polls: a fingerprint of the USB devices and
  // serial device nodes, read straight from sysfs and /dev without spawning the
  // CLI. When it moves, the cached scans describe a bus that no longer exists, so
  // they are dropped here and the renderer rescans.
  if (method === 'GET' && url.pathname === '/api/usb/signature') {
    const signature = usbHotplugSignature();
    if (signature !== null && usbTreeCache.signature !== undefined && signature !== usbTreeCache.signature) {
      portTreeCache.entries.clear();
      usbTreeCache.entries.clear();
    }
    if (signature !== null) usbTreeCache.signature = signature;
    sendJson(res, 200, { signature, supported: signature !== null });
    return;
  }

  if (method === 'GET' && url.pathname === '/api/serial/ports') {
    // Two-pass listing: `enrich=0` is the pyserial-only fast pass the renderer
    // shows immediately; the default enriched pass resolves exact module names
    // via the slower WMI/registry lookups and re-renders the list in place.
    const enrich = url.searchParams.get('enrich') !== '0';
    const force = url.searchParams.get('force') === '1';
    const payload = await loadPortsPayload(repoRoot, resourcesPath, portTreeCache, { enrich, force });
    if (force) {
      // A forced scan that sees a different set of ports means every other cached
      // listing is out of date. Left alone, the enriched pass that follows would be
      // served the old list and paint over the fresh one -- a just-plugged port
      // would appear and then vanish again.
      const devices = portDeviceSet(payload);
      for (const [key, entry] of portTreeCache.entries) {
        if (portDeviceSet(entry.payload) !== devices) portTreeCache.entries.delete(key);
      }
    }
    sendJson(res, 200, payload);
    return;
  }

  if (method === 'GET' && url.pathname === '/api/sessions') {
    sendJson(res, 200, { sessions: Array.from(sessions.values()).map(publicSession) });
    return;
  }

  const sessionDetailsMatch = url.pathname.match(/^\/api\/sessions\/([^/]+)$/);
  if (method === 'GET' && sessionDetailsMatch) {
    const session = getSessionOrThrow(sessions, sessionDetailsMatch[1]);
    sendJson(res, 200, publicSession(session));
    return;
  }

  if (method === 'DELETE' && sessionDetailsMatch) {
    const sessionId = sessionDetailsMatch[1];
    const session = sessions.get(sessionId);
    if (!session) {
      // Already gone — idempotent
      sendJson(res, 200, { ok: true, alreadyGone: true });
      return;
    }
    stopSession(session);
    sessions.delete(sessionId);
    detachSessionAttachments({
      attachments: agentAttachments,
      sockets,
      approvals: agentApprovals,
      sessionId,
      reason: 'session_deleted',
    });
    // Also remove from recent sessions so it doesn't reappear in the recent list
    removeRecentSession(userDataPath, {
      type: session.type,
      port: session.port,
      baudrate: session.baudrate,
      host: session.host,
      sshPort: session.sshPort,
      telnetPort: session.telnetPort,
      username: session.username,
    });
    broadcast(sockets, { type: 'session.state', sessionId, state: 'disconnected' });
    sendJson(res, 200, { ok: true });
    return;
  }

  if (method === 'POST' && url.pathname === '/api/serial/connect') {
    const body = await readJsonBody(req);
    const session = startSerialSession(repoRoot, resourcesPath, body, sockets, userDataPath);
    sessions.set(session.sessionId, session);
    broadcast(sockets, { type: 'session.state', sessionId: session.sessionId, state: session.state });
    sendJson(res, 200, publicSession(session));
    return;
  }

  const sendTextMatch = url.pathname.match(/^\/api\/serial\/([^/]+)\/send-text$/);
  if (method === 'POST' && sendTextMatch) {
    const session = getSessionOrThrow(sessions, sendTextMatch[1]);
    const body = await readJsonBody(req);
    const payload = encodeTextPayload(String(body.text || ''), String(body.lineEnding || 'crlf'));
    writeBridgePayload(session, payload);
    sendJson(res, 200, { ok: true, bytes: payload.length });
    return;
  }

  const sendHexMatch = url.pathname.match(/^\/api\/serial\/([^/]+)\/send-hex$/);
  if (method === 'POST' && sendHexMatch) {
    const session = getSessionOrThrow(sessions, sendHexMatch[1]);
    const body = await readJsonBody(req);
    const payload = parseHexPayload(String(body.hex || ''));
    writeBridgePayload(session, payload);
    sendJson(res, 200, { ok: true, bytes: payload.length });
    return;
  }

  const sendRawMatch = url.pathname.match(/^\/api\/serial\/([^/]+)\/send-raw$/);
  if (method === 'POST' && sendRawMatch) {
    const session = getSessionOrThrow(sessions, sendRawMatch[1]);
    const body = await readJsonBody(req);
    const payload = decodeRawPayload(body);
    writeBridgePayload(session, payload);
    sendJson(res, 200, { ok: true, bytes: payload.length });
    return;
  }

  // ── Agent-driven session access ─────────────────────────────────────
  // These are the same seam as `send-text`/`send-capture` for a human, reached
  // on behalf of the AI agent. Every write still goes through
  // `writeBridgePayload`, so an agent command and a typed command are
  // indistinguishable at the device and comparable in the UI.
  const agentExecMatch = url.pathname.match(/^\/api\/serial\/([^/]+)\/agent-exec$/);
  if (method === 'POST' && agentExecMatch) {
    const session = getSessionOrThrow(sessions, agentExecMatch[1]);
    const body = await readJsonBody(req);
    if (attachment) {
      // The attachment's own id is the only agent id it may write under. An
      // attach token that names somebody else's task would otherwise be able
      // to make its writes look like another agent's in the UI.
      const claimed = String(body.agentId || '');
      if (claimed && claimed !== attachment.attachId) {
        throw new HttpError(403, 'ATTACH_AGENT_MISMATCH', `Attachment ${attachment.attachId} may only act as itself, not as ${claimed}`);
      }
      body.agentId = attachment.attachId;
      touchAgentAttachment(attachment);
    }
    const result = await agentExec({ session, body, sockets, approvals: agentApprovals });
    sendJson(res, 200, result);
    return;
  }

  const agentCaptureMatch = url.pathname.match(/^\/api\/serial\/([^/]+)\/agent-capture$/);
  if (method === 'POST' && agentCaptureMatch) {
    const session = getSessionOrThrow(sessions, agentCaptureMatch[1]);
    const body = await readJsonBody(req);
    if (attachment) {
      touchAgentAttachment(attachment);
    }
    const result = await agentCapture({ session, body });
    sendJson(res, 200, result);
    return;
  }

  // Session metadata plus a tail of what the device has already said. The MCP
  // `session_info` / `serial_read` tools both come through here, so an attached
  // agent can orient itself without opening the port and destroying the
  // session's byte stream.
  const agentSessionMatch = url.pathname.match(/^\/api\/serial\/([^/]+)\/agent-session$/);
  if (method === 'POST' && agentSessionMatch) {
    const session = getSessionOrThrow(sessions, agentSessionMatch[1]);
    const body = await readJsonBody(req);
    if (attachment) {
      touchAgentAttachment(attachment);
    }
    sendJson(res, 200, agentSessionInfo(session, body));
    return;
  }

  if (method === 'POST' && url.pathname === '/api/agent/run') {
    const body = await readJsonBody(req);
    const agent = startAgentTask({
      repoRoot,
      resourcesPath,
      userDataPath,
      sessions,
      sockets,
      agents,
      agentAttachments,
      approvals: agentApprovals,
      endpoint,
      token: apiToken,
      body,
    });
    sendJson(res, 200, {
      ok: true,
      agentId: agent.agentId,
      sessionId: agent.sessionId,
      wallMs: agent.wallMs,
      maxToolCalls: agent.maxToolCalls,
    });
    return;
  }

  const agentStopMatch = url.pathname.match(/^\/api\/agent\/([^/]+)\/stop$/);
  if (method === 'POST' && agentStopMatch) {
    const agent = agents.get(agentStopMatch[1]);
    if (!agent) {
      sendJson(res, 200, { ok: false, reason: 'not_running' });
      return;
    }
    // Set before killing so the exit handler reports this as a user stop rather
    // than a crash.
    agent._budgetExceeded = null;
    agent._stoppedByUser = true;
    stopAgent(agent);
    sendJson(res, 200, { ok: true });
    return;
  }

  const agentConfirmMatch = url.pathname.match(/^\/api\/agent\/([^/]+)\/confirm$/);
  if (method === 'POST' && agentConfirmMatch) {
    const body = await readJsonBody(req);
    const requestId = String(body.requestId || '');
    const pathAgentId = decodeURIComponent(agentConfirmMatch[1]);
    const entry = agentApprovals.get(requestId);
    if (!entry) {
      // Already answered, timed out, or never existed. Not an error the caller
      // can act on, so report it rather than 404.
      sendJson(res, 200, { ok: false, reason: 'unknown_or_expired_request' });
      return;
    }
    // The approval belongs to one owner: a card answered under a different
    // agent's URL must not write to the port. That comparison is the whole
    // check. A pending entry cannot outlive its owner: every teardown -- an
    // agent task exiting or failing to spawn, an attachment detaching or
    // expiring, the server stopping -- settles and deletes the entry through
    // `releaseAgentApprovals` in the same tick it drops the owner, so an entry
    // that is still in the map is one its owner may still answer. Requiring
    // the id to also be live in `agents` or `agentAttachments` would instead
    // reject the direct API caller -- `agent-exec` with the master token and a
    // caller-chosen agent id, which is never registered with either map -- and
    // leave its request waiting out the full approval timeout before denying a
    // prompt the human already answered.
    if (entry.agentId !== pathAgentId) {
      sendJson(res, 200, { ok: false, reason: 'agent_mismatch' });
      return;
    }
    // The answer is reported back rather than assumed: the verdict could have
    // been settled by a teardown between the guard above and this call, and the
    // card must not claim it decided something it did not.
    const outcome = body.allow === true ? entry.allow() : entry.deny();
    if (!outcome) {
      sendJson(res, 200, { ok: false, reason: 'unknown_or_expired_request' });
      return;
    }
    sendJson(res, 200, { ok: true, allowed: outcome.allowed, reason: outcome.reason });
    return;
  }

  const sendScriptMatch = url.pathname.match(/^\/api\/serial\/([^/]+)\/send-script$/);
  if (method === 'POST' && sendScriptMatch) {
    const session = getSessionOrThrow(sessions, sendScriptMatch[1]);
    const body = await readJsonBody(req);
    const sent = await sendScriptLines(session, body);
    sendJson(res, 200, sent);
    return;
  }

  // Stream a local file into a live session over the serial bridge. Raw bytes
  // only — protocol transfers (XMODEM/YMODEM/ZMODEM) go through
  // /api/serial/transfer-file below, which drives the CLI.
  const sendFileMatch = url.pathname.match(/^\/api\/serial\/([^/]+)\/send-file$/);
  if (method === 'POST' && sendFileMatch) {
    const session = getSessionOrThrow(sessions, sendFileMatch[1]);
    const body = await readJsonBody(req);
    const filePath = path.resolve(String(body.path || ''));
    let total = 0;
    try {
      const stat = fs.statSync(filePath);
      if (!stat.isFile()) { throw new Error('not a regular file'); }
      total = stat.size;
    } catch (error) {
      sendJson(res, 400, errorPayload('FILE_NOT_FOUND', `Cannot read file: ${filePath} (${error.message})`));
      return;
    }

    const emit = beginSse(res);
    let finished = false;
    let cancelled = false;
    res.on('close', function () {
      if (!finished) { cancelled = true; }
    });

    try {
      const result = await streamFileToSession(session, filePath, {
        emit,
        isCancelled: function () { return cancelled; },
      });
      if (result.cancelled) {
        emit('cancelled', { sent: result.sent, total });
      } else {
        emit('done', { sent: result.sent, total });
      }
    } catch (error) {
      emit('error', { message: error instanceof Error ? error.message : String(error) });
    } finally {
      finished = true;
      if (!res.writableEnded) { res.end(); }
    }
    return;
  }

  // Protocol transfers via the CLI: raw / xmodem / ymodem / zmodem.
  if (method === 'POST' && url.pathname === '/api/serial/transfer-file') {
    const body = await readJsonBody(req);
    const filePath = path.resolve(String(body.path || ''));
    if (!fs.existsSync(filePath) || !fs.statSync(filePath).isFile()) {
      sendJson(res, 400, errorPayload('FILE_NOT_FOUND', `Cannot read file: ${filePath}`));
      return;
    }

    let args;
    try {
      args = transferFileArgs(body);
    } catch (error) {
      sendJson(res, 400, errorPayload('BAD_REQUEST', error instanceof Error ? error.message : String(error)));
      return;
    }

    const emit = beginSse(res);
    let finished = false;
    let cancelled = false;
    let lastLog = '';
    const child = spawnCli(repoRoot, resourcesPath, args);

    res.on('close', function () {
      if (finished) { return; }
      cancelled = true;
      if (!child.killed) { child.kill(); }
    });

    let tail = '';
    const flushLines = function (chunk) {
      tail += chunk.toString('utf8');
      const lines = tail.split(/\r?\n/);
      tail = lines.pop();
      for (const line of lines) {
        const clean = stripAnsi(line).trim();
        if (!clean) { continue; }
        lastLog = clean;
        const progress = parseTransferProgressLine(clean);
        if (progress) {
          emit('progress', progress);
        } else {
          emit('log', { message: clean });
        }
      }
    };
    child.stdout.on('data', flushLines);
    child.stderr.on('data', flushLines);

    await new Promise(function (resolve) {
      child.on('error', function (error) {
        emit('error', { message: error.message });
        resolve();
      });
      child.on('close', function (code) {
        const lastLine = stripAnsi(tail).trim();
        if (lastLine) {
          lastLog = lastLine;
          const progress = parseTransferProgressLine(lastLine);
          if (progress) { emit('progress', progress); } else { emit('log', { message: lastLine }); }
        }
        if (cancelled) {
          emit('cancelled', { code: code === null ? undefined : code });
        } else if (code === 0) {
          emit('done', { code: 0 });
        } else {
          emit('error', { message: lastLog || `transfer-file exited with code ${code}`, code });
        }
        resolve();
      });
    });

    finished = true;
    if (!res.writableEnded) { res.end(); }
    return;
  }

  const captureMatch = url.pathname.match(/^\/api\/serial\/([^/]+)\/capture$/);
  if (method === 'POST' && captureMatch) {
    const session = getSessionOrThrow(sessions, captureMatch[1]);
    const body = await readJsonBody(req);
    const capture = saveSessionCapture(session, body, userDataPath);
    sendJson(res, 200, capture);
    return;
  }

  const disconnectMatch = url.pathname.match(/^\/api\/serial\/([^/]+)\/disconnect$/);
  if (method === 'POST' && disconnectMatch) {
    const session = getSessionOrThrow(sessions, disconnectMatch[1]);
    stopSession(session);
    sessions.delete(session.sessionId);
    detachSessionAttachments({
      attachments: agentAttachments,
      sockets,
      approvals: agentApprovals,
      sessionId: session.sessionId,
    });
    broadcast(sockets, { type: 'session.state', sessionId: session.sessionId, state: 'disconnected' });
    sendJson(res, 200, { ok: true });
    return;
  }

  if (method === 'POST' && url.pathname === '/api/context/import') {
    const body = await readJsonBody(req);
    const contextId = `ctx_${Date.now().toString(36)}_${crypto.randomBytes(3).toString('hex')}`;
    const kind = sanitizeContextKind(body.kind);
    const record = {
      contextId,
      kind,
      receivedAt: new Date().toISOString(),
      source: String(body.source || 'external'),
      ...body,
    };
    contexts.set(contextId, record);
    broadcast(sockets, { type: 'context.received', contextId, kind, path: body.path || '' });
    sendJson(res, 200, { contextId, accepted: true });
    return;
  }

  // Backward-compatible endpoint family: /api/context/:kind
  if (method === 'POST' && url.pathname.startsWith('/api/context/')) {
    const body = await readJsonBody(req);
    const contextId = `ctx_${Date.now().toString(36)}_${crypto.randomBytes(3).toString('hex')}`;
    const kind = sanitizeContextKind(url.pathname.split('/').pop() || 'unknown');
    const record = { contextId, kind, receivedAt: new Date().toISOString(), ...body };
    contexts.set(contextId, record);
    broadcast(sockets, { type: 'context.received', contextId, kind, path: body.path || '' });
    sendJson(res, 200, { contextId, accepted: true });
    return;
  }

  if (method === 'POST' && url.pathname === '/api/analysis/build-prompt') {
    const body = await readJsonBody(req);
    const prompt = await buildPrompt(repoRoot, resourcesPath, userDataPath, body);
    sendJson(res, 200, prompt);
    return;
  }

  if (method === 'POST' && url.pathname === '/api/analysis/scan-log') {
    const body = await readJsonBody(req);
    const result = scanLogInput(body, contexts);
    sendJson(res, 200, result);
    return;
  }

  if (method === 'POST' && url.pathname === '/api/analysis/open-in-app') {
    const body = await readJsonBody(req);
    const contextIds = Array.isArray(body.contextIds) ? body.contextIds.map((item) => String(item)) : [];
    const payload = {
      accepted: true,
      sessionId: body.sessionId ? String(body.sessionId) : '',
      contextIds,
      analysisId: `ana_${Date.now().toString(36)}_${crypto.randomBytes(3).toString('hex')}`,
    };
    broadcast(sockets, { type: 'analysis.focus', ...payload });
    sendJson(res, 200, payload);
    return;
  }

  // ── Hardware Info ────────────────────────────────────────────────────
  if (method === 'GET' && url.pathname === '/api/hwinfo') {
    const fmt = (url.searchParams.get('format') || 'json');
    try {
      const stdout = await runCli(repoRoot, resourcesPath, ['hwinfo', '--format', fmt]);
      if (fmt === 'json') {
        sendJson(res, 200, JSON.parse(stdout));
      } else {
        res.writeHead(200, { 'Content-Type': 'text/markdown; charset=utf-8' });
        res.end(stdout);
      }
    } catch (err) {
      sendJson(res, 500, { error: 'hwinfo failed', message: err.message });
    }
    return;
  }

  // ── USB Device Tree ──────────────────────────────────────────────────
  if (method === 'GET' && url.pathname === '/api/usb/tree') {
    // Two shapes, because the whole tree with descriptors is ~35x the size of the
    // tree without them and the page only ever renders one node's field tables at a
    // time. `node=` is how it gets those, one click at a time.
    const node = String(url.searchParams.get('node') || '').trim();
    try {
      const payload = await loadUsbTreePayload(repoRoot, resourcesPath, usbTreeCache, {
        node,
        force: url.searchParams.get('force') === '1',
      });
      sendJson(res, 200, payload);
    } catch (err) {
      sendJson(res, 500, { error: 'usb tree failed', message: err.message });
    }
    return;
  }

  // ── External Editor ──────────────────────────────────────────────────
  if (method === 'GET' && url.pathname === '/api/editor/detect') {
    sendJson(res, 200, {
      editors: detectAvailableEditors(),
      terminalEmulator: detectTerminalEmulator(),
      platform: process.platform,
      detectedAt: Date.now(),
    });
    return;
  }

  if (method === 'POST' && url.pathname === '/api/editor/test') {
    const body = await readJsonBody(req);
    const candidate = String(body.editorPath || '').trim();
    if (!candidate) {
      sendJson(res, 400, errorPayload('BAD_REQUEST', 'Missing editorPath'));
      return;
    }
    const valid = isExecutablePath(candidate);
    sendJson(res, 200, {
      ok: true,
      valid,
      path: candidate,
      kind: editorKind(candidate),
    });
    return;
  }

  if (method === 'POST' && url.pathname === '/api/editor/open') {
    const body = await readJsonBody(req);
    try {
      const profile = readProfile(userDataPath);
      const prefs = profile.editor || {};

      let filePath = String(body.filePath || '').trim();
      let staged = false;

      if (body.remotePath) {
        // Stage a remote SFTP file to a local temp copy, then open that.
        const readResult = await sftpRead(repoRoot, resourcesPath, body, sessions);
        const remoteName = remoteBaseName(String(body.remotePath));
        const safeName = remoteName && remoteName !== '/' ? remoteName : 'remote-file.txt';
        filePath = path.join(os.tmpdir(), `probex-open-${crypto.randomBytes(4).toString('hex')}-${safeName}`);
        await fs.promises.writeFile(filePath, readResult.content ?? '', 'utf8');
        staged = true;
      }

      if (!filePath) {
        sendJson(res, 400, errorPayload('BAD_REQUEST', 'Missing filePath or remotePath'));
        return;
      }

      const editor = resolveEditorForOpen(prefs, body.editorName, body.editorPath);
      const launched = openLocalFileInEditor(filePath, editor);
      recordEditorUsage(userDataPath, editor.name);

      sendJson(res, 200, {
        ok: true,
        editor: editor.name,
        path: editor.path,
        kind: editor.kind,
        mode: launched.mode,
        pid: launched.pid,
        filePath,
        staged,
      });
    } catch (err) {
      if (err && err.name === 'EditorOpenError') {
        sendJson(res, 422, errorPayload('EDITOR_UNAVAILABLE', err.message, {
          editor: err.editor,
          suggestions: detectAvailableEditors().filter((item) => item.available).map((item) => item.name),
        }));
        return;
      }
      sendJson(res, 400, errorPayload('EDITOR_OPEN_FAILED', err instanceof Error ? err.message : String(err)));
    }
    return;
  }

  // ── AI Assistant ─────────────────────────────────────────────────────
  if (method === 'GET' && url.pathname === '/api/ai/status') {
    const cliStatus = getAiToolStatus({ force: url.searchParams.get('force') === '1' });
    const settings = readProfile(userDataPath).settings;
    const localStatus = await getOllamaStatus(settings);
    const selectedModelReady = localStatus.connected
      && localStatus.models.some((model) => model.name === settings.localModelName);
    const localTool = {
      name: 'ollama',
      version: localStatus.version || '',
      ready: selectedModelReady,
      error: selectedModelReady ? null : (localStatus.availabilityError || (localStatus.connected
        ? 'Select or pull a local model in Settings.'
        : 'Ollama is not available. Configure it in Settings.')),
    };
    const tools = [...cliStatus.tools, localTool];
    const available = tools.filter((tool) => tool.ready).map((tool) => tool.name);
    sendJson(res, 200, {
      ...cliStatus,
      tools,
      available,
      default: settings.useOllamaByDefault && selectedModelReady ? 'ollama' : cliStatus.default,
    });
    return;
  }

  if (method === 'GET' && url.pathname === '/api/ai/local/status') {
    sendJson(res, 200, await getOllamaStatus(readProfile(userDataPath).settings));
    return;
  }

  if (method === 'POST' && url.pathname === '/api/ai/local/pull') {
    await handleOllamaPull(req, res, userDataPath);
    return;
  }

  if (method === 'DELETE' && url.pathname === '/api/ai/local/models') {
    let body;
    try {
      body = await readJsonBody(req);
      const name = validateOllamaModelName(body.name);
      const baseUrl = getOllamaBaseUrl(readProfile(userDataPath).settings);
      const response = await fetch(`${baseUrl}/api/delete`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ name }),
        signal: AbortSignal.timeout(30000),
      });
      if (!response.ok) {
        throw new Error(`Ollama returned ${response.status}: ${(await response.text()).slice(0, 1000)}`);
      }
      sendJson(res, 200, { ok: true, name });
    } catch (error) {
      const status = error instanceof HttpError ? error.status : 502;
      sendJson(res, status, errorPayload(error.code || 'OLLAMA_DELETE_FAILED', error.message));
    }
    return;
  }

  if (method === 'POST' && url.pathname === '/api/ai/ask') {
    handleAiAsk(req, res, repoRoot, resourcesPath, userDataPath, sessions);
    return;
  }

  if (method === 'POST' && url.pathname === '/api/export/log') {
    const body = await readJsonBody(req);
    const exported = exportLogToPath(body, userDataPath);
    sendJson(res, 200, exported);
    return;
  }

  // ── Log Monitor / Observe ────────────────────────────────────────────
  if (method === 'POST' && url.pathname === '/api/log/save') {
    const body = await readJsonBody(req);
    const result = saveLogFile(body);
    sendJson(res, 200, result);
    return;
  }

  if (method === 'POST' && url.pathname === '/api/observe/parse-config') {
    const body = await readJsonBody(req);
    const result = await parseObserveConfig(repoRoot, resourcesPath, body);
    sendJson(res, 200, result);
    return;
  }

  if (method === 'POST' && url.pathname === '/api/observe/run') {
    const body = await readJsonBody(req);
    const result = await runObserve(repoRoot, resourcesPath, userDataPath, body);
    sendJson(res, 200, result);
    return;
  }

  // ── SMS PDU ──────────────────────────────────────────────────────────
  if (method === 'POST' && url.pathname === '/api/sms/encode') {
    const body = await readJsonBody(req);
    const result = await smsEncode(repoRoot, resourcesPath, body);
    sendJson(res, 200, result);
    return;
  }

  if (method === 'POST' && url.pathname === '/api/sms/decode') {
    const body = await readJsonBody(req);
    const result = await smsDecode(repoRoot, resourcesPath, body);
    sendJson(res, 200, result);
    return;
  }

  // ── SSH ──────────────────────────────────────────────────────────────
  if (method === 'POST' && url.pathname === '/api/ssh/connect') {
    const body = await readJsonBody(req);
    const session = await startSshSession(repoRoot, resourcesPath, body, sockets, userDataPath);
    sessions.set(session.sessionId, session);
    broadcast(sockets, { type: 'session.state', sessionId: session.sessionId, state: session.state });
    sendJson(res, 200, publicSession(session));
    return;
  }

  const sshSendMatch = url.pathname.match(/^\/api\/ssh\/([^/]+)\/send-text$/);
  if (method === 'POST' && sshSendMatch) {
    const session = getSessionOrThrow(sessions, sshSendMatch[1]);
    if (session.type !== 'ssh') {
      sendJson(res, 400, errorPayload('BAD_REQUEST', 'Session is not an SSH session'));
      return;
    }
    const body = await readJsonBody(req);
    writeSshStdin(session, String(body.text || ''));
    sendJson(res, 200, { ok: true });
    return;
  }

  const sshDisconnectMatch = url.pathname.match(/^\/api\/ssh\/([^/]+)\/disconnect$/);
  if (method === 'POST' && sshDisconnectMatch) {
    const session = getSessionOrThrow(sessions, sshDisconnectMatch[1]);
    if (session.type !== 'ssh') {
      sendJson(res, 400, errorPayload('BAD_REQUEST', 'Session is not an SSH session'));
      return;
    }
    stopSession(session);
    sessions.delete(session.sessionId);
    detachSessionAttachments({
      attachments: agentAttachments,
      sockets,
      approvals: agentApprovals,
      sessionId: session.sessionId,
    });
    broadcast(sockets, { type: 'session.state', sessionId: session.sessionId, state: 'disconnected' });
    sendJson(res, 200, { ok: true });
    return;
  }

  // ── Telnet ───────────────────────────────────────────────────────────
  if (method === 'POST' && url.pathname === '/api/telnet/connect') {
    const body = await readJsonBody(req);
    const session = await startTelnetSession(repoRoot, resourcesPath, body, sockets, userDataPath);
    sessions.set(session.sessionId, session);
    broadcast(sockets, { type: 'session.state', sessionId: session.sessionId, state: session.state });
    sendJson(res, 200, publicSession(session));
    return;
  }

  const telnetSendMatch = url.pathname.match(/^\/api\/telnet\/([^/]+)\/send-text$/);
  if (method === 'POST' && telnetSendMatch) {
    const session = getSessionOrThrow(sessions, telnetSendMatch[1]);
    if (session.type !== 'telnet') {
      sendJson(res, 400, errorPayload('BAD_REQUEST', 'Session is not a Telnet session'));
      return;
    }
    const body = await readJsonBody(req);
    writeStdin(session, String(body.text || ''));
    sendJson(res, 200, { ok: true });
    return;
  }

  const telnetDisconnectMatch = url.pathname.match(/^\/api\/telnet\/([^/]+)\/disconnect$/);
  if (method === 'POST' && telnetDisconnectMatch) {
    const session = getSessionOrThrow(sessions, telnetDisconnectMatch[1]);
    if (session.type !== 'telnet') { sendJson(res, 400, errorPayload('BAD_REQUEST', 'Not a Telnet session')); return; }
    stopSession(session);
    sessions.delete(session.sessionId);
    detachSessionAttachments({
      attachments: agentAttachments,
      sockets,
      approvals: agentApprovals,
      sessionId: session.sessionId,
    });
    broadcast(sockets, { type: 'session.state', sessionId: session.sessionId, state: 'disconnected' });
    sendJson(res, 200, { ok: true });
    return;
  }

  // ── RDP ──────────────────────────────────────────────────────────────
  if (method === 'POST' && url.pathname === '/api/rdp/preview') {
    const body = await readJsonBody(req);
    const result = rdpPreview(repoRoot, resourcesPath, body);
    sendJson(res, 200, result);
    return;
  }

  // ── FTP ──────────────────────────────────────────────────────────────
  if (method === 'POST' && url.pathname === '/api/ftp/list') {
    const body = await readJsonBody(req);
    const result = await ftpList(repoRoot, resourcesPath, body);
    sendJson(res, 200, result);
    return;
  }

  if (method === 'POST' && url.pathname === '/api/ftp/upload') {
    const body = await readJsonBody(req);
    const result = await ftpUpload(repoRoot, resourcesPath, body);
    sendJson(res, 200, result);
    return;
  }

  if (method === 'POST' && url.pathname === '/api/ftp/download') {
    const body = await readJsonBody(req);
    const result = await ftpDownload(repoRoot, resourcesPath, body);
    sendJson(res, 200, result);
    return;
  }

  if (method === 'POST' && url.pathname === '/api/ftp/delete') {
    const body = await readJsonBody(req);
    const result = await ftpDelete(repoRoot, resourcesPath, body);
    sendJson(res, 200, result);
    return;
  }

  // ── SFTP ─────────────────────────────────────────────────────────────
  if (method === 'POST' && url.pathname === '/api/sftp/list') {
    const body = await readJsonBody(req);
    const result = await sftpList(repoRoot, resourcesPath, body, sessions);
    sendJson(res, 200, result);
    return;
  }

  if (method === 'POST' && url.pathname === '/api/sftp/upload') {
    const body = await readJsonBody(req);
    const result = await sftpUpload(repoRoot, resourcesPath, body, sessions);
    sendJson(res, 200, result);
    return;
  }

  if (method === 'POST' && url.pathname === '/api/sftp/download') {
    const body = await readJsonBody(req);
    const result = await sftpDownload(repoRoot, resourcesPath, body, sessions);
    sendJson(res, 200, result);
    return;
  }

  if (method === 'POST' && url.pathname === '/api/sftp/delete') {
    const body = await readJsonBody(req);
    const result = await sftpDelete(repoRoot, resourcesPath, body, sessions);
    sendJson(res, 200, result);
    return;
  }

  if (method === 'POST' && url.pathname === '/api/sftp/read') {
    const body = await readJsonBody(req);
    const result = await sftpRead(repoRoot, resourcesPath, body, sessions);
    sendJson(res, 200, result);
    return;
  }

  if (method === 'POST' && url.pathname === '/api/sftp/write') {
    const body = await readJsonBody(req);
    const result = await sftpWrite(repoRoot, resourcesPath, body, sessions);
    sendJson(res, 200, result);
    return;
  }

  if (method === 'POST' && url.pathname === '/api/sftp/mkdir') {
    const body = await readJsonBody(req);
    const result = await sftpMkdir(repoRoot, resourcesPath, body, sessions);
    sendJson(res, 200, result);
    return;
  }

  if (method === 'POST' && url.pathname === '/api/sftp/rename') {
    const body = await readJsonBody(req);
    const result = await sftpRename(repoRoot, resourcesPath, body, sessions);
    sendJson(res, 200, result);
    return;
  }

  if (method === 'POST' && url.pathname === '/api/sftp/move') {
    const body = await readJsonBody(req);
    const result = await sftpMove(repoRoot, resourcesPath, body, sessions);
    sendJson(res, 200, result);
    return;
  }

  if (method === 'POST' && url.pathname === '/api/sftp/copy') {
    const body = await readJsonBody(req);
    const result = await sftpCopy(repoRoot, resourcesPath, body, sessions);
    sendJson(res, 200, result);
    return;
  }

  if (method === 'POST' && url.pathname === '/api/sftp/stage') {
    const body = await readJsonBody(req);
    const result = await sftpStage(repoRoot, resourcesPath, body, sessions);
    sendJson(res, 200, result);
    return;
  }

  if (method === 'POST' && url.pathname === '/api/ssh/cwd') {
    const body = await readJsonBody(req);
    const sessionId = requiredString(body.sshSessionId, 'sshSessionId');
    const session = getSessionOrThrow(sessions, sessionId);
    if (session.type !== 'ssh') {
      sendJson(res, 400, errorPayload('NOT_SSH', 'Session is not an SSH session'));
      return;
    }
    const cwd = await sshRemotePwd(session);
    sendJson(res, 200, { ok: true, cwd });
    return;
  }

  sendJson(res, 404, errorPayload('NOT_FOUND', `No route for ${method} ${url.pathname}`));
}

function startSerialSession(repoRoot, resourcesPath, body, sockets, userDataPath) {
  const sessionId = `sess_${Date.now().toString(36)}_${crypto.randomBytes(3).toString('hex')}`;
  const args = [
    'bridge',
    requiredString(body.port, 'port'),
    '--baud',
    String(body.baudrate || 115200),
    '--bytesize',
    String(body.bytesize || 8),
    '--parity',
    String(body.parity || 'N'),
    '--stopbits',
    String(body.stopbits || 1),
  ];

  addBooleanFlag(args, body.xonxoff, '--xonxoff');
  addBooleanFlag(args, body.rtscts, '--rtscts');
  addBooleanFlag(args, body.dsrdtr, '--dsrdtr');
  addModemFlag(args, body.dtr, '--dtr', '--no-dtr');
  addModemFlag(args, body.rts, '--rts', '--no-rts');

  const child = spawnCli(repoRoot, resourcesPath, args);
  const session = {
    sessionId,
    type: 'serial',
    state: 'connecting',
    port: body.port,
    baudrate: Number(body.baudrate || 115200),
    bytesize: Number(body.bytesize || 8),
    parity: String(body.parity || 'N'),
    stopbits: Number(body.stopbits || 1),
    lineEnding: ['none', 'lf', 'cr', 'crlf'].includes(String(body.lineEnding))
      ? String(body.lineEnding)
      : 'crlf',
    flowControl: {
      xonxoff: body.xonxoff === true,
      rtscts: body.rtscts === true,
      dsrdtr: body.dsrdtr === true,
    },
    startedAt: new Date().toISOString(),
    child,
    logText: '',
    _uncheckedLogTail: '',
  };

  child.stdout.on('data', (chunk) => {
    const wasConnecting = session.state === 'connecting';
    if (session._connectTimer) { clearTimeout(session._connectTimer); session._connectTimer = null; }
    session.state = 'connected';
    const text = chunk.toString('utf8');
    session.logText += text;
    session._uncheckedLogTail = (session._uncheckedLogTail || '') + text;
    // Tapped with the raw chunk, not `text`: the agent path feeds these bytes
    // into the same capture pipeline the CLI uses, where `raw_sha256` has to be
    // derived from the wire bytes rather than a UTF-8 round-trip.
    notifySessionTaps(session, chunk);
    broadcast(sockets, {
      type: 'serial.data',
      sessionId,
      encoding: 'base64',
      data: Buffer.from(chunk).toString('base64'),
    });
    if (wasConnecting) {
      broadcast(sockets, { type: 'session.state', sessionId, state: 'connected' });
    }
    // Real-time failure pattern scanning on new data
    detectAndBroadcastFailures(session, sessionId, sockets);
  });

  child.stderr.on('data', (chunk) => {
    const message = chunk.toString('utf8');
    session.lastError = trimSessionError((session.lastError || '') + message);
    broadcast(sockets, { type: 'session.stderr', sessionId, message });
  });

  child.on('exit', (code) => {
    session.state = code === 0 ? 'closed' : 'failed';
    if (session._connectTimer) { clearTimeout(session._connectTimer); session._connectTimer = null; }
    broadcast(sockets, { type: 'session.state', sessionId, state: session.state, code, message: session.lastError || '' });
  });

  // If bridge starts but device sends no data, treat as connected after 1.5s
  session._connectTimer = setTimeout(() => {
    if (session.state === 'connecting') {
      session.state = 'connected';
      broadcast(sockets, { type: 'session.state', sessionId, state: 'connected' });
    }
    session._connectTimer = null;
  }, 1500);

  // Save to recent sessions history
  addRecentSession(userDataPath, {
    type: 'serial',
    port: session.port,
    baudrate: session.baudrate,
    bytesize: session.bytesize,
    parity: session.parity,
    stopbits: session.stopbits,
    lineEnding: session.lineEnding,
    flowControl: session.flowControl,
    lastSessionId: session.sessionId,
  });

  return session;
}

function spawnCli(repoRoot, resourcesPath, args) {
  const command = cliCommand(repoRoot, resourcesPath);
  return cp.spawn(command.command, [...command.prefixArgs, ...args], {
    cwd: command.cwd,
    env: buildCliEnv(repoRoot, cliExtraPythonPaths(command)),
    shell: command.shell,
    windowsHide: true,
    stdio: ['pipe', 'pipe', 'pipe'],
  });
}

// Windows installers rarely edit PATH for an already-open app, and the iperf3
// zip has no installer at all. These are the locations people actually unpack
// it into, checked after PATH so a deliberate PATH entry always wins.
const WINDOWS_EXTRA_BIN_DIRS = [
  path.join(process.env.ProgramFiles || 'C:\\Program Files', 'iperf3'),
  path.join(process.env['ProgramFiles(x86)'] || 'C:\\Program Files (x86)', 'iperf3'),
  'C:\\tools\\iperf3',
  'C:\\iperf3',
  'C:\\iperf',
];

function findExecutable(name, extraDirs = []) {
  const candidates = process.platform === 'win32'
    ? [name, `${name}.exe`, `${name}.cmd`, `${name}.bat`]
    : [name];
  const dirs = String(process.env.PATH || '').split(path.delimiter).filter(Boolean);
  for (const dir of [...dirs, ...extraDirs].filter(Boolean)) {
    for (const candidate of candidates) {
      const fullPath = path.join(dir, candidate);
      try {
        fs.accessSync(fullPath, fs.constants.X_OK);
        return fullPath;
      } catch { /* try next */ }
    }
  }
  return '';
}

// ── External editor integration helpers ───────────────────────────────

function editorNameKey(name) {
  const base = path.basename(String(name || '').toLowerCase());
  return base.replace(/\.(exe|cmd|bat)$/i, '');
}

function editorKind(name) {
  const key = editorNameKey(name);
  return EDITOR_KIND[key] || 'gui';
}

function editorLabel(name) {
  const labels = {
    nano: 'Nano',
    vi: 'Vi',
    vim: 'Vim',
    nvim: 'Neovim',
    emacs: 'Emacs',
    micro: 'Micro',
    mcedit: 'Midnight Commander',
    gedit: 'Gedit',
    'gnome-text-editor': 'GNOME Text Editor',
    kate: 'Kate',
    code: 'VS Code',
    'code-insiders': 'VS Code Insiders',
    subl: 'Sublime Text',
    atom: 'Atom',
  };
  return labels[String(name || '').toLowerCase()] || String(name || '');
}

function detectAvailableEditors() {
  const now = Date.now();
  if (
    editorDetectionCache.detectedAt &&
    now - editorDetectionCache.detectedAt < EDITOR_DETECT_CACHE_MS &&
    editorDetectionCache.platform === process.platform
  ) {
    return editorDetectionCache.editors;
  }
  const editors = EDITORS.map((name) => {
    const resolved = findExecutable(name);
    return {
      name,
      label: editorLabel(name),
      path: resolved,
      available: Boolean(resolved),
      kind: editorKind(name),
    };
  });
  editorDetectionCache.editors = editors;
  editorDetectionCache.detectedAt = now;
  editorDetectionCache.platform = process.platform;
  return editors;
}

function detectTerminalEmulator() {
  for (const name of TERMINAL_EMULATORS) {
    const resolved = findExecutable(name);
    if (resolved) return resolved;
  }
  return '';
}

function terminalLaunchArgs(termPath, editorPath, filePath) {
  const base = path.basename(termPath).toLowerCase();
  const command = `${shellQuote(editorPath)} ${shellQuote(filePath)}`;
  if (base === 'gnome-terminal') {
    return ['--', editorPath, filePath];
  }
  if (base === 'xfce4-terminal' || base === 'mate-terminal') {
    return ['-x', editorPath, filePath];
  }
  return ['-e', command];
}

function spawnDetached(command, args) {
  const child = cp.spawn(command, args, {
    detached: true,
    stdio: 'ignore',
    windowsHide: true,
  });
  child.unref();
  return child;
}

// Opens a directory with the OS file manager (the server runs outside the
// Electron main process, so it cannot use shell.openPath directly).
function openPathWithOs(target) {
  if (process.platform === 'win32') {
    return spawnDetached('explorer', [target]);
  }
  if (process.platform === 'darwin') {
    return spawnDetached('open', [target]);
  }
  return spawnDetached('xdg-open', [target]);
}

function launchEditorProcess(editor, filePath) {
  const editorPath = editor.path || editor.editorPath;
  if (editor.kind === 'terminal') {
    const termPath = detectTerminalEmulator();
    if (termPath) {
      return spawnDetached(termPath, terminalLaunchArgs(termPath, editorPath, filePath));
    }
    // No terminal emulator available (e.g. headless) — launch directly detached.
    return spawnDetached(editorPath, [filePath]);
  }
  return spawnDetached(editorPath, [filePath]);
}

function resolveEditorForOpen(prefs, requestedName, requestedPath) {
  const available = detectAvailableEditors();
  const availableByName = new Map(available.map((item) => [item.name, item.path]));

  // 1. Explicit request wins.
  if (requestedPath) {
    const trimmed = String(requestedPath).trim();
    if (isExecutablePath(trimmed)) {
      return { name: baseNameOf(trimmed), path: trimmed, kind: editorKind(trimmed) };
    }
    throw new EditorOpenError('Requested editor not found.', requestedPath);
  }
  if (requestedName) {
    const name = String(requestedName).trim();
    const resolved = availableByName.get(name) || findExecutable(name);
    if (resolved) {
      return { name, path: resolved, kind: editorKind(name) };
    }
    throw new EditorOpenError(`Editor "${name}" is not installed.`, name);
  }

  // 2. Configured default editor.
  const customPath = String(prefs.customPath || '').trim();
  if (prefs.default === '__custom__' && customPath) {
    if (isExecutablePath(customPath)) {
      return { name: baseNameOf(customPath), path: customPath, kind: editorKind(customPath) };
    }
  } else if (prefs.default) {
    const resolved = availableByName.get(prefs.default) || findExecutable(prefs.default);
    if (resolved) {
      return { name: prefs.default, path: resolved, kind: editorKind(prefs.default) };
    }
  }

  // 3. Fallback chain.
  const chain = Array.isArray(prefs.fallbackChain) && prefs.fallbackChain.length
    ? prefs.fallbackChain
    : DEFAULT_FALLBACK_CHAIN;
  for (const name of chain) {
    const resolved = availableByName.get(name) || findExecutable(name);
    if (resolved) {
      return { name, path: resolved, kind: editorKind(name) };
    }
  }

  const found = available.filter((item) => item.available).map((item) => item.name);
  const suggestions = found.length
    ? `Installed editors: ${found.join(', ')}.`
    : 'No supported editors were detected. Install one (e.g. vim, nano, gedit) or set a custom editor path.';
  throw new EditorOpenError(`No available editor to open the file. ${suggestions}`, '');
}

function isExecutablePath(candidate) {
  if (!candidate || !fs.existsSync(candidate)) return false;
  if (process.platform === 'win32') return true;
  try {
    fs.accessSync(candidate, fs.constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

function baseNameOf(candidate) {
  const base = path.basename(String(candidate || ''));
  const lower = base.toLowerCase();
  if (lower === 'code' || lower === 'code.exe' || lower === 'code.cmd') return 'code';
  return base.replace(/\.(exe|cmd|bat)$/i, '');
}

function remoteBaseName(value) {
  const text = String(value || '').replace(/\/+$/, '');
  if (!text || text === '/') return text || '/';
  const idx = text.lastIndexOf('/');
  return idx >= 0 ? text.slice(idx + 1) : text;
}

function EditorOpenError(message, editor) {
  const error = new Error(message);
  error.name = 'EditorOpenError';
  error.editor = editor;
  return error;
}

function openLocalFileInEditor(filePath, editor) {
  const resolved = path.resolve(String(filePath || ''));
  if (!fs.existsSync(resolved)) {
    throw new Error(`File does not exist: ${resolved}`);
  }
  const child = launchEditorProcess(editor, resolved);
  return { mode: editor.kind === 'terminal' ? 'terminal' : 'detached', pid: child.pid || 0 };
}

function recordEditorUsage(userDataPath, name) {
  if (!name) return;
  const profile = readProfile(userDataPath);
  const editor = profile.editor || {};
  const lastUsed = Array.isArray(editor.lastUsed) ? editor.lastUsed.slice() : [];
  const next = [String(name), ...lastUsed.filter((item) => item !== String(name))].slice(0, 3);
  profile.editor = { ...editor, lastUsed: next };
  writeProfile(userDataPath, profile);
}

function runCli(repoRoot, resourcesPath, args, options = {}) {
  const command = cliCommand(repoRoot, resourcesPath);
  const timeout = Number(options.timeout || 20000);
  return new Promise((resolve, reject) => {
    cp.execFile(command.command, [...command.prefixArgs, ...args], {
      cwd: command.cwd,
      env: buildCliEnv(repoRoot, cliExtraPythonPaths(command)),
      shell: command.shell,
      windowsHide: true,
      maxBuffer: 16 * 1024 * 1024,
      timeout,
    }, (error, stdout, stderr) => {
      if (error) {
        const timedOut = error.killed && /timed out|timeout/i.test(error.message || '');
        reject(new Error(stderr || stdout || (timedOut ? 'CLI command timed out' : error.message)));
        return;
      }
      resolve(stdout);
    });
  });
}

function cliCommand(repoRoot, resourcesPath = '') {
  const explicitCli = process.env.PROBEX_CLI_PATH;
  if (explicitCli) {
    return {
      command: explicitCli,
      prefixArgs: [],
      shell: commandNeedsShell(explicitCli),
      cwd: path.dirname(explicitCli),
      bundled: false,
    };
  }

  // Bundled Python source is preferred over the packaged binary: on managed
  // Windows hosts, launching the bundled `probex.exe` is often blocked by
  // policy. See app/scripts/sync-python-source.mjs for the bundled layout.
  const bundledSource = bundledSourceCli(resourcesPath);
  if (bundledSource) {
    return bundledSource;
  }

  const bundled = bundledCliCommand(resourcesPath);
  if (bundled) {
    return bundled;
  }

  // Development launchers live under system-script/<platform>/. They used to sit
  // in the repo root, so keep that as a fallback for older checkouts.
  const shimDir = path.join(repoRoot, 'system-script', process.platform === 'win32' ? 'windows' : 'linux');
  if (process.platform === 'win32') {
    const shim = [path.join(shimDir, 'probex.cmd'), path.join(repoRoot, 'probex.cmd')]
      .find((candidate) => fs.existsSync(candidate));
    if (shim) {
      return { command: shim, prefixArgs: [], shell: true, cwd: repoRoot, bundled: false };
    }
  } else {
    const shim = [path.join(shimDir, 'probex'), path.join(repoRoot, 'probex')]
      .find((candidate) => isExecutableCli(candidate));
    if (shim) {
      return { command: shim, prefixArgs: [], shell: false, cwd: repoRoot, bundled: false };
    }
  }

  return {
    command: pythonCommand(),
    prefixArgs: ['-m', 'src.cli'],
    shell: false,
    cwd: repoRoot,
    bundled: false,
  };
}

function bundledCliCommand(resourcesPath) {
  if (!resourcesPath) {
    return null;
  }
  const target = `${process.platform}-${process.arch}`;
  const exeName = process.platform === 'win32' ? 'probex.exe' : 'probex';
  const candidates = [
    path.join(resourcesPath, 'bin', target, exeName),
    path.join(resourcesPath, 'bin', exeName),
  ];
  for (const candidate of candidates) {
    if (isExecutableCli(candidate)) {
      return {
        command: candidate,
        prefixArgs: [],
        shell: false,
        cwd: path.dirname(candidate),
        bundled: true,
      };
    }
  }
  return null;
}

// Bundled Python source layout (written by app/scripts/sync-python-source.mjs):
//   python/          on PYTHONPATH
//     src/           the tool's own source, imported as `src`
//     vendor/        pure-Python third-party deps
function bundledSourceCli(resourcesPath) {
  if (!resourcesPath) {
    return null;
  }
  const sourceRoot = path.join(resourcesPath, 'python');
  if (!fs.existsSync(path.join(sourceRoot, 'src', 'cli.py'))) {
    return null;
  }
  return {
    command: pythonCommand(),
    prefixArgs: ['-m', 'src.cli'],
    shell: false,
    // Deliberately not `sourceRoot`. That directory carries the `src/cli.py` marker
    // the CLI uses to locate a project root, so spawning there makes the *install*
    // directory the project root and drops `.probeX/` and `output/` inside it --
    // root-owned under /opt, and deleted by the next upgrade. Starting from the
    // user's home finds no marker and falls back to the per-user workspace, which is
    // writable and survives upgrades. Imports do not need the CWD: `sourceRoot` and
    // `vendorRoot` are already on PYTHONPATH via `cliExtraPythonPaths`.
    cwd: os.homedir(),
    bundled: true,
    sourceRoot,
    vendorRoot: path.join(sourceRoot, 'vendor'),
  };
}

// Extra PYTHONPATH entries a resolved CLI command needs (bundled source and
// its vendored third-party deps).
function cliExtraPythonPaths(command) {
  return [command?.sourceRoot, command?.vendorRoot].filter(Boolean);
}

// Absolute path to the bundled MCP server entry point, when bundled source is
// available. Used to render the `.mcp.json` snippet.
function resolveMcpInvocation(repoRoot, resourcesPath) {
  const source = bundledSourceCli(resourcesPath);
  const env = buildCliEnv(repoRoot, cliExtraPythonPaths(source || {}));
  return {
    command: source ? source.command : pythonCommand(),
    args: ['-m', 'src.mcp_server'],
    module: 'src.mcp_server',
    source: source ? source.sourceRoot : repoRoot,
    pythonPath: env.PYTHONPATH || '',
  };
}

// Snippet a user can drop into their project as `.mcp.json`.
function buildMcpConfigSnippet(invocation) {
  return {
    mcpServers: {
      'probex': {
        command: invocation.command,
        args: invocation.args,
      },
    },
  };
}

function isExecutableCli(candidate) {
  if (!candidate || !fs.existsSync(candidate)) {
    return false;
  }
  if (process.platform === 'win32') {
    return true;
  }
  try {
    fs.accessSync(candidate, fs.constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

function pythonCommand() {
  if (process.env.PROBEX_PYTHON_PATH) {
    return process.env.PROBEX_PYTHON_PATH;
  }
  if (process.env.PYTHON) {
    return process.env.PYTHON;
  }
  return process.platform === 'win32' ? 'python' : 'python3';
}

function commandNeedsShell(command) {
  return process.platform === 'win32' && ['.bat', '.cmd'].includes(path.extname(command).toLowerCase());
}

function buildCliEnv(repoRoot, extraPaths = []) {
  const env = { ...process.env };
  const entries = [path.join(repoRoot, 'src'), ...extraPaths].filter(Boolean);
  for (let i = entries.length - 1; i >= 0; i -= 1) {
    const entry = entries[i];
    // Highest priority first: each new entry is prepended.
    env.PYTHONPATH = env.PYTHONPATH ? `${entry}${path.delimiter}${env.PYTHONPATH}` : entry;
  }
  env.PYTHONUTF8 = '1';
  env.PYTHONIOENCODING = 'utf-8';
  return env;
}

async function buildPrompt(repoRoot, resourcesPath, userDataPath, body) {
  const logText = String(body.logText || '');
  const sessionPart = body.sessionId ? String(body.sessionId).replace(/[^a-zA-Z0-9_.-]/g, '_') : 'adhoc';
  const logPath = path.join(userDataPath, `${sessionPart}_${Date.now()}.log`);
  const promptPath = path.join(userDataPath, `${sessionPart}_${Date.now()}_prompt.md`);
  fs.writeFileSync(logPath, logText, 'utf8');

  const args = ['export-to-ai', logPath, '-o', promptPath];
  const metadata = body.metadata || {};
  addOption(args, '--module', metadata.module);
  addOption(args, '--sdk-version', metadata.sdkVersion || metadata.sdk_version);
  addOption(args, '--firmware', metadata.firmware);
  addOption(args, '--port', metadata.port);
  addOption(args, '--baudrate', metadata.baudrate);

  await runCli(repoRoot, resourcesPath, args);
  const prompt = fs.readFileSync(promptPath, 'utf8');
  return {
    prompt,
    promptPath,
    truncated: false,
    lineCount: logText ? logText.split(/\r\n|\r|\n/).length : 0,
    warnings: [],
  };
}

// ═══════════════════════════════════════════════════════════════════════════
// iperf3 — environment probing, execution, live streaming and reports
// ═══════════════════════════════════════════════════════════════════════════
//
// The model (argv, JSON normalization, diagnostics, Markdown) lives in
// iperf-model.js and is unit-tested there. This section owns what needs the
// machine: finding the binary, describing the local end of the path, spawning
// the process, turning its output into events, and writing files.

function iperfExecutable() {
  return findExecutable('iperf3', WINDOWS_EXTRA_BIN_DIRS);
}

/**
 * The environment report the iPerf3 page leads with.
 *
 * Three questions decide whether a test can run at all, so all three are
 * answered here rather than discovered by a failing test: is iperf3 installed
 * and which version; what can this machine bind and advertise; and which other
 * tools this mode delegates to (ssh for remote endpoints, adb is reported for
 * completeness because the page names it in its endpoint choices).
 */
function iperfStatus(options = {}) {
  const hasCommand = typeof options.hasCommand === 'function' ? options.hasCommand : (name) => Boolean(findExecutable(name));
  const executable = iperfExecutable();
  const localAddresses = Array.isArray(options.localAddresses) ? options.localAddresses : localAddressList();
  if (!executable) {
    return {
      available: false,
      executable: '',
      version: '',
      versionInfo: iperfVersionInfo(''),
      capabilities: iperfCapabilitiesFromHelp(''),
      message: 'iperf3 executable was not found in PATH. Install iperf3 and retry.',
      install: iperfInstallPlan({ hasCommand }),
      localAddresses,
      helpers: iperfHelperTools(),
    };
  }
  let version = '';
  let help = '';
  try {
    version = cp.execFileSync(executable, ['--version'], {
      encoding: 'utf8',
      timeout: 3000,
      stdio: ['ignore', 'pipe', 'pipe'],
    }).split(/\r?\n/)[0].trim();
  } catch (error) {
    version = error.message;
  }
  try {
    // `--help` exits non-zero on some builds, so execFileSync is not usable;
    // spawnSync keeps stdout either way.
    const helpResult = cp.spawnSync(executable, ['--help'], { encoding: 'utf8', timeout: 3000, windowsHide: true });
    help = String(helpResult.stdout || helpResult.stderr || '');
  } catch {
    help = '';
  }
  return {
    available: true,
    executable,
    version,
    versionInfo: iperfVersionInfo(version),
    capabilities: iperfCapabilitiesFromHelp(help),
    message: '',
    install: null,
    localAddresses,
    helpers: iperfHelperTools(),
  };
}

/** The other programs this page's endpoint choices depend on. */
function iperfHelperTools() {
  return {
    ssh: Boolean(findExecutable('ssh')),
    sshpass: Boolean(findExecutable('sshpass')),
    adb: Boolean(findExecutable('adb')),
  };
}

/**
 * Non-loopback IPv4 addresses, with the interface name.
 *
 * The server form needs an address to advertise and the path card needs one to
 * name "this machine"; both are easier to read as `eth0 192.168.8.20` than as a
 * bare address. IPv6 is deliberately left out: iperf3 accepts it, but the JSON
 * report and the peer command get much harder to type correctly, and every
 * module bench this app targets runs over IPv4.
 */
function localAddressList() {
  const result = [];
  const interfaces = os.networkInterfaces();
  for (const [name, entries] of Object.entries(interfaces || {})) {
    for (const entry of entries || []) {
      if (!entry || entry.internal) continue;
      const family = String(entry.family);
      if (family !== 'IPv4' && family !== '4') continue;
      result.push({ name, address: entry.address, netmask: entry.netmask || '' });
    }
  }
  return result;
}

function iperfInputError(message) {
  return new HttpError(400, 'BAD_REQUEST', message);
}

/** argv plus the failure mode: every builder error is the caller's input. */
function buildIperfInvocation(body) {
  try {
    return iperfArgs(body);
  } catch (error) {
    throw iperfInputError(error.message);
  }
}

/**
 * A run that buffers the JSON document and answers once. Kept for callers that
 * only want the result (the pasted-JSON workflow, scripts, tests); the page uses
 * /api/iperf/stream for the live view.
 */
function runIperf3(body) {
  const executable = iperfExecutable();
  if (!executable) {
    throw new HttpError(422, 'IPERF3_NOT_FOUND', 'iperf3 executable was not found in PATH. Install iperf3 first.');
  }
  const args = buildIperfInvocation(body);
  const timeout = iperfTimeoutMs(body);
  return new Promise((resolve, reject) => {
    cp.execFile(executable, args, {
      windowsHide: true,
      timeout,
      maxBuffer: 64 * 1024 * 1024,
      env: { ...process.env, NO_COLOR: '1' },
    }, (error, stdout, stderr) => {
      const rawOutput = String(stdout || '').trim();
      let parsed = null;
      try {
        parsed = rawOutput ? JSON.parse(rawOutput) : null;
      } catch (parseError) {
        reject(new HttpError(502, 'IPERF3_BAD_JSON', `iperf3 did not return valid JSON: ${parseError.message}`));
        return;
      }
      const analysis = parsed
        ? analyzeIperfJson(parsed, { role: body.role, reverse: body.reverse, bidirectional: body.bidir })
        : null;
      const metadata = iperfReportMetadata(body, executable, args);
      const report = parsed ? buildIperfReport({ analysis, raw: parsed, metadata }) : '';
      if (error && !parsed) {
        reject(new HttpError(502, 'IPERF3_FAILED', stripAnsi(stderr || error.message)));
        return;
      }
      resolve({
        ok: !error,
        command: executable,
        commandText: buildCommandText(executable, args),
        args,
        exitCode: error && typeof error.code === 'number' ? error.code : 0,
        stderr: stripAnsi(stderr || ''),
        result: parsed,
        analysis,
        report,
        path: iperfDataPath(body),
      });
    });
  });
}

/**
 * The live run: spawn, parse the JSON event stream, forward every interval.
 *
 * iperf3 has two ways to stream. `--json-stream` emits one JSON object per event
 * (`start`, `interval`, `end`, `error`). Older builds only have `--forceflush`
 * around a text table, which is parsed by a line reader here — that is the
 * fallback, not the primary path, and the event stream says which one ran so the
 * UI can be honest about how live the numbers are.
 *
 * Cancellation is the response closing: the page aborts the fetch, `res` emits
 * `close`, and the child is killed. The end document that did arrive is still
 * analyzed and sent as a `result` event, so Stop forfeits the remaining time,
 * not the measurements already taken.
 */
function streamIperf3(req, res, body) {
  const executable = iperfExecutable();
  if (!executable) {
    throw new HttpError(422, 'IPERF3_NOT_FOUND', 'iperf3 executable was not found in PATH. Install iperf3 first.');
  }
  // `jsonStream` is asked for explicitly by the page and honoured only when the
  // binary has the flag. The client runs in text mode with `--forceflush`, which
  // is what `iperfctl` does too: iperf3's client-side `--json-stream` support is
  // less dependable than the server's, and the text table carries the same
  // per-interval numbers. Whichever ran is reported in the `started` event, so
  // the UI can say how live its numbers are.
  const caps = iperfStreamCapabilities(executable);
  const useJsonStream = body.jsonStream === true && caps.jsonStream;
  const useForceflush = caps.forceflush;
  let args;
  try {
    args = iperfArgs({
      ...body,
      jsonStream: useJsonStream,
      forceflush: useForceflush,
    });
  } catch (error) {
    throw iperfInputError(error.message);
  }
  return new Promise((resolve) => {
    const emit = beginSse(res);
    const pathInfo = iperfDataPath(body);
    const startedAt = Date.now();
    let finished = false;
    let cancelled = false;
    let emittedIntervals = 0;
    let lastError = '';
    const child = cp.spawn(executable, args, {
      windowsHide: true,
      env: { ...process.env, NO_COLOR: '1', LC_ALL: 'C' },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    const timeout = setTimeout(() => {
      if (finished) return;
      lastError = 'iperf3 timed out.';
      if (!child.killed) child.kill('SIGTERM');
    }, iperfStreamTimeoutMs(body));

    res.on('close', () => {
      if (finished) return;
      cancelled = true;
      if (!child.killed) child.kill('SIGTERM');
      // The child's exit handler still runs, so the promise settles there.
    });

    emit('started', {
      command: executable,
      commandText: buildCommandText(executable, args),
      args,
      path: pathInfo,
      mode: useJsonStream ? 'json-stream' : 'text',
      live: useJsonStream || useForceflush,
      startedAt: new Date(startedAt).toISOString(),
    });

    // One capture buffer per mode. The text reader needs the whole table for
    // its summary rows; the JSON stream assembler needs every event. Both end up
    // as one `-J`-shaped document, so the analyzer below has a single input.
    const textChunks = [];
    let textBuffer = '';
    const assembler = useJsonStream ? createJsonStreamAssembler() : null;
    if (useJsonStream) {
      pumpIperfJsonStream(child.stdout, {
        onEvent(event, payload) {
          const accepted = assembler.push(event, payload);
          if (!accepted) return;
          if (accepted === 'start') {
            const testStart = ((payload && (payload.data || payload)) || {}).test_start || {};
            emit('peer', {
              remoteHost: testStart.remote_host || pathInfo.remote.address || '',
              protocol: testStart.protocol || '',
            });
            return;
          }
          if (accepted === 'interval') {
            const interval = assembler.lastInterval();
            const point = normalizeIperfInterval(interval);
            if (!point) return;
            emittedIntervals += 1;
            emit('interval', {
              index: emittedIntervals,
              series: intervalSeries(interval, { reverse: body.direction === 'reverse', bidirectional: body.direction === 'bidir' }),
              raw: point,
            });
          }
        },
      });
    } else {
      child.stdout.setEncoding('utf8');
      child.stdout.on('data', (chunk) => {
        textChunks.push(chunk);
        textBuffer += chunk;
        const lines = textBuffer.split(/\r?\n/);
        textBuffer = lines.pop();
        for (const line of lines) {
          const point = parseIperfTextRow(line);
          if (!point || point.sender || point.receiver) continue;
          emittedIntervals += 1;
          emit('interval', {
            index: emittedIntervals,
            series: intervalSeries(point, { reverse: body.direction === 'reverse', bidirectional: body.direction === 'bidir' }),
            raw: point,
            text: true,
          });
        }
      });
    }

    child.stderr.on('data', (chunk) => {
      const text = stripAnsi(String(chunk || '')).trim();
      if (!text) return;
      lastError = text;
      emit('stderr', { message: text });
    });

    let settled = false;
    const finish = (code, signal) => {
      if (settled) return;
      settled = true;
      finished = true;
      clearTimeout(timeout);
      // In text mode the summary rows arrive last, so the document is built
      // once at exit from everything captured; in JSON-stream mode the
      // assembler already holds the same shape.
      let doc = null;
      if (useJsonStream) {
        doc = assembler.document();
      } else {
        doc = parseIperf3TextOutput(textChunks.join('') + textBuffer, {
          direction: body.direction,
        }).document;
      }
      const analysis = doc
        ? analyzeIperfJson(doc, { role: body.role, reverse: body.direction === 'reverse', bidirectional: body.direction === 'bidir' })
        : null;
      const metadata = iperfReportMetadata(body, executable, args);
      const report = analysis ? buildIperfReport({ analysis, raw: doc, metadata }) : '';
      const exitCode = typeof code === 'number' ? code : (cancelled ? 130 : 1);
      if (analysis) {
        emit('result', {
          ok: exitCode === 0 || Boolean(analysis.primary && analysis.primary.bitsPerSecond > 0),
          command: executable,
          commandText: buildCommandText(executable, args),
          args,
          exitCode,
          stderr: lastError,
          result: doc,
          analysis,
          report,
          path: pathInfo,
          durationMs: Date.now() - startedAt,
          intervals: emittedIntervals,
          cancelled,
        });
      } else {
        emit('error', {
          message: lastError || (signal ? `iperf3 stopped by ${signal}.` : `iperf3 exited with code ${exitCode} before reporting results.`),
          exitCode,
          cancelled,
          intervals: emittedIntervals,
        });
      }
      emit('done', { exitCode, cancelled });
      if (!res.writableEnded) res.end();
      resolve();
    };
    child.on('error', (error) => {
      lastError = error.message;
      finish(1, null);
    });
    child.on('close', (code, signal) => finish(code, signal));
  });
}

// Capability probing is a process launch; once per stream is enough and the
// page's status call has usually warmed it already.
const iperfCapsCache = new Map();
function iperfStreamCapabilities(executable) {
  const cached = iperfCapsCache.get(executable);
  if (cached && Date.now() - cached.at < 60000) return cached.caps;
  let caps = iperfCapabilitiesFromHelp('');
  try {
    const result = cp.spawnSync(executable, ['--help'], { encoding: 'utf8', timeout: 3000, windowsHide: true });
    caps = iperfCapabilitiesFromHelp(String(result.stdout || result.stderr || ''));
  } catch {
    caps = iperfCapabilitiesFromHelp('');
  }
  iperfCapsCache.set(executable, { at: Date.now(), caps });
  return caps;
}

/**
 * Reader for `--json-stream`.
 *
 * The stream is newline-delimited JSON *or* concatenated objects depending on
 * the build, and a chunk can split either. So the buffer is scanned with
 * `JSON.parse` over balanced braces rather than split on newlines: an object is
 * handed on the moment its closing brace arrives, and a partial object stays
 * buffered. Each object is tagged by its `event` field.
 */
function pumpIperfJsonStream(stream, { onEvent }) {
  let buffer = '';
  const flush = () => {
    for (;;) {
      const start = buffer.indexOf('{');
      if (start < 0) { buffer = ''; return; }
      if (start > 0) buffer = buffer.slice(start);
      const end = findJsonObjectEnd(buffer);
      if (end < 0) return;
      const text = buffer.slice(0, end + 1);
      buffer = buffer.slice(end + 1);
      let payload;
      try {
        payload = JSON.parse(text);
      } catch {
        continue;
      }
      if (!payload || typeof payload !== 'object') continue;
      onEvent(String(payload.event || (payload.end ? 'end' : payload.intervals ? 'interval' : 'start')), payload);
    }
  };
  stream.setEncoding('utf8');
  stream.on('data', (chunk) => {
    buffer += chunk;
    flush();
  });
  // A truncated final object is a cancelled run, not a parse bug: it is dropped
  // and the end document that did arrive is what gets analyzed.
}

function findJsonObjectEnd(text) {
  let depth = 0;
  let inString = false;
  let escaped = false;
  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i];
    if (inString) {
      if (escaped) { escaped = false; continue; }
      if (ch === '\\') { escaped = true; continue; }
      if (ch === '"') { inString = false; }
      continue;
    }
    if (ch === '"') { inString = true; continue; }
    if (ch === '{') { depth += 1; continue; }
    if (ch === '}') {
      depth -= 1;
      if (depth === 0) return i;
    }
  }
  return -1;
}

/**
 * Reader for a build without `--json-stream`: the text table iperf3 prints with
 * `--forceflush`, one interval line at a time.
 *
 * Only the live per-interval rows are fed from here — the summary rows arrive
 * last and are read as a whole document at exit by the parser in
 * iperf-model.js, which is the only place that decides totals and directions.
 */
const IPERF_TEXT_LINE = /^\[\s*(?:SUM|\d+)\]\s+([\d.]+)-([\d.]+)\s+sec\s+([\d.,]+)\s+([KMG]?Bytes)\s+([\d.,]+)\s+(\S+bits\/sec)(.*)$/;
const IPERF_BYTE_UNITS = { Bytes: 1, KBytes: 1024, MBytes: 1024 ** 2, GBytes: 1024 ** 3 };
const IPERF_RATE_UNITS = { 'bits/sec': 1, 'Kbits/sec': 1e3, 'Mbits/sec': 1e6, 'Gbits/sec': 1e9 };

function parseIperfTextInterval(line) {
  const match = IPERF_TEXT_LINE.exec(String(line || '').trim());
  if (!match) return null;
  const rest = match[7] || '';
  // The summary rows end the table and repeat the totals; they are not intervals.
  if (/\b(sender|receiver)\b/.test(rest)) return null;
  const bytes = Math.round(Number(String(match[3]).replace(/,/g, '')) * (IPERF_BYTE_UNITS[match[4]] || 1));
  const rate = Number(String(match[5]).replace(/,/g, '')) * (IPERF_RATE_UNITS[match[6]] || 1);
  const point = {
    start: Number(match[1]),
    end: Number(match[2]),
    seconds: Number(match[2]) - Number(match[1]),
    bytes,
    bitsPerSecond: rate,
    retransmits: 0,
    jitterMs: 0,
    lostPackets: 0,
    packets: 0,
    lostPercent: 0,
    omitted: false,
    sender: false,
    receiver: false,
    streams: [],
  };
  if (/\bms\b/.test(rest)) {
    const jitter = /([\d.]+)\s*ms/.exec(rest);
    if (jitter) point.jitterMs = Number(jitter[1]);
    const loss = /(\d+)\/(\d+)\s*\(([\d.]+)%\)/.exec(rest);
    if (loss) {
      point.lostPackets = Number(loss[1]);
      point.packets = Number(loss[2]);
      point.lostPercent = Number(loss[3]);
    }
  } else {
    const retrans = /\s(\d+)\s*$/.exec(rest);
    if (retrans) point.retransmits = Number(retrans[1]);
  }
  return point;
}

/** A connection attempt, for "is the server actually listening". */
function probeIperfPeer(host, port, timeoutMs) {
  return new Promise((resolve) => {
    const startedAt = Date.now();
    const socket = net.connect({ host, port });
    let settled = false;
    const finish = (result) => {
      if (settled) return;
      settled = true;
      socket.destroy();
      resolve({ host, port, latencyMs: Date.now() - startedAt, ...result });
    };
    socket.setTimeout(Math.min(10000, Math.max(500, timeoutMs)));
    socket.once('connect', () => finish({ reachable: true, listening: true, message: 'TCP connection accepted — an iperf3 server (or another listener) is on this port.' }));
    socket.once('timeout', () => finish({ reachable: false, listening: false, message: `No answer within ${Math.round(timeoutMs / 1000)}s. Check the address, routing and firewall.` }));
    socket.once('error', (error) => {
      const code = String(error.code || '');
      if (code === 'ECONNREFUSED') {
        finish({ reachable: true, listening: false, message: 'Host answered but refused the port. Start `iperf3 -s` on the peer.' });
        return;
      }
      if (code === 'ENOTFOUND' || code === 'EAI_AGAIN') {
        finish({ reachable: false, listening: false, message: `Host name did not resolve (${code}).` });
        return;
      }
      if (code === 'EHOSTUNREACH' || code === 'ENETUNREACH') {
        finish({ reachable: false, listening: false, message: 'No route to the peer. Check the cable, interface and route table.' });
        return;
      }
      finish({ reachable: false, listening: false, message: error.message || code || 'Connection failed.' });
    });
  });
}

/**
 * The data path, as one object carried through the run, the analysis and the
 * report. It is deliberately descriptive rather than authoritative: `local` is
 * always this machine, `remote` is whatever the user typed, and `direction`
 * decides which flow is the measured one.
 */
function iperfDataPath(body = {}) {
  const mode = String(body.mode || 'client').toLowerCase() === 'server' ? 'server' : 'client';
  const direction = ['reverse', 'bidir'].includes(String(body.direction || '')) ? String(body.direction) : 'forward';
  const peerCommand = iperfPeerCommand(body, {
    localAddress: (localAddressList()[0] || {}).address || '',
  });
  return {
    local: {
      label: 'This machine',
      address: String(body.bind || '').trim() || (mode === 'server' ? (localAddressList()[0] || {}).address || '' : ''),
      role: mode,
    },
    remote: {
      label: String(body.remoteLabel || 'Peer').trim() || 'Peer',
      address: String(body.host || '').trim(),
      role: mode === 'server' ? 'client' : 'server',
    },
    link: String(body.link || '').trim(),
    direction,
    directionText: iperfDirectionText({ mode, direction, protocol: body.protocol }),
    peerCommand,
    protocol: String(body.protocol || 'tcp').toLowerCase(),
    port: Number(body.port) || 5201,
  };
}

function iperfDirectionText({ mode, direction, protocol }) {
  const local = mode === 'server' ? 'this machine (server)' : 'this machine (client)';
  const peer = mode === 'server' ? 'the peer (client)' : 'the peer (server)';
  if (direction === 'bidir') return `Both directions at once: ${local} ↔ ${peer}.`;
  if (direction === 'reverse') return `Peer → this machine: ${peer} sends, ${local} receives.`;
  if (mode === 'server') return `Peer → this machine: ${peer} sends, ${local} receives.`;
  if (protocol === 'udp') return `This machine → peer: ${local} sends UDP, ${peer} measures loss and jitter.`;
  return `This machine → peer: ${local} sends, ${peer} receives.`;
}

function iperfReportMetadata(body, executable, args) {
  return {
    title: body.title ? String(body.title) : '',
    command: buildCommandText(executable, args),
    path: iperfDataPath(body),
  };
}

// ═══════════════════════════════════════════════════════════════════════════
// AI Assistant — tool detection, context assembly, Claude Code invocation
// ═══════════════════════════════════════════════════════════════════════════

let _aiToolCache = null;
let _aiToolCacheTs = 0;
function invalidateAiToolStatusCache() {
  _aiToolCache = null;
  _aiToolCacheTs = 0;
}

function execSyncText(command, timeout = 5000) {
  return cp.execSync(command, {
    encoding: 'utf8',
    timeout,
    stdio: ['ignore', 'pipe', 'pipe'],
  }).trim();
}

function getAiToolStatus({ force = false } = {}) {
  const now = Date.now();
  if (!force && _aiToolCache && now - _aiToolCacheTs < 30000) return _aiToolCache;

  const tools = [];
  // Detect Claude Code
  try {
    const ver = execSyncText('claude --version');
    let auth = null;
    try {
      auth = JSON.parse(execSyncText('claude auth status'));
    } catch (authError) {
      auth = { loggedIn: false, error: authError.message };
    }
    const loggedIn = auth && auth.loggedIn === true;
    tools.push({
      name: 'claude',
      version: ver,
      ready: loggedIn,
      error: loggedIn ? null : (auth?.error || 'Claude Code is installed but not logged in. Run /login in Claude Code.'),
      auth,
    });
  } catch (e) {
    tools.push({ name: 'claude', version: '', ready: false, error: e.message });
  }
  // Detect Codex
  try {
    const ver = execSyncText('codex --version');
    tools.push({ name: 'codex', version: ver, ready: true, error: null });
  } catch (e) {
    tools.push({ name: 'codex', version: '', ready: false, error: e.message });
  }
  // Detect Copilot
  try {
    execSyncText('copilot --version');
    tools.push({ name: 'copilot', version: 'installed', ready: true, error: null });
  } catch (e) {
    tools.push({ name: 'copilot', version: '', ready: false, error: e.message });
  }

  const available = tools.filter(t => t.ready).map(t => t.name);
  _aiToolCache = { available, default: available[0] || 'claude', tools };
  _aiToolCacheTs = now;
  return _aiToolCache;
}

async function handleAiAsk(req, res, repoRoot, resourcesPath, userDataPath, sessions) {
  let body;
  try {
    body = await readJsonBody(req);
  } catch {
    sendJson(res, 400, { error: 'Invalid JSON body' });
    return;
  }

  const question = String(body.question || '').trim();
  if (!question) {
    sendJson(res, 400, { error: 'question is required' });
    return;
  }

  const emit = beginSse(res);

  try {
    // 1. Collect hwinfo
    emit('status', { phase: 'collecting', message: 'Collecting hardware info…' });
    let hwinfoMarkdown = '';
    if (body.includeHwinfo !== false) {
      try {
        hwinfoMarkdown = await runCli(repoRoot, resourcesPath, ['hwinfo', '--format', 'markdown']);
      } catch { /* hwinfo is best-effort */ }
    }

    // 2. Get session info
    emit('status', { phase: 'assembling', message: 'Assembling context…' });
    const sessionId = String(body.sessionId || '');
    const session = sessionId ? sessions.get(sessionId) : null;
    const logText = session ? session.logText : '';
    const sessionMeta = session ? publicSession(session) : {};

    // 3. Build prompt
    const prompt = buildAiPrompt({
      question,
      hwinfoMarkdown,
      sessionMeta,
      sessionLogText: body.includeLog !== false ? logText : '',
      logLines: body.logLines || 200,
      workspacePaths: body.workspacePaths || [],
      extraContext: body.extraContext || '',
      previousHistory: Array.isArray(body.previousHistory) ? body.previousHistory : [],
    });

    const tool = String(body.tool || 'claude');

    if (tool === 'ollama') {
      const settings = readProfile(userDataPath).settings;
      const model = String(settings.localModelName || '').trim();
      if (!model) {
        throw new HttpError(400, 'OLLAMA_MODEL_NOT_SELECTED', 'Select a downloaded local model in Settings first.');
      }
      emit('status', { phase: 'asking', message: `Asking local model ${model}…` });
      emit('result', await invokeOllama(prompt, settings, model));
    } else {
      // External CLI providers receive the prompt through a short-lived file or stdin.
      const promptFile = path.join(userDataPath, `ai_prompt_${Date.now()}.md`);
      fs.writeFileSync(promptFile, prompt, 'utf8');
      emit('status', { phase: 'asking', message: tool === 'claude' ? 'Asking Claude Code…' : `Asking ${tool}…` });
      if (tool === 'claude') {
        const result = await invokeClaudeCode(promptFile, userDataPath, (chunk) => {
          emit('answer_chunk', { text: chunk });
        });
        emit('result', result);
      } else {
        const result = await invokeToolCli(tool, promptFile, userDataPath, (chunk) => {
          emit('answer_chunk', { text: chunk });
        });
        emit('result', result);
      }
    }

    emit('done', { elapsed: 0 });
  } catch (err) {
    emit('error', { message: err.message });
    emit('done', { error: err.message });
  } finally {
    res.end();
  }
}

function buildAiPrompt(opts) {
  const lines = [
    '## Role',
    'You are an embedded Linux debugging assistant. The user is debugging a module via a serial terminal. You have access to the local SDK source code.',
    '',
  ];

  if (opts.hwinfoMarkdown) {
    lines.push(opts.hwinfoMarkdown);
    lines.push('');
  }

  if (opts.sessionMeta && opts.sessionMeta.port) {
    const m = opts.sessionMeta;
    lines.push('### Active Serial Session');
    lines.push(`- Port: ${m.port} @ ${m.baudrate || '?'} ${m.bytesize || 8}${m.parity || 'N'}${m.stopbits || 1}`);
    lines.push(`- Type: ${m.type || 'serial'}  State: ${m.state || 'unknown'}`);
    if (m.module) lines.push(`- Module: ${m.module}`);
    if (m.firmware) lines.push(`- Firmware: ${m.firmware}`);
    lines.push('');
  }

  if (opts.workspacePaths && opts.workspacePaths.length) {
    lines.push('### Workspace / SDK Paths');
    opts.workspacePaths.forEach(p => lines.push(`- ${p}`));
    lines.push('');
  }

  if (opts.sessionLogText) {
    const logLines = opts.sessionLogText.split(/\r?\n/);
    const tail = logLines.slice(-(opts.logLines || 200));
    lines.push(`### Recent Terminal Output (last ${tail.length} lines)`);
    lines.push('```text');
    lines.push(tail.join('\n').slice(-80000)); // 80K char cap
    lines.push('```');
    lines.push('');
  }

  if (opts.previousHistory && opts.previousHistory.length) {
    lines.push('### Conversation History');
    opts.previousHistory.slice(-10).forEach((h, i) => {
      lines.push(`**Q${i + 1}:** ${h.question}`);
      lines.push(`**A${i + 1}:** ${(h.answer || '').slice(0, 200)}`);
      lines.push('');
    });
  }

  if (opts.extraContext) {
    lines.push('### Additional Context');
    lines.push(opts.extraContext);
    lines.push('');
  }

  lines.push('## User Question');
  lines.push(opts.question);
  lines.push('');

  lines.push('## Response Format');
  lines.push('Return a single JSON object with these fields (no markdown fences, no extra commentary):');
  lines.push('```json');
  lines.push('{');
  lines.push('  "answer": "Your analysis and answer in Markdown",');
  lines.push('  "commands": [');
  lines.push('    {"cmd": "shell command", "desc": "what it does", "risk": "safe|caution|dangerous"}');
  lines.push('  ],');
  lines.push('  "codeRefs": [');
  lines.push('    {"file": "relative/path", "line": 42, "snippet": "relevant code"}');
  lines.push('  ],');
  lines.push('  "notes": "Additional caveats or follow-up suggestions"');
  lines.push('}');
  lines.push('```');
  lines.push('');
  lines.push('Risk levels: "safe" = read-only, "caution" = may write config, "dangerous" = destructive (rm, reboot, flash, fw_setenv).');

  return lines.join('\n');
}

function invokeClaudeCode(promptFile, userDataPath, onChunk) {
  return new Promise((resolve, reject) => {
    let promptText = '';
    try {
      promptText = fs.readFileSync(promptFile, 'utf8');
    } catch (error) {
      resolve({ answer: `Claude Code prompt read failed: ${error.message}`, commands: [], codeRefs: [], notes: '' });
      return;
    }
    const child = cp.spawn('claude', [
      '-p',
      '--input-format', 'text',
      '--output-format', 'json',
    ], {
      cwd: userDataPath,
      env: { ...process.env, NO_COLOR: '1' },
      timeout: 60000,
      stdio: ['pipe', 'pipe', 'pipe'],
    });

    let stdout = '';
    let stderr = '';

    child.stdout.on('data', (chunk) => {
      const text = chunk.toString('utf8');
      stdout += text;
      if (typeof onChunk === 'function') onChunk(text);
    });

    child.stderr.on('data', (chunk) => {
      stderr += chunk.toString('utf8');
    });

    child.on('error', (err) => {
      resolve({ answer: `Claude Code error: ${err.message}`, commands: [], codeRefs: [], notes: '' });
    });

    child.stdin.end(promptText);

    child.on('exit', (code) => {
      // Clean up prompt file
      try { fs.unlinkSync(promptFile); } catch { /* ignore */ }

      const loginRequired = aiLoginRequiredMessage([stdout, stderr].filter(Boolean).join('\n'));
      if (loginRequired) {
        invalidateAiToolStatusCache();
        resolve(aiLoginRequiredResponse('Claude Code', loginRequired));
        return;
      }

      if (code !== 0 && !stdout.trim()) {
        resolve({
          answer: `Claude Code exited with code ${code}. ${stderr || 'No output.'}\n\nTry: which claude && claude --version`,
          commands: [],
          codeRefs: [],
          notes: '',
        });
        return;
      }
      resolve(parseAiResponse(stdout));
    });
  });
}

function aiLoginRequiredMessage(text) {
  const message = stripAnsi(String(text || '')).trim();
  if (!message) {
    return '';
  }
  if (/not logged in|please run\s+\/login|authentication\s+(?:required|failed)|login required/i.test(message)) {
    return message;
  }
  return '';
}

function aiLoginRequiredResponse(toolLabel, rawMessage) {
  return {
    answer: [
      `${toolLabel} 还没有完成登录，所以这次无法调用本地 AI。`,
      '',
      '请在一个普通终端里启动对应的 AI CLI，并按提示执行 `/login` 完成认证；登录成功后回到 probeX Assistant 重新提问即可。',
      '',
      `原始提示：${rawMessage}`,
    ].join('\n'),
    commands: [],
    codeRefs: [],
    notes: '这不是 probeX 串口会话问题，而是本机 AI CLI 的账号状态。',
  };
}

function invokeToolCli(tool, promptFile, userDataPath, onChunk) {
  return new Promise((resolve) => {
    const child = cp.spawn(tool, ['-p', 'Analyze the context and respond.', '--input-file', promptFile], {
      cwd: userDataPath,
      env: { ...process.env, NO_COLOR: '1' },
      timeout: 60000,
      stdio: ['pipe', 'pipe', 'pipe'],
    });

    let stdout = '';
    let stderr = '';

    child.stdout.on('data', (chunk) => {
      const text = chunk.toString('utf8');
      stdout += text;
      if (typeof onChunk === 'function') onChunk(text);
    });

    child.stderr.on('data', (chunk) => {
      stderr += chunk.toString('utf8');
    });

    child.on('error', (error) => {
      resolve({ answer: `${tool} failed to start: ${error.message}`, commands: [], codeRefs: [], notes: '' });
    });

    child.on('exit', () => {
      try { fs.unlinkSync(promptFile); } catch { /* ignore */ }
      const loginRequired = aiLoginRequiredMessage([stdout, stderr].filter(Boolean).join('\n'));
      if (loginRequired) {
        invalidateAiToolStatusCache();
        resolve(aiLoginRequiredResponse(tool, loginRequired));
        return;
      }
      resolve(parseAiResponse(stdout));
    });
  });
}

function normalizeOllamaBaseUrl(value, fallback = DEFAULT_OLLAMA_BASE_URL) {
  try {
    const parsed = new URL(String(value || fallback).trim());
    const hostname = parsed.hostname.toLowerCase().replace(/^\[|\]$/g, '');
    const loopback = hostname === 'localhost' || hostname === '::1' || /^127\./.test(hostname);
    if (parsed.protocol !== 'http:' || !loopback || parsed.username || parsed.password
        || (parsed.pathname !== '/' && parsed.pathname !== '') || parsed.search || parsed.hash) {
      return fallback;
    }
    return parsed.origin;
  } catch {
    return fallback;
  }
}

function getOllamaBaseUrl(settings = {}) {
  const baseUrl = normalizeOllamaBaseUrl(settings.localModelBaseUrl, '');
  if (!baseUrl) {
    throw new HttpError(400, 'OLLAMA_ENDPOINT_INVALID', 'Ollama endpoint must be a loopback HTTP URL.');
  }
  return baseUrl;
}

function sanitizeOllamaModelName(value) {
  const name = String(value || '').trim();
  return /^[A-Za-z0-9][A-Za-z0-9._:/-]{0,199}$/.test(name) ? name : '';
}

function validateOllamaModelName(value) {
  const name = sanitizeOllamaModelName(value);
  if (!name) {
    throw new HttpError(400, 'INVALID_MODEL_NAME', 'Provide a valid Ollama model name, such as qwen2.5:7b.');
  }
  return name;
}

async function getOllamaStatus(settings = {}) {
  const endpoint = normalizeOllamaBaseUrl(settings.localModelBaseUrl);
  try {
    const response = await fetch(`${endpoint}/api/tags`, { signal: AbortSignal.timeout(1200) });
    if (!response.ok) {
      return { endpoint, connected: false, models: [], version: '', availabilityError: `Ollama returned ${response.status}.` };
    }
    const payload = await response.json();
    let version = '';
    try {
      const versionResponse = await fetch(`${endpoint}/api/version`, { signal: AbortSignal.timeout(800) });
      if (versionResponse.ok) version = String((await versionResponse.json()).version || '');
    } catch { /* version is optional */ }
    return {
      endpoint,
      connected: true,
      models: (Array.isArray(payload.models) ? payload.models : []).map((model) => ({
        name: String(model.name || model.model || ''),
        size: Number(model.size) || 0,
        modifiedAt: String(model.modified_at || ''),
      })).filter((model) => model.name),
      version,
      availabilityError: null,
    };
  } catch (error) {
    return {
      endpoint,
      connected: false,
      models: [],
      version: '',
      availabilityError: `Cannot reach Ollama at ${endpoint}: ${error.message}`,
    };
  }
}

async function invokeOllama(prompt, settings, model) {
  const baseUrl = getOllamaBaseUrl(settings);
  const response = await fetch(`${baseUrl}/api/chat`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      model,
      messages: [{ role: 'user', content: prompt }],
      format: 'json',
      stream: false,
      options: { temperature: 0.2 },
    }),
    signal: AbortSignal.timeout(180000),
  });
  if (!response.ok) {
    throw new Error(`Ollama returned ${response.status}: ${(await response.text()).slice(0, 2000)}`);
  }
  const payload = await response.json();
  const content = payload.message && typeof payload.message.content === 'string'
    ? payload.message.content
    : '';
  if (!content) throw new Error('Ollama returned an empty response.');
  return parseAiResponse(content);
}

async function handleOllamaPull(req, res, userDataPath) {
  let body;
  try {
    body = await readJsonBody(req);
  } catch (error) {
    sendJson(res, 400, errorPayload('INVALID_REQUEST', error.message));
    return;
  }

  let name;
  let baseUrl;
  try {
    name = validateOllamaModelName(body.name);
    baseUrl = getOllamaBaseUrl(readProfile(userDataPath).settings);
  } catch (error) {
    sendJson(res, error.status || 400, errorPayload(error.code || 'INVALID_REQUEST', error.message));
    return;
  }

  const emit = beginSse(res);
  const controller = new AbortController();
  const abortOnDisconnect = () => {
    if (!res.writableEnded) controller.abort();
  };
  res.on('close', abortOnDisconnect);
  try {
    const response = await fetch(`${baseUrl}/api/pull`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ name, stream: true }),
      signal: controller.signal,
    });
    if (!response.ok) {
      throw new Error(`Ollama returned ${response.status}: ${(await response.text()).slice(0, 2000)}`);
    }

    let buffer = '';
    for await (const chunk of response.body) {
      buffer += Buffer.from(chunk).toString('utf8');
      const lines = buffer.split(/\r?\n/);
      buffer = lines.pop() || '';
      for (const line of lines) {
        if (!line.trim()) continue;
        const progress = JSON.parse(line);
        if (progress.error) throw new Error(String(progress.error));
        emit('progress', progress);
      }
    }
    if (buffer.trim()) {
      const progress = JSON.parse(buffer);
      if (progress.error) throw new Error(String(progress.error));
      emit('progress', progress);
    }
    emit('done', { ok: true, name });
  } catch (error) {
    if (!controller.signal.aborted) emit('error', { message: error.message });
    emit('done', { ok: false, name });
  } finally {
    res.off('close', abortOnDisconnect);
    if (!res.writableEnded && !res.destroyed) res.end();
  }
}

function parseAiResponse(raw) {
  // Try direct JSON parse
  try {
    const parsed = JSON.parse(raw);
    if (parsed && typeof parsed === 'object' && typeof parsed.result === 'string' && parsed.answer === undefined) {
      return parseAiResponse(parsed.result);
    }
    return normalizeAiResponse(parsed);
  } catch { /* continue */ }

  // Try to extract JSON block
  const jsonMatch = raw.match(/\{[\s\S]*\}/);
  if (jsonMatch) {
    try {
      const parsed = JSON.parse(jsonMatch[0]);
      return normalizeAiResponse(parsed);
    } catch { /* continue */ }
  }

  // Fallback: treat everything as answer
  return { answer: raw, commands: [], codeRefs: [], notes: '' };
}

function normalizeAiResponse(parsed) {
  return {
    answer: String(parsed.answer || ''),
    commands: (Array.isArray(parsed.commands) ? parsed.commands : []).map(c => ({
      cmd: String(c.cmd || ''),
      desc: String(c.desc || ''),
      risk: ['safe', 'caution', 'dangerous'].includes(c.risk) ? c.risk : 'caution',
    })),
    codeRefs: (Array.isArray(parsed.codeRefs) ? parsed.codeRefs : []).map(r => ({
      file: String(r.file || ''),
      line: Number(r.line) || 0,
      snippet: String(r.snippet || ''),
    })),
    notes: String(parsed.notes || ''),
  };
}

// Returns the stdin write's flush verdict so bulk writers can pause on
// backpressure. Every write in the frame must run — a short-circuiting `&&`
// would emit a truncated frame.
function writeBridgePayload(session, payload) {
  if (!session.child || session.child.killed || !session.child.stdin.writable) {
    throw new Error(`Session ${session.sessionId} is not writable`);
  }
  const stdin = session.child.stdin;
  const prefix = stdin.write(Buffer.from('\x1dPROBEX_WRITE ', 'utf8'));
  const body = stdin.write(Buffer.from(payload).toString('base64'));
  const suffix = stdin.write(Buffer.from('\n', 'utf8'));
  return prefix && body && suffix;
}

// ── Agent (AI-driven) session access ─────────────────────────────────────
//
// The agent never owns the port. It reaches the device only through these
// helpers, which sit on top of the same `writeBridgePayload` the human's
// send-text uses. That is what keeps the two comparable: an AI-issued `top` and
// a hand-typed `top` travel an identical path to the wire.

// Bytes already flowing to the UI are also handed to any in-process consumer,
// so a capture can observe a live session rather than opening the port a second
// time -- which the device node would refuse anyway.
function notifySessionTaps(session, chunk) {
  if (!session._taps || session._taps.size === 0) {
    return;
  }
  for (const tap of session._taps) {
    try {
      tap(chunk);
    } catch {
      // A consumer that throws must not take down the bridge reader.
    }
  }
}

// Serialize writes per session. `writeBridgePayload` emits a three-write frame
// with no guard of its own, so two concurrent writers (an agent alongside a
// send-file) would interleave frames on the same pipe.
function withSessionWrite(session, fn) {
  const previous = session._writeChain || Promise.resolve();
  // Run regardless of how the previous holder settled: one failed write must
  // not wedge the queue for every later one.
  const next = previous.catch(() => {}).then(fn);
  session._writeChain = next.then(() => {}, () => {});
  return next;
}

// Commands that can brick or reboot the module. The authorization toggle covers
// routine debugging, not flashing -- these stay behind an explicit approval even
// when the agent is authorized.
const AGENT_DANGEROUS_COMMANDS = [
  {
    patternId: 'flash',
    regex: /\bmtd\s+write\b|\bfw_setenv\b|\bflash_erase\b|\bsysupgrade\b|\bubiattach\b|\bmtdblock/i,
    hint: '写入 flash / 修改引导环境变量',
  },
  {
    patternId: 'reboot',
    regex: /\breboot\b|\bpoweroff\b|\bhalt\b|\bshutdown\b|\breset\b/i,
    hint: '重启或断电',
  },
  {
    patternId: 'destructive',
    regex: /\brm\s+-[a-z]*[rf]|\bmkfs\b|\bdd\s+if=|\bformat\b/i,
    hint: '不可逆的文件系统操作',
  },
];

function classifyAgentCommand(text) {
  const command = String(text || '');
  return AGENT_DANGEROUS_COMMANDS.find((entry) => entry.regex.test(command)) || null;
}

// Collect the device's reply until it goes quiet, until the deadline, or until
// the byte cap. Shared by `agent-exec` (which writes first) and `agent-capture`
// (which must not).
function openSessionCollector(session, options) {
  const chunks = [];
  const startedAt = new Date();
  let bytes = 0;
  let done = false;
  let quietTimer = null;
  let hardTimer = null;
  let resolve = null;
  let tap = null;
  // A rolling tail, not a growing buffer: a match only ever needs the recent
  // bytes, and keeping a window rather than the last chunk means a pattern that
  // straddles a chunk boundary is still seen. Compiled once -- a capture can
  // see thousands of chunks. Callers validate the pattern first, so a bad one
  // is a 400 rather than an exception swallowed by the session's tap dispatch.
  let textTail = '';
  const untilRegex = options.untilPattern ? new RegExp(options.untilPattern) : null;

  const promise = new Promise((r) => { resolve = r; });

  const finish = (stoppedBy) => {
    if (done) {
      return;
    }
    done = true;
    clearTimeout(quietTimer);
    clearTimeout(hardTimer);
    session._taps.delete(tap);
    // The window is reported, not inferred: a routed capture lands in the same
    // provenance store as a locally-collected one, and a caller that guesses
    // the duration would file a 30-second wait as a 0-second one.
    resolve({ buffer: Buffer.concat(chunks), bytes, stoppedBy, startedAt, endedAt: new Date() });
  };

  tap = (chunk) => {
    chunks.push(chunk);
    bytes += chunk.length;
    if (bytes >= options.maxBytes) {
      finish('max_bytes');
      return;
    }
    if (untilRegex) {
      textTail = (textTail + chunk.toString('utf8')).slice(-65536);
      if (untilRegex.test(textTail)) {
        finish('until_pattern');
        return;
      }
    }
    // Silence is a stop condition only when the caller asked for one. A device
    // that is still booting says nothing for seconds at a time, and a window
    // closed by that silence reports "quiet" -- which reads as "the module
    // answered with nothing" rather than "we stopped listening".
    if (options.quietMs > 0 && !options.untilPattern) {
      clearTimeout(quietTimer);
      quietTimer = setTimeout(() => finish('quiet'), options.quietMs);
    }
  };

  if (!session._taps) {
    session._taps = new Set();
  }
  session._taps.add(tap);

  hardTimer = setTimeout(() => finish('timeout'), options.durationMs);
  // Armed as well as re-armed: a reply may never arrive at all, and a caller who
  // asked to be released after a short silence should not have to wait out the
  // full deadline just because the first chunk never came.
  if (options.quietMs > 0 && !options.untilPattern) {
    quietTimer = setTimeout(() => finish('quiet'), options.quietMs);
  }

  return {
    promise,
    release: (stoppedBy) => finish(stoppedBy),
  };
}

function agentClampInt(value, min, max, fallback) {
  const number = Number(value);
  if (!Number.isFinite(number)) {
    return fallback;
  }
  return Math.min(max, Math.max(min, Math.round(number)));
}

// Dangerous commands are held here until the user answers in the UI. The timeout
// denies rather than allows: a prompt nobody saw must never become a write to
// the device.
const AGENT_APPROVAL_TIMEOUT_MS = 120000;

// One line per way a prompt can end without an answer. They are not
// interchangeable: "the human said no" asks the agent to change course, while
// "the task was stopped" means there is nobody left to ask and retrying is
// pointless.
const DENIAL_HINTS = {
  user_denied: '未获批准，命令没有发送到设备。',
  timeout: '等待确认超时，命令没有发送到设备。',
  stopped_by_user: '任务已被手动停止，这条命令没有发送到设备。',
  agent_stopped: '任务已经结束，这条命令没有发送到设备。',
  agent_ended: '任务已经结束，这条命令没有发送到设备。',
  budget: '任务已到预算上限，这条命令没有发送到设备。',
  wall_clock: '任务已到时间预算，这条命令没有发送到设备。',
  tool_calls: '任务已到工具调用预算，这条命令没有发送到设备。',
  attachment_detached: '外部接入已断开，这条命令没有发送到设备。',
  attachment_expired: '外部接入已过期，这条命令没有发送到设备。',
  server_stopped: 'probeX 服务已关闭，这条命令没有发送到设备。',
  spawn_failed: 'AI 任务没能启动，这条命令没有发送到设备。',
};

function requestAgentApproval({ approvals, sockets, agentId, session, command, risk }) {
  const requestId = `cfm_${Date.now().toString(36)}_${crypto.randomBytes(3).toString('hex')}`;

  return new Promise((resolve) => {
    // The single exit, and it stays callable after the map entry is gone: the
    // flag lives here rather than on the entry, so a teardown that has already
    // deleted the entry still answers the caller instead of leaving it waiting
    // for a decision nobody can make any more.
    let settled = false;
    const settle = (allowed, reason) => {
      if (settled) {
        return null;
      }
      settled = true;
      clearTimeout(timer);
      approvals.delete(requestId);
      resolve({ allowed, reason });
      return { allowed, reason };
    };

    const timer = setTimeout(() => settle(false, 'timeout'), AGENT_APPROVAL_TIMEOUT_MS);
    approvals.set(requestId, {
      timer,
      agentId,
      sessionId: session.sessionId,
      allow: () => settle(true, 'allowed'),
      // The reason travels with the denial so the caller can say *why* the
      // command did not go out. Reporting "a human refused" for a prompt that
      // ended because the task was stopped would be a false account of what
      // happened on the wire.
      deny: (reason = 'user_denied') => settle(false, reason),
      settled: () => settled,
    });

    broadcast(sockets, {
      type: 'agent.confirm_request',
      requestId,
      agentId,
      sessionId: session.sessionId,
      command,
      risk: risk.patternId,
      hint: risk.hint,
      expiresInMs: AGENT_APPROVAL_TIMEOUT_MS,
    });
  });
}

// Write a command into the live session and collect the device's reply. This is
// the primitive the agent needs and `send-text` deliberately is not: a
// fire-and-forget write returns nothing to reason about, so the agent could not
// chain a second command off the first result.
async function agentExec({ session, body, sockets, approvals }) {
  const text = String(body.text || '');
  const agentId = String(body.agentId || '');
  // A hex payload is sent exactly as given, with no line ending appended -- it
  // is already the bytes, the same way the human's `send-hex` works.
  const hexPayload = body.hex ? parseHexPayload(String(body.hex)) : null;
  if (!text && !hexPayload) {
    throw new Error('text or hex is required');
  }

  const displayCommand = hexPayload
    ? `[hex] ${hexPayload.toString('hex').replace(/(..)/g, '$1 ').trim()}`
    : text;

  // The gate reads the bytes, not the argument that carried them: `reboot` sent
  // as hex is the same command on the wire, and a check that only looked at
  // `text` would wave it through.
  const risk = classifyAgentCommand(
    hexPayload ? `${text}\n${hexPayload.toString('latin1')}` : text,
  );
  let deniedBy = null;
  if (risk) {
    const verdict = await requestAgentApproval({
      approvals,
      sockets,
      agentId,
      session,
      command: displayCommand,
      risk,
    });
    if (!verdict.allowed) {
      deniedBy = verdict.reason;
      broadcast(sockets, {
        type: 'agent.command_denied',
        agentId,
        sessionId: session.sessionId,
        command: displayCommand,
        risk: risk.patternId,
        reason: deniedBy,
      });
      return {
        ok: false,
        denied: true,
        // Why, not just that: a refusal a human made and a run that ended first
        // read identically to a caller that only sees `denied`, and the agent
        // would go on believing the operator is available to approve a retry.
        denied_by: deniedBy,
        risk: risk.patternId,
        text: displayCommand,
        hint: `${risk.hint}：${DENIAL_HINTS[deniedBy] || DENIAL_HINTS.user_denied}`,
      };
    }
  }

  const payload = hexPayload || encodeTextPayload(text, String(body.lineEnding || 'crlf'));
  // A caller that asked for no response gets its write back as soon as the bytes
  // are out. Opening a collector anyway would hold the request for the whole
  // window and hand back an empty reply that looks like a module that ignored
  // the command -- for a `read_response=false` send, "no reply" is the expected
  // outcome, not a finding.
  const readResponse = body.readResponse !== false;
  const collector = readResponse
    ? openSessionCollector(session, {
      // No quiet stop by default. A reply that takes longer than the window is
      // common -- a module rebooting, an AT command that waits for the network --
      // and closing early returns an empty response that reads exactly like a
      // module that ignored the command. The deadline is the honest limit; a
      // caller that really wants an early return can still ask for one.
      quietMs: agentClampInt(body.quietMs, 0, 10000, 0),
      // Same 2 s fallback as the MCP `serial_send` (`DEFAULT_RESPONSE_TIMEOUT_S`),
      // so a routed command and a standalone one wait for the same length of time
      // when nobody says otherwise.
      durationMs: agentClampInt(body.responseTimeoutMs, 100, 60000, 2000),
      maxBytes: agentClampInt(body.maxBytes, 256, 4 * 1024 * 1024, 262144),
    })
    : null;

  // Announced before the write, not after: the point of the AGENT origin tag is
  // that the human sees the command as it goes out, matching the feel of
  // watching someone type.
  broadcast(sockets, {
    type: 'agent.command',
    agentId,
    sessionId: session.sessionId,
    command: displayCommand,
    origin: 'agent',
    risk: risk ? risk.patternId : null,
  });

  let written = 0;
  try {
    written = await withSessionWrite(session, () => {
      writeBridgePayload(session, payload);
      return payload.length;
    });
  } catch (error) {
    if (collector) {
      collector.release('write_failed');
      await collector.promise;
    }
    const message = error instanceof Error ? error.message : String(error);
    broadcast(sockets, {
      type: 'agent.command_failed',
      agentId,
      sessionId: session.sessionId,
      command: displayCommand,
      message,
    });
    // Answered rather than thrown: a caller that gets a 500 cannot tell a
    // rejected write from a broken app, and would have to guess whether the
    // command reached the device.
    return {
      ok: false,
      port: session.port || null,
      baudrate: session.baudrate || null,
      written_bytes: 0,
      stopped_by: 'write_failed',
      error: message,
      state: session.state,
      risk: risk ? risk.patternId : null,
    };
  }

  if (!collector) {
    return {
      ok: true,
      port: session.port || null,
      baudrate: session.baudrate || null,
      written_bytes: written,
      response: '',
      response_bytes: 0,
      elapsed_ms: 0,
      // Named for what it is: nothing was listened for, so the caller is not
      // told the device stayed silent.
      stopped_by: 'not_requested',
      state: session.state,
      risk: risk ? risk.patternId : null,
    };
  }

  const collected = await collector.promise;

  const response = collected.buffer.toString('utf8');
  return {
    ok: true,
    // Reported from the session, not echoed from the request: a routed caller
    // asks for a port, but the session decides which port it actually is, and
    // the payload must say what happened rather than what was asked for.
    port: session.port || null,
    baudrate: session.baudrate || null,
    written_bytes: written,
    response,
    response_bytes: collected.bytes,
    // The window is reported as well as the answer, because "nothing came back"
    // and "we listened for one second" are different findings and the caller
    // cannot tell them apart from the response alone.
    elapsed_ms: collected.endedAt.getTime() - collected.startedAt.getTime(),
    stopped_by: collected.stoppedBy,
    started_at: collected.startedAt.toISOString(),
    ended_at: collected.endedAt.toISOString(),
    state: session.state,
    risk: risk ? risk.patternId : null,
  };
}

// Observe-only: `serial_capture` must not disturb the session it is reading.
async function agentCapture({ session, body }) {
  const untilPattern = body.untilPattern ? String(body.untilPattern) : null;
  if (untilPattern) {
    try {
      new RegExp(untilPattern);
    } catch (error) {
      throw new HttpError(400, 'INVALID_UNTIL_PATTERN', `untilPattern is not a valid regular expression: ${error.message}`);
    }
  }
  const collector = openSessionCollector(session, {
    // Silence is what a device does while it boots, so a capture is bounded by
    // the deadline. See `agentExec` for why the quiet stop is opt-in now.
    quietMs: agentClampInt(body.quietMs, 0, 10000, 0),
    durationMs: agentClampInt(Number(body.durationS) * 1000, 100, 600000, 5000),
    maxBytes: agentClampInt(body.maxBytes, 256, 8 * 1024 * 1024, 1024 * 1024),
    untilPattern,
  });

  const collected = await collector.promise;

  return {
    ok: true,
    raw_base64: collected.buffer.toString('base64'),
    response_bytes: collected.bytes,
    elapsed_ms: collected.endedAt.getTime() - collected.startedAt.getTime(),
    stopped_by: collected.stoppedBy,
    started_at: collected.startedAt.toISOString(),
    ended_at: collected.endedAt.toISOString(),
    // The session state after the window, so a caller can tell "the module went
    // quiet" from "the link died and that is why the bytes stopped". Without
    // it, a truncated capture and a complete one look identical.
    state: session.state,
  };
}

// What the session is, plus a tail of what has already come off the wire.
//
// This is the orientation call for an attached agent: an external agent that
// starts with `serial_capture` has to wait for the device to speak, and one
// that opens the port itself would steal it from probeX. Reading the app's own
// accumulated log answers "what is this session and what did I miss?" without
// touching the port.
function agentSessionInfo(session, body) {
  const logText = String(session.logText || '');
  const logBytes = Buffer.byteLength(logText, 'utf8');
  const wantedBytes = agentClampInt(
    body.tailBytes,
    256,
    MCP_ATTACHMENT_TAIL_MAX_BYTES,
    MCP_ATTACHMENT_TAIL_DEFAULT_BYTES,
  );
  const wantedLines = Number.isFinite(Number(body.tailLines)) && Number(body.tailLines) > 0
    ? agentClampInt(body.tailLines, 1, MCP_ATTACHMENT_TAIL_MAX_LINES, 0)
    : 0;

  let tail = logText;
  let truncatedByBytes = false;
  if (logBytes > wantedBytes) {
    // Slice on bytes but decode as UTF-8; a leading replacement character means
    // the cut landed inside a multi-byte sequence, so drop just that character.
    const sliced = Buffer.from(logText, 'utf8').subarray(logBytes - wantedBytes).toString('utf8');
    tail = sliced.startsWith('�') ? sliced.slice(1) : sliced;
    truncatedByBytes = true;
  }

  let truncatedByLines = false;
  if (wantedLines > 0) {
    // Split after each newline so line endings stay attached to their line.
    const lines = tail.split(/(?<=\n)/);
    if (lines.length > wantedLines) {
      tail = lines.slice(-wantedLines).join('');
      truncatedByLines = true;
    }
  }

  return {
    ok: true,
    session_id: session.sessionId,
    type: session.type,
    state: session.state,
    port: session.port || null,
    baudrate: session.baudrate || null,
    bytesize: session.bytesize ?? null,
    parity: session.parity ?? null,
    stopbits: session.stopbits ?? null,
    flow_control: session.flowControl ?? null,
    started_at: session.startedAt || null,
    last_error: session.lastError || '',
    module_hint: session.moduleHint || '',
    log_bytes: logBytes,
    tail,
    tail_bytes: Buffer.byteLength(tail, 'utf8'),
    tail_lines: tail ? tail.split(/\r\n|\r|\n/).length : 0,
    truncated: truncatedByBytes || truncatedByLines,
  };
}

// ── Agent task lifecycle ─────────────────────────────────────────────────

const AGENT_DEFAULT_MAX_TURNS = 24;
const AGENT_DEFAULT_WALL_MS = 300000;

// A pending approval must not outlive the run that asked for it. Answered late,
// it would still be posted to `agent-exec` -- and the command would land on a
// session the human believes the agent has already handed back. Settling it as
// a denial (rather than dropping the entry) also lets the waiting MCP call
// return, instead of burning the rest of its budget on a request nobody will
// ever answer. The card on screen is closed too, so the UI never offers a button
// whose only possible outcome is "already expired".
//
// `agentId` is the owner, not necessarily an in-app task: an external
// attachment names itself in `--agent-id`, so its approvals carry the attachId
// and are released here when the attachment goes away.
function releaseAgentApprovals({ approvals, sockets, agentId, sessionId, reason = 'agent_ended' }) {
  if (!approvals) {
    return;
  }
  for (const [requestId, entry] of [...approvals.entries()]) {
    if (entry.agentId !== agentId || entry.settled()) {
      continue;
    }
    entry.deny(reason);
    if (sockets) {
      broadcast(sockets, {
        type: 'agent.confirm_closed',
        agentId,
        sessionId: entry.sessionId || sessionId,
        requestId,
        reason,
      });
    }
  }
}

function stopAgent(agent) {
  // Settled here rather than only on `exit`: the child takes a moment to die,
  // and a card left up in that gap is a card whose answer reaches a port this
  // task is already letting go of.
  releaseAgentApprovals({
    approvals: agent.approvals,
    sockets: agent._sockets,
    agentId: agent.agentId,
    sessionId: agent.sessionId,
    reason: agent._stoppedByUser ? 'stopped_by_user' : (agent._budgetExceeded || 'budget'),
  });
  if (agent._budgetTimer) {
    clearTimeout(agent._budgetTimer);
    agent._budgetTimer = null;
  }
  if (agent.child && !agent.child.killed) {
    agent.child.kill();
  }
}

function truncateForUi(content, limit = 4000) {
  const text = typeof content === 'string'
    ? content
    : Array.isArray(content)
      ? content.map((block) => (typeof block === 'string' ? block : block?.text || '')).join('\n')
      : '';
  return text.length > limit ? `${text.slice(0, limit)}\n… (共 ${text.length} 字符，已截断)` : text;
}

function buildAgentPrompt({ question, session, maxTurns, wallMs }) {
  const lines = [];
  lines.push('你是 probeX 的模块调试助手，正在通过 MCP 工具驱动一个**已经打开**的串口会话。');
  lines.push('');
  lines.push('## 工作方式');
  lines.push('');
  lines.push('- 串口已由 probeX 打开并持有。**不要尝试自己打开串口**，也不要用 MCP 的 `serial_list_ports` 去找端口。');
  lines.push('- 直接调用 MCP 工具（`serial_send` / `serial_capture` / `log_grep` / `log_slice` / `skill_search` 等）来操作设备。');
  lines.push('- `serial_send` 会等设备回显并把结果返回给你，所以你可以根据上一条命令的输出决定下一条 —— 这正是排查问题的方式。');
  lines.push('- 人正在实时看着你发出的每一条命令。直接发命令即可，不需要用文字复述一遍你要发什么。');
  lines.push('- 需要重启、刷写固件这类破坏性命令时，系统会弹出人工确认；人可能拒绝。被拒绝时换一条安全的路径，**不要反复重试同一条命令**。');
  lines.push('');
  lines.push('## 当前会话');
  lines.push('');
  lines.push(`- 端口：${session.port || 'unknown'}`);
  lines.push(`- 波特率：${session.baudrate || 'unknown'}`);
  lines.push(`- 帧格式：${session.bytesize || 8}${session.parity || 'N'}${session.stopbits || 1}`);
  lines.push(`- 状态：${session.state || 'unknown'}`);
  if (session.moduleHint) {
    lines.push(`- 模组：${session.moduleHint}`);
  }
  lines.push('');
  lines.push('## 本次任务预算');
  lines.push('');
  lines.push(`- 最多 ${maxTurns} 轮对话，最多 ${Math.round(wallMs / 1000)} 秒。到点会被强制结束并把会话交还给用户。`);
  lines.push('- 因此请把排查收敛在预算内：优先用最少的关键命令拿到结论，而不是穷举。');
  lines.push('');
  lines.push('## 用户请求');
  lines.push('');
  lines.push(question);
  lines.push('');
  lines.push('完成后用中文简要说明你做了什么、看到了什么、结论是什么。');

  return lines.join('\n');
}

// `--output-format stream-json` is newline-delimited, but stdout chunks do not
// respect line boundaries, so a partial tail is carried between reads.
function consumeAgentStream(agent, chunk, onEvent) {
  agent._streamBuffer = (agent._streamBuffer || '') + chunk.toString('utf8');
  const lines = agent._streamBuffer.split('\n');
  agent._streamBuffer = lines.pop() || '';

  for (const line of lines) {
    const trimmed = line.trim();
    if (!trimmed) {
      continue;
    }
    try {
      onEvent(JSON.parse(trimmed));
    } catch {
      // A non-JSON line here is almost always a CLI warning on the wrong
      // stream. Surface it rather than silently dropping it.
      onEvent({ type: 'unparsed', text: trimmed });
    }
  }
}

function mapAgentStreamEvent(agent, event, sockets) {
  const base = { agentId: agent.agentId, sessionId: agent.sessionId };

  if (event.type === 'system' && event.subtype === 'init') {
    // A misconfigured MCP entry is skipped by the CLI without failing the run,
    // which would otherwise present as an agent that simply refuses to use its
    // tools. Surface it so the UI can say why.
    broadcast(sockets, {
      ...base,
      type: 'agent.ready',
      model: event.model,
      toolCount: (event.tools || []).length,
      mcpServers: event.mcp_servers || [],
      mcpServerErrors: event.mcp_server_errors || null,
    });
    return;
  }

  // Token-by-token text. The whole message also arrives in a later `assistant`
  // event, so this is an addition, not a replacement: the deltas are what make
  // the agent look like it is thinking rather than frozen for thirty seconds
  // while a tool runs. Only text deltas are forwarded -- tool-argument deltas
  // are already announced as a complete call and would double up.
  //
  // The block boundaries are forwarded too. They are the only signal that a
  // piece of streamed text has finished when no `assistant` event accompanies
  // it: the CLI drops a whitespace-only block from `assistant`, and a run that
  // is stopped mid-sentence never reaches one at all. Without an end event the
  // UI would be left with a bubble that keeps blinking forever.
  if (event.type === 'stream_event') {
    const inner = event.event || {};
    if (inner.type === 'content_block_start') {
      if (agent._textBlockOpen) {
        agent._textBlockOpen = false;
        broadcast(sockets, { ...base, type: 'agent.delta_end', index: agent._textBlockIndex });
      }
      if (inner.content_block?.type === 'text') {
        agent._textBlockOpen = true;
        agent._textBlockIndex = inner.index;
        broadcast(sockets, { ...base, type: 'agent.delta_start', index: inner.index });
      }
      return;
    }
    if (inner.type === 'content_block_stop' || inner.type === 'message_stop' || inner.type === 'message_delta') {
      if (agent._textBlockOpen) {
        agent._textBlockOpen = false;
        broadcast(sockets, { ...base, type: 'agent.delta_end', index: agent._textBlockIndex });
      }
      return;
    }
    if (inner.type === 'content_block_delta' && inner.delta?.type === 'text_delta' && inner.delta.text) {
      broadcast(sockets, { ...base, type: 'agent.delta', text: inner.delta.text, index: inner.index });
    }
    return;
  }

  if (event.type === 'assistant') {
    for (const block of event.message?.content || []) {
      if (block.type === 'text' && block.text && block.text.trim()) {
        broadcast(sockets, { ...base, type: 'agent.message', text: block.text });
      } else if (block.type === 'tool_use') {
        agent.toolCalls.push({ id: block.id, tool: block.name, input: block.input });
        if (agent.toolCalls.length > agent.maxToolCalls) {
          agent._budgetExceeded = 'tool_calls';
          stopAgent(agent);
        }
        broadcast(sockets, {
          ...base,
          type: 'agent.tool_call',
          toolUseId: block.id,
          tool: block.name,
          input: block.input,
        });
      }
    }
    return;
  }

  if (event.type === 'user') {
    for (const block of event.message?.content || []) {
      if (block.type === 'tool_result') {
        // The tool's name is carried along so the UI can decide what to show:
        // a capture's bytes belong in the trace only in summary, while a
        // failure needs the whole message.
        const call = agent.toolCalls.find((entry) => entry.id === block.tool_use_id);
        broadcast(sockets, {
          ...base,
          type: 'agent.tool_result',
          toolUseId: block.tool_use_id,
          tool: call ? call.tool : null,
          // Success arrives as `null` (or absent), not `false` -- only an
          // explicit true is a failure.
          isError: block.is_error === true || block.isError === true,
          content: truncateForUi(block.content),
        });
      }
    }
    return;
  }

  if (event.type === 'result') {
    agent.result = event;
    broadcast(sockets, {
      ...base,
      type: 'agent.result',
      subtype: event.subtype,
      isError: event.is_error === true,
      numTurns: event.num_turns,
      text: String(event.result || ''),
      durationMs: event.duration_ms,
      costUsd: event.total_cost_usd,
    });
    return;
  }

  if (event.type === 'unparsed') {
    broadcast(sockets, { ...base, type: 'agent.stderr', message: event.text });
  }
}

// One routed MCP server entry, shared by the in-app agent and external
// attachments. Keeping a single builder matters: a flag added for one path but
// not the other is exactly how the two drift apart.
function buildRoutedMcpServer({ repoRoot, resourcesPath, session, sessions = [session], agentId, endpoint, token }) {
  const invocation = cliCommand(repoRoot, resourcesPath);
  const args = [
    ...invocation.prefixArgs,
    'mcp',
    '--session-endpoint', endpoint,
    '--session-id', session.sessionId,
    '--agent-id', agentId,
    // The port and baud rate travel too, so the MCP side can refuse a
    // request aimed somewhere else instead of writing to the session
    // anyway and reporting the port the caller asked for.
    ...(session.port ? ['--session-port', String(session.port)] : []),
    ...(session.baudrate ? ['--session-baud', String(session.baudrate)] : []),
  ];
  const command = wrapMcpCommand(invocation, args);

  const cliEnv = buildCliEnv(repoRoot, cliExtraPythonPaths(invocation));
  const env = {
    // The token goes through the environment rather than argv: argv is
    // world-readable via `ps` on a shared machine.
    PROBEX_SESSION_TOKEN: token,
    PROBEX_SESSION_TARGETS: JSON.stringify(sessions.map((target) => ({
      session_id: target.sessionId,
      port: target.port || '',
      baudrate: target.baudrate || null,
    }))),
    PYTHONUNBUFFERED: '1',
    PYTHONUTF8: '1',
    PYTHONIOENCODING: 'utf-8',
  };
  // An external MCP client may replace the environment rather than merge it.
  // Without PYTHONPATH the server cannot import `src` from an arbitrary cwd;
  // without PATH a bare `python3` no longer resolves. The Windows entries keep
  // the interpreter itself loadable when its environment was replaced.
  if (cliEnv.PYTHONPATH) {
    env.PYTHONPATH = cliEnv.PYTHONPATH;
  }
  for (const key of ['PATH', 'HOME', 'USERPROFILE', 'SYSTEMROOT', 'COMSPEC', 'TMPDIR', 'TEMP', 'TMP']) {
    if (cliEnv[key]) {
      env[key] = cliEnv[key];
    }
  }

  return {
    type: 'stdio',
    command: command.command,
    args: command.args,
    env,
    // Without this the tool schemas are deferred behind a tool-search call,
    // which costs a turn out of the budget before any real work starts.
    alwaysLoad: true,
  };
}

// A `.cmd` shim cannot be spawned directly on Windows, the same reason
// cliCommand marks it `shell: true`. Expressing that as cmd.exe here keeps the
// MCP config spawnable by clients that do not take a `shell` option.
function wrapMcpCommand(invocation, args) {
  if (commandNeedsShell(invocation.command)) {
    return {
      command: process.env.ComSpec || 'cmd.exe',
      args: ['/d', '/s', '/c', invocation.command, ...args],
    };
  }
  return { command: invocation.command, args };
}

function buildRoutedMcpConfig(options) {
  const targets = Array.isArray(options.sessions) ? options.sessions : [options.session];
  const session = targets.find((target) => target.sessionId === options.currentSessionId) || targets[0];
  return {
    mcpServers: {
      probex: buildRoutedMcpServer({ ...options, session, sessions: targets }),
    },
  };
}

function writeRoutedMcpConfig({ userDataPath, fileStem, ...options }) {
  const dir = path.join(userDataPath, MCP_ATTACHMENT_DIR);
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const configPath = path.join(dir, `${fileStem}.json`);
  const config = buildRoutedMcpConfig(options);
  // 0600: the file carries a token that authorizes writes to real hardware.
  fs.writeFileSync(configPath, `${JSON.stringify(config, null, 2)}\n`, { encoding: 'utf8', mode: 0o600 });
  return { configPath, config };
}

function writeAgentMcpConfig({ repoRoot, resourcesPath, userDataPath, agentId, session, endpoint, token }) {
  const { configPath } = writeRoutedMcpConfig({
    repoRoot,
    resourcesPath,
    userDataPath,
    fileStem: `agent_mcp_${agentId}`,
    agentId,
    session,
    endpoint,
    token,
  });
  return configPath;
}

// `--restricted` makes the CLI ignore the user, project and local settings
// files it would otherwise merge -- which is exactly what an agent holding a
// live serial port should do, but it also drops the `env` block those files
// carry, and on an installation that authenticates through a router that block
// *is* the credentials. So the values are handed over explicitly, and only the
// ones that configure the client: `permissions` and `hooks` are settings too,
// and re-applying them would hand back the authority `--restricted` just took
// away.
const AGENT_SETTINGS_ENV_PREFIXES = ['ANTHROPIC_', 'CLAUDE_CODE_'];
const AGENT_SETTINGS_ENV_EXACT = new Set(['API_TIMEOUT_MS']);

function readClaudeSettingsEnv() {
  const configDir = process.env.CLAUDE_CONFIG_DIR || path.join(os.homedir(), '.claude');
  const merged = {};
  // `settings.local.json` overrides `settings.json`, the same order the CLI
  // itself merges them in.
  for (const name of ['settings.json', 'settings.local.json']) {
    let parsed;
    try {
      parsed = JSON.parse(fs.readFileSync(path.join(configDir, name), 'utf8'));
    } catch {
      // A missing file is the normal case on a machine that logs in through
      // `~/.claude/.credentials.json`; a malformed one is the user's to fix in
      // a terminal. Neither is a reason to refuse to launch the agent.
      continue;
    }
    const env = parsed && typeof parsed.env === 'object' ? parsed.env : null;
    if (!env) {
      continue;
    }
    for (const [key, value] of Object.entries(env)) {
      if (typeof value !== 'string' && typeof value !== 'number') {
        continue;
      }
      const allowed = AGENT_SETTINGS_ENV_EXACT.has(key)
        || AGENT_SETTINGS_ENV_PREFIXES.some((prefix) => key.startsWith(prefix));
      if (allowed) {
        merged[key] = String(value);
      }
    }
  }
  return merged;
}

function startAgentTask({ repoRoot, resourcesPath, userDataPath, sessions, sockets, agents, agentAttachments, approvals, endpoint, token, body }) {
  const sessionId = String(body.sessionId || '');
  const session = getSessionOrThrow(sessions, sessionId);

  if (session.type !== 'serial') {
    throw new HttpError(400, 'AGENT_UNSUPPORTED_SESSION', `Agent mode currently drives serial sessions only (session is "${session.type}")`);
  }
  if (session.state !== 'connected') {
    throw new HttpError(409, 'SESSION_NOT_CONNECTED', `Session ${sessionId} is not connected (state: ${session.state})`);
  }
  for (const other of agents.values()) {
    if (other.sessionId === sessionId) {
      throw new HttpError(409, 'SESSION_BUSY', `Another agent task (${other.agentId}) already holds this session`);
    }
  }
  for (const attachment of agentAttachments.values()) {
    // A read-only attachment can observe alongside the in-app agent; a write
    // attachment cannot, because both would be writing to the same UART and
    // the UI would attribute the bytes to the wrong holder.
    if ((attachment.sessionIds || [attachment.sessionId]).includes(sessionId) && attachment.mode === 'write') {
      throw new HttpError(409, 'SESSION_BUSY', `External attachment ${attachment.attachId} has write access to this session; detach it first`);
    }
  }

  const question = String(body.question || '').trim();
  if (!question) {
    throw new HttpError(400, 'INVALID_REQUEST', 'question is required');
  }

  const maxTurns = agentClampInt(body.maxTurns, 1, 100, AGENT_DEFAULT_MAX_TURNS);
  const wallMs = agentClampInt(body.wallMs, 10000, 3600000, AGENT_DEFAULT_WALL_MS);
  const agentId = `agt_${Date.now().toString(36)}_${crypto.randomBytes(3).toString('hex')}`;

  const configPath = writeAgentMcpConfig({
    repoRoot,
    resourcesPath,
    userDataPath,
    agentId,
    session,
    endpoint,
    token,
  });

  const prompt = buildAgentPrompt({ question, session, maxTurns, wallMs });

  const args = [
    '-p', prompt,
    '--mcp-config', configPath,
    // The project's own .mcp.json is loaded under -p by default; ours must be
    // the only server the agent sees.
    '--strict-mcp-config',
    // Removes the built-in command/code tools, so the agent has no route to the
    // device except the audited MCP tools. MCP servers survive this flag -- they
    // are only dropped by --strict-mcp-config, which we are already passing.
    '--restricted',
    // Without this every MCP tool call is denied: under -p there is no
    // permission host, so nothing can grant them. Verified against 2.1.278.
    '--allowedTools', 'mcp__probex__*',
    '--output-format', 'stream-json',
    '--verbose',
    '--include-partial-messages',
    '--max-turns', String(maxTurns),
  ];

  const child = cp.spawn(process.env.PROBEX_AGENT_CLI_PATH || 'claude', args, {
    cwd: repoRoot,
    // The settings env goes on top of the inherited one: it is the more
    // specific configuration, and it is what the user's own `claude` session
    // sees. Only the allowlisted keys from `readClaudeSettingsEnv` make it in.
    env: { ...process.env, ...readClaudeSettingsEnv(), NO_COLOR: '1' },
    stdio: ['pipe', 'pipe', 'pipe'],
  });

  const agent = {
    agentId,
    sessionId,
    child,
    approvals,
    _sockets: sockets,
    startedAt: Date.now(),
    wallMs,
    toolCalls: [],
    maxToolCalls: maxTurns * 4,
    result: null,
    configPath,
    _streamBuffer: '',
    _stderr: '',
    _budgetExceeded: null,
  };
  agents.set(agentId, agent);

  // The prompt travels in argv, so stdin has nothing to deliver. Left open, the
  // CLI waits three seconds for input and prints a warning that then reads like
  // a launch failure in the UI; closing it says "no prompt here" plainly.
  child.stdin.end();

  const cleanup = () => {
    fs.promises.unlink(configPath).catch(() => {});
  };

  child.stdout.on('data', (chunk) => {
    consumeAgentStream(agent, chunk, (event) => mapAgentStreamEvent(agent, event, sockets));
  });

  child.stderr.on('data', (chunk) => {
    agent._stderr = truncateForUi(`${agent._stderr || ''}${chunk.toString('utf8')}`, 8000);
    broadcast(sockets, {
      type: 'agent.stderr',
      agentId,
      sessionId,
      message: truncateForUi(chunk.toString('utf8'), 2000),
    });
  });

  child.on('error', (error) => {
    cleanup();
    agents.delete(agentId);
    releaseAgentApprovals({ approvals, sockets, agentId, sessionId, reason: 'spawn_failed' });
    broadcast(sockets, {
      type: 'agent.ended',
      agentId,
      sessionId,
      reason: 'spawn_failed',
      message: `无法启动 claude CLI：${error.message}。请确认 \`claude --version\` 可用。`,
      toolCalls: agent.toolCalls,
    });
  });

  child.on('exit', (code) => {
    cleanup();
    agents.delete(agentId);
    // The child is gone, so nothing is waiting for an approval any more. A
    // prompt left on screen would still be answerable, and the answer would
    // reach a session this task no longer holds.
    releaseAgentApprovals({ approvals, sockets, agentId, sessionId, reason: 'agent_ended' });
    if (agent._budgetTimer) {
      clearTimeout(agent._budgetTimer);
      agent._budgetTimer = null;
    }
    // The run's own verdict counts, not just its exit code: the CLI reports a
    // failed conversation in the final `result` event and still exits 0, so
    // trusting the code alone would file a broken run as a finished one.
    const reportedFailure = agent.result?.is_error === true;
    const loginRequired = aiLoginRequiredMessage([
      agent._stderr || '',
      agent.result?.result || '',
    ].filter(Boolean).join('\n'));
    if (loginRequired) {
      invalidateAiToolStatusCache();
    }
    broadcast(sockets, {
      type: 'agent.ended',
      agentId,
      sessionId,
      reason: agent._stoppedByUser
        ? 'stopped_by_user'
        : (agent._budgetExceeded ? 'budget' : (code === 0 && !reportedFailure ? 'completed' : 'failed')),
      code,
      message: agent._stoppedByUser
        ? '已手动停止，会话交还给你。'
        : (agent._budgetExceeded
          ? (agent._budgetExceeded === 'tool_calls' ? '工具调用次数超出预算，已强制停止。' : '超出时间预算，已强制停止。')
          : (loginRequired
            ? `Claude Code 未登录，本地 AI agent 无法启动。请在普通终端运行 claude 并按提示执行 /login，登录成功后回到 probeX 重新执行。原始提示：${loginRequired}`
            : (reportedFailure ? 'AI 任务以失败结束，会话已交还。请查看上方输出。' : ''))),
      elapsedMs: Date.now() - agent.startedAt,
      toolCalls: agent.toolCalls,
      summary: String(agent.result?.result || ''),
      // Carried from the CLI's own `result` event rather than counted here: the
      // hand-over card is the run's receipt, and a number this side guessed
      // would not match what `claude` itself reports for the same run.
      turns: Number(agent.result?.num_turns) || null,
      costUsd: typeof agent.result?.total_cost_usd === 'number' ? agent.result.total_cost_usd : null,
    });
  });

  // Wall-clock budget. `--max-turns` bounds the conversation, but nothing bounds
  // a single tool call that never returns, so the deadline is enforced here.
  agent._budgetTimer = setTimeout(() => {
    agent._budgetExceeded = 'wall_clock';
    stopAgent(agent);
  }, wallMs);

  broadcast(sockets, {
    type: 'agent.started',
    agentId,
    sessionId,
    question,
    maxTurns,
    wallMs,
  });

  return agent;
}



// Stream a local file to a live serial session in chunks, reporting progress
// through `options.emit`. Resolves with the byte count; rejects if the bridge
// dies mid-transfer. `options.isCancelled` is polled per chunk.
function streamFileToSession(session, filePath, options = {}) {
  const emit = typeof options.emit === 'function' ? options.emit : function () {};
  const isCancelled = typeof options.isCancelled === 'function' ? options.isCancelled : function () { return false; };
  const total = fs.statSync(filePath).size;
  emit('start', { path: filePath, total });

  return new Promise(function (resolve, reject) {
    const stream = fs.createReadStream(filePath, { highWaterMark: SERIAL_FILE_CHUNK_SIZE });
    const child = session.child;
    const stdin = child && child.stdin;
    let sent = 0;
    let settled = false;

    function onBridgeClosed() {
      finish(new Error('Serial connection closed during transfer.'));
    }

    function cleanup() {
      stream.destroy();
      if (!stdin) { return; }
      stdin.removeListener('error', onBridgeClosed);
      stdin.removeListener('close', onBridgeClosed);
      if (child) {
        child.removeListener('exit', onBridgeClosed);
        child.removeListener('close', onBridgeClosed);
      }
    }

    function finish(error, cancelled) {
      if (settled) { return; }
      settled = true;
      cleanup();
      if (cancelled) {
        resolve({ cancelled: true, sent, total });
        return;
      }
      if (error) {
        reject(error);
        return;
      }
      resolve({ cancelled: false, sent, total });
    }

    if (!stdin || !stdin.writable) {
      finish(new Error(`Session ${session.sessionId} is not writable`));
      return;
    }

    stdin.once('error', onBridgeClosed);
    stdin.once('close', onBridgeClosed);
    if (child) {
      child.once('exit', onBridgeClosed);
      child.once('close', onBridgeClosed);
    }

    stream.on('data', function (chunk) {
      if (settled) { return; }
      if (isCancelled()) {
        finish(null, true);
        return;
      }
      if (!stdin.writable) {
        onBridgeClosed();
        return;
      }
      let flushed;
      try {
        flushed = writeBridgePayload(session, chunk);
      } catch (error) {
        finish(error);
        return;
      }
      sent += chunk.length;
      emit('progress', { sent, total });
      if (!flushed) {
        stream.pause();
        stdin.once('drain', function () {
          if (!settled) { stream.resume(); }
        });
      }
    });
    stream.on('end', function () { finish(); });
    stream.on('error', function (error) { finish(error); });
  });
}

// The CLI prints `[cyan]Sending[/cyan] 1024/4096 bytes (25%)` per progress tick.
const TRANSFER_PROGRESS_RE = /(\d+)\s*\/\s*(\d+)\s+bytes\s*\(\s*(\d+)%\s*\)/;

function parseTransferProgressLine(line) {
  const match = String(line || '').match(TRANSFER_PROGRESS_RE);
  if (!match) { return null; }
  return { sent: Number(match[1]), total: Number(match[2]), percent: Number(match[3]) };
}

function transferFileArgs(body) {
  const args = [
    'transfer-file',
    requiredString(body.port, 'port'),
    path.resolve(requiredString(body.path, 'path')),
    '--baud',
    String(body.baudrate || 115200),
    '--protocol',
    String(body.protocol || 'raw'),
  ];
  addOption(args, '--bytesize', body.bytesize);
  addOption(args, '--parity', body.parity);
  addOption(args, '--stopbits', body.stopbits);
  addOption(args, '--timeout', body.timeout);
  addOption(args, '--chunk-size', body.chunkSize);
  addOption(args, '--inter-chunk-delay', body.interChunkDelay);
  addOption(args, '--packet-size', body.packetSize);
  addOption(args, '--handshake-timeout', body.handshakeTimeout);
  addOption(args, '--retry-limit', body.retryLimit);
  addBooleanFlag(args, body.xonxoff, '--xonxoff');
  addBooleanFlag(args, body.rtscts, '--rtscts');
  addBooleanFlag(args, body.dsrdtr, '--dsrdtr');
  addModemFlag(args, body.dtr, '--dtr', '--no-dtr');
  addModemFlag(args, body.rts, '--rts', '--no-rts');
  if (body.resetInput === false) { args.push('--keep-input'); }
  return args;
}

function stopSession(session) {
  if (session._fileTransferTimer) {
    clearInterval(session._fileTransferTimer);
    session._fileTransferTimer = null;
  }
  if (session.child && session.child.usesPty && typeof session.child.kill === 'function') {
    session.child.kill();
  } else if (session.child && !session.child.killed) {
    session.child.kill();
  }
  if (session.type === 'ssh') {
    cleanupSshAskpass(session);
    cleanupSshControl(session);
  }
}

function publicSession(session) {
  const base = {
    sessionId: session.sessionId,
    type: session.type,
    state: session.state,
    port: session.port,
    baudrate: session.baudrate,
    bytesize: session.bytesize,
    parity: session.parity,
    stopbits: session.stopbits,
    lineEnding: session.lineEnding,
    flowControl: session.flowControl,
    startedAt: session.startedAt,
    lastError: session.lastError || '',
  };
  if (session.type === 'ssh') {
    base.host = session.host;
    base.sshPort = session.sshPort;
    base.username = session.username;
    base.command = session.command;
    base.fileTransferReady = session.fileTransferReady;
  }
  if (session.type === 'telnet') {
    base.host = session.host;
    base.sshPort = session.telnetPort;
    base.username = session.username;
    base.command = session.command;
  }
  return base;
}

function listenWithFallback(server, preferredPort, setActivePort) {
  return new Promise((resolve, reject) => {
    const preferredIsExplicit = Boolean(process.env.PROBEX_APP_PORT);

    const tryListen = (port, allowFallback) => {
      const onError = (error) => {
        server.off('listening', onListening);
        if (allowFallback && error && error.code === 'EADDRINUSE') {
          tryListen(0, false);
          return;
        }
        reject(error);
      };
      const onListening = () => {
        server.off('error', onError);
        const address = server.address();
        if (address && typeof address === 'object') {
          setActivePort(address.port);
        }
        resolve();
      };
      server.once('error', onError);
      server.once('listening', onListening);
      server.listen(port, '127.0.0.1');
    };

    tryListen(preferredPort, !preferredIsExplicit);
  });
}

function serverAddressPort(state) {
  const address = state.res.socket?.server?.address?.();
  return address && typeof address === 'object' ? address.port : DEFAULT_PORT;
}

function profilePath(userDataPath) {
  return path.join(userDataPath, PROFILE_FILE);
}

function readProfile(userDataPath) {
  try {
    const raw = fs.readFileSync(profilePath(userDataPath), 'utf8');
    return sanitizeProfile(JSON.parse(raw));
  } catch {
    return defaultProfile();
  }
}

function writeProfile(userDataPath, profile) {
  fs.writeFileSync(profilePath(userDataPath), JSON.stringify(sanitizeProfile(profile), null, 2), 'utf8');
}

function defaultProfile() {
  return {
    serial: {
      port: '',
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
      recentPorts: [],
    },
    exports: {
      logDir: '',
    },
    settings: {
      theme: 'default',
      rawInputEnabled: true,
      autoOpenAtPanel: true,
      atPanelVisible: false,
      highlightRulesCollapsed: true,
      scrollback: DEFAULT_WEBVIEW_SCROLLBACK,
      fontSize: DEFAULT_WEBVIEW_FONT_SIZE,
      trackWindowSize: DEFAULT_TRACK_WINDOW_SIZE,
      terminalMarkersVisible: true,
      logMonitorKeywords: [],
      trackReportDir: '',
      explorerDragStageMb: DEFAULT_EXPLORER_DRAG_STAGE_MB,
      localModelBaseUrl: DEFAULT_OLLAMA_BASE_URL,
      localModelName: '',
      useOllamaByDefault: false,
      // The dock starts closed: it is a debugging surface, and opening the app
      // onto a terminal squeezed by a panel the user never asked for reads as a
      // layout bug. Opening it once is remembered from then on.
      analysisPanelOpen: false,
      analysisPanelHeight: DEFAULT_ANALYSIS_DOCK_HEIGHT,
      autoReplyEnabled: false,
      autoReplyRules: [],
    },
    editor: {
      default: '',
      customPath: '',
      fallbackChain: DEFAULT_FALLBACK_CHAIN.slice(),
      lastUsed: [],
      available: {},
      detectedAt: 0,
    },
    quickCommands: [],
  };
}

function sanitizeProfile(value) {
  const defaults = defaultProfile();
  const serial = value && typeof value.serial === 'object' ? value.serial : {};
  const exportsProfile = value && typeof value.exports === 'object' ? value.exports : {};
  const settingsProfile = value && typeof value.settings === 'object' ? value.settings : {};
  const quickCommands = Array.isArray(value?.quickCommands)
    ? value.quickCommands.map((item) => {
        if (item && typeof item === 'object') {
          return {
            id: String(item.id || ''),
            name: String(item.name || ''),
            category: ['at', 'linux', 'custom'].includes(item.category) ? item.category : 'custom',
            command: String(item.command || ''),
            description: String(item.description || ''),
            tags: Array.isArray(item.tags) ? item.tags.map((t) => String(t).trim()).filter(Boolean).slice(0, 10) : [],
            favorite: item.favorite === true,
            lastUsed: item.lastUsed || null,
          };
        }
        return String((item || '').toString()).trim();
      }).filter(Boolean)
    : defaults.quickCommands;
  return {
    serial: {
      port: String(serial.port || defaults.serial.port),
      baudrate: sanitizeNumber(serial.baudrate, defaults.serial.baudrate),
      bytesize: [5, 6, 7, 8].includes(Number(serial.bytesize)) ? Number(serial.bytesize) : defaults.serial.bytesize,
      parity: ['N', 'E', 'O', 'M', 'S'].includes(String(serial.parity || '').toUpperCase()) ? String(serial.parity).toUpperCase() : defaults.serial.parity,
      stopbits: [1, 1.5, 2].includes(Number(serial.stopbits)) ? Number(serial.stopbits) : defaults.serial.stopbits,
      lineEnding: ['none', 'lf', 'cr', 'crlf'].includes(String(serial.lineEnding)) ? String(serial.lineEnding) : defaults.serial.lineEnding,
      dtr: serial.dtr === true,
      rts: serial.rts === true,
      xonxoff: serial.xonxoff === true,
      rtscts: serial.rtscts === true,
      dsrdtr: serial.dsrdtr === true,
      autoReconnect: serial.autoReconnect !== false,
      reconnectDelayMs: sanitizeBoundedNumber(serial.reconnectDelayMs, defaults.serial.reconnectDelayMs, 250, 60000),
      reconnectMaxAttempts: sanitizeBoundedNumber(serial.reconnectMaxAttempts, defaults.serial.reconnectMaxAttempts, 1, 30),
      recentPorts: Array.isArray(serial.recentPorts)
        ? serial.recentPorts.map((item) => String(item).trim()).filter(Boolean).slice(0, 12)
        : [],
    },
    exports: {
      logDir: String(exportsProfile.logDir || '').trim(),
    },
    settings: {
      theme: ['default', 'red', 'orange', 'yellow', 'green', 'blue', 'indigo', 'violet'].includes(settingsProfile.theme)
        ? settingsProfile.theme : 'default',
      rawInputEnabled: settingsProfile.rawInputEnabled !== false,
      autoOpenAtPanel: settingsProfile.autoOpenAtPanel !== false,
      atPanelVisible: settingsProfile.atPanelVisible === true,
      // Legacy: the sidebar is an accordion now, so the renderer no longer reads
      // or writes this, and a profile that still carries it sanitizes to an
      // empty list either way. Kept so an old profile round-trips without the
      // key changing shape under a build that predates the accordion.
      sidebarCollapsedBlocks: Array.isArray(settingsProfile.sidebarCollapsedBlocks)
        ? settingsProfile.sidebarCollapsedBlocks.filter(Boolean) : [],
      highlightRulesCollapsed: settingsProfile.highlightRulesCollapsed !== false,
      sessionOrder: Array.isArray(settingsProfile.sessionOrder)
        ? settingsProfile.sessionOrder.filter(Boolean) : [],
      ...(Array.isArray(settingsProfile.highlightRules)
        ? { highlightRules: sanitizeHighlightRules(settingsProfile.highlightRules) } : {}),
      scrollback: clampScrollback(settingsProfile.scrollback),
      fontSize: clampWebviewFontSize(settingsProfile.fontSize),
      trackWindowSize: clampTrackWindowSize(settingsProfile.trackWindowSize),
      terminalMarkersVisible: settingsProfile.terminalMarkersVisible !== false,
      logMonitorKeywords: normalizeStrings(settingsProfile.logMonitorKeywords),
      trackReportDir: String(settingsProfile.trackReportDir || '').trim(),
      explorerDragStageMb: clampExplorerDragStageMb(settingsProfile.explorerDragStageMb),
      localModelBaseUrl: normalizeOllamaBaseUrl(settingsProfile.localModelBaseUrl),
      localModelName: sanitizeOllamaModelName(settingsProfile.localModelName),
      useOllamaByDefault: settingsProfile.useOllamaByDefault === true,
      analysisPanelOpen: settingsProfile.analysisPanelOpen === true,
      analysisPanelHeight: clampAnalysisDockHeight(settingsProfile.analysisPanelHeight),
      autoReplyEnabled: settingsProfile.autoReplyEnabled === true,
      autoReplyRules: sanitizeAutoReplyRules(settingsProfile.autoReplyRules),
    },
    editor: sanitizeEditor(value?.editor),
    quickCommands,
  };
}

function sanitizeEditor(value) {
  const defaults = defaultProfile().editor;
  const editor = value && typeof value === 'object' ? value : {};
  const available = editor.available && typeof editor.available === 'object' ? editor.available : {};
  const knownNames = new Set(EDITORS);
  const availableMap = {};
  for (const [name, resolved] of Object.entries(available)) {
    if (knownNames.has(name) && typeof resolved === 'string' && resolved.trim()) {
      availableMap[name] = resolved.trim();
    }
  }
  return {
    default: typeof editor.default === 'string' ? editor.default.trim() : defaults.default,
    customPath: typeof editor.customPath === 'string' ? editor.customPath.trim() : defaults.customPath,
    fallbackChain: Array.isArray(editor.fallbackChain) && editor.fallbackChain.length
      ? editor.fallbackChain.map((item) => String(item).trim()).filter(Boolean).slice(0, 8)
      : defaults.fallbackChain,
    lastUsed: Array.isArray(editor.lastUsed)
      ? editor.lastUsed.map((item) => String(item).trim()).filter(Boolean).slice(0, 3)
      : defaults.lastUsed,
    available: availableMap,
    detectedAt: sanitizeNumber(editor.detectedAt, defaults.detectedAt),
  };
}

// Maps this app's profile fields onto the VS Code extension's `probex.*`
// setting names, so an exported bundle is meaningful in both frontends.
const CONFIG_BUNDLE_SETTING_MAP = [
  ['defaultBaudrate', 'serial', 'baudrate'],
  ['defaultBytesize', 'serial', 'bytesize'],
  ['defaultParity', 'serial', 'parity'],
  ['defaultStopbits', 'serial', 'stopbits'],
  ['defaultLineEnding', 'serial', 'lineEnding'],
  ['defaultXonxoff', 'serial', 'xonxoff'],
  ['defaultRtscts', 'serial', 'rtscts'],
  ['defaultDsrdtr', 'serial', 'dsrdtr'],
  ['defaultDtr', 'serial', 'dtr'],
  ['defaultRts', 'serial', 'rts'],
  ['webviewScrollback', 'settings', 'scrollback'],
  ['webviewFontSize', 'settings', 'fontSize'],
  ['trackWindowSize', 'settings', 'trackWindowSize'],
  ['trackReportDir', 'settings', 'trackReportDir'],
];

function exportConfigBundle(profile) {
  const settings = {};
  for (const [key, section, field] of CONFIG_BUNDLE_SETTING_MAP) {
    const value = profile[section] ? profile[section][field] : undefined;
    if (value !== undefined && value !== null) { settings[key] = value; }
  }
  return {
    kind: 'probex-config',
    version: 1,
    exportedAt: new Date().toISOString(),
    quickCommands: (profile.quickCommands || [])
      .filter(function (cmd) { return cmd && typeof cmd === 'object'; })
      .map(function (cmd) {
        return { name: cmd.name || '', command: cmd.command || '', group: cmd.category || 'custom' };
      }),
    webviewHighlightRules: profile.settings?.highlightRules || [],
    settings,
    // Authoritative block for a lossless desktop-to-desktop round trip; the
    // extension ignores unknown keys.
    desktop: {
      serial: profile.serial,
      exports: profile.exports,
      settings: profile.settings,
    },
  };
}

function expandHomeDir(value) {
  const dir = String(value || '').trim();
  if (dir === '~') { return os.homedir(); }
  if (dir.startsWith('~/') || dir.startsWith('~\\')) {
    return path.join(os.homedir(), dir.slice(2));
  }
  return dir;
}

// Resolves the tracker report path. The directory supports `~`, absolute paths
// and paths relative to the project root, matching the extension's
// `trackReportDir`. The filename is reduced to its basename so a report can
// never escape the configured directory.
function resolveTrackerReportPath(reportDir, filename) {
  const expanded = expandHomeDir(reportDir);
  const dir = path.isAbsolute(expanded)
    ? expanded
    : path.resolve(path.resolve(__dirname, '..', '..'), expanded);
  const safeName = path.basename(String(filename || '').trim()) || `monitor-report-${Date.now()}.md`;
  return path.join(dir, safeName);
}

function writeConfigBackup(userDataPath, profile) {
  const backupDir = path.join(userDataPath, 'backups');
  fs.mkdirSync(backupDir, { recursive: true });
  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  const backupPath = path.join(backupDir, `pre-import-${stamp}.json`);
  fs.writeFileSync(backupPath, JSON.stringify(profile, null, 2), 'utf8');
  return backupPath;
}

// Applies a config bundle onto the current profile. The desktop block wins when
// present (lossless); otherwise the extension-style `settings` keys are mapped
// in. Transient state (recent ports, usage counters) is never imported.
function applyConfigBundle(current, bundle) {
  const summary = { quickCommands: 0, highlightRules: 0, settings: [] };
  const next = {
    ...current,
    serial: { ...current.serial },
    exports: { ...current.exports },
    settings: { ...current.settings },
  };

  const desktop = bundle.desktop && typeof bundle.desktop === 'object' ? bundle.desktop : null;
  if (desktop) {
    if (desktop.serial && typeof desktop.serial === 'object') {
      next.serial = { ...next.serial, ...desktop.serial, recentPorts: current.serial.recentPorts };
    }
    if (desktop.exports && typeof desktop.exports === 'object') {
      next.exports = { ...next.exports, ...desktop.exports };
    }
    if (desktop.settings && typeof desktop.settings === 'object') {
      // Keep UI-layout state the user did not export. sidebarCollapsedBlocks is
      // legacy alongside it -- the accordion keeps nothing to restore, but an
      // import must not blank the key a pre-accordion build would still read.
      const layout = {
        sidebarCollapsedBlocks: next.settings.sidebarCollapsedBlocks,
        highlightRulesCollapsed: next.settings.highlightRulesCollapsed,
        sessionOrder: next.settings.sessionOrder,
      };
      next.settings = { ...next.settings, ...desktop.settings, ...layout };
    }
  }

  for (const [key, section, field] of CONFIG_BUNDLE_SETTING_MAP) {
    if (!bundle.settings || bundle.settings[key] === undefined) { continue; }
    // An explicit desktop block is authoritative for the same field.
    if (desktop) { continue; }
    next[section][field] = bundle.settings[key];
    summary.settings.push(key);
  }

  if (Array.isArray(bundle.quickCommands)) {
    next.quickCommands = bundle.quickCommands
      .filter(function (cmd) { return cmd && typeof cmd === 'object' && String(cmd.command || '').trim(); })
      .map(function (cmd) {
        const group = String(cmd.group || '').trim().toLowerCase();
        return {
          id: String(cmd.id || `imported-${crypto.randomBytes(4).toString('hex')}`),
          name: String(cmd.name || cmd.command || '').trim(),
          category: ['at', 'linux'].includes(group) ? group : 'custom',
          command: String(cmd.command).trim(),
          description: String(cmd.description || '').trim(),
          tags: [],
          favorite: false,
          lastUsed: null,
        };
      });
    summary.quickCommands = next.quickCommands.length;
  }

  if (Array.isArray(bundle.webviewHighlightRules)) {
    next.settings.highlightRules = bundle.webviewHighlightRules;
    summary.highlightRules = next.settings.highlightRules.length;
  }

  return { profile: sanitizeProfile(next), summary };
}

// Terminal history budget. Mirrors the VS Code extension's
// `probex.webviewScrollback` clamps so both frontends behave the same.
function clampScrollback(value) {
  if (value === undefined || value === null || value === '' || !Number.isFinite(Number(value))) {
    return DEFAULT_WEBVIEW_SCROLLBACK;
  }
  return Math.min(MAX_WEBVIEW_SCROLLBACK, Math.max(MIN_WEBVIEW_SCROLLBACK, Math.floor(Number(value))));
}

// Terminal font size, mirroring `probex.webviewFontSize` in the VS Code
// extension. The extension treats 0 as "inherit from VS Code"; the desktop app
// has no host to inherit from, so the size is absolute here and the bounds are
// what a serial log stays readable at.
function clampWebviewFontSize(value) {
  if (value === undefined || value === null || value === '' || !Number.isFinite(Number(value))) {
    return DEFAULT_WEBVIEW_FONT_SIZE;
  }
  return Math.min(MAX_WEBVIEW_FONT_SIZE, Math.max(MIN_WEBVIEW_FONT_SIZE, Math.floor(Number(value))));
}

// Keyword tracker context window, mirroring `probex.trackWindowSize`.
// 0 is meaningful here -- it turns drag-out staging off -- so it is clamped
// rather than replaced by the default the way an unset value is.
function clampExplorerDragStageMb(value) {
  if (value === undefined || value === null || value === '' || !Number.isFinite(Number(value))) {
    return DEFAULT_EXPLORER_DRAG_STAGE_MB;
  }
  return Math.min(MAX_EXPLORER_DRAG_STAGE_MB, Math.max(0, Math.floor(Number(value))));
}

function clampTrackWindowSize(value) {
  if (value === undefined || value === null || value === '' || !Number.isFinite(Number(value))) {
    return DEFAULT_TRACK_WINDOW_SIZE;
  }
  return Math.min(MAX_TRACK_WINDOW_SIZE, Math.max(MIN_TRACK_WINDOW_SIZE, Math.floor(Number(value))));
}

function clampAnalysisDockHeight(value) {
  if (value === undefined || value === null || value === '' || !Number.isFinite(Number(value))) {
    return DEFAULT_ANALYSIS_DOCK_HEIGHT;
  }
  return Math.min(MAX_ANALYSIS_DOCK_HEIGHT, Math.max(MIN_ANALYSIS_DOCK_HEIGHT, Math.round(Number(value))));
}

function sanitizeBoundedNumber(value, fallback, min, max) {
  const number = Number(value);
  if (!Number.isFinite(number)) {
    return fallback;
  }
  return Math.max(min, Math.min(max, number));
}

// Auto Reply rules, as the sidebar keeps them. A rule is a pattern, the text to
// send back, and how long to wait first. Both strings are user data that reaches
// the device, so the shape is pinned here and nothing is inferred: a rule with
// no pattern, or with a pattern and no response, is dropped because it can never
// do anything useful.
//
// `response` is intentionally NOT trimmed of its escapes (`\n` stays two
// characters): the renderer decodes them at send time, and a server-side
// conversion would send a literal backslash-n through an older build.
function sanitizeAutoReplyRules(value) {
  if (!Array.isArray(value)) {
    return [];
  }
  return value
    .filter(function (item) { return item && typeof item === 'object'; })
    .map(function (item) {
      return {
        pattern: typeof item.pattern === 'string' ? item.pattern.trim() : '',
        response: typeof item.response === 'string' ? item.response : '',
        isRegex: item.isRegex === true,
        caseSensitive: item.caseSensitive === true,
        delayMs: sanitizeBoundedNumber(item.delayMs, 0, 0, AUTO_REPLY_MAX_DELAY_MS),
        enabled: item.enabled !== false,
        autoSend: item.autoSend === true,
      };
    })
    .filter(function (rule) { return rule.pattern.length > 0; })
    .slice(0, AUTO_REPLY_MAX_RULES);
}

function sanitizeHighlightRules(value) {
  if (!Array.isArray(value)) {
    return [];
  }
  return value
    .filter(function (item) { return item && typeof item === 'object' && typeof item.text === 'string' && item.text.trim().length > 0; })
    .map(function (item) {
      var rule = { text: String(item.text).trim() };
      // `style` stands in for a whole colour pair, so dropping it would
      // silently reset the rule to the fallback colour on the next load.
      if (HIGHLIGHT_STYLE_NAMES.indexOf(item.style) !== -1) { rule.style = item.style; }
      if (typeof item.foreground === 'string' && item.foreground.trim()) { rule.foreground = item.foreground.trim(); }
      if (typeof item.background === 'string' && item.background.trim()) { rule.background = item.background.trim(); }
      if (item.bold === true) { rule.bold = true; }
      // Keep explicit `false` too: the extension treats a missing wholeWord as
      // `true`, so an exported rule would otherwise flip meaning.
      if (typeof item.caseSensitive === 'boolean') { rule.caseSensitive = item.caseSensitive; }
      if (typeof item.wholeWord === 'boolean') { rule.wholeWord = item.wholeWord; }
      return rule;
    })
    .slice(0, 50);
}

function sanitizeNumber(value, fallback) {
  const number = Number(value);
  return Number.isFinite(number) && number > 0 ? number : fallback;
}

// The USB tree changes only when something is plugged in, so a short TTL is enough to
// keep a burst of page interactions (expand, expand, expand) down to one CLI call
// without serving a stale picture for long after a cable is moved.
const USB_TREE_CACHE_TTL_MS = 15_000;

async function loadUsbTreePayload(repoRoot, resourcesPath, cache, options = {}) {
  const node = String(options.node || '').trim();
  const key = [repoRoot, resourcesPath, node].join('::');
  const cached = cache.entries.get(key);
  if (options.force !== true && cached && Date.now() - cached.timestamp < USB_TREE_CACHE_TTL_MS) {
    return cached.payload;
  }

  const inflight = cache.inflight.get(key);
  if (inflight) {
    return inflight;
  }

  // `--no-descriptors` on the whole tree, descriptors on a single node: the tree is
  // built either way, and this is the difference between a 16 KB response and a
  // 570 KB one for data the page is not showing yet.
  const args = node
    ? ['usb', '--json', '--details', node]
    : ['usb', '--json', '--no-descriptors'];

  const promise = runCli(repoRoot, resourcesPath, args)
    .then(function (stdout) {
      const payload = JSON.parse(stdout);
      cache.entries.set(key, { timestamp: Date.now(), payload });
      return payload;
    })
    .finally(function () {
      if (cache.inflight.get(key) === promise) {
        cache.inflight.delete(key);
      }
    });

  cache.inflight.set(key, promise);
  return promise;
}

async function loadPortsPayload(repoRoot, resourcesPath, cache, options = {}) {
  const enrich = options.enrich !== false;
  const force = options.force === true;
  const key = `${repoRoot}::${resourcesPath}::${enrich ? 'enriched' : 'fast'}`;

  const cached = cache.entries.get(key);
  if (!force && cached) {
    if (Date.now() - cached.timestamp < PORT_TREE_CACHE_TTL_MS) {
      return cached.payload;
    }
    // Stale but usable: serve it immediately and revalidate in the background so
    // opening the port dropdown never blocks on a full re-scan.
    void scanAndStorePortsPayload(repoRoot, resourcesPath, cache, key, enrich).catch(function () {
      // A stale cache beats an empty dropdown.
    });
    return cached.payload;
  }

  return scanAndStorePortsPayload(repoRoot, resourcesPath, cache, key, enrich);
}

function scanAndStorePortsPayload(repoRoot, resourcesPath, cache, key, enrich) {
  const inflight = cache.inflight.get(key);
  if (inflight) {
    return inflight;
  }

  const promise = scanPortsPayload(repoRoot, resourcesPath, enrich)
    .then(function (payload) {
      cache.entries.set(key, { timestamp: Date.now(), payload });
      return payload;
    })
    .finally(function () {
      if (cache.inflight.get(key) === promise) {
        cache.inflight.delete(key);
      }
    });

  cache.inflight.set(key, promise);
  return promise;
}

async function scanPortsPayload(repoRoot, resourcesPath, enrich) {
  const args = enrich
    ? ['list', '--json', '--device-tree']
    : ['list', '--json', '--device-tree', '--no-enrich'];
  const output = await runCli(repoRoot, resourcesPath, args);
  return { ...normalizePortsPayload(JSON.parse(output || '{}')), enriched: enrich };
}

function portDeviceSet(payload) {
  return (payload?.ports || []).map(function (port) { return String(port.device || ''); }).sort().join(',')
    + '|' + (payload?.devicesWithoutPorts || []).map(function (entry) { return entry.id; }).sort().join(',');
}

// `null` where there is no cheap source (anything but Linux); the renderer then
// keeps the manual refresh only.
function usbHotplugSignature(sysRoot = '/sys', devRoot = '/dev') {
  if (process.platform !== 'linux') return null;
  try {
    const base = path.join(sysRoot, 'bus', 'usb', 'devices');
    // Device entries only (`3-4.2`, `usb3`), not interfaces (`3-4.2:1.0`). The
    // devnum is included because a re-plug into the same socket keeps the name.
    const devices = fs.readdirSync(base).filter(function (name) { return !name.includes(':'); })
      .map(function (name) {
        let devnum = '';
        try { devnum = fs.readFileSync(path.join(base, name, 'devnum'), 'utf8').trim(); } catch { /* gone mid-read */ }
        return name + '#' + devnum;
      });
    const ttys = fs.readdirSync(devRoot).filter(function (name) { return /^tty(USB|ACM|GS)\d+$/.test(name); });
    return devices.concat(ttys).sort().join(',');
  } catch {
    return null;
  }
}

function normalizePortsPayload(payload) {
  const ports = enrichSerialPorts(Array.isArray(payload) ? payload : (Array.isArray(payload.ports) ? payload.ports : []));
  const byDevice = new Map(ports.map(function (port) { return [String(port.device || ''), port]; }));
  const rawGroups = Array.isArray(payload?.groups) ? payload.groups : [];
  const groups = rawGroups.length
    ? rawGroups.map(function (group) {
        const groupPorts = Array.isArray(group.ports) ? group.ports : [];
        return {
          ...group,
          ports: groupPorts
            .map(function (port) { return byDevice.get(String(port.device || '')) || enrichSerialPort(port); })
            .filter(function (port) { return port && port.device; }),
        };
      }).filter(function (group) { return Array.isArray(group.ports) && group.ports.length > 0; })
    : buildFallbackPortGroups(ports);
  // USB modules that are attached but expose no tty (network-only composition, no
  // driver bound). Kept apart from `groups` so a picker can never offer them as
  // something to open, yet can still say they are there and why they have no port.
  const devicesWithoutPorts = Array.isArray(payload?.devices_without_ports)
    ? payload.devices_without_ports.filter(function (entry) { return entry && entry.id; })
    : [];
  return {
    ports,
    groups,
    devicesWithoutPorts,
  };
}

function enrichSerialPorts(ports) {
  return ports.map(enrichSerialPort).filter(function (port) { return port.device; });
}

// How the CLI's role kinds (`src/usb/roles.py`) land in this picker's smaller
// badge vocabulary. Python answers from descriptors and drivers and carries its
// evidence; this file used to answer by regex over names, which guessed and could
// not say why. Python's answer is preferred, so the picker and the USB tree page
// cannot disagree about the same port.
//
// The long tail keeps Python's own kind name as the badge text and takes the
// neutral badge colour, so a kind nobody wrote a pretty label for still shows
// what Python actually decided instead of being flattened into SERIAL. `data` is
// the case that forced this: it is a real tty on this machine and it is
// emphatically not the AT port, so calling it SERIAL would be a wrong answer
// rather than a vague one.
const SERIAL_ROLE_TAGS = {
  at: { tag: 'at', label: 'AT' },
  diag: { tag: 'diag', label: 'DIAG' },
  modem: { tag: 'modem', label: 'MODEM' },
  // A positioning port, shown in the modem colour because that is the family it
  // belongs to; the text is what keeps it apart from a dial-up port.
  nmea: { tag: 'modem', label: 'NMEA' },
  bridge: { tag: 'serial', label: 'SERIAL' },
  'cdc-acm': { tag: 'serial', label: 'SERIAL' },
  unknown: { tag: 'serial', label: 'UNKNOWN' },
  data: { tag: 'data', label: 'DATA' },
};

// Kinds that are answers to a different question than "which port do I type AT
// into". A tty should not be sitting on one of these, so if Python says it is,
// the name-based guess is the safer thing to show.
const NON_SERIAL_ROLE_KINDS = ['hub', 'storage', 'hid', 'video', 'printer'];

function enrichSerialPort(port) {
  const item = port && typeof port === 'object' ? { ...port } : {};
  item.device = String(item.device || '').trim();
  if (!item.device) return item;

  const kind = String(item.role || '').toLowerCase();
  if (kind && !NON_SERIAL_ROLE_KINDS.includes(kind)) {
    const described = SERIAL_ROLE_TAGS[kind] || { tag: 'serial', label: kind.toUpperCase() };
    item.role = described.tag;
    item.roleLabel = described.label;
    // Carried through so the picker can mark a weak label as weak and show the
    // evidence on hover. Absent means the Python side did not classify this
    // port, which is why it is not defaulted here.
    item.roleConfidence = String(item.role_confidence || '');
    item.roleBasis = Array.isArray(item.role_basis) ? item.role_basis : [];
  } else {
    const role = detectSerialPortRole(item);
    item.role = role;
    item.roleLabel = serialPortRoleLabel(role);
  }
  item.displayName = buildSerialPortDisplayName(item);
  item.details = buildSerialPortDetails(item);
  return item;
}

// The fallback: name and hwid text only, no evidence, used when the CLI had no
// descriptor-based answer for this port.
function detectSerialPortRole(port) {
  const text = serialPortSearchText(port);
  if (/(?:\bat\b|at\s*port|usb\s*at|serial-at|application\s*interface)/i.test(text)) return 'at';
  if (/(?:debug|dbg|console|uart|shell|diagnostic console|linux)/i.test(text)) return 'debug';
  if (/(?:diag|diagnostic|dm port|qdl|qdloader|edl|download)/i.test(text)) return 'diag';
  if (/(?:modem|nmea|gps|gnss|wwan)/i.test(text)) return 'modem';
  return 'serial';
}

function serialPortSearchText(port) {
  return [
    port.device,
    port.friendly_name,
    port.description,
    port.name,
    port.interface,
    port.subsystem,
    port.driver,
    port.manufacturer,
    port.product,
    port.hwid,
    port.aliases,
  ].map(function (value) { return String(value || ''); }).join(' ');
}

function serialPortRoleLabel(role) {
  return {
    at: 'AT',
    debug: 'DEBUG',
    diag: 'DIAG',
    modem: 'MODEM',
    serial: 'SERIAL',
  }[role] || 'SERIAL';
}

function buildSerialPortDisplayName(port) {
  return [
    port.friendly_name,
    port.product,
    port.description,
    aliasSummary(port.aliases),
  ].map(function (value) { return String(value || '').trim(); }).find(Boolean) || port.device;
}

function buildSerialPortDetails(port) {
  const details = [];
  for (const value of [
    port.interface,
    port.subsystem,
    port.driver,
    port.manufacturer,
    port.location_path,
    port.serial_number,
    aliasSummary(port.aliases),
  ]) {
    const text = String(value || '').trim();
    if (text && !details.includes(text)) details.push(text);
  }
  return details.join(' · ');
}

function aliasSummary(aliases) {
  const parts = String(aliases || '')
    .split('|')
    .map(function (item) { return item.trim(); })
    .filter(Boolean);
  const byId = parts.find(function (item) { return item.includes('/dev/serial/by-id/'); });
  if (byId) return path.basename(byId);
  return parts[0] ? path.basename(parts[0]) : '';
}

function buildFallbackPortGroups(ports) {
  const grouped = new Map();
  for (const port of ports) {
    const name = String(port.tree_group || port.displayName || 'Serial Ports').trim() || 'Serial Ports';
    if (!grouped.has(name)) grouped.set(name, []);
    grouped.get(name).push(port);
  }
  return Array.from(grouped.entries()).map(function ([name, groupPorts]) {
    return { name, ports: groupPorts };
  });
}

function trimSessionError(message) {
  return String(message || '').replace(/\x1b\[[0-9;]*m/g, '').trim().slice(-2000);
}

function encodeTextPayload(text, lineEnding) {
  const endings = {
    none: '',
    lf: '\n',
    cr: '\r',
    crlf: '\r\n',
  };
  return Buffer.from(text + (endings[lineEnding] ?? endings.crlf), 'utf8');
}

function parseHexPayload(hex) {
  const clean = hex.replace(/0x/gi, '').replace(/[^0-9a-fA-F]/g, '');
  if (clean.length % 2 !== 0) {
    throw new Error('HEX payload must contain an even number of digits');
  }
  return Buffer.from(clean, 'hex');
}

function decodeRawPayload(body) {
  if (body && typeof body.base64 === 'string' && body.base64.trim()) {
    return Buffer.from(String(body.base64).trim(), 'base64');
  }
  if (body && typeof body.text === 'string') {
    return Buffer.from(body.text, 'utf8');
  }
  throw new Error('send-raw requires base64 or text payload');
}

async function sendScriptLines(session, body) {
  const lineEnding = ['none', 'lf', 'cr', 'crlf'].includes(String(body.lineEnding || 'crlf'))
    ? String(body.lineEnding || 'crlf')
    : 'crlf';
  const delayMsRaw = Number(body.delayMs);
  const delayMs = Number.isFinite(delayMsRaw) && delayMsRaw >= 0 ? delayMsRaw : DEFAULT_SCRIPT_DELAY_MS;
  const lines = Array.isArray(body.lines)
    ? body.lines.map((item) => String(item)).filter((item) => item.length > 0)
    : [];
  if (!lines.length) {
    throw new Error('send-script requires non-empty lines array');
  }

  let bytes = 0;
  for (let i = 0; i < lines.length; i += 1) {
    const payload = encodeTextPayload(lines[i], lineEnding);
    writeBridgePayload(session, payload);
    bytes += payload.length;
    if (i < lines.length - 1 && delayMs > 0) {
      await waitMs(delayMs);
    }
  }
  return { ok: true, lines: lines.length, bytes, delayMs, lineEnding };
}

function saveSessionCapture(session, body, userDataPath) {
  const outputPath = resolveCaptureOutputPath(body.outputPath, userDataPath, session.sessionId);
  fs.mkdirSync(path.dirname(outputPath), { recursive: true });
  const text = String(session.logText || '');
  fs.writeFileSync(outputPath, text, 'utf8');
  return {
    ok: true,
    sessionId: session.sessionId,
    outputPath,
    bytes: Buffer.byteLength(text),
    lineCount: text ? text.split(/\r\n|\r|\n/).length : 0,
  };
}

function exportLogToPath(body, userDataPath) {
  const outputPath = body?.outputPath
    ? path.resolve(String(body.outputPath))
    : resolveExportLogOutputPath(body, userDataPath);
  fs.mkdirSync(path.dirname(outputPath), { recursive: true });
  const text = String(body?.content || '');
  fs.writeFileSync(outputPath, text, 'utf8');
  return {
    ok: true,
    outputPath,
    fileName: path.basename(outputPath),
    bytes: Buffer.byteLength(text),
    lineCount: text ? text.split(/\r\n|\r|\n/).length : 0,
  };
}

function resolveExportLogOutputPath(body, userDataPath) {
  const outputDirRaw = typeof body?.outputDir === 'string' ? body.outputDir.trim() : '';
  const outputDir = outputDirRaw ? path.resolve(outputDirRaw) : path.join(userDataPath, 'exports');
  const serialPort = String(body?.serialPort || body?.port || 'serial');
  const requestedName = String(body?.fileName || '').trim();
  const fileName = requestedName
    ? ensureLogFileName(requestedName)
    : defaultExportLogFileName(serialPort);
  return ensureUniqueOutputPath(path.join(outputDir, fileName));
}

function defaultExportLogFileName(serialPort) {
  const base = sanitizeFileToken(path.basename(String(serialPort || 'serial'))) || 'serial';
  return `${base}-${formatFileTimestamp(new Date())}.log`;
}

function ensureLogFileName(name) {
  const raw = String(name || '').trim();
  const withoutExt = raw.replace(/\.[^.]*$/, '');
  const normalized = sanitizeFileToken(withoutExt) || 'serial';
  return `${normalized}.log`;
}

function ensureUniqueOutputPath(targetPath) {
  if (!fs.existsSync(targetPath)) {
    return targetPath;
  }
  const parsed = path.parse(targetPath);
  for (let i = 1; i <= 9999; i += 1) {
    const candidate = path.join(parsed.dir, `${parsed.name}-${i}${parsed.ext}`);
    if (!fs.existsSync(candidate)) {
      return candidate;
    }
  }
  return path.join(parsed.dir, `${parsed.name}-${Date.now()}${parsed.ext}`);
}

function formatFileTimestamp(date) {
  const year = date.getFullYear();
  const month = String(date.getMonth() + 1).padStart(2, '0');
  const day = String(date.getDate()).padStart(2, '0');
  const hour = String(date.getHours()).padStart(2, '0');
  const minute = String(date.getMinutes()).padStart(2, '0');
  const second = String(date.getSeconds()).padStart(2, '0');
  return `${year}${month}${day}-${hour}${minute}${second}`;
}

function sanitizeFileToken(value) {
  return String(value || '')
    .replace(/[\\/]/g, '-')
    .replace(/[^a-zA-Z0-9._-]/g, '-')
    .replace(/-+/g, '-')
    .replace(/^[-_.]+|[-_.]+$/g, '');
}

function resolveCaptureOutputPath(outputPath, userDataPath, sessionId) {
  if (outputPath && String(outputPath).trim()) {
    return path.resolve(String(outputPath));
  }
  const file = `capture_${sanitizeContextKind(sessionId)}_${Date.now()}.log`;
  return path.join(userDataPath, 'captures', file);
}

function scanLogInput(body, contexts) {
  let logText = String(body.logText || '');
  if (!logText && body.contextId) {
    const context = contexts.get(String(body.contextId));
    if (context) {
      logText = String(context.content || '');
    }
  }
  const lines = logText.split(/\r\n|\r|\n/);
  const events = [];
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i];
    for (const pattern of FAILURE_PATTERNS) {
      if (pattern.regex.test(line)) {
        events.push({
          patternId: pattern.patternId,
          name: pattern.name,
          severity: pattern.severity,
          lineNumber: i + 1,
          line,
          hint: pattern.hint,
        });
      }
    }
  }
  return {
    sessionId: body.sessionId ? String(body.sessionId) : '',
    scannedLines: lines.length,
    events,
  };
}

// Real-time failure detection on incoming serial data.
// Scans only the new unchecked portion and rate-limits broadcasts to
// once per pattern per session to avoid spamming the UI.
function detectAndBroadcastFailures(session, sessionId, sockets) {
  const tail = (session._uncheckedLogTail || '');
  if (!tail) return;
  // Only scan every ~1 s worth of buffered text or 2 KB, whichever first
  if (tail.length < 2048) return;

  const lines = tail.split(/\r\n|\r|\n/);
  session._uncheckedLogTail = ''; // reset

  if (!session._seenFailures) session._seenFailures = new Set();

  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i];
    for (const pattern of FAILURE_PATTERNS) {
      if (pattern.regex.test(line)) {
        const key = `${sessionId}:${pattern.patternId}`;
        if (session._seenFailures.has(key)) continue; // already alerted
        session._seenFailures.add(key);

        broadcast(sockets, {
          type: 'failure.detected',
          sessionId,
          pattern: {
            patternId: pattern.patternId,
            name: pattern.name,
            severity: pattern.severity,
            lineNumber: i + 1,
            line,
            hint: pattern.hint,
          },
        });
        break; // one pattern match per line is enough
      }
    }
  }
}

function waitMs(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function getSessionOrThrow(sessions, sessionId) {
  const session = sessions.get(sessionId);
  if (!session) {
    throw new Error(`Session not found: ${sessionId}`);
  }
  return session;
}

function addBooleanFlag(args, value, flag) {
  if (value === true) {
    args.push(flag);
  }
}

function addModemFlag(args, value, trueFlag, falseFlag) {
  if (value === true) {
    args.push(trueFlag);
  } else if (value === false) {
    args.push(falseFlag);
  }
}

function addOption(args, flag, value) {
  if (value !== undefined && value !== null && String(value) !== '') {
    args.push(flag, String(value));
  }
}

function requiredString(value, name) {
  const text = String(value || '').trim();
  if (!text) {
    throw new Error(`Missing required field: ${name}`);
  }
  return text;
}

function sanitizeContextKind(value) {
  const raw = String(value || 'unknown').trim().toLowerCase();
  return raw.replace(/[^a-z0-9_.-]/g, '') || 'unknown';
}

function readJsonBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on('data', (chunk) => {
      size += chunk.length;
      if (size > MAX_BODY_BYTES) {
        reject(new Error('Request body is too large'));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      const raw = Buffer.concat(chunks).toString('utf8');
      if (!raw.trim()) {
        resolve({});
        return;
      }
      try {
        resolve(JSON.parse(raw));
      } catch (error) {
        reject(new Error(`Invalid JSON: ${error.message}`));
      }
    });
    req.on('error', reject);
  });
}

function sendJson(res, status, payload) {
  const body = JSON.stringify(payload, null, 2);
  sendCors(res, status, {
    'content-type': 'application/json; charset=utf-8',
    'content-length': Buffer.byteLength(body),
  });
  res.end(body);
}

// Switch a response into Server-Sent Events mode and hand back an emitter.
// The caller owns the response lifecycle and must call `res.end()`.
function beginSse(res) {
  res.writeHead(200, {
    'Content-Type': 'text/event-stream',
    'Cache-Control': 'no-cache',
    'Connection': 'keep-alive',
    'X-Accel-Buffering': 'no',
  });
  return function emit(event, data) {
    if (res.writableEnded) { return; }
    res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
  };
}

function sendCors(res, status, headers = {}) {
  res.writeHead(status, {
    'access-control-allow-origin': '*',
    'access-control-allow-methods': 'GET,POST,DELETE,OPTIONS',
    'access-control-allow-headers': 'content-type,x-probex-client,x-probex-token',
    ...headers,
  });
}

function errorPayload(code, message, details = {}) {
  return { error: { code, message, details } };
}

// A failure the caller can act on, as opposed to one it can only report. Used
// where the API has a right answer for a client that asks wrongly -- "another
// agent already holds this session" is a conflict, not a server fault, and a UI
// that cannot tell the two apart can only apologise.
class HttpError extends Error {
  constructor(status, code, message) {
    super(message);
    this.name = 'HttpError';
    this.status = status;
    this.code = code;
  }
}

function acceptWebSocket(req, socket, sockets) {
  const key = req.headers['sec-websocket-key'];
  if (!key) {
    socket.destroy();
    return;
  }

  const accept = crypto
    .createHash('sha1')
    .update(`${key}258EAFA5-E914-47DA-95CA-C5AB0DC85B11`)
    .digest('base64');

  socket.write([
    'HTTP/1.1 101 Switching Protocols',
    'Upgrade: websocket',
    'Connection: Upgrade',
    `Sec-WebSocket-Accept: ${accept}`,
    '',
    '',
  ].join('\r\n'));

  sockets.add(socket);
  socket.on('close', () => sockets.delete(socket));
  socket.on('error', () => sockets.delete(socket));
  sendWebSocket(socket, { type: 'app.ready', appName: 'probeX' });
}

function broadcast(sockets, payload) {
  for (const socket of sockets) {
    sendWebSocket(socket, payload);
  }
}

function sendWebSocket(socket, payload) {
  if (socket.destroyed) {
    return;
  }
  const data = Buffer.from(JSON.stringify(payload), 'utf8');
  const header = [];
  header.push(0x81);
  if (data.length < 126) {
    header.push(data.length);
  } else if (data.length < 65536) {
    header.push(126, (data.length >> 8) & 0xff, data.length & 0xff);
  } else {
    header.push(127, 0, 0, 0, 0, (data.length >> 24) & 0xff, (data.length >> 16) & 0xff, (data.length >> 8) & 0xff, data.length & 0xff);
  }
  socket.write(Buffer.concat([Buffer.from(header), data]));
}

// ── SMS PDU helpers ───────────────────────────────────────────────────

async function smsEncode(repoRoot, resourcesPath, body) {
  const da = requiredString(body.da, 'da');
  const text = requiredString(body.text, 'text');
  const args = ['sms', 'pdu', 'encode', da, text, '--json'];
  if (body.smsc) {
    args.push('--smsc', String(body.smsc));
  }
  if (body.dcs !== undefined && body.dcs !== null && body.dcs !== '') {
    args.push('--dcs', String(body.dcs));
  }
  const output = await runCli(repoRoot, resourcesPath, args);
  return JSON.parse(output);
}

async function smsDecode(repoRoot, resourcesPath, body) {
  const pduHex = requiredString(body.pduHex, 'pduHex');
  const args = ['sms', 'pdu', 'decode', pduHex, '--json'];
  const output = await runCli(repoRoot, resourcesPath, args);
  return JSON.parse(output);
}

// ── SSH helpers ────────────────────────────────────────────────────────

async function startSshSession(repoRoot, resourcesPath, body, sockets, userDataPath) {
  const host = requiredString(body.host, 'host');
  if ((host.includes(':') && net.isIP(host) !== 6) || /[\s/@\\]/.test(host)) {
    throw new HttpError(400, 'INVALID_SSH_HOST',
      'Invalid SSH host. Use an IPv4 address such as 10.77.90.118, an IPv6 address, or a hostname; enter the SSH port separately.');
  }
  const port = body.port === undefined || body.port === '' ? 22 : Number(body.port);
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new HttpError(400, 'INVALID_SSH_PORT', 'SSH port must be an integer between 1 and 65535.');
  }
  body = { ...body, port };
  const command = String(body.command || 'exec "${SHELL:-/bin/sh}" -l');
  const sessionId = `ssh_${Date.now().toString(36)}_${crypto.randomBytes(3).toString('hex')}`;
  const promptLogin = body.promptLogin === true && !String(body.username || '').trim();
  const session = {
    sessionId,
    type: 'ssh',
    state: 'connecting',
    fileTransferReady: false,
    port: `${host}:${body.port || 22}`,
    host,
    sshPort: Number(body.port || 22),
    username: String(body.username || ''),
    command: String(command),
    startedAt: new Date().toISOString(),
    child: null,
    usesPty: false,
    askpassDir: '',
    controlDir: '',
    controlPath: '',
    sshPassword: '',
    sshKeyFile: String(body.keyFile || ''),
    collectingPassword: false,
    pendingPasswordText: '',
    logText: '',
    promptLogin,
    pendingLoginText: '',
    _sshStart: (username) => {
      startSshChildForSession(session, repoRoot, body, username, command, sockets, userDataPath);
    },
    _sockets: sockets,
  };

  if (promptLogin) {
    session.state = 'connected';
    setImmediate(() => {
      broadcastSshData(sockets, session, 'login as: ');
      broadcast(sockets, { type: 'session.state', sessionId, state: 'connected' });
    });
    return session;
  }

  startSshChildForSession(session, repoRoot, body, session.username, command, sockets, userDataPath);
  return session;
}

function startSshChildForSession(session, repoRoot, body, username, command, sockets, userDataPath) {
  session.promptLogin = false;
  session.pendingLoginText = '';
  session.username = String(username || '');
  broadcast(sockets, { type: 'session.state', sessionId: session.sessionId, state: session.state || 'connected' });
  cleanupSshControl(session);
  if (supportsSshControlMaster()) {
    session.controlDir = fs.mkdtempSync(path.join(os.tmpdir(), 'probex-ssh-ctl-'));
    session.controlPath = path.join(session.controlDir, 'control');
    session.fileTransferReady = false;
  }
  const args = [
    '-p', String(body.port || 22),
    '-o', `ConnectTimeout=${Math.max(1, Number(body.timeout || 30))}`,
    '-o', `StrictHostKeyChecking=${body.strictHostKeyChecking === false || body.strictHostKeyChecking === 'false' ? 'no' : 'yes'}`,
  ];
  if (session.controlPath) {
    args.push('-o', 'ControlMaster=yes', '-o', 'ControlPersist=yes', '-S', session.controlPath);
  }
  if (body.strictHostKeyChecking === false || body.strictHostKeyChecking === 'false') {
    args.push('-o', `UserKnownHostsFile=${os.devNull}`, '-o', `GlobalKnownHostsFile=${os.devNull}`);
  }
  if (body.password && !body.keyFile) {
    args.push(
      '-o', 'NumberOfPasswordPrompts=1',
      '-o', 'PreferredAuthentications=password,keyboard-interactive',
      '-o', 'PubkeyAuthentication=no',
      '-o', 'IdentityAgent=none',
    );
  }
  if (body.keyFile) {
    args.push('-i', String(body.keyFile));
  }
  if (body.getPty || !String(body.command || '').trim()) {
    args.push('-tt');
  }
  const target = username ? `${String(username)}@${session.host}` : session.host;
  // exec keeps this PID, so /proc reports the interactive shell's cwd, not a
  // fresh SSH channel's home directory. The private OSC is removed from output.
  session.shellMarker = crypto.randomBytes(12).toString('hex');
  session.shellMetadataTail = '';
  const remoteCommand = command === 'exec "${SHELL:-/bin/sh}" -l'
    ? `printf '\\033]777;probex-shell=${session.shellMarker}:%s\\007' "$$"; ${command}`
    : command;
  args.push(target, remoteCommand);

  const spawnOptions = {};
  if (body.password) {
    session.sshPassword = String(body.password);
    Object.assign(spawnOptions, createSshAskpassEnv(String(body.password)));
  }
  if (username) {
    spawnOptions.env = { ...(spawnOptions.env || process.env), USER: String(username) };
  }

  const sshBinary = findExecutable('ssh') || 'ssh';
  const child = spawnSshProcess(sshBinary, args, {
    cwd: repoRoot,
    env: spawnOptions.env || process.env,
  });

  session.child = child;
  session.usesPty = child.usesPty === true;
  session.askpassDir = spawnOptions.askpassDir || '';

  const handleData = (chunk) => {
    const raw = Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk), 'utf8');
    // Metadata is ASCII; a one-byte encoding preserves split UTF-8 output.
    const buffer = Buffer.from(consumeSshShellMetadata(session, raw.toString('latin1')), 'latin1');
    const wasConnecting = session.state === 'connecting';
    if (session._connectTimer) { clearTimeout(session._connectTimer); session._connectTimer = null; }
    session.state = 'connected';
    const text = buffer.toString('utf8');
    session.logText += text;
    updateSshPasswordPromptState(session, text);
    if (!session.controlPath && !session.collectingPassword) {
      notifySshFileTransferReady(session, sockets);
    }
    broadcast(sockets, {
      type: 'serial.data',
      sessionId: session.sessionId,
      encoding: 'base64',
      data: buffer.toString('base64'),
    });
    if (wasConnecting) {
      broadcast(sockets, { type: 'session.state', sessionId: session.sessionId, state: 'connected' });
    }
  };

  const handleExit = (code) => {
    session.state = code === 0 ? 'closed' : 'failed';
    cleanupSshAskpass(session);
    cleanupSshControl(session);
    if (session._fileTransferTimer) {
      clearInterval(session._fileTransferTimer);
      session._fileTransferTimer = null;
    }
    if (session._connectTimer) { clearTimeout(session._connectTimer); session._connectTimer = null; }
    broadcast(sockets, { type: 'session.state', sessionId: session.sessionId, state: session.state, code });
  };

  if (child.usesPty) {
    child.onData(handleData);
    child.onExit((event) => handleExit(event && typeof event.exitCode === 'number' ? event.exitCode : null));
  } else {
    child.stdout.on('data', handleData);
    child.stderr.on('data', (chunk) => {
      const message = chunk.toString('utf8');
      broadcast(sockets, { type: 'session.stderr', sessionId: session.sessionId, message });
    });
    child.on('exit', handleExit);
    broadcast(sockets, {
      type: 'session.stderr',
      sessionId: session.sessionId,
      message: 'node-pty is unavailable; SSH is running without a real PTY, so interactive shells may not echo/respond correctly.',
    });
  }

  session._connectTimer = setTimeout(() => {
    if (session.state === 'connecting') {
      session.state = 'connected';
      broadcast(sockets, { type: 'session.state', sessionId: session.sessionId, state: 'connected' });
    }
    session._connectTimer = null;
  }, 1500);

  if (session.controlPath) {
    session._fileTransferTimer = setInterval(() => {
      if (!session.controlPath || session.state === 'failed' || session.state === 'closed'
        || session.state === 'disconnected') {
        clearInterval(session._fileTransferTimer);
        session._fileTransferTimer = null;
        return;
      }
      if (fs.existsSync(session.controlPath)) {
        clearInterval(session._fileTransferTimer);
        session._fileTransferTimer = null;
        notifySshFileTransferReady(session, sockets);
      }
    }, 250);
  }

  // Save to recent sessions history
  addRecentSession(userDataPath, {
    type: 'ssh',
    host: session.host,
    sshPort: session.sshPort,
    username: session.username,
    command: session.command,
    lastSessionId: session.sessionId,
  });
}

function notifySshFileTransferReady(session, sockets) {
  if (session.fileTransferReady === true) return;
  if (session.state === 'connecting') session.state = 'connected';
  session.fileTransferReady = true;
  broadcast(sockets, { type: 'ssh.ready', session: publicSession(session) });
}

function broadcastSshData(sockets, session, text) {
  const buffer = Buffer.from(String(text || ''), 'utf8');
  session.logText += buffer.toString('utf8');
  broadcast(sockets || session._sockets, {
    type: 'serial.data',
    sessionId: session.sessionId,
    encoding: 'base64',
    data: buffer.toString('base64'),
  });
}

function updateSshPasswordPromptState(session, text) {
  if (!session) return;
  if (/permission denied|authentication failed/i.test(String(text || ''))) {
    session.sshPassword = '';
    session.collectingPassword = false;
    session.pendingPasswordText = '';
  }
  if (session.sshPassword) return;
  if (/(?:^|[\r\n])[^\r\n]*(?:password|passphrase)[^\r\n]*:\s*$/i.test(session.logText.slice(-500))) {
    session.collectingPassword = true;
    session.pendingPasswordText = '';
  }
}

function createSshAskpassEnv(password) {
  const askpassDir = fs.mkdtempSync(path.join(os.tmpdir(), 'probex-ssh-'));
  const isWin = process.platform === 'win32';
  const askpassScript = path.join(askpassDir, isWin ? 'askpass.cmd' : 'askpass.sh');
  if (isWin) {
    fs.writeFileSync(askpassScript, '@echo off\r\n<nul set /p=%PROBEX_SSH_PASSWORD%\r\n', 'utf8');
  } else {
    fs.writeFileSync(askpassScript, '#!/bin/sh\nprintf "%s" "$PROBEX_SSH_PASSWORD"\n', 'utf8');
    fs.chmodSync(askpassScript, 0o700);
  }
  return {
    askpassDir,
    env: {
      ...process.env,
      PROBEX_SSH_PASSWORD: password,
      SSH_ASKPASS: askpassScript,
      SSH_ASKPASS_REQUIRE: 'force',
      DISPLAY: process.env.DISPLAY || 'probex',
    },
  };
}

function cleanupSshAskpass(session) {
  if (!session.askpassDir) return;
  try { fs.rmSync(session.askpassDir, { recursive: true, force: true }); } catch { /* ignore */ }
  session.askpassDir = '';
}

function cleanupSshControl(session) {
  if (!session.controlDir) return;
  try { fs.rmSync(session.controlDir, { recursive: true, force: true }); } catch { /* ignore */ }
  session.controlDir = '';
  session.controlPath = '';
}

function supportsSshControlMaster() {
  return process.platform !== 'win32';
}

function spawnSshProcess(command, args, options) {
  if (nodePty && typeof nodePty.spawn === 'function') {
    const ptyProcess = nodePty.spawn(command, args, {
      name: 'xterm-256color',
      cols: 120,
      rows: 34,
      cwd: options.cwd,
      env: options.env,
    });
    ptyProcess.usesPty = true;
    return ptyProcess;
  }
  const child = cp.spawn(command, args, {
    cwd: options.cwd,
    env: options.env,
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  child.usesPty = false;
  return child;
}

function writeSshStdin(session, text) {
  if (session.promptLogin) {
    const value = String(text || '');
    session.pendingLoginText = `${session.pendingLoginText || ''}${value}`;
    broadcastSshData(null, session, value);
    const match = session.pendingLoginText.match(/^(.*?)(?:\r\n|\n|\r)/);
    if (match) {
      const username = match[1].trim();
      session.promptLogin = false;
      session.pendingLoginText = '';
      if (!username) {
        broadcastSshData(null, session, '\r\nlogin as: ');
        session.promptLogin = true;
        return;
      }
      session._sshStart(username);
    }
    return;
  }
  captureSshPasswordInput(session, text);
  if (session.child && session.child.usesPty && typeof session.child.write === 'function') {
    session.child.write(text);
    return;
  }
  if (!session.child || session.child.killed || !session.child.stdin.writable) {
    throw new Error(`SSH session ${session.sessionId} is not writable`);
  }
  session.child.stdin.write(text);
}

function captureSshPasswordInput(session, text) {
  if (!session || !session.collectingPassword || session.sshPassword) return;
  const value = String(text || '');
  for (const char of value) {
    if (char === '\r' || char === '\n') {
      session.sshPassword = session.pendingPasswordText || '';
      session.collectingPassword = false;
      session.pendingPasswordText = '';
      return;
    }
    if (char === '\b' || char === '\x7f') {
      session.pendingPasswordText = (session.pendingPasswordText || '').slice(0, -1);
      continue;
    }
    if (char >= ' ') {
      session.pendingPasswordText = `${session.pendingPasswordText || ''}${char}`;
    }
  }
}

// ── Telnet helpers ────────────────────────────────────────────────────

async function startTelnetSession(repoRoot, resourcesPath, body, sockets, userDataPath) {
  const host = requiredString(body.host, 'host');
  const command = requiredString(body.command, 'command');
  const sessionId = `tel_${Date.now().toString(36)}_${crypto.randomBytes(3).toString('hex')}`;

  const args = [
    'tool', 'telnet', host,
    '--command', command,
    '--port', String(body.port || 23),
    '--timeout', String(body.timeout || 30),
  ];

  if (body.username) { args.push('--user', String(body.username)); }
  if (body.password) { args.push('--password', String(body.password)); }
  if (body.prompt) { args.push('--prompt', String(body.prompt)); }
  if (body.loginPrompt) { args.push('--login-prompt', String(body.loginPrompt)); }
  if (body.passwordPrompt) { args.push('--password-prompt', String(body.passwordPrompt)); }
  if (body.encoding) { args.push('--encoding', String(body.encoding)); }

  const startedAt = new Date().toISOString();
  const child = spawnCli(repoRoot, resourcesPath, args);

  const session = {
    sessionId, type: 'telnet', state: 'connecting',
    port: `${host}:${body.port || 23}`, host,
    telnetPort: Number(body.port || 23),
    username: String(body.username || ''),
    command: String(command),
    startedAt, child, logText: '',
  };

  child.stdout.on('data', (chunk) => {
    const wasConnecting = session.state === 'connecting';
    session.state = 'connected';
    session.logText += chunk.toString('utf8');
    broadcast(sockets, { type: 'serial.data', sessionId, encoding: 'base64', data: Buffer.from(chunk).toString('base64') });
    if (wasConnecting) {
      broadcast(sockets, { type: 'session.state', sessionId, state: 'connected' });
    }
  });

  child.stderr.on('data', (chunk) => {
    broadcast(sockets, { type: 'session.stderr', sessionId, message: chunk.toString('utf8') });
  });

  child.on('exit', (code) => {
    session.state = code === 0 ? 'closed' : 'failed';
    if (session._connectTimer) { clearTimeout(session._connectTimer); session._connectTimer = null; }
    broadcast(sockets, { type: 'session.state', sessionId, state: session.state, code });
  });

  session._connectTimer = setTimeout(() => {
    if (session.state === 'connecting') {
      session.state = 'connected';
      broadcast(sockets, { type: 'session.state', sessionId, state: 'connected' });
    }
    session._connectTimer = null;
  }, 1500);

  // Save to recent sessions history
  addRecentSession(userDataPath, {
    type: 'telnet',
    host: session.host,
    telnetPort: session.telnetPort,
    username: session.username,
    command: session.command,
    lastSessionId: session.sessionId,
  });

  return session;
}

// ── RDP helpers ────────────────────────────────────────────────────────

async function rdpPreview(repoRoot, resourcesPath, body) {
  const host = requiredString(body.host, 'host');
  const args = ['tool', 'rdp', host, '--print-command'];
  if (body.username) { args.push('--user', String(body.username)); }
  if (body.port) { args.push('--port', String(body.port)); }
  if (body.fullscreen) { args.push('--fullscreen'); }
  const stdout = await runCli(repoRoot, resourcesPath, args);
  // Parse the "Native client:" line from stdout
  const cmdMatch = stdout.match(/Native client:\s*(.+)/i);
  const clientCommand = cmdMatch ? cmdMatch[1].trim() : stdout.trim();
  return { clientCommand, host, port: Number(body.port || 3389) };
}

// ── FTP helpers ────────────────────────────────────────────────────────

async function ftpList(repoRoot, resourcesPath, body) {
  const host = requiredString(body.host, 'host');
  const args = ['tool', 'ftp', 'ls', host, '--json'];
  addFtpArgs(args, body);
  if (body.path) { args.push('--path', String(body.path)); }
  const stdout = await runCli(repoRoot, resourcesPath, args);
  const output = stripAnsi(stdout);
  const listing = JSON.parse(output);
  return { ok: true, output, entries: listing.entries || [], path: listing.path || String(body.path || '.') };
}

async function ftpUpload(repoRoot, resourcesPath, body) {
  const host = requiredString(body.host, 'host');
  const localPath = requiredString(body.localPath, 'localPath');
  const remotePath = requiredString(body.remotePath, 'remotePath');
  const args = ['tool', 'ftp', 'upload', host, localPath, remotePath];
  addFtpArgs(args, body);
  const stdout = await runCli(repoRoot, resourcesPath, args, { timeout: transferTimeoutMs(body) });
  return { ok: true, output: stripAnsi(stdout) };
}

async function ftpDownload(repoRoot, resourcesPath, body) {
  const host = requiredString(body.host, 'host');
  const remotePath = requiredString(body.remotePath, 'remotePath');
  const localPath = requiredString(body.localPath, 'localPath');
  const args = ['tool', 'ftp', 'download', host, remotePath, localPath];
  addFtpArgs(args, body);
  const stdout = await runCli(repoRoot, resourcesPath, args, { timeout: transferTimeoutMs(body) });
  return { ok: true, output: stripAnsi(stdout) };
}

async function ftpDelete(repoRoot, resourcesPath, body) {
  const host = requiredString(body.host, 'host');
  const remotePath = requiredString(body.remotePath, 'remotePath');
  const args = ['tool', 'ftp', 'delete', host, remotePath];
  addFtpArgs(args, body);
  const stdout = await runCli(repoRoot, resourcesPath, args);
  return { ok: true, output: stripAnsi(stdout) };
}

function addFtpArgs(args, body) {
  if (body.username) { args.push('--user', String(body.username)); }
  if (body.password) { args.push('--password', String(body.password)); }
  if (body.port) { args.push('--port', String(body.port)); }
  if (body.timeout) { args.push('--timeout', String(body.timeout)); }
  if (body.passive === false) { args.push('--active'); }
}

function transferTimeoutMs(body) {
  const seconds = Number(body.transferTimeout || body.timeout || 600);
  return Math.max(30, Math.min(3600, Number.isFinite(seconds) ? seconds : 600)) * 1000;
}

// ── SFTP helpers ───────────────────────────────────────────────────────

async function sftpList(repoRoot, resourcesPath, body, sessions = new Map()) {
  const host = requiredString(body.host, 'host');
  const args = ['tool', 'sftp', 'ls', host, '--json'];
  addSftpArgs(args, body, sessions);
  if (body.path) { args.push('--path', String(body.path)); }
  const stdout = await runCli(repoRoot, resourcesPath, args);
  const output = stripAnsi(stdout);
  const listing = JSON.parse(output);
  return { ok: true, output, entries: listing.entries || [], path: listing.path || String(body.path || '.') };
}

async function sftpUpload(repoRoot, resourcesPath, body, sessions = new Map()) {
  const host = requiredString(body.host, 'host');
  const localPath = requiredString(body.localPath, 'localPath');
  const remotePath = requiredString(body.remotePath, 'remotePath');
  const args = ['tool', 'sftp', 'upload', host, localPath, remotePath];
  addSftpArgs(args, body, sessions);
  if (body.recursive) { args.push('--recursive'); }
  const stdout = await runCli(repoRoot, resourcesPath, args, { timeout: transferTimeoutMs(body) });
  return { ok: true, output: stripAnsi(stdout) };
}

async function sftpDownload(repoRoot, resourcesPath, body, sessions = new Map()) {
  const host = requiredString(body.host, 'host');
  const remotePath = requiredString(body.remotePath, 'remotePath');
  const localPath = requiredString(body.localPath, 'localPath');
  const args = ['tool', 'sftp', 'download', host, remotePath, localPath];
  addSftpArgs(args, body, sessions);
  if (body.recursive) { args.push('--recursive'); }
  const stdout = await runCli(repoRoot, resourcesPath, args, { timeout: transferTimeoutMs(body) });
  return { ok: true, output: stripAnsi(stdout) };
}

async function sftpDelete(repoRoot, resourcesPath, body, sessions = new Map()) {
  const host = requiredString(body.host, 'host');
  const remotePath = requiredString(body.remotePath, 'remotePath');
  const args = ['tool', 'sftp', 'delete', host, remotePath];
  addSftpArgs(args, body, sessions);
  if (body.recursive) { args.push('--recursive'); }
  const stdout = await runCli(repoRoot, resourcesPath, args, { timeout: transferTimeoutMs(body) });
  return { ok: true, output: stripAnsi(stdout) };
}

// The single-entry operations below answer with the CLI's parsed JSON rather
// than its raw output: the renderer reports these as toasts and needs the
// resulting path, not a listing to print.

async function sftpMkdir(repoRoot, resourcesPath, body, sessions = new Map()) {
  const host = requiredString(body.host, 'host');
  const remotePath = requiredString(body.remotePath, 'remotePath');
  const args = ['tool', 'sftp', 'mkdir', host, remotePath, '--json'];
  addSftpArgs(args, body, sessions);
  if (body.parents !== false) { args.push('--parents'); }
  const parsed = parseCliJson(await runCli(repoRoot, resourcesPath, args, { timeout: transferTimeoutMs(body) }));
  return { ok: true, path: String(parsed.path || remotePath), parents: parsed.parents !== false };
}

async function sftpRename(repoRoot, resourcesPath, body, sessions = new Map()) {
  return sftpEntryOp('rename', repoRoot, resourcesPath, body, sessions);
}

async function sftpMove(repoRoot, resourcesPath, body, sessions = new Map()) {
  return sftpEntryOp('move', repoRoot, resourcesPath, body, sessions);
}

async function sftpCopy(repoRoot, resourcesPath, body, sessions = new Map()) {
  return sftpEntryOp('copy', repoRoot, resourcesPath, body, sessions);
}

async function sftpEntryOp(verb, repoRoot, resourcesPath, body, sessions = new Map()) {
  const host = requiredString(body.host, 'host');
  const remotePath = requiredString(body.remotePath, 'remotePath');
  const newPath = requiredString(body.newPath, 'newPath');
  const args = ['tool', 'sftp', verb, host, remotePath, newPath, '--json'];
  addSftpArgs(args, body, sessions);
  // Only `move` and `copy` accept it, and `rename` never crosses a directory.
  if (body.recursive && verb !== 'rename') { args.push('--recursive'); }
  const parsed = parseCliJson(await runCli(repoRoot, resourcesPath, args, { timeout: transferTimeoutMs(body) }));
  return {
    ok: true,
    fromPath: String(parsed.fromPath || remotePath),
    toPath: String(parsed.toPath || newPath),
  };
}

// Dragging a remote entry out to the desktop needs a local file to hand the
// window manager, and the drag gesture is already under way by then, so the
// renderer stages first and starts the native drag as soon as this returns.
const DRAG_STAGE_ROOT = path.join(os.tmpdir(), 'probex-drag');
const DRAG_STAGE_TTL_MS = 60 * 60 * 1000;

async function sftpStage(repoRoot, resourcesPath, body, sessions = new Map()) {
  const items = Array.isArray(body.items) ? body.items : [];
  if (!items.length) { throw new Error('items is required'); }
  await pruneDragStages();
  await fs.promises.mkdir(DRAG_STAGE_ROOT, { recursive: true });
  const stageDir = await fs.promises.mkdtemp(path.join(DRAG_STAGE_ROOT, 'stage-'));
  const localPaths = [];
  for (const item of items) {
    const remotePath = requiredString(item?.remotePath, 'remotePath');
    const name = path.posix.basename(remotePath.replace(/\/+$/, '')) || 'item';
    // Two staged entries can share a basename; keep both instead of clobbering.
    let localPath = path.join(stageDir, name);
    for (let suffix = 2; localPaths.includes(localPath); suffix += 1) {
      localPath = path.join(stageDir, `${suffix}-${name}`);
    }
    await sftpDownload(repoRoot, resourcesPath, {
      ...body,
      remotePath,
      localPath,
      recursive: item?.isDir === true,
    }, sessions);
    localPaths.push(localPath);
  }
  return { ok: true, stageDir, localPaths };
}

async function pruneDragStages() {
  let entries = [];
  try {
    entries = await fs.promises.readdir(DRAG_STAGE_ROOT, { withFileTypes: true });
  } catch {
    return;
  }
  const cutoff = Date.now() - DRAG_STAGE_TTL_MS;
  await Promise.all(entries.filter((entry) => entry.isDirectory()).map(async (entry) => {
    const target = path.join(DRAG_STAGE_ROOT, entry.name);
    try {
      const stats = await fs.promises.stat(target);
      if (stats.mtimeMs < cutoff) { await fs.promises.rm(target, { recursive: true, force: true }); }
    } catch {
      // A stage another window is still dragging from: leave it alone.
    }
  }));
}

function parseCliJson(output) {
  return JSON.parse(stripAnsi(output));
}

async function sftpRead(repoRoot, resourcesPath, body, sessions = new Map()) {
  const remotePath = requiredString(body.remotePath, 'remotePath');
  const activeSsh = body.sshSessionId ? sessions.get(String(body.sshSessionId)) : null;
  if (activeSsh?.type === 'ssh' && activeSsh.controlPath && fs.existsSync(activeSsh.controlPath)) {
    const content = await sshCatFile(activeSsh, remotePath);
    return { ok: true, path: remotePath, content };
  }
  const host = requiredString(body.host, 'host');
  const args = ['tool', 'sftp', 'cat', host, remotePath, '--json'];
  addSftpArgs(args, body, sessions);
  const stdout = await runCli(repoRoot, resourcesPath, args, { timeout: transferTimeoutMs(body) });
  const parsed = JSON.parse(stripAnsi(stdout));
  return { ok: true, path: parsed.path || remotePath, content: parsed.content ?? '' };
}

async function sftpWrite(repoRoot, resourcesPath, body, sessions = new Map()) {
  const remotePath = requiredString(body.remotePath, 'remotePath');
  const content = body.content === undefined || body.content === null ? '' : String(body.content);
  const tmpFile = path.join(os.tmpdir(), `probex-edit-${crypto.randomBytes(4).toString('hex')}.tmp`);
  try {
    await fs.promises.writeFile(tmpFile, content, 'utf8');
    await sftpUpload(repoRoot, resourcesPath, { ...body, localPath: tmpFile, remotePath }, sessions);
    return { ok: true, path: remotePath, bytes: Buffer.byteLength(content, 'utf8') };
  } finally {
    await fs.promises.unlink(tmpFile).catch(() => {});
  }
}

async function sshCatFile(session, remotePath) {
  const args = [
    '-p', String(session.sshPort || 22),
    '-S', session.controlPath,
    '-o', 'BatchMode=yes',
    '-o', 'StrictHostKeyChecking=no',
    '-o', 'ConnectTimeout=5',
    `${session.username}@${session.host}`,
    `cat ${shellQuote(remotePath)}`,
  ];
  return new Promise((resolve, reject) => {
    const child = cp.spawn('ssh', args, {
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
    });
    let out = '';
    let err = '';
    child.stdout.on('data', (chunk) => { out += chunk.toString('utf8'); });
    child.stderr.on('data', (chunk) => { err += chunk.toString('utf8'); });
    child.on('close', (code) => {
      if (code === 0) { resolve(out); }
      else { reject(new Error(err.trim() || `ssh cat exited with code ${code}`)); }
    });
    child.on('error', reject);
  });
}

function shellQuote(value) {
  const text = String(value || '');
  if (!text) return "''";
  if (/^[A-Za-z0-9_./+=:@%^,-]+$/.test(text)) return text;
  return `'${text.replace(/'/g, `'\\''`)}'`;
}

function addSftpArgs(args, body, sessions = new Map()) {
  if (body.username) { args.push('--user', String(body.username)); }
  if (body.password) { args.push('--password', String(body.password)); }
  if (body.port) { args.push('--port', String(body.port)); }
  if (body.timeout) { args.push('--timeout', String(body.timeout)); }
  if (body.keyFile) { args.push('--key-file', String(body.keyFile)); }
  const activeSsh = body.sshSessionId ? sessions.get(String(body.sshSessionId)) : null;
  if (activeSsh?.type === 'ssh' && activeSsh.controlPath && fs.existsSync(activeSsh.controlPath)) {
    args.push('--control-path', activeSsh.controlPath);
  } else if (!body.password && !body.keyFile && activeSsh?.type === 'ssh' && activeSsh.sshKeyFile) {
    args.push('--key-file', activeSsh.sshKeyFile);
  } else if (!body.password && !body.keyFile && activeSsh?.type === 'ssh' && activeSsh.sshPassword) {
    args.push('--password', activeSsh.sshPassword);
  }
  if (body.strictHostKeyChecking === false || body.strictHostKeyChecking === 'false') {
    args.push('--no-strict-host-key-checking');
  }
}

async function sshRemotePwd(session) {
  if (!session.shellPid) {
    throw new Error('Terminal folder tracking is unavailable for this SSH command. Reconnect using the default login shell.');
  }
  const args = [
    '-p', String(session.sshPort || 22),
    '-o', 'StrictHostKeyChecking=no',
    '-o', 'ConnectTimeout=5',
  ];
  const useControl = session.controlPath && fs.existsSync(session.controlPath);
  if (useControl) args.push('-S', session.controlPath);
  if (useControl || !session.sshPassword) args.push('-o', 'BatchMode=yes');
  if (session.sshKeyFile) args.push('-i', session.sshKeyFile);
  args.push(session.username ? `${session.username}@${session.host}` : session.host,
    `readlink /proc/${session.shellPid}/cwd`);
  const askpass = !useControl && session.sshPassword ? createSshAskpassEnv(session.sshPassword) : null;
  const stdout = await new Promise((resolve, reject) => {
    const child = cp.spawn('ssh', args, {
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
      env: askpass?.env || process.env,
      timeout: 10000,
    });
    let out = '';
    let err = '';
    child.stdout.on('data', (chunk) => { out += chunk.toString('utf8'); });
    child.stderr.on('data', (chunk) => { err += chunk.toString('utf8'); });
    child.on('close', (code) => {
      if (askpass) cleanupSshAskpass(askpass);
      if (code === 0) { resolve(out.replace(/\r?\n$/, '')); }
      else { reject(new Error(err.trim() || 'Cannot read the terminal shell directory. The SSH server must support /proc/<pid>/cwd.')); }
    });
    child.on('error', (error) => {
      if (askpass) cleanupSshAskpass(askpass);
      reject(error);
    });
  });
  if (!stdout.startsWith('/')) throw new Error('The SSH server did not return an absolute terminal directory.');
  return stdout;
}

function consumeSshShellMetadata(session, text) {
  const prefix = `\x1b]777;probex-shell=${session.shellMarker}:`;
  let value = (session.shellMetadataTail || '') + text;
  session.shellMetadataTail = '';
  const start = value.indexOf(prefix);
  if (start >= 0) {
    const end = value.indexOf('\x07', start + prefix.length);
    if (end < 0 && value.length - start < 256) {
      session.shellMetadataTail = value.slice(start);
      return value.slice(0, start);
    }
    if (end >= 0) {
      const pid = value.slice(start + prefix.length, end);
      if (/^[1-9]\d{0,9}$/.test(pid)) session.shellPid = pid;
      value = value.slice(0, start) + value.slice(end + 1);
    }
  }
  for (let length = Math.min(value.length, prefix.length - 1); length > 0; length--) {
    if (prefix.startsWith(value.slice(-length))) {
      session.shellMetadataTail = value.slice(-length);
      return value.slice(0, -length);
    }
  }
  return value;
}

// ── Generic helpers ────────────────────────────────────────────────────

function writeStdin(session, text) {
  if (!session.child || session.child.killed || !session.child.stdin.writable) {
    throw new Error(`Session ${session.sessionId} is not writable`);
  }
  session.child.stdin.write(text);
}

function stripAnsi(text) {
  // Strip ANSI escape sequences (SGR and cursor movement)
  return String(text || '').replace(/\x1b\[[0-?]*[ -/]*[@-~]/g, '').replace(/\x1b\][^\x07]*\x07/g, '');
}

// ── Log Monitor / Observe helpers ─────────────────────────────────────

function saveLogFile(body) {
  const filePath = requiredString(body.filePath, 'filePath');
  const content = String(body.content || '');
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, content, 'utf8');
  return { saved: true, filePath, bytes: Buffer.byteLength(content, 'utf8') };
}

async function parseObserveConfig(repoRoot, resourcesPath, body) {
  const yamlText = String(body.yamlText || '');
  if (!yamlText.trim()) {
    throw new Error('yamlText is empty');
  }
  // Write temp YAML file
  const tmpDir = fs.mkdtempSync(path.join(require('os').tmpdir(), 'observe-'));
  const yamlPath = path.join(tmpDir, 'observe.yaml');
  fs.writeFileSync(yamlPath, yamlText, 'utf8');

  try {
    // Run Python CLI dry-run to parse and validate
    const args = ['observe', '-c', yamlPath, '--dry-run'];
    const stdout = await runCli(repoRoot, resourcesPath, args);
    // Parse the dry-run summary output
    let watchItems = [];
    let assertions = [];
    const lines = stdout.split(/\r\n|\r|\n/);
    let section = '';
    for (const line of lines) {
      const trimmed = line.trim();
      if (trimmed.startsWith('Watch items:')) {
        section = 'watch';
      } else if (trimmed.startsWith('Expect assertions:')) {
        section = 'expect';
      } else if (trimmed.startsWith('Absence assertions:')) {
        section = 'absence';
      } else if (trimmed.startsWith('- ')) {
        const nameMatch = trimmed.match(/^- "([^"]+)"/);
        const patternMatch = trimmed.match(/pattern[=:]?\s*"([^"]+)"/);
        if (section === 'watch' && nameMatch) {
          watchItems.push({
            name: nameMatch[1],
            pattern: patternMatch ? patternMatch[1] : nameMatch[1],
            isRegex: trimmed.includes('regex'),
          });
        } else if ((section === 'expect' || section === 'absence') && nameMatch) {
          assertions.push({
            type: section === 'expect' ? 'expect' : 'absence',
            pattern: nameMatch[1],
            isRegex: trimmed.includes('regex'),
          });
        }
      }
    }
    // Fallback: if dry-run output couldn't be parsed, return basic config
    return {
      parsed: true,
      watchItems: watchItems.length > 0 ? watchItems : [{ name: 'from-yaml', pattern: yamlText.split(/\n/)[0] || '.*', isRegex: true }],
      assertions,
      dryRunOutput: stdout.slice(0, 2000),
    };
  } catch (error) {
    // If CLI fails, try basic YAML parsing fallback
    const watchItems = [];
    const lines = yamlText.split(/\r\n|\r|\n/);
    for (const line of lines) {
      const trimmed = line.trim();
      const match = trimmed.match(/^-\s+pattern:\s*["']?(.+?)["']?\s*$/);
      if (match) {
        watchItems.push({ name: match[1], pattern: match[1], isRegex: false });
      }
    }
    if (!watchItems.length) {
      throw new Error(`Failed to parse observe config: ${error.message}`);
    }
    return { parsed: true, watchItems, assertions: [], dryRunOutput: '' };
  } finally {
    try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch (_) { /* ignore */ }
  }
}

async function runObserve(repoRoot, resourcesPath, userDataPath, body) {
  const yamlText = String(body.yamlText || '');
  const logText = String(body.logText || '');
  if (!yamlText.trim()) throw new Error('yamlText is empty');
  if (!logText.trim()) throw new Error('logText is empty');

  const tmpDir = fs.mkdtempSync(path.join(require('os').tmpdir(), 'observe-run-'));
  const yamlPath = path.join(tmpDir, 'observe.yaml');
  const logPath = path.join(tmpDir, 'observe-input.log');
  const reportPath = path.join(tmpDir, 'observe-report.md');
  fs.writeFileSync(yamlPath, yamlText, 'utf8');
  fs.writeFileSync(logPath, logText, 'utf8');

  try {
    const args = ['observe', '-c', yamlPath, '-i', logPath, '--report', reportPath];
    const stdout = await runCli(repoRoot, resourcesPath, args);
    let report = '';
    try { report = fs.readFileSync(reportPath, 'utf8'); } catch (_) { /* ignore */ }
    return {
      executed: true,
      stdout: stdout.slice(0, 4000),
      report: report.slice(0, 100000),
      reportPath,
    };
  } finally {
    try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch (_) { /* ignore */ }
  }
}

module.exports = { createAppServer, readProfile };

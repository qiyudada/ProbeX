const cp = require('child_process');
const crypto = require('crypto');
const fs = require('fs');
const http = require('http');
const os = require('os');
const path = require('path');
const { URL } = require('url');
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
const DEFAULT_SCRIPT_DELAY_MS = 200;
const MAX_RECENT_SESSIONS = 20;
const PORT_TREE_CACHE_TTL_MS = 30_000;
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
const DEFAULT_WEBVIEW_SCROLLBACK = 20000;
const MAX_WEBVIEW_SCROLLBACK = 200000;
const MIN_WEBVIEW_FONT_SIZE = 8;
const MAX_WEBVIEW_FONT_SIZE = 32;
const DEFAULT_WEBVIEW_FONT_SIZE = 12;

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

const FAILURE_PATTERNS = [
  {
    patternId: 'kernel_panic',
    name: 'Kernel Panic',
    severity: 'Critical',
    regex: /kernel panic|panic\s*:\s*|oops:/i,
    hint: '保留 panic 前后日志、确认复现步骤，并提交完整串口日志。',
  },
  {
    patternId: 'reboot_loop',
    name: 'Reboot Loop',
    severity: 'High',
    regex: /rebooting|resetting system|watchdog/i,
    hint: '检查供电、看门狗、启动阶段重复位置，并截取连续两次重启日志。',
  },
  {
    patternId: 'out_of_memory',
    name: 'Out Of Memory',
    severity: 'High',
    regex: /out of memory|oom-killer|allocation failed/i,
    hint: '记录内存水位、进程列表和触发操作，必要时扩大问题时间窗。',
  },
  {
    patternId: 'modem_crash',
    name: 'MODEM Crash',
    severity: 'Critical',
    regex: /modem crash|cp crash|subsys.*restart/i,
    hint: '保留 crash 前后日志，确认 SIM/网络状态和最近 AT/API 操作。',
  },
  {
    patternId: 'registration_fail',
    name: 'Network Registration Failure',
    severity: 'Medium',
    regex: /\+creg:\s*\d,\s*(0|2|3)|\+cgreg:\s*\d,\s*(0|2|3)/i,
    hint: '检查 SIM、天线、信号强度、运营商和 APN 配置。',
  },
  {
    patternId: 'at_timeout',
    name: 'AT Timeout',
    severity: 'Medium',
    regex: /at.*timeout|command timeout|no response/i,
    hint: '确认命令发送换行、端口是否正确、模块是否忙或处于异常状态。',
  },
  {
    patternId: 'ssh_auth_failed',
    name: 'SSH Authentication Failed',
    severity: 'High',
    regex: /authentication failed|permission denied \(publickey|password\)/i,
    hint: '确认 SSH 用户名、密码/私钥、目标主机开放端口，以及主机指纹策略。',
  },
  {
    patternId: 'telnet_login_failed',
    name: 'Telnet Login Failed',
    severity: 'High',
    regex: /login incorrect|authentication failed|telnet.*timeout/i,
    hint: '确认 Telnet 账号密码、提示符配置以及服务端是否启用 Telnet 登录。',
  },
  {
    patternId: 'ftp_permission_denied',
    name: 'FTP Permission Denied',
    severity: 'Medium',
    regex: /\b550\b|(?:ftp|sftp).*(?:permission denied|login incorrect)|(?:permission denied|login incorrect).*(?:ftp|sftp)/i,
    hint: '确认 FTP/SFTP 账号目录权限、目标路径是否存在，以及服务端是否允许对应操作。',
  },
  {
    patternId: 'rdp_connection_failed',
    name: 'RDP Connection Failed',
    severity: 'High',
    regex: /rdp.*failed|nla.*failed|credssp|required|mstsc.*error/i,
    hint: '确认 RDP 端口连通性、NLA/CredSSP 配置、账号权限以及本地客户端是否已安装。',
  },
];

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
  // Remove existing entry with same key
  const filtered = list.filter(function (item) {
    return recentSessionKey(item) !== key;
  });
  filtered.unshift({
    ...sessionPublicInfo,
    lastConnectedAt: new Date().toISOString(),
    connectionCount: ((list.find(function (item) {
      return recentSessionKey(item) === key;
    }) || {}).connectionCount || 0) + 1,
  });
  writeRecentSessions(userDataPath, filtered);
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
        entry.deny();
      }
      agentApprovals.clear();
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

async function routeRequest(state) {
  const { req, res, repoRoot, userDataPath, resourcesPath, sessions, contexts, sockets, portTreeCache, usbTreeCache, apiToken, agents, agentApprovals, endpoint } = state;
  const openPath = state.openPath || openPathWithOs;
  const url = new URL(req.url || '/', 'http://127.0.0.1');
  const method = req.method || 'GET';

  if (method === 'OPTIONS') {
    sendCors(res, 204);
    res.end();
    return;
  }

  const authorized = tokenMatches(apiToken, presentedToken(req));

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
    const { ok, appName, version } = full;
    sendJson(res, 200, authorized ? full : { ok, appName, version });
    return;
  }

  if (!authorized) {
    sendJson(res, 401, errorPayload(
      'UNAUTHORIZED',
      'Missing or invalid x-probex-token. This API drives real hardware and is not open to local callers that cannot present the token.'
    ));
    return;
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
    });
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

  if (method === 'GET' && url.pathname === '/api/serial/ports') {
    // Two-pass listing: `enrich=0` is the pyserial-only fast pass the renderer
    // shows immediately; the default enriched pass resolves exact module names
    // via the slower WMI/registry lookups and re-renders the list in place.
    const enrich = url.searchParams.get('enrich') !== '0';
    const force = url.searchParams.get('force') === '1';
    const payload = await loadPortsPayload(repoRoot, resourcesPath, portTreeCache, { enrich, force });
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
    const result = await agentExec({ session, body, sockets, approvals: agentApprovals });
    sendJson(res, 200, result);
    return;
  }

  const agentCaptureMatch = url.pathname.match(/^\/api\/serial\/([^/]+)\/agent-capture$/);
  if (method === 'POST' && agentCaptureMatch) {
    const session = getSessionOrThrow(sessions, agentCaptureMatch[1]);
    const body = await readJsonBody(req);
    const result = await agentCapture({ session, body });
    sendJson(res, 200, result);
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
    const entry = agentApprovals.get(requestId);
    if (!entry) {
      // Already answered, timed out, or never existed. Not an error the caller
      // can act on, so report it rather than 404.
      sendJson(res, 200, { ok: false, reason: 'unknown_or_expired_request' });
      return;
    }
    if (body.allow === true) {
      entry.allow();
    } else {
      entry.deny();
    }
    sendJson(res, 200, { ok: true, allowed: body.allow === true });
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
    sendJson(res, 200, getAiToolStatus());
    return;
  }

  if (method === 'POST' && url.pathname === '/api/ai/ask') {
    handleAiAsk(req, res, repoRoot, resourcesPath, userDataPath);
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

function findExecutable(name) {
  const candidates = process.platform === 'win32'
    ? [name, `${name}.exe`, `${name}.cmd`, `${name}.bat`]
    : [name];
  const dirs = String(process.env.PATH || '').split(path.delimiter).filter(Boolean);
  for (const dir of dirs) {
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
// AI Assistant — tool detection, context assembly, Claude Code invocation
// ═══════════════════════════════════════════════════════════════════════════

let _aiToolCache = null;
let _aiToolCacheTs = 0;
function getAiToolStatus() {
  const now = Date.now();
  if (_aiToolCache && now - _aiToolCacheTs < 30000) return _aiToolCache;

  const tools = [];
  // Detect Claude Code
  try {
    const ver = cp.execSync('claude --version', { encoding: 'utf8', timeout: 5000 }).trim();
    tools.push({ name: 'claude', version: ver, ready: true, error: null });
  } catch (e) {
    tools.push({ name: 'claude', version: '', ready: false, error: e.message });
  }
  // Detect Codex
  try {
    const ver = cp.execSync('codex --version', { encoding: 'utf8', timeout: 5000 }).trim();
    tools.push({ name: 'codex', version: ver, ready: true, error: null });
  } catch (e) {
    tools.push({ name: 'codex', version: '', ready: false, error: e.message });
  }
  // Detect Copilot
  try {
    cp.execSync('copilot --version', { encoding: 'utf8', timeout: 5000 });
    tools.push({ name: 'copilot', version: 'installed', ready: true, error: null });
  } catch (e) {
    tools.push({ name: 'copilot', version: '', ready: false, error: e.message });
  }

  const available = tools.filter(t => t.ready).map(t => t.name);
  _aiToolCache = { available, default: available[0] || 'claude', tools };
  _aiToolCacheTs = now;
  return _aiToolCache;
}

async function handleAiAsk(req, res, repoRoot, resourcesPath, userDataPath) {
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

    // 4. Write prompt to temp file
    const promptFile = path.join(userDataPath, `ai_prompt_${Date.now()}.md`);
    fs.writeFileSync(promptFile, prompt, 'utf8');

    // 5. Invoke Claude Code
    emit('status', { phase: 'asking', message: 'Asking Claude Code…' });
    const tool = String(body.tool || 'claude');

    if (tool === 'claude') {
      const result = await invokeClaudeCode(promptFile, userDataPath, (chunk) => {
        emit('answer_chunk', { text: chunk });
      });
      emit('result', result);
    } else {
      // Generic CLI fallback
      const result = await invokeToolCli(tool, promptFile, userDataPath, (chunk) => {
        emit('answer_chunk', { text: chunk });
      });
      emit('result', result);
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
    const question = 'Analyze the context file and respond with the requested JSON.';
    const child = cp.spawn('claude', [
      '-p', question,
      '--input-file', promptFile,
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

    child.on('exit', (code) => {
      // Clean up prompt file
      try { fs.unlinkSync(promptFile); } catch { /* ignore */ }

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

function invokeToolCli(tool, promptFile, userDataPath, onChunk) {
  return new Promise((resolve) => {
    const child = cp.spawn(tool, ['-p', 'Analyze the context and respond.', '--input-file', promptFile], {
      cwd: userDataPath,
      env: { ...process.env, NO_COLOR: '1' },
      timeout: 60000,
      stdio: ['pipe', 'pipe', 'pipe'],
    });

    let stdout = '';

    child.stdout.on('data', (chunk) => {
      const text = chunk.toString('utf8');
      stdout += text;
      if (typeof onChunk === 'function') onChunk(text);
    });

    child.on('error', () => {
      resolve({ answer: `${tool} failed to start.`, commands: [], codeRefs: [], notes: '' });
    });

    child.on('exit', () => {
      try { fs.unlinkSync(promptFile); } catch { /* ignore */ }
      resolve(parseAiResponse(stdout));
    });
  });
}

function parseAiResponse(raw) {
  // Try direct JSON parse
  try {
    const parsed = JSON.parse(raw);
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
  const text = [];
  const startedAt = new Date();
  let bytes = 0;
  let done = false;
  let quietTimer = null;
  let hardTimer = null;
  let resolve = null;
  let tap = null;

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
    if (options.untilPattern) {
      text.push(chunk.toString('utf8'));
      // Bounded: a match only ever needs the recent tail, and an unbounded
      // accumulator would grow for the whole capture window.
      if (text.join('').length > 65536) {
        text.splice(0, text.length - 1);
      }
      if (new RegExp(options.untilPattern).test(text.join(''))) {
        finish('until_pattern');
        return;
      }
    }
    clearTimeout(quietTimer);
    quietTimer = setTimeout(() => finish('quiet'), options.quietMs);
  };

  if (!session._taps) {
    session._taps = new Set();
  }
  session._taps.add(tap);

  hardTimer = setTimeout(() => finish('timeout'), options.durationMs);
  // A wait-for-pattern capture is driven by the pattern and the deadline only;
  // silence is the expected state while waiting, not a stop condition.
  if (!options.untilPattern) {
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

function requestAgentApproval({ approvals, sockets, agentId, session, command, risk }) {
  const requestId = `cfm_${Date.now().toString(36)}_${crypto.randomBytes(3).toString('hex')}`;

  return new Promise((resolve) => {
    const settle = (allow) => {
      const entry = approvals.get(requestId);
      if (!entry) {
        return;
      }
      clearTimeout(entry.timer);
      approvals.delete(requestId);
      resolve(allow);
    };

    const timer = setTimeout(() => settle(false), AGENT_APPROVAL_TIMEOUT_MS);
    approvals.set(requestId, {
      timer,
      agentId,
      sessionId: session.sessionId,
      allow: () => settle(true),
      deny: () => settle(false),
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
  if (risk) {
    const allowed = await requestAgentApproval({
      approvals,
      sockets,
      agentId,
      session,
      command: displayCommand,
      risk,
    });
    if (!allowed) {
      broadcast(sockets, {
        type: 'agent.command_denied',
        agentId,
        sessionId: session.sessionId,
        command: displayCommand,
        risk: risk.patternId,
      });
      return {
        ok: false,
        denied: true,
        risk: risk.patternId,
        text: displayCommand,
        hint: `${risk.hint}：未获批准，命令没有发送到设备。`,
      };
    }
  }

  const payload = hexPayload || encodeTextPayload(text, String(body.lineEnding || 'crlf'));
  const collector = openSessionCollector(session, {
    quietMs: agentClampInt(body.quietMs, 50, 10000, 400),
    durationMs: agentClampInt(body.responseTimeoutMs, 100, 60000, 5000),
    maxBytes: agentClampInt(body.maxBytes, 256, 4 * 1024 * 1024, 262144),
  });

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
    collector.release('write_failed');
    await collector.promise;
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

  const collected = await collector.promise;

  return {
    ok: true,
    // Reported from the session, not echoed from the request: a routed caller
    // asks for a port, but the session decides which port it actually is, and
    // the payload must say what happened rather than what was asked for.
    port: session.port || null,
    baudrate: session.baudrate || null,
    written_bytes: written,
    response: collected.buffer.toString('utf8'),
    response_bytes: collected.bytes,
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
  const collector = openSessionCollector(session, {
    quietMs: agentClampInt(body.quietMs, 50, 10000, 600),
    durationMs: agentClampInt(Number(body.durationS) * 1000, 100, 600000, 5000),
    maxBytes: agentClampInt(body.maxBytes, 256, 8 * 1024 * 1024, 1024 * 1024),
    untilPattern,
  });

  const collected = await collector.promise;

  return {
    ok: true,
    raw_base64: collected.buffer.toString('base64'),
    response_bytes: collected.bytes,
    stopped_by: collected.stoppedBy,
    started_at: collected.startedAt.toISOString(),
    ended_at: collected.endedAt.toISOString(),
    // The session state after the window, so a caller can tell "the module went
    // quiet" from "the link died and that is why the bytes stopped". Without
    // it, a truncated capture and a complete one look identical.
    state: session.state,
  };
}

// ── Agent task lifecycle ─────────────────────────────────────────────────

const AGENT_DEFAULT_MAX_TURNS = 24;
const AGENT_DEFAULT_WALL_MS = 300000;

function stopAgent(agent) {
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
        broadcast(sockets, {
          ...base,
          type: 'agent.tool_result',
          toolUseId: block.tool_use_id,
          // Success arrives as `null`, not `false` -- only an explicit true is a
          // failure.
          isError: block.is_error === true,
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

function writeAgentMcpConfig({ repoRoot, resourcesPath, userDataPath, agentId, session, endpoint, token }) {
  const invocation = cliCommand(repoRoot, resourcesPath);
  const configPath = path.join(userDataPath, `agent_mcp_${agentId}.json`);

  const config = {
    mcpServers: {
      probex: {
        type: 'stdio',
        command: invocation.command,
        args: [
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
        ],
        env: {
          // The token goes through the environment rather than argv: argv is
          // world-readable via `ps` on a shared machine.
          PROBEX_SESSION_TOKEN: token,
          PYTHONUNBUFFERED: '1',
        },
        // Without this the tool schemas are deferred behind a tool-search call,
        // which costs a turn out of the budget before any real work starts.
        alwaysLoad: true,
      },
    },
  };

  fs.writeFileSync(configPath, `${JSON.stringify(config, null, 2)}\n`, 'utf8');
  return configPath;
}

function startAgentTask({ repoRoot, resourcesPath, userDataPath, sessions, sockets, agents, endpoint, token, body }) {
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
    env: { ...process.env, NO_COLOR: '1' },
    stdio: ['pipe', 'pipe', 'pipe'],
  });

  const agent = {
    agentId,
    sessionId,
    child,
    startedAt: Date.now(),
    wallMs,
    toolCalls: [],
    maxToolCalls: maxTurns * 4,
    result: null,
    configPath,
    _streamBuffer: '',
    _budgetExceeded: null,
  };
  agents.set(agentId, agent);

  const cleanup = () => {
    fs.promises.unlink(configPath).catch(() => {});
  };

  child.stdout.on('data', (chunk) => {
    consumeAgentStream(agent, chunk, (event) => mapAgentStreamEvent(agent, event, sockets));
  });

  child.stderr.on('data', (chunk) => {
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
    if (agent._budgetTimer) {
      clearTimeout(agent._budgetTimer);
      agent._budgetTimer = null;
    }
    // The run's own verdict counts, not just its exit code: the CLI reports a
    // failed conversation in the final `result` event and still exits 0, so
    // trusting the code alone would file a broken run as a finished one.
    const reportedFailure = agent.result?.is_error === true;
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
          : (reportedFailure ? 'AI 任务以失败结束，会话已交还。请查看上方输出。' : '')),
      elapsedMs: Date.now() - agent.startedAt,
      toolCalls: agent.toolCalls,
      summary: String(agent.result?.result || ''),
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
    flowControl: session.flowControl,
    startedAt: session.startedAt,
    lastError: session.lastError || '',
  };
  if (session.type === 'ssh') {
    base.host = session.host;
    base.sshPort = session.sshPort;
    base.username = session.username;
    base.command = session.command;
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
      rawInputEnabled: true,
      autoOpenAtPanel: true,
      atPanelVisible: false,
      highlightRulesCollapsed: true,
      scrollback: DEFAULT_WEBVIEW_SCROLLBACK,
      fontSize: DEFAULT_WEBVIEW_FONT_SIZE,
      trackWindowSize: DEFAULT_TRACK_WINDOW_SIZE,
      trackReportDir: '',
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
      highlightRules: sanitizeHighlightRules(settingsProfile.highlightRules),
      scrollback: clampScrollback(settingsProfile.scrollback),
      fontSize: clampWebviewFontSize(settingsProfile.fontSize),
      trackWindowSize: clampTrackWindowSize(settingsProfile.trackWindowSize),
      trackReportDir: String(settingsProfile.trackReportDir || '').trim(),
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
function clampTrackWindowSize(value) {
  if (value === undefined || value === null || value === '' || !Number.isFinite(Number(value))) {
    return DEFAULT_TRACK_WINDOW_SIZE;
  }
  return Math.min(MAX_TRACK_WINDOW_SIZE, Math.max(MIN_TRACK_WINDOW_SIZE, Math.floor(Number(value))));
}

function sanitizeBoundedNumber(value, fallback, min, max) {
  const number = Number(value);
  if (!Number.isFinite(number)) {
    return fallback;
  }
  return Math.max(min, Math.min(max, number));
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
  return {
    ports,
    groups,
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
  const command = String(body.command || 'exec "${SHELL:-/bin/sh}" -l');
  const sessionId = `ssh_${Date.now().toString(36)}_${crypto.randomBytes(3).toString('hex')}`;
  const promptLogin = body.promptLogin === true && !String(body.username || '').trim();
  const session = {
    sessionId,
    type: 'ssh',
    state: 'connecting',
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
  args.push(target, command);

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
    const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk), 'utf8');
    const wasConnecting = session.state === 'connecting';
    if (session._connectTimer) { clearTimeout(session._connectTimer); session._connectTimer = null; }
    session.state = 'connected';
    const text = buffer.toString('utf8');
    session.logText += text;
    updateSshPasswordPromptState(session, text);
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
  const stdout = await runCli(repoRoot, resourcesPath, args, { timeout: transferTimeoutMs(body) });
  return { ok: true, output: stripAnsi(stdout) };
}

async function sftpDownload(repoRoot, resourcesPath, body, sessions = new Map()) {
  const host = requiredString(body.host, 'host');
  const remotePath = requiredString(body.remotePath, 'remotePath');
  const localPath = requiredString(body.localPath, 'localPath');
  const args = ['tool', 'sftp', 'download', host, remotePath, localPath];
  addSftpArgs(args, body, sessions);
  const stdout = await runCli(repoRoot, resourcesPath, args, { timeout: transferTimeoutMs(body) });
  return { ok: true, output: stripAnsi(stdout) };
}

async function sftpDelete(repoRoot, resourcesPath, body, sessions = new Map()) {
  const host = requiredString(body.host, 'host');
  const remotePath = requiredString(body.remotePath, 'remotePath');
  const args = ['tool', 'sftp', 'delete', host, remotePath];
  addSftpArgs(args, body, sessions);
  const stdout = await runCli(repoRoot, resourcesPath, args);
  return { ok: true, output: stripAnsi(stdout) };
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
  } else if (!body.password && !body.keyFile && activeSsh?.type === 'ssh' && activeSsh.sshPassword) {
    args.push('--password', activeSsh.sshPassword);
  }
  if (body.strictHostKeyChecking === false || body.strictHostKeyChecking === 'false') {
    args.push('--no-strict-host-key-checking');
  }
}

async function sshRemotePwd(session) {
  if (!session.controlPath || !fs.existsSync(session.controlPath)) {
    throw new Error('No SSH ControlMaster socket available for this session');
  }
  const args = [
    '-p', String(session.sshPort || 22),
    '-S', session.controlPath,
    '-o', 'BatchMode=yes',
    '-o', 'StrictHostKeyChecking=no',
    '-o', 'ConnectTimeout=5',
    `${session.username}@${session.host}`,
    'pwd',
  ];
  const stdout = await new Promise((resolve, reject) => {
    const child = cp.spawn('ssh', args, {
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
    });
    let out = '';
    let err = '';
    child.stdout.on('data', (chunk) => { out += chunk.toString('utf8'); });
    child.stderr.on('data', (chunk) => { err += chunk.toString('utf8'); });
    child.on('close', (code) => {
      if (code === 0) { resolve(out.trim()); }
      else { reject(new Error(err.trim() || `ssh pwd exited with code ${code}`)); }
    });
    child.on('error', reject);
  });
  return stdout || '/';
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

module.exports = { createAppServer };

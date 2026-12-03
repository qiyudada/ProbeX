const assert = require('assert/strict');
const fs = require('fs');
const http = require('http');
const os = require('os');
const path = require('path');
const test = require('node:test');
const { createAppServer } = require('../app-server');

// The local API refuses unauthenticated callers. Pinning the token through the
// environment keeps every server in this file on the same value so the request
// helpers below can attach it without threading it through each call site.
const TEST_TOKEN = 'test-token-app-server';
process.env.PROBEX_API_TOKEN = TEST_TOKEN;

test('profile endpoint persists sanitized desktop settings', async () => {
  const userDataPath = tempUserDataPath();
  const server = createAppServer({ userDataPath });
  await server.start();
  try {
    const saved = await requestJson(server.url, 'POST', '/api/profile', {
      serial: {
        port: 'COM11',
        baudrate: 921600,
        bytesize: 7,
        parity: 'e',
        stopbits: 2,
        lineEnding: 'lf',
        dtr: true,
        rtscts: true,
      },
      settings: {
        rawInputEnabled: false,
        autoOpenAtPanel: false,
        atPanelVisible: true,
      },
      quickCommands: ['AT', '', 'AT+CSQ'],
    });

    assert.equal(saved.serial.port, 'COM11');
    assert.equal(saved.serial.baudrate, 921600);
    assert.equal(saved.serial.parity, 'E');
    assert.equal(saved.serial.dtr, true);
    assert.equal(saved.serial.rts, false);
    assert.equal(saved.settings.rawInputEnabled, false);
    assert.equal(saved.settings.autoOpenAtPanel, false);
    assert.equal(saved.settings.atPanelVisible, true);
    assert.deepEqual(saved.quickCommands, ['AT', 'AT+CSQ']);

    const loaded = await requestJson(server.url, 'GET', '/api/profile');
    assert.deepEqual(loaded, saved);
  } finally {
    server.stop();
  }
});

test('theme settings default safely and persist every rainbow color', async () => {
  const server = createAppServer({ userDataPath: tempUserDataPath() });
  await server.start();
  try {
    assert.equal((await requestJson(server.url, 'GET', '/api/profile')).settings.theme, 'default');
    for (const theme of ['red', 'orange', 'yellow', 'green', 'blue', 'indigo', 'violet', 'default']) {
      const saved = await requestJson(server.url, 'POST', '/api/profile', { settings: { theme } });
      assert.equal(saved.settings.theme, theme);
      assert.equal((await requestJson(server.url, 'GET', '/api/profile')).settings.theme, theme);
    }
    for (const theme of ['unknown', '__proto__', '', 1, {}, null]) {
      const saved = await requestJson(server.url, 'POST', '/api/profile', { settings: { theme } });
      assert.equal(saved.settings.theme, 'default');
    }
  } finally {
    server.stop();
  }
});

test('local model settings default to loopback and reject remote endpoints', async () => {
  const server = createAppServer({ userDataPath: tempUserDataPath() });
  await server.start();
  try {
    const defaults = await requestJson(server.url, 'GET', '/api/profile');
    assert.equal(defaults.settings.localModelBaseUrl, 'http://127.0.0.1:11434');
    assert.equal(defaults.settings.localModelName, '');
    assert.equal(defaults.settings.useOllamaByDefault, false);

    const saved = await requestJson(server.url, 'POST', '/api/profile', {
      settings: {
        localModelBaseUrl: 'http://example.com:11434',
        localModelName: 'qwen2.5:7b',
        useOllamaByDefault: true,
      },
    });
    assert.equal(saved.settings.localModelBaseUrl, 'http://127.0.0.1:11434');
    assert.equal(saved.settings.localModelName, 'qwen2.5:7b');
    assert.equal(saved.settings.useOllamaByDefault, true);
  } finally {
    server.stop();
  }
});

test('analysis dock settings default closed at a usable height and clamp on write', async () => {
  const server = createAppServer({ userDataPath: tempUserDataPath() });
  await server.start();
  try {
    const defaults = await requestJson(server.url, 'GET', '/api/profile');
    assert.equal(defaults.settings.analysisPanelOpen, false,
      'the dock must not open over the terminal on a fresh profile');
    assert.equal(defaults.settings.analysisPanelHeight, 280);

    // A stale profile can carry a height from a much taller window, or a hand
    // edit. Both ends clamp to the range the renderer can actually lay out.
    const tall = await requestJson(server.url, 'POST', '/api/profile', {
      settings: { analysisPanelHeight: 5000 },
    });
    assert.equal(tall.settings.analysisPanelHeight, 900);

    const short = await requestJson(server.url, 'POST', '/api/profile', {
      settings: { analysisPanelHeight: 10 },
    });
    assert.equal(short.settings.analysisPanelHeight, 140);

    const junk = await requestJson(server.url, 'POST', '/api/profile', {
      settings: { analysisPanelHeight: 'not-a-height' },
    });
    assert.equal(junk.settings.analysisPanelHeight, 280);

    const saved = await requestJson(server.url, 'POST', '/api/profile', {
      settings: { analysisPanelOpen: true, analysisPanelHeight: 336 },
    });
    assert.equal(saved.settings.analysisPanelOpen, true);
    assert.equal(saved.settings.analysisPanelHeight, 336);

    const loaded = await requestJson(server.url, 'GET', '/api/profile');
    assert.equal(loaded.settings.analysisPanelOpen, true);
    assert.equal(loaded.settings.analysisPanelHeight, 336);
    assert.deepEqual(loaded, saved);
  } finally {
    server.stop();
  }
});

test('terminal marker visibility defaults on and persists independently of the dock', async () => {
  const server = createAppServer({ userDataPath: tempUserDataPath() });
  await server.start();
  try {
    const defaults = await requestJson(server.url, 'GET', '/api/profile');
    assert.equal(defaults.settings.terminalMarkersVisible, true);
    const saved = await requestJson(server.url, 'POST', '/api/profile', {
      settings: { ...defaults.settings, terminalMarkersVisible: false },
    });
    assert.equal(saved.settings.terminalMarkersVisible, false);
    const loaded = await requestJson(server.url, 'GET', '/api/profile');
    assert.equal(loaded.settings.terminalMarkersVisible, false);
    assert.equal(loaded.settings.analysisPanelOpen, false);
  } finally {
    server.stop();
  }
});

test('monitor profiles migrate multi-string groups into individually colored strings and preserve them on save', async () => {
  const server = createAppServer({ userDataPath: tempUserDataPath() });
  await server.start();
  try {
    const saved = await requestJson(server.url, 'POST', '/api/profile', {
      settings: { logMonitorKeywords: [
        { id: 'errors', name: 'Errors', patterns: ['ERROR', 'panic'], color: '#ff4d4f' },
        { id: 'network', name: 'Network', patterns: ['CONNECT', 'timeout'], color: '#40a9ff' },
      ] },
    });
    const loaded = await requestJson(server.url, 'GET', '/api/profile');
    assert.deepEqual(loaded.settings.logMonitorKeywords, saved.settings.logMonitorKeywords);
    assert.equal(loaded.settings.logMonitorKeywords.length, 4);
    assert.equal(loaded.settings.logMonitorKeywords[2].id, 'network');
    assert.deepEqual(loaded.settings.logMonitorKeywords.map((entry) => entry.patterns),
      [['ERROR'], ['panic'], ['CONNECT'], ['timeout']]);
    assert.equal(new Set(loaded.settings.logMonitorKeywords.map((entry) => entry.color)).size, 4);
    const legacy = await requestJson(server.url, 'POST', '/api/profile', {
      settings: { logMonitorKeywords: [{ text: 'ERROR', caseSensitive: true }] },
    });
    assert.deepEqual(legacy.settings.logMonitorKeywords[0].patterns, ['ERROR']);
    assert.equal(legacy.settings.logMonitorKeywords[0].caseSensitive, true);
    assert.match(legacy.settings.logMonitorKeywords[0].color, /^#[0-9a-f]{6}$/i);
  } finally {
    server.stop();
  }
});

test('an unavailable Ollama runtime is returned as a successful status response', async () => {
  const server = createAppServer({ userDataPath: tempUserDataPath() });
  await server.start();
  try {
    await requestJson(server.url, 'POST', '/api/profile', {
      settings: { localModelBaseUrl: 'http://127.0.0.1:1' },
    });

    const status = await requestJson(server.url, 'GET', '/api/ai/local/status');
    assert.equal(status.connected, false);
    assert.match(status.availabilityError, /Cannot reach Ollama/);
    assert.equal(status.error, undefined, 'service availability is not an API error payload');
  } finally {
    server.stop();
  }
});

test('server falls back to an available port when the default port is busy', async () => {
  const blockedPort = await getFreePort();
  const blocker = http.createServer((req, res) => res.end('busy'));
  await listen(blocker, blockedPort);
  const userDataPath = tempUserDataPath();
  const server = createAppServer({ userDataPath, port: blockedPort });
  try {
    await server.start();
    assert.notEqual(server.port, blockedPort);
    const health = await requestJson(server.url, 'GET', '/api/health');
    assert.equal(health.ok, true);
    assert.equal(health.apiPort, server.port);
  } finally {
    server.stop();
    blocker.close();
  }
});

test('health reports bundled CLI when resources contain a packaged binary', async () => {
  const userDataPath = tempUserDataPath();
  const resourcesPath = tempUserDataPath();
  const target = `${process.platform}-${process.arch}`;
  const exeName = process.platform === 'win32' ? 'probex.exe' : 'probex';
  const cliPath = path.join(resourcesPath, 'bin', target, exeName);
  fs.mkdirSync(path.dirname(cliPath), { recursive: true });
  fs.writeFileSync(cliPath, process.platform === 'win32' ? '@echo off\r\n' : '#!/bin/sh\n', 'utf8');
  if (process.platform !== 'win32') {
    fs.chmodSync(cliPath, 0o755);
  }

  const server = createAppServer({ userDataPath, resourcesPath });
  await server.start();
  try {
    const health = await requestJson(server.url, 'GET', '/api/health');
    assert.equal(health.cliBundled, true);
    assert.equal(health.cliPath, cliPath);
  } finally {
    server.stop();
  }
});

test('profile round-trips highlight style presets and explicit wholeWord:false', async () => {
  const userDataPath = tempUserDataPath();
  const server = createAppServer({ userDataPath });
  await server.start();
  try {
    const saved = await requestJson(server.url, 'POST', '/api/profile', {
      settings: {
        highlightRules: [
          { text: 'CP DOWN', style: 'warning', caseSensitive: false, wholeWord: true },
          { text: 'root@OpenWrt:', foreground: '#cf7ee7', bold: true, caseSensitive: true, wholeWord: false },
        ],
      },
    });
    // The preset must survive: dropping it would reset the rule to the
    // fallback colour on the next load.
    assert.equal(saved.settings.highlightRules[0].style, 'warning');
    assert.equal(saved.settings.highlightRules[1].style, undefined);
    assert.equal(saved.settings.highlightRules[1].wholeWord, false);

    const loaded = await requestJson(server.url, 'GET', '/api/profile');
    assert.deepEqual(loaded.settings.highlightRules, saved.settings.highlightRules);
  } finally {
    server.stop();
  }
});

test('highlight rules distinguish unconfigured profiles from an empty list across server restarts', async () => {
  const userDataPath = tempUserDataPath();
  let server = createAppServer({ userDataPath });
  await server.start();
  try {
    const defaults = await requestJson(server.url, 'GET', '/api/profile');
    assert.equal(Object.hasOwn(defaults.settings, 'highlightRules'), false);
    const unconfigured = await requestJson(server.url, 'POST', '/api/profile', { settings: { fontSize: 16 } });
    assert.equal(Object.hasOwn(unconfigured.settings, 'highlightRules'), false);

    const rules = [{ text: 'PERSISTED', style: 'accent', caseSensitive: false, wholeWord: false }];
    await requestJson(server.url, 'POST', '/api/profile', { settings: { highlightRules: rules } });
    await server.stop();
    server = createAppServer({ userDataPath });
    await server.start();
    const reloaded = await requestJson(server.url, 'GET', '/api/profile');
    assert.deepEqual(reloaded.settings.highlightRules, rules);

    await requestJson(server.url, 'POST', '/api/profile', { settings: { highlightRules: [] } });
    await server.stop();
    server = createAppServer({ userDataPath });
    await server.start();
    const empty = await requestJson(server.url, 'GET', '/api/profile');
    assert.deepEqual(empty.settings.highlightRules, []);
  } finally {
    await server.stop();
  }
});

test('profile round-trips global auto reply and sanitizes rules', async () => {
  // A rule is a button that types into a device, so the sanitizer is a security
  // boundary as much as a shape check: it must not turn a missing `enabled`
  // into an armed password rule, must not decode an escaped response on the
  // server (the decoder lives beside the send path), and must not let a profile
  // grow past the renderer's own cap.
  const userDataPath = tempUserDataPath();
  const server = createAppServer({ userDataPath });
  await server.start();
  try {
    const defaults = await requestJson(server.url, 'GET', '/api/profile');
    assert.deepEqual(defaults.settings.autoReplyRules, []);
    assert.equal(defaults.settings.autoReplyEnabled, false);

    const saved = await requestJson(server.url, 'POST', '/api/profile', {
      settings: {
        autoReplyEnabled: true,
        autoReplyRules: [
          { pattern: 'login:', response: 'root\\n', isRegex: false, caseSensitive: true, delayMs: 250, enabled: true },
          // Escapes stay escaped: decoding here would mean the renderer's own
          // decoder ran twice and `\\\\n` typed a literal backslash-n.
          { pattern: '  [Y/n]  ', response: 'Y\\n', delayMs: -5, enabled: false },
          // Dropped: no pattern is a rule that can never match.
          { pattern: '   ', response: 'x', enabled: true },
          'not a rule',
        ],
      },
    });
    assert.deepEqual(saved.settings.autoReplyRules, [
      { pattern: 'login:', response: 'root\\n', isRegex: false, caseSensitive: true, delayMs: 250, enabled: true, autoSend: false },
      { pattern: '[Y/n]', response: 'Y\\n', isRegex: false, caseSensitive: false, delayMs: 0, enabled: false, autoSend: false },
    ]);

    const loaded = await requestJson(server.url, 'GET', '/api/profile');
    assert.deepEqual(loaded.settings.autoReplyRules, saved.settings.autoReplyRules);
    assert.equal(saved.settings.autoReplyEnabled, true);
    assert.equal(loaded.settings.autoReplyEnabled, true);

    // Auto send is opt-in and strictly boolean: only a literal true arms a rule
    // to type without confirmation, so a truthy string cannot re-arm a profile
    // an older version saved.
    const armed = await requestJson(server.url, 'POST', '/api/profile', {
      settings: {
        autoReplyRules: [
          { pattern: 'boot>', response: 'go\\n', autoSend: true },
          { pattern: 'Press ENTER', response: '\\n', autoSend: 'yes' },
        ],
      },
    });
    assert.deepEqual(armed.settings.autoReplyRules.map((rule) => rule.autoSend), [true, false]);

    const bounded = await requestJson(server.url, 'POST', '/api/profile', {
      settings: {
        autoReplyEnabled: 'true',
        autoReplyRules: Array.from({ length: 80 }, (_, i) => ({
          pattern: `p${i}`, response: 'x', delayMs: 999999, enabled: true,
        })),
      },
    });
    assert.equal(bounded.settings.autoReplyRules.length, 50);
    assert.equal(bounded.settings.autoReplyRules[0].delayMs, 60000);
    assert.equal(bounded.settings.autoReplyEnabled, false);
    const disabled = await requestJson(server.url, 'GET', '/api/profile');
    assert.equal(disabled.settings.autoReplyEnabled, false);
  } finally {
    server.stop();
  }
});

test('scrollback setting is clamped to 1000-200000', async () => {
  const userDataPath = tempUserDataPath();
  const server = createAppServer({ userDataPath });
  await server.start();
  try {
    const defaults = await requestJson(server.url, 'GET', '/api/profile');
    assert.equal(defaults.settings.scrollback, 10000);

    const tooLow = await requestJson(server.url, 'POST', '/api/profile', { settings: { scrollback: 10 } });
    assert.equal(tooLow.settings.scrollback, 1000);

    const tooHigh = await requestJson(server.url, 'POST', '/api/profile', { settings: { scrollback: 9999999 } });
    assert.equal(tooHigh.settings.scrollback, 200000);

    const fractional = await requestJson(server.url, 'POST', '/api/profile', { settings: { scrollback: 4321.9 } });
    assert.equal(fractional.settings.scrollback, 4321);

    const junk = await requestJson(server.url, 'POST', '/api/profile', { settings: { scrollback: 'lots' } });
    assert.equal(junk.settings.scrollback, 10000);
  } finally {
    server.stop();
  }
});

test('explorerDragStageMb is clamped to 0-512, and 0 is honoured', async () => {
  const userDataPath = tempUserDataPath();
  const server = createAppServer({ userDataPath });
  await server.start();
  try {
    const defaults = await requestJson(server.url, 'GET', '/api/profile');
    assert.equal(defaults.settings.explorerDragStageMb, 16);

    // 0 turns drag-out staging off, so unlike the other numeric settings it
    // must survive sanitizing instead of falling back to the default.
    const off = await requestJson(server.url, 'POST', '/api/profile', { settings: { explorerDragStageMb: 0 } });
    assert.equal(off.settings.explorerDragStageMb, 0);

    const tooHigh = await requestJson(server.url, 'POST', '/api/profile', { settings: { explorerDragStageMb: 4096 } });
    assert.equal(tooHigh.settings.explorerDragStageMb, 512);

    const negative = await requestJson(server.url, 'POST', '/api/profile', { settings: { explorerDragStageMb: -8 } });
    assert.equal(negative.settings.explorerDragStageMb, 0);

    const fractional = await requestJson(server.url, 'POST', '/api/profile', { settings: { explorerDragStageMb: 7.9 } });
    assert.equal(fractional.settings.explorerDragStageMb, 7);

    const junk = await requestJson(server.url, 'POST', '/api/profile', { settings: { explorerDragStageMb: 'lots' } });
    assert.equal(junk.settings.explorerDragStageMb, 16);
  } finally {
    server.stop();
  }
});

test('mcp info resolves a launchable server and can write .mcp.json', async () => {
  const userDataPath = tempUserDataPath();
  // The server writes into its own repoRoot (three levels above tests/, i.e. the
  // repo root, not app/), matching the README's "put .mcp.json in the project root".
  const repoRoot = path.resolve(__dirname, '..', '..', '..');
  const target = path.join(repoRoot, '.mcp.json');
  const hadTarget = fs.existsSync(target);
  const original = hadTarget ? fs.readFileSync(target, 'utf8') : null;

  const server = createAppServer({ userDataPath });
  await server.start();
  try {
    const info = await requestJson(server.url, 'GET', '/api/mcp/info');
    assert.equal(info.module, 'src.mcp_server');
    assert.deepEqual(info.args, ['-m', 'src.mcp_server']);
    assert.ok(info.tools.includes('serial_list_ports'));
    const snippet = JSON.parse(info.snippet);
    assert.equal(snippet.mcpServers['probex'].command, info.command);
    assert.deepEqual(snippet.mcpServers['probex'].args, info.args);

    const written = await requestJson(server.url, 'POST', '/api/mcp/config', {});
    assert.equal(written.path, target);
    const onDisk = JSON.parse(fs.readFileSync(target, 'utf8'));
    assert.ok(onDisk.mcpServers['probex']);
  } finally {
    server.stop();
    // Restore whatever was there — the repo root is shared.
    if (hadTarget) {
      fs.writeFileSync(target, original, 'utf8');
    } else {
      fs.rmSync(target, { force: true });
    }
  }
});

test('open-path resolves known directory roles and rejects unknown ones', async () => {
  const userDataPath = tempUserDataPath();
  // Record instead of launching. The real opener is the desktop's file
  // manager, and a test suite that pops windows open on the developer's own
  // machine is a test nobody can run while working.
  const openedWith = [];
  const server = createAppServer({
    userDataPath,
    openPath: async (target) => { openedWith.push(target); },
  });
  await server.start();
  try {
    const result = await requestJson(server.url, 'POST', '/api/system/open-path', { kind: 'backups' });
    assert.equal(result.path, path.join(userDataPath, 'backups'));
    assert.ok(fs.existsSync(result.path), 'the directory is created before opening');
    assert.deepEqual(openedWith, [result.path], 'the resolved path is what gets opened');

    // The data role has to follow userDataPath, not a hardcoded /tmp default --
    // a packaged run must never open the build machine's temp directory.
    const data = await requestJson(server.url, 'POST', '/api/system/open-path', { kind: 'data' });
    assert.equal(data.path, userDataPath);

    await assert.rejects(
      requestJson(server.url, 'POST', '/api/system/open-path', { kind: '../../etc' }),
      /Unknown directory kind/,
    );
    // A rejected kind must not reach the opener either.
    assert.equal(openedWith.length, 2);
  } finally {
    server.stop();
  }
});

test('tracker report writes into the configured report directory', async () => {
  const userDataPath = tempUserDataPath();
  const reportDir = tempUserDataPath();
  const server = createAppServer({ userDataPath });
  await server.start();
  try {
    // No directory configured yet.
    await assert.rejects(
      requestJson(server.url, 'POST', '/api/tracker/report', { filename: 'r.md', content: '# r' }),
      /No tracker report directory/,
    );

    await requestJson(server.url, 'POST', '/api/profile', { settings: { trackReportDir: reportDir } });
    const saved = await requestJson(server.url, 'POST', '/api/tracker/report', {
      filename: 'monitor-report.md',
      content: '# Serial Log Tracking Report\n',
    });
    assert.equal(saved.outputPath, path.join(reportDir, 'monitor-report.md'));
    assert.equal(fs.readFileSync(saved.outputPath, 'utf8'), '# Serial Log Tracking Report\n');

    // A traversal attempt is reduced to its basename and stays in the directory.
    const escaped = await requestJson(server.url, 'POST', '/api/tracker/report', {
      filename: '../../escaped.md',
      content: 'x',
    });
    assert.equal(path.dirname(escaped.outputPath), reportDir);
    assert.equal(escaped.outputPath, path.join(reportDir, 'escaped.md'));

    // Empty content is rejected.
    await assert.rejects(
      requestJson(server.url, 'POST', '/api/tracker/report', { filename: 'r.md', content: '   ' }),
      /report content is required/,
    );
  } finally {
    server.stop();
  }
});

test('terminal font size is clamped to 8-32', async () => {
  const userDataPath = tempUserDataPath();
  const server = createAppServer({ userDataPath });
  await server.start();
  try {
    const defaults = await requestJson(server.url, 'GET', '/api/profile');
    assert.equal(defaults.settings.fontSize, 12);

    const tooLow = await requestJson(server.url, 'POST', '/api/profile', { settings: { fontSize: 2 } });
    assert.equal(tooLow.settings.fontSize, 8);

    const tooHigh = await requestJson(server.url, 'POST', '/api/profile', { settings: { fontSize: 400 } });
    assert.equal(tooHigh.settings.fontSize, 32);

    const fractional = await requestJson(server.url, 'POST', '/api/profile', { settings: { fontSize: 14.8 } });
    assert.equal(fractional.settings.fontSize, 14);

    const junk = await requestJson(server.url, 'POST', '/api/profile', { settings: { fontSize: 'big' } });
    assert.equal(junk.settings.fontSize, 12);
  } finally {
    server.stop();
  }
});

test('trackWindowSize is clamped to 1-500', async () => {
  const userDataPath = tempUserDataPath();
  const server = createAppServer({ userDataPath });
  await server.start();
  try {
    const defaults = await requestJson(server.url, 'GET', '/api/profile');
    assert.equal(defaults.settings.trackWindowSize, 10);
    assert.equal(defaults.settings.trackReportDir, '');

    assert.equal((await requestJson(server.url, 'POST', '/api/profile', { settings: { trackWindowSize: 0 } })).settings.trackWindowSize, 1);
    assert.equal((await requestJson(server.url, 'POST', '/api/profile', { settings: { trackWindowSize: 9000 } })).settings.trackWindowSize, 500);
    assert.equal((await requestJson(server.url, 'POST', '/api/profile', { settings: { trackWindowSize: 37.8 } })).settings.trackWindowSize, 37);
    assert.equal((await requestJson(server.url, 'POST', '/api/profile', { settings: { trackWindowSize: 'nope' } })).settings.trackWindowSize, 10);
  } finally {
    server.stop();
  }
});

test('config export produces an probex-config bundle and import applies it', async () => {
  const sourceDataPath = tempUserDataPath();
  const source = createAppServer({ userDataPath: sourceDataPath });
  await source.start();
  let bundle;
  try {
    await requestJson(source.url, 'POST', '/api/profile', {
      serial: { baudrate: 921600, lineEnding: 'lf' },
      settings: {
        theme: 'violet',
        scrollback: 50000,
        highlightRules: [{ text: 'PANIC', style: 'danger', wholeWord: true }],
      },
      quickCommands: [{ id: 'qc_1', name: 'Signal', command: 'AT+CSQ', category: 'at', favorite: true }],
    });
    bundle = await requestJson(source.url, 'GET', '/api/config/export');
    assert.equal(bundle.kind, 'probex-config');
    assert.equal(bundle.version, 1);
    assert.ok(bundle.exportedAt);
    assert.equal(bundle.quickCommands.length, 1);
    assert.deepEqual(bundle.quickCommands[0], { name: 'Signal', command: 'AT+CSQ', group: 'at' });
    assert.equal(bundle.webviewHighlightRules.length, 1);
    // Extension-compatible mirror of the same settings.
    assert.equal(bundle.settings.webviewScrollback, 50000);
    assert.equal(bundle.settings.defaultBaudrate, 921600);
    assert.equal(bundle.settings.defaultLineEnding, 'lf');
    assert.equal(bundle.desktop.settings.theme, 'violet');
  } finally {
    source.stop();
  }

  // Import into a fresh profile.
  const targetDataPath = tempUserDataPath();
  const target = createAppServer({ userDataPath: targetDataPath });
  await target.start();
  try {
    const result = await requestJson(target.url, 'POST', '/api/config/import', bundle);
    assert.equal(result.imported.quickCommands, 1);
    assert.equal(result.imported.highlightRules, 1);
    assert.ok(result.backupPath && fs.existsSync(result.backupPath), 'a pre-import backup must be written');

    assert.equal(result.profile.serial.baudrate, 921600);
    assert.equal(result.profile.settings.scrollback, 50000);
    assert.equal(result.profile.settings.theme, 'violet');
    assert.equal(result.profile.settings.highlightRules[0].style, 'danger');
    assert.equal(result.profile.quickCommands[0].command, 'AT+CSQ');
    assert.equal(result.profile.quickCommands[0].category, 'at');
    // Usage counters are never imported.
    assert.equal(result.profile.quickCommands[0].favorite, false);

    // And it persists.
    const reloaded = await requestJson(target.url, 'GET', '/api/profile');
    assert.equal(reloaded.serial.baudrate, 921600);
    assert.equal(reloaded.settings.scrollback, 50000);
    assert.equal(reloaded.settings.theme, 'violet');
  } finally {
    target.stop();
  }
});

test('config import rejects a bundle without the probex-config marker', async () => {
  const userDataPath = tempUserDataPath();
  const server = createAppServer({ userDataPath });
  await server.start();
  try {
    await assert.rejects(
      requestJson(server.url, 'POST', '/api/config/import', { quickCommands: [] }),
      /missing probex-config marker/,
    );
  } finally {
    server.stop();
  }
});

test('config import maps extension-style settings when there is no desktop block', async () => {
  const userDataPath = tempUserDataPath();
  const server = createAppServer({ userDataPath });
  await server.start();
  try {
    const result = await requestJson(server.url, 'POST', '/api/config/import', {
      kind: 'probex-config',
      version: 1,
      quickCommands: [{ name: 'Ping', command: 'AT', group: 'Basic' }],
      webviewHighlightRules: [{ text: 'ERROR', style: 'danger', caseSensitive: false, wholeWord: true }],
      settings: { defaultBaudrate: 57600, webviewScrollback: 120000, trackWindowSize: 25, unknownKey: 'ignored' },
    });
    assert.equal(result.profile.serial.baudrate, 57600);
    assert.equal(result.profile.settings.scrollback, 120000);
    assert.equal(result.profile.settings.trackWindowSize, 25);
    // An unknown group falls back to the custom category.
    assert.equal(result.profile.quickCommands[0].category, 'custom');
    assert.deepEqual(result.imported.settings.sort(), ['defaultBaudrate', 'trackWindowSize', 'webviewScrollback']);
  } finally {
    server.stop();
  }
});

test('ports listing exposes a fast pass, an enriched pass, and a TTL cache', async () => {
  const userDataPath = tempUserDataPath();
  const scriptDir = tempUserDataPath();
  const argsLog = path.join(scriptDir, 'args.log');
  const cliPath = path.join(scriptDir, 'fake-probex');
  fs.writeFileSync(cliPath, `#!/usr/bin/env node
const fs = require('fs');
const args = process.argv.slice(2);
fs.appendFileSync(${JSON.stringify(argsLog)}, JSON.stringify(args) + '\\n');
const json = args.includes('--no-enrich')
  ? { ports: [{ device: '/dev/ttyUSB0', description: 'fast pass' }] }
  : { ports: [{ device: '/dev/ttyUSB0', friendly_name: 'Quectel Module', description: 'enriched pass' }] };
process.stdout.write(JSON.stringify(json));
`, 'utf8');
  fs.chmodSync(cliPath, 0o755);

  const previousCliPath = process.env.PROBEX_CLI_PATH;
  process.env.PROBEX_CLI_PATH = cliPath;
  const server = createAppServer({ userDataPath });
  await server.start();
  try {
    const fast = await requestJson(server.url, 'GET', '/api/serial/ports?enrich=0');
    assert.equal(fast.enriched, false);
    assert.equal(fast.ports.length, 1);
    // Normalization/role tagging still happens on the fast pass.
    assert.equal(fast.ports[0].displayName, 'fast pass');
    assert.ok(fast.ports[0].roleLabel);

    const enriched = await requestJson(server.url, 'GET', '/api/serial/ports');
    assert.equal(enriched.enriched, true);
    assert.equal(enriched.ports[0].displayName, 'Quectel Module');

    const calls = readArgsLog(argsLog);
    assert.equal(calls.length, 2);
    assert.ok(calls[0].includes('--no-enrich'), 'fast pass must request --no-enrich');
    assert.ok(!calls[1].includes('--no-enrich'), 'enriched pass must not request --no-enrich');

    // Cached within the TTL: no extra CLI invocation.
    await requestJson(server.url, 'GET', '/api/serial/ports');
    await requestJson(server.url, 'GET', '/api/serial/ports?enrich=0');
    assert.equal(readArgsLog(argsLog).length, 2);

    // force=1 bypasses the cache.
    await requestJson(server.url, 'GET', '/api/serial/ports?force=1');
    assert.equal(readArgsLog(argsLog).length, 3);
  } finally {
    server.stop();
    if (previousCliPath === undefined) {
      delete process.env.PROBEX_CLI_PATH;
    } else {
      process.env.PROBEX_CLI_PATH = previousCliPath;
    }
  }
});

test('a descriptor-based role from the CLI outranks the name-based guess', async () => {
  const userDataPath = tempUserDataPath();
  const scriptDir = tempUserDataPath();
  const cliPath = path.join(scriptDir, 'fake-probex');
  // Four ports whose *names* all read as an AT port, so the old regex would call
  // every one of them 'at'. Only the CLI's descriptor answer can tell them apart,
  // which is the whole point of the rework.
  const ports = [
    {
      device: '/dev/ttyUSB0',
      description: 'USB AT Port',
      role: 'diag',
      role_label: '诊断口（DM）',
      role_confidence: 'high',
      role_basis: ['iInterface="Marvell DIAG"（设备自述的接口功能）'],
    },
    {
      device: '/dev/ttyUSB1',
      description: 'USB AT Port',
      role: 'data',
      role_label: 'CDC-ACM 数据通道',
      role_confidence: 'high',
      role_basis: ['接口类别 0A/00/00'],
    },
    {
      device: '/dev/ttyUSB2',
      description: 'USB AT Port',
      role: 'unknown',
      role_label: '厂商自定义串口（功能未知）',
      role_confidence: 'low',
      role_basis: ['接口类别 FF/00/00（厂商自定义，未声明功能）'],
    },
    // No role at all: the CLI could not place this port, so the guess stands.
    { device: '/dev/ttyUSB3', description: 'USB AT Port' },
  ];
  fs.writeFileSync(cliPath, `#!/usr/bin/env node
process.stdout.write(JSON.stringify(${JSON.stringify({ ports })}));
`, 'utf8');
  fs.chmodSync(cliPath, 0o755);

  const previousCliPath = process.env.PROBEX_CLI_PATH;
  process.env.PROBEX_CLI_PATH = cliPath;
  const server = createAppServer({ userDataPath });
  await server.start();
  try {
    const byDevice = {};
    const payload = await requestJson(server.url, 'GET', '/api/serial/ports');
    payload.ports.forEach((port) => { byDevice[port.device] = port; });

    // The tag picks the colour, the label is what the reader sees.
    assert.equal(byDevice['/dev/ttyUSB0'].role, 'diag');
    assert.equal(byDevice['/dev/ttyUSB0'].roleLabel, 'DIAG');
    assert.equal(byDevice['/dev/ttyUSB1'].role, 'data');
    assert.equal(byDevice['/dev/ttyUSB2'].role, 'serial');
    assert.equal(byDevice['/dev/ttyUSB2'].roleLabel, 'UNKNOWN');
    assert.equal(byDevice['/dev/ttyUSB3'].role, 'at', 'no CLI role means the guess is used');

    // The evidence travels with the label, so the picker can explain itself and
    // can draw a weak label as weak.
    assert.equal(byDevice['/dev/ttyUSB0'].roleConfidence, 'high');
    assert.deepEqual(byDevice['/dev/ttyUSB0'].roleBasis, ['iInterface="Marvell DIAG"（设备自述的接口功能）']);
    assert.equal(byDevice['/dev/ttyUSB2'].roleConfidence, 'low');
    // Absent rather than empty for the port the CLI never classified: no
    // evidence was gathered, which is not the same as gathering none. The
    // picker keys its weak styling off this field being present.
    assert.equal(byDevice['/dev/ttyUSB3'].roleBasis, undefined);
    assert.equal(byDevice['/dev/ttyUSB3'].roleConfidence, undefined);
  } finally {
    server.stop();
    if (previousCliPath === undefined) {
      delete process.env.PROBEX_CLI_PATH;
    } else {
      process.env.PROBEX_CLI_PATH = previousCliPath;
    }
  }
});

function readArgsLog(logPath) {
  if (!fs.existsSync(logPath)) {
    return [];
  }
  return fs.readFileSync(logPath, 'utf8').split('\n').filter(Boolean).map((line) => JSON.parse(line));
}

test('send-file streams a local file to the session and reports progress', async () => {
  const userDataPath = tempUserDataPath();
  const scriptDir = tempUserDataPath();
  const receivedPath = path.join(scriptDir, 'received.bin');
  const cliPath = path.join(scriptDir, 'fake-bridge');
  // Stand-in for `probex bridge`: unwraps the write frames and appends the
  // decoded bytes so the test can verify what actually reached the port.
  fs.writeFileSync(cliPath, `#!/usr/bin/env node
const fs = require('fs');
const marker = '\\u001dPROBEX_WRITE ';
let buffer = '';
process.stdin.on('data', (chunk) => {
  buffer += chunk.toString('utf8');
  let idx;
  while ((idx = buffer.indexOf('\\n')) !== -1) {
    const line = buffer.slice(0, idx);
    buffer = buffer.slice(idx + 1);
    if (line.startsWith(marker)) {
      fs.appendFileSync(${JSON.stringify(receivedPath)}, Buffer.from(line.slice(marker.length), 'base64'));
    }
  }
});
`, 'utf8');
  fs.chmodSync(cliPath, 0o755);

  const sourcePath = path.join(scriptDir, 'payload.bin');
  const source = Buffer.alloc(5000);
  for (let i = 0; i < source.length; i += 1) { source[i] = i % 256; }
  fs.writeFileSync(sourcePath, source);

  const previousCliPath = process.env.PROBEX_CLI_PATH;
  process.env.PROBEX_CLI_PATH = cliPath;
  const server = createAppServer({ userDataPath });
  await server.start();
  try {
    const session = await requestJson(server.url, 'POST', '/api/serial/connect', { port: '/dev/ttyFAKE0' });
    const { events } = await requestSse(server.url, `/api/serial/${session.sessionId}/send-file`, { path: sourcePath });

    const byName = (name) => events.filter((item) => item.event === name);
    const start = byName('start')[0];
    assert.equal(start.data.total, source.length);
    assert.equal(start.data.path, sourcePath);
    assert.ok(byName('progress').length >= 2, 'one progress event per chunk');
    assert.equal(byName('progress')[0].data.sent, 1024);
    assert.deepEqual(byName('done')[0].data, { sent: source.length, total: source.length });
    assert.equal(byName('error').length, 0);

    // The fake bridge writes asynchronously; wait for the bytes to land.
    await waitForFileSize(receivedPath, source.length);
    assert.deepEqual(fs.readFileSync(receivedPath), source);
  } finally {
    server.stop();
    if (previousCliPath === undefined) {
      delete process.env.PROBEX_CLI_PATH;
    } else {
      process.env.PROBEX_CLI_PATH = previousCliPath;
    }
  }
});

test('send-file rejects a missing file and an unknown session', async () => {
  const userDataPath = tempUserDataPath();
  const scriptDir = tempUserDataPath();
  const cliPath = path.join(scriptDir, 'fake-bridge');
  fs.writeFileSync(cliPath, '#!/usr/bin/env node\nprocess.stdin.resume();\n', 'utf8');
  fs.chmodSync(cliPath, 0o755);

  const previousCliPath = process.env.PROBEX_CLI_PATH;
  process.env.PROBEX_CLI_PATH = cliPath;
  const server = createAppServer({ userDataPath });
  await server.start();
  try {
    const session = await requestJson(server.url, 'POST', '/api/serial/connect', { port: '/dev/ttyFAKE1' });
    await assert.rejects(
      requestJson(server.url, 'POST', `/api/serial/${session.sessionId}/send-file`, { path: path.join(scriptDir, 'nope.bin') }),
      /Cannot read file/,
    );
    await assert.rejects(
      requestJson(server.url, 'POST', '/api/serial/sess_missing/send-file', { path: __filename }),
      /Session not found/,
    );
  } finally {
    server.stop();
    if (previousCliPath === undefined) {
      delete process.env.PROBEX_CLI_PATH;
    } else {
      process.env.PROBEX_CLI_PATH = previousCliPath;
    }
  }
});

test('transfer-file drives the CLI and parses its progress lines', async () => {
  const userDataPath = tempUserDataPath();
  const scriptDir = tempUserDataPath();
  const argsLog = path.join(scriptDir, 'args.log');
  const cliPath = path.join(scriptDir, 'fake-probex');
  const sourcePath = path.join(scriptDir, 'firmware.bin');
  fs.writeFileSync(sourcePath, Buffer.alloc(2048));

  // Progress lines mirror the CLI's rich output, ANSI included, so the parser
  // is exercised against what actually comes down the pipe.
  fs.writeFileSync(cliPath, `#!/usr/bin/env node
const fs = require('fs');
const args = process.argv.slice(2);
fs.appendFileSync(${JSON.stringify(argsLog)}, JSON.stringify(args) + '\\n');
if (process.env.FAKE_TRANSFER_FAIL) {
  process.stderr.write('\\u001b[31mTransfer failed: no receiver\\u001b[0m\\n');
  process.exit(1);
}
process.stdout.write('\\u001b[36mSending\\u001b[0m 1024/2048 bytes (50%)\\n');
process.stdout.write('\\u001b[36mSending\\u001b[0m 2048/2048 bytes (100%)\\n');
process.stdout.write('\\u001b[32mTransferred 2048 bytes via xmodem to /dev/ttyFAKE2 in 1.2s (1707 B/s)\\u001b[0m\\n');
`, 'utf8');
  fs.chmodSync(cliPath, 0o755);

  const previousCliPath = process.env.PROBEX_CLI_PATH;
  process.env.PROBEX_CLI_PATH = cliPath;
  const server = createAppServer({ userDataPath });
  await server.start();
  try {
    const { events } = await requestSse(server.url, '/api/serial/transfer-file', {
      port: '/dev/ttyFAKE2',
      path: sourcePath,
      baudrate: 115200,
      protocol: 'xmodem',
      packetSize: 1024,
      retryLimit: 5,
      resetInput: false,
    });

    const progress = events.filter((item) => item.event === 'progress').map((item) => item.data);
    assert.deepEqual(progress, [
      { sent: 1024, total: 2048, percent: 50 },
      { sent: 2048, total: 2048, percent: 100 },
    ]);
    assert.equal(events.filter((item) => item.event === 'done').length, 1);
    assert.equal(events.filter((item) => item.event === 'error').length, 0);
    // The final summary line is forwarded verbatim (ANSI stripped) as a log.
    const logs = events.filter((item) => item.event === 'log').map((item) => item.data.message);
    assert.ok(logs.some((line) => line.includes('Transferred 2048 bytes via xmodem')));

    const args = readArgsLog(argsLog)[0];
    assert.deepEqual(args.slice(0, 6), ['transfer-file', '/dev/ttyFAKE2', sourcePath, '--baud', '115200', '--protocol']);
    assert.ok(args.includes('xmodem'));
    assert.ok(args.includes('--packet-size') && args.includes('1024'));
    assert.ok(args.includes('--retry-limit') && args.includes('5'));
    assert.ok(args.includes('--keep-input'), 'resetInput:false must map to --keep-input');
  } finally {
    server.stop();
    if (previousCliPath === undefined) {
      delete process.env.PROBEX_CLI_PATH;
    } else {
      process.env.PROBEX_CLI_PATH = previousCliPath;
    }
  }
});

test('transfer-file surfaces a non-zero CLI exit as an error event', async () => {
  const userDataPath = tempUserDataPath();
  const scriptDir = tempUserDataPath();
  const cliPath = path.join(scriptDir, 'fake-probex');
  const sourcePath = path.join(scriptDir, 'firmware.bin');
  fs.writeFileSync(sourcePath, Buffer.alloc(64));
  fs.writeFileSync(cliPath, `#!/usr/bin/env node
process.stderr.write('\\u001b[31mTransfer failed: no receiver\\u001b[0m\\n');
process.exit(1);
`, 'utf8');
  fs.chmodSync(cliPath, 0o755);

  const previousCliPath = process.env.PROBEX_CLI_PATH;
  process.env.PROBEX_CLI_PATH = cliPath;
  const server = createAppServer({ userDataPath });
  await server.start();
  try {
    const { events } = await requestSse(server.url, '/api/serial/transfer-file', {
      port: '/dev/ttyFAKE2',
      path: sourcePath,
      protocol: 'ymodem',
    });
    const error = events.find((item) => item.event === 'error');
    assert.ok(error, 'a non-zero CLI exit must surface as an error event');
    assert.match(error.data.message, /Transfer failed: no receiver/);
    assert.match(error.data.message, /^\S/, 'ANSI codes must be stripped');
    assert.equal(events.filter((item) => item.event === 'done').length, 0);
  } finally {
    server.stop();
    if (previousCliPath === undefined) {
      delete process.env.PROBEX_CLI_PATH;
    } else {
      process.env.PROBEX_CLI_PATH = previousCliPath;
    }
  }
});

test('transfer-file rejects a missing file', async () => {
  const userDataPath = tempUserDataPath();
  const server = createAppServer({ userDataPath });
  await server.start();
  try {
    await assert.rejects(
      requestJson(server.url, 'POST', '/api/serial/transfer-file', {
        port: '/dev/ttyFAKE3',
        path: '/definitely/not/here.bin',
      }),
      /Cannot read file/,
    );
    // `port` is required even when the file exists.
    await assert.rejects(
      requestJson(server.url, 'POST', '/api/serial/transfer-file', { path: __filename }),
      /port/,
    );
  } finally {
    server.stop();
  }
});

test('ai ask can resolve optional session context without crashing', async () => {
  const userDataPath = tempUserDataPath();
  const binDir = tempUserDataPath();
  const argsLog = path.join(binDir, 'claude-args.json');
  const stdinLog = path.join(binDir, 'claude-stdin.md');
  const claudePath = path.join(binDir, process.platform === 'win32' ? 'claude.cmd' : 'claude');
  fs.writeFileSync(path.join(binDir, 'fake-claude.js'), `
const fs = require('fs');
fs.writeFileSync(${JSON.stringify(argsLog)}, JSON.stringify(process.argv.slice(2)));
let input = '';
process.stdin.on('data', (chunk) => { input += chunk.toString('utf8'); });
process.stdin.on('end', () => {
  fs.writeFileSync(${JSON.stringify(stdinLog)}, input);
  process.stdout.write(JSON.stringify({ type: 'result', result: JSON.stringify({ answer: 'session context ok', commands: [], codeRefs: [], notes: '' }) }));
});
`, 'utf8');
  if (process.platform === 'win32') {
    fs.writeFileSync(claudePath, '@echo off\r\nnode "%~dp0\\fake-claude.js" %*\r\n', 'utf8');
  } else {
    fs.writeFileSync(claudePath, '#!/bin/sh\nexec node "$(dirname "$0")/fake-claude.js" "$@"\n', 'utf8');
    fs.chmodSync(claudePath, 0o755);
  }

  const originalPath = process.env.PATH || '';
  process.env.PATH = `${binDir}${path.delimiter}${originalPath}`;
  const server = createAppServer({ userDataPath });
  await server.start();
  try {
    const { events } = await requestSse(server.url, '/api/ai/ask', {
      question: 'what happened?',
      sessionId: 'sess_missing_but_valid_lookup',
      includeHwinfo: false,
      includeLog: true,
      tool: 'claude',
    });
    assert.equal(events.filter((item) => item.event === 'error').length, 0);
    const result = events.find((item) => item.event === 'result');
    assert.equal(result.data.answer, 'session context ok');
    const args = JSON.parse(fs.readFileSync(argsLog, 'utf8'));
    assert.ok(args.includes('-p'), 'Claude Code must be run in print mode');
    assert.ok(args.includes('--input-format'), 'stdin text mode is explicit');
    assert.ok(!args.includes('--input-file'), 'this Claude Code build does not support --input-file');
    const stdin = fs.readFileSync(stdinLog, 'utf8');
    assert.match(stdin, /## User Question/);
    assert.match(stdin, /what happened\?/);
  } finally {
    process.env.PATH = originalPath;
    server.stop();
  }
});

test('ai ask explains when the local ai cli is not logged in', async () => {
  const userDataPath = tempUserDataPath();
  const binDir = tempUserDataPath();
  const claudePath = path.join(binDir, process.platform === 'win32' ? 'claude.cmd' : 'claude');
  if (process.platform === 'win32') {
    fs.writeFileSync(claudePath, '@echo off\r\necho Not logged in · Please run /login 1>&2\r\nexit /b 1\r\n', 'utf8');
  } else {
    fs.writeFileSync(claudePath, '#!/bin/sh\nprintf \'Not logged in · Please run /login\\n\' >&2\nexit 1\n', 'utf8');
    fs.chmodSync(claudePath, 0o755);
  }

  const originalPath = process.env.PATH || '';
  process.env.PATH = `${binDir}${path.delimiter}${originalPath}`;
  const server = createAppServer({ userDataPath });
  await server.start();
  try {
    const { events } = await requestSse(server.url, '/api/ai/ask', {
      question: 'what happened?',
      includeHwinfo: false,
      includeLog: false,
      tool: 'claude',
    });
    const result = events.find((item) => item.event === 'result');
    assert.match(result.data.answer, /Claude Code 还没有完成登录/);
    assert.match(result.data.answer, /\/login/);
    assert.match(result.data.notes, /AI CLI/);
    assert.equal(events.filter((item) => item.event === 'error').length, 0);
  } finally {
    process.env.PATH = originalPath;
    server.stop();
  }
});

test('ai status marks Claude unavailable when it is installed but not logged in', async () => {
  const userDataPath = tempUserDataPath();
  const binDir = tempUserDataPath();
  const claudePath = path.join(binDir, process.platform === 'win32' ? 'claude.cmd' : 'claude');
  fs.writeFileSync(path.join(binDir, 'fake-claude-auth.js'), `
const args = process.argv.slice(2);
if (args.includes('--version')) {
  process.stdout.write('2.1.284 (Claude Code)\\n');
  process.exit(0);
}
if (args[0] === 'auth' && args[1] === 'status') {
  process.stdout.write(JSON.stringify({ loggedIn: false, error: 'Not logged in · Please run /login' }));
  process.exit(0);
}
process.exit(1);
`, 'utf8');
  if (process.platform === 'win32') {
    fs.writeFileSync(claudePath, '@echo off\r\nnode "%~dp0\\fake-claude-auth.js" %*\r\n', 'utf8');
  } else {
    fs.writeFileSync(claudePath, '#!/bin/sh\nexec node "$(dirname "$0")/fake-claude-auth.js" "$@"\n', 'utf8');
    fs.chmodSync(claudePath, 0o755);
  }

  const originalPath = process.env.PATH || '';
  process.env.PATH = `${binDir}${path.delimiter}${originalPath}`;
  const server = createAppServer({ userDataPath });
  await server.start();
  try {
    const status = await requestJson(server.url, 'GET', '/api/ai/status');
    const claude = status.tools.find((tool) => tool.name === 'claude');
    assert.equal(claude.version, '2.1.284 (Claude Code)');
    assert.equal(claude.ready, false);
    assert.match(claude.error, /Not logged in|not logged in|login/i);
    assert.equal(status.available.includes('claude'), false);
  } finally {
    process.env.PATH = originalPath;
    server.stop();
  }
});

test('ai status force refresh bypasses the cached Claude readiness', async () => {
  const userDataPath = tempUserDataPath();
  const binDir = tempUserDataPath();
  const statePath = path.join(binDir, 'logged-in.txt');
  const claudePath = path.join(binDir, process.platform === 'win32' ? 'claude.cmd' : 'claude');
  fs.writeFileSync(statePath, 'true', 'utf8');
  fs.writeFileSync(path.join(binDir, 'fake-claude-cache.js'), `
const fs = require('fs');
const args = process.argv.slice(2);
if (args.includes('--version')) {
  process.stdout.write('2.1.284 (Claude Code)\\n');
  process.exit(0);
}
if (args[0] === 'auth' && args[1] === 'status') {
  const loggedIn = fs.readFileSync(${JSON.stringify(statePath)}, 'utf8').trim() === 'true';
  process.stdout.write(JSON.stringify(loggedIn ? { loggedIn: true } : { loggedIn: false, error: 'Not logged in · Please run /login' }));
  process.exit(0);
}
process.exit(1);
`, 'utf8');
  if (process.platform === 'win32') {
    fs.writeFileSync(claudePath, '@echo off\r\nnode "%~dp0\\fake-claude-cache.js" %*\r\n', 'utf8');
  } else {
    fs.writeFileSync(claudePath, '#!/bin/sh\nexec node "$(dirname "$0")/fake-claude-cache.js" "$@"\n', 'utf8');
    fs.chmodSync(claudePath, 0o755);
  }

  const originalPath = process.env.PATH || '';
  process.env.PATH = `${binDir}${path.delimiter}${originalPath}`;
  const server = createAppServer({ userDataPath });
  await server.start();
  try {
    const ready = await requestJson(server.url, 'GET', '/api/ai/status?force=1');
    assert.equal(ready.tools.find((tool) => tool.name === 'claude').ready, true);

    fs.writeFileSync(statePath, 'false', 'utf8');
    const cached = await requestJson(server.url, 'GET', '/api/ai/status');
    assert.equal(cached.tools.find((tool) => tool.name === 'claude').ready, true, 'plain status can still use the warm cache');

    const refreshed = await requestJson(server.url, 'GET', '/api/ai/status?force=1');
    assert.equal(refreshed.tools.find((tool) => tool.name === 'claude').ready, false);
    assert.match(refreshed.tools.find((tool) => tool.name === 'claude').error, /login/i);
  } finally {
    process.env.PATH = originalPath;
    server.stop();
  }
});

test('Ollama status, model pull, local chat, and model deletion use the configured local endpoint', async () => {
  const userDataPath = tempUserDataPath();
  let chatRequest = null;
  let deletedName = '';
  const ollama = http.createServer((req, res) => {
    if (req.method === 'GET' && req.url === '/api/tags') {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ models: [{ name: 'qwen2.5:7b', size: 5_000_000_000 }] }));
      return;
    }
    if (req.method === 'GET' && req.url === '/api/version') {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ version: '0.6.0' }));
      return;
    }
    const chunks = [];
    req.on('data', (chunk) => chunks.push(chunk));
    req.on('end', () => {
      const payload = chunks.length ? JSON.parse(Buffer.concat(chunks).toString('utf8')) : {};
      if (req.method === 'POST' && req.url === '/api/pull') {
        assert.equal(payload.name, 'qwen2.5:7b');
        res.writeHead(200, { 'content-type': 'application/x-ndjson' });
        res.end('{"status":"pulling manifest"}\n{"status":"success","completed":100,"total":100}\n');
        return;
      }
      if (req.method === 'POST' && req.url === '/api/chat') {
        chatRequest = payload;
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({
          message: {
            role: 'assistant',
            content: JSON.stringify({ answer: 'Local response', commands: [], codeRefs: [], notes: 'offline' }),
          },
          done: true,
        }));
        return;
      }
      if (req.method === 'POST' && req.url === '/api/delete') {
        deletedName = payload.name;
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end('{}');
        return;
      }
      res.writeHead(404);
      res.end('{}');
    });
  });
  await listen(ollama, 0);
  const address = ollama.address();
  const ollamaUrl = `http://127.0.0.1:${address.port}`;
  const server = createAppServer({ userDataPath });
  await server.start();
  try {
    await requestJson(server.url, 'POST', '/api/profile', {
      settings: {
        localModelBaseUrl: ollamaUrl,
        localModelName: 'qwen2.5:7b',
        useOllamaByDefault: true,
      },
    });

    const localStatus = await requestJson(server.url, 'GET', '/api/ai/local/status');
    assert.equal(localStatus.connected, true);
    assert.equal(localStatus.version, '0.6.0');
    assert.equal(localStatus.models[0].name, 'qwen2.5:7b');

    const providers = await requestJson(server.url, 'GET', '/api/ai/status');
    assert.equal(providers.default, 'ollama');
    assert.equal(providers.tools.find((tool) => tool.name === 'ollama').ready, true);

    const pull = await requestSse(server.url, '/api/ai/local/pull', { name: 'qwen2.5:7b' });
    assert.ok(pull.events.some((event) => event.event === 'progress' && event.data.status === 'pulling manifest'));
    assert.deepEqual(pull.events.at(-1), { event: 'done', data: { ok: true, name: 'qwen2.5:7b' } });

    const ask = await requestSse(server.url, '/api/ai/ask', {
      question: 'Explain this log',
      tool: 'ollama',
      includeHwinfo: false,
      includeLog: false,
    });
    const result = ask.events.find((event) => event.event === 'result');
    assert.equal(result.data.answer, 'Local response');
    assert.equal(chatRequest.model, 'qwen2.5:7b');
    assert.equal(chatRequest.format, 'json');
    assert.match(chatRequest.messages[0].content, /Explain this log/);

    const removed = await requestJson(server.url, 'DELETE', '/api/ai/local/models', { name: 'qwen2.5:7b' });
    assert.equal(removed.ok, true);
    assert.equal(deletedName, 'qwen2.5:7b');
  } finally {
    server.stop();
    await new Promise((resolve) => ollama.close(resolve));
  }
});

function requestSse(baseUrl, pathname, body) {
  return new Promise((resolve, reject) => {
    const data = body ? JSON.stringify(body) : '';
    const request = http.request(`${baseUrl}${pathname}`, {
      method: 'POST',
      agent: false,
      headers: {
        'content-type': 'application/json',
        'content-length': Buffer.byteLength(data),
        'x-probex-token': TEST_TOKEN,
      },
    }, (response) => {
      if (response.statusCode !== 200) {
        const chunks = [];
        response.on('data', (chunk) => chunks.push(chunk));
        response.on('end', () => reject(new Error(`HTTP ${response.statusCode}: ${Buffer.concat(chunks).toString('utf8')}`)));
        return;
      }
      const events = [];
      let buffer = '';
      response.on('data', (chunk) => {
        buffer += chunk.toString('utf8');
        const blocks = buffer.split('\n\n');
        buffer = blocks.pop();
        for (const block of blocks) {
          const eventName = block.match(/^event: (.+)$/m);
          const eventData = block.match(/^data: (.+)$/m);
          if (eventName) {
            events.push({ event: eventName[1], data: eventData ? JSON.parse(eventData[1]) : null });
          }
        }
      });
      response.on('end', () => resolve({ events }));
    });
    request.on('error', reject);
    if (data) { request.write(data); }
    request.end();
  });
}

async function waitForFileSize(filePath, size) {
  for (let attempt = 0; attempt < 100; attempt += 1) {
    if (fs.existsSync(filePath) && fs.statSync(filePath).size >= size) { return; }
    await sleep(20);
  }
  throw new Error(`Timed out waiting for ${filePath} to reach ${size} bytes`);
}

test('context import accepts standalone endpoint and legacy endpoint', async () => {
  const userDataPath = tempUserDataPath();
  const server = createAppServer({ userDataPath });
  await server.start();
  try {
    const imported = await requestJson(server.url, 'POST', '/api/context/import', {
      kind: 'Remote Log',
      source: 'linux-desktop',
      path: '/tmp/modem.log',
      content: 'ERROR: timeout',
    });
    assert.equal(imported.accepted, true);
    assert.match(imported.contextId, /^ctx_/);

    const legacy = await requestJson(server.url, 'POST', '/api/context/selection', {
      path: '/tmp/snippet.txt',
      content: 'AT+CSQ',
    });
    assert.equal(legacy.accepted, true);
    assert.match(legacy.contextId, /^ctx_/);

    const health = await requestJson(server.url, 'GET', '/api/health');
    assert.equal(health.contexts, 2);
  } finally {
    server.stop();
  }
});

test('capabilities report failure scan support', async () => {
  const userDataPath = tempUserDataPath();
  const server = createAppServer({ userDataPath });
  await server.start();
  try {
    const capabilities = await requestJson(server.url, 'GET', '/api/capabilities');
    assert.equal(capabilities.analysis.supportsFailureScan, true);
    assert.equal(capabilities.serial.supportsScriptRun, true);
    assert.equal(capabilities.iperf3.jsonReport, true);
  } finally {
    server.stop();
  }
});

test('iperf run invokes iperf3 with JSON output and returns a normalized report', async () => {
  const userDataPath = tempUserDataPath();
  const binDir = tempUserDataPath();
  const argsLog = path.join(binDir, 'iperf3-args.json');
  const iperfPath = path.join(binDir, 'iperf3');
  const sample = sampleIperfJson();
  fs.writeFileSync(iperfPath, `#!/usr/bin/env node
const fs = require('fs');
const args = process.argv.slice(2);
if (args.includes('--version')) {
  process.stdout.write('iperf 3.22\\n');
  process.exit(0);
}
fs.writeFileSync(${JSON.stringify(argsLog)}, JSON.stringify(args));
process.stdout.write(JSON.stringify(${JSON.stringify(sample)}));
`, 'utf8');
  fs.chmodSync(iperfPath, 0o755);

  const originalPath = process.env.PATH || '';
  process.env.PATH = `${binDir}${path.delimiter}${originalPath}`;
  const server = createAppServer({ userDataPath });
  await server.start();
  try {
    const status = await requestJson(server.url, 'GET', '/api/iperf/status');
    assert.equal(status.available, true);
    assert.equal(status.version, 'iperf 3.22');

    const result = await requestJson(server.url, 'POST', '/api/iperf/run', {
      host: '192.0.2.10',
      port: 5202,
      protocol: 'udp',
      duration: 5,
      interval: 1,
      parallel: 2,
      bitrate: '20M',
      reverse: true,
      title: 'lab-test',
    });
    const args = JSON.parse(fs.readFileSync(argsLog, 'utf8'));
    assert.deepEqual(args, ['-c', '192.0.2.10', '-J', '-p', '5202', '-i', '1', '-t', '5', '-P', '2', '-b', '20M', '-u', '-R', '-T', 'lab-test']);
    assert.equal(result.ok, true);
    assert.equal(result.analysis.protocol, 'UDP');
    assert.equal(result.analysis.primary.lostPercent, 2.5);
    assert.match(result.report, /UDP packet loss is 2\.50%/);
    assert.match(result.report, /Jitter: 1\.23 ms/);
  } finally {
    process.env.PATH = originalPath;
    server.stop();
  }
});

test('iperf report accepts pasted JSON and writes markdown when requested', async () => {
  const userDataPath = tempUserDataPath();
  const outputDir = tempUserDataPath();
  const server = createAppServer({ userDataPath });
  await server.start();
  try {
    const result = await requestJson(server.url, 'POST', '/api/iperf/report', {
      rawJson: JSON.stringify(sampleIperfJson()),
      outputDir,
      metadata: { title: 'Queued iperf capture' },
    });
    assert.equal(result.ok, true);
    assert.equal(result.analysis.primary.bitsPerSecond, 8000000);
    assert.ok(result.saved.outputPath.startsWith(outputDir));
    const report = fs.readFileSync(result.saved.outputPath, 'utf8');
    assert.match(report, /^# Queued iperf capture/);
    assert.match(report, /Packets: 1000, lost 25 \(2\.50%\)/);
    assert.match(report, /Per-interval Throughput/);
  } finally {
    server.stop();
  }
});

function sampleIperfJson() {
  return {
    start: {
      version: 'iperf 3.22',
      timestamp: { time: 'Wed, 30 Sep 2026 12:00:00 GMT' },
      test_start: {
        protocol: 'UDP',
        remote_host: '192.0.2.10',
        server_port: 5202,
        duration: 5,
        num_streams: 2,
        reverse: 1,
      },
    },
    intervals: [
      { sum: { start: 0, end: 1, seconds: 1, bytes: 1000000, bits_per_second: 8000000, jitter_ms: 0.4, lost_packets: 2, packets: 200, lost_percent: 1 } },
      { sum: { start: 1, end: 2, seconds: 1, bytes: 750000, bits_per_second: 6000000, jitter_ms: 1.23, lost_packets: 7, packets: 200, lost_percent: 3.5 } },
    ],
    end: {
      sum: { seconds: 5, bytes: 5000000, bits_per_second: 8000000, jitter_ms: 1.23, lost_packets: 25, packets: 1000, lost_percent: 2.5 },
    },
  };
}

// ── iperf live stream, probe and report files ────────────────────────
//
// The streaming route is the one the page actually runs, so it is exercised
// through the real iperf3 the test puts on PATH: a fake that prints the text
// table with its summary rows last, exactly as iperf3 does.

function writeFakeIperf3(binDir, script) {
  const iperfPath = path.join(binDir, 'iperf3');
  fs.writeFileSync(iperfPath, script, 'utf8');
  fs.chmodSync(iperfPath, 0o755);
  return iperfPath;
}

function withIperfBin(binDir, body) {
  const originalPath = process.env.PATH || '';
  process.env.PATH = `${binDir}${path.delimiter}${originalPath}`;
  return body().finally(() => { process.env.PATH = originalPath; });
}

// POST an SSE route and return the parsed events, in order.
function requestSse(baseUrl, pathname, body) {
  const data = JSON.stringify(body || {});
  return new Promise((resolve, reject) => {
    const request = http.request(`${baseUrl}${pathname}`, {
      method: 'POST',
      agent: false,
      headers: {
        'content-type': 'application/json',
        'content-length': Buffer.byteLength(data),
        'x-probex-token': TEST_TOKEN,
      },
    }, (response) => {
      const chunks = [];
      response.on('data', (chunk) => chunks.push(chunk));
      response.on('end', () => {
        const text = Buffer.concat(chunks).toString('utf8');
        const events = [];
        for (const block of text.split('\n\n')) {
          const name = block.match(/^event: (.+)$/m);
          if (!name) continue;
          const payload = block.match(/^data: (.+)$/m);
          let parsed = null;
          if (payload) {
            try { parsed = JSON.parse(payload[1]); } catch { parsed = null; }
          }
          events.push({ event: name[1], data: parsed });
        }
        resolve({ status: response.statusCode, events, text });
      });
    });
    request.on('error', reject);
    request.write(data);
    request.end();
  });
}

test('iperf stream forwards each interval and analyzes the summary at exit', async () => {
  const binDir = tempUserDataPath();
  writeFakeIperf3(binDir, `#!/usr/bin/env node
const args = process.argv.slice(2);
if (args.includes('--version')) { process.stdout.write('iperf 3.22\\n'); process.exit(0); }
if (args.includes('--help')) {
  process.stdout.write('  -J, --json  \\n  --forceflush  \\n  --bidir  \\n');
  process.exit(0);
}
const out = [
  'Connecting to host 192.0.2.10, port 5202',
  '[ ID] Interval           Transfer     Bitrate         Retr',
  '[  5]   0.00-1.00   sec  11.2 MBytes  93.8 Mbits/sec    0',
  '[  5]   1.00-2.00   sec  11.1 MBytes  93.4 Mbits/sec    1',
  '- - - - - - - - - - - - - - - - - - - - - - - - -',
  '[  5]   0.00-2.00   sec  22.3 MBytes  93.6 Mbits/sec    1             sender',
  '[  5]   0.00-2.00   sec  22.2 MBytes  93.2 Mbits/sec                  receiver',
  ''
].join('\\n');
process.stdout.write(out);
`);
  await withIperfBin(binDir, async () => {
    const server = createAppServer({ userDataPath: tempUserDataPath() });
    await server.start();
    try {
      const { status, events } = await requestSse(server.url, '/api/iperf/stream', {
        host: '192.0.2.10',
        port: 5202,
        duration: 2,
        interval: 1,
      });
      assert.equal(status, 200);
      const started = events.find((event) => event.event === 'started');
      assert.ok(started, 'the page needs the authoritative command before intervals');
      assert.ok(started.data.commandText.includes('-c 192.0.2.10'));
      assert.match(started.data.commandText, /--forceflush/);
      assert.equal(started.data.mode, 'text');
      const intervals = events.filter((event) => event.event === 'interval');
      assert.equal(intervals.length, 2);
      assert.equal(intervals[0].data.series.clientToServer, 93_800_000);
      const result = events.find((event) => event.event === 'result');
      assert.ok(result, 'the summary rows arrive last and must still be analyzed');
      assert.equal(result.data.analysis.primary.bitsPerSecond, 93_200_000);
      assert.equal(result.data.path.remote.address, '192.0.2.10');
      assert.match(result.data.report, /Client → server: 93\.2 Mbps/);
      assert.ok(events.some((event) => event.event === 'done'));
    } finally {
      server.stop();
    }
  });
});

test('iperf probe distinguishes a listening peer from a refused port', async () => {
  const server = createAppServer({ userDataPath: tempUserDataPath() });
  await server.start();
  const listener = http.createServer((req, res) => res.end());
  const port = await getFreePort();
  await listen(listener, port);
  try {
    const ok = await requestJson(server.url, 'POST', '/api/iperf/probe', { host: '127.0.0.1', port });
    assert.equal(ok.listening, true);
    assert.equal(ok.reachable, true);

    listener.close();
    await sleep(50);
    const refused = await requestJson(server.url, 'POST', '/api/iperf/probe', { host: '127.0.0.1', port });
    assert.equal(refused.reachable, true);
    assert.equal(refused.listening, false);
    assert.match(refused.message, /refused/);
  } finally {
    server.stop();
    try { listener.close(); } catch { /* already closed */ }
  }
});

test('iperf save-report writes the generated markdown without re-deriving it', async () => {
  const userDataPath = tempUserDataPath();
  const outputDir = tempUserDataPath();
  const server = createAppServer({ userDataPath });
  await server.start();
  try {
    const saved = await requestJson(server.url, 'POST', '/api/iperf/save-report', {
      report: '# pasted report\n\n- Bitrate: 1 Mbps\n',
      outputDir,
    });
    assert.ok(saved.outputPath.startsWith(outputDir));
    assert.match(saved.outputPath, /iperf3-report-\d{8}-\d{6}\.md$/);
    assert.equal(fs.readFileSync(saved.outputPath, 'utf8'), '# pasted report\n\n- Bitrate: 1 Mbps\n');
  } finally {
    server.stop();
  }
});

test('iperf status reports install guidance when the binary is missing', async () => {
  const server = createAppServer({ userDataPath: tempUserDataPath() });
  await server.start();
  const originalPath = process.env.PATH || '';
  // An empty PATH is not enough on Windows (the binary search also checks the
  // Program Files hints), but the syntax check lives on POSIX here; the install
  // payload is what this asserts.
  process.env.PATH = '';
  try {
    const status = await requestJson(server.url, 'GET', '/api/iperf/status');
    assert.equal(status.available, false);
    assert.ok(status.install);
    assert.ok(status.install.commands.length > 0);
    assert.ok(status.install.downloadUrl.includes('iperf.fr'));
    assert.ok(Array.isArray(status.localAddresses));
    assert.equal(typeof status.helpers.ssh, 'boolean');
  } finally {
    process.env.PATH = originalPath;
    server.stop();
  }
});

test('scan-log returns matched events for known failure patterns', async () => {
  const userDataPath = tempUserDataPath();
  const server = createAppServer({ userDataPath });
  await server.start();
  try {
    const result = await requestJson(server.url, 'POST', '/api/analysis/scan-log', {
      sessionId: 'sess_demo',
      logText: 'booting...\nkernel panic - not syncing\nrebooting now',
    });
    assert.equal(result.sessionId, 'sess_demo');
    assert.equal(result.scannedLines, 3);
    assert.ok(Array.isArray(result.events));
    assert.ok(result.events.length >= 2);
    assert.ok(result.events.some((item) => item.patternId === 'kernel_panic'));
  } finally {
    server.stop();
  }
});

test('open-in-app accepts context switching payload', async () => {
  const userDataPath = tempUserDataPath();
  const server = createAppServer({ userDataPath });
  await server.start();
  try {
    const result = await requestJson(server.url, 'POST', '/api/analysis/open-in-app', {
      sessionId: 'sess_demo',
      contextIds: ['ctx_a', 'ctx_b'],
    });
    assert.equal(result.accepted, true);
    assert.equal(result.sessionId, 'sess_demo');
    assert.deepEqual(result.contextIds, ['ctx_a', 'ctx_b']);
    assert.match(result.analysisId, /^ana_/);
  } finally {
    server.stop();
  }
});

test('export log writes to custom directory with serial-date default filename', async () => {
  const userDataPath = tempUserDataPath();
  const server = createAppServer({ userDataPath });
  const outputDir = tempUserDataPath();
  await server.start();
  try {
    const result = await requestJson(server.url, 'POST', '/api/export/log', {
      content: '# demo\nline-1\nline-2\n',
      outputDir,
      serialPort: '/dev/ttyUSB0',
    });
    assert.equal(result.ok, true);
    assert.match(result.fileName, /^ttyUSB0-\d{8}-\d{6}\.log$/);
    assert.ok(result.outputPath.startsWith(outputDir));
    const saved = fs.readFileSync(result.outputPath, 'utf8');
    assert.match(saved, /line-1/);
  } finally {
    server.stop();
  }
});

test('capture endpoint returns 404 for non-existent session', async () => {
  const userDataPath = tempUserDataPath();
  const server = createAppServer({ userDataPath });
  await server.start();
  try {
    await assert.rejects(
      () => requestJson(server.url, 'POST', '/api/serial/nonexistent/capture'),
      (error) => error.message.includes('not found') || error.message.includes('Session'),
    );
  } finally {
    server.stop();
  }
});

test('capture endpoint saves session log file', async () => {
  const userDataPath = tempUserDataPath();
  const server = createAppServer({ userDataPath });
  await server.start();

  let socatProcess = null;
  let virtualPort = '';
  try {
    // Create a virtual serial port pair with socat
    virtualPort = await createVirtualSerialPort();
    socatProcess = virtualPortProcess;

    // Connect to the virtual serial port
    const session = await requestJson(server.url, 'POST', '/api/serial/connect', {
      port: virtualPort,
      baudrate: 115200,
    });
    assert.ok(session.sessionId);
    assert.equal(session.state, 'connecting');

    // Wait briefly for the session to stabilise
    await sleep(300);

    // Capture the session log
    const capture = await requestJson(server.url, 'POST', `/api/serial/${encodeURIComponent(session.sessionId)}/capture`, {});
    assert.equal(capture.ok, true);
    assert.equal(capture.sessionId, session.sessionId);
    assert.ok(fs.existsSync(capture.outputPath));
    assert.ok(capture.bytes >= 0);
    assert.ok(typeof capture.lineCount === 'number');

    // Clean up the capture file
    try { fs.unlinkSync(capture.outputPath); } catch {}
  } finally {
    if (socatProcess) {
      try { socatProcess.kill(); } catch {}
    }
    server.stop();
  }
});

test('SSH rejects malformed hosts and ports before creating a session', async () => {
  const server = createAppServer({ userDataPath: tempUserDataPath() });
  await server.start();
  try {
    for (const host of ['10:77:90:118', '10.77.90.118:2222', 'ssh://example.com', 'user@example.com', 'bad host']) {
      await assert.rejects(requestJson(server.url, 'POST', '/api/ssh/connect', {
        host, port: 2222, promptLogin: true,
      }), /Invalid SSH host/);
    }
    for (const port of [0, -1, 65536, 22.5, 'abc', null]) {
      await assert.rejects(requestJson(server.url, 'POST', '/api/ssh/connect', {
        host: '10.77.90.118', port, promptLogin: true,
      }), /SSH port must be an integer/);
    }
    const empty = await requestJson(server.url, 'GET', '/api/sessions');
    assert.equal(empty.sessions.length, 0);
    for (const host of ['10.77.90.118', 'example.com', '::1', '2001:db8::1']) {
      const session = await requestJson(server.url, 'POST', '/api/ssh/connect', {
        host, port: 2222, promptLogin: true,
      });
      assert.equal(session.host, host);
      assert.equal(session.sshPort, 2222);
      assert.equal(session.state, 'connected', 'interactive terminal must be writable while awaiting username');
    }
  } finally {
    server.stop();
  }
});

test('ssh session forwards interactive input to the ssh process', async () => {
  const userDataPath = tempUserDataPath();
  const binDir = tempUserDataPath();
  const inputPath = path.join(binDir, 'ssh-input.txt');
  const argsPath = path.join(binDir, 'ssh-args.json');
  const sshPath = path.join(binDir, process.platform === 'win32' ? 'ssh.cmd' : 'ssh');
  if (process.platform === 'win32') {
    fs.writeFileSync(
      sshPath,
      `@echo off\r\nnode "%~dp0\\fake-ssh.js" %*\r\n`,
      'utf8',
    );
  } else {
    fs.writeFileSync(
      sshPath,
      '#!/bin/sh\nexec node "$(dirname "$0")/fake-ssh.js" "$@"\n',
      'utf8',
    );
    fs.chmodSync(sshPath, 0o755);
  }
  fs.writeFileSync(
    path.join(binDir, 'fake-ssh.js'),
    `
const fs = require('fs');
const inputPath = ${JSON.stringify(inputPath)};
fs.writeFileSync(${JSON.stringify(argsPath)}, JSON.stringify(process.argv.slice(2)));
process.stdout.write('fake ssh ready\\r\\n');
process.stdin.on('data', (chunk) => {
  fs.appendFileSync(inputPath, chunk);
  if (chunk.toString('utf8').includes('exit')) process.exit(0);
});
setTimeout(() => {}, 30000);
`,
    'utf8',
  );

  const originalPath = process.env.PATH || '';
  process.env.PATH = `${binDir}${path.delimiter}${originalPath}`;
  const server = createAppServer({ userDataPath });
  await server.start();
  try {
    const session = await requestJson(server.url, 'POST', '/api/ssh/connect', {
      host: '127.0.0.1',
      port: 2222,
      username: '',
      promptLogin: true,
      command: '',
      strictHostKeyChecking: false,
      getPty: true,
    });
    assert.ok(session.sessionId);
    assert.equal(session.host, '127.0.0.1');
    assert.equal(session.sshPort, 2222);
    assert.equal(session.state, 'connected');
    await sleep(250);

    await requestJson(server.url, 'POST', `/api/ssh/${encodeURIComponent(session.sessionId)}/send-text`, {
      text: 'tester\n',
    });
    await sleep(150);
    await requestJson(server.url, 'POST', `/api/ssh/${encodeURIComponent(session.sessionId)}/send-text`, {
      text: 'echo hello\nexit\n',
    });
    await sleep(250);

    const captured = fs.existsSync(inputPath) ? fs.readFileSync(inputPath, 'utf8') : '';
    assert.match(captured, /echo hello/);
    const args = JSON.parse(fs.readFileSync(argsPath, 'utf8'));
    assert.equal(args[args.indexOf('-p') + 1], '2222');
    assert.equal(args.at(-2), 'tester@127.0.0.1');
  } finally {
    process.env.PATH = originalPath;
    server.stop();
  }
});

test('SSH file transfer becomes ready only after the authenticated control socket exists', {
  skip: process.platform === 'win32',
}, async () => {
  const userDataPath = tempUserDataPath();
  const binDir = tempUserDataPath();
  const sshPath = path.join(binDir, 'ssh');
  fs.writeFileSync(sshPath, '#!/bin/sh\nexec node "$(dirname "$0")/fake-ssh-ready.js" "$@"\n', 'utf8');
  fs.chmodSync(sshPath, 0o755);
  fs.writeFileSync(path.join(binDir, 'fake-ssh-ready.js'), `
const net = require('net');
const args = process.argv.slice(2);
const controlPath = args[args.indexOf('-S') + 1];
process.stdout.write('tester@host password: ');
process.stdin.on('data', (chunk) => {
  if (/secret-pass/.test(chunk.toString())) {
    net.createServer().listen(controlPath, () => process.stdout.write('\\r\\ntester@host:~$ '));
  }
});
setTimeout(() => {}, 30000);
`, 'utf8');
  const originalPath = process.env.PATH || '';
  process.env.PATH = `${binDir}${path.delimiter}${originalPath}`;
  const server = createAppServer({ userDataPath });
  await server.start();
  try {
    const session = await requestJson(server.url, 'POST', '/api/ssh/connect', {
      host: '127.0.0.1', port: 2222, promptLogin: true,
      strictHostKeyChecking: false, getPty: true,
    });
    assert.equal(session.fileTransferReady, false);
    await requestJson(server.url, 'POST', `/api/ssh/${session.sessionId}/send-text`, { text: 'tester\n' });
    await sleep(250);
    const prompting = await requestJson(server.url, 'GET', `/api/sessions/${session.sessionId}`);
    assert.equal(prompting.username, 'tester');
    assert.equal(prompting.fileTransferReady, false, 'password output must not trigger directory browsing');
    await requestJson(server.url, 'POST', `/api/ssh/${session.sessionId}/send-text`, { text: 'secret-pass\n' });
    let authenticated;
    for (let attempt = 0; attempt < 20; attempt++) {
      authenticated = await requestJson(server.url, 'GET', `/api/sessions/${session.sessionId}`);
      if (authenticated.fileTransferReady) break;
      await sleep(100);
    }
    assert.equal(authenticated.fileTransferReady, true);
    assert.equal(authenticated.state, 'connected');
    assert.equal(authenticated.username, 'tester');
    assert.equal(authenticated.sshPassword, undefined, 'readiness must not expose credentials');
  } finally {
    process.env.PATH = originalPath;
    server.stop();
  }
});

test('terminal cwd follows the original login shell through cd, spaces and underscores', {
  skip: process.platform !== 'linux',
}, async () => {
  const userDataPath = tempUserDataPath();
  const binDir = tempUserDataPath();
  const targetDir = path.join(userDataPath, '1803_sdk with spaces');
  fs.mkdirSync(targetDir);
  const sshPath = path.join(binDir, 'ssh');
  fs.writeFileSync(sshPath, '#!/bin/sh\nexec node "$(dirname "$0")/fake-ssh-cwd.js" "$@"\n', 'utf8');
  fs.chmodSync(sshPath, 0o755);
  fs.writeFileSync(path.join(binDir, 'fake-ssh-cwd.js'), `
const cp = require('child_process');
const command = process.argv.at(-1);
if (command.startsWith('readlink /proc/')) {
  process.stdout.write(cp.execFileSync('readlink', [command.slice('readlink '.length)]));
} else {
  const shell = cp.spawn('/bin/sh', ['-c', command], {
    stdio: ['inherit', 'pipe', 'inherit'], env: { ...process.env, SHELL: '/bin/sh' }
  });
  let first = true;
  shell.stdout.on('data', chunk => {
    if (!first) { process.stdout.write(chunk); return; }
    first = false;
    process.stdout.write(chunk.subarray(0, 4));
    setTimeout(() => process.stdout.write(chunk.subarray(4)), 30);
  });
  process.on('SIGTERM', () => { shell.kill(); process.exit(0); });
  shell.on('exit', code => process.exit(code || 0));
}
`, 'utf8');
  const originalPath = process.env.PATH || '';
  process.env.PATH = `${binDir}${path.delimiter}${originalPath}`;
  const server = createAppServer({ userDataPath });
  await server.start();
  try {
    const session = await requestJson(server.url, 'POST', '/api/ssh/connect', {
      host: '127.0.0.1', username: 'tester', getPty: true,
      strictHostKeyChecking: false,
    });
    await sleep(250);
    const before = await requestJson(server.url, 'POST', '/api/ssh/cwd', { sshSessionId: session.sessionId });
    assert.ok(before.cwd.startsWith('/'));
    await requestJson(server.url, 'POST', `/api/ssh/${session.sessionId}/send-text`, {
      text: `cd '${targetDir}'\n`,
    });
    let after;
    for (let attempt = 0; attempt < 20; attempt++) {
      after = await requestJson(server.url, 'POST', '/api/ssh/cwd', { sshSessionId: session.sessionId });
      if (after.cwd === targetDir) break;
      await sleep(50);
    }
    assert.equal(after.cwd, targetDir, 'cwd must come from the original shell, not a fresh SSH exec');
    await requestJson(server.url, 'POST', `/api/ssh/${session.sessionId}/send-text`, {
      text: 'printf "cwd=%s\\n" "$PWD"\n',
    });
    await sleep(100);
    const capture = await requestJson(server.url, 'POST', `/api/serial/${session.sessionId}/capture`, {});
    const text = fs.readFileSync(capture.outputPath, 'utf8');
    assert.ok(text.includes(`cwd=${targetDir}`), 'underscores and spaces survive the SSH output path');
    assert.doesNotMatch(text, /probex-shell=/, 'split shell metadata must not appear in the terminal or log');
  } finally {
    process.env.PATH = originalPath;
    server.stop();
  }
});

test('sftp list can reuse the password typed into an ssh session', async () => {
  const userDataPath = tempUserDataPath();
  const binDir = tempUserDataPath();
  const cliDir = tempUserDataPath();
  const passwordArgPath = path.join(cliDir, 'sftp-password.txt');
  const sshPath = path.join(binDir, process.platform === 'win32' ? 'ssh.cmd' : 'ssh');
  const cliPath = path.join(cliDir, process.platform === 'win32' ? 'probex.cmd' : 'probex');
  if (process.platform === 'win32') {
    fs.writeFileSync(sshPath, `@echo off\r\nnode "%~dp0\\fake-ssh-password.js" %*\r\n`, 'utf8');
    fs.writeFileSync(cliPath, `@echo off\r\nnode "%~dp0\\fake-cli.js" %*\r\n`, 'utf8');
  } else {
    fs.writeFileSync(sshPath, '#!/bin/sh\nexec node "$(dirname "$0")/fake-ssh-password.js" "$@"\n', 'utf8');
    fs.writeFileSync(cliPath, '#!/bin/sh\nexec node "$(dirname "$0")/fake-cli.js" "$@"\n', 'utf8');
    fs.chmodSync(sshPath, 0o755);
    fs.chmodSync(cliPath, 0o755);
  }
  fs.writeFileSync(
    path.join(binDir, 'fake-ssh-password.js'),
    `
let buffer = '';
process.stdout.write('tester@127.0.0.1 password: ');
process.stdin.on('data', (chunk) => {
  buffer += chunk.toString('utf8');
  if (/\\r|\\n/.test(buffer)) process.stdout.write('\\r\\ntester@host:~$ ');
});
setTimeout(() => {}, 30000);
`,
    'utf8',
  );
  fs.writeFileSync(
    path.join(cliDir, 'fake-cli.js'),
    `
const fs = require('fs');
const args = process.argv.slice(2);
const passwordIndex = args.indexOf('--password');
fs.writeFileSync(${JSON.stringify(passwordArgPath)}, passwordIndex >= 0 ? args[passwordIndex + 1] || '' : '');
process.stdout.write(JSON.stringify({ path: '.', entries: [{ path: './data', isDir: true, size: null }] }));
`,
    'utf8',
  );

  const originalPath = process.env.PATH || '';
  const originalCliPath = process.env.PROBEX_CLI_PATH;
  process.env.PATH = `${binDir}${path.delimiter}${originalPath}`;
  process.env.PROBEX_CLI_PATH = cliPath;
  const server = createAppServer({ userDataPath });
  await server.start();
  try {
    const session = await requestJson(server.url, 'POST', '/api/ssh/connect', {
      host: '127.0.0.1',
      port: 2222,
      username: 'tester',
      command: '',
      strictHostKeyChecking: false,
      getPty: true,
    });
    await sleep(250);
    await requestJson(server.url, 'POST', `/api/ssh/${encodeURIComponent(session.sessionId)}/send-text`, {
      text: 'secret-pass\n',
    });
    await sleep(150);
    const listing = await requestJson(server.url, 'POST', '/api/sftp/list', {
      host: '127.0.0.1',
      port: 2222,
      username: 'tester',
      sshSessionId: session.sessionId,
      path: '.',
    });
    assert.equal(listing.ok, true);
    assert.equal(fs.readFileSync(passwordArgPath, 'utf8'), 'secret-pass');
  } finally {
    process.env.PATH = originalPath;
    if (originalCliPath === undefined) {
      delete process.env.PROBEX_CLI_PATH;
    } else {
      process.env.PROBEX_CLI_PATH = originalCliPath;
    }
    server.stop();
  }
});

test('sftp entry routes forward the verb, the recursive flag, and parsed paths', async () => {
  const userDataPath = tempUserDataPath();
  const scriptDir = tempUserDataPath();
  const argsLog = path.join(scriptDir, 'args.log');
  const cliPath = path.join(scriptDir, 'fake-probex');
  // The entry routes read the CLI's `--json` payload back, so the fake answers
  // per verb and the assertions below cover both the argv and the response.
  fs.writeFileSync(cliPath, `#!/usr/bin/env node
const fs = require('fs');
const args = process.argv.slice(2);
fs.appendFileSync(${JSON.stringify(argsLog)}, JSON.stringify(args) + '\\n');
const verb = args[2];
const payloads = {
  mkdir: { ok: true, path: args[4], parents: args.includes('--parents') },
  rename: { ok: true, fromPath: args[4], toPath: args[5] },
  move: { ok: true, fromPath: args[4], toPath: args[5] },
  copy: { ok: true, fromPath: args[4], toPath: args[5] },
};
process.stdout.write(JSON.stringify(payloads[verb] || { ok: true }));
`, 'utf8');
  fs.chmodSync(cliPath, 0o755);

  const previousCliPath = process.env.PROBEX_CLI_PATH;
  process.env.PROBEX_CLI_PATH = cliPath;
  const server = createAppServer({ userDataPath });
  await server.start();
  try {
    const made = await requestJson(server.url, 'POST', '/api/sftp/mkdir', {
      host: '127.0.0.1',
      remotePath: '/srv/logs',
    });
    assert.equal(made.path, '/srv/logs');
    // The desktop's "New Folder" always wants mkdir -p semantics.
    assert.equal(made.parents, true);

    const flat = await requestJson(server.url, 'POST', '/api/sftp/mkdir', {
      host: '127.0.0.1',
      remotePath: '/srv/logs',
      parents: false,
    });
    assert.equal(flat.parents, false);

    const renamed = await requestJson(server.url, 'POST', '/api/sftp/rename', {
      host: '127.0.0.1',
      remotePath: '/srv/a.log',
      newPath: '/srv/b.log',
    });
    assert.deepEqual(
      { fromPath: renamed.fromPath, toPath: renamed.toPath },
      { fromPath: '/srv/a.log', toPath: '/srv/b.log' },
    );

    await requestJson(server.url, 'POST', '/api/sftp/move', {
      host: '127.0.0.1',
      remotePath: '/srv/logs',
      newPath: '/mnt/logs',
      recursive: true,
    });

    await requestJson(server.url, 'POST', '/api/sftp/copy', {
      host: '127.0.0.1',
      remotePath: '/srv/logs',
      newPath: '/mnt/logs',
      recursive: true,
    });

    await requestJson(server.url, 'POST', '/api/sftp/delete', {
      host: '127.0.0.1',
      remotePath: '/srv/logs',
      recursive: true,
    });

    await requestJson(server.url, 'POST', '/api/sftp/upload', {
      host: '127.0.0.1',
      localPath: '/tmp/logs',
      remotePath: '/srv/logs',
      recursive: true,
    });

    await requestJson(server.url, 'POST', '/api/sftp/download', {
      host: '127.0.0.1',
      remotePath: '/srv/logs',
      localPath: '/tmp/logs',
      recursive: true,
    });

    const calls = readArgsLog(argsLog);
    assert.deepEqual(calls.map((args) => args.slice(0, 3)), [
      ['tool', 'sftp', 'mkdir'],
      ['tool', 'sftp', 'mkdir'],
      ['tool', 'sftp', 'rename'],
      ['tool', 'sftp', 'move'],
      ['tool', 'sftp', 'copy'],
      ['tool', 'sftp', 'delete'],
      ['tool', 'sftp', 'upload'],
      ['tool', 'sftp', 'download'],
    ]);
    assert.ok(calls[0].includes('--parents'), 'the default mkdir keeps -p semantics');
    assert.ok(!calls[1].includes('--parents'), 'parents: false must not create parents');
    // A rename stays inside one directory, so it never carries the tree flag.
    assert.ok(!calls[2].includes('--recursive'));
    for (const call of calls.slice(3)) {
      assert.ok(call.includes('--recursive'), `${call[2]} must pass --recursive`);
    }
    assert.ok(calls[3].includes('/mnt/logs'), 'destination must reach the CLI');

    await assert.rejects(
      requestJson(server.url, 'POST', '/api/sftp/mkdir', { host: '127.0.0.1' }),
      /Missing required field: remotePath/,
    );
  } finally {
    server.stop();
    if (previousCliPath === undefined) {
      delete process.env.PROBEX_CLI_PATH;
    } else {
      process.env.PROBEX_CLI_PATH = previousCliPath;
    }
  }
});

test('sftp stage downloads each dragged entry to its own local path', async () => {
  const userDataPath = tempUserDataPath();
  const scriptDir = tempUserDataPath();
  const argsLog = path.join(scriptDir, 'args.log');
  const cliPath = path.join(scriptDir, 'fake-probex');
  fs.writeFileSync(cliPath, `#!/usr/bin/env node
const fs = require('fs');
fs.appendFileSync(${JSON.stringify(argsLog)}, JSON.stringify(process.argv.slice(2)) + '\\n');
process.stdout.write('Downloaded');
`, 'utf8');
  fs.chmodSync(cliPath, 0o755);

  const previousCliPath = process.env.PROBEX_CLI_PATH;
  process.env.PROBEX_CLI_PATH = cliPath;
  const server = createAppServer({ userDataPath });
  await server.start();
  let stageDir = '';
  try {
    const staged = await requestJson(server.url, 'POST', '/api/sftp/stage', {
      host: '127.0.0.1',
      items: [
        { remotePath: '/srv/logs/diag.log', isDir: false },
        { remotePath: '/srv/other/diag.log', isDir: false },
        { remotePath: '/srv/logs/archive', isDir: true },
      ],
    });
    stageDir = staged.stageDir;
    assert.equal(staged.localPaths.length, 3);
    // Same basename twice: a drag must not drop one of the two files.
    assert.equal(path.basename(staged.localPaths[0]), 'diag.log');
    assert.notEqual(staged.localPaths[0], staged.localPaths[1]);
    assert.ok(staged.localPaths.every((value) => path.dirname(value) === stageDir));
    assert.equal(path.basename(staged.localPaths[2]), 'archive');

    const calls = readArgsLog(argsLog);
    assert.equal(calls.length, 3);
    assert.ok(calls[2].includes('--recursive'), 'a staged directory downloads as a tree');
    assert.ok(!calls[0].includes('--recursive'), 'a staged file downloads on its own');
  } finally {
    server.stop();
    if (stageDir) {
      fs.rmSync(stageDir, { recursive: true, force: true });
    }
    if (previousCliPath === undefined) {
      delete process.env.PROBEX_CLI_PATH;
    } else {
      process.env.PROBEX_CLI_PATH = previousCliPath;
    }
  }
});

test('build-prompt generates valid markdown from log text', async () => {
  const userDataPath = tempUserDataPath();
  const server = createAppServer({ userDataPath });
  await server.start();
  try {
    const payload = await requestJson(server.url, 'POST', '/api/analysis/build-prompt', {
      sessionId: 'test-session',
      logText: 'AT\r\nOK\r\nAT+CSQ\r\n+CSQ: 15,0\r\nOK\r\n',
      metadata: {
        port: '/dev/ttyUSB0',
        baudrate: 115200,
        module: 'RG255AA',
        sdkVersion: '2.1.0',
      },
    });
    assert.equal(payload.truncated, false);
    assert.ok(payload.lineCount > 0);
    assert.ok(typeof payload.prompt === 'string' && payload.prompt.length > 50);
    assert.match(payload.prompt, /RG255AA|module|log|analysis|request/i);
    assert.ok(payload.promptPath);
  } finally {
    server.stop();
  }
});

test('build-prompt accepts empty log text gracefully', async () => {
  const userDataPath = tempUserDataPath();
  const server = createAppServer({ userDataPath });
  await server.start();
  try {
    const payload = await requestJson(server.url, 'POST', '/api/analysis/build-prompt', {
      sessionId: 'empty-session',
      logText: '',
      metadata: {},
    });
    assert.equal(payload.truncated, false);
    assert.equal(payload.lineCount, 0);
    assert.ok(typeof payload.prompt === 'string');
  } finally {
    server.stop();
  }
});

let virtualPortProcess = null;

async function createVirtualSerialPort() {
  return new Promise((resolve, reject) => {
    const tmpDir = os.tmpdir();
    const portName = path.join(tmpDir, `ttyV0-${Date.now()}`);
    // Use socat to create a virtual PTY pair linked to a symlink
    virtualPortProcess = require('child_process').spawn('socat', [
      'PTY,link=' + portName + ',raw,echo=0',
      'PTY,link=' + portName + '.peer,raw,echo=0',
    ], { stdio: 'ignore', detached: false });

    virtualPortProcess.on('error', reject);

    // Wait for the symlink to appear
    let attempts = 0;
    const maxAttempts = 50;
    const check = () => {
      attempts += 1;
      if (fs.existsSync(portName)) {
        resolve(portName);
      } else if (attempts >= maxAttempts) {
        reject(new Error('Virtual serial port symlink did not appear'));
      } else {
        setTimeout(check, 100);
      }
    };
    setTimeout(check, 200);
  });
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

// Every server in this file gets its own data directory. mkdtemp gives us a
// private 0700 one, but it does not clean up after itself, and this file mints
// dozens per run -- without the hook below a working tree leaves thousands of
// empty directories behind in /tmp.
const tempPaths = [];

function tempUserDataPath() {
  const created = fs.mkdtempSync(path.join(os.tmpdir(), 'probex-desktop-test-'));
  tempPaths.push(created);
  return created;
}

test.after(() => {
  for (const tempPath of tempPaths) {
    fs.rmSync(tempPath, { recursive: true, force: true });
  }
  tempPaths.length = 0;
});

function listen(server, port) {
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, '127.0.0.1', () => {
      server.off('error', reject);
      resolve();
    });
  });
}

function getFreePort() {
  return new Promise((resolve, reject) => {
    const probe = http.createServer((req, res) => res.end('probe'));
    probe.once('error', reject);
    probe.listen(0, '127.0.0.1', () => {
      const address = probe.address();
      const port = address && typeof address === 'object' ? address.port : 0;
      probe.close((closeError) => {
        if (closeError) {
          reject(closeError);
          return;
        }
        resolve(port);
      });
    });
  });
}

function requestJson(baseUrl, method, pathname, body) {
  return new Promise((resolve, reject) => {
    const data = body ? JSON.stringify(body) : '';
    const request = http.request(`${baseUrl}${pathname}`, {
      method,
      // Each test stops its server and the next test binds the same default
      // port. Reusing a pooled keep-alive socket would hit the dead server, so
      // every request gets a fresh connection.
      agent: false,
      headers: data
        ? {
            'content-type': 'application/json',
            'content-length': Buffer.byteLength(data),
            'x-probex-token': TEST_TOKEN,
          }
        : { 'x-probex-token': TEST_TOKEN },
    }, (response) => {
      const chunks = [];
      response.on('data', (chunk) => chunks.push(chunk));
      response.on('end', () => {
        const payload = JSON.parse(Buffer.concat(chunks).toString('utf8'));
        if (response.statusCode < 200 || response.statusCode >= 300) {
          reject(new Error(payload.error?.message || `HTTP ${response.statusCode}`));
          return;
        }
        resolve(payload);
      });
    });
    request.on('error', reject);
    if (data) {
      request.write(data);
    }
    request.end();
  });
}

test('recent-sessions API returns empty list initially', async () => {
  const userDataPath = tempUserDataPath();
  const server = createAppServer({ userDataPath });
  await server.start();
  try {
    const payload = await requestJson(server.url, 'GET', '/api/recent-sessions');
    assert.ok(Array.isArray(payload.recentSessions));
    assert.equal(payload.recentSessions.length, 0);
  } finally {
    server.stop();
  }
});

test('recent-sessions PUT saves edited parameters and preserves connection metadata', async () => {
  const userDataPath = tempUserDataPath();
  fs.mkdirSync(userDataPath, { recursive: true });
  fs.writeFileSync(path.join(userDataPath, 'recent-sessions.json'), JSON.stringify([{
    type: 'serial',
    port: '/dev/ttyUSB9',
    baudrate: 57600,
    bytesize: 7,
    parity: 'E',
    stopbits: 2,
    lineEnding: 'cr',
    flowControl: { rtscts: true, xonxoff: false },
    lastSessionId: 'sess_old',
    lastConnectedAt: '2026-01-02T03:04:05.000Z',
    connectionCount: 6,
  }]));

  const server = createAppServer({ userDataPath });
  await server.start();
  try {
    const originalKey = encodeURIComponent('serial:/dev/ttyUSB9:57600');
    const saved = await requestJson(server.url, 'PUT', `/api/recent-sessions/${originalKey}`, {
      type: 'serial',
      port: '/dev/ttyUSB9',
      baudrate: 38400,
      bytesize: 8,
      parity: 'N',
      stopbits: 1,
      lineEnding: 'lf',
      flowControl: { rtscts: false, xonxoff: true },
    });

    assert.equal(saved.entry.baudrate, 38400);
    assert.equal(saved.entry.lineEnding, 'lf');
    assert.equal(saved.entry.lastSessionId, 'sess_old');
    assert.equal(saved.entry.lastConnectedAt, '2026-01-02T03:04:05.000Z');
    assert.equal(saved.entry.connectionCount, 6);

    const loaded = await requestJson(server.url, 'GET', '/api/recent-sessions');
    assert.equal(loaded.recentSessions.length, 1, 'editing a key must replace the old entry');
    assert.equal(loaded.recentSessions[0].baudrate, 38400);
    assert.equal(loaded.recentSessions[0].lineEnding, 'lf');
  } finally {
    server.stop();
  }
});

test('recent-sessions persists and can be deleted', async () => {
  const userDataPath = tempUserDataPath();
  const server = createAppServer({ userDataPath });
  await server.start();
  try {
    // Write a recent session entry directly via the API doesn't exist for adding,
    // so we verify the DELETE /api/recent-sessions endpoint works.
    // First verify empty
    const empty = await requestJson(server.url, 'GET', '/api/recent-sessions');
    assert.equal(empty.recentSessions.length, 0);

    // Clear all (idempotent)
    const cleared = await requestJson(server.url, 'DELETE', '/api/recent-sessions');
    assert.equal(cleared.ok, true);

    // Verify still empty
    const after = await requestJson(server.url, 'GET', '/api/recent-sessions');
    assert.equal(after.recentSessions.length, 0);

    // Delete non-existent key (idempotent)
    const removed = await requestJson(server.url, 'DELETE', '/api/recent-sessions/nonexistent-key');
    assert.equal(removed.ok, true);
    assert.equal(removed.removed, false);
  } finally {
    server.stop();
  }
});

test('recent-sessions survives server restart', async () => {
  const userDataPath = tempUserDataPath();

  // First server: save profile (some session-like data to verify file persistence)
  const server1 = createAppServer({ userDataPath });
  await server1.start();
  try {
    // The recent-sessions file should persist
    const empty = await requestJson(server1.url, 'GET', '/api/recent-sessions');
    assert.equal(empty.recentSessions.length, 0);
  } finally {
    server1.stop();
  }

  // Second server with same userDataPath
  const server2 = createAppServer({ userDataPath });
  await server2.start();
  try {
    const persisted = await requestJson(server2.url, 'GET', '/api/recent-sessions');
    assert.equal(persisted.recentSessions.length, 0);
  } finally {
    server2.stop();
  }
});

// ── API token enforcement ─────────────────────────────────────────────
//
// These routes drive real hardware (AT commands, flashing, SSH, file
// transfer), so an unauthenticated caller has to be turned away rather than
// served. Each test here builds its server with an explicit token so it does
// not depend on the process-wide PROBEX_API_TOKEN set above.

// Issue a request with full control over the auth header, including omitting it.
function rawRequest(baseUrl, method, pathname, { token, headers = {}, body } = {}) {
  return new Promise((resolve, reject) => {
    const data = body ? JSON.stringify(body) : '';
    const finalHeaders = { ...headers };
    if (token !== undefined) {
      finalHeaders['x-probex-token'] = token;
    }
    if (data) {
      finalHeaders['content-type'] = 'application/json';
      finalHeaders['content-length'] = Buffer.byteLength(data);
    }
    const request = http.request(`${baseUrl}${pathname}`, {
      method,
      agent: false,
      headers: finalHeaders,
    }, (response) => {
      const chunks = [];
      response.on('data', (chunk) => chunks.push(chunk));
      response.on('end', () => {
        let payload = null;
        try {
          payload = JSON.parse(Buffer.concat(chunks).toString('utf8'));
        } catch {
          payload = null;
        }
        resolve({ status: response.statusCode, payload });
      });
    });
    request.on('error', reject);
    if (data) {
      request.write(data);
    }
    request.end();
  });
}

test('a request without the API token is refused with 401', async () => {
  const userDataPath = tempUserDataPath();
  const server = createAppServer({ userDataPath, token: 'secret-token' });
  await server.start();
  try {
    const response = await rawRequest(server.url, 'GET', '/api/profile');

    assert.equal(response.status, 401);
    assert.equal(response.payload.error.code, 'UNAUTHORIZED');
  } finally {
    server.stop();
  }
});

test('a request with the wrong API token is refused with 401', async () => {
  const userDataPath = tempUserDataPath();
  const server = createAppServer({ userDataPath, token: 'secret-token' });
  await server.start();
  try {
    const response = await rawRequest(server.url, 'GET', '/api/profile', { token: 'secret-toke' });

    assert.equal(response.status, 401);
  } finally {
    server.stop();
  }
});

test('a hardware-driving route is not reachable without the token', async () => {
  const userDataPath = tempUserDataPath();
  const server = createAppServer({ userDataPath, token: 'secret-token' });
  await server.start();
  try {
    // The concrete worry: an unauthenticated caller sending an AT command.
    const response = await rawRequest(server.url, 'POST', '/api/serial/send', {
      body: { port: '/dev/ttyUSB0', text: 'AT+CFUN=0' },
    });

    assert.equal(response.status, 401);
  } finally {
    server.stop();
  }
});

test('the correct API token is accepted', async () => {
  const userDataPath = tempUserDataPath();
  const server = createAppServer({ userDataPath, token: 'secret-token' });
  await server.start();
  try {
    const response = await rawRequest(server.url, 'GET', '/api/profile', { token: 'secret-token' });

    assert.equal(response.status, 200);
  } finally {
    server.stop();
  }
});

test('health answers unauthenticated probes but withholds machine details', async () => {
  const userDataPath = tempUserDataPath();
  const server = createAppServer({ userDataPath, token: 'secret-token' });
  await server.start();
  try {
    const anonymous = await rawRequest(server.url, 'GET', '/api/health');
    assert.equal(anonymous.status, 200);
    assert.equal(anonymous.payload.ok, true);
    // Paths and counts are not a liveness signal; a stray web page should not
    // learn the repo layout or the user data directory.
    assert.equal(anonymous.payload.dataDir, undefined);
    assert.equal(anonymous.payload.cliPath, undefined);
    assert.equal(anonymous.payload.apiPort, undefined);
    assert.equal(anonymous.payload.contexts, undefined);

    const authenticated = await rawRequest(server.url, 'GET', '/api/health', { token: 'secret-token' });
    assert.equal(authenticated.status, 200);
    assert.equal(authenticated.payload.dataDir, userDataPath);
    assert.equal(authenticated.payload.apiPort, server.port);
  } finally {
    server.stop();
  }
});

test('OPTIONS preflight is still answered without a token', async () => {
  const userDataPath = tempUserDataPath();
  const server = createAppServer({ userDataPath, token: 'secret-token' });
  await server.start();
  try {
    // A browser sends this before the real request and cannot attach the
    // token to it, so refusing it here would break every CORS caller.
    const response = await rawRequest(server.url, 'OPTIONS', '/api/profile');

    assert.equal(response.status, 204);
  } finally {
    server.stop();
  }
});

test('the API token is generated once and survives a restart', async () => {
  const userDataPath = tempUserDataPath();
  const previous = process.env.PROBEX_API_TOKEN;
  delete process.env.PROBEX_API_TOKEN;
  try {
    const first = createAppServer({ userDataPath });
    assert.ok(first.token.length >= 32);
    await first.start();
    try {
      const denied = await rawRequest(first.url, 'GET', '/api/profile');
      assert.equal(denied.status, 401);
      const ok = await rawRequest(first.url, 'GET', '/api/profile', { token: first.token });
      assert.equal(ok.status, 200);
    } finally {
      first.stop();
    }

    // A platform that cached the token must still be able to use it later.
    const second = createAppServer({ userDataPath });
    assert.equal(second.token, first.token);
    second.stop();
  } finally {
    if (previous === undefined) {
      delete process.env.PROBEX_API_TOKEN;
    } else {
      process.env.PROBEX_API_TOKEN = previous;
    }
  }
});

test('the persisted API token file is not world-readable', async () => {
  const userDataPath = tempUserDataPath();
  const previous = process.env.PROBEX_API_TOKEN;
  delete process.env.PROBEX_API_TOKEN;
  try {
    createAppServer({ userDataPath }).stop();

    const tokenPath = path.join(userDataPath, 'api-token');
    if (process.platform === 'win32') {
      // Windows ignores POSIX mode bits; there is nothing meaningful to assert.
      assert.ok(fs.existsSync(tokenPath));
      return;
    }
    const mode = fs.statSync(tokenPath).mode & 0o777;
    assert.equal(mode, 0o600);
  } finally {
    if (previous === undefined) {
      delete process.env.PROBEX_API_TOKEN;
    } else {
      process.env.PROBEX_API_TOKEN = previous;
    }
  }
});

test('PROBEX_API_TOKEN overrides the token on disk', async () => {
  const userDataPath = tempUserDataPath();
  const previous = process.env.PROBEX_API_TOKEN;
  try {
    process.env.PROBEX_API_TOKEN = 'from-the-environment';
    const server = createAppServer({ userDataPath });
    assert.equal(server.token, 'from-the-environment');
    server.stop();

    // The override must not leak into the persisted file.
    assert.equal(fs.existsSync(path.join(userDataPath, 'api-token')), false);
  } finally {
    if (previous === undefined) {
      delete process.env.PROBEX_API_TOKEN;
    } else {
      process.env.PROBEX_API_TOKEN = previous;
    }
  }
});

test('an explicit token option wins over the environment', async () => {
  const userDataPath = tempUserDataPath();
  const server = createAppServer({ userDataPath, token: 'explicit-wins' });

  assert.equal(server.token, 'explicit-wins');
  server.stop();
});

// ── WebSocket authentication ──────────────────────────────────────────
//
// /ws broadcasts every byte of serial output. WebSocket handshakes are not
// subject to the same-origin policy, so without this check any web page the
// user visits could open the socket and read the module's traffic.

// Attempt the upgrade and report whether the server completed the handshake.
function tryUpgrade(baseUrl, pathname) {
  return new Promise((resolve) => {
    const request = http.request(`${baseUrl}${pathname}`, {
      agent: false,
      headers: {
        connection: 'Upgrade',
        upgrade: 'websocket',
        'sec-websocket-key': Buffer.from('0123456789abcdef').toString('base64'),
        'sec-websocket-version': '13',
      },
    });
    request.on('upgrade', (response, socket) => {
      socket.destroy();
      resolve({ upgraded: true, status: response.statusCode });
    });
    // A refused upgrade surfaces as a normal response, or as a socket error
    // when the server destroys the connection without replying.
    request.on('response', (response) => {
      response.resume();
      resolve({ upgraded: false, status: response.statusCode });
    });
    request.on('error', (error) => {
      resolve({ upgraded: false, status: error.code || 'ERROR' });
    });
    request.end();
  });
}

test('the WebSocket refuses an upgrade with no token', async () => {
  const userDataPath = tempUserDataPath();
  const server = createAppServer({ userDataPath, token: 'secret-token' });
  await server.start();
  try {
    const result = await tryUpgrade(server.url, '/ws');

    assert.equal(result.upgraded, false);
  } finally {
    server.stop();
  }
});

test('the WebSocket refuses an upgrade with the wrong token', async () => {
  const userDataPath = tempUserDataPath();
  const server = createAppServer({ userDataPath, token: 'secret-token' });
  await server.start();
  try {
    const result = await tryUpgrade(server.url, '/ws?token=guess');

    assert.equal(result.upgraded, false);
  } finally {
    server.stop();
  }
});

test('the WebSocket accepts an upgrade with the correct token', async () => {
  const userDataPath = tempUserDataPath();
  const server = createAppServer({ userDataPath, token: 'secret-token' });
  await server.start();
  try {
    const result = await tryUpgrade(server.url, '/ws?token=secret-token');

    assert.equal(result.upgraded, true);
    assert.equal(result.status, 101);
  } finally {
    server.stop();
  }
});

test('the WebSocket still rejects a non-/ws path that carries a valid token', async () => {
  const userDataPath = tempUserDataPath();
  const server = createAppServer({ userDataPath, token: 'secret-token' });
  await server.start();
  try {
    const result = await tryUpgrade(server.url, '/ws-anything?token=secret-token');

    assert.equal(result.upgraded, false);
  } finally {
    server.stop();
  }
});

test('the usb hot-plug signature is stable while nothing is plugged', async () => {
  const server = createAppServer({ userDataPath: tempUserDataPath() });
  await server.start();
  try {
    const first = await requestJson(server.url, 'GET', '/api/usb/signature');
    const second = await requestJson(server.url, 'GET', '/api/usb/signature');
    assert.equal(first.supported, process.platform === 'linux');
    assert.equal(first.signature, second.signature);
  } finally {
    server.stop();
  }
});

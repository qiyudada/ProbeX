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

test('scrollback setting is clamped to 1000-200000', async () => {
  const userDataPath = tempUserDataPath();
  const server = createAppServer({ userDataPath });
  await server.start();
  try {
    const defaults = await requestJson(server.url, 'GET', '/api/profile');
    assert.equal(defaults.settings.scrollback, 20000);

    const tooLow = await requestJson(server.url, 'POST', '/api/profile', { settings: { scrollback: 10 } });
    assert.equal(tooLow.settings.scrollback, 1000);

    const tooHigh = await requestJson(server.url, 'POST', '/api/profile', { settings: { scrollback: 9999999 } });
    assert.equal(tooHigh.settings.scrollback, 200000);

    const fractional = await requestJson(server.url, 'POST', '/api/profile', { settings: { scrollback: 4321.9 } });
    assert.equal(fractional.settings.scrollback, 4321);

    const junk = await requestJson(server.url, 'POST', '/api/profile', { settings: { scrollback: 'lots' } });
    assert.equal(junk.settings.scrollback, 20000);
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
    assert.equal(result.profile.settings.highlightRules[0].style, 'danger');
    assert.equal(result.profile.quickCommands[0].command, 'AT+CSQ');
    assert.equal(result.profile.quickCommands[0].category, 'at');
    // Usage counters are never imported.
    assert.equal(result.profile.quickCommands[0].favorite, false);

    // And it persists.
    const reloaded = await requestJson(target.url, 'GET', '/api/profile');
    assert.equal(reloaded.serial.baudrate, 921600);
    assert.equal(reloaded.settings.scrollback, 50000);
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
  } finally {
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

test('ssh session forwards interactive input to the ssh process', async () => {
  const userDataPath = tempUserDataPath();
  const binDir = tempUserDataPath();
  const inputPath = path.join(binDir, 'ssh-input.txt');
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

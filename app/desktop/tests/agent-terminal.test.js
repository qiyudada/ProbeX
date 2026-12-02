// Embedded agent terminals: a CLI runs in a real PTY and its bytes are
// mirrored to the assistant panel.
//
// The whole point of this mode is that there is no stream format to parse. So
// the tests drive it with a fake CLI that behaves like a terminal program --
// it prints, waits for bytes, echoes them, and prints an exit banner -- and
// assert that the screen a renderer receives is that program's output, byte
// for byte. A test that asserted on our own re-rendering would pass while the
// feature silently became the chat parser it replaces.

const assert = require('assert/strict');
const fs = require('fs');
const http = require('http');
const os = require('os');
const path = require('path');
const test = require('node:test');
const { createAppServer } = require('../app-server');

const TEST_TOKEN = 'test-token-agent-terminal';
process.env.PROBEX_API_TOKEN = TEST_TOKEN;

const tempPaths = [];
test.after(() => {
  for (const dir of tempPaths) {
    try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* best effort */ }
  }
});

function tempDir(prefix) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempPaths.push(dir);
  return dir;
}

// A stand-in for the serial bridge, so a session reaches `connected` the same
// way every other test drives it.
function writeEchoBridge(dir) {
  const cliPath = path.join(dir, 'fake-bridge');
  fs.writeFileSync(cliPath, `#!/usr/bin/env node
const marker = '\\u001dPROBEX_WRITE ';
let buffer = '';
process.stdin.on('data', (chunk) => {
  buffer += chunk.toString('utf8');
  let idx;
  while ((idx = buffer.indexOf('\\n')) !== -1) {
    const line = buffer.slice(0, idx);
    buffer = buffer.slice(idx + 1);
    if (line.startsWith(marker)) { process.stdout.write('OK\\r\\n'); }
  }
});
`, 'utf8');
  fs.chmodSync(cliPath, 0o755);
  return cliPath;
}

// A stand-in for an interactive agent CLI. It draws a screen, echoes what the
// human types, and exits when it sees `quit`.
function writeFakeAgentCli(dir, { exitOnStart = false } = {}) {
  const cliPath = path.join(dir, 'fake-agent-cli');
  fs.writeFileSync(cliPath, `#!/usr/bin/env node
process.stdout.write('\\u001b[2J\\u001b[Hfake agent ready\\r\\n');
if (${exitOnStart ? 'true' : 'false'}) {
  process.stdout.write('bye\\r\\n');
  process.exit(3);
}
let typed = '';
process.stdin.on('data', (chunk) => {
  typed += chunk.toString('utf8');
  const echoed = typed.replace(/\\r/g, '').trim();
  process.stdout.write('you said: ' + echoed + '\\r\\n');
  if (echoed.includes('quit')) {
    process.stdout.write('bye\\r\\n');
    process.exit(0);
  }
});
setTimeout(() => process.exit(0), 30000);
`, 'utf8');
  fs.chmodSync(cliPath, 0o755);
  return cliPath;
}

function rawRequest(baseUrl, method, pathname, body) {
  return new Promise((resolve, reject) => {
    const data = body ? JSON.stringify(body) : '';
    const request = http.request(`${baseUrl}${pathname}`, {
      method,
      agent: false,
      headers: {
        'content-type': 'application/json',
        'content-length': Buffer.byteLength(data),
        'x-probex-token': TEST_TOKEN,
      },
    }, (response) => {
      let text = '';
      response.on('data', (chunk) => (text += chunk));
      response.on('end', () => {
        let parsed = null;
        try { parsed = JSON.parse(text); } catch { parsed = text; }
        resolve({ status: response.statusCode, body: parsed });
      });
    });
    request.on('error', reject);
    if (data) { request.write(data); }
    request.end();
  });
}

async function requestJson(baseUrl, method, pathname, body) {
  const result = await rawRequest(baseUrl, method, pathname, body);
  if (result.status >= 400) {
    throw new Error(`HTTP ${result.status}: ${JSON.stringify(result.body)}`);
  }
  return result.body;
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function connectSession(server, cliPath) {
  const previous = process.env.PROBEX_CLI_PATH;
  process.env.PROBEX_CLI_PATH = cliPath;
  try {
    const session = await requestJson(server.url, 'POST', '/api/serial/connect', { port: '/dev/ttyFAKE0' });
    const deadline = Date.now() + 5000;
    while (Date.now() < deadline) {
      const current = await requestJson(server.url, 'GET', `/api/sessions/${session.sessionId}`);
      if (current.state === 'connected') { return current; }
      await sleep(20);
    }
    throw new Error('session never connected');
  } finally {
    if (previous === undefined) { delete process.env.PROBEX_CLI_PATH; } else { process.env.PROBEX_CLI_PATH = previous; }
  }
}

// The same minimal RFC6455 reader the agent tests use: the data events are the
// feature, and the only way to see them is to be on the socket.
function openWebSocket(baseUrl, onMessage) {
  return new Promise((resolve, reject) => {
    const request = http.request(`${baseUrl}/ws?token=${TEST_TOKEN}`, {
      agent: false,
      headers: {
        connection: 'Upgrade',
        upgrade: 'websocket',
        'sec-websocket-key': Buffer.from('0123456789abcdef').toString('base64'),
        'sec-websocket-version': '13',
      },
    });
    request.on('upgrade', (_response, socket) => {
      let buffer = Buffer.alloc(0);
      socket.on('data', (chunk) => {
        buffer = Buffer.concat([buffer, chunk]);
        for (;;) {
          const frame = readFrame(buffer);
          if (!frame) { return; }
          buffer = buffer.subarray(frame.consumed);
          if (frame.opcode === 1) {
            try { onMessage(JSON.parse(frame.payload.toString('utf8'))); } catch { /* test bug if it happens */ }
          }
        }
      });
      socket.on('error', reject);
      resolve({ socket, close: () => socket.destroy() });
    });
    request.on('error', reject);
    request.end();
  });
}

function readFrame(buffer) {
  if (buffer.length < 2) { return null; }
  const opcode = buffer[0] & 0x0f;
  const masked = (buffer[1] & 0x80) !== 0;
  let length = buffer[1] & 0x7f;
  let offset = 2;
  if (length === 126) {
    if (buffer.length < offset + 2) { return null; }
    length = buffer.readUInt16BE(offset);
    offset += 2;
  } else if (length === 127) {
    if (buffer.length < offset + 8) { return null; }
    length = Number(buffer.readBigUInt64BE(offset));
    offset += 8;
  }
  if (masked) { offset += 4; }
  if (buffer.length < offset + length) { return null; }
  return { opcode, payload: buffer.subarray(offset, offset + length), consumed: offset + length };
}

async function waitFor(predicate, timeoutMs = 5000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    // Awaited, not just called: an async predicate returns a truthy Promise on
    // the first poll, which would make this helper report success before the
    // state it is waiting for exists.
    if (await predicate()) { return true; }
    await sleep(20);
  }
  return false;
}

test('an embedded terminal runs a CLI in a PTY and mirrors its screen', async () => {
  const userDataPath = tempDir('probex-agentterm-');
  const bridgePath = writeEchoBridge(tempDir('probex-agentterm-bridge-'));
  const cliPath = writeFakeAgentCli(tempDir('probex-agentterm-cli-'));
  process.env.PROBEX_AGENT_CLI_PATH = cliPath;
  const previousBridge = process.env.PROBEX_CLI_PATH;
  const server = createAppServer({ userDataPath });
  await server.start();
  const events = [];
  const ws = await openWebSocket(server.url, (event) => events.push(event));
  try {
    const session = await connectSession(server, bridgePath);

    const created = await requestJson(server.url, 'POST', '/api/agent-terminals', {
      sessionId: session.sessionId, tool: 'claude', cols: 100, rows: 30,
    });
    assert.equal(created.terminal.terminalId.startsWith('aterm_'), true);
    assert.equal(created.terminal.tool, 'claude');
    assert.equal(created.terminal.state, 'running');
    assert.equal(created.terminal.cols, 100, 'the size the panel asked for is the size the CLI is started at');
    assert.equal(created.terminal.rows, 30);

    // The program's own banner reaches the socket, decoded, without anything
    // re-rendering it in between. Wait for the echo because that is the proof
    // the PTY is both readable and writable.
    await requestJson(server.url, 'POST', `/api/agent-terminals/${created.terminal.terminalId}/input`, {
      text: 'hi\r',
    });
    const gotEcho = await waitFor(() => {
      const text = events
        .filter((event) => event.type === 'agent.terminal.data' && event.terminalId === created.terminal.terminalId)
        .map((event) => Buffer.from(event.data, 'base64').toString('utf8'))
        .join('');
      return text.includes('you said: hi');
    });
    assert.equal(gotEcho, true, 'the CLI’s echo must arrive as bytes, not as a parsed event');

    // A resize is forwarded to the PTY; the response reports what it accepted.
    const resized = await requestJson(server.url, 'POST', `/api/agent-terminals/${created.terminal.terminalId}/resize`, {
      cols: 140, rows: 40,
    });
    assert.equal(resized.cols, 140);
    assert.equal(resized.rows, 40);

    // `quit` makes the fake CLI exit; the exit is announced with its code.
    await requestJson(server.url, 'POST', `/api/agent-terminals/${created.terminal.terminalId}/input`, {
      text: 'quit\r',
    });
    const exited = await waitFor(() => events.some((event) => (
      event.type === 'agent.terminal.exit' && event.terminalId === created.terminal.terminalId
    )));
    assert.equal(exited, true, 'the exit must be announced, or the panel would look live forever');
    const exitEvent = events.find((event) => event.type === 'agent.terminal.exit' && event.terminalId === created.terminal.terminalId);
    assert.equal(exitEvent.exitCode, 0);

    // The server kept the screen tail, which is what a renderer that reloaded
    // mid-conversation repaints from.
    const refreshed = await requestJson(server.url, 'GET', `/api/agent-terminals/${created.terminal.terminalId}`);
    assert.match(refreshed.replay, /you said: hi/);
    assert.match(refreshed.replay, /bye/);
    assert.equal(refreshed.terminal.state, 'exited');
  } finally {
    ws.close();
    server.stop();
    delete process.env.PROBEX_AGENT_CLI_PATH;
    if (previousBridge === undefined) { delete process.env.PROBEX_CLI_PATH; } else { process.env.PROBEX_CLI_PATH = previousBridge; }
  }
});

test('the argv the app builds is what reaches the CLI, and it carries no token', async () => {
  const userDataPath = tempDir('probex-agentterm-argv-');
  const bridgePath = writeEchoBridge(tempDir('probex-agentterm-argv-bridge-'));
  const cliDir = tempDir('probex-agentterm-argv-cli-');
  const argvPath = path.join(cliDir, 'argv.json');
  const cliPath = path.join(cliDir, 'fake-agent-cli');
  fs.writeFileSync(cliPath, `#!/usr/bin/env node
const fs = require('fs');
fs.writeFileSync(${JSON.stringify(argvPath)}, JSON.stringify(process.argv.slice(2)));
setTimeout(() => process.exit(0), 1500);
`, 'utf8');
  fs.chmodSync(cliPath, 0o755);
  process.env.PROBEX_AGENT_CLI_PATH = cliPath;
  const previousBridge = process.env.PROBEX_CLI_PATH;
  const server = createAppServer({ userDataPath });
  await server.start();
  try {
    const session = await connectSession(server, bridgePath);
    const created = await requestJson(server.url, 'POST', '/api/agent-terminals', {
      sessionId: session.sessionId, tool: 'claude',
    });
    const appeared = await waitFor(() => fs.existsSync(argvPath), 5000);
    assert.equal(appeared, true);
    const argv = JSON.parse(fs.readFileSync(argvPath, 'utf8'));
    assert.equal(argv.includes('--strict-mcp-config'), true, 'only the routed MCP server may be loaded');
    assert.equal(argv[argv.indexOf('--allowedTools') + 1], 'mcp__probex__*');
    const configPath = argv[argv.indexOf('--mcp-config') + 1];
    assert.equal(fs.existsSync(configPath), true);
    const config = JSON.parse(fs.readFileSync(configPath, 'utf8'));
    assert.equal(config.mcpServers.probex.env.PROBEX_SESSION_TOKEN !== undefined, true, 'the scoped token belongs in the config environment');
    assert.equal(argv.some((item) => /PROBEX_SESSION_TOKEN|atk_/.test(item)), false, 'the token must never be an argument');
    // Destroying the terminal removes the credential with it.
    await requestJson(server.url, 'DELETE', `/api/agent-terminals/${created.terminal.terminalId}`);
    const cleaned = await waitFor(() => !fs.existsSync(configPath), 3000);
    assert.equal(cleaned, true, 'the token file must not outlive the terminal that used it');
  } finally {
    server.stop();
    delete process.env.PROBEX_AGENT_CLI_PATH;
    if (previousBridge === undefined) { delete process.env.PROBEX_CLI_PATH; } else { process.env.PROBEX_CLI_PATH = previousBridge; }
  }
});

test('embedded terminals are refused for a missing session and a non-serial one', async () => {
  const userDataPath = tempDir('probex-agentterm-refuse-');
  const bridgePath = writeEchoBridge(tempDir('probex-agentterm-refuse-bridge-'));
  const previousBridge = process.env.PROBEX_CLI_PATH;
  const server = createAppServer({ userDataPath });
  await server.start();
  try {
    const missing = await rawRequest(server.url, 'POST', '/api/agent-terminals', {
      sessionId: 'sess_nope', tool: 'claude',
    });
    assert.equal(missing.status, 404);
    assert.equal(missing.body.error.code, 'SESSION_NOT_FOUND');

    const session = await connectSession(server, bridgePath);
    const badTool = await rawRequest(server.url, 'POST', '/api/agent-terminals', {
      sessionId: session.sessionId, tool: 'copilot',
    });
    assert.equal(badTool.status, 400);
    assert.equal(badTool.body.error.code, 'AGENT_TERMINAL_UNSUPPORTED_TOOL');

    // An SSH session cannot be driven by the serial MCP route, so it is
    // refused by name rather than started into a dead end.
    const sshSession = await requestJson(server.url, 'POST', '/api/ssh/connect', {
      host: '127.0.0.1', port: 2222, promptLogin: true, getPty: true, command: '',
    });
    const wrongType = await rawRequest(server.url, 'POST', '/api/agent-terminals', {
      sessionId: sshSession.sessionId, tool: 'claude',
    });
    assert.equal(wrongType.status, 400);
    assert.equal(wrongType.body.error.code, 'AGENT_TERMINAL_UNSUPPORTED_SESSION');
  } finally {
    server.stop();
    if (previousBridge === undefined) { delete process.env.PROBEX_CLI_PATH; } else { process.env.PROBEX_CLI_PATH = previousBridge; }
  }
});

test('closing the session a terminal drives stops that terminal', async () => {
  const userDataPath = tempDir('probex-agentterm-session-');
  const bridgePath = writeEchoBridge(tempDir('probex-agentterm-session-bridge-'));
  const cliPath = writeFakeAgentCli(tempDir('probex-agentterm-session-cli-'));
  process.env.PROBEX_AGENT_CLI_PATH = cliPath;
  const previousBridge = process.env.PROBEX_CLI_PATH;
  const server = createAppServer({ userDataPath });
  await server.start();
  const events = [];
  const ws = await openWebSocket(server.url, (event) => events.push(event));
  try {
    const session = await connectSession(server, bridgePath);
    const created = await requestJson(server.url, 'POST', '/api/agent-terminals', {
      sessionId: session.sessionId, tool: 'claude',
    });
    await requestJson(server.url, 'POST', `/api/serial/${session.sessionId}/disconnect`, {});
    const reaped = await waitFor(() => events.some((event) => (
      event.type === 'agent.terminal.exit'
      && event.terminalId === created.terminal.terminalId
      && event.reason === 'session_closed'
    )));
    assert.equal(reaped, true, 'a CLI aimed at a closed port must not keep running');
    const list = await requestJson(server.url, 'GET', '/api/agent-terminals');
    assert.equal(list.terminals.some((entry) => entry.terminalId === created.terminal.terminalId), false);
  } finally {
    ws.close();
    server.stop();
    delete process.env.PROBEX_AGENT_CLI_PATH;
    if (previousBridge === undefined) { delete process.env.PROBEX_CLI_PATH; } else { process.env.PROBEX_CLI_PATH = previousBridge; }
  }
});

test('a CLI that exits immediately is reported as exited, not as running', async () => {
  const userDataPath = tempDir('probex-agentterm-exit-');
  const bridgePath = writeEchoBridge(tempDir('probex-agentterm-exit-bridge-'));
  const cliPath = writeFakeAgentCli(tempDir('probex-agentterm-exit-cli-'), { exitOnStart: true });
  process.env.PROBEX_AGENT_CLI_PATH = cliPath;
  const previousBridge = process.env.PROBEX_CLI_PATH;
  const server = createAppServer({ userDataPath });
  await server.start();
  try {
    const session = await connectSession(server, bridgePath);
    const created = await requestJson(server.url, 'POST', '/api/agent-terminals', {
      sessionId: session.sessionId, tool: 'claude',
    });
    const settled = await waitFor(async () => {
      const current = await requestJson(server.url, 'GET', `/api/agent-terminals/${created.terminal.terminalId}`);
      return current.terminal.state === 'exited';
    });
    assert.equal(settled, true, 'an exit must be visible without the renderer having to guess');
    const current = await requestJson(server.url, 'GET', `/api/agent-terminals/${created.terminal.terminalId}`);
    assert.equal(current.terminal.exitCode, 3);
    // Its replay carries what the program printed before it died; that text is
    // the only explanation the human gets.
    assert.match(current.replay, /bye/);
  } finally {
    server.stop();
    delete process.env.PROBEX_AGENT_CLI_PATH;
    if (previousBridge === undefined) { delete process.env.PROBEX_CLI_PATH; } else { process.env.PROBEX_CLI_PATH = previousBridge; }
  }
});

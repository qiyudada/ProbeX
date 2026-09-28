// The seam between the two halves of agent mode.
//
// Everything else stubs one side or the other: the JS tests fake the MCP agent,
// the Python tests fake the HTTP transport. This one runs both for real -- the
// actual `src/mcp_server.py` over stdio, posting to an actual app-server -- so
// the contract they share is checked rather than assumed. A field renamed on one
// side and not the other would pass both suites and fail here.

const assert = require('assert/strict');
const { spawn } = require('child_process');
const fs = require('fs');
const http = require('http');
const path = require('path');
const test = require('node:test');
const { createAppServer } = require('../app-server');

const TEST_TOKEN = 'test-token-agent-bridge';
process.env.PROBEX_API_TOKEN = TEST_TOKEN;

const repoRoot = path.resolve(__dirname, '..', '..', '..');

// The real MCP server, driven over the stdio transport it actually speaks.
class McpClient {
  constructor(child) {
    this.child = child;
    this.buffer = '';
    this.pending = new Map();
    this.stderr = '';
    child.stdout.on('data', (chunk) => {
      this.buffer += chunk.toString('utf8');
      let index;
      while ((index = this.buffer.indexOf('\n')) !== -1) {
        const line = this.buffer.slice(0, index);
        this.buffer = this.buffer.slice(index + 1);
        if (!line.trim()) { continue; }
        const message = JSON.parse(line);
        const resolve = this.pending.get(message.id);
        if (resolve) {
          this.pending.delete(message.id);
          resolve(message);
        }
      }
    });
    child.stderr.on('data', (chunk) => (this.stderr += chunk.toString('utf8')));
  }

  static start(args, env) {
    const child = spawn('python', ['-m', 'src.cli', 'mcp', ...args], {
      cwd: repoRoot,
      env: { ...process.env, ...env },
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    return new McpClient(child);
  }

  send(payload) {
    return new Promise((resolve) => {
      this.pending.set(payload.id, resolve);
      this.child.stdin.write(`${JSON.stringify(payload)}\n`);
    });
  }

  call(name, args) {
    return this.send({
      jsonrpc: '2.0',
      id: Math.floor(Math.random() * 1e9),
      method: 'tools/call',
      params: { name, arguments: args },
    });
  }

  stop() {
    this.child.kill();
  }
}

async function connectedSession(server, cliPath) {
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

function echoBridge(dir, reply) {
  const receivedPath = path.join(dir, 'received.jsonl');
  const cliPath = path.join(dir, 'fake-bridge');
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
      fs.appendFileSync(${JSON.stringify(receivedPath)}, JSON.stringify([...Buffer.from(line.slice(marker.length), 'base64')]) + '\\n');
      process.stdout.write(Buffer.from(${JSON.stringify(reply)}, 'utf8'));
    }
  }
});
`, 'utf8');
  fs.chmodSync(cliPath, 0o755);
  return { cliPath, receivedPath };
}

function receivedWrites(receivedPath) {
  if (!fs.existsSync(receivedPath)) { return []; }
  return fs.readFileSync(receivedPath, 'utf8').split('\n').filter(Boolean)
    .map((line) => Buffer.from(JSON.parse(line)));
}

test('the real MCP server drives a real app-server session', async () => {
  const userDataPath = tempUserDataPath();
  const bridgeDir = tempUserDataPath();
  const { cliPath, receivedPath } = echoBridge(bridgeDir, 'wlan0 ...\r\n');

  const server = createAppServer({ userDataPath });
  await server.start();
  let mcp = null;
  try {
    const session = await connectedSession(server, cliPath);

    mcp = McpClient.start(
      [
        '--session-endpoint', server.url,
        '--session-id', session.sessionId,
        '--agent-id', 'agt_bridge',
        '--session-port', session.port,
        '--session-baud', String(session.baudrate),
      ],
      { PROBEX_SESSION_TOKEN: TEST_TOKEN },
    );

    const init = await mcp.send({ jsonrpc: '2.0', id: 1, method: 'initialize', params: {} });
    assert.equal(init.result.serverInfo.name, 'probex');

    // Under routing the schema stops claiming the port is the caller's choice.
    const listed = await mcp.send({ jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} });
    const send = listed.result.tools.find((tool) => tool.name === 'serial_send');
    assert.equal(send.inputSchema.required.includes('port'), false);

    const sent = await mcp.call('serial_send', { text: 'cat /etc/config/wireless' });
    const payload = JSON.parse(sent.result.content[0].text);
    assert.equal(sent.result.isError, false, JSON.stringify(payload));
    assert.equal(payload.port, session.port, 'the payload names the session, not the request');
    assert.equal(payload.written_bytes, 26);
    assert.equal(payload.read_failed, false);
    assert.equal(payload.response, 'wlan0 ...\r\n');
    assert.deepEqual(receivedWrites(receivedPath)[0], Buffer.from('cat /etc/config/wireless\r\n'));

    // A capture goes through the app's live stream and still lands as evidence.
    // The port is driven from the app side -- the human's own route -- while the
    // window is open. It has to be the app side: the MCP server's stdio loop is
    // strictly serial, so the agent itself cannot write while it is capturing.
    // Reading a session somebody else is driving is the case that matters.
    const captured = mcp.call('serial_capture', { duration_s: 0.4 });
    await sleep(80);
    await requestJson(server.url, 'POST', `/api/serial/${session.sessionId}/send-text`, {
      text: 'AT',
      lineEnding: 'crlf',
    });
    const captureResult = (await captured).result;
    const digest = JSON.parse(captureResult.content[0].text);
    assert.equal(captureResult.isError, false, JSON.stringify(digest));
    assert.ok(digest.capture_id);
    assert.equal(digest.session_id, session.sessionId);
    assert.ok(digest.provenance.raw_sha256);

    // And the capture is greppable by id afterwards, like any other.
    const grepped = await mcp.call('log_grep', { capture: digest.capture_id, pattern: 'wlan0' });
    assert.equal(grepped.result.isError, false, grepped.result.content[0].text);
    assert.ok(JSON.parse(grepped.result.content[0].text).hits.length >= 1);

    // Asking for a port this session does not hold is refused, not redirected.
    const wrong = await mcp.call('serial_send', { port: '/dev/ttyUSB99', text: 'AT' });
    assert.equal(wrong.result.isError, true);
    assert.match(wrong.result.content[0].text, /\/dev\/ttyUSB99/);
  } finally {
    if (mcp) { mcp.stop(); }
    server.stop();
  }
});

test('with no endpoint the tools behave exactly as they did before', async () => {
  // No --session-endpoint: the same call must reach for the port itself and
  // fail on the port, rather than looking for a desktop app that is not there.
  const mcp = McpClient.start([], {});
  try {
    const sent = await mcp.call('serial_send', { port: '/dev/ttyDEFINITELY_MISSING', text: 'AT' });

    assert.equal(sent.result.isError, true);
    const message = sent.result.content[0].text;
    assert.match(message, /ttyDEFINITELY_MISSING/);
    assert.equal(/probeX|probeX 拒绝|连不上/.test(message), false, message);
  } finally {
    mcp.stop();
  }
});

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

const tempPaths = [];
test.after(() => {
  for (const dir of tempPaths) {
    try { fs.rmSync(dir, { recursive: true, force: true }); } catch {}
  }
});

function tempUserDataPath() {
  const dir = fs.mkdtempSync(path.join(require('os').tmpdir(), 'probex-bridge-'));
  tempPaths.push(dir);
  return dir;
}

function requestJson(baseUrl, method, pathname, body) {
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
      const chunks = [];
      response.on('data', (chunk) => chunks.push(chunk));
      response.on('end', () => {
        const text = Buffer.concat(chunks).toString('utf8');
        if (response.statusCode >= 400) {
          reject(new Error(`HTTP ${response.statusCode}: ${text}`));
          return;
        }
        resolve(JSON.parse(text));
      });
    });
    request.on('error', reject);
    if (data) { request.write(data); }
    request.end();
  });
}

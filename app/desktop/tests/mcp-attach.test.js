// External MCP attachments: the scoped-token path.
//
// The in-app agent is covered elsewhere. What matters here is the boundary:
// an outside agent must get a token that reaches the connected-session
// snapshot at exactly the access level the user chose, and detaching must revoke
// it. A regression that widened the scope would otherwise look like a working
// feature in every other test.

const assert = require('assert/strict');
const fs = require('fs');
const http = require('http');
const os = require('os');
const path = require('path');
const test = require('node:test');
const { createAppServer } = require('../app-server');

const TEST_TOKEN = 'test-token-mcp-attach';
process.env.PROBEX_API_TOKEN = TEST_TOKEN;

test('an attachment config covers connected serial sessions and carries no token in argv', async () => {
  const userDataPath = tempUserDataPath();
  const bridgeDir = tempUserDataPath();
  const cliPath = writeEchoBridge(bridgeDir);
  const previous = process.env.PROBEX_CLI_PATH;
  process.env.PROBEX_CLI_PATH = cliPath;
  const server = createAppServer({ userDataPath });
  await server.start();
  try {
    const session = await connectSession(server, '/dev/ttyFAKE0');
    const created = await request(server.url, 'POST', '/api/mcp/attach', {
      body: { sessionId: session.sessionId, mode: 'read', label: 'desk claude', ttlMinutes: 30 },
    });

    assert.equal(created.status, 201, JSON.stringify(created.body));
    const attachment = created.body.attachment;
    assert.match(attachment.attachId, /^atc_/);
    assert.equal(attachment.sessionId, session.sessionId);
    assert.equal(attachment.mode, 'read');
    assert.equal(attachment.label, 'desk claude');
    assert.equal(attachment.configPath.startsWith(path.join(userDataPath, 'mcp')), true);

    const serverEntry = created.body.config.mcpServers.probex;
    const joined = serverEntry.args.join(' ');
    assert.match(joined, /mcp --session-endpoint http:\/\/127\.0\.0\.1:\d+/);
    assert.match(joined, new RegExp(`--session-id ${session.sessionId}`));
    assert.match(joined, new RegExp(`--agent-id ${attachment.attachId}`));
    assert.match(joined, /--session-port \/dev\/ttyFAKE0/);
    assert.equal(joined.includes(created.body.token), false, 'the scoped token must not be an argument');
    assert.equal(serverEntry.env.PROBEX_SESSION_TOKEN, created.body.token);
    assert.ok(serverEntry.env.PYTHONPATH, 'an external client may replace the environment; PYTHONPATH must be explicit');
    assert.equal(serverEntry.alwaysLoad, true);

    // The file on disk is the credential; it must not be world-readable.
    assert.equal(fs.statSync(attachment.configPath).mode & 0o777, 0o600);

    const listed = await request(server.url, 'GET', '/api/mcp/attachments');
    assert.equal(listed.status, 200);
    assert.equal(listed.body.attachments.length, 1);
    assert.equal(listed.body.attachments[0].attachId, attachment.attachId);
    assert.equal(listed.body.attachments[0].token, undefined, 'the list must not re-expose the token');
  } finally {
    server.stop();
    restoreCliPath(previous);
  }
});

test('a write attachment routes to each connected port, but not sessions opened later', async () => {
  const userDataPath = tempUserDataPath();
  const bridgeDir = tempUserDataPath();
  const cliPath = writeEchoBridge(bridgeDir);
  const previous = process.env.PROBEX_CLI_PATH;
  process.env.PROBEX_CLI_PATH = cliPath;
  const server = createAppServer({ userDataPath });
  await server.start();
  try {
    const first = await connectSession(server, '/dev/ttyFAKE0');
    const second = await connectSession(server, '/dev/ttyFAKE1');
    const created = await request(server.url, 'POST', '/api/mcp/attach', {
      body: { sessionId: first.sessionId, mode: 'write' },
    });
    assert.equal(created.status, 201, JSON.stringify(created.body));

    const mcpServers = created.body.config.mcpServers;
    assert.deepEqual(Object.keys(mcpServers), ['probex']);
    assert.equal(created.body.attachment.sessionIds.length, 2);
    assert.match(created.body.command, /mcp__probex__\*/);
    const serverEntry = mcpServers.probex;
    assert.match(serverEntry.args.join(' '), new RegExp(`--session-id ${first.sessionId}`));
    assert.deepEqual(JSON.parse(serverEntry.env.PROBEX_SESSION_TARGETS), [
      { session_id: first.sessionId, port: '/dev/ttyFAKE0', baudrate: 115200 },
      { session_id: second.sessionId, port: '/dev/ttyFAKE1', baudrate: 115200 },
    ]);
    const conflictingAgent = await request(server.url, 'POST', '/api/agent/run', {
      body: { sessionId: second.sessionId, question: 'check status' },
    });
    assert.equal(conflictingAgent.status, 409);
    assert.equal(conflictingAgent.body.error.code, 'SESSION_BUSY');

    for (const session of [first, second]) {
      const sent = await request(server.url, 'POST', `/api/serial/${session.sessionId}/agent-exec`, {
        token: created.body.token,
        body: { agentId: created.body.attachment.attachId, text: 'AT', responseTimeoutMs: 500 },
      });
      assert.equal(sent.status, 200, JSON.stringify(sent.body));
      assert.match(sent.body.response, /OK/);
    }

    const later = await connectSession(server, '/dev/ttyFAKE2');
    const outsideScope = await request(server.url, 'POST', `/api/serial/${later.sessionId}/agent-session`, {
      token: created.body.token,
      body: {},
    });
    assert.equal(outsideScope.status, 403);
    assert.equal(outsideScope.body.error.code, 'ATTACH_SCOPE');
  } finally {
    server.stop();
    restoreCliPath(previous);
  }
});

test('a read-only attachment can inspect the session but cannot write', async () => {
  const userDataPath = tempUserDataPath();
  const bridgeDir = tempUserDataPath();
  const cliPath = writeEchoBridge(bridgeDir);
  const previous = process.env.PROBEX_CLI_PATH;
  process.env.PROBEX_CLI_PATH = cliPath;
  const server = createAppServer({ userDataPath });
  await server.start();
  try {
    const session = await connectSession(server, '/dev/ttyFAKE0');
    const created = await request(server.url, 'POST', '/api/mcp/attach', {
      body: { sessionId: session.sessionId, mode: 'read' },
    });
    const token = created.body.token;

    const info = await request(server.url, 'POST', `/api/serial/${session.sessionId}/agent-session`, {
      token,
      body: { tailBytes: 4096 },
    });
    assert.equal(info.status, 200, JSON.stringify(info.body));
    assert.equal(info.body.session_id, session.sessionId);
    assert.equal(info.body.port, '/dev/ttyFAKE0');
    assert.match(info.body.tail, /boot ready/, 'the tail comes from the app log, not from opening the port');

    const refused = await request(server.url, 'POST', `/api/serial/${session.sessionId}/agent-exec`, {
      token,
      body: { agentId: created.body.attachment.attachId, text: 'AT' },
    });
    assert.equal(refused.status, 403, JSON.stringify(refused.body));
    assert.equal(refused.body.error.code, 'ATTACH_SCOPE');

    // Nor may the token reach anything outside its session routes.
    for (const pathname of ['/api/sessions', '/api/profile', '/api/serial/ports']) {
      const blocked = await request(server.url, 'GET', pathname, { token });
      assert.equal(blocked.status, 403, `${pathname}: ${JSON.stringify(blocked.body)}`);
      assert.equal(blocked.body.error.code, 'ATTACH_SCOPE');
    }

    // Health stays reachable, but only with the minimal payload: a scoped
    // token must not be able to map the host.
    const health = await request(server.url, 'GET', '/api/health', { token });
    assert.equal(health.status, 200);
    assert.equal(health.body.ok, true);
    assert.equal(health.body.dataDir, undefined);
    assert.equal(health.body.cliPath, undefined);
  } finally {
    server.stop();
    restoreCliPath(previous);
  }
});

test('a write attachment can send a command, but only as itself', async () => {
  const userDataPath = tempUserDataPath();
  const bridgeDir = tempUserDataPath();
  const cliPath = writeEchoBridge(bridgeDir);
  const previous = process.env.PROBEX_CLI_PATH;
  process.env.PROBEX_CLI_PATH = cliPath;
  const server = createAppServer({ userDataPath });
  await server.start();
  try {
    const session = await connectSession(server, '/dev/ttyFAKE0');
    const created = await request(server.url, 'POST', '/api/mcp/attach', {
      body: { sessionId: session.sessionId, mode: 'write' },
    });
    const attachId = created.body.attachment.attachId;
    const token = created.body.token;

    const mismatch = await request(server.url, 'POST', `/api/serial/${session.sessionId}/agent-exec`, {
      token,
      body: { agentId: 'agt_somebody_else', text: 'AT' },
    });
    assert.equal(mismatch.status, 403, JSON.stringify(mismatch.body));
    assert.equal(mismatch.body.error.code, 'ATTACH_AGENT_MISMATCH');

    const sent = await request(server.url, 'POST', `/api/serial/${session.sessionId}/agent-exec`, {
      token,
      body: { agentId: attachId, text: 'AT', responseTimeoutMs: 500 },
    });
    assert.equal(sent.status, 200, JSON.stringify(sent.body));
    assert.equal(sent.body.ok, true);
    assert.equal(sent.body.written_bytes, 4, 'AT plus CRLF');
    assert.match(sent.body.response, /OK/);
  } finally {
    server.stop();
    restoreCliPath(previous);
  }
});

test('detaching revokes the token and removes the config file', async () => {
  const userDataPath = tempUserDataPath();
  const bridgeDir = tempUserDataPath();
  const cliPath = writeEchoBridge(bridgeDir);
  const previous = process.env.PROBEX_CLI_PATH;
  process.env.PROBEX_CLI_PATH = cliPath;
  const server = createAppServer({ userDataPath });
  await server.start();
  try {
    const session = await connectSession(server, '/dev/ttyFAKE0');
    const created = await request(server.url, 'POST', '/api/mcp/attach', {
      body: { sessionId: session.sessionId, mode: 'read' },
    });
    const { attachId, configPath } = created.body.attachment;
    assert.equal(fs.existsSync(configPath), true);

    const detached = await request(server.url, 'DELETE', `/api/mcp/attach/${attachId}`);
    assert.equal(detached.status, 200);
    await waitFor(() => !fs.existsSync(configPath), 'config file was not removed');

    const dead = await request(server.url, 'POST', `/api/serial/${session.sessionId}/agent-session`, {
      token: created.body.token,
      body: {},
    });
    assert.equal(dead.status, 401, JSON.stringify(dead.body));
  } finally {
    server.stop();
    restoreCliPath(previous);
  }
});

test('closing the session revokes every attachment bound to it', async () => {
  const userDataPath = tempUserDataPath();
  const bridgeDir = tempUserDataPath();
  const cliPath = writeEchoBridge(bridgeDir);
  const previous = process.env.PROBEX_CLI_PATH;
  process.env.PROBEX_CLI_PATH = cliPath;
  const server = createAppServer({ userDataPath });
  await server.start();
  try {
    const session = await connectSession(server, '/dev/ttyFAKE0');
    const first = await request(server.url, 'POST', '/api/mcp/attach', {
      body: { sessionId: session.sessionId, mode: 'read' },
    });
    const second = await request(server.url, 'POST', '/api/mcp/attach', {
      body: { sessionId: session.sessionId, mode: 'read' },
    });
    assert.equal(first.status, 201);
    assert.equal(second.status, 201);

    const disconnected = await request(server.url, 'POST', `/api/serial/${session.sessionId}/disconnect`);
    assert.equal(disconnected.status, 200);

    await waitFor(
      () => !fs.existsSync(first.body.attachment.configPath)
        && !fs.existsSync(second.body.attachment.configPath),
      'config files survived the session closing',
    );
    const listed = await request(server.url, 'GET', '/api/mcp/attachments');
    assert.deepEqual(listed.body.attachments, []);
  } finally {
    server.stop();
    restoreCliPath(previous);
  }
});

test('one write attachment per session, and no in-app agent alongside it', async () => {
  const userDataPath = tempUserDataPath();
  const bridgeDir = tempUserDataPath();
  const cliPath = writeEchoBridge(bridgeDir);
  const previous = process.env.PROBEX_CLI_PATH;
  process.env.PROBEX_CLI_PATH = cliPath;
  const server = createAppServer({ userDataPath });
  await server.start();
  try {
    const session = await connectSession(server, '/dev/ttyFAKE0');
    const first = await request(server.url, 'POST', '/api/mcp/attach', {
      body: { sessionId: session.sessionId, mode: 'write' },
    });
    assert.equal(first.status, 201);

    const second = await request(server.url, 'POST', '/api/mcp/attach', {
      body: { sessionId: session.sessionId, mode: 'write' },
    });
    assert.equal(second.status, 409, JSON.stringify(second.body));
    assert.equal(second.body.error.code, 'ATTACH_EXISTS');

    // A read-only attachment may coexist, because it cannot write.
    const readOnly = await request(server.url, 'POST', '/api/mcp/attach', {
      body: { sessionId: session.sessionId, mode: 'read' },
    });
    assert.equal(readOnly.status, 201);

    const run = await request(server.url, 'POST', '/api/agent/run', {
      body: { sessionId: session.sessionId, question: '在吗' },
    });
    assert.equal(run.status, 409, JSON.stringify(run.body));
    assert.equal(run.body.error.code, 'SESSION_BUSY');
  } finally {
    server.stop();
    restoreCliPath(previous);
  }
});

test('attachments are master-token only', async () => {
  const userDataPath = tempUserDataPath();
  const bridgeDir = tempUserDataPath();
  const cliPath = writeEchoBridge(bridgeDir);
  const previous = process.env.PROBEX_CLI_PATH;
  process.env.PROBEX_CLI_PATH = cliPath;
  const server = createAppServer({ userDataPath });
  await server.start();
  try {
    const session = await connectSession(server, '/dev/ttyFAKE0');
    const created = await request(server.url, 'POST', '/api/mcp/attach', {
      body: { sessionId: session.sessionId, mode: 'read' },
    });
    const token = created.body.token;

    const mint = await request(server.url, 'POST', '/api/mcp/attach', {
      token,
      body: { sessionId: session.sessionId, mode: 'write' },
    });
    assert.equal(mint.status, 403, 'an attachment must not be able to widen its own scope');

    const list = await request(server.url, 'GET', '/api/mcp/attachments', { token });
    assert.equal(list.status, 403);

    const noToken = await request(server.url, 'POST', '/api/mcp/attach', {
      token: '',
      body: { sessionId: session.sessionId, mode: 'read' },
    });
    assert.equal(noToken.status, 401);
  } finally {
    server.stop();
    restoreCliPath(previous);
  }
});

// ── Harness ───────────────────────────────────────────────────────────

function tempUserDataPath() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'probex-mcp-attach-'));
  tempPaths.push(dir);
  return dir;
}

const tempPaths = [];
test.after(() => {
  for (const dir of tempPaths) {
    try { fs.rmSync(dir, { recursive: true, force: true }); } catch {}
  }
});

function writeEchoBridge(dir) {
  const cliPath = path.join(dir, 'fake-bridge');
  fs.writeFileSync(cliPath, `#!/usr/bin/env node
// Stand-in for \`probex bridge\`: echoes a boot line and answers each write
// frame with OK, which is enough to exercise the log and write paths.
const marker = '\\u001dPROBEX_WRITE ';
let buffer = '';
process.stdout.write('boot ready\\n');
process.stdin.on('data', (chunk) => {
  buffer += chunk.toString('utf8');
  let idx;
  while ((idx = buffer.indexOf('\\n')) !== -1) {
    const line = buffer.slice(0, idx);
    buffer = buffer.slice(idx + 1);
    if (line.startsWith(marker)) {
      process.stdout.write('OK\\r\\n');
    }
  }
});
`, 'utf8');
  fs.chmodSync(cliPath, 0o755);
  return cliPath;
}

async function connectSession(server, port) {
  const session = await request(server.url, 'POST', '/api/serial/connect', { body: { port } });
  assert.equal(session.status, 200, JSON.stringify(session.body));
  await waitFor(async () => {
    const current = await request(server.url, 'GET', `/api/sessions/${session.body.sessionId}`);
    return current.body.state === 'connected';
  }, 'session never reached connected');
  return session.body;
}

async function waitFor(predicate, message) {
  const deadline = Date.now() + 5000;
  while (Date.now() < deadline) {
    // eslint-disable-next-line no-await-in-loop
    if (await predicate()) {
      return;
    }
    // eslint-disable-next-line no-await-in-loop
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  throw new Error(message);
}

function request(baseUrl, method, pathname, options = {}) {
  return new Promise((resolve, reject) => {
    const data = options.body ? JSON.stringify(options.body) : '';
    const token = options.token === undefined ? TEST_TOKEN : options.token;
    const headers = token ? { 'x-probex-token': token } : {};
    if (data) {
      headers['content-type'] = 'application/json';
      headers['content-length'] = Buffer.byteLength(data);
    }
    const req = http.request(`${baseUrl}${pathname}`, { method, agent: false, headers }, (response) => {
      const chunks = [];
      response.on('data', (chunk) => chunks.push(chunk));
      response.on('end', () => {
        const text = Buffer.concat(chunks).toString('utf8');
        let body = null;
        try { body = JSON.parse(text); } catch { body = null; }
        resolve({ status: response.statusCode, body, text });
      });
    });
    req.on('error', reject);
    if (data) {
      req.write(data);
    }
    req.end();
  });
}

function restoreCliPath(previous) {
  if (previous === undefined) {
    delete process.env.PROBEX_CLI_PATH;
  } else {
    process.env.PROBEX_CLI_PATH = previous;
  }
}

// Agent-driven session access: the AI writes through the same seam a human
// types into, so every command shows up in the terminal the user is watching.
//
// The seam that makes these tests possible without a real `claude` on PATH is
// PROBEX_CLI_PATH: whatever it points at is spawned in the CLI's place. The
// fakes below play both halves -- the agent that thinks, and (in one test) the
// MCP server the config tells it to spawn -- so the whole loop is exercised
// rather than mocked at the boundary.

const assert = require('assert/strict');
const fs = require('fs');
const http = require('http');
const path = require('path');
const test = require('node:test');
const { createAppServer } = require('../app-server');

const TEST_TOKEN = 'test-token-agent';
process.env.PROBEX_API_TOKEN = TEST_TOKEN;

// A stand-in for `probex bridge` that echoes a canned reply, so a write can be
// observed both as bytes on the wire and as text in the collected response.
function writeEchoBridge(dir, reply = 'OK\r\n') {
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
      const bytes = Buffer.from(line.slice(marker.length), 'base64');
      fs.appendFileSync(${JSON.stringify(receivedPath)}, JSON.stringify([...bytes]) + '\\n');
      process.stdout.write(Buffer.from(${JSON.stringify(reply)}, 'utf8'));
    }
  }
});
`, 'utf8');
  fs.chmodSync(cliPath, 0o755);
  return { cliPath, receivedPath };
}

function receivedWrites(receivedPath) {
  if (!fs.existsSync(receivedPath)) {
    return [];
  }
  return fs
    .readFileSync(receivedPath, 'utf8')
    .split('\n')
    .filter(Boolean)
    .map((line) => Buffer.from(JSON.parse(line)));
}

// A stand-in for `claude -p ... --output-format stream-json`. It calls the MCP
// HTTP endpoint the way a real MCP server would, then reports the exchange in
// the stream-json shape the app parses.
//
// `streamText` adds the token-by-token half of that shape. The measured stream
// (Claude Code 2.1.308 with `--include-partial-messages`) opens a thinking
// block, streams thousands of `thinking_delta`s inside it, closes it, opens a
// text block, streams `text_delta`s, and only then sends the whole block in an
// `assistant` event -- so the fake emits exactly that order.
function writeFakeAgent(dir, { tools, capturePath, fail = false, streamText = '', mcpServers } = {}) {
  const cliPath = path.join(dir, 'fake-agent');
  fs.writeFileSync(cliPath, `#!/usr/bin/env node
const fs = require('fs');
const http = require('http');

const argv = process.argv.slice(2);
const arg = (name) => argv[argv.indexOf(name) + 1];
const config = JSON.parse(fs.readFileSync(arg('--mcp-config'), 'utf8'));
const server = config.mcpServers.probex;
const out = (payload) => process.stdout.write(JSON.stringify(payload) + '\\n');

const record = ${JSON.stringify(capturePath || null)};
const dump = (extra) => {
  if (record) {
    fs.writeFileSync(record, JSON.stringify(Object.assign({
      agentArgv: argv.filter((item) => item !== argv[1]),
      config: {
        command: server.command,
        args: server.args,
        env: server.env,
        alwaysLoad: server.alwaysLoad,
        type: server.type,
      },
    }, extra), null, 2));
  }
};

if (${fail ? 'true' : 'false'}) {
  out({ type: 'system', subtype: 'init', mcp_servers: [], mcp_server_errors: 'boom' });
  out({ type: 'result', subtype: 'error_during_execution', is_error: true, num_turns: 1, result: 'nope' });
  process.exit(0);
}

out({ type: 'system', subtype: 'init', model: 'claude-fake', tools: ${JSON.stringify((tools || []).map((tool) => 'mcp__probex__' + tool.name))},
  mcp_servers: ${JSON.stringify(mcpServers || [{ name: 'probex', status: 'connected' }])}, mcp_server_errors: null });

const streamText = ${JSON.stringify(streamText)};
if (streamText) {
  const part = (event) => out({ type: 'stream_event', event });
  // A thinking block comes first and produces no assistant event at all. Its
  // deltas must not be mistaken for the answer.
  part({ type: 'message_start', message: { id: 'msg_1' } });
  part({ type: 'content_block_start', index: 0, content_block: { type: 'thinking', thinking: '' } });
  part({ type: 'content_block_delta', index: 0, delta: { type: 'thinking_delta', thinking: 'let me check' } });
  part({ type: 'content_block_stop', index: 0 });
  part({ type: 'content_block_start', index: 1, content_block: { type: 'text', text: '' } });
  for (let at = 0; at < streamText.length; at += 5) {
    part({ type: 'content_block_delta', index: 1, delta: { type: 'text_delta', text: streamText.slice(at, at + 5) } });
  }
  part({ type: 'content_block_stop', index: 1 });
  part({ type: 'message_delta' });
  part({ type: 'message_stop' });
  out({ type: 'assistant', message: { content: [{ type: 'text', text: streamText }] } });
}

const tools = ${JSON.stringify(tools || [{ name: 'serial_send', body: { text: 'AT' } }])};
for (const tool of tools) {
  out({ type: 'assistant', message: { content: [
    { type: 'tool_use', id: 'tu_' + tool.name, name: 'mcp__probex__' + tool.name, input: tool.body },
  ] } });
}

const results = [];
let pending = tools.length;
if (pending === 0) { dump({ results }); process.exit(0); }

for (const tool of tools) {
  const payload = JSON.stringify(tool.body || {});
  // Exactly what the generated config says to do: reach the app the session
  // belongs to, on the endpoint and with the token the config carries.
  const base = server.args[server.args.indexOf('--session-endpoint') + 1];
  const sessionId = server.args[server.args.indexOf('--session-id') + 1];
  const suffix = tool.name === 'serial_capture' ? 'agent-capture' : 'agent-exec';
  const req = http.request(base + '/api/serial/' + sessionId + '/' + suffix, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      'content-length': Buffer.byteLength(payload),
      'x-probex-token': server.env.PROBEX_SESSION_TOKEN,
    },
  }, (res) => {
    let text = '';
    res.on('data', (chunk) => (text += chunk));
    res.on('end', () => {
      results.push({ name: tool.name, status: res.statusCode, body: text });
      out({ type: 'user', message: { content: [
        { type: 'tool_result', tool_use_id: 'tu_' + tool.name, is_error: null, content: [{ type: 'text', text }] },
      ] } });
      pending -= 1;
      if (pending === 0) {
        out({ type: 'result', subtype: 'success', is_error: false, num_turns: 2, result: 'done' });
        dump({ results });
        process.exit(0);
      }
    });
  });
  req.write(payload);
  req.end();
}

setTimeout(() => process.exit(0), 15000);
`, 'utf8');
  fs.chmodSync(cliPath, 0o755);
  return cliPath;
}

async function waitForFile(filePath, timeoutMs = 5000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (fs.existsSync(filePath)) {
      return JSON.parse(fs.readFileSync(filePath, 'utf8'));
    }
    await sleep(25);
  }
  throw new Error(`Timed out waiting for ${filePath}`);
}

// ── A minimal RFC6455 client ──────────────────────────────────────────────
//
// The `agent.*` events are the whole point of this feature -- they are how the
// command becomes visible in the terminal -- and the only way to see them is to
// be on the socket. Server-to-client frames are unmasked, so reading one is a
// short parser rather than a library.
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
          if (!frame) {
            return;
          }
          buffer = buffer.subarray(frame.consumed);
          if (frame.opcode === 1) {
            try {
              onMessage(JSON.parse(frame.payload.toString('utf8')));
            } catch {
              // A frame the test cannot parse is a test bug, not a server bug.
            }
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
  if (buffer.length < 2) {
    return null;
  }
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
  if (masked) {
    offset += 4;
  }
  if (buffer.length < offset + length) {
    return null;
  }
  return { opcode, payload: buffer.subarray(offset, offset + length), consumed: offset + length };
}

// ── Tests ─────────────────────────────────────────────────────────────────

test('agent-exec writes through the bridge and returns the device reply', async () => {
  const userDataPath = tempUserDataPath();
  const bridgeDir = tempUserDataPath();
  const { cliPath, receivedPath } = writeEchoBridge(bridgeDir, 'AT\r\nOK\r\n');
  const previous = process.env.PROBEX_CLI_PATH;
  process.env.PROBEX_CLI_PATH = cliPath;

  const server = createAppServer({ userDataPath });
  await server.start();
  try {
    const session = await connectSession(server, { port: '/dev/ttyFAKE0' });

    const result = await requestJson(server.url, 'POST', `/api/serial/${session.sessionId}/agent-exec`, {
      agentId: 'agt_test',
      text: 'AT',
    });

    assert.equal(result.ok, true);
    // The command reached the wire with the caller's line ending, exactly as a
    // hand-typed one would.
    assert.deepEqual(receivedWrites(receivedPath)[0], Buffer.from('AT\r\n'));
    assert.equal(result.written_bytes, 4);
    // And the reply comes back to the agent, which is what lets it chain a
    // second command off the first.
    assert.equal(result.response, 'AT\r\nOK\r\n');
    assert.equal(result.state, 'connected');
    assert.equal(result.port, '/dev/ttyFAKE0');
  } finally {
    server.stop();
    restoreCliPath(previous);
  }
});

test('agent-exec announces the command before writing it', async () => {
  const userDataPath = tempUserDataPath();
  const bridgeDir = tempUserDataPath();
  const { cliPath } = writeEchoBridge(bridgeDir);
  const previous = process.env.PROBEX_CLI_PATH;
  process.env.PROBEX_CLI_PATH = cliPath;

  const server = createAppServer({ userDataPath });
  await server.start();
  const events = [];
  const socket = await openWebSocket(server.url, (event) => events.push(event));
  try {
    const session = await connectSession(server, { port: '/dev/ttyFAKE0' });
    await requestJson(server.url, 'POST', `/api/serial/${session.sessionId}/agent-exec`, {
      agentId: 'agt_test',
      text: 'top -n 1',
    });

    const announced = events.find((event) => event.type === 'agent.command');
    assert.ok(announced, 'the human must see the command, not just its result');
    assert.equal(announced.command, 'top -n 1');
    assert.equal(announced.origin, 'agent');
    assert.equal(announced.sessionId, session.sessionId);
  } finally {
    socket.close();
    server.stop();
    restoreCliPath(previous);
  }
});

test('agent-exec refuses a hex payload only in the sense of decoding it exactly', async () => {
  const userDataPath = tempUserDataPath();
  const bridgeDir = tempUserDataPath();
  const { cliPath, receivedPath } = writeEchoBridge(bridgeDir);
  const previous = process.env.PROBEX_CLI_PATH;
  process.env.PROBEX_CLI_PATH = cliPath;

  const server = createAppServer({ userDataPath });
  await server.start();
  try {
    const session = await connectSession(server, { port: '/dev/ttyFAKE0' });
    await requestJson(server.url, 'POST', `/api/serial/${session.sessionId}/agent-exec`, {
      agentId: 'agt_test',
      hex: '1b5b41',
    });

    // Raw bytes go out as given: no line ending is appended, and the escape
    // byte survives -- which is the whole reason hex exists as an option.
    assert.deepEqual(receivedWrites(receivedPath)[0], Buffer.from([0x1b, 0x5b, 0x41]));
  } finally {
    server.stop();
    restoreCliPath(previous);
  }
});

test('a dangerous command waits for the human and is denied when nobody answers', async () => {
  const userDataPath = tempUserDataPath();
  const bridgeDir = tempUserDataPath();
  const { cliPath, receivedPath } = writeEchoBridge(bridgeDir);
  const previous = process.env.PROBEX_CLI_PATH;
  process.env.PROBEX_CLI_PATH = cliPath;

  const server = createAppServer({ userDataPath });
  await server.start();
  const events = [];
  const socket = await openWebSocket(server.url, (event) => events.push(event));
  try {
    const session = await connectSession(server, { port: '/dev/ttyFAKE0' });
    const pending = requestJson(server.url, 'POST', `/api/serial/${session.sessionId}/agent-exec`, {
      agentId: 'agt_test',
      text: 'reboot',
    });

    await sleep(150);
    const ask = events.find((event) => event.type === 'agent.confirm_request');
    assert.ok(ask, 'a reboot must not reach the device without being asked about');
    assert.equal(ask.risk, 'reboot');
    // Nothing has gone out while the question is open.
    assert.deepEqual(receivedWrites(receivedPath), []);

    // Answering "no" is what the UI does when the user declines.
    await requestJson(server.url, 'POST', `/api/agent/${ask.agentId}/confirm`, {
      requestId: ask.requestId,
      allow: false,
    });
    const result = await pending;

    assert.equal(result.ok, false);
    assert.equal(result.denied, true);
    assert.deepEqual(receivedWrites(receivedPath), [], 'a denied command must not reach the wire');
    assert.ok(events.some((event) => event.type === 'agent.command_denied'));
  } finally {
    socket.close();
    server.stop();
    restoreCliPath(previous);
  }
});

test('an approved dangerous command is written after the human says yes', async () => {
  const userDataPath = tempUserDataPath();
  const bridgeDir = tempUserDataPath();
  const { cliPath, receivedPath } = writeEchoBridge(bridgeDir);
  const previous = process.env.PROBEX_CLI_PATH;
  process.env.PROBEX_CLI_PATH = cliPath;

  const server = createAppServer({ userDataPath });
  await server.start();
  const events = [];
  const socket = await openWebSocket(server.url, (event) => events.push(event));
  try {
    const session = await connectSession(server, { port: '/dev/ttyFAKE0' });
    const pending = requestJson(server.url, 'POST', `/api/serial/${session.sessionId}/agent-exec`, {
      agentId: 'agt_test',
      text: 'reboot',
    });

    await sleep(150);
    const ask = events.find((event) => event.type === 'agent.confirm_request');
    await requestJson(server.url, 'POST', `/api/agent/${ask.agentId}/confirm`, {
      requestId: ask.requestId,
      allow: true,
    });
    const result = await pending;

    assert.equal(result.ok, true);
    assert.equal(result.risk, 'reboot');
    assert.deepEqual(receivedWrites(receivedPath)[0], Buffer.from('reboot\r\n'));
  } finally {
    socket.close();
    server.stop();
    restoreCliPath(previous);
  }
});

test('an approval may only be answered under its own agent id', async () => {
  // The URL carries the owner, and the card is built from the broadcast event,
  // so the two agree in the UI. This checks the server does not simply believe
  // the path: another agent holding the request id must not be able to spend
  // somebody else's approval. It also pins that a rejected answer leaves the
  // request open -- a guard that settled on the way past would deny a prompt
  // the human never actually declined.
  const userDataPath = tempUserDataPath();
  const bridgeDir = tempUserDataPath();
  const { cliPath, receivedPath } = writeEchoBridge(bridgeDir);
  const previous = process.env.PROBEX_CLI_PATH;
  process.env.PROBEX_CLI_PATH = cliPath;

  const server = createAppServer({ userDataPath });
  await server.start();
  const events = [];
  const socket = await openWebSocket(server.url, (event) => events.push(event));
  try {
    const session = await connectSession(server, { port: '/dev/ttyFAKE0' });
    const pending = requestJson(server.url, 'POST', `/api/serial/${session.sessionId}/agent-exec`, {
      agentId: 'agt_owner',
      text: 'reboot',
    });

    await sleep(150);
    const ask = events.find((event) => event.type === 'agent.confirm_request');
    assert.equal(ask.agentId, 'agt_owner');

    const impostor = await requestJson(server.url, 'POST', '/api/agent/agt_impostor/confirm', {
      requestId: ask.requestId,
      allow: true,
    });
    assert.deepEqual(impostor, { ok: false, reason: 'agent_mismatch' });
    await sleep(150);
    assert.deepEqual(receivedWrites(receivedPath), [], 'an answer under the wrong id must not write to the device');

    // Still answerable by the owner: the impostor's attempt did not consume it.
    const owner = await requestJson(server.url, 'POST', `/api/agent/${ask.agentId}/confirm`, {
      requestId: ask.requestId,
      allow: true,
    });
    assert.equal(owner.ok, true);
    const result = await pending;
    assert.equal(result.ok, true);
    assert.deepEqual(receivedWrites(receivedPath)[0], Buffer.from('reboot\r\n'));
  } finally {
    socket.close();
    server.stop();
    restoreCliPath(previous);
  }
});

test('a command spelled in hex is still checked for danger', async () => {
  const userDataPath = tempUserDataPath();
  const bridgeDir = tempUserDataPath();
  const { cliPath, receivedPath } = writeEchoBridge(bridgeDir);
  const previous = process.env.PROBEX_CLI_PATH;
  process.env.PROBEX_CLI_PATH = cliPath;

  const server = createAppServer({ userDataPath });
  await server.start();
  const events = [];
  const socket = await openWebSocket(server.url, (event) => events.push(event));
  try {
    const session = await connectSession(server, { port: '/dev/ttyFAKE0' });
    // `reboot\r\n` spelled as bytes. A gate that only read the `text` argument
    // would wave this straight through to the device.
    const pending = requestJson(server.url, 'POST', `/api/serial/${session.sessionId}/agent-exec`, {
      agentId: 'agt_test',
      hex: Buffer.from('reboot\r\n').toString('hex'),
    });

    await sleep(150);
    const ask = events.find((event) => event.type === 'agent.confirm_request');
    assert.ok(ask, 'hex is not a way around the risk gate');
    assert.equal(ask.risk, 'reboot');

    await requestJson(server.url, 'POST', `/api/agent/${ask.agentId}/confirm`, {
      requestId: ask.requestId,
      allow: false,
    });
    await pending;

    assert.deepEqual(receivedWrites(receivedPath), []);
  } finally {
    socket.close();
    server.stop();
    restoreCliPath(previous);
  }
});

test('agent-capture reads the live stream without writing to it', async () => {
  const userDataPath = tempUserDataPath();
  const bridgeDir = tempUserDataPath();
  const { cliPath, receivedPath } = writeEchoBridge(bridgeDir);
  const previous = process.env.PROBEX_CLI_PATH;
  process.env.PROBEX_CLI_PATH = cliPath;

  const server = createAppServer({ userDataPath });
  await server.start();
  try {
    const session = await connectSession(server, { port: '/dev/ttyFAKE0' });
    const capture = requestJson(server.url, 'POST', `/api/serial/${session.sessionId}/agent-capture`, {
      durationS: 0.3,
    });

    await sleep(60);
    // Something else drives the port while the capture watches: proof that this
    // observes the session rather than competing for the device node.
    await requestJson(server.url, 'POST', `/api/serial/${session.sessionId}/send-text`, {
      text: 'AT',
      lineEnding: 'crlf',
    });
    const result = await capture;

    const bytes = Buffer.from(result.raw_base64, 'base64');
    assert.ok(bytes.includes(Buffer.from('OK\r\n')), `expected the module reply in ${bytes.toString('utf8')}`);
    // The capture itself wrote nothing; only the human's send-text did.
    assert.deepEqual(receivedWrites(receivedPath), [Buffer.from('AT\r\n')]);
    assert.equal(result.state, 'connected');
    assert.ok(result.started_at && result.ended_at, 'the window is reported, not inferred');
  } finally {
    server.stop();
    restoreCliPath(previous);
  }
});

test('the whole loop runs end to end and the config it hands the CLI is usable', async () => {
  const userDataPath = tempUserDataPath();
  const bridgeDir = tempUserDataPath();
  const agentDir = tempUserDataPath();
  const { cliPath, receivedPath } = writeEchoBridge(bridgeDir, 'wlan0: ...\r\n');
  const capturePath = path.join(agentDir, 'agent-saw.json');
  const fakeAgent = writeFakeAgent(agentDir, {
    capturePath,
    tools: [{ name: 'serial_send', body: { agentId: 'agt_loop', text: 'cat /etc/config/wireless' } }],
  });
  const previous = process.env.PROBEX_CLI_PATH;
  process.env.PROBEX_CLI_PATH = cliPath;

  const server = createAppServer({ userDataPath: agentDir });
  await server.start();
  const events = [];
  const socket = await openWebSocket(server.url, (event) => events.push(event));
  try {
    const session = await connectSession(server, {
      port: '/dev/ttyFAKE0',
      baudrate: 921600,
    });

    // The agent spawns from PROBEX_AGENT_CLI_PATH, not PROBEX_CLI_PATH: the
    // first is the thinking half, the second is what its config tells it to
    // spawn for MCP.
    process.env.PROBEX_AGENT_CLI_PATH = fakeAgent;
    const started = await requestJson(server.url, 'POST', '/api/agent/run', {
      sessionId: session.sessionId,
      question: '帮我找下 wireless 配置路径并查看',
    });
    assert.ok(started.agentId);

    const seen = await waitForFile(capturePath);

    // The command reached the device through the ordinary write path.
    assert.deepEqual(receivedWrites(receivedPath)[0], Buffer.from('cat /etc/config/wireless\r\n'));

    // The config the app wrote is one the CLI can actually act on: a command,
    // the session it belongs to, and a token that travels in the environment
    // rather than argv, where `ps` would expose it.
    assert.match(seen.config.args.join(' '), /mcp --session-endpoint http:\/\/127\.0\.0\.1:\d+/);
    assert.match(seen.config.args.join(' '), new RegExp(`--session-id ${session.sessionId}`));
    assert.match(seen.config.args.join(' '), /--session-port \/dev\/ttyFAKE0/);
    assert.match(seen.config.args.join(' '), /--session-baud 921600/);
    assert.equal(seen.config.args.includes(TEST_TOKEN), false, 'the token must never be an argument');
    assert.equal(seen.config.env.PROBEX_SESSION_TOKEN, TEST_TOKEN);
    assert.equal(seen.config.type, 'stdio');
    assert.equal(seen.config.alwaysLoad, true);

    // The device's answer came back to the agent as a tool result.
    assert.match(seen.results[0].body, /wlan0/);
    assert.equal(seen.results[0].status, 200);

    // And the run is narrated to the UI: command seen, tool calls tracked, end
    // announced so the human knows the session is theirs again.
    assert.ok(events.some((event) => event.type === 'agent.command'));
    assert.ok(events.some((event) => event.type === 'agent.tool_call'));
    const ended = await waitForEvent(events, 'agent.ended');
    assert.equal(ended.agentId, started.agentId);
    assert.equal(ended.reason, 'completed');
    // The handover card: a run the user may not have been watching still has to
    // say so, and say what it did.
    assert.equal(ended.toolCalls.length, 1);
    assert.equal(ended.summary, 'done');
  } finally {
    socket.close();
    server.stop();
    restoreCliPath(previous);
    delete process.env.PROBEX_AGENT_CLI_PATH;
  }
});

test('the streamed answer is narrated block by block, not token by token', async () => {
  const userDataPath = tempUserDataPath();
  const bridgeDir = tempUserDataPath();
  const agentDir = tempUserDataPath();
  const { cliPath } = writeEchoBridge(bridgeDir, 'wlan0: ok\r\n');
  const answer = 'wlan0 is up, and the config lives in /etc/config/wireless.';
  const fakeAgent = writeFakeAgent(agentDir, {
    streamText: answer,
    tools: [{ name: 'serial_send', body: { text: 'iwconfig' } }],
  });
  const previous = process.env.PROBEX_CLI_PATH;
  process.env.PROBEX_CLI_PATH = cliPath;

  const server = createAppServer({ userDataPath });
  await server.start();
  const events = [];
  const socket = await openWebSocket(server.url, (event) => events.push(event));
  try {
    const session = await connectSession(server, { port: '/dev/ttyFAKE0' });
    process.env.PROBEX_AGENT_CLI_PATH = fakeAgent;
    await requestJson(server.url, 'POST', '/api/agent/run', { sessionId: session.sessionId, question: 'check wlan' });
    await waitForEvent(events, 'agent.ended');

    const ready = events.find((event) => event.type === 'agent.ready');
    assert.equal(ready.model, 'claude-fake');
    assert.equal(ready.toolCount, 1);
    assert.deepEqual(ready.mcpServers, [{ name: 'probex', status: 'connected' }]);

    // One text block: one start, its deltas, one end -- and no thinking text
    // bleeding into the answer.
    const starts = events.filter((event) => event.type === 'agent.delta_start');
    const ends = events.filter((event) => event.type === 'agent.delta_end');
    assert.equal(starts.length, 1);
    assert.equal(starts[0].index, 1);
    assert.equal(ends.length, 1);
    assert.equal(ends[0].index, 1);

    const deltas = events.filter((event) => event.type === 'agent.delta');
    assert.ok(deltas.length > 1, 'the answer must arrive in pieces for the human to watch it being typed');
    assert.equal(deltas.map((event) => event.text).join(''), answer);
    assert.equal(deltas.some((event) => /let me check/.test(event.text)), false, 'thinking is not the answer');

    // The block boundary precedes the whole-message copy, because that is the
    // order the CLI sends them in -- and a UI that settled on the copy alone
    // would leave a stopped run blinking.
    const order = events
      .filter((event) => ['agent.delta_start', 'agent.delta_end', 'agent.message'].includes(event.type))
      .map((event) => event.type);
    assert.equal(order[0], 'agent.delta_start');
    assert.equal(order[order.length - 1], 'agent.message');
    assert.equal(order.filter((type) => type === 'agent.message').length, 1);

    const message = events.find((event) => event.type === 'agent.message');
    assert.equal(message.text, answer, 'the whole block, not the last delta');
  } finally {
    socket.close();
    server.stop();
    restoreCliPath(previous);
    delete process.env.PROBEX_AGENT_CLI_PATH;
  }
});

test('a server that never started is reported on init rather than silently skipped', async () => {
  const userDataPath = tempUserDataPath();
  const bridgeDir = tempUserDataPath();
  const agentDir = tempUserDataPath();
  const { cliPath } = writeEchoBridge(bridgeDir);
  // Measured shape: a dynamic MCP server that fails to come up is listed as
  // `failed` with `mcp_server_errors: null`, and the run still ends in
  // success. Nothing else in the stream says the agent cannot reach the port.
  const fakeAgent = writeFakeAgent(agentDir, {
    tools: [],
    mcpServers: [{ name: 'probex', status: 'failed', source: 'dynamic' }],
  });
  const previous = process.env.PROBEX_CLI_PATH;
  process.env.PROBEX_CLI_PATH = cliPath;

  const server = createAppServer({ userDataPath });
  await server.start();
  const events = [];
  const socket = await openWebSocket(server.url, (event) => events.push(event));
  try {
    const session = await connectSession(server, { port: '/dev/ttyFAKE0' });
    process.env.PROBEX_AGENT_CLI_PATH = fakeAgent;
    await requestJson(server.url, 'POST', '/api/agent/run', { sessionId: session.sessionId, question: 'q' });
    await waitForEvent(events, 'agent.ended');

    const ready = events.find((event) => event.type === 'agent.ready');
    assert.deepEqual(ready.mcpServers, [{ name: 'probex', status: 'failed', source: 'dynamic' }]);
    assert.equal(ready.mcpServerErrors, null, 'the error list stays empty for a failed dynamic server');
  } finally {
    socket.close();
    server.stop();
    restoreCliPath(previous);
    delete process.env.PROBEX_AGENT_CLI_PATH;
  }
});

test('a second agent cannot take a session another one holds', async () => {
  const userDataPath = tempUserDataPath();
  const bridgeDir = tempUserDataPath();
  const agentDir = tempUserDataPath();
  const { cliPath } = writeEchoBridge(bridgeDir);
  const fakeAgent = writeFakeAgent(agentDir, {
    tools: [{ name: 'serial_send', body: { text: 'top' } }],
  });
  const previous = process.env.PROBEX_CLI_PATH;
  process.env.PROBEX_CLI_PATH = cliPath;

  const server = createAppServer({ userDataPath });
  await server.start();
  try {
    const session = await connectSession(server, { port: '/dev/ttyFAKE0' });
    process.env.PROBEX_AGENT_CLI_PATH = fakeAgent;
    await requestJson(server.url, 'POST', '/api/agent/run', { sessionId: session.sessionId, question: 'one' });

    const second = await rawRequest(server.url, 'POST', '/api/agent/run', {
      sessionId: session.sessionId,
      question: 'two',
    });

    assert.equal(second.status, 409);
    assert.equal(second.body.error.code, 'SESSION_BUSY');
  } finally {
    server.stop();
    restoreCliPath(previous);
    delete process.env.PROBEX_AGENT_CLI_PATH;
  }
});

test('stopping an agent hands the session back', async () => {
  const userDataPath = tempUserDataPath();
  const bridgeDir = tempUserDataPath();
  const agentDir = tempUserDataPath();
  const { cliPath } = writeEchoBridge(bridgeDir);
  // A CLI that never finishes, so the stop has something to interrupt.
  const hanging = path.join(agentDir, 'hanging-agent');
  fs.writeFileSync(hanging, '#!/usr/bin/env node\nsetInterval(() => {}, 1000);\n', 'utf8');
  fs.chmodSync(hanging, 0o755);
  const previous = process.env.PROBEX_CLI_PATH;
  process.env.PROBEX_CLI_PATH = cliPath;

  const server = createAppServer({ userDataPath });
  await server.start();
  const events = [];
  const socket = await openWebSocket(server.url, (event) => events.push(event));
  try {
    const session = await connectSession(server, { port: '/dev/ttyFAKE0' });
    process.env.PROBEX_AGENT_CLI_PATH = hanging;
    const started = await requestJson(server.url, 'POST', '/api/agent/run', {
      sessionId: session.sessionId,
      question: 'hang',
    });

    const stopped = await requestJson(server.url, 'POST', `/api/agent/${started.agentId}/stop`, {});

    assert.equal(stopped.ok, true);
    const ended = await waitForEvent(events, 'agent.ended');
    assert.equal(ended.reason, 'stopped_by_user');
    assert.match(ended.message, /交还/);

    // The session is free again: the human does not have to wait on a process
    // that may never exit on its own before getting their port back.
    const retry = await requestJson(server.url, 'POST', '/api/agent/run', {
      sessionId: session.sessionId,
      question: 'again',
    });
    assert.ok(retry.agentId);
    await requestJson(server.url, 'POST', `/api/agent/${retry.agentId}/stop`, {});
  } finally {
    socket.close();
    server.stop();
    restoreCliPath(previous);
    delete process.env.PROBEX_AGENT_CLI_PATH;
  }
});

test('an agent that cannot start is reported as a failure, not as an empty run', async () => {
  const userDataPath = tempUserDataPath();
  const bridgeDir = tempUserDataPath();
  const agentDir = tempUserDataPath();
  const { cliPath } = writeEchoBridge(bridgeDir);
  const fakeAgent = writeFakeAgent(agentDir, { fail: true });
  const previous = process.env.PROBEX_CLI_PATH;
  process.env.PROBEX_CLI_PATH = cliPath;

  const server = createAppServer({ userDataPath });
  await server.start();
  const events = [];
  const socket = await openWebSocket(server.url, (event) => events.push(event));
  try {
    const session = await connectSession(server, { port: '/dev/ttyFAKE0' });
    process.env.PROBEX_AGENT_CLI_PATH = fakeAgent;
    await requestJson(server.url, 'POST', '/api/agent/run', { sessionId: session.sessionId, question: 'x' });

    const ended = await waitForEvent(events, 'agent.ended');

    // The CLI exits 0 after reporting a failed conversation, so the exit code
    // alone would file this as a finished run.
    assert.equal(ended.reason, 'failed');
    assert.equal(ended.code, 0);
    assert.match(ended.message, /失败/);
  } finally {
    socket.close();
    server.stop();
    restoreCliPath(previous);
    delete process.env.PROBEX_AGENT_CLI_PATH;
  }
});

test('an agent login failure explains that Claude Code needs /login', async () => {
  const userDataPath = tempUserDataPath();
  const bridgeDir = tempUserDataPath();
  const agentDir = tempUserDataPath();
  const { cliPath } = writeEchoBridge(bridgeDir);
  const fakeAgent = path.join(agentDir, 'fake-agent-login-required');
  fs.writeFileSync(fakeAgent, '#!/usr/bin/env node\nprocess.stderr.write("Not logged in · Please run /login\\n");\nprocess.exit(1);\n', 'utf8');
  fs.chmodSync(fakeAgent, 0o755);
  const previous = process.env.PROBEX_CLI_PATH;
  process.env.PROBEX_CLI_PATH = cliPath;

  const server = createAppServer({ userDataPath });
  await server.start();
  const events = [];
  const socket = await openWebSocket(server.url, (event) => events.push(event));
  try {
    const session = await connectSession(server, { port: '/dev/ttyFAKE0' });
    process.env.PROBEX_AGENT_CLI_PATH = fakeAgent;
    await requestJson(server.url, 'POST', '/api/agent/run', { sessionId: session.sessionId, question: 'x' });

    const ended = await waitForEvent(events, 'agent.ended');
    assert.equal(ended.reason, 'failed');
    assert.equal(ended.code, 1);
    assert.match(ended.message, /Claude Code 未登录/);
    assert.match(ended.message, /\/login/);
    assert.match(ended.message, /本地 AI agent/);
  } finally {
    socket.close();
    server.stop();
    restoreCliPath(previous);
    delete process.env.PROBEX_AGENT_CLI_PATH;
  }
});

test('the argv the app builds is the whole of the agent\'s authority', async () => {
  const userDataPath = tempUserDataPath();
  const bridgeDir = tempUserDataPath();
  const agentDir = tempUserDataPath();
  const { cliPath } = writeEchoBridge(bridgeDir);
  const capturePath = path.join(agentDir, 'argv.json');
  const fakeAgent = writeFakeAgent(agentDir, {
    capturePath,
    tools: [{ name: 'serial_send', body: { text: 'AT' } }],
  });
  const previous = process.env.PROBEX_CLI_PATH;
  process.env.PROBEX_CLI_PATH = cliPath;

  const server = createAppServer({ userDataPath });
  await server.start();
  try {
    const session = await connectSession(server, { port: '/dev/ttyFAKE0' });
    process.env.PROBEX_AGENT_CLI_PATH = fakeAgent;
    await requestJson(server.url, 'POST', '/api/agent/run', {
      sessionId: session.sessionId,
      question: 'look at the wireless config',
      maxTurns: 7,
    });
    const seen = await waitForFile(capturePath);
    const argv = seen.agentArgv;

    // This list is the whole of the agent's authority over the machine, so it
    // is worth pinning rather than trusting:
    //   --restricted      removes the built-in command/code tools, leaving the
    //                     audited MCP tools as the only route to the device
    //   --strict-mcp-config  stops the project's own .mcp.json being picked up
    //   --allowedTools    without it every MCP call is denied outright
    assert.ok(argv.includes('--restricted'));
    assert.ok(argv.includes('--strict-mcp-config'));
    assert.deepEqual(
      argv.slice(argv.indexOf('--allowedTools'), argv.indexOf('--allowedTools') + 2),
      ['--allowedTools', 'mcp__probex__*'],
    );
    assert.ok(argv.includes('--mcp-config'));
    assert.deepEqual(
      argv.slice(argv.indexOf('--max-turns'), argv.indexOf('--max-turns') + 2),
      ['--max-turns', '7'],
    );
    assert.equal(argv[argv.indexOf('--output-format') + 1], 'stream-json');
    // The permissions escape hatches must not appear at all: the agent's
    // limits have to be structural, not a flag someone can drop later.
    assert.equal(argv.some((item) => /skip-permissions|bypassPermissions|dangerously/.test(item)), false);
    assert.equal(argv.includes('--permission-prompt-tool'), false);
  } finally {
    server.stop();
    restoreCliPath(previous);
    delete process.env.PROBEX_AGENT_CLI_PATH;
  }
});

// ── Helpers ───────────────────────────────────────────────────────────────

// `agent.ended` is emitted when the child actually exits, which is always after
// the HTTP response that started it -- and after the fake agent has written its
// own record. Polling for the event is the only honest way to wait for it.
async function waitForEvent(events, type, timeoutMs = 5000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const found = events.find((event) => event.type === type);
    if (found) {
      return found;
    }
    await sleep(25);
  }
  throw new Error(`Timed out waiting for a ${type} event; saw ${events.map((e) => e.type).join(', ')}`);
}

// `/api/serial/connect` returns while the bridge child is still coming up, and
// the agent routes refuse a session that is not connected. Waiting here keeps
// that startup latency from being mistaken for an agent bug.
async function connectSession(server, body) {
  const session = await requestJson(server.url, 'POST', '/api/serial/connect', body);
  const deadline = Date.now() + 5000;
  while (Date.now() < deadline) {
    const current = await requestJson(server.url, 'GET', `/api/sessions/${session.sessionId}`);
    if (current.state === 'connected') {
      return current;
    }
    await sleep(20);
  }
  throw new Error(`Session ${session.sessionId} never reached connected`);
}

function restoreCliPath(previous) {
  if (previous === undefined) {
    delete process.env.PROBEX_CLI_PATH;
  } else {
    process.env.PROBEX_CLI_PATH = previous;
  }
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

const tempPaths = [];
test.after(() => {
  for (const dir of tempPaths) {
    try {
      fs.rmSync(dir, { recursive: true, force: true });
    } catch {
      // Best effort: a leftover temp dir must not fail the suite.
    }
  }
});

function tempUserDataPath() {
  const dir = fs.mkdtempSync(path.join(require('os').tmpdir(), 'probex-agent-'));
  tempPaths.push(dir);
  return dir;
}

async function requestJson(baseUrl, method, pathname, body) {
  const result = await rawRequest(baseUrl, method, pathname, body);
  if (result.status >= 400) {
    throw new Error(`HTTP ${result.status}: ${JSON.stringify(result.body)}`);
  }
  return result.body;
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
      const chunks = [];
      response.on('data', (chunk) => chunks.push(chunk));
      response.on('end', () => {
        const text = Buffer.concat(chunks).toString('utf8');
        let parsed = text;
        try {
          parsed = JSON.parse(text);
        } catch {
          // Left as text; the assertion will show it.
        }
        resolve({ status: response.statusCode, body: parsed });
      });
    });
    request.on('error', reject);
    if (data) { request.write(data); }
    request.end();
  });
}

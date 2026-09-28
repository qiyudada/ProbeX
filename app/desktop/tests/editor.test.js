const assert = require('assert/strict');
const fs = require('fs');
const http = require('http');
const os = require('os');
const path = require('path');
const test = require('node:test');
const { createAppServer } = require('../app-server');

// The local API refuses unauthenticated callers. Pinning the token through the
// environment keeps every server in this file on the same value so the request
// helper below can attach it without threading it through each call site.
process.env.PROBEX_API_TOKEN = 'test-token-editor';

// ── Shared fake-editor setup (once per process) ───────────────────────

// Collected here, at the top, because this directory is created at module load
// -- before the cleanup hook further down is registered.
const tempPaths = [];

function makeTempDir(prefix) {
  const created = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempPaths.push(created);
  return created;
}

const fakeBinDir = makeTempDir('probex-editor-bin-');
const codeOutputPath = path.join(fakeBinDir, 'code-output.txt');
const vimOutputPath = path.join(fakeBinDir, 'vim-output.txt');

function writeFakeEditor(name, outputPath) {
  const scriptPath = path.join(fakeBinDir, name);
  fs.writeFileSync(scriptPath, `#!/bin/sh\nprintf '%s' "$1" >> "${outputPath}"\n`, 'utf8');
  fs.chmodSync(scriptPath, 0o755);
}

writeFakeEditor('code', codeOutputPath);
writeFakeEditor('vim', vimOutputPath);

const originalPath = process.env.PATH || '';
process.env.PATH = `${fakeBinDir}${path.delimiter}${originalPath}`;

// ── Helpers ───────────────────────────────────────────────────────────

// See the note in app-server.test.js: mkdtemp is private but not self-cleaning,
// and this suite creates one directory per test.
function tempUserDataPath() {
  return makeTempDir('probex-editor-test-');
}

test.after(() => {
  for (const tempPath of tempPaths) {
    fs.rmSync(tempPath, { recursive: true, force: true });
  }
  tempPaths.length = 0;
});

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
            'x-probex-token': process.env.PROBEX_API_TOKEN,
          }
        : { 'x-probex-token': process.env.PROBEX_API_TOKEN },
    }, (response) => {
      const chunks = [];
      response.on('data', (chunk) => chunks.push(chunk));
      response.on('end', () => {
        let payload;
        try {
          payload = JSON.parse(Buffer.concat(chunks).toString('utf8'));
        } catch {
          payload = { error: { message: `Invalid JSON (HTTP ${response.statusCode})` } };
        }
        if (response.statusCode < 200 || response.statusCode >= 300) {
          reject(new Error(payload.error?.message || `HTTP ${response.statusCode}`));
          return;
        }
        resolve(payload);
      });
    });
    request.on('error', reject);
    if (data) request.write(data);
    request.end();
  });
}

async function waitFor(predicate, timeoutMs = 3000) {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    if (predicate()) return;
    await sleep(50);
  }
  throw new Error('waitFor timed out');
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

// ── Tests ─────────────────────────────────────────────────────────────

test('editor detect reports the canonical editor list with paths', async () => {
  const server = createAppServer({ userDataPath: tempUserDataPath() });
  await server.start();
  try {
    const payload = await requestJson(server.url, 'GET', '/api/editor/detect');
    assert.ok(Array.isArray(payload.editors));
    assert.equal(payload.editors.length, 7);
    assert.deepEqual(payload.editors.map((e) => e.name), ['nano', 'vi', 'vim', 'emacs', 'gedit', 'kate', 'code']);

    const vim = payload.editors.find((e) => e.name === 'vim');
    assert.ok(vim);
    assert.equal(vim.available, true);
    assert.ok(vim.path.endsWith('vim'));
    assert.equal(vim.kind, 'terminal');

    const code = payload.editors.find((e) => e.name === 'code');
    assert.ok(code);
    assert.equal(code.available, true);
    assert.equal(code.kind, 'gui');
  } finally {
    server.stop();
  }
});

test('editor test validates executable paths', async () => {
  const server = createAppServer({ userDataPath: tempUserDataPath() });
  await server.start();
  try {
    const valid = await requestJson(server.url, 'POST', '/api/editor/test', {
      editorPath: path.join(fakeBinDir, 'code'),
    });
    assert.equal(valid.valid, true);
    assert.equal(valid.kind, 'gui');

    const bogus = await requestJson(server.url, 'POST', '/api/editor/test', {
      editorPath: '/nonexistent/editor-bin',
    });
    assert.equal(bogus.valid, false);
  } finally {
    server.stop();
  }
});

test('editor open launches a GUI editor with the file argument', async () => {
  fs.rmSync(codeOutputPath, { force: true });
  const server = createAppServer({ userDataPath: tempUserDataPath() });
  await server.start();
  const filePath = path.join(tempUserDataPath(), 'my file with spaces.txt');
  fs.writeFileSync(filePath, 'hello', 'utf8');
  try {
    const result = await requestJson(server.url, 'POST', '/api/editor/open', {
      filePath,
      editorName: 'code',
    });
    assert.equal(result.ok, true);
    assert.equal(result.editor, 'code');
    assert.equal(result.kind, 'gui');
    assert.equal(result.mode, 'detached');

    await waitFor(() => {
      if (!fs.existsSync(codeOutputPath)) return false;
      return fs.readFileSync(codeOutputPath, 'utf8').includes('my file with spaces.txt');
    });
  } finally {
    server.stop();
  }
});

test('editor open rejects a missing local file', async () => {
  const server = createAppServer({ userDataPath: tempUserDataPath() });
  await server.start();
  try {
    await assert.rejects(
      () => requestJson(server.url, 'POST', '/api/editor/open', {
        filePath: '/nonexistent/file.txt',
        editorName: 'code',
      }),
      (error) => /does not exist/i.test(error.message),
    );
  } finally {
    server.stop();
  }
});

test('editor open falls back through the chain to an installed editor', async () => {
  const server = createAppServer({ userDataPath: tempUserDataPath() });
  await server.start();
  const filePath = path.join(tempUserDataPath(), 'fallback.txt');
  fs.writeFileSync(filePath, 'x', 'utf8');
  try {
    // No editorName and no default → fallback chain vim → nano → gedit.
    const result = await requestJson(server.url, 'POST', '/api/editor/open', { filePath });
    assert.equal(result.ok, true);
    assert.equal(result.editor, 'vim');
    assert.equal(result.kind, 'terminal');
  } finally {
    server.stop();
  }
});

test('editor open reports a clear error for an unknown editor', async () => {
  const server = createAppServer({ userDataPath: tempUserDataPath() });
  await server.start();
  const filePath = path.join(tempUserDataPath(), 'afile.txt');
  fs.writeFileSync(filePath, 'x', 'utf8');
  try {
    await assert.rejects(
      () => requestJson(server.url, 'POST', '/api/editor/open', {
        filePath,
        editorName: 'definitely-missing-editor',
      }),
      (error) => /not installed/i.test(error.message),
    );
  } finally {
    server.stop();
  }
});

test('profile persists the editor preferences block', async () => {
  const server = createAppServer({ userDataPath: tempUserDataPath() });
  await server.start();
  try {
    const saved = await requestJson(server.url, 'POST', '/api/profile', {
      editor: {
        default: 'vim',
        customPath: '/usr/bin/vim',
        fallbackChain: ['vim', 'gedit'],
        lastUsed: ['vim', 'nano'],
        available: { vim: '/usr/bin/vim' },
        detectedAt: 123,
      },
    });
    assert.equal(saved.editor.default, 'vim');
    assert.equal(saved.editor.customPath, '/usr/bin/vim');
    assert.deepEqual(saved.editor.fallbackChain, ['vim', 'gedit']);
    assert.deepEqual(saved.editor.lastUsed, ['vim', 'nano']);
    assert.deepEqual(saved.editor.available, { vim: '/usr/bin/vim' });

    const loaded = await requestJson(server.url, 'GET', '/api/profile');
    assert.deepEqual(loaded.editor, saved.editor);
  } finally {
    server.stop();
  }
});

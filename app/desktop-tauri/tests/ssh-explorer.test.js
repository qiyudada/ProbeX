const assert = require('node:assert/strict');
const test = require('node:test');
const { bootRenderer } = require('./helpers/boot-renderer.js');

async function bootExplorer() {
  const classes = new Set();
  const attributes = new Map();
  const probe = bootRenderer({
    elements: {
      'explorer-follow-terminal': () => ({
        addEventListener() {},
        classList: {
          toggle(name, enabled) { if (enabled) classes.add(name); else classes.delete(name); },
          contains: (name) => classes.has(name),
        },
        setAttribute: (name, value) => attributes.set(name, value),
        getAttribute: (name) => attributes.get(name),
      }),
    },
  });
  await new Promise((resolve) => setTimeout(resolve, 60));
  const requests = [];
  const listings = [];
  probe.sandbox.fxProto = () => 'sftp';
  probe.sandbox.setFxProto = () => {};
  probe.sandbox.setBlockExpanded = () => {};
  probe.sandbox.updateFxConnectionStatus = () => {};
  probe.sandbox.updateFooterStatus = () => {};
  probe.sandbox.recordAppEvent = () => {};
  probe.sandbox.refreshSessionsDebounced = () => {};
  probe.sandbox.renderExplorerTree = (entries, message) => listings.push({ entries, message });
  probe.sandbox.resetExplorerTree = (entries) => listings.push({ entries });
  probe.sandbox.renderFxTree = () => {};
  probe.sandbox.showFxOutput = () => {};
  probe.sandbox.requestJsonWithTimeout = async (url, options) => {
    requests.push({ url, body: options.body });
    return { path: '/home/new', entries: [{ path: '/home/new/data', name: 'data', isDir: true }] };
  };
  probe.read(`
    state.sessionsCache = [
      { sessionId: 'old', type: 'ssh', state: 'connected', host: 'old-host', username: 'old-user' },
      { sessionId: 'new', type: 'ssh', state: 'connecting', host: 'new-host', sshPort: 2222,
        username: '', fileTransferReady: false }
    ];
    state.sessionId = 'old';
    els.fxPassword.value = 'old-password';
    els.fxKeyFile.value = '/old/key';
    els.fxCurrentPath.value = '/old/path';
    els.explorerPath.value = '/old/path';
  `);
  return { probe, requests, listings };
}

test('SSH connected waits for authentication, then lists the newly ready session rather than the selected one', async () => {
  const { probe, requests, listings } = await bootExplorer();
  try {
    await probe.call('handleSocketMessage', { type: 'session.state', sessionId: 'new', state: 'connected' });
    assert.equal(requests.length, 0, 'a login/password prompt is not SFTP readiness');
    await probe.call('handleSocketMessage', {
      type: 'ssh.ready',
      session: { sessionId: 'new', type: 'ssh', state: 'connected', host: 'new-host',
        sshPort: 2222, username: 'new-user', fileTransferReady: true },
    });
    assert.equal(requests.length, 1);
    assert.equal(requests[0].url, '/api/sftp/list');
    assert.equal(requests[0].body.sshSessionId, 'new');
    assert.equal(requests[0].body.host, 'new-host');
    assert.equal(requests[0].body.port, 2222);
    assert.equal(requests[0].body.username, 'new-user', 'interactive username must be refreshed');
    assert.equal(requests[0].body.password, '');
    assert.equal(requests[0].body.keyFile, undefined);
    assert.equal(requests[0].body.path, '.');
    assert.equal(probe.read('els.explorerPath.value'), '/home/new');
    assert.ok(listings.some((item) => item.entries?.[0]?.name === 'data'));
    assert.equal(probe.read('state.sessionId'), 'old', 'refreshing Explorer does not change terminals');
  } finally {
    probe.cleanup();
  }
});

test('ready-before-cache and duplicate notifications issue only one initial listing', async () => {
  const { probe, requests } = await bootExplorer();
  try {
    probe.read('state.sessionsCache = []');
    const session = { sessionId: 'new', type: 'ssh', state: 'connected', host: 'new-host',
      username: 'user', fileTransferReady: true };
    await probe.call('handleSocketMessage', { type: 'ssh.ready', session });
    await probe.call('handleSocketMessage', { type: 'session.state', sessionId: 'new', state: 'connected' });
    await probe.call('refreshExplorerForSshSession', session);
    assert.equal(requests.length, 1);
    assert.equal(probe.read('state.sessionsCache[0].username'), 'user');
  } finally {
    probe.cleanup();
  }
});

test('fast connections browse without waiting for another socket notification', async () => {
  const { probe, requests } = await bootExplorer();
  try {
    await probe.call('refreshExplorerForSshSession', {
      sessionId: 'fast', type: 'ssh', state: 'connected', host: 'fast-host',
      fileTransferReady: true,
    });
    assert.equal(requests.length, 1);
    assert.equal(requests[0].body.sshSessionId, 'fast');
    await probe.call('refreshExplorerForSshSession', {
      sessionId: 'serial', type: 'serial', state: 'connected',
    });
    assert.equal(requests.length, 1);
  } finally {
    probe.cleanup();
  }
});

test('a late connect response does not overwrite the authenticated interactive username', async () => {
  const { probe, requests } = await bootExplorer();
  try {
    probe.read(`
      nsModal.sshHost.value = 'new-host';
      nsModal.sshPort.value = '2222';
      nsModal.sshCommand.value = '';
      nsModal.sshUser.value = '';
      nsModal.sshAuthMethod.value = 'prompt';
    `);
    probe.sandbox.addChatMessage = () => {};
    probe.sandbox.activateSessionById = () => {};
    probe.sandbox.requestJson = async () => ({
      sessionId: 'new', type: 'ssh', state: 'connecting', host: 'new-host',
      sshPort: 2222, username: '', fileTransferReady: false,
    });
    probe.sandbox.refreshSessions = async () => {
      await probe.call('handleSocketMessage', {
        type: 'ssh.ready',
        session: { sessionId: 'new', type: 'ssh', state: 'connected', host: 'new-host',
          sshPort: 2222, username: 'authenticated-user', fileTransferReady: true },
      });
    };
    await probe.call('connectSshFromModal');
    assert.equal(requests.length, 1);
    assert.equal(probe.read('els.fxUser.value'), 'authenticated-user');
    assert.equal(probe.read('els.explorerPath.value'), '/home/new');
  } finally {
    probe.cleanup();
  }
});

test('automatic listing failures remain visible in Explorer', async () => {
  const { probe, listings } = await bootExplorer();
  try {
    probe.sandbox.requestJsonWithTimeout = async () => { throw new Error('Permission denied'); };
    await probe.call('refreshExplorerForSshSession', {
      sessionId: 'new', type: 'ssh', state: 'connected', host: 'new-host', fileTransferReady: true,
    });

    assert.match(listings.at(-1).message, /SFTP authentication failed/);
  } finally {
    probe.cleanup();
  }
});

test('a slower previous SSH listing cannot replace the newly connected target', async () => {
  const { probe, listings } = await bootExplorer();
  try {
    const pending = new Map();
    probe.sandbox.requestJsonWithTimeout = (url, options) => new Promise((resolve) => {
      pending.set(options.body.sshSessionId, resolve);
    });
    const first = probe.call('refreshExplorerForSshSession', {
      sessionId: 'first', type: 'ssh', state: 'connected', host: 'first-host', fileTransferReady: true,
    });
    const second = probe.call('refreshExplorerForSshSession', {
      sessionId: 'second', type: 'ssh', state: 'connected', host: 'second-host', fileTransferReady: true,
    });
    pending.get('second')({ path: '/second', entries: [{ name: 'second-dir' }] });
    await second;
    pending.get('first')({ path: '/first', entries: [{ name: 'first-dir' }] });
    await first;
    assert.equal(probe.read('els.explorerPath.value'), '/second');
    assert.equal(probe.read('state.fileTransferSshSessionId'), 'second');
    assert.ok(listings.some((item) => item.entries?.[0]?.name === 'second-dir'));
    assert.ok(!listings.some((item) => item.entries?.[0]?.name === 'first-dir'));
  } finally {
    probe.cleanup();
  }
});

test('Follow tracks the selected terminal and notices cwd changes without parsing typed cd', async () => {
  const { probe, requests } = await bootExplorer();
  try {
    let tick;
    let cwd = '/home/old';
    const queries = [];
    probe.sandbox.setInterval = (callback) => { tick = callback; return 42; };
    probe.sandbox.clearInterval = () => {};
    probe.sandbox.requestJson = async (url, options) => {
      queries.push(options.body.sshSessionId);
      return { cwd };
    };
    probe.sandbox.requestJsonWithTimeout = async (url, options) => {
      requests.push(options.body);
      return { path: options.body.path, entries: [] };
    };
    await probe.call('followTerminalFolder');
    assert.equal(probe.read('state.explorer.followTerminal'), true);
    const button = probe.element('explorer-follow-terminal');
    assert.equal(button.classList.contains('is-active'), true);
    assert.equal(button.getAttribute('aria-pressed'), 'true');
    assert.match(button.getAttribute('title'), /click to stop/);
    assert.equal(requests[0].sshSessionId, 'old');
    assert.equal(requests[0].path, '/home/old');
    await probe.call('syncTerminalFolder');
    assert.equal(requests.length, 1, 'unchanged cwd must not reload the tree');
    cwd = '/home/old/1803_sdk';
    await probe.call('syncTerminalFolder');
    assert.equal(requests[1].path, '/home/old/1803_sdk');
    probe.read("state.sessionsCache[1].state = 'connected'; state.sessionId = 'new'");
    cwd = '/home/new/path with spaces';
    await probe.call('syncTerminalFolder');
    assert.equal(queries.at(-1), 'new');
    assert.equal(requests[2].sshSessionId, 'new');
    assert.equal(requests[2].path, cwd);
    assert.equal(typeof tick, 'function');
    await probe.call('followTerminalFolder');
    await probe.call('syncTerminalFolder');
    assert.equal(probe.read('state.explorer.followTerminal'), false);
    assert.equal(button.classList.contains('is-active'), false);
    assert.equal(button.getAttribute('aria-pressed'), 'false');
    assert.match(button.getAttribute('title'), /toggle automatic tracking/);
    assert.equal(requests.length, 3);
  } finally {
    probe.cleanup();
  }
});

test('Follow ignores a cwd response after the terminal changes or tracking is stopped', async () => {
  const { probe, requests } = await bootExplorer();
  try {
    let resolve;
    probe.sandbox.requestJson = () => new Promise((done) => { resolve = done; });
    const start = probe.call('followTerminalFolder');
    probe.read("state.sessionId = 'new'");
    resolve({ cwd: '/old/late' });
    await start;
    assert.equal(requests.length, 0);
    probe.read("state.sessionsCache[1].state = 'connected'");
    const pending = probe.call('syncTerminalFolder');
    await probe.call('followTerminalFolder');
    resolve({ cwd: '/new/late' });
    await pending;
    assert.equal(requests.length, 0);
  } finally {
    probe.cleanup();
  }
});

test('Follow reports unsupported cwd tracking and stops polling rather than showing a fake home directory', async () => {
  const { probe, listings } = await bootExplorer();
  try {
    probe.sandbox.requestJson = async () => { throw new Error('Terminal folder tracking is unavailable'); };
    await probe.call('followTerminalFolder');
    assert.match(listings.at(-1).message, /tracking is unavailable/);
    assert.equal(probe.read('state.explorer.followTerminal'), false);
    assert.equal(probe.read('state.explorer.followTimer'), null);
    assert.equal(probe.element('explorer-follow-terminal').classList.contains('is-active'), false);
    assert.equal(probe.element('explorer-follow-terminal').getAttribute('aria-pressed'), 'false');
  } finally {
    probe.cleanup();
  }
});

test('terminal cells allow low glyphs and SSH sends Tab and underscores without rewriting', async () => {
  const { probe } = await bootExplorer();
  try {
    let options;
    probe.sandbox.Terminal = class {
      constructor(value) { options = value; }
      onRender() {}
      onResize() {}
      onScroll() {}
      onWriteParsed() {}
      open() {}
    };
    probe.sandbox.FitAddon = null;
    probe.call('createTerminalInstance', { host: { appendChild() {} }, scrollback: 10000 });
    assert.equal(options.lineHeight, 1.2);
    const sent = [];
    probe.sandbox.requestJson = async (url, options) => sent.push({ url, body: options.body });
    await probe.call('sendRawData', 'cd 1803', 'old');
    await probe.call('sendRawData', '\t', 'old');
    await probe.call('sendRawData', '_sdk', 'old');
    assert.equal(sent[1].body.text, '\t', 'Tab must reach the remote shell, not be locally expanded');
    assert.equal(sent[2].body.text, '_sdk');
    assert.equal(sent[2].url, '/api/ssh/old/send-text');
  } finally {
    probe.cleanup();
  }
});

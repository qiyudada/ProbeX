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

test('SSH connected waits for authentication, then lists the selected session once it is ready', async () => {
  const { probe, requests, listings } = await bootExplorer();
  try {
    probe.read("state.sessionId = 'new'; state.fileTransferSshSessionId = ''");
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
    assert.equal(probe.read('state.sessionId'), 'new', 'refreshing Explorer does not change terminals');
  } finally {
    probe.cleanup();
  }
});

test('ready-before-cache and duplicate notifications issue only one initial listing', async () => {
  const { probe, requests } = await bootExplorer();
  try {
    probe.read("state.sessionsCache = []; state.sessionId = 'new'");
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
    probe.read(`
      state.sessionsCache.push(
        { sessionId: 'fast', type: 'ssh', state: 'connected', host: 'fast-host', fileTransferReady: true },
        { sessionId: 'serial', type: 'serial', state: 'connected' });
      state.sessionId = 'fast';
    `);
    await probe.call('refreshExplorerForSshSession');
    assert.equal(requests.length, 1);
    assert.equal(requests[0].body.sshSessionId, 'fast');
    probe.read("state.sessionId = 'serial'");
    await probe.call('refreshExplorerForSshSession');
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
    probe.sandbox.activateSessionById = (id) => { probe.read(`state.sessionId = '${id}'`); };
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

test('a slower listing of the previous tab cannot replace the newly selected SSH session', async () => {
  const { probe, listings } = await bootExplorer();
  try {
    const pending = new Map();
    probe.sandbox.requestJsonWithTimeout = (url, options) => new Promise((resolve) => {
      pending.set(options.body.sshSessionId, resolve);
    });
    probe.read(`
      state.sessionsCache = [
        { sessionId: 'first', type: 'ssh', state: 'connected', host: 'first-host', fileTransferReady: true },
        { sessionId: 'second', type: 'ssh', state: 'connected', host: 'second-host', fileTransferReady: true },
      ];
      state.sessionId = 'first';
    `);
    const first = probe.call('syncExplorerWithActiveSession');
    probe.read("state.sessionId = 'second'");
    const second = probe.call('syncExplorerWithActiveSession');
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

test('Explorer follows the selected tab: each SSH shows its own files, serial shows none, and paths are remembered', async () => {
  const { probe, requests, listings } = await bootExplorer();
  try {
    probe.sandbox.requestJsonWithTimeout = async (url, options) => {
      requests.push(options.body);
      return { path: options.body.path === '.' ? `/home/${options.body.sshSessionId}` : options.body.path, entries: [] };
    };
    probe.read(`
      state.sessionsCache = [
        { sessionId: 'serial', type: 'serial', state: 'connected', port: '/dev/ttyUSB0' },
        { sessionId: 'a', type: 'ssh', state: 'connected', host: 'a-host', fileTransferReady: true },
        { sessionId: 'b', type: 'ssh', state: 'connected', host: 'b-host', fileTransferReady: true },
      ];
      state.fileTransferSshSessionId = '';
      state.sessionId = 'a';
    `);
    await probe.call('syncExplorerWithActiveSession');
    assert.equal(requests.at(-1).sshSessionId, 'a');
    await probe.call('explorerBrowse', '/home/a/src');

    probe.read("state.sessionId = 'b'");
    await probe.call('syncExplorerWithActiveSession');
    assert.equal(requests.at(-1).sshSessionId, 'b');
    assert.equal(requests.at(-1).path, '.');

    probe.read("state.sessionId = 'serial'");
    const count = requests.length;
    await probe.call('syncExplorerWithActiveSession');
    assert.equal(requests.length, count, 'a serial tab lists nothing');
    assert.equal(probe.read('state.fileTransferSshSessionId'), '');
    assert.match(listings.at(-1).message, /not SSH/);
    await probe.call('explorerBrowse');
    assert.equal(requests.length, count, 'Refresh on a serial tab does not reach any SSH host');

    probe.read("state.sessionId = 'a'");
    await probe.call('syncExplorerWithActiveSession');
    assert.equal(requests.at(-1).sshSessionId, 'a');
    assert.equal(requests.at(-1).path, '/home/a/src', 'switching back returns to the folder left open');
  } finally {
    probe.cleanup();
  }
});

test('Explorer close targets the selected SSH session, and a disconnect clears the tree', async () => {
  const { probe, listings } = await bootExplorer();
  try {
    const deleted = [];
    probe.sandbox.requestJson = async (url, options) => { deleted.push({ url, method: options?.method }); return {}; };
    probe.sandbox.refreshSessions = async () => {};
    probe.sandbox.appendTerminal = () => {};
    probe.read(`
      state.sessionsCache[0].fileTransferReady = true;
      state.fileTransferSshSessionId = '';
    `);
    await probe.call('syncExplorerWithActiveSession');
    assert.equal(probe.read('state.fileTransferSshSessionId'), 'old');
    await probe.call('handleSocketMessage', { type: 'session.state', sessionId: 'old', state: 'disconnected' });
    assert.equal(probe.read('state.fileTransferSshSessionId'), '');
    assert.match(listings.at(-1).message, /SSH session disconnected/);

    probe.read("state.sessionId = 'new'; state.sessionsCache[1].state = 'connected'; state.sessionsCache[1].fileTransferReady = true");
    await probe.call('syncExplorerWithActiveSession');
    probe.call('updateExplorerCloseButton');
    await probe.call('closeSession', probe.read('state.fileTransferSshSessionId'));
    assert.deepEqual(deleted, [{ url: '/api/sessions/new', method: 'DELETE' }]);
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
    probe.read("Object.assign(state.sessionsCache[1], { state: 'connected', fileTransferReady: true }); state.sessionId = 'new'");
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

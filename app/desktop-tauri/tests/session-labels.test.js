const assert = require('assert/strict');
const test = require('node:test');

const { bootRenderer } = require('./helpers/boot-renderer.js');

// The session lists used to echo each session's startup command back at the
// user. For SSH that meant every session launched without a command showed
// `exec "${SHELL:-/bin/sh}" -l` -- the internal "give me a login shell"
// sentinel, which says nothing about that session and displaced the state it
// was appended to. These tests pin the rule at every surface the lists share:
// the sentinel is not a command the user wrote, so it is not shown, while a
// command they did write still is (it is what tells two sessions to one host
// apart). Reconnect and the New Session modal must keep receiving the real
// value, because the sentinel is exactly what makes a blank field connect.

const LOGIN_SHELL = 'exec "${SHELL:-/bin/sh}" -l';

function recordingClassList() {
  const names = new Set();
  return {
    values: names,
    add(...items) { items.forEach((name) => names.add(name)); },
    remove(...items) { items.forEach((name) => names.delete(name)); },
    contains: (name) => names.has(name),
    toggle(name, force) {
      if (force === false) { names.delete(name); return false; }
      names.add(name); return true;
    },
  };
}

/** Boots the renderer with the three list containers the session UI paints. */
function bootSessionLists() {
  // The containers are bound by delegated listeners during boot, so each stub
  // has to accept addEventListener even though these tests only read innerHTML.
  const list = () => ({ innerHTML: '', addEventListener() {} });
  const lists = { live: list(), recent: list(), home: list() };
  const probe = bootRenderer({
    elements: {
      'drawer-session-list': () => lists.live,
      'drawer-recent-list': () => lists.recent,
      'drawer-recent-label': () => ({ classList: recordingClassList() }),
      'home-recent-list': () => lists.home,
    },
  });
  return { probe, lists };
}

function settle(probe) {
  return new Promise((resolve) => setTimeout(resolve, 60));
}

function sshSession(overrides = {}) {
  return {
    sessionId: 'sess_ssh_1', type: 'ssh', host: '10.0.0.5', state: 'connected',
    command: LOGIN_SHELL, ...overrides,
  };
}

test('an SSH session launched with the default login shell shows its state, not the sentinel', async () => {
  const { probe, lists } = bootSessionLists();
  try {
    await settle(probe);
    probe.call('renderDrawerSessions', [sshSession()]);
    assert.match(lists.live.innerHTML, /<span class="session-meta">connected<\/span>/,
      'the meta line should be exactly the state');
    assert.doesNotMatch(lists.live.innerHTML, /SHELL|exec/,
      'the login-shell sentinel must never reach the UI');

    // A command the user typed still distinguishes the session, so it stays.
    probe.call('renderDrawerSessions', [sshSession({ command: 'htop' })]);
    assert.match(lists.live.innerHTML, /<span class="session-meta">connected · htop<\/span>/);
  } finally {
    probe.cleanup();
  }
});

test('a duplicate session keeps its id tag when the command is hidden', async () => {
  // Duplicate creates a second connection to the same host with the same
  // command, so the id tail is the only thing telling the two rows apart. The
  // meta line has to keep it even once the command is dropped.
  const { probe, lists } = bootSessionLists();
  try {
    await settle(probe);
    probe.call('renderDrawerSessions', [
      sshSession({ sessionId: 'sess_dup_a' }),
      sshSession({ sessionId: 'sess_dup_b' }),
    ]);
    assert.match(lists.live.innerHTML, /connected · #_dup_a<\/span>/);
    assert.match(lists.live.innerHTML, /connected · #_dup_b<\/span>/);
    assert.doesNotMatch(lists.live.innerHTML, /SHELL/);
  } finally {
    probe.cleanup();
  }
});

test('recent SSH rows hide the sentinel but keep the reconnect time', async () => {
  const { probe, lists } = bootSessionLists();
  try {
    await settle(probe);
    probe.read(`state.recentSessions = [
      { type: 'ssh', host: 'h', sshPort: 22, command: ${JSON.stringify(LOGIN_SHELL)},
        lastSessionId: 'gone', lastConnectedAt: Date.UTC(2026, 0, 2, 3, 4) },
    ]`);
    probe.call('renderRecentDrawerSessions');
    assert.doesNotMatch(lists.recent.innerHTML, /SHELL|exec/);
    assert.doesNotMatch(lists.recent.innerHTML, /<span class="session-meta"> · /,
      'the meta line must not start with a separator when there is no command');
    assert.match(lists.recent.innerHTML, /<span class="session-meta">[^<]+<\/span>/,
      'the reconnect time still belongs on the row');
  } finally {
    probe.cleanup();
  }
});

test('the home view drops the empty tag on a default-command recent session', async () => {
  const { probe, lists } = bootSessionLists();
  try {
    await settle(probe);
    probe.read(`state.recentSessions = [
      { type: 'ssh', host: 'h', sshPort: 22, command: ${JSON.stringify(LOGIN_SHELL)}, lastSessionId: 'gone' },
      { type: 'ssh', host: 'g', sshPort: 2222, username: 'root', command: 'uname -a', lastSessionId: 'gone' },
    ]`);
    probe.call('renderHomeView');
    const tags = (lists.home.innerHTML.match(/home-nav-tag/g) || []).length;
    assert.equal(tags, 1, `only the typed command earns a tag:\n${lists.home.innerHTML}`);
    assert.match(lists.home.innerHTML, /<span class="home-nav-tag">uname -a<\/span>/);
    assert.doesNotMatch(lists.home.innerHTML, /SHELL/);
  } finally {
    probe.cleanup();
  }
});

test('reconnect sends the login-shell sentinel even though the row hides it', async () => {
  // The row no longer names the command, but the reconnect must still ask for a
  // login shell -- sending '' would start ssh without a pty and land nowhere.
  const { probe } = bootSessionLists();
  try {
    await settle(probe);
    const requests = [];
    probe.sandbox.requestJson = async (url, options) => {
      requests.push({ url, body: options?.body });
      return { sessionId: 'sess_new', state: 'connected' };
    };
    probe.sandbox.refreshSessions = async () => {};
    probe.sandbox.selectSessionForView = () => {};
    probe.sandbox.setBlockExpanded = () => {};
    probe.sandbox.hydrateExplorerFromActiveSsh = () => {};
    probe.sandbox.explorerBrowse = () => {};

    probe.read(`state.recentSessions = [
      { type: 'ssh', host: 'h', sshPort: 22, command: ${JSON.stringify(LOGIN_SHELL)}, lastSessionId: 'gone' },
    ]`);
    await probe.call('reconnectFromRecent', 'ssh:h:22:');
    assert.equal(requests.length, 1);
    assert.equal(requests[0].url, '/api/ssh/connect');
    assert.equal(requests[0].body.command, LOGIN_SHELL);
  } finally {
    probe.cleanup();
  }
});

test('the New Session modal shows a typed command and leaves the sentinel field blank', async () => {
  // Selecting a recent entry fills the field the connect path reads. Putting the
  // sentinel back in it would show the user a command they never typed, and
  // `updateSshModalSummary` would then echo it in the preview too.
  const { probe } = bootSessionLists();
  try {
    await settle(probe);
    probe.read(`state.recentSessions = [
      { type: 'ssh', host: 'h', sshPort: 22, command: ${JSON.stringify(LOGIN_SHELL)} },
      { type: 'ssh', host: 'g', sshPort: 22, command: 'uname -a' },
    ]`);

    probe.call('selectModalRecent', 'ssh:h:22:');
    assert.equal(probe.read('nsModal.sshCommand.value'), '');
    probe.call('updateSshModalSummary');
    assert.match(probe.read('nsModal.sshSummaryText.textContent'), /login shell$/);
    assert.doesNotMatch(probe.read('nsModal.sshSummaryText.textContent'), /SHELL/);

    probe.call('selectModalRecent', 'ssh:g:22:');
    assert.equal(probe.read('nsModal.sshCommand.value'), 'uname -a');
  } finally {
    probe.cleanup();
  }
});

test('the SSH tab of New Session offers its recent hosts, and picking one fills the form', async () => {
  // Recent used to live inside the Serial fields only, so every SSH connection
  // meant typing host, port and user again.
  const container = (id) => ({
    id,
    classList: recordingClassList(),
    children: [],
    get firstChild() { return this.children[0] || null; },
    insertBefore(node, ref) {
      if (node.parentNode) node.parentNode.children.splice(node.parentNode.children.indexOf(node), 1);
      const at = ref ? this.children.indexOf(ref) : -1;
      this.children.splice(at < 0 ? this.children.length : at, 0, node);
      node.parentNode = this;
      return node;
    },
  });
  const serialFields = container('ns-serial-fields');
  const sshFields = container('ns-ssh-fields');
  const wrap = { classList: recordingClassList(), parentNode: null };
  serialFields.insertBefore(wrap, null);
  const chips = { innerHTML: '', querySelectorAll: () => [] };
  const probe = bootRenderer({
    elements: {
      'ns-serial-fields': () => serialFields,
      'ns-ssh-fields': () => sshFields,
      'ns-recent-wrap': () => wrap,
      'ns-recent-list': () => chips,
    },
  });
  try {
    await settle(probe);
    probe.read(`state.recentSessions = [
      { type: 'serial', port: 'COM3' },
      { type: 'ssh', host: '10.0.0.5', sshPort: 2222, username: 'root', command: ${JSON.stringify(LOGIN_SHELL)} },
    ]`);
    probe.call('switchNsSessionType', 'ssh');
    assert.equal(wrap.parentNode, sshFields, 'Recent moves to the SSH form');
    assert.equal(sshFields.firstChild, wrap, 'and sits above the host field');
    assert.equal(wrap.classList.contains('hidden'), false);
    assert.match(chips.innerHTML, /root@10\.0\.0\.5:2222/);
    assert.doesNotMatch(chips.innerHTML, /COM3/, 'only SSH entries on the SSH tab');
    assert.doesNotMatch(chips.innerHTML, /is-selected/);

    probe.call('selectModalRecent', 'ssh:10.0.0.5:2222:root');
    assert.equal(probe.read('nsModal.sshHost.value'), '10.0.0.5');
    assert.equal(probe.read('nsModal.sshPort.value'), '2222');
    assert.equal(probe.read('nsModal.sshUser.value'), 'root');
    assert.match(chips.innerHTML, /ns-recent-chip is-selected/, 'the chip that filled the form is marked');
  } finally {
    probe.cleanup();
  }
});

test('retrying a failed SSH session puts a typed command back in the field, not the sentinel', async () => {
  const { probe } = bootSessionLists();
  try {
    await settle(probe);
    probe.sandbox.requestJson = async () => ({});
    await probe.call('openRetrySshModal', sshSession({ command: LOGIN_SHELL }));
    assert.equal(probe.read('nsModal.sshCommand.value'), '');
    await probe.call('openRetrySshModal', sshSession({ command: 'screen -r' }));
    assert.equal(probe.read('nsModal.sshCommand.value'), 'screen -r');
  } finally {
    probe.cleanup();
  }
});

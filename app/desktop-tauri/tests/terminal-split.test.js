const assert = require('assert/strict');
const test = require('node:test');

const { bootRenderer } = require('./helpers/boot-renderer.js');

// Three open sessions, each with a terminal whose slot records what the layout
// does to it, and serial-a active in the single view.
async function bootWithSessions() {
  const probe = bootRenderer();
  await new Promise((resolve) => setTimeout(resolve, 60));
  probe.read(`
    globalThis.fakeEntry = (key) => {
      const classes = new Set();
      const slot = {
        style: { display: 'none' },
        classList: {
          toggle(name, on) { if (on) classes.add(name); else classes.delete(name); },
          contains: (name) => classes.has(name),
          add: (name) => classes.add(name),
          remove: (name) => classes.delete(name),
        },
        remove() {},
        addEventListener() {},
        querySelector() { return null; },
      };
      return { key, slot, text: '', xterm: { focus() {}, write() {}, writeln() {} }, xtermFit: null };
    };
    terminalMap.clear();
    for (const id of ['', 'serial-a', 'serial-b', 'serial-c']) terminalMap.set(id, fakeEntry(id));
    state.sessionsCache = ['a', 'b', 'c'].map((s, i) => ({
      sessionId: 'serial-' + s, type: 'serial', port: '/dev/ttyUSB' + i, baudrate: 115200, state: 'connected',
    }));
    state.terminalSplit = { enabled: false, orientation: 'row', panes: [], ratio: 0.5 };
    state.sessionId = 'serial-a';
    activateSessionTerminal('serial-a');
  `);
  return probe;
}

function visibleSlots(probe) {
  return JSON.parse(probe.read(`JSON.stringify([...terminalMap].filter(([, e]) => e.slot.style.display !== 'none').map(([k]) => k))`));
}

// The renderer runs in its own realm, so its arrays are copied out as JSON.
function panes(probe) {
  return JSON.parse(probe.read('JSON.stringify(state.terminalSplit.panes)'));
}

test('splitting shows the active session beside the next open one and closing it restores one terminal', async () => {
  const probe = await bootWithSessions();
  try {
    assert.deepEqual(visibleSlots(probe), ['serial-a']);

    assert.equal(probe.call('setTerminalSplit', 'row'), true);
    assert.deepEqual(panes(probe), ['serial-a', 'serial-b']);
    assert.deepEqual(visibleSlots(probe), ['serial-a', 'serial-b']);
    assert.equal(probe.read(`terminalMap.get('serial-a').slot.style.order`), '0');
    assert.equal(probe.read(`terminalMap.get('serial-b').slot.style.order`), '2');
    assert.equal(probe.read(`terminalMap.get('serial-a').slot.classList.contains('is-split-active')`), true);

    probe.call('setTerminalSplit', 'column');
    assert.equal(probe.read('state.terminalSplit.orientation'), 'column');
    assert.deepEqual(visibleSlots(probe), ['serial-a', 'serial-b']);

    probe.call('setTerminalSplit', '');
    assert.equal(probe.read('state.terminalSplit.enabled'), false);
    assert.deepEqual(visibleSlots(probe), ['serial-a']);
    assert.equal(probe.read(`terminalMap.get('serial-b').slot.style.flex`), '');
  } finally {
    probe.cleanup();
  }
});

test('focusing the other pane activates it, and a session picked from the tabs replaces the focused pane', async () => {
  const probe = await bootWithSessions();
  try {
    probe.call('setTerminalSplit', 'row');

    probe.read(`state.sessionId = 'serial-b'; activateSessionTerminal('serial-b')`);
    assert.deepEqual(panes(probe), ['serial-a', 'serial-b']);
    assert.deepEqual(visibleSlots(probe), ['serial-a', 'serial-b']);
    assert.equal(probe.read(`terminalMap.get('serial-b').slot.classList.contains('is-split-active')`), true);
    assert.equal(probe.read(`terminalMap.get('serial-a').slot.classList.contains('is-split-active')`), false);

    probe.read(`state.sessionId = 'serial-c'; activateSessionTerminal('serial-c')`);
    assert.deepEqual(panes(probe), ['serial-a', 'serial-c']);
    assert.deepEqual(visibleSlots(probe), ['serial-a', 'serial-c']);
  } finally {
    probe.cleanup();
  }
});

test('closing a split pane session leaves a single terminal on screen', async () => {
  const probe = await bootWithSessions();
  try {
    probe.call('setTerminalSplit', 'row');
    probe.call('destroySessionTerminal', 'serial-b');
    assert.equal(probe.read('state.terminalSplit.enabled'), false);
    assert.deepEqual(visibleSlots(probe), ['serial-a']);
  } finally {
    probe.cleanup();
  }
});

test('split needs a second open session', async () => {
  const probe = await bootWithSessions();
  try {
    probe.read(`state.sessionsCache = state.sessionsCache.slice(0, 1)`);
    assert.equal(probe.call('setTerminalSplit', 'row'), false);
    assert.equal(probe.read('state.terminalSplit.enabled'), false);
    assert.deepEqual(visibleSlots(probe), ['serial-a']);
  } finally {
    probe.cleanup();
  }
});

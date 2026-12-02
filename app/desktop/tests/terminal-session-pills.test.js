// The terminal head's session pills: one pill per open session, click to
// switch, ✕ to close. These tests pin the three promises the strip makes:
// every live session is shown once (by the same dedupe rule as the drawer),
// the active pill says so, and the ✕ closes the session it belongs to rather
// than whatever happens to be active.

const assert = require('assert/strict');
const test = require('node:test');

const { bootRenderer } = require('./helpers/boot-renderer.js');

// The strip container needs to keep what it is given and to hand its listeners
// back, because the handlers are delegated from it (the pills themselves are
// replaced wholesale on every repaint).
function bootStrip() {
  const handlers = {};
  const strip = {
    innerHTML: '',
    addEventListener(event, handler) { handlers[event] = handler; },
  };
  const probe = bootRenderer({ elements: { 'terminal-session-tabs': () => strip } });
  return { probe, strip, handlers };
}

const settle = (probe) => new Promise((resolve) => setTimeout(resolve, 60));

function serialSession(overrides = {}) {
  return {
    sessionId: 'sess_a', type: 'serial', state: 'connected',
    port: '/dev/ttyUSB0', baudrate: 115200, ...overrides,
  };
}

// A click whose target reports the closest matching pill (or pill button) the
// way a real element would for the delegated handler.
function clickEvent(matchSelector, attributes) {
  return {
    prevented: false,
    stopped: false,
    target: {
      closest(selector) {
        if (selector !== matchSelector) return null;
        return { getAttribute: (name) => attributes[name] || '', disabled: false };
      },
    },
    preventDefault() { this.prevented = true; },
    stopPropagation() { this.stopped = true; },
  };
}

test('the strip paints one pill per live session and marks the active one', async () => {
  const { probe, strip } = bootStrip();
  try {
    await settle(probe);
    probe.read(`
      state.sessionId = 'sess_b';
      state.sessionsCache = [
        ${JSON.stringify(serialSession({ sessionId: 'sess_a', port: '/dev/ttyUSB0' }))},
        ${JSON.stringify(serialSession({ sessionId: 'sess_b', port: '/dev/ttyUSB1', baudrate: 9600 }))},
      ];
    `);
    probe.call('renderTerminalSessionTabs');

    assert.match(strip.innerHTML, /data-session-pill="sess_a"/);
    assert.match(strip.innerHTML, /data-session-pill="sess_b"/);
    assert.match(strip.innerHTML, /ttyUSB0 @ 115200/);
    assert.match(strip.innerHTML, /ttyUSB1 @ 9600/);
    // Each pill's body and ✕ are real buttons (keyboard works with no keydown
    // shim), and the chip that paints them is not itself a button.
    assert.match(strip.innerHTML, /<button class="terminal-session-pill-main" data-session-pill="sess_a"/);
    assert.match(strip.innerHTML, /<button class="session-close-btn" data-close-session-pill="sess_a"/);
    assert.doesNotMatch(strip.innerHTML, /role="button"/);
    // Exactly one pill is the one on screen.
    const active = Array.from(strip.innerHTML.matchAll(/data-session-pill="([^"]+)"[^>]*aria-pressed="true"/g));
    assert.deepEqual(active.map((m) => m[1]), ['sess_b']);
    // Both pills carry a close button.
    assert.equal((strip.innerHTML.match(/data-close-session-pill="/g) || []).length, 2);
  } finally {
    probe.cleanup();
  }
});

test('a strip with no sessions says so, and duplicates on one port collapse', async () => {
  const { probe, strip } = bootStrip();
  try {
    await settle(probe);
    probe.read(`state.sessionId = ''; state.sessionsCache = [];`);
    probe.call('renderTerminalSessionTabs');
    assert.match(strip.innerHTML, /No session/);
    assert.doesNotMatch(strip.innerHTML, /data-session-pill=/);

    // A stale failed entry behind a connected one on the same port is not a
    // second session: the drawer hides it the same way.
    probe.read(`
      state.sessionsCache = [
        ${JSON.stringify(serialSession({ sessionId: 'sess_old', state: 'failed' }))},
        ${JSON.stringify(serialSession({ sessionId: 'sess_new', state: 'connected' }))},
      ];
    `);
    probe.call('renderTerminalSessionTabs');
    assert.match(strip.innerHTML, /data-session-pill="sess_new"/);
    assert.doesNotMatch(strip.innerHTML, /data-session-pill="sess_old"/);
  } finally {
    probe.cleanup();
  }
});

test('non-connected pills name their state; the title says what the label folded away', async () => {
  const { probe, strip } = bootStrip();
  try {
    await settle(probe);
    probe.read(`
      state.sessionId = 'sess_fail';
      state.sessionsCache = [
        ${JSON.stringify(serialSession({ sessionId: 'sess_fail', state: 'failed' }))},
        ${JSON.stringify({ sessionId: 'sess_ssh', type: 'ssh', state: 'connecting', host: '10.0.0.5', port: '10.0.0.5:22' })},
      ];
    `);
    probe.call('renderTerminalSessionTabs');
    assert.match(strip.innerHTML, /ttyUSB0 \(failed\)/);
    assert.match(strip.innerHTML, /10\.0\.0\.5:22 connecting/);
    assert.match(strip.innerHTML, /title="[^"]*Click to switch/);
  } finally {
    probe.cleanup();
  }
});

test('clicking a pill switches to that session; clicking the active one is a no-op', async () => {
  const { probe, handlers } = bootStrip();
  try {
    await settle(probe);
    probe.read(`state.sessionId = 'sess_a'`);
    const switched = [];
    probe.sandbox.selectSessionForView = (id) => switched.push(id);

    handlers.click(clickEvent('[data-session-pill]', { 'data-session-pill': 'sess_b' }));
    assert.deepEqual(switched, ['sess_b']);

    // Already on screen: selecting it again would cancel reconnects and refocus
    // the same terminal for nothing.
    handlers.click(clickEvent('[data-session-pill]', { 'data-session-pill': 'sess_a' }));
    assert.deepEqual(switched, ['sess_b']);

    // The ✕ answers for the pill it sits on, and does not bubble into the
    // switch handler.
    const closed = [];
    probe.sandbox.closeTerminalSessionPill = (id) => { closed.push(id); };
    const closeClick = clickEvent('[data-close-session-pill]', { 'data-close-session-pill': 'sess_b' });
    handlers.click(closeClick);
    assert.deepEqual(closed, ['sess_b']);
    assert.equal(closeClick.stopped, true);
    assert.deepEqual(switched, ['sess_b']);
  } finally {
    probe.cleanup();
  }
});

test('the ✕ closes only that session and hands the terminal to a survivor', async () => {
  const { probe } = bootStrip();
  try {
    await settle(probe);
    probe.read(`
      state.sessionId = 'sess_a';
      state.sessionsCache = [
        ${JSON.stringify(serialSession({ sessionId: 'sess_a', port: '/dev/ttyUSB0' }))},
        ${JSON.stringify(serialSession({ sessionId: 'sess_b', port: '/dev/ttyUSB1', state: 'connecting' }))},
      ];
    `);
    const requests = [];
    const destroyed = [];
    probe.sandbox.requestJson = async (url, options) => {
      requests.push({ url, method: options?.method });
      return {};
    };
    // The server's answer after the DELETE: the closed session is gone and the
    // survivor is now the one connected.
    probe.sandbox.refreshSessionsImmediate = async () => {
      probe.read(`
        state.sessionsCache = state.sessionsCache.filter((s) => s.sessionId !== 'sess_a');
      `);
      probe.read(`state.sessionsCache[0].state = 'connected'`);
    };
    probe.sandbox.destroySessionTerminal = (id) => destroyed.push(id);
    probe.sandbox.resetAgentDriveAuthorization = () => {};
    probe.sandbox.logMonitorStopForSession = () => {};
    probe.sandbox.autoReplyStopForSession = () => {};
    probe.sandbox.appendTerminal = () => {};
    probe.sandbox.updateFooterStatus = () => {};

    await probe.call('closeTerminalSessionPill', 'sess_a');

    assert.deepEqual(requests, [{ url: '/api/sessions/sess_a', method: 'DELETE' }],
      'the ✕ must use the session close endpoint, not the serial disconnect');
    assert.deepEqual(destroyed, ['sess_a']);
    assert.equal(probe.read('state.sessionsCache.length'), 1);
    assert.equal(probe.read('state.sessionsCache[0].sessionId'), 'sess_b');
  } finally {
    probe.cleanup();
  }
});

test('closing a pill that is not on screen leaves the active session alone', async () => {
  const { probe } = bootStrip();
  try {
    await settle(probe);
    probe.read(`
      state.sessionId = 'sess_a';
      state.sessionsCache = [
        ${JSON.stringify(serialSession({ sessionId: 'sess_a', port: '/dev/ttyUSB0' }))},
        ${JSON.stringify(serialSession({ sessionId: 'sess_b', port: '/dev/ttyUSB1' }))},
      ];
    `);
    const destroyed = [];
    probe.sandbox.requestJson = async () => ({});
    probe.sandbox.refreshSessionsImmediate = async () => {
      probe.read(`state.sessionsCache = state.sessionsCache.filter((s) => s.sessionId !== 'sess_b')`);
    };
    probe.sandbox.destroySessionTerminal = (id) => destroyed.push(id);
    probe.sandbox.resetAgentDriveAuthorization = () => {};
    probe.sandbox.appendTerminal = () => {};
    probe.sandbox.updateFooterStatus = () => {};

    await probe.call('closeTerminalSessionPill', 'sess_b');

    assert.equal(probe.read('state.sessionId'), 'sess_a');
    assert.deepEqual(destroyed, ['sess_b']);
  } finally {
    probe.cleanup();
  }
});

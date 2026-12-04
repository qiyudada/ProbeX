const assert = require('assert/strict');
const test = require('node:test');

const { bootRenderer } = require('./helpers/boot-renderer.js');

function bootTerminalTabs() {
  const tabs = {
    innerHTML: '',
    addEventListener() {},
    contains() { return true; },
  };
  const probe = bootRenderer({
    elements: {
      'terminal-session-tabs': () => tabs,
    },
  });
  return { probe, tabs };
}

function sessionTabs(html) {
  return html.match(/data-session-tab="[^"]+"/g) || [];
}

test('the terminal header stacks every open session when there are three or fewer', async () => {
  const { probe, tabs } = bootTerminalTabs();
  try {
    await new Promise((resolve) => setTimeout(resolve, 60));
    probe.read(`
      state.sessionId = 'serial-b';
      state.sessionsCache = [
        { sessionId: 'serial-a', type: 'serial', port: '/dev/ttyUSB0', baudrate: 115200, state: 'connected' },
        { sessionId: 'serial-b', type: 'serial', port: '/dev/ttyUSB1', baudrate: 921600, state: 'connected' },
      ];
    `);
    probe.call('updateTerminalSessionBadge');

    assert.equal(sessionTabs(tabs.innerHTML).length, 2);
    assert.match(tabs.innerHTML, /ttyUSB0 @ 115200/);
    assert.match(tabs.innerHTML, /ttyUSB1 @ 921600/);
    assert.match(tabs.innerHTML, /data-session-tab="serial-b" role="tab"[^>]*aria-selected="true"/);
    assert.doesNotMatch(tabs.innerHTML, /data-session-overflow/);
  } finally {
    probe.cleanup();
  }
});

test('a fourth open session folds the remainder into +N and keeps the active tab visible', async () => {
  const { probe, tabs } = bootTerminalTabs();
  try {
    await new Promise((resolve) => setTimeout(resolve, 60));
    probe.read(`
      state.sessionId = 'serial-e';
      state.sessionsCache = [
        { sessionId: 'serial-a', type: 'serial', port: '/dev/ttyUSB0', baudrate: 115200, state: 'connected' },
        { sessionId: 'serial-b', type: 'serial', port: '/dev/ttyUSB1', baudrate: 115200, state: 'connected' },
        { sessionId: 'serial-c', type: 'serial', port: '/dev/ttyUSB2', baudrate: 115200, state: 'connected' },
        { sessionId: 'serial-d', type: 'serial', port: '/dev/ttyUSB3', baudrate: 115200, state: 'connected' },
        { sessionId: 'serial-e', type: 'serial', port: '/dev/ttyUSB4', baudrate: 115200, state: 'connected' },
      ];
    `);
    probe.call('updateTerminalSessionBadge');

    assert.equal(sessionTabs(tabs.innerHTML).length, 3);
    assert.match(tabs.innerHTML, /data-session-tab="serial-e" role="tab"[^>]*aria-selected="true"/,
      'the active terminal must stay in the visible strip after overflowing');
    assert.doesNotMatch(tabs.innerHTML, /data-session-tab="serial-c"/);
    assert.doesNotMatch(tabs.innerHTML, /data-session-tab="serial-d"/);
    assert.match(tabs.innerHTML, /data-session-overflow[^>]*>\s*\+2\s*<svg/);
  } finally {
    probe.cleanup();
  }
});

test('the terminal header returns to a single no-session pill when all sessions close', async () => {
  const { probe, tabs } = bootTerminalTabs();
  try {
    await new Promise((resolve) => setTimeout(resolve, 60));
    probe.read('state.sessionId = ""; state.sessionsCache = []');
    probe.call('updateTerminalSessionBadge');
    assert.match(tabs.innerHTML, /terminal-session-badge no-session/);
    assert.match(tabs.innerHTML, /No session/);
    assert.equal(sessionTabs(tabs.innerHTML).length, 0);
  } finally {
    probe.cleanup();
  }
});

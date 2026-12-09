const assert = require('assert/strict');
const test = require('node:test');

const { bootRenderer } = require('./helpers/boot-renderer.js');

// Session Controls' Capture records to a .bin in the backend from Start to
// Stop, so the card has to show the running numbers and a Stop for it -- and
// keep offering Stop when the port has dropped mid-recording, because the
// recording outlives that session while it waits for the device to return.

function bootCards() {
  const cards = { innerHTML: '', addEventListener() {}, querySelectorAll: () => [] };
  const probe = bootRenderer({ elements: { 'session-ctrl-cards': () => cards } });
  return { probe, cards };
}

const serial = {
  sessionId: 'sess_1', type: 'serial', port: 'COM299', state: 'connected',
  baudrate: 921600, bytesize: 8, parity: 'N', stopbits: 1,
};

function recording(overrides = {}) {
  return {
    recordingId: 'rec_1', type: 'serial', port: 'COM299', sessionId: 'sess_1',
    state: 'recording', path: '/out/captures/recordings/COM299-20261208-193000.bin',
    bytes: 2.4 * 1024 * 1024, lines: 12800, durationMs: 512000, reconnects: 0, ...overrides,
  };
}

test('a running capture shows its counters and a Stop Capture button', async () => {
  const { probe, cards } = bootCards();
  try {
    await new Promise((resolve) => setTimeout(resolve, 60));
    probe.read(`state.sessionId = 'sess_1'; state.recordings = ${JSON.stringify([recording()])};`);
    probe.call('renderSessionControls', [serial]);
    const html = cards.innerHTML;
    assert.match(html, /921600 baud · 8N1/);
    assert.match(html, />Recording</);
    assert.match(html, /12\.8K/);
    assert.match(html, /2\.40 MB/);
    assert.match(html, /08:32/);
    assert.match(html, /action-record-stop[^>]*data-recording-id="rec_1"/);
    assert.doesNotMatch(html, /action-record-start/);
    assert.match(html, /COM299-20261208-193000\.bin/);
  } finally {
    probe.cleanup();
  }
});

test('without a capture the card offers Start Capture', async () => {
  const { probe, cards } = bootCards();
  try {
    await new Promise((resolve) => setTimeout(resolve, 60));
    probe.read(`state.sessionId = 'sess_1'; state.recordings = [];`);
    probe.call('renderSessionControls', [serial]);
    assert.match(cards.innerHTML, /action-record-start/);
    assert.doesNotMatch(cards.innerHTML, /rec-panel/);
  } finally {
    probe.cleanup();
  }
});

test('a capture waiting for its dropped port keeps a Stop button with no session selected', async () => {
  const { probe, cards } = bootCards();
  try {
    await new Promise((resolve) => setTimeout(resolve, 60));
    const waiting = recording({ sessionId: null, state: 'waiting', reconnects: 2 });
    probe.read(`state.sessionId = ''; state.recordings = ${JSON.stringify([waiting])};`);
    probe.call('renderSessionControls', []);
    const html = cards.innerHTML;
    assert.match(html, /No active sessions/);
    assert.match(html, /Waiting for device/);
    assert.match(html, /2 reconnects/);
    assert.match(html, /action-record-stop[^>]*data-recording-id="rec_1"/);
  } finally {
    probe.cleanup();
  }
});

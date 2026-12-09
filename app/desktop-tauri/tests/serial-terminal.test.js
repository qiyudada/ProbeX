const assert = require('node:assert/strict');
const test = require('node:test');
const { bootRenderer } = require('./helpers/boot-renderer.js');

async function boot() {
  const probe = bootRenderer();
  await new Promise((resolve) => setTimeout(resolve, 60));
  return probe;
}

test('connecting a port uses the AT role shown in the picker before slow refreshes', async (t) => {
  const probe = await boot();
  t.after(() => probe.cleanup());
  probe.read(`
    state.profile.settings.autoOpenAtPanel = true;
    state.portCatalog = new Map([['COM7', { device: 'COM7', role: 'serial' }]]);
    nsModal.sessionType = 'serial';
    nsModal.selectedPort = 'COM7';
    nsModal.ports = [{ device: 'COM7', role: 'at', roleLabel: 'AT' }];
  `);
  probe.sandbox.createSessionTerminal = () => {};
  probe.sandbox.activateSessionTerminal = () => {};
  probe.sandbox.requestJson = async () => ({
    sessionId: 'serial-at', type: 'serial', port: 'COM7', baudrate: 115200, state: 'connected',
  });
  let visibleWhenSaved = false;
  probe.sandbox.saveProfile = async () => { visibleWhenSaved = probe.read('state.atPanelVisible'); };
  let finishRefresh;
  probe.sandbox.refreshSessions = () => new Promise((resolve) => { finishRefresh = resolve; });

  const connecting = probe.call('connectFromModal');
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(probe.read('state.atPanelVisible'), true);
  assert.equal(visibleWhenSaved, true, 'the opened state is included in the connection save');
  assert.equal(probe.call('isLikelyAtPort', 'COM7'), true, 'other UI uses the same port role');

  probe.call('setAtPanelVisible', false);
  finishRefresh();
  await connecting;
  assert.equal(probe.read('state.atPanelVisible'), false,
    'a slow refresh must not override a manual close');
});

test('AT auto-open respects the preference, other roles and failed connections', async (t) => {
  const probe = await boot();
  t.after(() => probe.cleanup());
  probe.sandbox.createSessionTerminal = () => {};
  probe.sandbox.activateSessionTerminal = () => {};
  probe.sandbox.saveProfile = async () => {};
  probe.sandbox.refreshSessions = async () => {};
  let fails = false;
  probe.sandbox.requestJson = async () => {
    if (fails) throw new Error('port busy');
    return { sessionId: 'serial-7', type: 'serial', port: 'COM7', baudrate: 115200, state: 'connected' };
  };

  probe.read('state.profile.settings.autoOpenAtPanel = false');
  await probe.call('connectPort', { portOverride: 'COM7', portInfo: { device: 'COM7', role: 'at' } });
  assert.equal(probe.read('state.atPanelVisible'), false);

  probe.read('state.profile.settings.autoOpenAtPanel = true');
  await probe.call('connectPort', { portOverride: 'COM7', portInfo: { device: 'COM7', role: 'at' } });
  assert.equal(probe.read('state.atPanelVisible'), true);

  await probe.call('connectPort', {
    portOverride: 'COM7',
    portInfo: { device: 'COM7', role: 'diag', description: 'Quectel modem diagnostic port' },
  });
  assert.equal(probe.read('state.atPanelVisible'), false,
    'switching from an AT port to a DIAG port must close the panel');

  fails = true;
  await probe.call('connectPort', { portOverride: 'COM7', portInfo: { device: 'COM7', role: 'at' } });
  assert.equal(probe.read('state.atPanelVisible'), false, 'a failed open does not show the panel');
});

test('switching between open sessions follows each serial port AT role', async (t) => {
  const probe = await boot();
  t.after(() => probe.cleanup());
  const entry = (port) => ({
    xterm: { focus() {} },
    xtermFit: {},
    observer: { disconnect() {} },
    vpEl: {},
    slot: { style: {}, querySelector() { return null; } },
    text: '',
    port,
  });
  probe.sandbox.__atEntry = entry('COM7');
  probe.sandbox.__diagEntry = entry('COM8');
  probe.sandbox.fitAndSnapTerminal = () => {};
  probe.sandbox.scheduleAnalysisRefresh = () => {};
  probe.sandbox.scheduleLiveLineNumberRefresh = () => {};
  probe.sandbox.refreshActiveSessionItemClass = () => {};
  probe.sandbox.updateFooterStatus = () => {};
  probe.read(`
    state.profile.settings.autoOpenAtPanel = true;
    state.portCatalog = new Map([
      ['COM7', { device: 'COM7', role: 'at' }],
      ['COM8', { device: 'COM8', role: 'diag' }],
    ]);
    state.sessionsCache = [
      { sessionId: 'at-session', type: 'serial', port: 'COM7', state: 'connected' },
      { sessionId: 'diag-session', type: 'serial', port: 'COM8', state: 'connected' },
    ];
    state.activeTab = 'terminal';
    terminalMap.set('at-session', __atEntry);
    terminalMap.set('diag-session', __diagEntry);
    state.atPanelVisible = true;
  `);

  probe.call('selectSessionForView', 'diag-session');
  assert.equal(probe.read('state.atPanelVisible'), false,
    'selecting a non-AT session closes the panel');

  probe.call('selectSessionForView', 'at-session');
  assert.equal(probe.read('state.atPanelVisible'), true,
    'selecting an AT session opens the panel');

  probe.call('setAtPanelVisible', false);
  probe.call('selectSessionForView', 'at-session');
  assert.equal(probe.read('state.atPanelVisible'), false,
    're-selecting the same session keeps a manual close');
});

test('port scans update the catalog used by recent connections', async (t) => {
  const probe = await boot();
  t.after(() => probe.cleanup());
  probe.sandbox.renderModalPorts = () => {};
  probe.sandbox.loadPortsTwoPass = async (apply) => {
    apply({ ports: [{ device: 'COM8', role: 'at', roleLabel: 'AT' }] }, { level: 'enriched' });
  };
  await probe.call('loadModalPorts');
  assert.equal(probe.call('isLikelyAtPort', 'COM8'), true);
});

test('the timestamp toolbar control toggles and restores the profile setting', async (t) => {
  const handlers = {};
  const attributes = {};
  const classes = new Set();
  const button = {
    addEventListener(event, handler) { handlers[event] = handler; },
    setAttribute(name, value) { attributes[name] = value; },
    classList: {
      toggle(name, enabled) { if (enabled) classes.add(name); else classes.delete(name); },
    },
  };
  const probe = bootRenderer({ elements: { 'terminal-timestamp-toggle': () => button } });
  t.after(() => probe.cleanup());
  await new Promise((resolve) => setTimeout(resolve, 60));
  let saves = 0;
  probe.sandbox.saveProfile = async () => { saves += 1; };

  assert.equal(attributes['aria-pressed'], 'false');
  handlers.click();
  assert.equal(attributes['aria-pressed'], 'true');
  assert.equal(classes.has('is-active'), true);
  assert.equal(probe.call('readAppSettings').terminalTimestamps, true);
  assert.equal(saves, 1);

  probe.call('applyAppSettings', { terminalTimestamps: false });
  assert.equal(attributes['aria-pressed'], 'false');
  probe.call('applyAppSettings', { terminalTimestamps: true });
  assert.equal(attributes['aria-pressed'], 'true');
  handlers.click();
  assert.equal(probe.call('readAppSettings').terminalTimestamps, false);
});

test('serial timestamping preserves split lines, session boundaries and escape sequences', async (t) => {
  const probe = await boot();
  t.after(() => probe.cleanup());
  const first = new Date(2026, 11, 7, 19, 24, 51, 123).getTime();
  const second = first + 1000;
  const stamp1 = '[2026-12-07 19:24:51.123] ';
  const stamp2 = '[2026-12-07 19:24:52.123] ';
  const format = (session, text, at, enabled = true) =>
    probe.call('formatSerialTimestampChunk', session, text, at, enabled);

  assert.equal(format('a', 'OK\r', first), `${stamp1}OK\r`);
  assert.equal(format('a', '\n+CS', second), `\n${stamp2}+CS`);
  assert.equal(format('b', 'other\r\n', first), `${stamp1}other\r\n`);
  assert.equal(format('a', 'Q: 9\r\n', second), 'Q: 9\r\n');
  assert.equal(format('a', '\x1b[3', first), '\x1b[3');
  assert.equal(format('a', '1mWARN\x1b[0m\r\n', second), `1m${stamp2}WARN\x1b[0m\r\n`);
  assert.equal(format('a', '\x1b]0;title\ninside\x1b\\READY\r\n', first),
    `\x1b]0;title\ninside\x1b\\${stamp1}READY\r\n`);

  assert.equal(format('a', 'partial', first, false), 'partial');
  assert.equal(format('a', ' tail\r\nnext', second), ` tail\r\n${stamp2}next`,
    'enabling mid-line starts with the next line');
});

test('queued timestamps use arrival time, leave SSH untouched, and feed raw data to automation', async (t) => {
  const probe = await boot();
  t.after(() => probe.cleanup());
  let now = new Date(2026, 11, 7, 19, 24, 51, 123).getTime();
  probe.sandbox.Date = class extends Date { static now() { return now; } };
  const writes = [];
  const automation = [];
  probe.sandbox.writeMonitoredTerminal = (_term, display, raw) => writes.push({ display, raw });
  probe.sandbox.autoReplyFeedRaw = (raw) => automation.push(raw);
  probe.sandbox.__backgroundWrite = (text) => writes.push({ background: text });
  probe.read(`
    state.terminalTimestamps = true;
    state.sessionId = 'early';
    state.activeTerminalKey = 'early';
    state.sessionsCache = [];
  `);

  probe.call('enqueueTerminalData', 'early', 'hello\r\n');
  probe.call('flushTerminalDataQueue');
  assert.equal(writes.length, 0, 'output waits for its session terminal');
  now += 10_000;
  probe.read(`
    state.sessionsCache = [
      { sessionId: 'early', type: 'serial' },
      { sessionId: 'ssh', type: 'ssh' },
    ];
    terminalMap.set('early', { xterm: {}, text: '' });
    terminalMap.set('ssh', { xterm: { write: __backgroundWrite }, text: '' });
  `);
  probe.call('enqueueTerminalData', 'ssh', '\x1b[2Jlogin: ');
  probe.call('flushTerminalDataQueue');

  assert.deepEqual(writes, [
    { display: '[2026-12-07 19:24:51.123] hello\r\n', raw: 'hello\r\n' },
    { background: '\x1b[2Jlogin: ' },
  ]);
  assert.deepEqual(automation, ['hello\r\n']);
  assert.equal(probe.read('terminalMap.get("ssh").text'), '\x1b[2Jlogin: ');

  writes.length = 0;
  probe.call('enqueueTerminalData', 'early', 'enabled\r\n');
  probe.read('state.terminalTimestamps = false');
  probe.call('enqueueTerminalData', 'early', 'disabled\r\n');
  probe.call('flushTerminalDataQueue');
  assert.equal(writes[0].display, '[2026-12-07 19:25:01.123] enabled\r\ndisabled\r\n');
});

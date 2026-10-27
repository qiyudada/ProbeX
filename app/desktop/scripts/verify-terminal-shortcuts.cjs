// Renders the real desktop UI in Electron and checks the terminal shortcuts.
//
// The unit tests pin the keymap as data, but data is not the claim. The claims
// are that a key pressed with focus inside a terminal reaches the app action
// without also putting a control byte on the wire, that a bare Ctrl+<key> still
// reaches the device and does NOT reach the app, and that the find bar reports
// the same row numbers the gutter does. Those are measured here, in the app.
//
//   DISPLAY=:0 ELECTRON_RUN_AS_NODE= ./node_modules/electron/dist/electron \
//     --no-sandbox --disable-gpu scripts/verify-terminal-shortcuts.cjs
//
// Output path comes from SHORTCUTS_OUT (never argv: electron eats its own flags
// ahead of the script path).

const { app, BrowserWindow, Menu } = require('electron');
const fs = require('fs');
const path = require('path');

const { installApplicationMenu, FORBIDDEN_ACCELERATORS } = require('../app-menu.js');

const outPath = process.env.SHORTCUTS_OUT || '/tmp/terminal-shortcuts.json';
app.on('window-all-closed', () => {});

// The menu is asserted against the real Menu, in the main process, because that
// is where an accelerator is consumed -- before the renderer ever sees the
// event. That distinction turned out to matter: the template spells out four
// accelerators and all four were clean, but Electron's `minimize` role quietly
// contributes a fifth, Ctrl+M, that appears in no template anyone would read.
function checkApplicationMenu() {
  const fail = [];
  installApplicationMenu();
  const menu = Menu.getApplicationMenu();
  const accelerators = [];
  const walk = (items) => {
    for (const item of items || []) {
      if (item.accelerator) { accelerators.push(item.accelerator); }
      if (item.submenu) { walk(item.submenu.items); }
    }
  };
  if (!menu) {
    fail.push('no application menu was installed, so Electron\'s default is still live');
    return { accelerators, fail };
  }
  walk(menu.items);
  for (const accelerator of accelerators) {
    if (FORBIDDEN_ACCELERATORS.has(accelerator)) {
      fail.push('the installed menu still binds ' + accelerator);
    }
  }
  return { accelerators, fail };
}

// No backticks and no dollar-brace anywhere below: this whole probe is one
// template literal, and either one ends it early. The leftover then parses as
// code and the error names a variable that appears nowhere in the file.
const PROBE = `(async () => {
  const checks = [];
  const fail = [];
  const metrics = {};
  const check = (name, ok, detail) => {
    checks.push(name);
    if (!ok) { fail.push(name + (detail === undefined ? '' : ' [' + detail + ']')); }
  };
  const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
  const byteOf = (value) => {
    const text = String(value);
    return text.length === 1
      ? '0x' + text.charCodeAt(0).toString(16).padStart(2, '0')
      : JSON.stringify(text);
  };

  const deadline = Date.now() + 20000;
  while (Date.now() < deadline) {
    if (typeof state !== 'undefined' && state.xtermReady) { break; }
    await wait(50);
  }
  if (typeof state === 'undefined' || !state.xtermReady) {
    return { checks: ['renderer booted'], fail: ['renderer never reached xtermReady'], metrics: {} };
  }

  // --- the wire -------------------------------------------------------------
  // Every byte the app sends to a device goes through sendRawData, including the
  // control bytes xterm derives from the keyboard. Recording here is what makes
  // "and nothing was sent" a real assertion rather than an assumption.
  const sent = [];
  const originalSendRawData = sendRawData;
  sendRawData = function () {
    sent.push(Array.from(arguments)[0]);
    return Promise.resolve();
  };
  const mark = () => sent.length;
  const bytesSince = (at) => sent.slice(at);

  const el = (id) => document.getElementById(id);
  const shown = (id) => { const node = el(id); return !!node && !node.classList.contains('hidden'); };
  const panelShown = (name) => {
    const node = document.querySelector('[data-panel="' + name + '"]');
    return !!node && node.classList.contains('is-active');
  };
  // Analysis is a panel below the workspace, not a [data-panel] mode: its
  // visibility is the hidden attribute the renderer writes from state, so
  // asking panelShown('analysis') would compare against a tab that no longer
  // exists and pass for the wrong reason (or fail forever).
  const analysisDockOpen = () => {
    const node = el('analysis-dock');
    return !!node && !node.hidden;
  };
  const focused = () => {
    const node = document.activeElement;
    if (!node) { return 'none'; }
    return node.id || node.className || node.tagName;
  };

  // A keydown as the browser delivers one. xterm reads keyCode for its
  // translation table and a constructed event reports 0, which would read as
  // "dropped" for the wrong reason, so both are defined explicitly.
  const press = (target, key, keyCode, extra) => {
    const event = new KeyboardEvent('keydown', Object.assign(
      { key: key, bubbles: true, cancelable: true }, extra || {}));
    Object.defineProperty(event, 'keyCode', { get: () => keyCode });
    Object.defineProperty(event, 'which', { get: () => keyCode });
    target.dispatchEvent(event);
  };

  const ctrl = { ctrlKey: true };
  const ctrlShift = { ctrlKey: true, shiftKey: true };
  const CODE = {
    a: 65, c: 67, f: 70, g: 71, k: 75, l: 76, m: 77, p: 80, q: 81, s: 83,
    v: 86, w: 87, x: 88, z: 90, one: 49, two: 50, three: 51,
  };

  const boot = xterm;
  check('the startup terminal exists', !!boot);
  if (!boot) { return { checks: checks, fail: fail, metrics: metrics }; }

  // --- clearing, on the terminal Ctrl+Shift+L actually clears ---------------
  // clearTerminals() resets the terminal the app booted with, not a session's.
  // Its buffer assertions have to happen here, before a session exists. The
  // wire half of this shortcut is checked later, on a terminal whose keystrokes
  // really do reach a device -- the startup terminal sends nothing until a
  // session is connected, so "no byte was sent" would pass there for the wrong
  // reason.
  const splice = (term) => {
    const lines = [];
    const buffer = term.buffer.active;
    for (let row = 0; row < buffer.length; row += 1) {
      lines.push(buffer.getLine(row).translateToString(true));
    }
    return lines;
  };
  const reset = async () => {
    closeFindBar();
    closeCommandPalette();
    closeSettingsModal();
    el('line-jump-bar').classList.add('hidden');
    // The dock persists across a mode switch by design. Every group below starts
    // from "closed" so the snapshot diffs mean the same thing each time.
    if (state.analysisDock.open) { closeAnalysisDock({ persist: false }); }
    setActiveTab('terminal');
    await wait(60);
  };

  for (let i = 0; i < 30; i += 1) { boot.write('boot line ' + i + '\\r\\n'); }
  await wait(400);
  const bootBefore = splice(boot).join('\\n');
  check('the boot terminal has content to clear', bootBefore.indexOf('boot line 29') >= 0,
    splice(boot).length + ' lines');

  boot.focus();
  press(boot.textarea, 'L', CODE.l, ctrlShift);
  await wait(300);
  const bootAfter = splice(boot).join('\\n');
  metrics.bootLines = { before: splice(boot).length, after: splice(boot).length };
  check('Ctrl+Shift+L empties the terminal the app clears',
    bootAfter.indexOf('boot line') < 0 && bootAfter.indexOf('[cleared]') >= 0,
    JSON.stringify(bootAfter.split('\\n').slice(0, 4)));
  check('the cleared terminal is scrolled back to the top', boot.buffer.active.baseY === 0,
    'baseY ' + boot.buffer.active.baseY);

  // --- a terminal whose keystrokes reach a device ---------------------------
  // Everything below runs here rather than on the startup terminal, because a
  // shortcut that forgot to stop the key would look identical to one that
  // stopped it perfectly if the terminal never sent anything in the first place.
  await reset();
  const entry = createSessionTerminal('__probe__', 'FAKE');
  check('a session terminal was created', !!entry);
  if (!entry) { return { checks: checks, fail: fail, metrics: metrics }; }
  activateSessionTerminal('__probe__');
  state.sessionId = '__probe__';
  await wait(250);

  const term = entry.xterm;
  const textarea = term.textarea;
  check('the session terminal exposes a helper textarea', !!textarea);
  term.focus();
  await wait(60);

  // A control press on this terminal with nothing plugged into it must send, or
  // every measurement below is vacuous. Ctrl+Z is 0x1a and belongs to no
  // shortcut, which makes it the honest probe of the path.
  let at = mark();
  press(textarea, 'Z', CODE.z, ctrl);
  await wait(150);
  const canary = bytesSince(at);
  check('this terminal really does send control bytes', canary.length === 1
    && byteOf(canary[0]) === '0x1a', canary.map(byteOf).join(' ') || 'nothing was sent');

  // The OS clipboard is stubbed, so the app's decision is what is under test
  // rather than Chromium's permission model: a hidden window has no clipboard
  // permission worth granting, and reading the real one would make the result
  // depend on whatever the desktop session last copied.
  const clipboard = { value: '', writes: [] };
  Object.defineProperty(navigator, 'clipboard', {
    configurable: true,
    value: {
      readText: () => Promise.resolve(clipboard.value),
      writeText: (text) => { clipboard.writes.push(String(text)); return Promise.resolve(); },
    },
  });

  // Spies, for the actions whose effect is not a DOM class: a scan reaches the
  // network, a monitor toggle is a no-op until keywords exist.
  const spies = {};
  ['scanCurrentLog', 'logMonitorToggle', 'sendCommand', 'clearTerminals',
    'openFindBar', 'openCommandPalette', 'openLineJumpBar', 'openSettingsModal',
    'pasteClipboardToTerminal', 'copyTerminalSelection', 'selectActiveTerminal',
    'cutTerminalSelection'].forEach((name) => {
    const original = window[name];
    const calls = [];
    spies[name] = calls;
    window[name] = function () {
      calls.push(Array.from(arguments));
      return original.apply(this, arguments);
    };
  });

  // Everything an app shortcut can change, as one object, so the control group
  // can assert "nothing happened" as a single comparison instead of a list of
  // omissions that quietly stops covering a newly added action.
  const snapshot = () => ({
    find: shown('find-bar'),
    palette: shown('command-palette'),
    jump: shown('line-jump-bar'),
    settings: shown('settings-modal'),
    terminal: panelShown('terminal'),
    analysisDock: analysisDockOpen(),
    inputFocused: document.activeElement === el('terminal-input'),
    selection: String(term.getSelection() || '').length,
    scan: spies.scanCurrentLog.length,
    monitor: spies.logMonitorToggle.length,
    send: spies.sendCommand.length,
    clear: spies.clearTerminals.length,
    clipboard: clipboard.writes.length,
  });
  const diffOf = (before, after) => Object.keys(after)
    .filter((key) => before[key] !== after[key])
    .map((key) => key + ' ' + before[key] + '->' + after[key])
    .join(', ');

  // --- shortcuts that must not reach the device -----------------------------
  // The whole feature in one table: the key, the action it has to run, and the
  // evidence that it ran. Every row also asserts zero bytes on the wire.
  const APP_ROWS = [
    { name: 'Ctrl+Shift+F opens the find bar', key: 'F', code: CODE.f, mods: ctrlShift,
      evidence: () => shown('find-bar') && document.activeElement === el('find-input'),
      after: () => { closeFindBar(); } },
    { name: 'Ctrl+Shift+P opens the command palette', key: 'P', code: CODE.p, mods: ctrlShift,
      evidence: () => shown('command-palette') && spies.openCommandPalette.length === 1,
      after: () => { closeCommandPalette(); } },
    { name: 'Ctrl+Shift+G opens the go-to-line bar', key: 'G', code: CODE.g, mods: ctrlShift,
      evidence: () => shown('line-jump-bar') && spies.openLineJumpBar.length === 1,
      after: () => { el('line-jump-bar').classList.add('hidden'); } },
    { name: 'Ctrl+Shift+K reveals the AT composer and puts the caret in it',
      key: 'K', code: CODE.k, mods: ctrlShift,
      // The input lives in a dock that is hidden by default, and focus() on a
      // display:none element is a silent no-op, so "the shortcut ran" is not
      // enough here: the dock has to be on screen for the caret to be in it.
      evidence: () => document.activeElement === el('terminal-input')
        && !el('at-composer-dock').classList.contains('is-hidden'),
      after: () => { term.focus(); } },
    { name: 'Ctrl+Shift+2 opens the analysis panel over the terminal', key: '2', code: CODE.two,
      mods: ctrlShift,
      // The dock is a second row of the workspace, so the terminal stays the
      // active mode underneath it. Asserting only "the dock is visible" would
      // pass for a panel that had taken the whole window.
      evidence: () => analysisDockOpen() && panelShown('terminal'),
      after: () => { } },
    { name: 'Ctrl+Shift+2 again closes it, leaving the terminal behind', key: '2', code: CODE.two,
      mods: ctrlShift,
      evidence: () => !analysisDockOpen() && state.analysisDock.open === false,
      after: () => {} },
    { name: 'Ctrl+Shift+1 switches back to the terminal tab', key: '1', code: CODE.one, mods: ctrlShift,
      // The dock may legitimately stay open across a mode switch, so this row
      // asks about the mode and not about the panel.
      evidence: () => panelShown('terminal'),
      after: () => {} },
    { name: 'Ctrl+Shift+3 opens settings', key: '3', code: CODE.three, mods: ctrlShift,
      evidence: () => shown('settings-modal'),
      after: () => { closeSettingsModal(); } },
    { name: 'Ctrl+Shift+S scans the log', key: 'S', code: CODE.s, mods: ctrlShift,
      evidence: () => spies.scanCurrentLog.length === 1 && spies.logMonitorToggle.length === 0,
      after: () => {} },
    { name: 'Ctrl+Shift+M toggles the log monitor', key: 'M', code: CODE.m, mods: ctrlShift,
      evidence: () => spies.logMonitorToggle.length === 1 && spies.scanCurrentLog.length === 1,
      after: () => {} },
    { name: 'Ctrl+Shift+Enter sends the command', key: 'Enter', code: 13, mods: ctrlShift,
      evidence: () => spies.sendCommand.length === 1,
      after: () => {} },
    { name: 'Ctrl+Enter sends the command too (the unshifted spelling)', key: 'Enter', code: 13, mods: ctrl,
      evidence: () => spies.sendCommand.length === 2,
      after: () => {} },
    { name: 'Ctrl+Shift+L clears the terminal', key: 'L', code: CODE.l, mods: ctrlShift,
      evidence: () => spies.clearTerminals.length === 1,
      after: () => {} },
  ];

  metrics.appRows = {};
  for (const row of APP_ROWS) {
    const at = mark();
    press(textarea, row.key, row.code, row.mods);
    await wait(120);
    const bytes = bytesSince(at);
    metrics.appRows[row.name] = { bytes: bytes.map(byteOf), focus: focused() };
    check(row.name, row.evidence(), 'action did not run; focus ' + focused());
    check(row.name + ' puts no byte on the wire', bytes.length === 0,
      bytes.map(byteOf).join(' '));
    row.after();
    await wait(80);
  }

  // The toolbar is static markup, so its hint has to be written at boot from the
  // same table the keys use. A hint advertising Ctrl+P in a terminal that sends
  // 0x10 for Ctrl+P is worse than no hint.
  const paletteTitle = el('open-command-palette') ? el('open-command-palette').title : '';
  metrics.paletteTitle = paletteTitle;
  check('the toolbar advertises the spelling the terminal actually uses',
    paletteTitle === 'Command Palette (' + terminalShortcutLabel('P') + ')', paletteTitle);
  // The line menu is rendered on demand, so it has to be opened to be read.
  showLineNumberContextMenu(4, 4, 1);
  await wait(60);
  // Scoped to the row, not to the class: the mark row reuses
  // .line-context-menu-key for its icon and sorts first in the menu.
  const gotoHint = document.querySelector(
    '#line-context-menu [data-line-action="goto"] .line-context-menu-key');
  check('the line context menu advertises the same spelling',
    !!gotoHint && gotoHint.textContent === terminalShortcutLabel('G'),
    gotoHint ? gotoHint.textContent : 'no hint');
  hideLineContextMenu();

  // --- the same keys, unshifted, must belong to the device ------------------
  // The control group. Without it, a key hook that dropped everything would pass
  // every check above, and the terminal would be dead to the keyboard.
  await reset();
  term.focus();
  await wait(60);

  const PLAIN_ROWS = [
    { key: 'F', code: CODE.f, byte: '0x06' },
    { key: 'P', code: CODE.p, byte: '0x10' },
    { key: 'G', code: CODE.g, byte: '0x07' },
    { key: 'K', code: CODE.k, byte: '0x0b' },
    { key: 'L', code: CODE.l, byte: '0x0c' },
    { key: 'S', code: CODE.s, byte: '0x13' },
    { key: 'M', code: CODE.m, byte: '0x0d' },
    { key: 'Q', code: CODE.q, byte: '0x11' },
    { key: 'W', code: CODE.w, byte: '0x17' },
    { key: 'V', code: CODE.v, byte: '0x16' },
    { key: 'A', code: CODE.a, byte: '0x01' },
  ];

  metrics.plainRows = {};
  for (const row of PLAIN_ROWS) {
    const before = snapshot();
    const at = mark();
    press(textarea, row.key, row.code, ctrl);
    await wait(120);
    const bytes = bytesSince(at);
    const diff = diffOf(before, snapshot());
    metrics.plainRows['Ctrl+' + row.key] = { bytes: bytes.map(byteOf), changed: diff };
    check('Ctrl+' + row.key + ' reaches the device as ' + row.byte,
      bytes.length === 1 && byteOf(bytes[0]) === row.byte,
      bytes.map(byteOf).join(' ') || 'nothing was sent');
    check('Ctrl+' + row.key + ' does not run an app action', diff === '',
      diff || 'app state changed');
  }

  // The digit keys belong to the same group, but their control bytes are
  // xterm's business rather than a mapping this app chose, so the byte is
  // recorded rather than pinned: a change there should be visible without
  // failing on a table this app does not own.
  for (const digit of ['1', '2', '3']) {
    const at = mark();
    press(textarea, digit, CODE.one + (Number(digit) - 1), ctrl);
    await wait(120);
    const bytes = bytesSince(at);
    metrics.plainRows['Ctrl+' + digit] = { bytes: bytes.map(byteOf) };
    check('Ctrl+' + digit + ' leaves the app alone',
      !shown('settings-modal') && panelShown('terminal') && bytes.length <= 1,
      bytes.map(byteOf).join(' ') + ' to the device');
  }

  // --- clipboard ------------------------------------------------------------
  // The copy path reads the terminal the user is looking at. That is not a
  // formality: the startup terminal stays in the DOM behind a session's slot,
  // and reading it instead of the visible one was a real bug this feature fixed.
  term.write('boot ok\\r\\nERROR: modem not responding\\r\\nAT+CSQ -> 12,99\\r\\n'
    + 'ERROR: modem not responding\\r\\nready\\r\\n');
  await wait(500);
  term.focus();

  const lines = splice(term);
  metrics.sessionLines = lines;
  const errorRow = lines.indexOf('ERROR: modem not responding');
  check('the fixture text landed in the buffer verbatim',
    errorRow > 0 && lines.indexOf('ready') > errorRow,
    JSON.stringify(lines.slice(0, 8)));

  const selection = () => String(term.getSelection() || '');

  await reset();
  term.clearSelection();
  clipboard.writes.length = 0;
  at = mark();
  press(textarea, 'C', CODE.c, ctrl);
  await wait(150);
  let bytes = bytesSince(at);
  metrics.ctrlCNoSelection = bytes.map(byteOf);
  check('Ctrl+C with no selection sends 0x03', bytes.length === 1 && byteOf(bytes[0]) === '0x03',
    bytes.map(byteOf).join(' ') || 'nothing was sent');
  check('Ctrl+C with no selection copies nothing', clipboard.writes.length === 0,
    JSON.stringify(clipboard.writes));

  term.select(0, errorRow, 5);
  check('the terminal reports the selection', selection() === 'ERROR', JSON.stringify(selection()));
  clipboard.writes.length = 0;
  at = mark();
  press(textarea, 'C', CODE.c, ctrl);
  await wait(150);
  bytes = bytesSince(at);
  metrics.ctrlCSelection = { bytes: bytes.map(byteOf), copied: clipboard.writes.slice() };
  check('Ctrl+C with a selection copies it',
    clipboard.writes.length === 1 && clipboard.writes[0] === 'ERROR',
    JSON.stringify(clipboard.writes));
  check('Ctrl+C with a selection sends no control byte', bytes.length === 0,
    bytes.map(byteOf).join(' '));
  check('the selection survives the copy', selection() === 'ERROR', JSON.stringify(selection()));

  // Ctrl+Shift+C is the unconditional copy: it has to be harmless with no
  // selection, where the answer is a no-op and not a byte.
  term.clearSelection();
  clipboard.writes.length = 0;
  at = mark();
  press(textarea, 'C', CODE.c, ctrlShift);
  await wait(150);
  bytes = bytesSince(at);
  check('Ctrl+Shift+C with no selection sends nothing', bytes.length === 0,
    bytes.map(byteOf).join(' '));
  check('Ctrl+Shift+C with no selection copies nothing', clipboard.writes.length === 0,
    JSON.stringify(clipboard.writes));

  term.select(0, errorRow, 5);
  clipboard.writes.length = 0;
  at = mark();
  press(textarea, 'C', CODE.c, ctrlShift);
  await wait(150);
  bytes = bytesSince(at);
  check('Ctrl+Shift+C copies the selection',
    clipboard.writes.length === 1 && clipboard.writes[0] === 'ERROR',
    JSON.stringify(clipboard.writes));
  check('Ctrl+Shift+C sends no control byte', bytes.length === 0, bytes.map(byteOf).join(' '));

  // Ctrl+Shift+X copies and drops the highlight: there is no cutting text out of
  // a scrollback, so "cut" is copy plus deselect rather than nothing at all.
  clipboard.writes.length = 0;
  at = mark();
  press(textarea, 'X', CODE.x, ctrlShift);
  await wait(150);
  bytes = bytesSince(at);
  check('Ctrl+Shift+X copies the selection',
    clipboard.writes.length === 1 && clipboard.writes[0] === 'ERROR',
    JSON.stringify(clipboard.writes));
  check('Ctrl+Shift+X drops the highlight', selection() === '', JSON.stringify(selection()));
  check('Ctrl+Shift+X sends no control byte', bytes.length === 0, bytes.map(byteOf).join(' '));

  term.clearSelection();
  at = mark();
  press(textarea, 'A', CODE.a, ctrlShift);
  await wait(150);
  bytes = bytesSince(at);
  // Compared without whitespace, by character code rather than by a regex: this
  // probe is one template literal, so a backslash escape written here is eaten
  // once on the way in and once by the page, and a whitespace class that ended
  // up as a bare s would strip the letter instead of the space.
  const tight = (text) => Array.from(String(text))
    .filter((ch) => ch.charCodeAt(0) > 32).join('');
  const bufferText = tight(splice(term).join(''));
  metrics.selectAll = { selected: selection(), buffer: bufferText };
  check('Ctrl+Shift+A selects the whole buffer',
    tight(selection()) === bufferText && bufferText.length > 0,
    tight(selection()).length + ' of ' + bufferText.length + ' chars');
  check('Ctrl+Shift+A sends no control byte', bytes.length === 0, bytes.map(byteOf).join(' '));

  // Ctrl+Shift+V: the pasted text has to reach the device, and the key itself
  // must not.
  term.clearSelection();
  clipboard.value = 'AT+CSQ\\r';
  at = mark();
  press(textarea, 'V', CODE.v, ctrlShift);
  await wait(300);
  bytes = bytesSince(at);
  metrics.paste = bytes.slice();
  check('Ctrl+Shift+V pastes the clipboard into the device',
    bytes.length === 1 && bytes[0] === 'AT+CSQ\\r', JSON.stringify(bytes));

  // --- typing while the find bar has the caret ------------------------------
  // The find input is a text field in a window with contextIsolation and no Edit
  // menu; if keystrokes in it were routed to the device, every search term would
  // also be sent to the modem.
  await reset();
  term.clearSelection();
  at = mark();
  press(textarea, 'F', CODE.f, ctrlShift);
  await wait(150);
  const findInput = el('find-input');
  check('Ctrl+Shift+F opened the find bar and put the caret in it',
    shown('find-bar') && document.activeElement === findInput, focused());
  press(findInput, 'a', CODE.a, {});
  press(findInput, 't', 84, {});
  await wait(120);
  bytes = bytesSince(at);
  check('typing into the find bar reaches no device', bytes.length === 0,
    bytes.map(byteOf).join(' '));

  // --- what the find bar reports -------------------------------------------
  // The expected count is recomputed from the buffer text here, so the check is
  // "the bar agrees with the buffer" rather than "the bar agrees with itself".
  const countIn = (haystack, needle) => {
    const hay = haystack.toLowerCase();
    const pin = needle.toLowerCase();
    let count = 0;
    let at = hay.indexOf(pin);
    while (at >= 0) { count += 1; at = hay.indexOf(pin, at + 1); }
    return count;
  };
  const find = async (needle) => {
    findInput.value = needle;
    findInput.dispatchEvent(new Event('input', { bubbles: true }));
    await wait(150);
    return el('find-status').textContent;
  };

  const expected = countIn(lines.join('\\n'), 'error');
  const first = await find('error');
  metrics.find = { first: first };
  check('the find bar counts the matches the buffer actually has',
    expected > 1 && first.indexOf('1/' + expected) === 0, first + ' for ' + expected + ' hits');
  check('the find bar reports the row the match is on, 1-based',
    first.indexOf('L' + (errorRow + 1)) === first.indexOf('L'), first + ' vs row ' + errorRow);

  press(findInput, 'Enter', 13, {});
  await wait(150);
  const second = el('find-status').textContent;
  metrics.find.second = second;
  check('Enter steps to the next match', second.indexOf('2/' + expected) === 0, second);
  check('the second match is on the later row',
    second.indexOf('L' + (errorRow + 3)) === second.indexOf('L'), second);
  check('the match is selected in the terminal', selection() === 'ERROR', JSON.stringify(selection()));

  press(findInput, 'Enter', 13, {});
  await wait(150);
  check('Enter wraps back around to the first match',
    el('find-status').textContent === first, el('find-status').textContent);

  press(findInput, 'Enter', 13, { shiftKey: true });
  await wait(150);
  check('Shift+Enter steps backwards', el('find-status').textContent === second,
    el('find-status').textContent);

  el('find-next').click();
  await wait(150);
  check('the next button steps forwards', el('find-status').textContent === first,
    el('find-status').textContent);
  el('find-prev').click();
  await wait(150);
  check('the previous button steps backwards', el('find-status').textContent === second,
    el('find-status').textContent);

  // Case-insensitivity: the buffer holds ERROR and the user typed lower case,
  // and the answer must not depend on which they chose.
  check('the search is case-insensitive', (await find('ERROR')) === first,
    el('find-status').textContent);

  const missing = await find('no-such-token-anywhere');
  metrics.find.missing = missing;
  check('a term with no hits reports 0/0', missing === '0/0', missing);
  check('a term with no hits drops the selection it had', selection() === '',
    JSON.stringify(selection()));

  const one = await find('ready');
  metrics.find.one = one;
  check('a single-hit term reports 1/1', one.indexOf('1/1') === 0, one);

  // A line arriving while the bar is open has to re-count, or the count goes
  // stale the moment the device says anything. The data is pushed through the
  // app's own queue rather than written straight to xterm, because that queue is
  // what schedules the recount -- and its flush is driven by a frame, which a
  // window that is never shown has almost none of. Driving the entry point the
  // frame would leaves the re-count itself under test.
  enqueueTerminalData('__probe__', 'ready\\r\\n');
  flushTerminalDataQueue();
  await wait(700);
  const recounted = el('find-status').textContent;
  metrics.find.recounted = recounted;
  check('a line arriving while the bar is open re-counts the matches',
    recounted.indexOf('1/2') === 0, recounted);

  press(findInput, 'Escape', 27, {});
  await wait(150);
  check('Escape closes the find bar', !shown('find-bar'));
  check('Escape hands focus back to the terminal', document.activeElement === textarea, focused());
  check('closing the bar drops the highlight', selection() === '', JSON.stringify(selection()));

  await find('error');
  el('find-close').click();
  await wait(120);
  check('the close button closes the bar and drops the highlight',
    !shown('find-bar') && selection() === '', focused() + ' ' + JSON.stringify(selection()));

  // --- the parts that were already working still work ------------------------
  const sizeBefore = term.options.fontSize;
  at = mark();
  press(textarea, '=', 187, ctrl);
  await wait(150);
  check('Ctrl+= still zooms, and sends nothing',
    term.options.fontSize === sizeBefore + 1 && bytesSince(at).length === 0,
    sizeBefore + ' -> ' + term.options.fontSize);
  applyTerminalZoomAction('reset');
  await wait(120);

  // --- putting it back ------------------------------------------------------
  if (entry.slot && entry.slot.parentNode) { entry.slot.parentNode.removeChild(entry.slot); }
  terminalMap.delete('__probe__');
  state.sessionId = '';
  sendRawData = originalSendRawData;

  metrics.checks = checks.length;
  metrics.bytesOnWire = sent.length;
  return { checks: checks, fail: fail, metrics: metrics };
})()`;

app.whenReady().then(async () => {
  const menu = checkApplicationMenu();

  const win = new BrowserWindow({
    width: 1560,
    height: 980,
    show: false,
    webPreferences: {
      // Verbatim from main.js: with contextIsolation off the preload's
      // contextBridge call silently no-ops and the renderer falls back to a
      // default API port.
      preload: path.join(__dirname, '..', 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      backgroundThrottling: false,
      // Its own partition on purpose: the default one is shared with earlier
      // runs and remembers a zoom factor, which silently rescales every box.
      partition: 'probex-terminal-shortcuts',
    },
  });

  const result = { checks: [], fail: ['probe never ran'], metrics: {} };
  try {
    win.webContents.setZoomFactor(1);
    await win.loadURL(`file://${path.join(__dirname, '..', 'index.html')}`);
    const raw = await win.webContents.executeJavaScript(PROBE, true);
    result.checks = raw.checks;
    result.fail = raw.fail;
    result.metrics = raw.metrics;
  } catch (error) {
    result.fail = ['probe threw: ' + (error && error.message ? error.message : String(error))];
  }

  result.checks.push('the installed menu binds no key the terminal needs');
  for (const name of menu.fail) { result.fail.push(name); }
  result.metrics.menuAccelerators = menu.accelerators;

  const total = result.checks.length;
  const passed = total - result.fail.length;
  const report = {
    total: total,
    passed: passed,
    fail: result.fail,
    metrics: result.metrics,
    checkedAt: new Date().toISOString(),
  };
  fs.writeFileSync(outPath, JSON.stringify(report, null, 2));
  console.log(`${passed}/${total} checks passed`);
  for (const name of result.fail) { console.log('  FAIL ' + name); }
  console.log('menu: ' + JSON.stringify(report.metrics.menuAccelerators));
  console.log('app: ' + JSON.stringify(report.metrics.appRows));
  console.log('plain: ' + JSON.stringify(report.metrics.plainRows));
  console.log('find: ' + JSON.stringify(report.metrics.find));
  if (!win.isDestroyed()) { win.destroy(); }
  app.exit(result.fail.length ? 1 : 0);
});

// Renders the real desktop UI in Electron and checks the terminal text zoom.
//
// The unit tests can pin the key mapping and the clamp, but they cannot see
// whether the shortcut actually reaches the terminal, whether the settings card
// lays out, or whether a font change refits the grid instead of leaving the log
// reflowed. Those are the claims worth measuring, so they are measured here.
//
//   DISPLAY=:0 ELECTRON_RUN_AS_NODE= ./node_modules/electron/dist/electron \
//     --no-sandbox --disable-gpu scripts/verify-terminal-font-zoom.cjs
//
// Output path comes from ZOOM_OUT (never argv: electron eats its own flags ahead
// of the script path).

const { app, BrowserWindow } = require('electron');
const fs = require('fs');
const path = require('path');

const outPath = process.env.ZOOM_OUT || '/tmp/terminal-font-zoom.json';
app.on('window-all-closed', () => {});

// No backticks and no dollar-brace anywhere below: this whole probe is one
// template literal, and either one ends it early. The leftover then parses as
// code and the error names a variable that appears nowhere in the file.
const PROBE = `(async () => {
  const checks = [];
  const fail = [];
  const check = (name, ok, detail) => {
    checks.push(name);
    if (!ok) { fail.push(name + (detail === undefined ? '' : ' [' + detail + ']')); }
  };
  const wait = (ms) => new Promise((r) => setTimeout(r, ms));

  const deadline = Date.now() + 20000;
  while (Date.now() < deadline) {
    if (typeof state !== 'undefined' && state.xtermReady) { break; }
    await wait(50);
  }
  if (typeof state === 'undefined' || !state.xtermReady) {
    return { checks: ['renderer booted'], fail: ['renderer never reached xtermReady'], metrics: {} };
  }

  // The app boots onto the Home start view now, so the startup terminal sits
  // hidden until something selects it — and a hidden terminal reports neither
  // columns nor row heights. Move to it the way the rail does before measuring.
  if (typeof setActiveTab === 'function' && state.activeTab !== 'terminal') {
    setActiveTab('terminal');
    await wait(250);
  }

  const input = document.getElementById('setting-terminal-font-size');
  const minus = document.getElementById('terminal-font-minus');
  const plus = document.getElementById('terminal-font-plus');

  check('font size input exists', !!input);
  check('A- button exists', !!minus);
  check('A+ button exists', !!plus);

  const card = input ? input.closest('.settings-card') : null;
  check('input sits in a settings card', !!card);
  if (card) {
    const title = card.querySelector('.settings-card-title');
    check('card is titled Terminal Display', !!title && title.textContent.trim() === 'Terminal Display',
      title ? title.textContent.trim() : 'no title');
    const head = card.querySelector('.settings-card-head-actions');
    check('A- and A+ share the card head row', !!head && head.contains(minus) && head.contains(plus));
  }
  if (input) {
    check('input bounds match the clamp', input.min === '8' && input.max === '32', input.min + '..' + input.max);
    check('input ships the default 12', input.value === '12', input.value);
  }

  // The card has to be reachable, not merely present: a setting nobody can open
  // is the same as no setting.
  openSettingsModal();
  await wait(150);
  const modal = document.getElementById('settings-modal');
  const box = card ? card.getBoundingClientRect() : null;
  check('settings modal opens with the card laid out',
    !!modal && !modal.classList.contains('hidden') && !!box && box.width > 0 && box.height > 0,
    box ? Math.round(box.width) + 'x' + Math.round(box.height) : 'no box');
  closeSettingsModal();
  await wait(150);

  const term = xterm;
  check('the startup terminal exists', !!term);
  const metrics = {};

  const sendKey = (key, extra) => {
    document.dispatchEvent(new KeyboardEvent('keydown',
      Object.assign({ key: key, bubbles: true, cancelable: true }, extra || {})));
  };
  const ctrl = { ctrlKey: true };
  const size = () => (term ? term.options.fontSize : -1);
  const rowHeight = () => {
    const rows = document.querySelector('.xterm-rows');
    if (!rows || !rows.children.length) { return 0; }
    return Math.round(rows.children[0].getBoundingClientRect().height * 100) / 100;
  };

  // Start from the documented default so the steps below are absolute.
  applyTerminalZoomAction('reset');
  await wait(120);
  metrics.defaultSize = size();
  metrics.defaultCols = term ? term.cols : 0;
  metrics.defaultRowHeight = rowHeight();
  check('reset lands on 12', size() === 12, String(size()));
  check('reset mirrors into the input', !!input && input.value === '12', input ? input.value : 'no input');

  sendKey('=', ctrl);
  await wait(150);
  metrics.afterCtrlPlus = size();
  metrics.afterCtrlPlusCols = term ? term.cols : 0;
  metrics.afterCtrlPlusRowHeight = rowHeight();
  check('Ctrl+= grows the terminal font', size() === 13, String(size()));
  check('Ctrl+= mirrors into the input', !!input && input.value === '13', input ? input.value : 'no input');
  check('the grid was refit to the bigger cell, not left reflowed',
    metrics.afterCtrlPlusCols < metrics.defaultCols,
    metrics.defaultCols + ' -> ' + metrics.afterCtrlPlusCols + ' cols');
  check('the row height grew with the font',
    metrics.afterCtrlPlusRowHeight > metrics.defaultRowHeight,
    metrics.defaultRowHeight + ' -> ' + metrics.afterCtrlPlusRowHeight);

  sendKey('+', { ctrlKey: true, shiftKey: true });
  await wait(120);
  check('Ctrl+Shift+= (the + spelling) also zooms in', size() === 14, String(size()));

  sendKey('-', ctrl);
  await wait(120);
  check('Ctrl+- shrinks the font', size() === 13, String(size()));

  sendKey('_', { ctrlKey: true, shiftKey: true });
  await wait(120);
  check('Ctrl+Shift+- (the _ spelling) also zooms out', size() === 12, String(size()));

  sendKey('0', ctrl);
  await wait(120);
  check('Ctrl+0 restores the default', size() === 12, String(size()));

  // The same shortcut with focus inside the terminal. xterm translates
  // Ctrl+<key> into a control byte and hands it to onData, so this is where a
  // zoom that lived only in the document handler would put a stray byte on the
  // wire as well -- and where a key hook that applied the zoom itself would step
  // the size twice, once in each handler.
  const entry = createSessionTerminal('__probe__', 'FAKE');
  check('a session terminal was created for the key test', !!entry);
  if (entry) {
    const savedSession = state.sessionId;
    state.sessionId = '__probe__';
    const sent = [];
    const originalSend = sendRawData;
    sendRawData = (...args) => { sent.push(args[0]); };
    const textarea = entry.slot.querySelector('.xterm-helper-textarea');
    check('the terminal exposes a helper textarea', !!textarea);

    const press = (key, keyCode, extra) => {
      const ev = new KeyboardEvent('keydown', Object.assign(
        { key: key, bubbles: true, cancelable: true }, extra || {}));
      // xterm reads keyCode for its translation table, and a constructed event
      // reports 0 -- which would read as "dropped" for the wrong reason.
      Object.defineProperty(ev, 'keyCode', { get: () => keyCode });
      Object.defineProperty(ev, 'which', { get: () => keyCode });
      textarea.dispatchEvent(ev);
    };

    press('=', 187, ctrl);
    await wait(150);
    metrics.zoomFocusedInTerminal = size();
    check('Ctrl+= focused in the terminal zooms exactly one step', size() === 13, String(size()));
    check('Ctrl+= focused in the terminal puts no byte on the wire', sent.length === 0,
      sent.length + ' bytes');

    press('-', 189, ctrl);
    await wait(150);
    check('Ctrl+- focused in the terminal zooms back down', size() === 12, String(size()));
    check('Ctrl+- focused in the terminal puts no byte on the wire', sent.length === 0,
      sent.length + ' bytes');

    // The control. Without it the two checks above would also pass on a hook
    // that swallowed every key.
    press('a', 65, {});
    await wait(150);
    check('a plain key still reaches the device', sent.length === 1, sent.length + ' bytes');

    sendRawData = originalSend;
    state.sessionId = savedSession;
    if (entry.slot.parentNode) { entry.slot.parentNode.removeChild(entry.slot); }
    terminalMap.delete('__probe__');
  }

  // Bare = and - are device keystrokes. If the shortcut were matching on the key
  // alone it would swallow them and an AT command would arrive with the
  // punctuation missing.
  sendKey('=', {});
  sendKey('-', {});
  await wait(120);
  check('bare = and - do not zoom', size() === 12, String(size()));

  // The clamping the input and the ceiling have to agree on.
  if (input) {
    input.value = '500';
    input.dispatchEvent(new Event('change', { bubbles: true }));
    await wait(120);
    check('a typed 500 clamps to 32 and is written back', size() === 32 && input.value === '32',
      size() + ' / input ' + input.value);
    input.value = '2';
    input.dispatchEvent(new Event('change', { bubbles: true }));
    await wait(120);
    check('a typed 2 clamps to 8 and is written back', size() === 8 && input.value === '8',
      size() + ' / input ' + input.value);
  }

  // Holding the shortcut at the ceiling must not keep stepping past it.
  for (let i = 0; i < 6; i += 1) { sendKey('-', ctrl); }
  await wait(150);
  check('repeated Ctrl+- stops at 8', size() === 8, String(size()));

  // The A- / A+ buttons drive the same action as the keys.
  if (minus && plus) {
    plus.click();
    await wait(120);
    check('A+ steps the size up', size() === 9, String(size()));
    minus.click();
    await wait(120);
    check('A- steps the size back down', size() === 8, String(size()));
  }

  // ... and the profile's own restore path, which is what a reload relies on.
  applyAppSettings(Object.assign({}, state.profile.settings, { fontSize: 18 }));
  await wait(150);
  check('a profile fontSize is restored to the terminal', size() === 18, String(size()));
  check('a restored fontSize is mirrored into the input', !!input && input.value === '18',
    input ? input.value : 'no input');

  // The gutter can only line up with the terminal it numbers, and connecting to
  // a port hands the panel to that port's own terminal -- every session gets one
  // in the same host, and the terminal the panel booted with stays first in the
  // DOM while a session's is on screen. So the check above ("the row height grew
  // with the font", measured off the document's first .xterm-rows, which is that
  // hidden element) passed while the gutter in a connected app kept the previous
  // font's row height and drifted a full row every row down, in both directions.
  // Measure the numbers against the rows they claim to number.
  const session = createSessionTerminal('__align__', 'FAKE');
  check('a session terminal was created for the alignment test', !!session);
  if (session) {
    activateSessionTerminal('__align__');
    await wait(250);

    // The gutter repaints from a rAF, and this window is never shown: the
    // renderer stops being serviced, so no frame arrives to run it (measured --
    // a rAF chain ticks once in 900ms here, against ~60/s shown). So the check
    // drives the entry point the frame would, which keeps the measurement
    // itself -- what the panel hands the gutter -- under test without depending
    // on a display. That a font change *schedules* that repaint is fitAllTerminals'
    // job and is visible in the source; what broke was the number it measured.
    const repaint = () => { renderLiveLineNumbers(); };

    const alignment = () => {
      const active = activeTerminalForJump();
      const rowsEl = active && active.element ? active.element.querySelector('.xterm-rows') : null;
      const cells = document.getElementById('xterm-line-numbers').children;
      const rows = rowsEl ? rowsEl.children : [];
      let drift = 0;
      const n = Math.min(cells.length, rows.length);
      for (let i = 0; i < n; i += 1) {
        const d = cells[i].getBoundingClientRect().top - rows[i].getBoundingClientRect().top;
        if (Math.abs(d) > Math.abs(drift)) { drift = d; }
      }
      const height = (el) => (el ? Math.round(el.getBoundingClientRect().height * 100) / 100 : -1);
      return {
        numbers: cells.length,
        rows: rows.length,
        drift: Math.round(drift * 100) / 100,
        rowH: height(rows[0]),
        gutterH: height(cells[0]),
      };
    };

    applyTerminalZoomAction('reset');
    await wait(200);
    repaint();
    const base = alignment();
    check('a session terminal is numbered row for row',
      base.numbers === base.rows && base.rows > 0,
      base.numbers + ' numbers for ' + base.rows + ' rows');

    const steps = ['=', '=', '=', '-', '-', '-'];
    const samples = [];
    for (const key of steps) {
      sendKey(key, ctrl);
      await wait(150);
      repaint();
      samples.push(alignment());
    }

    samples.forEach((sample, index) => {
      check('after Ctrl+' + steps[index] + ' the session numbers stay on their rows',
        sample.numbers === sample.rows && sample.drift === 0
          && Math.abs(sample.gutterH - sample.rowH) < 0.01,
        'numbers ' + sample.numbers + '/' + sample.rows
          + ', gutter ' + sample.gutterH + 'px vs row ' + sample.rowH + 'px'
          + ', drift ' + sample.drift);
    });

    // Without this the six checks above would also pass on a gutter frozen at
    // the size the test started from.
    const heights = new Set(samples.map((sample) => sample.rowH));
    check('the zoom moved the session rows under the numbers', heights.size >= 3,
      Array.from(heights).join(' / '));

    activateSessionTerminal('');
    await wait(250);
    if (session.slot && session.slot.parentNode) { session.slot.parentNode.removeChild(session.slot); }
    terminalMap.delete('__align__');
    applyTerminalZoomAction('reset');
    await wait(200);
  }

  // The key hook is xterm's public API, so a guard that quietly failed to find
  // it would make every check above pass while the terminal sent control bytes
  // to the modem. Assert it is the real thing, not a no-op registration.
  check('the bundled xterm exposes attachCustomKeyEventHandler',
    !!term && typeof term.attachCustomKeyEventHandler === 'function',
    term ? typeof term.attachCustomKeyEventHandler : 'no terminal');

  metrics.finalSize = size();
  metrics.innerWidth = window.innerWidth;
  metrics.innerHeight = window.innerHeight;
  metrics.devicePixelRatio = window.devicePixelRatio;

  return { checks: checks, fail: fail, metrics: metrics };
})()`;

app.whenReady().then(async () => {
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
      partition: 'probex-terminal-font-zoom',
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
  console.log('metrics: ' + JSON.stringify(report.metrics));
  if (!win.isDestroyed()) { win.destroy(); }
  app.exit(result.fail.length ? 1 : 0);
});

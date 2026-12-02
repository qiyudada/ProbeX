// Renders the real desktop UI in Electron and drives the quick-navigation
// start view the app opens on.
//
// The unit tests pin the home view as markup and state, but neither is the
// claim. The claims are that boot actually lands on the view rather than on a
// bare terminal, that the view is *visible* (a panel can be is-active and
// still measure zero if its display rule is missing), that its navigation
// rows reach the modes they name through the same handlers the rail uses,
// that its recent list repaints from state, and that its doors -- new
// session, assistant, shortcuts -- open what they label.
//
//   DISPLAY=:0 ELECTRON_RUN_AS_NODE= ./node_modules/electron/dist/electron \
//     --no-sandbox --disable-gpu scripts/verify-home.cjs
//
// Output path comes from HOME_OUT (never argv: electron eats its own flags
// ahead of the script path).

const { app, BrowserWindow } = require('electron');
const fs = require('fs');
const path = require('path');

const outPath = process.env.HOME_OUT || '/tmp/probex-home.json';
app.on('window-all-closed', () => {});

const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

// No backticks and no dollar-brace anywhere below: this whole probe is one
// template literal, and either one ends it early.
const PROBE = `(async () => {
  const checks = [];
  const fail = [];
  const metrics = {};
  const check = (name, ok, detail) => {
    checks.push(name);
    if (!ok) { fail.push(name + (detail === undefined ? '' : ' [' + detail + ']')); }
  };
  const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
  const el = (id) => document.getElementById(id);
  const shown = (node) => !!node && node.getBoundingClientRect().height > 0;
  const panel = (name) => document.querySelector('.panel[data-panel="' + name + '"]');
  const rail = (action) => document.querySelector('.rail-btn[data-rail-action="' + action + '"]');
  const lit = () => Array.from(document.querySelectorAll('.rail-btn.is-active'))
    .map((node) => node.getAttribute('data-rail-action'));

  const deadline = Date.now() + 20000;
  while (Date.now() < deadline) {
    if (typeof state !== 'undefined' && state.xtermReady) { break; }
    await wait(50);
  }
  if (typeof state === 'undefined' || !state.xtermReady) {
    return { checks: ['renderer booted'], fail: ['renderer never reached xtermReady'], metrics: {} };
  }
  // Boot's refreshes run after xtermReady; give the home repaint a beat.
  await wait(400);

  // --- boot lands on the view, visibly -------------------------------------
  check('boot leaves the workspace on the home tab',
    document.querySelector('.workspace').dataset.activeTab === 'home',
    document.querySelector('.workspace').dataset.activeTab);
  check('the home panel is the one on screen',
    shown(panel('home')) && !shown(panel('terminal')),
    'home ' + (panel('home') || {}).className + ' / terminal ' + (panel('terminal') || {}).className);
  check('the home panel actually measures a page, not a sliver',
    panel('home').getBoundingClientRect().height > 300,
    Math.round(panel('home').getBoundingClientRect().height));
  check('the rail lights Home and only Home', lit().join(',') === 'home', lit().join(','));
  check('the header box says Home',
    shown(document.querySelector('.header-context-group[data-context="home"]'))
      && !shown(document.querySelector('.header-context-group[data-context="terminal"]')));
  check('the session drawer stays shut on boot',
    el('session-drawer').classList.contains('hidden'));

  // --- the brand row and the cards -----------------------------------------
  check('the version line comes from the bridge, not the markup',
    el('home-version').textContent === 'v9.9.9', el('home-version').textContent);
  check('the ports card states a count',
    /ports? detected/.test(el('home-ports-status').textContent),
    el('home-ports-status').textContent);
  check('with no local model the assistant card names the bundled agent',
    el('home-assistant-status').textContent.indexOf('Bundled agent') === 0,
    el('home-assistant-status').textContent);

  // --- navigation rows reach their modes ------------------------------------
  const rows = Array.from(el('home-nav-list').querySelectorAll('[data-home-nav]'));
  metrics.navRows = rows.map((row) => row.getAttribute('data-home-nav'));
  check('the navigation list covers every workspace',
    ['terminal', 'explorer', 'analysis', 'iperf', 'sms-pdu', 'file-xfer', 'editor', 'usb-tree']
      .every((mode) => metrics.navRows.indexOf(mode) >= 0),
    metrics.navRows.join(','));

  rows.find((row) => row.getAttribute('data-home-nav') === 'iperf').click();
  await wait(120);
  check('a navigation row switches the workspace',
    state.activeTab === 'iperf' && shown(panel('iperf')) && !shown(panel('home')),
    state.activeTab);
  check('the mode switch moves the rail light', lit().join(',') === 'iperf', lit().join(','));

  rail('home').click();
  await wait(120);
  check('the rail Home button returns to the start view',
    state.activeTab === 'home' && shown(panel('home')) && lit().join(',') === 'home',
    state.activeTab + ' / ' + lit().join(','));

  // The terminal boots hidden behind the start view, so leaving home is the
  // first moment its viewport has a box: a fit that never re-ran would show an
  // empty or zero-sized terminal exactly once, on the first switch.
  rows.find((row) => row.getAttribute('data-home-nav') === 'terminal').click();
  await wait(200);
  const termBox = el('xterm-host').getBoundingClientRect();
  metrics.terminalAfterHome = { w: Math.round(termBox.width), h: Math.round(termBox.height) };
  check('leaving home lays the terminal out at full size',
    shown(panel('terminal')) && termBox.height > 200 && termBox.width > 200,
    Math.round(termBox.width) + 'x' + Math.round(termBox.height));
  rail('home').click();
  await wait(120);

  // Analysis is a dock, not a mode: its row opens the panel over the view.
  rows.find((row) => row.getAttribute('data-home-nav') === 'analysis').click();
  await wait(200);
  check('the Analysis row opens the dock and keeps the start view',
    state.analysisDock.open === true && state.activeTab === 'home' && shown(panel('home')));
  toggleAnalysisDock();
  await wait(120);

  // --- the recent list repaints from state ----------------------------------
  check('with no history the sessions panel says so',
    !!el('home-recent-list').querySelector('.home-empty'),
    el('home-recent-list').textContent.slice(0, 60));
  state.recentSessions = [
    { type: 'serial', port: '/dev/ttyUSB0', baudrate: 115200, lastSessionId: 'old1' },
    { type: 'ssh', host: '192.168.1.7', sshPort: 22, username: 'root', lastSessionId: 'old2' },
  ];
  state.sessionsCache = [];
  renderHomeView();
  await wait(60);
  const recentRows = Array.from(el('home-recent-list').querySelectorAll('[data-recent-key]'));
  metrics.recentRows = recentRows.map((row) => row.textContent);
  check('recents render one row per entry, named like the drawer names them',
    recentRows.length === 2
      && recentRows[0].textContent.indexOf('/dev/ttyUSB0') >= 0
      && recentRows[1].textContent.indexOf('ssh://root@192.168.1.7:22') >= 0,
    metrics.recentRows.join(' | '));
  check('the sessions panel head counts the recents',
    el('home-recent-note').textContent.indexOf('2') >= 0,
    el('home-recent-note').textContent);
  // A session already connected must not be offered as a "resume" row: the
  // row would reconnect what is live and drop the log being read.
  state.sessionsCache = [{ sessionId: 'old1' }];
  renderHomeView();
  await wait(60);
  check('an active session is left out of the resume list',
    el('home-recent-list').querySelectorAll('[data-recent-key]').length === 1,
    el('home-recent-list').querySelectorAll('[data-recent-key]').length);
  state.recentSessions = [];
  state.sessionsCache = [];
  renderHomeView();

  // --- the doors ------------------------------------------------------------
  el('home-new-session').click();
  await wait(120);
  check('the New session card opens the connection dialog',
    !el('new-session-modal').classList.contains('hidden'));
  el('ns-close') ? el('ns-close').click() : document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
  await wait(120);
  check('the dialog closes again', el('new-session-modal').classList.contains('hidden'));

  el('home-shortcuts-link').click();
  await wait(120);
  check('the footer shortcuts link opens the shortcut reference',
    !el('shortcuts-modal').classList.contains('hidden'));
  el('shortcuts-modal-close').click();
  await wait(120);

  el('home-about-link').click();
  await wait(120);
  check('the footer about link opens About probeX',
    !el('about-modal').classList.contains('hidden'));
  el('about-modal-close').click();
  await wait(120);

  // The assistant card opens the panel rather than a modal: the shell's class
  // is the panel's visibility.
  state.aiPanelCollapsed = true;
  document.querySelector('.app-shell').classList.add('ai-panel-collapsed');
  el('home-assistant-card').click();
  await wait(120);
  check('the assistant card opens the assistant panel',
    state.aiPanelCollapsed === false
      && !document.querySelector('.app-shell').classList.contains('ai-panel-collapsed'));

  // The Agent CLI card is a mode switch, not a panel toggle: the workspace's
  // data-active-tab is the mode's own state, so reading it proves the card
  // landed on the embedded terminal rather than simply closing the dialog.
  el('home-agent-term-card').click();
  await wait(120);
  check('the agent CLI card switches the workspace to the embedded terminal',
    state.activeTab === 'agent-terminal'
      && document.querySelector('.workspace').getAttribute('data-active-tab') === 'agent-terminal',
    state.activeTab);
  setActiveTab('home');
  await wait(120);

  // --- layout sanity ---------------------------------------------------------
  const stage = document.querySelector('.home-stage').getBoundingClientRect();
  const cards = document.querySelector('.home-cards').getBoundingClientRect();
  metrics.stage = { w: Math.round(stage.width), h: Math.round(stage.height) };
  metrics.cards = { w: Math.round(cards.width), h: Math.round(cards.height) };
  check('the stage is a centred column inside the workspace',
    stage.width > 500 && stage.width <= window.innerWidth,
    Math.round(stage.width) + ' of ' + window.innerWidth);
  // Four cards: New session, Assistant, Agent CLI, Serial ports. The check is
  // about height, so it states the rule -- one row -- rather than a count.
  check('the cards sit in one row at this width',
    cards.height < 200, Math.round(cards.height));

  return { checks, fail, metrics };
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
      // Own partition: the default one is shared with earlier runs and
      // remembers a zoom factor, which silently rescales every measured box.
      partition: 'probex-home',
      additionalArguments: [
        // Port 1 on purpose: the probe asserts the view's empty states, and a
        // live API would fill recents and ports underneath them.
        '--probex-api-port=1',
        '--probex-api-token=',
        '--probex-custom-titlebar=1',
        '--probex-app-version=9.9.9',
      ],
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
  fs.writeFileSync(outPath, JSON.stringify({
    total,
    passed,
    fail: result.fail,
    metrics: result.metrics,
    checkedAt: new Date().toISOString(),
  }, null, 2));
  console.log(`${passed}/${total} checks passed`);
  for (const name of result.fail) { console.log('  FAIL ' + name); }
  console.log('metrics: ' + JSON.stringify(result.metrics));
  if (!win.isDestroyed()) { win.destroy(); }
  app.exit(result.fail.length ? 1 : 0);
});

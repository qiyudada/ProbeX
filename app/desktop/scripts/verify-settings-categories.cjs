// Renders the real desktop UI in Electron and checks the categorized settings
// page: the sidebar sections switch the pane, group headers fold, and the
// header search filters rows across every section at once.
//
// The unit tests can pin which ids get listeners, but they cannot see whether
// a section nobody can switch to is effectively missing, whether a folded
// group hides its rows, or whether a search match hides behind the nav. Those
// are the claims worth measuring, so they are measured here.
//
//   DISPLAY=:0 ELECTRON_RUN_AS_NODE= ./node_modules/electron/dist/electron \
//     --no-sandbox --disable-gpu scripts/verify-settings-categories.cjs
//
// Output path comes from SETTINGS_CAT_OUT (never argv: electron eats its own
// flags ahead of the script path).

const { app, BrowserWindow } = require('electron');
const fs = require('fs');
const path = require('path');

const outPath = process.env.SETTINGS_CAT_OUT || '/tmp/settings-categories.json';
app.on('window-all-closed', () => {});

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
  const wait = (ms) => new Promise((r) => setTimeout(r, ms));
  const shown = (el) => !!el && el.getBoundingClientRect().height > 0;

  const deadline = Date.now() + 20000;
  while (Date.now() < deadline) {
    if (typeof state !== 'undefined' && state.xtermReady) { break; }
    await wait(50);
  }
  if (typeof state === 'undefined' || !state.xtermReady) {
    return { checks: ['renderer booted'], fail: ['renderer never reached xtermReady'], metrics: {} };
  }

  const modal = document.getElementById('settings-modal');
  const nav = document.getElementById('settings-nav');
  const content = document.getElementById('settings-content');
  const search = document.getElementById('settings-search-input');
  const emptyNote = document.getElementById('settings-empty-note');
  const navItems = () => Array.from(nav.querySelectorAll('.settings-nav-item'));
  const sections = () => Array.from(content.querySelectorAll('.settings-section'));
  const sectionOf = (id) => content.querySelector('.settings-section[data-settings-section="' + id + '"]');

  check('the dialog ships a section nav and a content pane', !!nav && !!content && !!search);
  check('every nav item has a section, and every section a nav item',
    navItems().length > 0 && navItems().length === sections().length
    && navItems().every((item) => sectionOf(item.dataset.settingsSection)),
    navItems().length + ' nav items / ' + sections().length + ' sections');
  check('every section holds at least one group',
    sections().every((section) => section.querySelector('.settings-group')),
    sections().map((s) => s.querySelectorAll('.settings-group').length).join(','));

  openSettingsModal();
  await wait(150);
  check('the modal opens on the dialog', !!modal && !modal.classList.contains('hidden'));
  check('opening the modal lands on the search field',
    document.activeElement === search,
    document.activeElement ? (document.activeElement.id || document.activeElement.tagName) : 'none');

  const activeItem = () => navItems().find((item) => item.classList.contains('is-active'));
  const defaultSection = activeItem() ? activeItem().dataset.settingsSection : '';
  check('exactly one section starts active, and it is the one on screen',
    navItems().filter((item) => item.classList.contains('is-active')).length === 1
    && shown(sectionOf(defaultSection)),
    defaultSection || 'none');
  check('the other sections start off screen',
    sections().filter((s) => s.dataset.settingsSection !== defaultSection).every((s) => !shown(s)),
    sections().filter(shown).length + ' shown');

  // --- nav switching ---------------------------------------------------------
  const target = navItems().find((item) => item.dataset.settingsSection !== defaultSection);
  target.click();
  await wait(80);
  metrics.switchedTo = target.dataset.settingsSection;
  check('clicking a nav item moves the pane to that section',
    activeItem() === target && shown(sectionOf(target.dataset.settingsSection)),
    activeItem() ? activeItem().dataset.settingsSection : 'none');
  check('the section left behind goes off screen', !shown(sectionOf(defaultSection)));

  // --- group folding ---------------------------------------------------------
  const group = sectionOf(target.dataset.settingsSection).querySelector('.settings-group');
  const head = group.querySelector('.settings-group-head');
  const body = group.querySelector('.settings-group-body');
  check('groups start unfolded', shown(body) && head.getAttribute('aria-expanded') === 'true');
  head.click();
  await wait(80);
  check('clicking a group header folds it, body and all',
    !shown(body) && head.getAttribute('aria-expanded') === 'false'
    && group.classList.contains('is-collapsed'));
  head.click();
  await wait(80);
  check('clicking again unfolds it', shown(body) && head.getAttribute('aria-expanded') === 'true');

  // --- search ----------------------------------------------------------------
  const query = (text) => {
    search.value = text;
    search.dispatchEvent(new Event('input', { bubbles: true }));
  };
  // "scrollback" lives in exactly one row, in a section the nav left behind:
  // a search that only filtered the active section would report no match.
  query('scrollback');
  await wait(80);
  const bufferGroup = document.querySelector('[data-settings-group="terminal-buffer"]');
  const bufferRow = bufferGroup ? bufferGroup.querySelector('.settings-row') : null;
  const displayGroup = document.querySelector('[data-settings-group="terminal-display"]');
  check('a match pulls its whole section on screen across the nav',
    shown(sectionOf('terminal')) && shown(bufferRow),
    bufferRow ? 'row hidden' : 'no buffer row');
  check('rows without a match hide inside a matching group',
    !!displayGroup && !shown(displayGroup.querySelector('.settings-row')));
  check('groups and sections without a match hide entirely',
    !shown(sectionOf(target.dataset.settingsSection))
    && Array.from(content.querySelectorAll('.settings-group')).some((g) => g.classList.contains('hidden')),
    sections().filter(shown).length + ' sections shown');

  query('auto reply');
  await wait(80);
  const autoReplySetting = document.getElementById('setting-auto-reply-enabled');
  const autoReplySidebar = document.getElementById('auto-reply-enabled');
  check('Auto Reply is searchable and visible in Terminal settings',
    shown(sectionOf('terminal')) && shown(autoReplySetting)
    && autoReplySetting.closest('[data-settings-group="auto-reply"]'));
  check('settings and sidebar display the same global Auto Reply switch',
    !!autoReplySetting && !!autoReplySidebar
    && autoReplySetting.checked === autoReplySidebar.checked
    && autoReplySetting.checked === state.autoReply.enabled);

  query('zzz-no-such-setting');
  await wait(80);
  check('a query nothing matches says so instead of showing an empty pane',
    shown(emptyNote) && sections().every((s) => !shown(s)),
    emptyNote ? emptyNote.textContent : 'no note');

  search.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));
  await wait(80);
  check('Escape inside a populated search only clears the search',
    search.value === '' && !modal.classList.contains('hidden')
    && shown(sectionOf(target.dataset.settingsSection)),
    'value=' + search.value + ' hidden=' + modal.classList.contains('hidden'));

  search.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));
  await wait(80);
  check('Escape on an empty search closes the dialog', modal.classList.contains('hidden'));

  const realRequest = requestJson;
  const realSend = sendRawData;
  const previousSettings = readAppSettings();
  const previousSession = state.sessionId;
  const savedProfiles = [];
  const sent = [];
  // Keep the probe's example credentials out of the user's profile and devices.
  requestJson = async (url, options) => {
    if (url === '/api/profile' && options && options.method === 'POST') {
      savedProfiles.push(structuredClone(options.body));
      return options.body;
    }
    return realRequest(url, options);
  };
  sendRawData = async (text, sessionId) => { sent.push({ text, sessionId }); };
  try {
    applyAppSettings({ autoReplyEnabled: false, autoReplyRules: [] });
    document.getElementById('auto-reply-manage').click();
    await wait(80);
    const pattern = document.getElementById('auto-reply-pattern-input');
    const response = document.getElementById('auto-reply-response-input');
    const enter = document.getElementById('auto-reply-press-enter');
    const add = document.getElementById('auto-reply-add-btn');
    const list = document.getElementById('auto-reply-rule-list');
    const status = document.getElementById('setting-auto-reply-status');
    check('Manage Rules opens the settings editor in the Terminal section',
      !modal.classList.contains('hidden') && shown(pattern) && shown(response)
      && pattern.closest('.settings-section').dataset.settingsSection === 'terminal');
    autoReplySetting.click();
    check('global Auto Reply can be enabled before rules are configured',
      autoReplySetting.checked && autoReplySidebar.checked
      && status.textContent === 'On - waiting for rules');

    const addRule = (match, text) => {
      pattern.value = match;
      response.value = text;
      enter.checked = true;
      add.click();
    };
    addRule('login:', 'root');
    addRule('Password:', 'admin');
    addRule('Press ENTER', '');
    check('settings can add custom login, password, and Enter-only rules',
      list.querySelectorAll('.auto-reply-rule').length === 3
      && state.autoReply.rules[0].response === 'root\\\\n'
      && state.autoReply.rules[1].response === 'admin\\\\n'
      && state.autoReply.rules[2].response === '\\\\n',
      state.autoReply.rules.length);
    check('rules are synchronized with the sidebar and saved with the global switch',
      document.getElementById('auto-reply-sidebar-rules').querySelectorAll('.auto-reply-rule').length === 3
      && savedProfiles.length > 0
      && savedProfiles[savedProfiles.length - 1].settings.autoReplyEnabled
      && savedProfiles[savedProfiles.length - 1].settings.autoReplyRules.length === 3);
    check('the editor fits the settings content width',
      list.getBoundingClientRect().right <= content.getBoundingClientRect().right + 1
      && response.getBoundingClientRect().width > 100);

    state.sessionId = 'auto_reply_probe';
    autoReplyFeedRaw('Module log');
    autoReplyFeedRaw('in: ');
    autoReplyFeedRaw('\\r\\nroot\\r\\nPass');
    autoReplyFeedRaw('word: ');
    autoReplyFeedRaw('\\r\\nWelcome\\r\\nPress ENTER to continue');
    await wait(20);
    check('custom prompts send username + Enter, password + Enter, and Enter only',
      JSON.stringify(sent.map((entry) => entry.text)) === JSON.stringify(['root\\r', 'admin\\r', '\\r'])
      && sent.every((entry) => entry.sessionId === 'auto_reply_probe'));

    list.querySelectorAll('.auto-reply-rule-edit')[1].click();
    check('editing a rule loads its text and Enter option',
      pattern.value === 'Password:' && response.value === 'admin'
      && enter.checked && add.textContent === 'Save Rule');
    response.value = 'custom-password';
    add.click();
    check('saving an edit replaces the existing rule without duplicating it',
      state.autoReply.rules.length === 3
      && state.autoReply.rules[1].response === 'custom-password\\\\n');
    pattern.value = 'test:';
    response.value = '';
    enter.checked = false;
    add.click();
    check('an invalid empty response shows an error inside settings',
      shown(document.getElementById('auto-reply-editor-error'))
      && state.autoReply.rules.length === 3);
    list.querySelector('.auto-reply-rule-toggle').click();
    check('an individual rule can be disabled from settings',
      state.autoReply.rules[0].enabled === false);
    list.querySelector('.auto-reply-rule-remove').click();
    check('an individual rule can be removed from settings',
      state.autoReply.rules.length === 2);
    document.getElementById('auto-reply-clear').click();
    check('clearing rules preserves the enabled preference and reports waiting',
      state.autoReply.rules.length === 0 && autoReplySetting.checked
      && status.textContent === 'On - waiting for rules');
  } finally {
    state.sessionId = previousSession;
    applyAppSettings(previousSettings);
    requestJson = realRequest;
    sendRawData = realSend;
    closeSettingsModal();
  }

  metrics.sections = navItems().map((item) => item.dataset.settingsSection);
  metrics.groups = Array.from(content.querySelectorAll('.settings-group')).length;
  metrics.rows = Array.from(content.querySelectorAll('.settings-row')).length;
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
      partition: 'probex-settings-categories',
    },
  });

  const result = { checks: [], fail: ['probe never ran'], metrics: {} };
  try {
    win.webContents.setZoomFactor(1);
    await win.loadURL('file://' + path.join(__dirname, '..', 'index.html'));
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
  console.log(passed + '/' + total + ' checks passed');
  for (const name of result.fail) { console.log('  FAIL ' + name); }
  console.log('metrics: ' + JSON.stringify(report.metrics));
  if (!win.isDestroyed()) { win.destroy(); }
  app.exit(result.fail.length ? 1 : 0);
});

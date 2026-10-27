// Renders the real desktop UI in Electron and drives the title bar menus.
//
// The unit tests pin the menu model as data, but data is not the claim. The
// claims are that the File / Edit / View row actually opens on a click, that
// the popup lands under its trigger and inside the window, that a disabled
// entry stays disabled, that the keyboard can walk a menu, and that each entry
// reaches the thing it names without putting a stray byte on the serial wire --
// which is the whole reason these menus are drawn by the renderer instead of
// left to Electron's native accelerators.
//
//   DISPLAY=:0 ELECTRON_RUN_AS_NODE= ./node_modules/electron/dist/electron \
//     --no-sandbox --disable-gpu scripts/verify-app-menu.cjs
//
// Output path comes from APP_MENU_OUT (never argv: electron eats its own flags
// ahead of the script path).

const { app, BrowserWindow } = require('electron');
const fs = require('fs');
const path = require('path');

const outPath = process.env.APP_MENU_OUT || '/tmp/app-menu.json';
app.on('window-all-closed', () => {});

const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

// element.click() runs the handler without moving focus, so it cannot
// reproduce what a title-bar click does to the field being edited. Only these
// trusted events go through Chromium's focus/default-action path.
function clickAt(win, rect) {
  const x = Math.round(rect.x + rect.width / 2);
  const y = Math.round(rect.y + rect.height / 2);
  win.webContents.sendInputEvent({ type: 'mouseMove', x, y });
  win.webContents.sendInputEvent({ type: 'mouseDown', x, y, button: 'left', clickCount: 1 });
  win.webContents.sendInputEvent({ type: 'mouseUp', x, y, button: 'left', clickCount: 1 });
}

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

  const deadline = Date.now() + 20000;
  while (Date.now() < deadline) {
    if (typeof state !== 'undefined' && state.xtermReady) { break; }
    await wait(50);
  }
  if (typeof state === 'undefined' || !state.xtermReady) {
    return { checks: ['renderer booted'], fail: ['renderer never reached xtermReady'], metrics: {} };
  }

  const el = (id) => document.getElementById(id);
  const popup = () => el('app-menu-popup');
  const triggers = Array.from(document.querySelectorAll('[data-app-menu]'));
  const trigger = (name) => document.querySelector('[data-app-menu="' + name + '"]');
  const isOpen = () => !!popup() && !popup().classList.contains('hidden');
  const item = (index) => popup().querySelector('[data-app-menu-index="' + index + '"]');
  const labels = () => Array.from(popup().querySelectorAll('.app-menu-label'))
    .map((node) => node.textContent);
  // Separators carry no button, so a label's position in .app-menu-label is
  // not its data-app-menu-index. Resolve the button itself instead of using
  // one index space for the other.
  const command = (label) => Array.from(popup().querySelectorAll('[data-app-menu-index]'))
    .find((node) => node.querySelector('.app-menu-label').textContent === label) || null;
  const round = (n) => Math.round(n);

  check('the title bar has one trigger per menu', triggers.length === 6,
    triggers.map((t) => t.textContent).join(','));
  check('the title bar still has the window controls',
    !!document.querySelector('[data-window-action="close"]'));
  check('the popup starts hidden', !!popup() && !isOpen());

  // --- open / close ---------------------------------------------------------
  trigger('file').click();
  await wait(60);
  metrics.fileLabels = labels();
  check('clicking File opens the popup', isOpen());
  check('File lists the session commands',
    metrics.fileLabels.some((label) => label.indexOf('New Session') >= 0)
      && metrics.fileLabels.some((label) => label.indexOf('Quit') >= 0),
    metrics.fileLabels.join(' | '));
  check('the open trigger is marked expanded',
    trigger('file').getAttribute('aria-expanded') === 'true');

  const tb = trigger('file').getBoundingClientRect();
  const pb = popup().getBoundingClientRect();
  metrics.filePopup = { x: round(pb.x), y: round(pb.y), w: round(pb.width), h: round(pb.height) };
  metrics.fileTrigger = { x: round(tb.x), y: round(tb.y), w: round(tb.width), h: round(tb.height) };
  check('the popup hangs below the bar', pb.top >= tb.bottom - 1,
    'popup top ' + round(pb.top) + ' vs bar bottom ' + round(tb.bottom));
  check('the popup starts at its trigger', Math.abs(pb.left - tb.left) < 2,
    'popup left ' + round(pb.left) + ' vs trigger left ' + round(tb.left));
  check('the popup is inside the window',
    pb.left >= 0 && pb.right <= window.innerWidth + 0.5 && pb.bottom <= window.innerHeight,
    round(pb.left) + '..' + round(pb.right) + ' of ' + window.innerWidth);
  check('the popup is wide enough to read its labels', pb.width >= 200 && pb.height > 100,
    round(pb.width) + 'x' + round(pb.height));

  trigger('file').click();
  await wait(60);
  check('clicking the same trigger closes the popup', !isOpen());
  check('the trigger is marked collapsed again',
    trigger('file').getAttribute('aria-expanded') === 'false');

  // --- the rightmost menu stays in the window ------------------------------
  trigger('help').click();
  await wait(60);
  const hb = trigger('help').getBoundingClientRect();
  const hp = popup().getBoundingClientRect();
  metrics.helpPopup = { x: round(hp.x), y: round(hp.y), w: round(hp.width) };
  metrics.helpTriggerX = round(hb.x);
  check('Help opens too', isOpen() && labels().indexOf('About probeX') >= 0);
  check('the rightmost popup does not leave the window', hp.right <= window.innerWidth + 0.5,
    round(hp.right) + ' of ' + window.innerWidth);

  // Sliding across the bar switches menus, like a native menu bar.
  trigger('view').dispatchEvent(new MouseEvent('mouseenter', { bubbles: true }));
  await wait(60);
  check('hovering another trigger switches the open menu',
    isOpen() && popup().dataset.menu === 'view',
    popup().dataset.menu);

  document.body.click();
  await wait(60);
  check('a click elsewhere closes the popup', !isOpen());

  // --- the keyboard --------------------------------------------------------
  // The renderer's own handlers are driven with real events on the real nodes,
  // which is as far as a hidden window can go: a synthetic keydown cannot move
  // the window manager's focus, so "focus" here means document.activeElement.
  openAppMenu('edit', { focusFirst: true });
  await wait(60);
  const firstEnabled = popup().querySelector('[data-app-menu-index]:not(:disabled)');
  check('opening with focusFirst lands on the first enabled entry',
    document.activeElement === firstEnabled,
    document.activeElement ? document.activeElement.className : 'none');
  document.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true, cancelable: true }));
  await wait(30);
  const second = Array.from(popup().querySelectorAll('[data-app-menu-index]:not(:disabled)'))[1];
  check('ArrowDown walks to the next enabled entry', document.activeElement === second,
    document.activeElement ? document.activeElement.className : 'none');
  document.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowRight', bubbles: true, cancelable: true }));
  await wait(60);
  check('ArrowRight switches to the next menu', popup().dataset.menu === 'view', popup().dataset.menu);
  document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));
  await wait(60);
  check('Escape closes the menu', !isOpen());
  check('Escape returns focus to the trigger', document.activeElement === trigger('view'),
    document.activeElement ? document.activeElement.className : 'none');

  // --- commands reach what they name ---------------------------------------
  const sent = [];
  const originalSendRawData = sendRawData;
  sendRawData = function () { sent.push(Array.from(arguments)[0]); return Promise.resolve(); };

  // View -> Sidebar really collapses the column.
  const startCollapsed = state.sidebarCollapsed;
  trigger('view').click();
  await wait(60);
  const sidebarItem = command('Sidebar');
  check('View lists Sidebar', !!sidebarItem);
  sidebarItem.click();
  await wait(80);
  check('View > Sidebar toggles the column', state.sidebarCollapsed !== startCollapsed,
    String(startCollapsed) + ' -> ' + String(state.sidebarCollapsed));
  check('the checked state matches the column', (() => {
    openAppMenu('view');
    const again = command('Sidebar');
    const checked = !!again && !!again.querySelector('.app-menu-check svg');
    closeAppMenu();
    return checked === !state.sidebarCollapsed;
  })());

  // Navigate -> Settings opens the settings modal.
  openAppMenu('navigate');
  await wait(40);
  const settingsItem = command('Settings');
  check('Navigate lists Settings', !!settingsItem, labels().join(' | '));
  settingsItem.click();
  await wait(80);
  check('Navigate > Settings opens the modal',
    !el('settings-modal').classList.contains('hidden'));
  closeSettingsModal();
  await wait(40);

  // Help -> Keyboard Shortcuts and Help -> About.
  openAppMenu('help');
  await wait(40);
  command('Keyboard Shortcuts').click();
  await wait(80);
  const shortcutRows = document.querySelectorAll('#shortcuts-list .shortcut-row');
  check('Help > Keyboard Shortcuts opens a filled list', shortcutRows.length >= 15,
    shortcutRows.length + ' rows');
  check('the shortcut list shows the terminal spelling',
    document.getElementById('shortcuts-list').textContent.indexOf('Ctrl+Shift+F') >= 0);
  check('the shortcut list and the app agree on quit',
    document.getElementById('shortcuts-list').textContent.indexOf('Ctrl+Shift+Q') >= 0);
  document.getElementById('shortcuts-modal-close').click();
  await wait(60);
  check('the shortcuts dialog closes', el('shortcuts-modal').classList.contains('hidden'));

  openAppMenu('help');
  await wait(40);
  command('About probeX').click();
  await wait(80);
  metrics.aboutVersion = document.getElementById('about-version').textContent;
  check('Help > About opens', !el('about-modal').classList.contains('hidden'));
  check('About reads the version from the bridge, not a hardcoded string',
    metrics.aboutVersion === String(window.probexDesktop ? window.probexDesktop.appVersion : ''),
    metrics.aboutVersion + ' vs ' + String(window.probexDesktop && window.probexDesktop.appVersion));
  check('About names the platform', ['Linux', 'Windows', 'macOS']
    .indexOf(document.getElementById('about-platform').textContent) >= 0,
    document.getElementById('about-platform').textContent);
  document.getElementById('about-modal-close').click();
  await wait(60);
  check('About closes', el('about-modal').classList.contains('hidden'));

  // Edit -> Find reaches the find bar, and nothing was sent to the device.
  openAppMenu('edit');
  await wait(40);
  command('Find in Terminal…').click();
  await wait(100);
  check('Edit > Find opens the find bar', !el('find-bar').classList.contains('hidden'));
  closeFindBar();
  await wait(40);

  // A disabled entry cannot be run: Edit -> Undo with no focused field.
  openAppMenu('edit');
  await wait(40);
  const undoBefore = command('Undo');
  const before = {
    disabled: !!undoBefore && undoBefore.disabled,
    hidden: popup().classList.contains('hidden'),
  };
  check('Edit > Undo is disabled with nothing editable focused', before.disabled === true,
    'disabled=' + before.disabled);
  undoBefore.click();
  await wait(40);
  check('a disabled entry does not close the menu or run', isOpen());
  closeAppMenu();

  check('opening and using the menus sent nothing to the device', sent.length === 0,
    sent.length + ' chunks: ' + JSON.stringify(sent.slice(0, 3)));

  // Edit's enabled state follows an input the user could actually be typing
  // in. This field is real and on screen, so activeElement is not body.
  const field = document.createElement('input');
  field.id = '__menu_probe_field';
  field.style.cssText = 'position:fixed;left:8px;top:48px;width:120px;height:24px;z-index:200;';
  document.body.appendChild(field);
  field.focus();
  openAppMenu('edit');
  await wait(40);
  const undo = command('Undo');
  check('Edit > Undo enables while a text field has focus', undo.disabled === false,
    'active=' + (document.activeElement ? document.activeElement.id : 'none'));
  closeAppMenu();
  field.remove();

  sendRawData = originalSendRawData;

  metrics.inner = [window.innerWidth, window.innerHeight];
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
      // Own partition: the default one is shared with earlier runs and
      // remembers a zoom factor, which silently rescales every measured box.
      partition: 'probex-app-menu',
      additionalArguments: [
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

    // The probe above uses element.click(), which never moves focus. The bug
    // this row shipped with was exactly a focus move: a real mousedown on the
    // trigger pulled focus out of the field, so Undo/Cut/Copy disabled and
    // Paste went to the terminal. Reproduce it with trusted mouse events.
    const setup = await win.webContents.executeJavaScript(`(() => {
      const field = document.createElement('input');
      field.id = '__menu_real_field';
      field.style.cssText = 'position:fixed;left:8px;top:120px;width:160px;height:24px;z-index:200;';
      document.body.appendChild(field);
      field.focus();
      window.__menuPaste = { field: 0, terminal: 0, lastField: '' };
      window.__menuOriginals = {
        field: pasteClipboardIntoEditable,
        terminal: pasteClipboardToTerminal,
      };
      pasteClipboardIntoEditable = function (target) {
        window.__menuPaste.field += 1;
        window.__menuPaste.lastField = target ? target.id : '';
      };
      pasteClipboardToTerminal = function () { window.__menuPaste.terminal += 1; };
      const r = document.querySelector('[data-app-menu="edit"]').getBoundingClientRect();
      return { x: r.x, y: r.y, width: r.width, height: r.height };
    })()`);
    await clickAt(win, setup);
    await wait(300);

    const opened = await win.webContents.executeJavaScript(`(() => {
      const by = (id) => appMenu.items.find((i) => i.id === id);
      const paste = Array.from(document.querySelectorAll('#app-menu-popup [data-app-menu-index]'))
        .find((node) => node.querySelector('.app-menu-label').textContent === 'Paste');
      const rect = paste && paste.getBoundingClientRect();
      return {
        open: appMenu.open,
        active: document.activeElement ? (document.activeElement.id || document.activeElement.className) : 'none',
        undoDisabled: by('edit-undo').disabled,
        cutDisabled: by('edit-cut').disabled,
        copyDisabled: by('edit-copy').disabled,
        pasteRect: rect ? { x: rect.x, y: rect.y, width: rect.width, height: rect.height } : null,
      };
    })()`);

    result.checks.push('a real click on Edit keeps the field as the edit target');
    if (opened.open !== 'edit' || !opened.pasteRect) {
      result.fail.push('real click did not open Edit [open=' + opened.open + ']');
    } else if (opened.undoDisabled || opened.cutDisabled || opened.copyDisabled) {
      result.fail.push('Edit commands lost the field after a real click [undo='
        + opened.undoDisabled + ' cut=' + opened.cutDisabled + ' copy=' + opened.copyDisabled
        + ' active=' + opened.active + ']');
    }

    if (opened.pasteRect) {
      await clickAt(win, opened.pasteRect);
      await wait(300);
      const pasted = await win.webContents.executeJavaScript(`({
        fieldPaste: window.__menuPaste.field,
        terminalPaste: window.__menuPaste.terminal,
        lastField: window.__menuPaste.lastField,
        active: document.activeElement ? (document.activeElement.id || '') : 'none',
        menuOpen: appMenu.open,
      })`);
      result.checks.push('a real Edit > Paste click pastes into the field, not the terminal');
      if (pasted.fieldPaste !== 1 || pasted.terminalPaste !== 0 || pasted.lastField !== '__menu_real_field') {
        result.fail.push('Paste went to the wrong target [field=' + pasted.fieldPaste
          + ' terminal=' + pasted.terminalPaste + ' last=' + pasted.lastField + ']');
      }
      result.checks.push('running an Edit item returns focus to the field');
      if (pasted.active !== '__menu_real_field' || pasted.menuOpen) {
        result.fail.push('focus did not return to the field [active=' + pasted.active
          + ' menu=' + pasted.menuOpen + ']');
      }
    }

    await win.webContents.executeJavaScript(`(() => {
      pasteClipboardIntoEditable = window.__menuOriginals.field;
      pasteClipboardToTerminal = window.__menuOriginals.terminal;
      document.getElementById('__menu_real_field')?.remove();
      closeAppMenu();
      delete window.__menuPaste;
      delete window.__menuOriginals;
    })()`);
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

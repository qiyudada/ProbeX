const assert = require('assert/strict');
const fs = require('fs');
const path = require('path');
const test = require('node:test');

const { bootRenderer, appRoot } = require('./helpers/boot-renderer.js');
const { buildApplicationMenuTemplate } = require('../app-menu.js');

/**
 * The title bar's File / Edit / View row is data first: buildAppMenuModel()
 * describes every entry and its enable/check state, and the same model drives
 * clicks, keyboard navigation and the renderer's markup. These tests pin that
 * model, because a menu entry that names a command nobody can run is exactly
 * the bug the row shipped with before it did anything.
 *
 * The accelerators are deliberately absent: the native Electron menu is what
 * binds keys (see app-menu.js and shortcuts.test.js). The shortcut column here
 * only reports bindings that already exist, so these tests also check the
 * in-terminal labels come from terminalShortcutLabel() -- the same function the
 * key handler uses -- rather than from a second, drifting table.
 */

function menuById(model, id) {
  return model.find((menu) => menu.id === id);
}

function itemById(model, id) {
  for (const menu of model) {
    const item = menu.items.find((candidate) => candidate.id === id);
    if (item) { return item; }
  }
  return null;
}

function boot(platform) {
  return bootRenderer({ platform });
}

test('the markup draws the six menus the model describes, in order', (t) => {
  const html = fs.readFileSync(path.join(appRoot, 'index.html'), 'utf8');
  const triggers = Array.from(
    html.matchAll(/data-app-menu="([^"]+)"/g),
    (match) => match[1],
  );
  assert.deepEqual(triggers, ['file', 'edit', 'view', 'terminal', 'navigate', 'help']);
  for (const name of triggers) {
    assert.match(
      html,
      new RegExp(`data-app-menu="${name}"[^>]*aria-haspopup="menu"[^>]*aria-expanded="false"`),
      `${name} trigger must advertise a popup and start closed`,
    );
  }
  // The bar's first element is the app mark, before the File trigger.
  const barHead = html.slice(
    html.indexOf('id="app-menu-bar"'),
    html.indexOf('data-app-menu="file"'),
  );
  assert.match(barHead, /<img[^>]*class="app-menu-mark"/,
    'the menu row must start with the app mark');

  const probe = boot('linux');
  t.after(() => probe.cleanup());
  const model = Array.from(probe.call('buildAppMenuModel'));
  assert.deepEqual(
    model.map((menu) => [menu.id, menu.label]),
    [['file', 'File'], ['edit', 'Edit'], ['view', 'View'],
      ['terminal', 'Terminal'], ['navigate', 'Navigate'], ['help', 'Help']],
  );
});

test('every menu entry is a command with a unique id and a label', (t) => {
  const probe = boot('linux');
  t.after(() => probe.cleanup());
  const model = Array.from(probe.call('buildAppMenuModel'));

  const seen = new Set();
  let previousWasSeparator = true;
  let itemCount = 0;
  for (const menu of model) {
    for (const item of menu.items) {
      if (item.separator) {
        assert.equal(previousWasSeparator, false, `${menu.id} has a leading or doubled separator`);
        previousWasSeparator = true;
        continue;
      }
      itemCount += 1;
      assert.ok(item.id, `${menu.id} item has no id`);
      assert.ok(!seen.has(item.id), `duplicate menu id: ${item.id}`);
      seen.add(item.id);
      assert.equal(typeof item.label, 'string', `${item.id} has no label`);
      assert.ok(item.label.length > 0, `${item.id} has an empty label`);
      assert.equal(typeof item.run, 'function', `${item.id} has no action`);
      previousWasSeparator = false;
    }
    assert.equal(previousWasSeparator, false, `${menu.id} ends with a separator`);
  }
  // A menu bar with four entries would pass every check above while doing
  // nothing; name the ones this feature exists to ship.
  for (const required of [
    'file-new-session', 'file-save', 'file-export-log', 'file-quit',
    'edit-copy', 'edit-paste', 'edit-find',
    'view-toggle-sidebar', 'view-zoom-in', 'view-fullscreen',
    'terminal-clear', 'terminal-scan',
    'navigate-settings', 'navigate-palette',
    'help-shortcuts', 'help-about',
  ]) {
    assert.ok(seen.has(required), `${required} is missing from the menu model`);
  }
  assert.ok(itemCount >= 40, `only ${itemCount} commands, expected the full bar`);
});

test('commands with no target are disabled instead of failing on click', (t) => {
  const probe = boot('linux');
  t.after(() => probe.cleanup());

  // A fresh renderer: no session, no editor file, no focusable field.
  probe.read('state.sessionId = ""; state.editor.open = false; state.editor.loading = false;');
  let model = Array.from(probe.call('buildAppMenuModel'));
  assert.equal(itemById(model, 'file-save').disabled, true, 'Save needs an editor file');
  assert.equal(itemById(model, 'file-disconnect').disabled, true, 'Disconnect needs a session');
  assert.equal(itemById(model, 'file-close-session').disabled, true, 'Close Session needs a session');
  assert.equal(itemById(model, 'edit-undo').disabled, true, 'Undo needs a focused field');

  probe.read('state.sessionId = "s1"; state.editor.open = true; state.editor.loading = false;');
  model = Array.from(probe.call('buildAppMenuModel'));
  assert.equal(itemById(model, 'file-save').disabled, false);
  assert.equal(itemById(model, 'file-disconnect').disabled, false);
  assert.equal(itemById(model, 'file-close-session').disabled, false);
});

test('View checks describe what is on screen, not what the click will do', (t) => {
  const probe = boot('linux');
  t.after(() => probe.cleanup());

  probe.read('state.sidebarCollapsed = false; state.atPanelVisible = true; state.aiPanelCollapsed = false;');
  let model = Array.from(probe.call('buildAppMenuModel'));
  assert.equal(itemById(model, 'view-toggle-sidebar').checked, true);
  assert.equal(itemById(model, 'view-toggle-at').checked, true);
  assert.equal(itemById(model, 'view-toggle-ai').checked, true);

  probe.read('state.sidebarCollapsed = true; state.atPanelVisible = false; state.aiPanelCollapsed = true;');
  model = Array.from(probe.call('buildAppMenuModel'));
  assert.equal(itemById(model, 'view-toggle-sidebar').checked, false);
  assert.equal(itemById(model, 'view-toggle-at').checked, false);
  assert.equal(itemById(model, 'view-toggle-ai').checked, false);
});

test('Edit commands use the field that had focus before the menu opened', (t) => {
  const probe = boot('linux');
  t.after(() => probe.cleanup());

  // Opening the menu moves focus to a trigger/item, so the model must not ask
  // document.activeElement. This is the target the focusin tracker keeps.
  probe.read(`appMenu.editTarget = {
    tagName: 'INPUT', type: 'text', isConnected: true,
    getClientRects: () => ({ length: 1 }),
  };`);
  let model = Array.from(probe.call('buildAppMenuModel'));
  assert.equal(itemById(model, 'edit-undo').disabled, false, 'Undo should reach the field');
  assert.equal(itemById(model, 'edit-redo').disabled, false, 'Redo should reach the field');
  assert.equal(itemById(model, 'edit-cut').disabled, false, 'Cut should reach the field');
  assert.equal(itemById(model, 'edit-copy').disabled, false, 'Copy should reach the field');
  // A field answers to the bare spellings; Shift is the terminal's rule.
  assert.equal(itemById(model, 'edit-copy').shortcut, 'Ctrl+C');
  assert.equal(itemById(model, 'edit-paste').shortcut, 'Ctrl+V');

  // A target that is no longer rendered (closed editor or dialog) is stale:
  // neither enable nor act on it.
  probe.read(`appMenu.editTarget = {
    tagName: 'TEXTAREA', isConnected: true,
    getClientRects: () => ({ length: 0 }),
  };`);
  model = Array.from(probe.call('buildAppMenuModel'));
  assert.equal(itemById(model, 'edit-undo').disabled, true, 'a hidden field is not a target');

  probe.read('appMenu.editTarget = { tagName: "INPUT", type: "text", isConnected: false };');
  model = Array.from(probe.call('buildAppMenuModel'));
  assert.equal(itemById(model, 'edit-undo').disabled, true, 'a detached field is not a target');
});

test('the native View menu binds the F11 the View row advertises', () => {
  const template = buildApplicationMenuTemplate('linux');
  const view = template.find((menu) => menu.label === 'View');
  const fullscreen = view.submenu.find((item) => item.role === 'toggleFullScreen');
  assert.ok(fullscreen, 'View must carry the toggleFullScreen role');
  assert.equal(fullscreen.accelerator, 'F11');
});

test('Shortcut hints report the bindings the key handler actually uses', (t) => {
  const linux = boot('linux');
  t.after(() => linux.cleanup());
  let model = Array.from(linux.call('buildAppMenuModel'));

  // Linux keeps every bare Ctrl+<letter> for the device, so the menu must
  // advertise the Shift spelling the terminal really claims.
  assert.equal(itemById(model, 'edit-find').shortcut, 'Ctrl+Shift+F');
  assert.equal(itemById(model, 'edit-clear-terminal').shortcut, 'Ctrl+Shift+L');
  assert.equal(itemById(model, 'terminal-go-to-line').shortcut, 'Ctrl+Shift+G');
  assert.equal(itemById(model, 'navigate-palette').shortcut, 'Ctrl+Shift+P');
  assert.equal(itemById(model, 'view-zoom-in').shortcut, 'Ctrl+=');
  assert.equal(itemById(model, 'terminal-scan').shortcut, 'Ctrl+Shift+S');

  const windows = boot('win32');
  t.after(() => windows.cleanup());
  model = Array.from(windows.call('buildAppMenuModel'));
  assert.equal(itemById(model, 'edit-find').shortcut, 'Ctrl+F');
  assert.equal(itemById(model, 'navigate-palette').shortcut, 'Ctrl+P');
});

test('the shortcut reference separates terminal-only spellings from workspace ones', (t) => {
  const probe = boot('linux');
  t.after(() => probe.cleanup());
  const groups = Array.from(probe.call('buildShortcutReference'));

  assert.deepEqual(groups.map((group) => group.title), ['Terminal', 'Workspace']);
  const allRows = groups.flatMap((group) => Array.from(group.rows));
  const byLabel = new Map(allRows.map((row) => [row.label, row.keys]));
  assert.equal(byLabel.get('Find in terminal'), 'Ctrl+Shift+F');
  assert.equal(byLabel.get('Send command'), 'Ctrl+Enter');
  assert.equal(byLabel.get('Zoom in / out / reset'), 'Ctrl+= / Ctrl+- / Ctrl+0');
  assert.equal(byLabel.get('Command palette'), 'Ctrl+Shift+P');
  assert.equal(byLabel.get('Save editor file'), 'Ctrl+S');
  assert.equal(byLabel.get('Quit probeX'), 'Ctrl+Shift+Q');
});

test('menu markup escapes labels and marks disabled entries', (t) => {
  const probe = boot('linux');
  t.after(() => probe.cleanup());

  const markup = probe.call('buildAppMenuMarkup', [
    { id: 'x', label: '<img src=x onerror=alert(1)>', run() {}, disabled: false, checked: false },
    { id: 'y', label: 'Disabled', run() {}, disabled: true, checked: true, shortcut: 'Ctrl+Q' },
  ]);
  assert.ok(!markup.includes('<img'), 'a label must never become markup');
  assert.ok(markup.includes('&lt;img'), 'the label should be escaped, not dropped');
  assert.match(markup, /data-app-menu-index="1" disabled aria-disabled="true"/);
  assert.match(markup, /app-menu-key">Ctrl\+Q</);
});

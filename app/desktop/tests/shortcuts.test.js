const assert = require('assert/strict');
const path = require('path');
const test = require('node:test');

const { bootRenderer } = require('./helpers/boot-renderer.js');

/**
 * The keymap is the whole point of this feature, and it is now data -- so it is
 * pinned here rather than by driving a window.
 *
 * The behaviour these tests encode was measured against the real app, not
 * assumed: with focus in a terminal, xterm translates Ctrl+<letter> into a
 * control byte and hands it to onData *before* any document handler runs, so a
 * bare Ctrl+F reached the device as 0x06 while opening nothing. On Linux every
 * unshifted Ctrl+<letter> therefore has to belong to the device, and the app's
 * own shortcuts have to carry Shift to be heard at all.
 */

// A keydown as the resolver reads one: six fields, no DOM.
function key(keyName, { ctrl = false, shift = false, alt = false, meta = false } = {}) {
  return { key: keyName, ctrlKey: ctrl, metaKey: meta, shiftKey: shift, altKey: alt };
}

// An object returned from inside the vm context carries that realm's Object
// prototype, so deepEqual against a literal built out here fails on prototype
// identity rather than on content. Reading the field sidesteps it and reads
// better anyway: the tests are about which action a combo resolves to.
function shortcutId(probe, fn, event, options) {
  const resolved = probe.call(fn, event, options);
  return resolved ? resolved.id : null;
}

function boot(platform) {
  return bootRenderer({ platform });
}

test('Linux: inside the terminal every bare Ctrl+letter belongs to the device', async (t) => {
  const probe = boot('linux');
  t.after(() => probe.cleanup());

  assert.equal(probe.read('TERMINAL_SHORTCUTS_NEED_SHIFT'), true);

  // Each of these produces a control byte on the wire -- Ctrl+F 0x06, Ctrl+L
  // 0x0c, Ctrl+P 0x10, Ctrl+K 0x0b, Ctrl+G 0x07 (BEL, suppressed by the app's own
  // handler today), Ctrl+3 0x1b. None may be claimed while the terminal has
  // focus, or the byte and the action would both happen.
  for (const name of ['f', 'p', 'l', 'k', 'g', '1', '2', '3']) {
    assert.equal(
      probe.call('resolveAppShortcut', key(name, { ctrl: true }), { inTerminal: true }),
      null,
      `Ctrl+${name} must not be claimed inside the terminal`,
    );
  }
});

test('Linux: the Shift spellings are what the terminal claims', async (t) => {
  const probe = boot('linux');
  t.after(() => probe.cleanup());

  const expected = {
    f: 'find',
    p: 'palette',
    l: 'clear',
    k: 'focus-input',
    g: 'go-to-line',
    1: 'tab-terminal',
    2: 'tab-analysis',
    3: 'settings',
  };
  for (const [name, id] of Object.entries(expected)) {
    assert.equal(
      shortcutId(probe, 'resolveAppShortcut', key(name, { ctrl: true, shift: true }), { inTerminal: true }),
      id,
      `Ctrl+Shift+${name} should be ${id}`,
    );
  }
});

test('outside the terminal both spellings work, on every platform', async (t) => {
  const probe = boot('linux');
  t.after(() => probe.cleanup());

  // A user who learned Ctrl+Shift+F in the terminal should not be stranded the
  // moment focus moves to a settings field.
  assert.equal(shortcutId(probe, 'resolveAppShortcut', key('f', { ctrl: true }), { inTerminal: false }), 'find');
  assert.equal(
    shortcutId(probe, 'resolveAppShortcut', key('f', { ctrl: true, shift: true }), { inTerminal: false }),
    'find',
  );
});

test('Windows keeps the bare Ctrl spellings, inside the terminal too', async (t) => {
  const probe = boot('win32');
  t.after(() => probe.cleanup());

  assert.equal(probe.read('TERMINAL_SHORTCUTS_NEED_SHIFT'), false);
  assert.equal(shortcutId(probe, 'resolveAppShortcut', key('f', { ctrl: true }), { inTerminal: true }), 'find');
  assert.equal(shortcutId(probe, 'resolveAppShortcut', key('l', { ctrl: true }), { inTerminal: true }), 'clear');
  // ...and the shifted spelling is not the documented one there.
  assert.equal(
    probe.call('resolveAppShortcut', key('f', { ctrl: true, shift: true }), { inTerminal: true }),
    null,
  );
});

test('Shift-carrying combos are matched strictly, so Ctrl+Shift+S is never Ctrl+S', async (t) => {
  const probe = boot('linux');
  t.after(() => probe.cleanup());

  assert.equal(shortcutId(probe, 'resolveAppShortcut', key('s', { ctrl: true, shift: true }), { inTerminal: true }), 'scan');
  assert.equal(shortcutId(probe, 'resolveAppShortcut', key('m', { ctrl: true, shift: true }), { inTerminal: true }), 'monitor');
  // Bare Ctrl+S in the terminal is 0x13 -- XOFF, a real flow-control character.
  assert.equal(
    probe.call('resolveAppShortcut', key('s', { ctrl: true }), { inTerminal: true }),
    null,
  );
  // Outside it, Ctrl+S is still the editor's save.
  assert.equal(shortcutId(probe, 'resolveAppShortcut', key('s', { ctrl: true }), { inTerminal: false }), 'save');
});

test('Ctrl+Enter ignores the Shift rule, because Enter is not a control byte', async (t) => {
  const probe = boot('linux');
  t.after(() => probe.cleanup());

  for (const shift of [false, true]) {
    assert.equal(
      shortcutId(probe, 'resolveAppShortcut', key('Enter', { ctrl: true, shift }), { inTerminal: true }),
      'send-command',
    );
  }
});

test('modifier-only and unmodified keys are never claimed', async (t) => {
  const probe = boot('linux');
  t.after(() => probe.cleanup());

  // A bare letter must reach the device -- this is a serial terminal.
  assert.equal(probe.call('resolveAppShortcut', key('f'), { inTerminal: true }), null);
  assert.equal(probe.call('resolveAppShortcut', key('f', { shift: true }), { inTerminal: true }), null);
  // Alt belongs to the terminal's own escape sequences; the app never takes it.
  assert.equal(
    probe.call('resolveAppShortcut', key('f', { ctrl: true, shift: true, alt: true }), { inTerminal: true }),
    null,
  );
  // Meta is accepted as a modifier on every platform, because the app documents
  // its shortcuts as "Ctrl/Cmd". A Linux keyboard never produces it, so this
  // costs nothing there and is what lets the same table be correct on macOS.
  assert.equal(
    shortcutId(probe, 'resolveAppShortcut', key('f', { meta: true }), { inTerminal: false }),
    'find',
  );
});

test('Ctrl+C copies when something is selected and stays out of the way when not', async (t) => {
  const probe = boot('linux');
  t.after(() => probe.cleanup());

  const withSelection = { hasSelection: true };
  const withoutSelection = { hasSelection: false };

  // The device reads 0x03 as an interrupt, so it must only be sent when the user
  // did not mean "copy".
  assert.equal(shortcutId(probe, 'resolveTerminalClipboardAction', key('c', { ctrl: true }), withSelection), 'copy');
  assert.equal(
    probe.call('resolveTerminalClipboardAction', key('c', { ctrl: true }), withoutSelection),
    null,
  );
  // Shift+C is the always-copy path: no selection check, nothing to the device.
  assert.equal(
    shortcutId(probe, 'resolveTerminalClipboardAction', key('c', { ctrl: true, shift: true }), withoutSelection),
    'copy',
  );
});

test('Linux: bare Ctrl+X / V / A go to the device, Shift+X / V / A to the app', async (t) => {
  const probe = boot('linux');
  t.after(() => probe.cleanup());

  const options = { hasSelection: true };
  for (const [name, id] of [['x', 'cut'], ['v', 'paste'], ['a', 'select-all']]) {
    assert.equal(
      shortcutId(probe, 'resolveTerminalClipboardAction', key(name, { ctrl: true }), options),
      null,
      `bare Ctrl+${name} must stay with the device`,
    );
    assert.equal(
      shortcutId(probe, 'resolveTerminalClipboardAction', key(name, { ctrl: true, shift: true }), options),
      id,
    );
  }
});

test('Windows: bare Ctrl+X / V / A are the app’s', async (t) => {
  const probe = boot('win32');
  t.after(() => probe.cleanup());

  const options = { hasSelection: false };
  assert.equal(shortcutId(probe, 'resolveTerminalClipboardAction', key('x', { ctrl: true }), options), 'cut');
  assert.equal(shortcutId(probe, 'resolveTerminalClipboardAction', key('v', { ctrl: true }), options), 'paste');
  assert.equal(shortcutId(probe, 'resolveTerminalClipboardAction', key('a', { ctrl: true }), options), 'select-all');
  // Ctrl+C still defers to the device when there is nothing selected.
  assert.equal(probe.call('resolveTerminalClipboardAction', key('c', { ctrl: true }), options), null);
});

test('Shift+Insert pastes on every platform, being Ctrl-free', async (t) => {
  const probe = boot('linux');
  t.after(() => probe.cleanup());

  assert.equal(
    shortcutId(probe, 'resolveTerminalClipboardAction', key('Insert', { shift: true }), { hasSelection: false }),
    'paste',
  );
  // Bare Insert is a real key (overwrite mode in the command input).
  assert.equal(
    probe.call('resolveTerminalClipboardAction', key('Insert'), { hasSelection: false }),
    null,
  );
});

test('keyBelongsToApp agrees with both resolvers, so nothing is claimed twice or dropped twice', async (t) => {
  const probe = boot('linux');
  t.after(() => probe.cleanup());

  // In the terminal this is the set the xterm hook drops and the document
  // handler acts on. The two have to be the same set or a key would either reach
  // the device after doing something, or do nothing at all.
  const claimed = [
    ['f', { ctrl: true, shift: true }],
    ['p', { ctrl: true, shift: true }],
    ['l', { ctrl: true, shift: true }],
    ['c', { ctrl: true, shift: true }],
    ['v', { ctrl: true, shift: true }],
    ['=', { ctrl: true }],
    ['0', { ctrl: true }],
  ];
  for (const [name, mods] of claimed) {
    assert.equal(
      probe.call('keyBelongsToApp', key(name, mods), { hasSelection: true, inTerminal: true }),
      true,
      `Ctrl+${name} should belong to the app`,
    );
  }

  const passedThrough = [
    ['f', { ctrl: true }],
    ['l', { ctrl: true }],
    ['c', { ctrl: true }],
    ['v', { ctrl: true }],
    ['s', { ctrl: true }],
    ['a', {}],
  ];
  for (const [name, mods] of passedThrough) {
    assert.equal(
      probe.call('keyBelongsToApp', key(name, mods), { hasSelection: false, inTerminal: true }),
      false,
      `Ctrl+${name} should reach the device`,
    );
  }
});

test('the palette label is derived from the same flag the resolver uses', async (t) => {
  const linux = boot('linux');
  t.after(() => linux.cleanup());
  assert.equal(linux.call('terminalShortcutLabel', 'F'), 'Ctrl+Shift+F');

  const windows = boot('win32');
  t.after(() => windows.cleanup());
  assert.equal(windows.call('terminalShortcutLabel', 'F'), 'Ctrl+F');
});

// --- The other half of "which keys this app owns": the application menu. ------
//
// The renderer can only keep a key away from the device if nothing above it
// claims that key first. Electron's GTK accelerators are consumed before the
// renderer sees the event at all, so a leftover Ctrl+Q in the menu would quit
// the app on a keystroke the terminal needs. These tests read the template
// app-menu.js installs.

const { buildApplicationMenuTemplate, FORBIDDEN_ACCELERATORS } = require('../app-menu.js');

function acceleratorsOf(template) {
  const found = [];
  const walk = (items) => {
    for (const item of items || []) {
      if (item.accelerator) { found.push(item.accelerator); }
      if (item.submenu) { walk(item.submenu); }
    }
  };
  walk(template);
  return found;
}

test('the installed menu binds no key the terminal needs', () => {
  const accelerators = acceleratorsOf(buildApplicationMenuTemplate('linux'));
  assert.ok(accelerators.length > 0, 'expected a menu to be installed at all');
  for (const accelerator of accelerators) {
    assert.ok(
      !FORBIDDEN_ACCELERATORS.has(accelerator),
      `${accelerator} is Electron's default and must not survive`,
    );
  }
});

test('every menu accelerator that could be a control byte carries Shift', () => {
  // The rule the previous test encodes, stated positively: on Linux an
  // unshifted Ctrl+<printable> is a byte the device needs (Ctrl+Q is XON,
  // Ctrl+W delete-word, Ctrl+M carriage return), so anything the menu keeps
  // has to be spelled with Shift. A function key is not a control byte -- F11
  // never reaches the wire -- so it is the one kind that may stay unshifted.
  for (const accelerator of acceleratorsOf(buildApplicationMenuTemplate('linux'))) {
    if (!accelerator.startsWith('CommandOrControl+')) { continue; }
    assert.match(
      accelerator,
      /Shift\+/,
      `${accelerator} has no Shift, so it would shadow a device key`,
    );
  }
});

test('macOS keeps Electron\'s default menu', () => {
  // Unlike Linux, the mac menu cannot simply be gutted -- an app menu has to
  // exist for the standard Cmd+Q/Cmd+W/Cmd+H conventions to work.
  assert.equal(buildApplicationMenuTemplate('darwin'), null);
});

test('the menu still offers a way out and a reload', () => {
  const accelerators = acceleratorsOf(buildApplicationMenuTemplate('linux'));
  assert.ok(accelerators.includes('CommandOrControl+Shift+W'), 'close');
  assert.ok(accelerators.includes('CommandOrControl+Shift+Q'), 'quit');
  assert.ok(accelerators.includes('CommandOrControl+Shift+R'), 'reload');
});

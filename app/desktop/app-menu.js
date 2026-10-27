// The application menu, kept apart from main.js so the template can be asserted
// without booting the app server and a window.
//
// This exists to get rid of Electron's default menu. An app that never calls
// setApplicationMenu gets one anyway, and its accelerators are actively wrong
// here: it binds Ctrl+Q to Quit, Ctrl+W to Close, Ctrl+R to Reload, Ctrl+M to
// Minimize, Ctrl+0/+/- to page zoom and Ctrl+X/C/V/A to the edit roles. A serial
// terminal is precisely where a user types those keys -- Ctrl+Q is XON flow
// control, Ctrl+W is delete-word in every readline, Ctrl+M is carriage return --
// so each press would do a UI thing instead of reaching the device.
//
// The edit roles go too, and that is not a guess: measured on Linux, a plain
// <input> still selects, copies and pastes on Ctrl+A/C/V with
// setApplicationMenu(null), because Chromium's renderer handles editing
// shortcuts itself. Removing them is what lets the renderer be the only thing
// interpreting those keys, which is what lets Ctrl+C mean "copy when there is a
// selection, otherwise send 0x03".
//
// What survives is moved onto Shift, where it cannot collide with a control
// byte: reload, devtools, close, quit.

// Everything Electron's default menu binds to a raw Ctrl+<key> that this app
// wants for the device or for itself. Kept as a list so a future edit to the
// template has something to fail against.
const FORBIDDEN_ACCELERATORS = new Set([
  'CommandOrControl+Q',
  'CommandOrControl+W',
  'CommandOrControl+R',
  'CommandOrControl+M',
  'CommandOrControl+0',
  'CommandOrControl+Plus',
  'CommandOrControl+-',
  'CommandOrControl+X',
  'CommandOrControl+C',
  'CommandOrControl+V',
  'CommandOrControl+A',
  'CommandOrControl+Z',
]);

/**
 * The menu template for a platform, or null to leave Electron's default alone.
 *
 * Pure: no Electron import, so this is unit-testable under plain node. macOS
 * returns null on purpose -- it has its own menu conventions, needs an app menu
 * to exist at all, and this repo ships no mac target.
 */
function buildApplicationMenuTemplate(platform) {
  if (platform === 'darwin') { return null; }
  return [
    {
      label: 'View',
      submenu: [
        // Shift+Ctrl+R was already Force Reload, so the accelerator is familiar
        // and, being shifted, is not a control byte.
        { role: 'forceReload', accelerator: 'CommandOrControl+Shift+R' },
        { role: 'toggleDevTools', accelerator: 'CommandOrControl+Shift+I' },
        // The renderer's View > Toggle Full Screen prints F11. Without this
        // role nothing binds it: F11 is not a Chromium default in Electron, and
        // the renderer has no handler. The role is what makes the advertised
        // key real, and F11 is not a control byte the device needs.
        { role: 'toggleFullScreen', accelerator: 'F11' },
      ],
    },
    {
      label: 'Window',
      submenu: [
        // The title bar's close button stays the primary way out; this is the
        // keyboard one, and it has to avoid Ctrl+W.
        { role: 'close', accelerator: 'CommandOrControl+Shift+W' },
        // Electron's `minimize` role is deliberately absent. It carries a
        // *default* accelerator of Ctrl+M that the template never spells out,
        // so it survives any attempt to keep unshifted Ctrl out of a menu by
        // editing accelerators only -- and Ctrl+M is carriage return, the key
        // this whole exercise is about. Nothing is lost: this window is
        // frameless and draws its own title bar, so it already ships a
        // data-window-action="minimize" button of its own.
      ],
    },
    {
      label: 'App',
      submenu: [
        { role: 'quit', accelerator: 'CommandOrControl+Shift+Q' },
      ],
    },
  ];
}

/**
 * Installs the menu. `platform` is injectable so a test can drive both branches
 * without pretending to be another OS.
 */
function installApplicationMenu(platform = process.platform) {
  const template = buildApplicationMenuTemplate(platform);
  if (!template) { return null; }
  // Required lazily so this module stays loadable outside Electron.
  const { Menu } = require('electron');
  const menu = Menu.buildFromTemplate(template);
  Menu.setApplicationMenu(menu);
  return menu;
}

module.exports = {
  buildApplicationMenuTemplate,
  installApplicationMenu,
  FORBIDDEN_ACCELERATORS,
};

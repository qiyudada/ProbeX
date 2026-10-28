const assert = require('assert/strict');
const fs = require('fs');
const path = require('path');
const os = require('os');
const vm = require('vm');
const test = require('node:test');
const { readProfile } = require('../app-server');
const { bootRenderer, appRoot } = require('./helpers/boot-renderer');

const THEMES = ['default', 'red', 'orange', 'yellow', 'green', 'blue', 'indigo', 'violet'];

test('saved themes reach the head before styles load and do not wait for the API', () => {
  const html = fs.readFileSync(path.join(appRoot, 'index.html'), 'utf8');
  const bootstrap = html.indexOf('<script src="./theme.js"></script>');
  assert.ok(bootstrap > 0);
  assert.ok(bootstrap < html.indexOf('<link rel="stylesheet"'), 'theme applies before first styled paint');
  assert.ok(bootstrap < html.indexOf('<body>'), 'theme does not depend on the renderer or body');
  assert.ok(require('../package.json').build.files.includes('theme.js'), 'packaged app ships the bootstrap');

  const source = fs.readFileSync(path.join(appRoot, 'theme.js'), 'utf8');
  for (const initialTheme of THEMES) {
    const properties = {};
    const root = { dataset: {}, style: { setProperty(key, value) { properties[key] = value; } } };
    const window = { probexDesktop: { initialTheme } };
    vm.runInNewContext(source, { window, document: { documentElement: root }, console });
    assert.equal(root.dataset.theme, initialTheme);
    assert.equal(properties['--accent-rgb'], window.probexTheme.colors[initialTheme]);

    const probe = bootRenderer({ initialTheme, fetch: () => new Promise(() => {}) });
    try {
      assert.equal(probe.read('state.profile.settings.theme'), initialTheme,
        'renderer must retain the saved theme even while the health check is stalled');
      assert.equal(probe.call('appTerminalTheme').cursor,
        initialTheme === 'default' ? '#00d6b2' : `rgb(${window.probexTheme.colors[initialTheme]})`);
      assert.deepEqual(probe.failures, []);
    } finally {
      probe.cleanup();
    }
  }
});

test('main reads the actual profile before creating the window and preload passes the theme through', (t) => {
  const userDataPath = fs.mkdtempSync(path.join(os.tmpdir(), 'probex-startup-theme-'));
  t.after(() => fs.rmSync(userDataPath, { recursive: true, force: true }));
  const mainSource = fs.readFileSync(path.join(appRoot, 'main.js'), 'utf8');
  const preloadSource = fs.readFileSync(path.join(appRoot, 'preload.js'), 'utf8');
  for (const theme of THEMES) {
    fs.writeFileSync(path.join(userDataPath, 'desktop-profile.json'), JSON.stringify({ settings: { theme } }));
    let options;
    let bridge;
    const main = {
      console, process, __dirname: appRoot,
      require(name) {
        if (name === 'electron') return {
          app: {
            commandLine: { appendSwitch() {} },
            whenReady: () => ({ then() {} }),
            on() {},
            getPath: () => userDataPath,
            getVersion: () => '0.0.0',
          },
          screen: { getPrimaryDisplay: () => ({ workAreaSize: { width: 1280, height: 800 } }) },
          BrowserWindow: class {
            constructor(value) { options = value; }
            on() {}
            loadFile() {}
          },
        };
        if (name === './app-server') return { readProfile };
        if (name === './app-menu') return { installApplicationMenu() {} };
        return require(name);
      },
    };
    vm.runInNewContext(`${mainSource}\ncreateMainWindow(1234, 'test');`, main);
    assert.ok(options.webPreferences.additionalArguments.includes(`--probex-initial-theme=${theme}`));
    vm.runInNewContext(preloadSource, {
      console,
      process: { argv: options.webPreferences.additionalArguments, platform: 'linux', env: {} },
      require(name) {
        assert.equal(name, 'electron', 'sandboxed preload must not read files itself');
        return {
          contextBridge: { exposeInMainWorld(_key, value) { bridge = value; } },
          ipcRenderer: {},
        };
      },
    });
    assert.equal(bridge.initialTheme, theme);
  }
});

test('theme choices update the whole workspace and all terminals without changing ANSI colors', async () => {
  const handlers = {};
  const inputs = THEMES.map((value) => ({ value, checked: value === 'default' }));
  const probe = bootRenderer({
    elements: {
      'setting-theme-choices': () => ({
        addEventListener(event, handler) { handlers[event] = handler; },
        querySelectorAll: () => inputs,
      }),
    },
  });
  try {
    await new Promise((resolve) => setTimeout(resolve, 60));
    const properties = {};
    const root = { dataset: {}, style: { setProperty(key, value) { properties[key] = value; } } };
    probe.sandbox.document.documentElement = root;
    probe.read(`
      state.profile = { settings: {} };
      xterm = { options: {} };
      terminalMap.clear();
      terminalMap.set('other', { xterm: { options: {} } });
    `);
    let saves = 0;
    probe.sandbox.saveProfile = async () => { saves += 1; };
    probe.sandbox.Terminal = class {
      constructor(options) { this.options = options; }
      loadAddon() {}
      onRender() {}
      onResize() {}
      onScroll() {}
      onWriteParsed() {}
      open() {}
    };
    const cursors = new Set();
    for (const theme of THEMES) {
      handlers.change({ target: { name: 'app-theme', checked: true, value: theme } });
      assert.equal(root.dataset.theme, theme);
      assert.equal(probe.read('state.profile.settings.theme'), theme);
      assert.equal(probe.call('readAppSettings').theme, theme, 'unrelated saves retain the theme');
      assert.equal(inputs.find((input) => input.checked).value, theme);
      assert.equal(inputs.filter((input) => input.checked).length, 1);
      const terminalTheme = probe.read('xterm.options.theme');
      cursors.add(terminalTheme.cursor);
      assert.deepEqual(probe.read("terminalMap.get('other').xterm.options.theme"), terminalTheme);
      assert.notEqual(probe.read("terminalMap.get('other').xterm.options.theme"), terminalTheme);
      for (const key of ['background', 'foreground', 'red', 'green', 'yellow', 'blue', 'magenta', 'cyan']) {
        assert.equal(terminalTheme[key], probe.read(`XTERM_THEME.${key}`));
      }
      assert.equal(properties['--accent-rgb'], probe.read(`APP_THEME_COLORS.${theme}`));
      if (theme !== 'default') {
        assert.equal(properties['--accent-blue-rgb'], properties['--accent-rgb']);
        assert.equal(properties['--accent-violet-rgb'], properties['--accent-rgb']);
      }
      const created = probe.call('createTerminalInstance', { host: { appendChild() {} } });
      assert.deepEqual(created.term.options.theme, terminalTheme, 'new terminals inherit the theme');
      assert.notEqual(created.term.options.theme, terminalTheme);
    }
    assert.equal(cursors.size, THEMES.length);
    assert.equal(saves, THEMES.length);
    assert.equal(properties['--accent-blue-rgb'], '192, 132, 252');

    probe.call('applyAppSettings', { theme: 'orange' });
    assert.equal(root.dataset.theme, 'orange', 'profile load and config import restore the theme');
    assert.equal(saves, THEMES.length, 'loading a profile does not save it back');
    probe.call('applyAppSettings', {});
    assert.equal(root.dataset.theme, 'default', 'legacy profiles retain the original style');
    assert.equal(properties['--accent-blue-rgb'], '0, 167, 230');
    assert.equal(properties['--accent-violet-rgb'], '139, 108, 255');
    assert.deepEqual(probe.read('xterm.options.theme'), probe.read('XTERM_THEME'));
    assert.deepEqual(probe.failures, []);
  } finally {
    probe.cleanup();
  }
});

test('theme markup and palette match and legacy fixed accent opacities are gone', () => {
  const html = fs.readFileSync(path.join(appRoot, 'index.html'), 'utf8');
  const css = fs.readFileSync(path.join(appRoot, 'styles.css'), 'utf8');
  const choices = Array.from(html.matchAll(/name="app-theme" value="([^"]+)"/g), (match) => match[1]);
  assert.deepEqual(choices, THEMES);
  assert.match(html, /data-settings-section="appearance"/);
  for (const theme of THEMES) {
    assert.ok(css.includes(`.theme-swatch[data-theme-color="${theme}"]`));
  }
  assert.doesNotMatch(css, /rgba\((?:0, 214, 178|0, 167, 230|139, 108, 255),/);
});

test('serial session and connect banners use the selected theme without remapping device ANSI', async () => {
  const probe = bootRenderer();
  try {
    await new Promise((resolve) => setTimeout(resolve, 60));
    const output = [];
    const term = {
      writeln(text) { output.push(text); },
      write(text) { output.push(text); },
    };
    probe.sandbox.createTerminalInstance = () => ({ term });
    probe.sandbox.activateSessionTerminal = () => { probe.read('xterm = testTerm'); };
    probe.sandbox.testTerm = term;
    probe.sandbox.saveProfile = async () => {};
    probe.sandbox.refreshSessions = async () => {};
    probe.sandbox.appendTerminal = () => {};
    probe.read('terminalMap.clear(); state.activeTab = "terminal";');
    let sessionNo = 0;
    probe.sandbox.requestJson = async (url) => {
      assert.equal(url, '/api/serial/connect');
      return {
        sessionId: `theme-serial-${++sessionNo}`, type: 'serial',
        port: '/dev/ttyUSB0', baudrate: 115200, state: 'connected',
      };
    };

    for (const theme of THEMES) {
      probe.read(`state.profile.settings.theme = '${theme}'`);
      output.length = 0;
      await probe.call('connectPort', { portOverride: '/dev/ttyUSB0', baudrate: 115200 });
      const rgb = probe.read(`APP_THEME_COLORS.${theme}`).split(', ').join(';');
      const sessionSgr = theme === 'default' ? '36' : `38;2;${rgb}`;
      const connectSgr = theme === 'default' ? '32' : `38;2;${rgb}`;
      assert.ok(output.includes(`\x1b[${sessionSgr}m[session] /dev/ttyUSB0\x1b[0m`), theme);
      assert.ok(output.includes(`\r\n\x1b[${connectSgr}m[connect] /dev/ttyUSB0 @ 115200\x1b[0m\r\n`), theme);
      assert.equal(probe.call('appTerminalNotice', 'probeX interactive terminal ready.'),
        `\x1b[${sessionSgr}mprobeX interactive terminal ready.\x1b[0m`);
      assert.equal(probe.call('appTerminalTheme').green, '#2bd995');
      assert.equal(probe.call('appTerminalTheme').cyan, '#00d6b2');
    }
    assert.deepEqual(probe.failures, []);
  } finally {
    probe.cleanup();
  }
});

test('all connected indicators and their glows share theme tokens, not diagnostic success colors', () => {
  const css = fs.readFileSync(path.join(appRoot, 'styles.css'), 'utf8');
  for (const selector of [
    '.session-item.is-active .session-status-dot.on',
    '.session-status-dot.on',
    '.device-card-status.connected',
    '.device-card.is-active .device-card-state.connected',
    '.home-status-dot.on',
  ]) {
    const start = css.indexOf(`\n${selector} {`);
    assert.ok(start >= 0, selector);
    const rule = css.slice(start, css.indexOf('}', start));
    assert.match(rule, /var\(--connected(?:-rgb)?\)/, selector);
    assert.doesNotMatch(rule, /var\(--success\)|43, 217, 149/, selector);
  }
  assert.match(css, /--connected: var\(--accent\)/);
  assert.match(css, /--connected-rgb: var\(--accent-rgb\)/);
  for (const [selector, token] of [
    ['.session-status-dot.off', '--danger'],
    ['.session-status-dot.mid', '--warning'],
    ['.status-session.state-failed .status-dot', '--danger'],
    ['.status-session.state-connecting .status-dot', '--warning'],
  ]) {
    const start = css.indexOf(`\n${selector} {`);
    assert.ok(start >= 0, selector);
    const rule = css.slice(start, css.indexOf('}', start));
    assert.ok(rule.includes(`var(${token})`), selector);
  }
});

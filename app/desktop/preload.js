const { contextBridge, ipcRenderer, webUtils } = require('electron');

const apiPortArg = process.argv.find((arg) => arg.startsWith('--probex-api-port='));
const apiPort = apiPortArg ? apiPortArg.split('=')[1] : (process.env.PROBEX_APP_PORT || '38471');
const apiTokenArg = process.argv.find((arg) => arg.startsWith('--probex-api-token='));
const apiToken = apiTokenArg ? apiTokenArg.slice('--probex-api-token='.length) : '';
const customTitleBarArg = process.argv.find((arg) => arg.startsWith('--probex-custom-titlebar='));
const initialThemeArg = process.argv.find((arg) => arg.startsWith('--probex-initial-theme='));

// Handed over by main.js, which reads it from package.json — the single source
// of truth for the version (`npm version` keeps the Python side in sync via
// scripts/bump-version.mjs). It cannot be read here: a sandboxed preload has no
// `require` beyond `electron`, and a throw at this point is not survivable —
// Electron drops the whole preload, leaving the window with no title bar and no
// API token, which reads as "Failed to scan ports" rather than as a version
// problem.
const appVersionArg = process.argv.find((arg) => arg.startsWith('--probex-app-version='));
const appVersion = appVersionArg ? appVersionArg.slice('--probex-app-version='.length) : '';

// main.js decides this; index.html reads it from `<head>` to lay out the title
// bar on the first paint instead of reflowing once renderer.js boots.
const hasCustomTitleBar = customTitleBarArg
  ? customTitleBarArg.split('=')[1] === '1'
  : process.platform === 'linux';

contextBridge.exposeInMainWorld('probexDesktop', {
  appName: 'probeX',
  appVersion,
  initialTheme: initialThemeArg ? initialThemeArg.slice('--probex-initial-theme='.length) : 'default',
  platform: process.platform,
  // About dialog only. A sandboxed preload still has process.versions, so
  // these need no extra IPC round trip. The fallback is deliberate: a preload
  // that throws takes the whole bridge with it, and this block is cosmetic.
  versions: (() => {
    const versions = process.versions || {};
    return {
      electron: versions.electron || '',
      chrome: versions.chrome || '',
      node: versions.node || '',
    };
  })(),
  hasCustomTitleBar,
  apiBaseUrl: `http://127.0.0.1:${apiPort}`,
  apiToken,
  // Browsers cannot set headers on a WebSocket handshake, so the token rides
  // in the query string here and is checked before the 101 is sent.
  wsUrl: `ws://127.0.0.1:${apiPort}/ws?token=${encodeURIComponent(apiToken)}`,
  showOpenDialog: (options) => ipcRenderer.invoke('dialog:showOpen', options),
  showSaveDialog: (options) => ipcRenderer.invoke('dialog:showSave', options),
  // The real filesystem path behind a File dropped from the OS. The renderer
  // cannot work it out itself: it runs without node integration, and a File
  // object carries only a name.
  getPathForFile: (file) => {
    try {
      return webUtils.getPathForFile(file);
    } catch {
      return '';
    }
  },
  // Files copied in the OS file manager, as paths, for pasting into a remote
  // directory.
  readClipboardFiles: () => ipcRenderer.invoke('clipboard:readFiles'),
  // Plain clipboard text, for Edit → Paste while an input or the editor has
  // focus. Reading it in the main process avoids Chromium's clipboard-read
  // permission prompt.
  readClipboardText: () => ipcRenderer.invoke('clipboard:readText'),
  // Hands staged local copies to the window manager as a native drag.
  startDrag: (options) => ipcRenderer.invoke('drag:start', options),
  // Existence and kind of local paths, for overwrite prompts and for telling
  // a dropped directory from a dropped file.
  statPaths: (paths) => ipcRenderer.invoke('paths:stat', { paths }),
  minimizeWindow: () => ipcRenderer.invoke('window:minimize'),
  toggleMaximizeWindow: () => ipcRenderer.invoke('window:toggleMaximize'),
  closeWindow: () => ipcRenderer.invoke('window:close'),
  isWindowMaximized: () => ipcRenderer.invoke('window:isMaximized'),
  toggleFullScreen: () => ipcRenderer.invoke('window:toggleFullScreen'),
  toggleDevTools: () => ipcRenderer.invoke('window:toggleDevTools'),
  quitApp: () => ipcRenderer.invoke('app:quit'),
  onWindowStateChange: (callback) => {
    const listener = (_event, windowState) => callback(windowState);
    ipcRenderer.on('window:state', listener);
    return () => ipcRenderer.removeListener('window:state', listener);
  },
});

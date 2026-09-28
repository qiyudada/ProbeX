const { contextBridge, ipcRenderer } = require('electron');

const apiPortArg = process.argv.find((arg) => arg.startsWith('--probex-api-port='));
const apiPort = apiPortArg ? apiPortArg.split('=')[1] : (process.env.PROBEX_APP_PORT || '38471');
const apiTokenArg = process.argv.find((arg) => arg.startsWith('--probex-api-token='));
const apiToken = apiTokenArg ? apiTokenArg.slice('--probex-api-token='.length) : '';
const customTitleBarArg = process.argv.find((arg) => arg.startsWith('--probex-custom-titlebar='));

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
  platform: process.platform,
  hasCustomTitleBar,
  apiBaseUrl: `http://127.0.0.1:${apiPort}`,
  apiToken,
  // Browsers cannot set headers on a WebSocket handshake, so the token rides
  // in the query string here and is checked before the 101 is sent.
  wsUrl: `ws://127.0.0.1:${apiPort}/ws?token=${encodeURIComponent(apiToken)}`,
  showOpenDialog: (options) => ipcRenderer.invoke('dialog:showOpen', options),
  showSaveDialog: (options) => ipcRenderer.invoke('dialog:showSave', options),
  minimizeWindow: () => ipcRenderer.invoke('window:minimize'),
  toggleMaximizeWindow: () => ipcRenderer.invoke('window:toggleMaximize'),
  closeWindow: () => ipcRenderer.invoke('window:close'),
  isWindowMaximized: () => ipcRenderer.invoke('window:isMaximized'),
  onWindowStateChange: (callback) => {
    const listener = (_event, windowState) => callback(windowState);
    ipcRenderer.on('window:state', listener);
    return () => ipcRenderer.removeListener('window:state', listener);
  },
});

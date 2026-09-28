const path = require('path');
const { app, BrowserWindow, ipcMain, dialog, screen } = require('electron');
const { createAppServer } = require('./app-server');

// GNOME sizes window decorations from the GTK theme and offers no per-app
// override, so the Linux window goes frameless and draws its own title bar
// (`.system-menu` in index.html). This flag is the single source of truth for
// that decision — it is passed to the renderer, which shows the bar to match.
const USE_CUSTOM_TITLE_BAR = process.platform === 'linux';

let appServer;

app.commandLine.appendSwitch('disable-frame-rate-limit');

function resolveDesktopIconPath() {
  const candidates = [
    path.join(__dirname, 'assets', 'app-icon.png'),
  ];
  return candidates.find((value) => require('fs').existsSync(value));
}

// The window manager owns the opening size on Linux: a window that asks for
// more than the usable screen is mapped already maximized, so the app used to
// open filling the screen and only shrink on the first Restore click -- which
// lands at 75% of the work area (the size mutter uses when it has no previous
// rect to return to). Asking for that same 75% up front opens the window where
// Restore would leave it, and stays under the work area on any screen.
const DEFAULT_WINDOW_FRACTION = 0.75;

function resolveDefaultWindowSize() {
  const { width, height } = screen.getPrimaryDisplay().workAreaSize;
  return {
    width: Math.floor(width * DEFAULT_WINDOW_FRACTION),
    height: Math.floor(height * DEFAULT_WINDOW_FRACTION),
  };
}

function createMainWindow(apiPort, apiToken) {
  const iconPath = resolveDesktopIconPath();
  const { width, height } = resolveDefaultWindowSize();
  const window = new BrowserWindow({
    width,
    height,
    minWidth: 780,
    minHeight: 520,
    resizable: true,
    frame: !USE_CUSTOM_TITLE_BAR,
    backgroundColor: '#1e1e1e',
    title: 'probeX',
    autoHideMenuBar: true,
    icon: iconPath,
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      additionalArguments: [
        `--probex-api-port=${apiPort}`,
        `--probex-api-token=${apiToken || ''}`,
        `--probex-custom-titlebar=${USE_CUSTOM_TITLE_BAR ? '1' : '0'}`,
        // The version has to be handed over rather than read in the preload: a
        // sandboxed preload cannot `require` a file, and a throw there takes the
        // whole bridge down with it. `app.getVersion()` reads the same
        // package.json the app ships, so that stays the one source of truth.
        `--probex-app-version=${app.getVersion()}`,
      ],
      contextIsolation: true,
      nodeIntegration: false,
    },
  });

  if (USE_CUSTOM_TITLE_BAR) {
    // The window stays resizable, so maximise can also arrive from the window
    // manager or a double-click on the drag region. Report every state change
    // rather than only our own button clicks, or the icon drifts out of sync.
    for (const event of ['maximize', 'unmaximize']) {
      window.on(event, () => {
        if (!window.isDestroyed()) {
          window.webContents.send('window:state', { maximized: window.isMaximized() });
        }
      });
    }
  }

  window.loadFile(path.join(__dirname, 'index.html'));
}

app.whenReady().then(() => {
  ipcMain.handle('dialog:showOpen', async (event, options) => {
    const window = BrowserWindow.fromWebContents(event.sender);
    return dialog.showOpenDialog(window, {
      title: options.title || 'Open File',
      defaultPath: options.defaultPath,
      properties: options.properties || ['openFile'],
      filters: options.filters || [
        { name: 'All Files', extensions: ['*'] },
      ],
    });
  });

  // Register IPC handler for save dialog
  ipcMain.handle('dialog:showSave', async (event, options) => {
    const window = BrowserWindow.fromWebContents(event.sender);
    const result = await dialog.showSaveDialog(window, {
      title: options.title || 'Save File',
      defaultPath: options.defaultPath || 'export.log',
      filters: options.filters || [
        { name: 'Log Files', extensions: ['log'] },
        { name: 'Text Files', extensions: ['txt'] },
        { name: 'All Files', extensions: ['*'] },
      ],
    });
    return result;
  });

  // Window controls for the frameless Linux title bar. Each handler resolves
  // the window from the sender so it stays correct if more windows are added.
  ipcMain.handle('window:minimize', (event) => {
    BrowserWindow.fromWebContents(event.sender)?.minimize();
  });

  ipcMain.handle('window:toggleMaximize', (event) => {
    const window = BrowserWindow.fromWebContents(event.sender);
    if (!window) {
      return;
    }
    if (window.isMaximized()) {
      window.unmaximize();
    } else {
      window.maximize();
    }
    // Deliberately returns nothing: the window manager applies the change
    // asynchronously, so reading isMaximized() here reports the *previous*
    // state. The authoritative new state comes back via `window:state`.
  });

  ipcMain.handle('window:close', (event) => {
    BrowserWindow.fromWebContents(event.sender)?.close();
  });

  ipcMain.handle('window:isMaximized', (event) => Boolean(
    BrowserWindow.fromWebContents(event.sender)?.isMaximized(),
  ));

  appServer = createAppServer({
    userDataPath: app.getPath('userData'),
    resourcesPath: process.resourcesPath,
  });
  appServer.start().then(() => {
    createMainWindow(appServer.port, appServer.token);
  }).catch((error) => {
    console.error(`probeX local API failed to start: ${error.message}`);
    createMainWindow(38471, '');
  });

  app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0) {
      createMainWindow(appServer?.port || 38471, appServer?.token || '');
    }
  });
});

app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') {
    app.quit();
  }
});

app.on('before-quit', () => {
  if (appServer) {
    appServer.stop();
  }
});

const fs = require('fs');
const path = require('path');
const {
  app, BrowserWindow, ipcMain, dialog, screen, clipboard, nativeImage,
} = require('electron');
const { createAppServer, readProfile } = require('./app-server');
// installApplicationMenu replaces Electron's default menu, whose accelerators
// (Ctrl+Q quit, Ctrl+W close, Ctrl+R reload, Ctrl+0/+/- zoom, Ctrl+X/C/V/A) all
// collide with keys a serial terminal has to deliver to the device. The module
// carries the reasoning and is unit-tested; see app-menu.js.
const { installApplicationMenu } = require('./app-menu');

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
  return candidates.find((value) => fs.existsSync(value));
}

// Paths for the files an OS file manager put on the clipboard, so Ctrl+V in the
// remote explorer can upload what the user copied outside the app.
//
// The format differs per platform and none of them is a plain path list: Linux
// and macOS publish `text/uri-list`, Windows publishes a UTF-16 `FileNameW`
// blob. Copied *text* publishes neither, which is how the two are told apart --
// a paste of text must not read as "no files, upload nothing" or as a path.
function readClipboardFilePaths() {
  if (process.platform === 'win32') {
    const buffer = clipboard.readBuffer('FileNameW');
    if (!buffer || buffer.length === 0) {
      return [];
    }
    return buffer.toString('ucs2').split('\0').filter((value) => value.trim());
  }
  const raw = clipboard.read('text/uri-list') || '';
  return raw
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line.startsWith('file://'))
    .map((uri) => {
      try {
        return decodeURIComponent(new URL(uri).pathname);
      } catch {
        return '';
      }
    })
    .filter(Boolean);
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
  const initialTheme = readProfile(app.getPath('userData')).settings.theme;
  const window = new BrowserWindow({
    width,
    height,
    minWidth: 780,
    minHeight: 520,
    resizable: true,
    frame: !USE_CUSTOM_TITLE_BAR,
    backgroundColor: '#070a0d',
    title: 'probeX',
    autoHideMenuBar: true,
    icon: iconPath,
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      additionalArguments: [
        `--probex-initial-theme=${initialTheme}`,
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
  // Before any window exists, so the default menu never gets a chance to
  // register its accelerators on one.
  installApplicationMenu();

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

  ipcMain.handle('clipboard:readFiles', () => readClipboardFilePaths());
  // Plain text for Edit → Paste into a field. The renderer's
  // navigator.clipboard path needs a permission that varies by platform; the
  // main process's clipboard has no such gate.
  ipcMain.handle('clipboard:readText', () => clipboard.readText());

  // File → Quit. Closing the window would also reach app.quit on Linux and
  // Windows (window-all-closed), but this is the explicit exit.
  ipcMain.handle('app:quit', () => app.quit());

  // The renderer has no filesystem access of its own, but it needs to know
  // whether a local path already exists before a download or an upload is
  // allowed to replace it, and whether a dropped path is a directory.
  ipcMain.handle('paths:stat', async (_event, options = {}) => {
    const candidates = Array.isArray(options.paths) ? options.paths : [];
    return Promise.all(candidates.map(async (value) => {
      const filePath = String(value || '');
      try {
        const stats = await fs.promises.stat(filePath);
        return { path: filePath, exists: true, isDir: stats.isDirectory() };
      } catch {
        return { path: filePath, exists: false, isDir: false };
      }
    }));
  });

  // Dragging a remote file out of the window: the OS needs a local file to
  // copy, so the renderer stages the download first and calls this with the
  // staged paths. `startDrag` only takes effect while the mouse is still down,
  // which is why the renderer stages on selection as well.
  ipcMain.handle('drag:start', (event, options = {}) => {
    const candidates = Array.isArray(options.files) ? options.files : [];
    const files = candidates.map(String).filter((value) => value && fs.existsSync(value));
    if (!files.length) {
      return { ok: false, error: 'No staged file to drag.' };
    }
    const iconPath = options.icon || resolveDesktopIconPath();
    event.sender.startDrag({
      files,
      icon: iconPath ? nativeImage.createFromPath(iconPath) : nativeImage.createEmpty(),
    });
    return { ok: true, files };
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

  // View menu. These have no native role the renderer can invoke, so they go
  // through the bridge; `toggleDevTools` matches the accelerator the hidden
  // application menu already binds (Ctrl+Shift+I).
  ipcMain.handle('window:toggleFullScreen', (event) => {
    const window = BrowserWindow.fromWebContents(event.sender);
    if (window) { window.setFullScreen(!window.isFullScreen()); }
  });

  ipcMain.handle('window:toggleDevTools', (event) => {
    BrowserWindow.fromWebContents(event.sender)?.webContents.toggleDevTools();
  });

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

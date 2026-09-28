# Plan — External Editor Integration

Open local files (and staged remote SFTP files) in Linux editors via a configurable
default-editor setting, with auto-detection, fallback, and persistence.

## Architecture decision

The renderer runs with `nodeIntegration: false` / `contextIsolation: true`, so it cannot
run `which` or spawn processes. The **app-server.js** Node backend already owns process
spawning, executable lookup (`findExecutable`), shell quoting (`shellQuote`), and JSON
config persistence (`/api/profile` → `desktop-profile.json`). All editor detection/launch
logic lives there and is exposed as small HTTP endpoints, matching every existing feature
(SSH, SFTP, SMS, hwinfo, …). No changes to `main.js` / `preload.js` are required.

The app's only file list is the remote SFTP explorer, so "Open with…" on a remote file
stages the file to a local temp copy (reusing `sftpRead`) and then opens that local path.
Local paths open directly.

## 1. Backend — `app-server.js`

### New constants & helper (top-level)
- `EDITORS` — canonical detection list `['nano','vi','vim','emacs','gedit','kate','code']`.
- `EDITOR_KIND` — terminal vs gui classification (`nano/vi/vim/nvim/emacs/micro` → `terminal`;
  `gedit/kate/code/code-insiders/subl/atom/gnome-text-editor` → `gui`; unknown → `gui`).
- `TERMINAL_EMULATORS` — `['x-terminal-emulator','gnome-terminal','konsole','xfce4-terminal','xterm','mate-terminal','lxterminal']`.
- `DEFAULT_FALLBACK_CHAIN = ['vim','nano','gedit']`.
- `detectAvailableEditors()` → map name→path using `findExecutable`, plus a module-level
  cache with `detectedAt` timestamp (invalidated after 60s).
- `launchEditorInTerminal(editorPath, filePath)` → pick first available terminal emulator,
  spawn with `-e <shell-quoted cmd>` (or `--`/`-x` for gnome-terminal/xfce4-terminal),
  `detached: true, stdio: 'ignore'`, `.unref()`.
- `resolveEditorForOpen(prefs, requestedName, requestedPath)` → explicit request → default
  → fallback chain, each validated via `findExecutable`/`fs.accessSync`; returns
  `{ name, path, kind }` or throws a clear error.
- `openLocalFileInEditor(filePath, editor)` → validate `fs.existsSync`, then `cp.spawn`:
  terminal editors → new terminal (or direct detached if no emulator); gui → detached
  spawn. Argument arrays (no `shell:true`), so special chars need no manual escaping;
  `shellQuote` used only for the terminal-emulator command string.
- `recordEditorUsage(userDataPath, name)` → prepend to `editor.lastUsed`, dedupe, cap at 3,
  write profile.

### New endpoints (in `routeRequest`, new "External Editor" section)
- `GET /api/editor/detect` → `{ editors:[{name,label,path,available,kind}], terminalEmulator, platform, detectedAt }`.
- `POST /api/editor/test` → body `{ editorPath }`; returns `{ ok, valid, path, isTerminal }`
  (validates executable exists).
- `POST /api/editor/open` → body `{ filePath, editorName?, editorPath?, remotePath?, …sftp }`.
  If `remotePath` present: `sftpRead()` → write to `os.tmpdir()` temp file (keeps basename)
  → open that local path. Validates, resolves editor (with fallback), launches, records
  usage, returns `{ ok, editor, kind, mode, filePath, staged }`. On resolve failure returns
  a 4xx with actionable message + suggestions (detected editors).

### Profile persistence
- `defaultProfile()` gains `editor: { default:'', customPath:'', fallbackChain:['vim','nano','gedit'], lastUsed:[], available:{}, detectedAt:0 }`.
- `sanitizeProfile()` gains `editor: sanitizeEditor(value.editor)` (whitelist names, string
  paths, bounded lastUsed list).

## 2. Frontend — `renderer.js`

### State & refs
- `state.editorPrefs = { default:'', customPath:'', fallbackChain:[...], lastUsed:[], available:{}, detectedAt:0, detecting:false }`.
- `els.*` refs + `refreshSettingsElementRefs()` for the new controls.

### Settings UI (new card in the settings modal, between "Export" and "Highlight Rules")
- `#editor-default-select` dropdown (populated from detected editors + "Custom…").
- `#editor-custom-path` input + `#editor-test-btn` + test status text.
- `#editor-detect-btn` ("Detect Available Editors", shows spinner while running).
- `#editor-availability-list` checklist (✓ installed / ✗ not found / path).
- Change handlers call `saveProfile()`; detection populates both dropdown and checklist.

### Functions
- `detectAvailableEditors()` → `GET /api/editor/detect`, render checklist + dropdown.
- `renderEditorAvailability()` / `populateEditorDefaultSelect()`.
- `openFileInExternalEditor(filePath, editorName)` → `POST /api/editor/open`; toast on
  success, error dialog with suggestions on failure.
- `openRemoteFileInExternalEditor(remotePath, editorName)` → builds SFTP body (reuses
  `editorBuildBody()`/`fxBuildBody()`) + `remotePath`, calls the same endpoint.
- `readEditorSettings()` / `applyEditorPrefs()` wired into `saveProfile()` / `loadProfile()`.
- Toast + error-dialog helpers (new, minimal).

### Context menu
- New `#file-context-menu` element (styled like the existing quick-command context menu),
  with a single "Open with" submenu listing available editors (unavailable ones disabled).
- Attach `contextmenu` listeners to rows in `appendExplorerRows` and `renderFxTree` (files
  only); on select, call `openRemoteFileInExternalEditor`.

## 3. Frontend — `index.html`
- Add the "Editor Preferences" settings card + the `#file-context-menu` element.

## 4. Frontend — `styles.css`
- Styles for the editor settings card, availability checklist, and file context menu
  (reusing existing `.settings-card`, `.compact-input`, `.action-btn`, and context-menu
  patterns).

## 5. Tests — `tests/editor.test.js` (new)
- `detect` returns the canonical editor list with availability flags (fake `vim` on PATH).
- `test` accepts a valid executable path and rejects a bogus one.
- `open` launches a fake GUI editor (`code`) and the editor records the file arg.
- `open` with a missing file returns an error.
- `open` with a bogus editor falls back through the chain / returns suggestions.
- Profile round-trip preserves the `editor` block.

## Notes / trade-offs
- Manual shell escaping is unnecessary for the actual editor spawn (`spawn` arg arrays);
  `shellQuote` is used only for the terminal-emulator `-e` command string.
- Terminal-emulator flag variety (`-e`/`--`/`-x`) is handled per-emulator; the Debian
  `x-terminal-emulator` wrapper is tried first.
- Detection is re-run on demand and cached ~60s; persisted `available` is a reuse hint,
  not authoritative.

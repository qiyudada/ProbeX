# Plan — Explorer-integrated file transfer

Make the sidebar Explorer the main path for moving files to and from a remote host:
right-click menus for download/upload/rename/delete, a multi-selection, a clipboard for
copy/cut/paste, and drag and drop in both directions — while the File Transfer tab keeps
its FTP protocol and manual path entry untouched.

## Architecture decision

The renderer cannot touch the filesystem or the OS clipboard (`nodeIntegration: false`,
`contextIsolation: true`), and the Python CLI had no way to express most of what a
VS Code-style menu offers: `sftp` could `ls` / `upload` / `download` / `delete` a *single*
file and had no `mkdir`, `rename`, `move`, `copy`, or recursion. So the work is in three
layers, in this order:

1. **`src/protocols/sftp_engine.py` + `src/cli.py`** — the capability gap. New verbs and
   a `--recursive`/`--json` on the existing ones.
2. **`app/desktop/app-server.js`** — HTTP routes, one per verb, returning what the
   renderer needs to report (a resulting path, a stage directory), not a text listing.
3. **`app/desktop/renderer.js` / `index.html` / `styles.css`** — selection, menu, modal,
   clipboard, drag and drop.
4. **`app/desktop/main.js` / `preload.js`** — the three things only the main process can
   do: read a dropped `File`'s real path, read the OS clipboard's file list, start a
   native drag, and `stat` a local path.

The transfer commands themselves still go through `runCli`, so a remote operation behaves
identically whether it started from the menu, the keyboard, or a drag.

## 1. Backend capabilities — `sftp_engine.py` / `cli.py`

Three tiers, in order, for every operation:

| Tier | When | How |
| --- | --- | --- |
| `ssh -S` | the app has a live SSH session (ControlMaster socket) | shell semantics: `mkdir -p`, `mv -f`, `cp -r`, `rm -rf` |
| paramiko | credentials were given, no socket | SFTP primitives over one connection |
| native `sftp` batch | neither | batched `put` / `get` / `rm`, chunked 64 commands per process |

New public API on `SftpEngine`:

- `upload(local, remote, recursive=False)` / `download(remote, local, recursive=False)` —
  a directory walks the tree and batches `put`/`get`; a paramiko run does it over one
  connection instead of one process per file.
- `delete(path, recursive=False)` — `rm -rf` over the socket, otherwise a deepest-first
  `rm` batch followed by `rmdir`.
- `mkdir(path, parents=False)`, `rename(old, new)`, `move(old, new, recursive=False)`,
  `copy(src, dst, recursive=False)`.
- `_remote_is_dir(path)` — lists the *parent*: listing the path itself cannot tell a file
  from a directory.

CLI: `sftp mkdir|rename|move|copy` plus `--recursive/-r` and `--json` on the verbs that
take them. `--json` prints the resulting path (`path` / `fromPath` / `toPath`) because the
renderer reports these as toasts, not as a listing to print.

## 2. HTTP routes — `app-server.js`

`/api/sftp/mkdir|rename|move|copy` plus `/api/sftp/stage`. `recursive` is wired into the
existing upload/download/delete routes. `mkdir` defaults to `--parents` (a menu-created
folder is one path segment, and creating a parent that is already there is not an error).

`/api/sftp/stage` exists for drag-out: the gesture is already under way by the time the OS
asks for a file, so the renderer stages local copies *first* and starts the native drag
from the staged paths. Each call gets its own `mkdtemp`, basenames that collide are
suffixed `2-name`, and directories stage recursively. Stages older than an hour are
pruned on the next call.

## 3. Main process — `main.js` / `preload.js`

| Bridge | Why it has to be here |
| --- | --- |
| `getPathForFile(file)` | a dropped `File` carries only a name; `webUtils.getPathForFile` is the only way to the real path |
| `readClipboardFiles()` | the OS clipboard's file list is a native format (`text/uri-list`, or `FileNameW` on Windows) |
| `startDrag({ files, icon })` | a native drag can only be started from the main process, and the icon must be a `NativeImage` |
| `statPaths(paths)` | overwrite prompts and "is this dropped path a folder" need `fs.stat`, which the renderer does not have |

## 4. Renderer — selection, menu, operations, drops

**Selection.** `state.explorer.selectedPaths: Set` plus `anchorPath`, and `flat`/`index`
rebuilt on *every* render pass (they describe what is on screen now; the index is also what
batch actions read, so a row that folded away is simply not in the next action's list).
Click selects, Ctrl/Shift-click extend, Ctrl+A selects the visible rows, arrows walk the
list, F2 renames, Delete removes, Escape clears.

**Menu.** `showFileContextMenu` became a spec list rendered as one menu, with two shapes:
an entry menu (Download / Upload here / New / Open with… / Cut / Copy / Paste / Copy Path /
Rename / Delete) and a blank-area menu (Upload / New / Paste / Select All / Refresh).
Right-clicking outside the selection selects that row first, so the menu always describes
what it will act on, and the labels say "Download 2 items" when the action is a batch.

The menu is the *only* path into these operations: the explorer has no New Folder / Upload
/ Download button row, so a narrow sidebar keeps its height for the tree. The idle status
line names the gesture ("right-click for actions"), which is the only thing that points at
the menu now that no button does.

**Modal.** Electron renderers have no `window.prompt`, so `#explorer-input-modal` stands in
for New Folder / New File / Rename. Names with `/`, `\` or a reserved `.`/`..` are refused
in the modal, before any request.

**Clipboard.** In-app copy/cut holds *remote* paths (`{mode, paths, dir}`); paste from the
OS file manager holds *local* ones, read on demand through `readClipboardFiles`. A paste
tries the in-app clipboard first and uploads the OS files when it is empty — the two must
never be confused, or a file meant to be copied in would be moved on the server.

**Drag and drop.**

| Gesture | Carries | Result |
| --- | --- | --- |
| row → row (internal) | remote paths in `application/x-probex-explorer` | move, or **copy** with Ctrl/Alt |
| row → blank tree area | same | same, into the browsed folder |
| OS file manager → row or blank tree | local `File`s, via `getPathForFile` | upload (recursive for dropped directories) |
| row → outside the window | staged local copies, via `startDrag` | the OS copies the file where it was dropped |

Drag-out is the one piece with a real limit: the copies must exist before `startDrag` runs.
So files at or under the per-file cap (`explorerDragStageMb`, default 16 MB) are staged on
*selection*, in the background, and the download for a directory waits until the drag
actually starts. Above the cap, or with the setting at 0, the Download item is the way out.

**Status line.** `#explorer-status` replaces the old reliance on the File Transfer tab's
output boxes: it reports the selection (`2 of 5 selected`), per-item progress during a batch
(`Uploading 2/3 · notes.txt`), the clipboard, and the last error. Operations are serialized
— one `explorerRun` at a time — because each CLI call is its own process and two batches
over the same directory would interleave their listings.

**What did not change.** The File Transfer tab keeps its FTP protocol, manual paths, and
output boxes. Its SFTP upload/download/delete forms now carry `recursive` when the path is
a directory, but nothing about the tab's layout or flow moved.

## Verification

- `python -m pytest tests/test_protocol_tools.py` — the engine's three tiers, the file
  directory chains, deepest-first ordering for recursive delete, tree mirroring for
  recursive transfer, and the CLI's `--json` output.
- `node --test app/desktop/tests/*.test.js` — the routes' argv order, flags, and parsed
  JSON, plus the `explorerDragStageMb` clamp (0 is meaningful: it turns staging off).
- `DISPLAY=:0 ELECTRON_RUN_AS_NODE= ./node_modules/electron/dist/electron --no-sandbox \
   --disable-gpu scripts/verify-explorer-xfer.cjs` — the real renderer, driven through a
  stubbed `fetch` and preload bridge: what a browsing pass paints, what each click gesture
  selects, that the menu fits at the window's corner, that the modal returns a name and
  refuses a bad one, that an internal drag carries remote paths and an OS drop does not,
  and that each menu item reaches the route it names.

## Settings

`explorerDragStageMb` (Settings → File Explorer, 0–512 MB, default 16) is the only new
setting, wired like `trackWindowSize`: renderer ref → change handler → `readAppSettings`
(load-bearing, since `saveProfile` replaces `settings` wholesale) → `applyAppSettings` →
server default + `clampExplorerDragStageMb`. Changing it drops the stages fetched under
the old cap.

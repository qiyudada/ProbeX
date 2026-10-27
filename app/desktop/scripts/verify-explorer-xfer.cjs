// Drives the explorer's file-transfer UI in the real Electron renderer.
//
// What is worth checking here is behaviour a jsdom test cannot see: that the
// rows a browsing pass paints carry the depth/selection the click handlers
// assume, that the custom context menu fits inside the window, that the
// prompt modal actually returns a name to the operation that asked for it, and
// that a drag carries remote paths (an in-app move/copy) rather than local
// ones (an upload) when the gesture started on a remote row.
//
//   DISPLAY=:0 ELECTRON_RUN_AS_NODE= ./node_modules/electron/dist/electron \
//     --no-sandbox --disable-gpu scripts/verify-explorer-xfer.cjs
//
// Output path comes from EXPLORER_XFER_OUT (never argv: electron eats its own
// flags ahead of the script path).

const { app, BrowserWindow } = require('electron');
const fs = require('fs');
const path = require('path');

const outPath = process.env.EXPLORER_XFER_OUT || '/tmp/explorer-xfer.json';
app.on('window-all-closed', () => {});

// The stub the probe installs: a fake SFTP server plus the preload bridge, so
// the renderer's own code paths run unchanged and every request is recorded.
// `state`/`explorerBrowse` are bare globals on purpose: renderer.js is a
// classic script, so its top-level bindings are in the shared global scope.
const SETUP = `(() => {
  const FAKE = {
    '/probe': [
      { path: '/probe/src', isDir: true, size: null },
      { path: '/probe/notes.txt', isDir: false, size: 1200 },
      { path: '/probe/data.bin', isDir: false, size: 4096 },
      { path: '/probe/huge.iso', isDir: false, size: 40 * 1024 * 1024 },
      { path: '/probe/dst', isDir: true, size: null },
    ],
    '/probe/src': [{ path: '/probe/src/main.c', isDir: false, size: 300 }],
    '/probe/dst': [{ path: '/probe/dst/notes.txt', isDir: false, size: 700 }],
  };
  const calls = [];
  window.__probe = { calls, confirms: [], dialogs: [] };

  const json = (payload) => ({ ok: true, status: 200, json: async () => payload });
  window.fetch = async (url, options) => {
    const route = String(url).slice(String(url).indexOf('/api/'));
    const body = options && options.body ? JSON.parse(options.body) : {};
    calls.push({ route, body });
    if (route === '/api/sftp/list') {
      return json({ ok: true, path: body.path, entries: FAKE[body.path] || [] });
    }
    if (route === '/api/sftp/mkdir') {
      return json({ ok: true, path: body.remotePath, parents: body.parents !== false });
    }
    if (route === '/api/sftp/rename' || route === '/api/sftp/move' || route === '/api/sftp/copy') {
      return json({ ok: true, fromPath: body.remotePath, toPath: body.newPath });
    }
    if (route === '/api/sftp/stage') {
      return json({
        ok: true,
        stageDir: '/tmp/stage',
        localPaths: (body.items || []).map((item) => '/tmp/stage/' + item.remotePath.split('/').pop()),
      });
    }
    return json({ ok: true, output: 'done' });
  };

  window.confirm = (message) => { window.__probe.confirms.push(String(message)); return true; };
  window.probexDesktop = {
    apiBaseUrl: 'http://127.0.0.1:1',
    showOpenDialog: async (options) => {
      window.__probe.dialogs.push({ kind: 'open', options });
      return { filePaths: (options.properties || []).includes('openDirectory') ? ['/tmp/local-dir'] : ['/tmp/local-file.bin'] };
    },
    showSaveDialog: async (options) => {
      window.__probe.dialogs.push({ kind: 'save', options });
      return { filePath: '/tmp/local-saved.bin' };
    },
    statPaths: async (paths) => paths.map((p) => ({ path: p, exists: false, isDir: false })),
    getPathForFile: () => '',
    startDrag: async (options) => { window.__probe.dragOut = options; return { ok: true, files: options.files }; },
    readClipboardFiles: async () => window.__probe.osFiles || [],
  };

  state.profile = { settings: { explorerDragStageMb: 16 } };
  document.getElementById('fx-host').value = 'explorer.test';
  document.getElementById('explorer-path').value = '/probe';
  document.getElementById('sidebar-explorer').classList.remove('is-collapsed');
  return true;
})()`;

// Injected into the probes that measure: the renderer side needs its own copy.
const SHAPE_SRC = `const shape = (node) => {
  const r = node.getBoundingClientRect();
  return {
    text: node.textContent.trim(),
    x: Math.round(r.x), y: Math.round(r.y),
    w: Math.round(r.width), h: Math.round(r.height),
  };
};`;

// Stage 1: a browsing pass, then the selection gestures over the rows it drew.
const BROWSE = `(async () => {
${SHAPE_SRC}
  const { explorer, ui } = {};
  await explorerBrowse('/probe');
  const rows = () => Array.from(document.querySelectorAll('#explorer-tree .explorer-row'));
  const describe = () => rows().map((row) => ({
    name: row.querySelector('.explorer-name').textContent,
    path: row.dataset.path,
    depth: row.style.getPropertyValue('--depth'),
    selected: row.classList.contains('is-selected'),
    aria: row.getAttribute('aria-selected'),
    draggable: row.draggable,
    y: Math.round(row.getBoundingClientRect().y),
  }));
  const out = {};
  out.rows = describe();
  out.status = shape(document.getElementById('explorer-status'));
  const tree = shape(document.getElementById('explorer-tree'));
  out.tree = tree;
  out.statusBelowTree = out.status.y >= tree.y + tree.h - 1;

  const click = (index, init) => rows()[index].dispatchEvent(new MouseEvent('click', Object.assign({ bubbles: true }, init)));
  click(1);
  out.afterClick = { selected: describe().filter((r) => r.selected).map((r) => r.name), status: document.getElementById('explorer-status').textContent };
  click(2, { ctrlKey: true });
  out.afterCtrlClick = { selected: describe().filter((r) => r.selected).map((r) => r.name), status: document.getElementById('explorer-status').textContent };
  click(3, { shiftKey: true });
  out.afterShiftClick = { selected: describe().filter((r) => r.selected).map((r) => r.name), status: document.getElementById('explorer-status').textContent };

  document.getElementById('explorer-tree').dispatchEvent(new KeyboardEvent('keydown', { key: 'a', ctrlKey: true, bubbles: true }));
  out.afterSelectAll = { selected: describe().filter((r) => r.selected).length, status: document.getElementById('explorer-status').textContent };

  // An expanded child row: the tree re-renders on every toggle, and the
  // selection has to survive that.
  const srcRow = rows().find((row) => row.dataset.path === '/probe/src');
  srcRow.dispatchEvent(new MouseEvent('click', { bubbles: true }));
  await new Promise((r) => setTimeout(r, 30));
  out.afterExpand = { selected: describe().filter((r) => r.selected).map((r) => r.name), rows: describe().map((r) => r.name) };

  const beforeArrow = { selectedPath: state.explorer.selectedPath, flat: state.explorer.flat.slice() };
  document.getElementById('explorer-tree').dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true }));
  const moved = describe().filter((r) => r.selected);
  const afterArrow = { selectedPath: state.explorer.selectedPath, selected: Array.from(state.explorer.selectedPaths) };
  document.getElementById('explorer-tree').dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
  out.afterArrowDown = {
    selected: moved.map((r) => r.name),
    afterEscape: describe().filter((r) => r.selected).length,
    beforeArrow,
    afterArrow,
  };
  // Clicking a folder row also makes it the browsed folder (the sidebar path
  // field follows the selection), so the stages after this one start from the
  // parent again.
  document.getElementById('explorer-path').value = '/probe';
  await explorerBrowse('/probe');
  return out;
})()`;

// Stage 2: the menus. Geometry matters because the menu is fixed-positioned by
// hand, and the labels are what tells the user a batch action is a batch.
const MENUS = `(() => {
${SHAPE_SRC}
  const out = {};
  const menu = document.getElementById('file-context-menu');
  const rows = () => Array.from(document.querySelectorAll('#explorer-tree .explorer-row'));
  const openOn = (index, x, y) => rows()[index].dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, clientX: x, clientY: y }));
  const items = () => Array.from(menu.querySelectorAll('.file-context-menu-item')).map((item) => ({
    label: item.firstChild.textContent.trim(),
    hint: (item.querySelector('.file-context-menu-hint') || {}).textContent || '',
    disabled: item.disabled,
    danger: item.classList.contains('is-danger'),
  }));
  const rect = () => {
    const r = menu.getBoundingClientRect();
    return { x: Math.round(r.x), y: Math.round(r.y), w: Math.round(r.width), h: Math.round(r.height) };
  };

  openOn(1, 60, 200);
  out.fileMenu = { items: items(), rect: rect(), hidden: menu.classList.contains('hidden') };
  out.fileMenuFits = out.fileMenu.rect.x >= 0 && out.fileMenu.rect.y >= 0
    && out.fileMenu.rect.x + out.fileMenu.rect.w <= window.innerWidth
    && out.fileMenu.rect.y + out.fileMenu.rect.h <= window.innerHeight;
  document.body.dispatchEvent(new MouseEvent('click', { bubbles: true }));
  out.fileMenuDismissed = menu.classList.contains('hidden');

  // Multi-select: the labels have to say how many entries they cover.
  rows()[1].dispatchEvent(new MouseEvent('click', { bubbles: true }));
  rows()[2].dispatchEvent(new MouseEvent('click', { bubbles: true, ctrlKey: true }));
  openOn(2, 60, 200);
  out.batchMenu = { items: items().filter((item) => /Download|Delete|Rename/.test(item.label)) };
  document.body.dispatchEvent(new MouseEvent('click', { bubbles: true }));

  // Near the bottom-right corner, where a hand-placed menu overflows.
  openOn(1, window.innerWidth - 4, window.innerHeight - 4);
  const corner = rect();
  out.cornerMenu = { rect: corner, fits: corner.x + corner.w <= window.innerWidth && corner.y + corner.h <= window.innerHeight };
  document.body.dispatchEvent(new MouseEvent('click', { bubbles: true }));

  // Blank area: the folder-level actions, and Paste reflecting the clipboard.
  document.querySelector('#explorer-tree .explorer-empty, #explorer-tree').dispatchEvent(
    new MouseEvent('contextmenu', { bubbles: true, clientX: 40, clientY: 260 }));
  out.backgroundMenu = { items: items(), rect: rect() };
  document.body.dispatchEvent(new MouseEvent('click', { bubbles: true }));

  explorerSetClipboard('copy', explorerSelectedEntries());
  document.getElementById('explorer-tree').dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, clientX: 40, clientY: 260 }));
  out.backgroundMenuWithClipboard = { items: items().filter((item) => /Paste/.test(item.label)) };
  out.clipboardStatus = document.getElementById('explorer-status').textContent;
  document.body.dispatchEvent(new MouseEvent('click', { bubbles: true }));
  return out;
})()`;

// Stage 3: create / rename through the modal, which is the piece that has no
// counterpart in the browser (there is no window.prompt in Electron).
const CREATE = `(async () => {
${SHAPE_SRC}
  const out = {};
  const field = document.getElementById('explorer-input-field');
  const modal = document.getElementById('explorer-input-modal');
  const calls = window.__probe.calls;
  const since = () => calls.slice(out.mark || 0);

  out.mark = calls.length;
  const creating = explorerCreateEntry('/probe', 'dir');
  await new Promise((r) => setTimeout(r, 20));
  out.modal = {
    open: !modal.classList.contains('hidden'),
    label: document.getElementById('explorer-input-label').textContent,
    title: document.getElementById('explorer-input-title').textContent,
    confirm: document.getElementById('explorer-input-confirm').textContent,
    focused: document.activeElement === field,
    rect: shape(modal.querySelector('.settings-window')),
  };
  // A name with a separator is rejected in the modal, not on the server.
  field.value = 'a/b';
  document.getElementById('explorer-input-confirm').dispatchEvent(new MouseEvent('click', { bubbles: true }));
  out.rejected = { error: document.getElementById('explorer-input-error').textContent, stillOpen: !modal.classList.contains('hidden') };
  field.value = 'newdir';
  document.getElementById('explorer-input-confirm').dispatchEvent(new MouseEvent('click', { bubbles: true }));
  out.created = await creating;
  out.closed = modal.classList.contains('hidden');
  out.createCalls = since().map((call) => ({ route: call.route, remotePath: call.body.remotePath, parents: call.body.parents }));

  // Escape cancels and leaves nothing behind.
  out.mark = calls.length;
  const cancelling = explorerCreateEntry('/probe', 'file');
  await new Promise((r) => setTimeout(r, 20));
  field.value = 'abandoned.txt';
  field.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
  out.cancelled = await cancelling;
  out.cancelCalls = since().length;
  out.cancelClosed = modal.classList.contains('hidden');

  // F2 renames the selected row, pre-filled with its current name.
  out.mark = calls.length;
  const rows = () => Array.from(document.querySelectorAll('#explorer-tree .explorer-row'));
  const notes = rows().find((row) => row.dataset.path === '/probe/notes.txt');
  notes.dispatchEvent(new MouseEvent('click', { bubbles: true }));
  notes.dispatchEvent(new KeyboardEvent('keydown', { key: 'F2', bubbles: true }));
  await new Promise((r) => setTimeout(r, 20));
  out.renameModal = { open: !modal.classList.contains('hidden'), value: field.value, title: document.getElementById('explorer-input-title').textContent };
  field.value = 'readme.md';
  field.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
  await new Promise((r) => setTimeout(r, 60));
  out.renameCalls = since().filter((call) => call.route === '/api/sftp/rename')
    .map((call) => ({ remotePath: call.body.remotePath, newPath: call.body.newPath }));
  out.renameStatus = document.getElementById('explorer-status').textContent;
  return out;
})()`;

// Stage 4: an in-app drag carries remote paths; a drop from the OS file
// manager carries local ones. Conflating them would move a file the user
// meant to copy in, or upload a staged temp copy over its own source.
const DRAG = `(async () => {
  const out = {};
  const calls = window.__probe.calls;
  const rows = () => Array.from(document.querySelectorAll('#explorer-tree .explorer-row'));
  const rowFor = (p) => rows().find((row) => row.dataset.path === p);
  const dt = () => new DataTransfer();

  // Drag-out staging: only entries under the per-file cap are pre-fetched.
  const notes = { path: '/probe/notes.txt', isDir: false, size: 1200 };
  const huge = { path: '/probe/huge.iso', isDir: false, size: 40 * 1024 * 1024 };
  const before = calls.length;
  await stageExplorerDragOut([notes, huge]);
  out.staged = { calls: calls.slice(before).map((call) => call.route), cap: explorerDragStageBytes() };
  out.stagedPaths = Array.from(state.explorer.dragStage.keys());

  // A selection change kicks the same staging off in the background.
  const data = dt();
  rowFor('/probe/notes.txt').dispatchEvent(new DragEvent('dragstart', { bubbles: true, dataTransfer: data }));
  out.dragPayload = data.getData('application/x-probex-explorer');
  out.textPayload = data.getData('text/plain');

  const dstRow = rowFor('/probe/dst');
  dstRow.dispatchEvent(new DragEvent('dragover', { bubbles: true, dataTransfer: dt(), ctrlKey: true }));
  out.dropTargetMarked = dstRow.classList.contains('is-drop-target');

  const copyData = dt();
  copyData.setData('application/x-probex-explorer', JSON.stringify({ paths: ['/probe/notes.txt'] }));
  const mark = calls.length;
  dstRow.dispatchEvent(new DragEvent('drop', { bubbles: true, dataTransfer: copyData, ctrlKey: true }));
  await new Promise((r) => setTimeout(r, 80));
  out.ctrlDrop = {
    calls: calls.slice(mark).filter((call) => /move|copy/.test(call.route))
      .map((call) => ({ route: call.route, from: call.body.remotePath, to: call.body.newPath, recursive: call.body.recursive })),
    targetCleared: !dstRow.classList.contains('is-drop-target'),
    confirm: window.__probe.confirms.slice(-1)[0] || '',
    status: document.getElementById('explorer-status').textContent,
  };

  const moveData = dt();
  moveData.setData('application/x-probex-explorer', JSON.stringify({ paths: ['/probe/data.bin'] }));
  const mark2 = calls.length;
  rowFor('/probe/src').dispatchEvent(new DragEvent('drop', { bubbles: true, dataTransfer: moveData }));
  await new Promise((r) => setTimeout(r, 80));
  out.plainDrop = calls.slice(mark2).filter((call) => /move|copy/.test(call.route))
    .map((call) => ({ route: call.route, from: call.body.remotePath, to: call.body.newPath }));

  // A drop from outside the window: local file objects, no internal payload.
  const osData = dt();
  osData.items.add(new File(['x'], 'from-os.bin'));
  const mark3 = calls.length;
  document.getElementById('explorer-tree').dispatchEvent(new DragEvent('drop', { bubbles: true, dataTransfer: osData }));
  await new Promise((r) => setTimeout(r, 80));
  out.osDrop = { calls: calls.slice(mark3).map((call) => call.route), note: 'getPathForFile stubbed empty: no upload expected' };
  return out;
})()`;

// Stage 5: the menu, which is the only path into these operations now that the
// explorer has no button row. Each pick is a real click on a real menu item, so
// this covers the whole gesture: right-click a row or the blank area, then the
// item that names the action.
const MENU_ACTIONS = `(async () => {
  const out = {};
  const calls = window.__probe.calls;
  const menu = document.getElementById('file-context-menu');
  const rows = () => Array.from(document.querySelectorAll('#explorer-tree .explorer-row'));
  const row = (path) => rows().find((candidate) => candidate.dataset.path === path);

  const pick = (target, label) => {
    const node = target === null ? document.getElementById('explorer-tree') : row(target);
    node.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, clientX: 60, clientY: 200 }));
    const item = Array.from(menu.querySelectorAll('.file-context-menu-item'))
      .find((candidate) => candidate.firstChild.textContent.trim() === label);
    if (!item) throw new Error('no menu item named ' + label + ' for ' + target);
    item.click();
  };

  row('/probe/data.bin').dispatchEvent(new MouseEvent('click', { bubbles: true }));

  let mark = calls.length;
  pick('/probe/data.bin', 'Upload Files…');
  await new Promise((r) => setTimeout(r, 80));
  out.upload = { calls: calls.slice(mark).map((call) => ({ route: call.route, remotePath: call.body.remotePath, local: call.body.localPath, recursive: call.body.recursive })), dialogs: window.__probe.dialogs.slice(-1) };

  mark = calls.length;
  pick('/probe/data.bin', 'Download…');
  await new Promise((r) => setTimeout(r, 80));
  out.download = { calls: calls.slice(mark).map((call) => ({ route: call.route, remotePath: call.body.remotePath, local: call.body.localPath })), dialogs: window.__probe.dialogs.slice(-1) };

  // Creating needs no selection: the blank-area menu carries it too.
  mark = calls.length;
  pick(null, 'New Folder…');
  await new Promise((r) => setTimeout(r, 40));
  out.newFolder = {
    modalOpen: !document.getElementById('explorer-input-modal').classList.contains('hidden'),
    label: document.getElementById('explorer-input-label').textContent.trim(),
  };
  document.getElementById('explorer-input-cancel').click();

  // Deleting asks first, and a declined prompt stops the call.
  window.confirm = () => false;
  mark = calls.length;
  await explorerDeleteEntries([{ path: '/probe/data.bin', isDir: false, size: 4096 }]);
  out.declinedDelete = { calls: calls.slice(mark).length, status: document.getElementById('explorer-status').textContent };
  window.confirm = (message) => { window.__probe.confirms.push(String(message)); return true; };
  window.__probe.confirms.length = 0;
  mark = calls.length;
  await explorerDeleteEntries([{ path: '/probe/data.bin', isDir: false, size: 4096 }]);
  out.delete = {
    calls: calls.slice(mark).filter((call) => call.route === '/api/sftp/delete')
      .map((call) => ({ remotePath: call.body.remotePath, recursive: call.body.recursive })),
    confirmText: window.__probe.confirms[0] || '',
    status: document.getElementById('explorer-status').textContent,
  };
  return out;
})()`;

// Stage 6: paste from the OS file manager. The in-app clipboard holds remote
// paths and this holds local ones, so the two must not be confused: pasting a
// file copied on the desktop uploads it, and it must not appear to be a remote
// move.
const CLIPBOARD = `(async () => {
  const out = {};
  const calls = window.__probe.calls;
  const menu = document.getElementById('file-context-menu');
  state.explorer.clipboard = null;
  window.__probe.osFiles = ['/tmp/os-copied.bin'];

  // The paste item can only be corrected once the clipboard has been read, so
  // it starts disabled and is patched a moment after the menu paints.
  document.getElementById('explorer-tree').dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, clientX: 40, clientY: 260 }));
  const pasteItem = () => Array.from(menu.querySelectorAll('.file-context-menu-item'))
    .find((item) => /Paste/.test(item.firstChild.textContent));
  out.beforeRead = { label: pasteItem()?.firstChild.textContent, disabled: pasteItem()?.disabled };
  await new Promise((r) => setTimeout(r, 60));
  out.afterRead = { label: pasteItem()?.firstChild.textContent, disabled: pasteItem()?.disabled };
  document.body.dispatchEvent(new MouseEvent('click', { bubbles: true }));

  const mark = calls.length;
  await explorerPasteInto('/probe');
  out.paste = calls.slice(mark).map((call) => ({ route: call.route, remotePath: call.body.remotePath, local: call.body.localPath, recursive: call.body.recursive }));
  out.status = document.getElementById('explorer-status').textContent;
  return out;
})()`;

function runChecks(data) {
  const checks = [];
  const check = (name, passed, detail) => checks.push({ name, passed: Boolean(passed), detail });

  const b = data.browse;
  check('a browsing pass paints every entry', b.rows.length === 5, JSON.stringify(b.rows.map((r) => r.name)));
  check('the folder row is drawn as a folder', b.rows[0].depth === '0' && b.rows[0].draggable === true);
  check('an expanded child is one level deeper', b.afterExpand.rows.length === 6, JSON.stringify(b.afterExpand.rows));
  check('the status line sits under the tree', b.statusBelowTree, JSON.stringify({ tree: b.tree, status: b.status }));
  check('a plain click selects one row', b.afterClick.selected.length === 1 && b.afterClick.selected[0] === 'notes.txt', JSON.stringify(b.afterClick));
  check('ctrl-click adds to the selection', b.afterCtrlClick.selected.length === 2, JSON.stringify(b.afterCtrlClick));
  check('the batch status line counts the selection', /2 of 5 selected/.test(b.afterCtrlClick.status), b.afterCtrlClick.status);
  // The anchor moves with every click, so the range runs from the last one.
  check('shift-click extends from the last click', b.afterShiftClick.selected.length === 2
    && b.afterShiftClick.selected.includes('huge.iso'), JSON.stringify(b.afterShiftClick));
  check('ctrl+A selects the visible rows', b.afterSelectAll.selected === 5, JSON.stringify(b.afterSelectAll));
  check('the selection survives a re-render', b.afterExpand.selected.includes('src'), JSON.stringify(b.afterExpand));
  check('arrow-down moves the selection', b.afterArrowDown.selected.includes('main.c'), JSON.stringify(b.afterArrowDown));
  check('escape clears the selection', b.afterArrowDown.afterEscape === 0);

  const m = data.menus;
  const labels = m.fileMenu.items.map((i) => i.label);
  check('the file menu offers the full action set',
    ['Download…', 'Upload Files…', 'Upload Folder…', 'New Folder…', 'New File…', 'Copy', 'Cut', 'Paste', 'Copy Path', 'Rename…', 'Delete'].every((l) => labels.includes(l)),
    JSON.stringify(labels));
  check('the menu is on screen', !m.fileMenu.hidden && m.fileMenuFits, JSON.stringify(m.fileMenu.rect));
  check('a click elsewhere dismisses it', m.fileMenuDismissed);
  check('the batch menu names its batch',
    m.batchMenu.items.some((i) => /Download 2 items/.test(i.label)) && m.batchMenu.items.some((i) => /Delete 2 items/.test(i.label)),
    JSON.stringify(m.batchMenu.items));
  check('rename is disabled for a batch', m.batchMenu.items.some((i) => /Rename/.test(i.label) && i.disabled), JSON.stringify(m.batchMenu.items));
  check('delete is marked dangerous', m.fileMenu.items.some((i) => i.label === 'Delete' && i.danger));
  check('the corner menu is pulled back inside the window', m.cornerMenu.fits, JSON.stringify(m.cornerMenu.rect));
  check('the background menu has folder actions',
    m.backgroundMenu.items.some((i) => i.label === 'New Folder…') && m.backgroundMenu.items.some((i) => i.label === 'Download This Folder…'),
    JSON.stringify(m.backgroundMenu.items.map((i) => i.label)));
  check('paste is disabled with an empty clipboard', m.backgroundMenu.items.some((i) => i.label === 'Paste' && i.disabled));
  check('paste counts the clipboard once it is filled', /Paste \d+ item/.test(m.backgroundMenuWithClipboard.items[0]?.label || ''), JSON.stringify(m.backgroundMenuWithClipboard.items));
  check('the clipboard is reported in the status line', /copied/.test(m.clipboardStatus), m.clipboardStatus);

  const c = data.create;
  check('new folder opens the modal', c.modal.open && c.modal.label === 'New Folder' && c.modal.confirm === 'Create', JSON.stringify(c.modal));
  check('the modal is focused for typing', c.modal.focused);
  check('the modal fits the window', c.modal.rect.w <= 1680 && c.modal.rect.h < 200, JSON.stringify(c.modal.rect));
  check('a name with a separator is refused', /cannot contain/.test(c.rejected.error) && c.rejected.stillOpen, JSON.stringify(c.rejected));
  check('the created folder goes to the typed path',
    c.createCalls.some((call) => call.route === '/api/sftp/mkdir' && call.remotePath === '/probe/newdir' && call.parents === false),
    JSON.stringify(c.createCalls));
  check('the modal closes once the name is taken', c.closed);
  check('escape cancels without a call', !c.cancelled && c.cancelCalls === 0 && c.cancelClosed, JSON.stringify({ cancelled: c.cancelled, cancelCalls: c.cancelCalls }));
  check('F2 pre-fills the current name', c.renameModal.open && c.renameModal.value === 'notes.txt', JSON.stringify(c.renameModal));
  check('the rename goes to the sibling path',
    c.renameCalls.some((call) => call.remotePath === '/probe/notes.txt' && call.newPath === '/probe/readme.md'),
    JSON.stringify(c.renameCalls));

  const d = data.drag;
  check('a small file is staged for drag-out', d.staged.calls.includes('/api/sftp/stage') && d.stagedPaths.includes('/probe/notes.txt'), JSON.stringify(d.staged));
  check('an oversized file is left to the Download item', !d.stagedPaths.includes('/probe/huge.iso'), JSON.stringify(d.stagedPaths));
  check('a drag carries the remote paths',
    JSON.parse(d.dragPayload || '{}').paths?.[0] === '/probe/notes.txt' && d.textPayload === '/probe/notes.txt',
    JSON.stringify({ payload: d.dragPayload, text: d.textPayload }));
  check('a folder row marks itself as a drop target', d.dropTargetMarked);
  check('ctrl-drop copies with the recursive flag',
    d.ctrlDrop.calls.length === 1 && d.ctrlDrop.calls[0].route === '/api/sftp/copy'
    && d.ctrlDrop.calls[0].to === '/probe/dst/notes.txt' && d.ctrlDrop.calls[0].recursive === true,
    JSON.stringify(d.ctrlDrop));
  check('the drop target mark is cleared', d.ctrlDrop.targetCleared);
  check('the copy drop lands next to the clashing name',
    d.ctrlDrop.calls[0]?.to === '/probe/dst/notes.txt', JSON.stringify(d.ctrlDrop.calls));
  check('an existing name is confirmed before it is replaced', /already contains/.test(d.ctrlDrop.confirm), d.ctrlDrop.confirm);
  check('a plain drop moves the entry',
    d.plainDrop.length === 1 && d.plainDrop[0].route === '/api/sftp/move' && d.plainDrop[0].to === '/probe/src/data.bin',
    JSON.stringify(d.plainDrop));
  check('a drop with no readable local path uploads nothing', d.osDrop.calls.length === 0, JSON.stringify(d.osDrop.calls));

  const t = data.menuActions;
  const upload = t.upload.calls.find((call) => call.route === '/api/sftp/upload') || {};
  check('the Upload Files item targets the folder holding the entry',
    upload.remotePath === '/probe/local-file.bin' && upload.local === '/tmp/local-file.bin' && upload.recursive === false,
    JSON.stringify(t.upload));
  check('the upload asks for files, not folders', t.upload.dialogs[0]?.options.properties.includes('openFile'));
  const download = t.download.calls.find((call) => call.route === '/api/sftp/download') || {};
  check('the Download item saves the selected file',
    download.remotePath === '/probe/data.bin' && download.local === '/tmp/local-saved.bin',
    JSON.stringify(t.download));
  check('the blank-area menu opens the New Folder modal',
    t.newFolder.modalOpen && t.newFolder.label === 'New Folder', JSON.stringify(t.newFolder));
  check('a declined delete makes no call', t.declinedDelete.calls === 0, JSON.stringify(t.declinedDelete));
  check('delete asks before removing a folder tree', /Delete data\.bin/.test(t.delete.confirmText), t.delete.confirmText);
  const cb = data.clipboard;
  check('an OS paste starts disabled until the clipboard is read',
    cb.beforeRead.disabled === true && cb.beforeRead.label === 'Paste', JSON.stringify(cb.beforeRead));
  check('the menu offers the OS files once they are read',
    cb.afterRead.disabled === false && /from OS/.test(cb.afterRead.label || ''), JSON.stringify(cb.afterRead));
  check('pasting an OS file uploads it into the browsed folder',
    cb.paste.some((call) => call.route === '/api/sftp/upload' && call.remotePath === '/probe/os-copied.bin'
      && call.local === '/tmp/os-copied.bin' && call.recursive === false),
    JSON.stringify(cb.paste));
  check('the delete hits the selected path',
    t.delete.calls.length === 1 && t.delete.calls[0].remotePath === '/probe/data.bin',
    JSON.stringify(t.delete.calls));
  return checks;
}

const report = (checks, label) => {
  for (const c of checks) {
    const detail = c.detail === undefined || c.detail === null ? '' : `  (${c.detail})`;
    console.log(`${c.passed ? 'ok  ' : 'FAIL'} ${c.name}${detail}`);
  }
  const failed = checks.filter((c) => !c.passed).length;
  console.log(`${checks.length - failed}/${checks.length} checks passed  ->  ${label}`);
  return failed;
};

app.whenReady().then(async () => {
  // Re-checking a saved run needs no renderer: the JSON is the interface
  // between the measurement and the judgement.
  if (process.env.EXPLORER_XFER_RECHECK) {
    const saved = JSON.parse(fs.readFileSync(process.env.EXPLORER_XFER_RECHECK, 'utf8'));
    app.exit(report(runChecks(saved), `recheck of ${process.env.EXPLORER_XFER_RECHECK}`) === 0 ? 0 : 1);
    return;
  }

  const win = new BrowserWindow({
    width: 1680,
    height: 1000,
    show: false,
    webPreferences: {
      contextIsolation: true,
      nodeIntegration: false,
      backgroundThrottling: false,
      // The probe's own partition: page zoom is stored per origin, and a
      // zoomed renderer would report half-size geometry.
      partition: 'explorer-xfer-probe',
    },
  });
  const out = { requested: { width: 1680, height: 1000 } };
  // Each stage is a separate pass so a failure names the stage that broke
  // instead of losing the whole run.
  const stage = async (name, script) => {
    try {
      out[name] = await win.webContents.executeJavaScript(script);
      return true;
    } catch (error) {
      out.failedAt = name;
      throw new Error(`${name}: ${(error && error.message) || error}`);
    }
  };
  try {
    await win.loadURL(`file://${path.join(__dirname, '..', 'index.html')}`);
    // Boot is async (settings, tools, xterm); give it room to settle.
    await new Promise((resolve) => setTimeout(resolve, 2500));
    out.bounds = { ...win.getBounds(), inner: win.getContentBounds() };
    out.setup = await win.webContents.executeJavaScript(SETUP);
    await stage('browse', BROWSE);
    await stage('menus', MENUS);
    await stage('create', CREATE);
    await stage('drag', DRAG);
    await stage('menuActions', MENU_ACTIONS);
    await stage('clipboard', CLIPBOARD);
    fs.writeFileSync(outPath, JSON.stringify(out, null, 2));
    win.destroy();
    app.exit(report(runChecks(out), outPath) === 0 ? 0 : 1);
  } catch (error) {
    const failure = { error: String((error && error.stack) || error), partial: out };
    fs.writeFileSync(outPath, JSON.stringify(failure, null, 2));
    console.error(failure.error);
    app.exit(1);
  }
});

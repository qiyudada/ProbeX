// Renders the real USB tree page and measures it. Not part of `npm test` --
// it needs Electron and a live X display, and it talks to a running app-server
// (start one with `npm run api` and pass its port/token in PROBEX_API).
//
// jsdom cannot see layout, and this page's whole risk is geometry: a split that
// collapses, a badge that pushes the label off, a list with no height. So it is
// measured in a real window instead.
//
// Run from app/desktop:
//   DISPLAY=:0 ELECTRON_RUN_AS_NODE= ./node_modules/electron/dist/electron \
//     --no-sandbox --disable-gpu ./tests/manual-usb-tree-shot.cjs

const path = require('path');
const { app, BrowserWindow } = require('electron');

const APP_URL = process.env.PROBEX_APP_URL || '';
const OUT = path.join(__dirname, '..', 'usb-tree-shot.json');

app.on('window-all-closed', () => {});

function evaluate(win, source) {
  return win.webContents.executeJavaScript(source, true);
}

app.whenReady().then(async () => {
  const win = new BrowserWindow({
    width: 1440,
    height: 900,
    show: false,
    // These have to match main.js's window exactly, `contextIsolation: true`
    // included. With it off, `contextBridge.exposeInMainWorld` in preload.js
    // silently does nothing, `window.probexDesktop` is undefined, and the
    // renderer falls back to its default port -- so the measurement talks to
    // some other server and reports a token error that is the harness's fault.
    webPreferences: {
      preload: path.join(__dirname, '..', 'preload.js'),
      additionalArguments: [
        `--probex-api-port=${process.env.PROBEX_API_PORT || '38471'}`,
        `--probex-api-token=${process.env.PROBEX_API_TOKEN || ''}`,
        '--probex-custom-titlebar=1',
      ],
      contextIsolation: true,
      nodeIntegration: false,
    },
  });

  const target = APP_URL || 'file://' + path.join(__dirname, '..', 'index.html');
  await win.loadURL(target);
  await new Promise((r) => setTimeout(r, 1500));

  // Zoom is per origin and lives in the profile on disk, so a zoom left behind
  // by an earlier run's screenshot survives the process and this run would then
  // measure a 720x423 viewport at dpr 2 instead of 1440x900, reporting every box
  // at a third of its real size. The reset has to come *after* the navigation,
  // not before it: setZoomFactor applies to the page that is loaded at the time,
  // so setting it beforehand only changes the blank page it replaces.
  win.webContents.setZoomFactor(1);
  await new Promise((r) => setTimeout(r, 300));

  const report = await evaluate(win, `(async () => {
    const out = { steps: [] };
    const log = (name, value) => out.steps.push({ name, value });

    // Drive the real code path the rail button uses.
    if (typeof runRailAction === 'function') {
      await runRailAction('usb-tree');
    } else {
      log('runRailAction', 'missing');
      return out;
    }
    await new Promise((r) => setTimeout(r, 1200));

    log('activeTab', state.activeTab);
    // The window the measurement ran in. A panel that suddenly measures half its
    // usual size is either a layout change or a different window, and the second
    // one is invisible in every other number here.
    log('windowInner', { w: window.innerWidth, h: window.innerHeight, dpr: window.devicePixelRatio });

    const panel = document.querySelector('.panel[data-panel="usb-tree"]');
    log('panelActive', !!panel && panel.classList.contains('is-active'));
    const box = (el) => {
      if (!el) return null;
      const r = el.getBoundingClientRect();
      return { w: Math.round(r.width), h: Math.round(r.height), x: Math.round(r.x), y: Math.round(r.y) };
    };
    log('panelBox', box(panel));
    log('stageBox', box(document.querySelector('.usb-stage')));
    log('listBox', box(document.getElementById('usb-tree-list')));
    log('detailBox', box(document.getElementById('usb-tree-detail')));

    log('listHtml', document.getElementById('usb-tree-list').innerHTML.slice(0, 300));
    log('splitBox', box(document.querySelector('.usb-split')));

    const rows = document.querySelectorAll('.usb-row');
    log('rowCount', rows.length);
    log('firstRows', Array.from(rows).slice(0, 6).map((r) => r.textContent.trim().replace(/\\s+/g, ' ')));
    log('rolesRendered', document.querySelectorAll('.usb-role').length);
    log('weakRoles', document.querySelectorAll('.usb-role.is-weak').length);
    log('meta', document.getElementById('usb-tree-meta').textContent);
    // What the copy button puts on the clipboard. The point of drawing the same
    // shape in box characters is that the paste keeps the hierarchy, so the
    // first lines are worth reading rather than assuming.
    log('copyText', typeof usbTreeAsText === 'function'
      ? usbTreeAsText().split('\\n').slice(0, 9)
      : 'usbTreeAsText missing');
    log('noteHidden', document.getElementById('usb-tree-note').classList.contains('hidden'));

    // The connector lines. jsdom cannot see any of this, and the ways they can
    // be wrong are all geometric: a vertical in a column no connector above it
    // occupies, a vertical with nothing below it to arrive at, or a break
    // between two rows that turns the vertical into a dashed line.
    const lineX = (el) => {
      const r = el.getBoundingClientRect();
      return Math.round((r.left + r.width / 2 - 0.5) * 2) / 2;
    };
    const guides = Array.from(document.querySelectorAll('.usb-guide'));
    log('guideCounts', {
      total: guides.length,
      line: guides.filter((g) => g.classList.contains('is-line')).length,
      branch: guides.filter((g) => g.classList.contains('is-branch')).length,
      elbow: guides.filter((g) => g.classList.contains('is-elbow')).length,
    });
    const connectorXs = new Set(
      guides.filter((g) => /is-(branch|elbow)/.test(g.className)).map(lineX),
    );
    log('guideColumns', Array.from(connectorXs).sort((a, b) => a - b));

    // Where column 0 actually sits, straight from the box model. The columns are
    // what the eye reads, so it is worth knowing the leftmost one is where the
    // padding says it is rather than trusting the arithmetic on paper.
    const listEl = document.getElementById('usb-tree-list');
    const firstRow = document.querySelector('.usb-row');
    const firstGuide = document.querySelector('.usb-guide');
    log('columnZeroBox', {
      listLeft: listEl.getBoundingClientRect().left,
      listPaddingLeft: getComputedStyle(listEl).paddingLeft,
      listScrollLeft: listEl.scrollLeft,
      listScrollWidth: listEl.scrollWidth,
      listClientWidth: listEl.clientWidth,
      rowPaddingLeft: getComputedStyle(firstRow).paddingLeft,
      guideLeft: firstGuide ? firstGuide.getBoundingClientRect().left : null,
      guideWidth: firstGuide ? firstGuide.getBoundingClientRect().width : null,
    });
    // A vertical has to join up at both ends: it leaves a connector above it and
    // it arrives at one below it. Checking only the top would pass a tree whose
    // lines all stop in mid-air under the last sibling -- which is exactly the
    // shape a flag read with the wrong sense produces.
    const rowIndexOf = (el) => Array.prototype.indexOf.call(rows, el.closest('.usb-row'));
    const connectorsByX = new Map();
    rows.forEach((row, index) => {
      const own = row.querySelector('.usb-guide.is-branch, .usb-guide.is-elbow');
      if (!own) return;
      const x = lineX(own);
      if (!connectorsByX.has(x)) connectorsByX.set(x, []);
      connectorsByX.get(x).push(index);
    });

    const continuations = guides.filter((g) => g.classList.contains('is-line'));
    const loose = [];
    continuations.forEach((g) => {
      const x = lineX(g);
      const index = rowIndexOf(g);
      const joins = (connectorXs.has(x) ? 1 : 0)
        + ((connectorsByX.get(x) || []).some((i) => i > index) ? 1 : 0);
      if (joins < 2) loose.push({ x: x, row: index, joins: joins });
    });
    log('continuationCount', continuations.length);
    log('looseLines', loose.slice(0, 8));
    // The last drawn row has nothing below it, so it may not carry a single
    // continuation line: every one of them would be dangling.
    log('lastRowContinuations', rows.length
      ? rows[rows.length - 1].querySelectorAll('.usb-guide.is-line').length
      : null);

    // Rows must be contiguous, or the verticals between them break.
    let maxRowGap = 0;
    for (let i = 1; i < rows.length; i += 1) {
      const gap = Math.round(rows[i].getBoundingClientRect().top
        - rows[i - 1].getBoundingClientRect().bottom);
      if (gap > maxRowGap) maxRowGap = gap;
    }
    log('maxRowGap', maxRowGap);

    // A row must not overflow its container: a badge pushing the label out is
    // the failure a jsdom test cannot see.
    const list = document.getElementById('usb-tree-list');
    log('listScrolls', list.scrollHeight > list.clientHeight);
    const overflowing = Array.from(rows).filter((r) => r.scrollWidth > list.clientWidth + 2);
    log('rowsOverflowing', overflowing.map((r) => r.textContent.trim().slice(0, 40)));

    // Two nodes, because they answer different questions. A port node is where a
    // reader arriving from the physical socket lands and it must offer the
    // jump-off; an interface node is the only kind that has descriptor tables to
    // render. Inspecting one kind would silently skip the other's code path.
    const ttyByKind = {};
    (function walk(nodes) {
      (nodes || []).forEach((node) => {
        if ((node.tty || []).length) ttyByKind[node.kind] = node.id;
        walk(node.children);
      });
    })(state.usbTree ? state.usbTree.hosts : []);
    log('ttyNodeByKind', ttyByKind);

    const inspect = async (label, nodeId) => {
      const row = Array.from(document.querySelectorAll('.usb-row'))
        .find((r) => r.getAttribute('data-usb-node') === nodeId);
      if (!row) {
        log(label + 'RowMissing', nodeId);
        return;
      }
      row.click();
      await new Promise((r) => setTimeout(r, 1200));
      const body = document.getElementById('usb-tree-detail-body');
      log(label + 'Box', box(body));
      log(label + 'JumpOff', Array.from(document.querySelectorAll('[data-usb-open]'))
        .map((b) => b.getAttribute('data-usb-open')));
      log(label + 'DescriptorBlocks', document.querySelectorAll('.usb-descriptor').length);
      log(label + 'FieldRows', document.querySelectorAll('.usb-detail-body .usb-field-name').length);
      log(label + 'BasisItems', document.querySelectorAll('.usb-basis li').length);
      log(label + 'DescriptorNames', Array.from(document.querySelectorAll('.usb-descriptor-head span:first-child'))
        .map((s) => s.textContent));
      log(label + 'Text', body.textContent.trim().replace(/\\s+/g, ' ').slice(0, 260));
      // The .usb-detail pane is the scroller, not the body inside it --
      // measuring the body compares its height against itself and always says
      // false. No backticks in here: this whole block is one template literal,
      // and a stray one ends it early with a ReferenceError from a line that
      // does not exist.
      const pane = document.getElementById('usb-tree-detail');
      log(label + 'Scrolls', pane.scrollHeight > pane.clientHeight);
      log(label + 'OverflowsX', pane.scrollWidth > pane.clientWidth + 2);
      log(label + 'BodyTallerThanPane', body.getBoundingClientRect().height > pane.getBoundingClientRect().height);
    };

    try {
      if (ttyByKind.port) await inspect('port', ttyByKind.port);
      if (ttyByKind.interface) await inspect('iface', ttyByKind.interface);
    } catch (error) {
      // A throw here aborts the whole measurement, so it is reported instead of
      // escaping as a bare stack that points into this file rather than into the
      // renderer code that actually failed.
      log('inspectError', String(error && error.stack || error));
    }

    // The class of every guide box for the rows around the deepest node, in
    // order. Whether a vertical is present in the row above decides whether the
    // elbow below it has anything to join to, and at this size that is a
    // judgement the screenshots cannot settle.
    const windowTargetId = ttyByKind.interface || ttyByKind.port;
    const targetRow = Array.from(document.querySelectorAll('.usb-row'))
      .find((r) => r.getAttribute('data-usb-node') === windowTargetId);
    if (targetRow) {
      const all = Array.from(document.querySelectorAll('.usb-row'));
      const at = all.indexOf(targetRow);
      log('deepRowWindow', all.slice(Math.max(0, at - 5), at + 3).map((r) => ({
        node: r.getAttribute('data-usb-node'),
        guides: Array.from(r.querySelectorAll('.usb-guide'))
          .map((g) => g.className.replace('usb-guide', '').trim() || 'gap'),
      })));
    } else {
      log('deepRowWindow', 'target row not drawn');
    }

    // The filter must keep an ancestor of a match and drop its siblings.
    const filter = document.getElementById('usb-tree-filter');
    filter.value = 'ttyUSB';
    filter.dispatchEvent(new Event('input', { bubbles: true }));
    await new Promise((r) => setTimeout(r, 300));
    log('filteredRowCount', document.querySelectorAll('.usb-row').length);
    log('filteredLabels', Array.from(document.querySelectorAll('.usb-row')).slice(0, 12)
      .map((r) => r.textContent.trim().replace(/\\s+/g, ' ').slice(0, 50)));
    // The point of a filter is to show the match. Drawing only the ancestors of
    // a collapsed node that holds it looks like a working filter and is not one,
    // so assert the needle is actually on screen.
    log('filterShowsMatch', Array.from(document.querySelectorAll('.usb-row'))
      .some((r) => /ttyUSB/i.test(r.textContent)));

    filter.value = '';
    filter.dispatchEvent(new Event('input', { bubbles: true }));
    await new Promise((r) => setTimeout(r, 200));

    // Expand / collapse must actually change the row count.
    const before = document.querySelectorAll('.usb-row').length;
    document.getElementById('usb-tree-collapse').click();
    await new Promise((r) => setTimeout(r, 300));
    log('rowsCollapsed', document.querySelectorAll('.usb-row').length);
    document.getElementById('usb-tree-expand').click();
    await new Promise((r) => setTimeout(r, 300));
    log('rowsExpanded', document.querySelectorAll('.usb-row').length);
    log('rowsBefore', before);

    if (panel) { panel.style.height = '620px'; }
    await new Promise((r) => setTimeout(r, 200));
    log('listBox620', box(document.getElementById('usb-tree-list')));
    log('stageBox620', box(document.querySelector('.usb-stage')));

    return out;
  })()`);

  require('fs').writeFileSync(OUT, JSON.stringify(report, null, 2));
  console.log(JSON.stringify(report, null, 2));

  // The connector lines are a visual claim, and none of the numbers above can
  // tell a tidy tree from one whose lines stop a pixel short of the label. So
  // take a picture and look at it. Capturing needs a mapped window -- an
  // unmapped one hands back an empty image -- and everything here happens after
  // the measurements, because zooming re-lays-out the page.
  //
  // The rect has to be converted: getBoundingClientRect is in CSS pixels, and
  // capturePage takes device-independent ones, which a zoom factor separates.
  // Passing CSS pixels at zoom 2 lands half a panel away from the element, which
  // is how the first attempt at this captured a terminal instead of the tree.
  const shots = [
    { name: 'usb-tree-shot.png', zoom: 1, deep: false },
    { name: 'usb-tree-deep-shot.png', zoom: 1, deep: true },
    { name: 'usb-tree-deep-shot-2x.png', zoom: 2, deep: true },
  ];
  const kindMap = (report.steps.find((s) => s.name === 'ttyNodeByKind') || {}).value || {};
  const deepId = kindMap.interface || kindMap.port || '';

  win.showInactive();
  await new Promise((r) => setTimeout(r, 600));

  for (const plan of shots) {
    win.webContents.setZoomFactor(plan.zoom);
    await new Promise((r) => setTimeout(r, 500));
    const area = await win.webContents.executeJavaScript(`(() => {
      const list = document.getElementById('usb-tree-list');
      const lr = list.getBoundingClientRect();
      if (!${plan.deep}) {
        return { x: lr.x, y: lr.y, width: lr.width, height: lr.height };
      }
      const rows = Array.from(document.querySelectorAll('.usb-row'));
      const target = rows.find((r) => r.getAttribute('data-usb-node') === '${deepId}') || rows[0];
      // The tree is taller than the list, so the deepest row -- the one worth
      // looking at -- is usually scrolled out of sight, and measuring a rect
      // below the visible area gives a height of zero and an empty capture.
      target.scrollIntoView({ block: 'center' });
      const tr = target.getBoundingClientRect();
      const y = Math.max(tr.y - 84, lr.y);
      return { x: lr.x, y: y, width: lr.width, height: Math.max(Math.min(tr.bottom + 84, lr.bottom) - y, 40) };
    })()`, true);
    const dip = {
      x: Math.round(area.x * plan.zoom),
      y: Math.round(area.y * plan.zoom),
      width: Math.round(area.width * plan.zoom),
      height: Math.round(area.height * plan.zoom),
    };
    // The scroll the probe just performed is applied to the DOM before it
    // returns but not to the screen, so let a frame land before capturing.
    await new Promise((r) => setTimeout(r, plan.deep ? 400 : 60));
    const image = await win.webContents.capturePage(dip);
    require('fs').writeFileSync(path.join(__dirname, '..', plan.name), image.toPNG());
    console.log(plan.name, 'css', area, 'dip', dip, 'png', image.getSize());
  }

  // Leave the profile at 1x for whatever runs next, this script included.
  win.webContents.setZoomFactor(1);

  win.destroy();
  app.quit();
}).catch((error) => {
  console.error('FAILED', error);
  app.exit(1);
});

// Renders the sidebar accordion in the real UI and measures it.
//
// The unit tests can prove the classes move; they cannot see whether an opened
// block actually takes the column, or whether the column scrolls around it
// instead of the body scrolling inside it. Those are geometry, so they get an
// Electron run.
//
//   DISPLAY=:0 ELECTRON_RUN_AS_NODE= ./node_modules/electron/dist/electron \
//     --no-sandbox --disable-gpu scripts/verify-sidebar-accordion.cjs
//
// Output path comes from SIDEBAR_OUT (never argv: electron eats its own flags
// ahead of the script path).
//
// Two passes, one run: `wide` measures the whole sidebar at the largest window
// this display allows, and `narrow` takes that window down to 980px wide for
// the media query. Every pass is recorded with the bounds the layout actually
// got, because the window manager clamps to the screen.

const { app, BrowserWindow } = require('electron');
const fs = require('fs');
const path = require('path');

const outPath = process.env.SIDEBAR_OUT || '/tmp/sidebar-accordion.json';
app.on('window-all-closed', () => {});

// A hidden window is both frame- and timer-throttled, and this run waits on the
// app's own frames; these keep a long measurement from being paced by Chromium's
// background schedule. Set here rather than in the caller's argv, since electron
// reorders its own flags ahead of the script path.
app.commandLine.appendSwitch('disable-background-timer-throttling');
app.commandLine.appendSwitch('disable-renderer-backgrounding');
app.commandLine.appendSwitch('disable-backgrounding-occluded-windows');

// Shared prelude for both passes. Everything the harness touches lives in the
// renderer's global lexical scope: renderer.js is a classic script, so its
// top-level consts and functions are reachable from here but are NOT properties
// of window (`window.state` is undefined, which is why the ready probe tests
// `typeof state`).
const PRELUDE = `
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  // This window is hidden, and a hidden window services rAF at roughly 1Hz --
  // orders of magnitude slower than the double-rAF a visible one would satisfy
  // in 32ms. So instead of racing a timer against rAF, count real frames and
  // wait for them: the count lands in the output, and a run where the app's own
  // rAF-scheduled work never got a frame says so rather than failing silently.
  // The loop reschedules itself, so the tick also wakes the throttled renderer.
  let ticks = 0;
  const countTick = () => { ticks += 1; requestAnimationFrame(countTick); };
  requestAnimationFrame(countTick);
  const settleStats = { ok: 0, missed: 0 };
  const settle = async (want = 2, ms = 6000) => {
    const target = ticks + want;
    const deadline = Date.now() + ms;
    while (ticks < target && Date.now() < deadline) { await sleep(25); }
    const ok = ticks >= target;
    if (ok) { settleStats.ok += 1; } else { settleStats.missed += 1; }
    return ok;
  };
  const round = (n) => Math.round(n);
  const rectOf = (el) => {
    if (!el) { return null; }
    const r = el.getBoundingClientRect();
    return { x: round(r.x), y: round(r.y), w: round(r.width), h: round(r.height) };
  };
  const sidebarBox = () => {
    const sb = document.querySelector('.left-sidebar');
    const cs = getComputedStyle(sb);
    return {
      client: sb.clientHeight,
      scroll: sb.scrollHeight,
      content: sb.clientHeight - (parseFloat(cs.paddingTop) || 0) - (parseFloat(cs.paddingBottom) || 0),
    };
  };
  // Everything the accordion promises about one block, in one read.
  const blocks = () => SIDEBAR_BLOCK_IDS.map((id) => {
    const el = document.getElementById(id);
    const body = el.querySelector('.block-body');
    const bcs = getComputedStyle(body);
    return {
      id,
      expanded: el.classList.contains('is-expanded'),
      collapsed: el.classList.contains('is-collapsed'),
      h: round(el.getBoundingClientRect().height),
      offsetH: el.offsetHeight,
      bodyDisplay: bcs.display,
      bodyOverflowY: bcs.overflowY,
      bodyClient: body.clientHeight,
      bodyScroll: body.scrollHeight,
    };
  });
  const railDots = () => Array.from(document.querySelectorAll('.rail-btn')).map((b) => ({
    action: b.getAttribute('data-rail-action'),
    active: b.classList.contains('is-active'),
    sidebarActive: b.classList.contains('is-sidebar-active'),
  }));
`;

const PROBE = `(async () => {
${PRELUDE}
  const out = {};
  const sb = document.querySelector('.left-sidebar');
  // What kind of run this is. The renderer talks to http://127.0.0.1:38471 when
  // there is no preload to tell it otherwise, so a real app server on that port
  // changes the profile, the session list and the drawer -- and the drawer takes
  // about half the sidebar with it. Recorded so two runs can be compared at all.
  out.env = {
    apiBaseUrl: String(apiBaseUrl),
    profileLoaded: Boolean(state.profile),
    sessions: (state.sessionsCache || []).length,
    inner: [window.innerWidth, window.innerHeight],
    drawerHidden: document.getElementById('session-drawer').classList.contains('hidden'),
    sidebarColumn: (() => {
      const c = document.querySelector('.sidebar-column');
      return c ? { y: round(c.getBoundingClientRect().y), h: round(c.getBoundingClientRect().height) } : null;
    })(),
  };
  out.masterCollapsed = state.sidebarCollapsed;

  // Boot must land on the menu. Recorded before anything is forced, so a boot
  // that restores an expanded block is still reported even though the rest of
  // the run then normalises it.
  out.boot = {
    expandedBlock: state.sidebarExpandedBlock,
    hasExpandedClass: sb.classList.contains('has-expanded-block'),
    sidebar: sidebarBox(),
    blocks: blocks(),
    rail: railDots(),
  };
  setBlockExpanded('');
  setSidebarCollapsed(false);
  await settle();
  out.menu = { expandedBlock: state.sidebarExpandedBlock, sidebar: sidebarBox(), blocks: blocks() };

  // A block with a plain block-flow body: it has to take the whole column, and
  // the column must not scroll around it.
  setBlockExpanded('sidebar-quick');
  await settle();
  out.quick = {
    expandedBlock: state.sidebarExpandedBlock,
    sidebar: sidebarBox(),
    blocks: blocks(),
    list: rectOf(document.getElementById('quick-command-list')),
    rail: railDots(),
  };

  // Content taller than the column is the case the fill has to survive: the body
  // has to take the overflow (scroll inside the block) while the column itself
  // stays put. An empty quick-command list cannot show that, so it gets a filler.
  const filler = document.createElement('div');
  filler.style.height = '3000px';
  document.getElementById('quick-command-list').appendChild(filler);
  await settle();
  out.quickOverflow = {
    sidebar: sidebarBox(),
    blocks: blocks(),
    list: rectOf(document.getElementById('quick-command-list')),
  };
  filler.remove();

  // The explorer is the exception: its body is a flex column and the tree is
  // supposed to be the only thing that scrolls.
  setBlockExpanded('sidebar-explorer');
  await settle();
  const tree = document.getElementById('explorer-tree');
  const treeCs = getComputedStyle(tree);
  const treeFiller = document.createElement('div');
  treeFiller.style.height = '3000px';
  tree.appendChild(treeFiller);
  await settle();
  out.explorer = {
    blocks: blocks(),
    sidebar: sidebarBox(),
    tree: rectOf(tree),
    treeOverflowY: treeCs.overflowY,
    treeScroll: tree.scrollHeight,
    treeClient: tree.clientHeight,
    bodyOverflowY: getComputedStyle(document.getElementById('sidebar-explorer').querySelector('.block-body')).overflowY,
  };
  treeFiller.remove();

  // And the blocks still reach the accordion through their own headers, which is
  // the only affordance in the menu state.
  const quickHead = document.querySelector('#sidebar-quick .block-head');
  quickHead.click();
  await settle();
  out.headerClick = { expandedBlock: state.sidebarExpandedBlock, blocks: blocks() };

  // A button that lives in a header row next to the chevron is its own control,
  // not a way to open the block: clicking Refresh must refresh, not collapse the
  // explorer out from under the click. (No API is reachable here -- the window
  // has no preload, so window.probexDesktop is absent -- which also means this
  // probe cannot touch a real profile.)
  setBlockExpanded('sidebar-explorer');
  await settle();
  document.getElementById('explorer-refresh').click();
  await settle();
  out.headerActionNotSwallowed = {
    expandedBlock: state.sidebarExpandedBlock,
    stillExpanded: document.getElementById('sidebar-explorer').classList.contains('is-expanded'),
  };

  // The session drawer is the column's *other* occupant, and the two used to be
  // independent: with a block expanded, clicking Sessions slid the drawer over
  // it, and clicking Sessions again slid the drawer away and revealed the block
  // that had been open all along. From the user's seat the second click did not
  // collapse anything -- it "jumped to Explorer". At most one occupant may be on
  // screen, and closing the drawer has to land on the menu.
  const drawer = document.getElementById('session-drawer');
  const drawerOpen = () => !drawer.classList.contains('hidden');
  const onScreen = () => blocks().filter((b) => b.bodyDisplay !== 'none').map((b) => b.id);
  const sessionsBtn = document.querySelector('[data-rail-action="sessions"]');

  setBlockExpanded('sidebar-explorer');
  await settle();
  const drawerBefore = { open: drawerOpen(), block: state.sidebarExpandedBlock, onScreen: onScreen() };
  sessionsBtn.click();
  await settle();
  const drawerOpened = {
    open: drawerOpen(), block: state.sidebarExpandedBlock, onScreen: onScreen(), rail: railDots(),
    boxH: round(drawer.getBoundingClientRect().height),
  };
  sessionsBtn.click();
  await settle();
  const drawerClosed = {
    open: drawerOpen(), block: state.sidebarExpandedBlock, onScreen: onScreen(), rail: railDots(),
    boxH: round(drawer.getBoundingClientRect().height),
  };
  out.sessionDrawer = { before: drawerBefore, opened: drawerOpened, closed: drawerClosed };

  // The terminal's panel is the column itself -- the four blocks it stacks are
  // terminal work -- so its click has to fold the whole sidebar, not just clear a
  // block. It used to be a plain mode switch: nothing opened, so nothing could
  // close, and the button read as "cannot collapse".
  const terminalBtn = document.querySelector('[data-rail-action="terminal"]');
  const columnW = () => round(document.querySelector('.sidebar-column').getBoundingClientRect().width);
  const termState = () => ({
    collapsed: state.sidebarCollapsed, colW: columnW(), block: state.sidebarExpandedBlock,
  });

  setBlockExpanded('');
  setSessionDrawerVisible(false);
  setSidebarCollapsed(false);
  await settle();
  const termBefore = termState();
  terminalBtn.click();
  await settle();
  const termFolded = termState();
  terminalBtn.click();
  await settle();
  const termReopened = termState();
  // A block over the menu is not the terminal panel, so the click steps it aside
  // rather than folding the column away under the user.
  setBlockExpanded('sidebar-quick');
  await settle();
  terminalBtn.click();
  await settle();
  const termOverBlock = termState();
  out.terminalToggle = {
    before: termBefore, folded: termFolded, reopened: termReopened, overBlock: termOverBlock,
  };

  out.settle = settleStats;
  out.ticks = ticks;
  return out;
})()`;

const NARROW = `(async () => {
${PRELUDE}
  const out = {};
  setBlockExpanded('');
  setSidebarCollapsed(false);
  await settle();
  out.menu = { sidebar: sidebarBox(), blocks: blocks() };
  setBlockExpanded('sidebar-quick');
  await settle();
  out.quick = { sidebar: sidebarBox(), blocks: blocks() };
  out.settle = settleStats;
  out.ticks = ticks;
  return out;
})()`;

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

// One backtick in a comment inside one of these templates ends the string early,
// and what follows becomes live code: a comment mentioning the rows element
// turned into `.xterm-rows` minus an undefined `rows` and threw at require time,
// with a stack that pointed at a comment. `node --check` only catches it when the
// leftovers happen to be invalid syntax. So check each string before launching.
for (const [name, script, marker] of [
  ['PRELUDE', PRELUDE, 'const settle ='],
  ['PROBE', PROBE, 'return out;'],
  ['NARROW', NARROW, 'return out;'],
]) {
  if (!script.includes(marker)) {
    throw new Error(`${name} is truncated: a backtick or \${ inside it ended the template early`);
  }
}

// The passes record; these read. Every check is relational on purpose: an
// absolute pixel count would pass on this display and fail on the next one,
// since the window manager clamps the window and the session drawer takes half
// the column. What has to hold on any window is that the expanded block takes
// the column, and that the column itself never scrolls around it.
const byId = (list, id) => (list || []).find((b) => b.id === id);
const near = (a, b, slack = 2) => Math.abs(a - b) <= slack;

function runChecks(out) {
  const checks = [];
  const check = (name, passed, detail) => checks.push({ name, passed: Boolean(passed), detail });
  check('the probe ran at zoom 1', out.zoom && out.zoom.factor === 1 && out.zoom.dpr === 1, JSON.stringify(out.zoom));
  const w = out.wide;
  const n = out.narrow;
  if (!w || !n) {
    check('both passes returned', false, 'a pass is missing from the output');
    return checks;
  }

  // Boot is the menu, in the tree and not only in state: a body left visible by
  // a specificity miss (the explorer's own `display: flex`) still measures 42px
  // tall in a block that claims to be collapsed.
  check('boot lands on the menu', w.boot.expandedBlock === '' && !w.boot.hasExpandedClass);
  check('boot ships every block collapsed', w.boot.blocks.every((b) => b.collapsed && !b.expanded));
  check('boot hides every block body', w.boot.blocks.every((b) => b.bodyDisplay === 'none'));
  check('the menu column does not scroll',
    w.menu.sidebar.scroll === w.menu.sidebar.client, JSON.stringify(w.menu.sidebar));

  // An expanded block takes the column, and the blocks it displaces leave the
  // layout rather than shrinking to a header row.
  const quick = byId(w.quick.blocks, 'sidebar-quick');
  check('just one block is expanded', w.quick.blocks.filter((b) => b.expanded).length === 1);
  check('the displaced blocks are gone, not short',
    w.quick.blocks.filter((b) => b.id !== 'sidebar-quick').every((b) => !b.expanded && b.h === 0),
    JSON.stringify(w.quick.blocks.filter((b) => b.id !== 'sidebar-quick').map((b) => [b.id, b.h])));
  check('the expanded block fills the column', near(quick.h, w.quick.sidebar.content),
    `${quick.h} vs ${w.quick.sidebar.content}`);

  // Content taller than the column has to scroll inside the body. If the block
  // grows instead, the column scrolls and every header rides up out of reach.
  const full = byId(w.quickOverflow.blocks, 'sidebar-quick');
  check('the body takes the overflow', full.bodyScroll > full.bodyClient,
    `${full.bodyClient}/${full.bodyScroll}`);
  check('the column still does not scroll',
    w.quickOverflow.sidebar.scroll === w.quickOverflow.sidebar.client, JSON.stringify(w.quickOverflow.sidebar));
  check('the block keeps its height under overflow', near(full.h, quick.h), `${full.h} vs ${quick.h}`);

  // The explorer is the exception to the body scrolling: its body is a flex
  // column and the tree inside it is the only scroller.
  const explorer = byId(w.explorer.blocks, 'sidebar-explorer');
  check('the explorer fills the column', near(explorer.h, w.explorer.sidebar.content),
    `${explorer.h} vs ${w.explorer.sidebar.content}`);
  check('the explorer body holds still', w.explorer.bodyOverflowY === 'hidden', w.explorer.bodyOverflowY);
  check('the tree is the scroller', w.explorer.treeScroll > w.explorer.treeClient,
    `${w.explorer.treeClient}/${w.explorer.treeScroll}`);

  check('a block header opens its own block', w.headerClick.expandedBlock === 'sidebar-quick',
    w.headerClick.expandedBlock);
  check('a header button is not swallowed by the accordion',
    w.headerActionNotSwallowed.expandedBlock === 'sidebar-explorer' && w.headerActionNotSwallowed.stillExpanded,
    JSON.stringify(w.headerActionNotSwallowed));

  // The drawer and the accordion share the column, so the drawer has to evict
  // the open block on the way in and land on the menu on the way out -- a block
  // still expanded underneath is what made the off click look like a jump.
  const drawer = w.sessionDrawer;
  check('the drawer pass starts from an expanded block with the drawer shut',
    drawer.before.open === false && drawer.before.block === 'sidebar-explorer',
    JSON.stringify(drawer.before));
  check('opening the drawer clears the expanded block',
    drawer.opened.open && drawer.opened.block === '' && drawer.opened.onScreen.length === 0,
    JSON.stringify(drawer.opened));
  check('opening the drawer puts it on screen', drawer.opened.boxH > 0, String(drawer.opened.boxH));
  check('no block is left expanded underneath the drawer',
    drawer.opened.onScreen.every((id) => id !== 'sidebar-explorer') && drawer.opened.rail.every((b) => !b.sidebarActive),
    JSON.stringify(drawer.opened.rail));
  check('closing the drawer lands on the menu, not on the old block',
    drawer.closed.open === false && drawer.closed.block === '' && drawer.closed.onScreen.length === 0,
    JSON.stringify(drawer.closed));
  check('closing the drawer takes it off screen', drawer.closed.boxH === 0, String(drawer.closed.boxH));
  const sessionsRail = drawer.opened.rail.find((b) => b.action === 'sessions');
  const sessionsRailClosed = drawer.closed.rail.find((b) => b.action === 'sessions');
  check('the Sessions button lights only while its drawer is on screen',
    sessionsRail.active === true && sessionsRailClosed.active === false,
    `${JSON.stringify(sessionsRail)} -> ${JSON.stringify(sessionsRailClosed)}`);

  // The terminal button folds the column its panel opened, and only when that
  // panel was actually on screen.
  const term = w.terminalToggle;
  check('the terminal toggle starts from the menu with the column up',
    term.before.collapsed === false && term.before.block === '' && term.before.colW > 0,
    JSON.stringify(term.before));
  check('clicking the open terminal panel folds the column',
    term.folded.collapsed === true && term.folded.colW === 0, JSON.stringify(term.folded));
  check('clicking it again brings the column back as the menu',
    term.reopened.collapsed === false && term.reopened.colW > 0 && term.reopened.block === '',
    JSON.stringify(term.reopened));
  check('a block over the menu steps aside instead of folding the column',
    term.overBlock.collapsed === false && term.overBlock.colW > 0 && term.overBlock.block === '',
    JSON.stringify(term.overBlock));

  check('the wide pass saw real frames', w.settle.missed === 0, JSON.stringify(w.settle));

  // And the narrow window, where the media query rearranges the column.
  const narrowQuick = byId(n.quick.blocks, 'sidebar-quick');
  check('the narrow quick block fills the column', near(narrowQuick.h, n.quick.sidebar.content),
    `${narrowQuick.h} vs ${n.quick.sidebar.content}`);
  check('the narrow menu does not scroll',
    n.menu.sidebar.scroll === n.menu.sidebar.client, JSON.stringify(n.menu.sidebar));
  check('the narrow pass saw real frames', n.settle.missed === 0, JSON.stringify(n.settle));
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
  // Re-checking a saved run needs no renderer: the output JSON is the interface
  // between the measurement and the judgement, so a check can be readjusted
  // against a run already on disk instead of a fresh pass.
  //
  //   SIDEBAR_RECHECK=/tmp/sidebar.json ELECTRON_RUN_AS_NODE= ./node_modules/electron/dist/electron \
  //     --no-sandbox scripts/verify-sidebar-accordion.cjs
  if (process.env.SIDEBAR_RECHECK) {
    const saved = JSON.parse(fs.readFileSync(process.env.SIDEBAR_RECHECK, 'utf8'));
    app.exit(report(runChecks(saved), `recheck of ${process.env.SIDEBAR_RECHECK}`) === 0 ? 0 : 1);
    return;
  }
  const win = new BrowserWindow({
    width: 1680,
    height: 1200,
    show: false,
    // backgroundThrottling off: with the window hidden, a throttled renderer
    // stops servicing the rAF the app's own layout is merged onto.
    //
    // The partition is this probe's own. Chromium stores page zoom per origin,
    // the default partition here already carried a persisted 200% for
    // file://.../index.html, and a zoomed page reports half the CSS pixels: a
    // 1530x846 window measured 765x423, so every bound recorded below would be
    // half of what the pass name says it is. Nothing in the renderer uses
    // localStorage, so there is nothing to inherit from the shared store.
    webPreferences: {
      contextIsolation: true,
      nodeIntegration: false,
      backgroundThrottling: false,
      partition: 'accordion-probe',
    },
  });
  const out = { requested: { width: 1680, height: 1200 } };
  const run = async (script) => {
    if (win.isDestroyed()) { throw new Error('window closed mid-run'); }
    return win.webContents.executeJavaScript(script);
  };
  // The window manager clamps to the screen (a 1680x1200 request came back
  // 1530x846 on this 1600x900 display), so the size the layout actually had is
  // recorded per pass rather than assumed from the request -- every bound in the
  // output is in CSS pixels, and the clamp is not something the caller can
  // predict.
  const snapshotBounds = () => (win.isDestroyed()
    ? null
    : { ...win.getBounds(), inner: win.getContentBounds() });
  try {
    await win.loadURL(`file://${path.join(__dirname, '..', 'index.html')}`);
    // Boot is async (settings, tools, xterm); give it room to settle.
    await sleep(2500);
    out.ready = await run('typeof state !== "undefined" && typeof SIDEBAR_BLOCK_IDS !== "undefined" && state.xtermReady === true');
    // Recorded rather than assumed: every number in this output is in CSS
    // pixels, and a page zoom is the one thing that can rescale all of them
    // together. A fresh partition starts at 1, so this is a tripwire, not a
    // setting -- if it ever reads 2 again, the bounds in the output do not mean
    // what the pass names say they mean.
    out.zoom = {
      factor: win.webContents.getZoomFactor(),
      dpr: (await run('devicePixelRatio')) || null,
    };
    win.webContents.setZoomFactor(1);
    if (out.ready) {
      out.bounds = { wide: snapshotBounds() };
      out.wide = await run(PROBE);
      win.setSize(980, 1200);
      await sleep(600);
      out.bounds.narrow = snapshotBounds();
      out.narrow = await run(NARROW);
    }
    if (!win.isDestroyed()) { win.destroy(); }
    out.checks = runChecks(out);
    fs.writeFileSync(outPath, JSON.stringify(out, null, 2));
    app.exit(report(out.checks, outPath) === 0 ? 0 : 1);
  } catch (error) {
    fs.writeFileSync(outPath, JSON.stringify(
      { ...out, error: String((error && error.stack) || error) }, null, 2));
    console.error(String((error && error.stack) || error));
    app.exit(1);
  }
});

// Renders the real UI in Electron and measures the Analysis dock.
//
// The unit tests prove the state moves and the chrome follows it. What they
// cannot see is the grid: whether the dock actually takes a row below the mode
// panel, whether the grab track sits between the two, whether a drag upward
// really stops at the ceiling, and whether maximizing leaves the mode panel at
// zero height rather than merely clipped. Those are geometry, so they get an
// Electron run.
//
//   DISPLAY=:0 ELECTRON_RUN_AS_NODE= ./node_modules/electron/dist/electron \
//     --no-sandbox --disable-gpu scripts/verify-analysis-dock.cjs
//
// Output path comes from ANALYSIS_DOCK_OUT and the screenshot from
// ANALYSIS_DOCK_SHOT (never argv: electron eats its own flags ahead of the
// script path).
//
// Drags and clicks go through webContents.sendInputEvent rather than
// element.click(): only the former travels Chromium's real focus and default
// action path, and the separator's whole job depends on hit-testing and focus.
// A JS-synthesised mousedown would prove nothing about the 5px track.
//
//   ANALYSIS_DOCK_RECHECK=/tmp/analysis-dock.json ... scripts/verify-analysis-dock.cjs
// re-judges a saved run without booting a renderer.

const { app, BrowserWindow } = require('electron');
const fs = require('fs');
const path = require('path');

const outPath = process.env.ANALYSIS_DOCK_OUT || '/tmp/analysis-dock.json';
const shotPath = process.env.ANALYSIS_DOCK_SHOT || '';
app.on('window-all-closed', () => {});

// A hidden window is both frame- and timer-throttled, and this run waits on the
// app's own frames; these keep a long measurement from being paced by Chromium's
// background schedule.
app.commandLine.appendSwitch('disable-background-timer-throttling');
app.commandLine.appendSwitch('disable-renderer-backgrounding');
app.commandLine.appendSwitch('disable-backgrounding-occluded-windows');

// Everything here lives in the renderer's global lexical scope: renderer.js is a
// classic script, so its top-level consts and functions are reachable from this
// probe but are NOT properties of window (`window.state` is undefined, which is
// why the ready probe tests `typeof state`).
//
// No backticks and no dollar-brace interpolation may appear inside this string:
// it is embedded in a template literal, and either one would end it early.
const PRELUDE = `
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  // A hidden window services rAF at roughly 1Hz, so instead of racing a timer
  // against it, count real frames and wait for them.
  let ticks = 0;
  const countTick = () => { ticks += 1; requestAnimationFrame(countTick); };
  requestAnimationFrame(countTick);
  const settleStats = { ok: 0, missed: 0 };
  window.__dockSettle = settleStats;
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
  const trackSizes = (el) => getComputedStyle(el).gridTemplateRows
    .split(' ')
    .map((part) => parseFloat(part))
    .filter((n) => Number.isFinite(n));

  const workspaceEl = () => document.querySelector('.workspace');
  const wsContentHeight = (ws) => {
    const style = getComputedStyle(ws);
    return Math.max(0, ws.getBoundingClientRect().height
      - (parseFloat(style.paddingTop) || 0) - (parseFloat(style.paddingBottom) || 0)
      - (parseFloat(style.borderTopWidth) || 0) - (parseFloat(style.borderBottomWidth) || 0));
  };
  const dockEl = () => document.getElementById('analysis-dock');
  const handleEl = () => document.getElementById('analysis-dock-resize');

  // Everything the dock promises about the layout, in one read.
  const snap = () => {
    const ws = workspaceEl();
    const dock = dockEl();
    const handle = handleEl();
    const main = document.querySelector('.main-panel');
    const consoleEl = document.getElementById('analysis-console');
    const hcs = handle ? getComputedStyle(handle) : null;
    return {
      open: !!state.analysisDock.open,
      maximized: !!state.analysisDock.maximized,
      height: state.analysisDock.height,
      workspaceClasses: ws ? Array.from(ws.classList) : [],
      prop: ws ? ws.style.getPropertyValue('--analysis-dock-h') : '',
      rows: ws ? trackSizes(ws) : [],
      ws: rectOf(ws),
      main: rectOf(main),
      mainDisplay: main ? getComputedStyle(main).display : '',
      handle: rectOf(handle),
      dock: rectOf(dock),
      console: rectOf(consoleEl),
      dockHidden: !!dock && dock.hidden,
      handleHidden: !!handle && handle.hidden,
      handleCursor: hcs ? hcs.cursor : '',
      handleTabIndex: handle ? handle.getAttribute('tabindex') : null,
      handleRole: handle ? handle.getAttribute('role') : null,
      handleAria: handle ? handle.getAttribute('aria-orientation') : null,
      // A separator with no value is announced as "separator" and nothing else.
      // These are the announced numbers, recorded so they can be compared with
      // what is actually laid out rather than trusted to exist.
      handleAriaMin: handle ? handle.getAttribute('aria-valuemin') : null,
      handleAriaMax: handle ? handle.getAttribute('aria-valuemax') : null,
      handleAriaNow: handle ? handle.getAttribute('aria-valuenow') : null,
      handleControls: handle ? handle.getAttribute('aria-controls') : null,
      // Where the caret went, as the thing it landed on: the rail buttons carry
      // no ids, only a data-rail-action.
      focusRail: document.activeElement
        ? (document.activeElement.getAttribute('data-rail-action') || '')
        : '',
      // Track sizes resolve against the grid's content box, not the border box
      // a rect reports: the workspace's own padding and border are not the
      // dock's to spend. The renderer measures the same way.
      ceiling: ws ? analysisDockCeiling(wsContentHeight(ws)) : null,
      activeId: document.activeElement
        ? (document.activeElement.id || document.activeElement.tagName)
        : null,
      focusTab: document.activeElement
        ? (document.activeElement.getAttribute('data-console-tab') || '')
        : '',
      railDockActive: Array.from(document.querySelectorAll('[data-rail-action]'))
        .filter((b) => b.classList.contains('is-dock-active'))
        .map((b) => b.getAttribute('data-rail-action')),
      activeMode: state.activeTab,
      consoleTab: state.activeConsoleTab,
      headerToggleLabel: (document.getElementById('header-toggle-analysis') || {}).textContent || '',
      saves: window.__dockSaves,
      // Where the grab track is, for the next gesture in the main process.
      handlePoint: handle ? centerOf(handle) : null,
    };
  };
  const resetSaves = () => { window.__dockSaves = 0; };

  // Center of an element, for sendInputEvent in the main process.
  const centerOf = (el) => {
    const r = el.getBoundingClientRect();
    return { x: round(r.x + r.width / 2), y: round(r.y + r.height / 2) };
  };
`;

const PROBE = `(async () => {
${PRELUDE}
  const out = {};
  out.env = {
    apiBaseUrl: String(apiBaseUrl),
    profileLoaded: Boolean(state.profile),
    inner: [window.innerWidth, window.innerHeight],
  };
  out.ready = state.xtermReady === true;

  window.__dockSaves = 0;
  saveProfile = () => { window.__dockSaves += 1; return Promise.resolve(); };

  // The dock is a grid row, not a mode: nothing may answer to a data-panel
  // attribute for it, or the mode machinery would hide it in every mode.
  out.modePanels = document.querySelectorAll('[data-panel="analysis"]').length;
  out.dockMarker = dockEl() ? dockEl().getAttribute('data-analysis-dock') : null;

  // Boot: the default profile has the dock shut, and "shut" has to be an
  // absence -- no row, no box -- rather than a clipped one.
  out.boot = snap();

  openAnalysisDock();
  await settle(3);
  window.renderConsole();
  out.opened = snap();

  // The console inside the dock is a real box with real content.
  setConsoleTab('output');
  setTerminal('dock probe: line one');
  window.renderConsole();
  const consoleNode = document.getElementById('analysis-console');
  out.consoleText = consoleNode ? consoleNode.textContent : '';

  out.handlePoint = centerOf(handleEl());
  return out;
})()`;

// Reads after an input gesture. Each template re-declares the prelude, so the
// helpers exist in every executeJavaScript call.
const PHASE_READ = `(async () => {
${PRELUDE}
  return snap();
})()`;

const HELD_READ = `(async () => {
${PRELUDE}
  const s = snap();
  s.dragging = handleEl().classList.contains('is-dragging');
  s.handlePoint = centerOf(handleEl());
  return s;
})()`;

const AFTER_CLICK_READ = `(async () => {
${PRELUDE}
  await settle(2);
  const s = snap();
  s.handlePoint = centerOf(handleEl());
  return s;
})()`;

const RESTORE_AND_FOCUS = `(async () => {
${PRELUDE}
  setAnalysisDockMaximized(false);
  // Well clear of both clamps, so a 48px step is a step rather than a floor.
  setAnalysisDockHeight(400);
  await settle(2);
  handleEl().focus();
  resetSaves();
  const s = snap();
  s.focused = document.activeElement === handleEl();
  s.handlePoint = centerOf(handleEl());
  return s;
})()`;

// Refocus the separator without disturbing the height: the maximize pass leaves
// focus on a button, and a button does not answer PageDown.
const FOCUS_HANDLE = `(async () => {
${PRELUDE}
  handleEl().focus();
  resetSaves();
  const s = snap();
  s.focused = document.activeElement === handleEl();
  return s;
})()`;

const KEY_READ = `(async () => {
${PRELUDE}
  await settle(2);
  return snap();
})()`;

const RESET_SAVES = `(async () => {
${PRELUDE}
  resetSaves();
  return snap();
})()`;

const CLOSE_READ = `(async () => {
${PRELUDE}
  await settle(2);
  return snap();
})()`;

const FINAL_READ = `(async () => {
${PRELUDE}
  await settle(2);
  const s = snap();
  s.footer = {
    text: document.getElementById('footer-markers').textContent,
    title: document.getElementById('footer-markers').title,
  };
  return s;
})()`;

const POINT_OF = (selector) => `(async () => {
${PRELUDE}
  const b = document.querySelector(${JSON.stringify(selector)});
  return centerOf(b);
})()`;

// Where Ctrl+F landed. The find bar is the terminal's, so both "did it open"
// and "where is the caret" are part of the answer.
const FOCUS_RAIL = `(async () => {
${PRELUDE}
  document.querySelector('[data-rail-action="analysis"]').focus();
  await settle(1);
  const s = snap();
  s.focused = document.activeElement === document.querySelector('[data-rail-action="analysis"]');
  return s;
})()`;

const FOCUS_TAB = (where) => `(async () => {
${PRELUDE}
  document.querySelector('[data-console-tab="${where}"]').focus();
  resetSaves();
  await settle(1);
  const s = snap();
  s.focusedTab = document.activeElement
    ? document.activeElement.getAttribute('data-console-tab') || ''
    : '';
  return s;
})()`;

/**
 * A short workspace under a tall remembered height. This is the state the old
 * probe never reached: it restored 400px in a 1680x1200 window, so the panel was
 * never at a CSS ceiling. Here the remembered height is far above what the
 * window can spare, and the two bugs this guards against were both invisible
 * until it was.
 */
const SHRINK_AND_STEP = `(async () => {
${PRELUDE}
  openAnalysisDock();
  setAnalysisDockMaximized(false);
  setAnalysisDockHeight(900);
  await settle(2);
  handleEl().focus();
  resetSaves();
  const s = snap();
  s.focused = document.activeElement === handleEl();
  s.laidOut = analysisDockLaidOutHeight();
  s.handlePoint = centerOf(handleEl());
  return s;
})()`;

const DOCK_TABS = `(async () => {
${PRELUDE}
  const dock = document.getElementById('analysis-dock-body');
  const tabs = Array.from(document.querySelectorAll('[data-console-tab]'));
  return {
    tabpanel: dock ? dock.getAttribute('role') : null,
    labelledby: dock ? dock.getAttribute('aria-labelledby') : null,
    selected: tabs.filter((t) => t.getAttribute('aria-selected') === 'true')
      .map((t) => t.getAttribute('data-console-tab')),
    labels: tabs.filter((t) => t.getAttribute('aria-selected') === 'true')
      .map((t) => t.id),
    tabindex: tabs.map((t) => t.getAttribute('tabindex')),
    ids: tabs.map((t) => t.id),
  };
})()`;

const FIND_READ = `(async () => {
${PRELUDE}
  await settle(2);
  const bar = document.getElementById('find-bar');
  return {
    findShown: !!bar && !bar.classList.contains('hidden'),
    focus: document.activeElement
      ? (document.activeElement.id || document.activeElement.className || document.activeElement.tagName)
      : 'none',
    inDock: analysisDockHasFocus(),
    consoleTab: state.activeConsoleTab,
    consoleText: analysisConsoleShowsText(),
    consoleHidden: !!document.getElementById('analysis-console')
      && document.getElementById('analysis-console').classList.contains('hidden'),
    mode: state.activeTab,
  };
})()`;

// Close the find bar and put the caret where the next press should come from,
// in one step: a stale caret or an already-open bar would make the read after
// the key ambiguous.
const FIND_RESET = (where) => `(async () => {
${PRELUDE}
  if (typeof closeFindBar === 'function') { closeFindBar(); }
  const bar = document.getElementById('find-bar');
  if (bar) { bar.classList.add('hidden'); }
  ${where};
  await settle(1);
  return document.activeElement ? (document.activeElement.id || document.activeElement.className) : null;
})()`;

// --- Judgement -------------------------------------------------------------

const near = (a, b, slack = 2) => Math.abs(a - b) <= slack;

function runChecks(out) {
  const checks = [];
  const check = (name, passed, detail) => checks.push({ name, passed: Boolean(passed), detail });
  const boot = out.boot;
  if (!out.ready || !boot) {
    check('the renderer booted', false, JSON.stringify(out).slice(0, 400));
    return checks;
  }
  check('the probe ran at zoom 1', out.zoom && out.zoom.factor === 1 && out.zoom.dpr === 1,
    JSON.stringify(out.zoom));
  check('the dock is not a data-panel mode', out.modePanels === 0 && out.dockMarker === 'analysis',
    JSON.stringify({ panels: out.modePanels, marker: out.dockMarker }));

  // Boot: closed means two tracks, no box, and no grab track.
  check('boot ships the dock shut, and shut is an absence',
    boot.open === false && boot.dockHidden && boot.handleHidden
      && !boot.workspaceClasses.includes('is-dock-open') && boot.rows.length === 2,
    JSON.stringify({ open: boot.open, hidden: boot.dockHidden, rows: boot.rows }));
  check('a shut dock has no box at all',
    boot.dock.h === 0 && boot.handle.h === 0 && boot.console.h === 0,
    JSON.stringify({ dock: boot.dock, handle: boot.handle, console: boot.console }));
  check('a shut dock lights no rail dot', boot.railDockActive.length === 0,
    JSON.stringify(boot.railDockActive));

  const opened = out.opened;
  if (!opened) {
    check('the open pass returned', false, 'missing from output');
    return checks;
  }
  const rows = opened.rows;
  // The four tracks are the feature: mode panel, grab track, dock. Each track
  // must be exactly the box that fills it, which is the relation the unit tests
  // cannot see.
  check('opening adds a grab track and a dock track',
    rows.length === 4 && rows[0] === 30, JSON.stringify(rows));
  check('the second track is the mode panel',
    rows.length === 4 && near(rows[1], opened.main.h), rows[1] + ' vs ' + opened.main.h);
  check('the third track is the grab track',
    rows.length === 4 && rows[2] > 0 && near(rows[2], opened.handle.h),
    rows[2] + ' vs ' + opened.handle.h);
  check('the fourth track is the dock',
    rows.length === 4 && near(rows[3], opened.dock.h), rows[3] + ' vs ' + opened.dock.h);
  check('the dock gets the height it remembers',
    near(opened.dock.h, Math.min(opened.height, opened.ceiling))
      && opened.prop === opened.height + 'px',
    JSON.stringify({ dock: opened.dock.h, height: opened.height, ceiling: opened.ceiling, prop: opened.prop }));
  check('the dock sits below the mode panel, with the grab track between them',
    opened.dock.y >= opened.main.y + opened.main.h
      && opened.handle.y > opened.main.y + opened.main.h
      && opened.handle.y + opened.handle.h <= opened.dock.y,
    JSON.stringify({ main: opened.main, handle: opened.handle, dock: opened.dock }));
  check('the dock and the mode panel share the workspace width',
    near(opened.dock.w, opened.main.w) && near(opened.dock.x, opened.main.x),
    JSON.stringify({ main: opened.main, dock: opened.dock }));
  check('the console is laid out inside the dock',
    opened.console.h > 40 && opened.console.h < opened.dock.h
      && opened.console.y >= opened.dock.y,
    JSON.stringify({ console: opened.console, dock: opened.dock }));
  check('an open dock lights its own rail dot and no other',
    opened.railDockActive.length === 1 && opened.railDockActive[0] === 'analysis',
    JSON.stringify(opened.railDockActive));
  check('opening the dock does not change the mode behind it',
    opened.activeMode === boot.activeMode, boot.activeMode + ' -> ' + opened.activeMode);
  check('the grab track is a keyboard-reachable separator',
    opened.handleHidden === false && opened.handleTabIndex === '0'
      && opened.handleRole === 'separator' && opened.handleAria === 'horizontal'
      && opened.handleCursor === 'row-resize',
    JSON.stringify({ tab: opened.handleTabIndex, role: opened.handleRole, cur: opened.handleCursor }));
  check('the header reads the state of the dock', opened.headerToggleLabel === 'Hide Analysis Panel',
    opened.headerToggleLabel);
  check('the dock console renders the terminal text it is given',
    out.consoleText === 'dock probe: line one', JSON.stringify(out.consoleText));
  check('the open pass saw real frames', out.settle && out.settle.missed === 0,
    JSON.stringify(out.settle));

  // --- Drag upward ---------------------------------------------------------
  const drag = out.dragUp;
  if (drag) {
    check('a drag upward grows the dock by the distance dragged',
      near(drag.after.height - drag.before.height, 100, 6),
      drag.before.height + ' -> ' + drag.after.height);
    check('the mode panel gives up exactly what the dock takes',
      near(drag.before.main.h - drag.after.main.h, drag.after.dock.h - drag.before.dock.h, 2),
      JSON.stringify({ before: drag.before.main.h, after: drag.after.main.h }));
    check('the grab track shows the drag while it is held',
      drag.mid.dragging === true && drag.after.dragging !== true,
      JSON.stringify({ mid: drag.mid.dragging, after: drag.after.dragging }));
    check('a finished drag writes the profile once',
      drag.before.saves === 0 && drag.after.saves === 1,
      JSON.stringify({ before: drag.before.saves, after: drag.after.saves }));
    check('the dragged height matches the row it fills',
      near(drag.after.dock.h, drag.after.height), drag.after.dock.h + ' vs ' + drag.after.height);
  }

  // --- Clamps --------------------------------------------------------------
  const up = out.clampedUp;
  if (up) {
    check('dragging past the top stops at what the workspace can spare',
      up.height === up.ceiling && near(up.dock.h, up.ceiling),
      JSON.stringify({ height: up.height, ceiling: up.ceiling, dock: up.dock.h }));
    check('the mode panel keeps its minimum at the ceiling', up.main.h >= 140, String(up.main.h));
  }
  const down = out.clampedDown;
  if (down) {
    check('dragging past the bottom stops at the minimum',
      down.height === 140 && near(down.dock.h, 140),
      JSON.stringify({ height: down.height, dock: down.dock.h }));
    check('the dock keeps its content at the minimum', down.console.h > 40, String(down.console.h));
  }

  // --- Maximize ------------------------------------------------------------
  const max = out.maximized;
  if (max) {
    check('a double click maximizes the dock',
      max.maximized === true && max.workspaceClasses.includes('is-dock-max'),
      JSON.stringify({ max: max.maximized, cls: max.workspaceClasses }));
    check('a maximized dock takes the mode panel entirely',
      max.main.h === 0 && max.mainDisplay === 'none', JSON.stringify({ h: max.main.h, d: max.mainDisplay }));
    check('a maximized dock has no grab track',
      max.handleHidden === true && max.handle.h === 0, JSON.stringify(max.handle));
    check('a maximized dock fills the row the mode panel had',
      max.rows.length === 2 && near(max.rows[1], max.dock.h),
      JSON.stringify({ rows: max.rows, dock: max.dock.h }));
  }
  const restored = out.restored;
  if (restored) {
    check('the maximize button restores the remembered height',
      restored.maximized === false && restored.main.h > 0
        && near(restored.dock.h, restored.height) && !restored.workspaceClasses.includes('is-dock-max'),
      JSON.stringify({ max: restored.maximized, dock: restored.dock.h, height: restored.height }));
  }

  // --- Keyboard ------------------------------------------------------------
  const key = out.keyboard;
  if (key) {
    check('the separator takes focus', key.focus.focused === true, String(key.focus.focused));
    check('ArrowUp grows the dock by one step',
      key.up.height - key.focus.height === 16, key.focus.height + ' -> ' + key.up.height);
    check('Shift+ArrowDown takes the bigger step down',
      key.shiftDown.height - key.up.height === -48, key.up.height + ' -> ' + key.shiftDown.height);
    check('each keyboard resize writes the profile', key.shiftDown.saves === 2, String(key.shiftDown.saves));
    check('Enter maximizes, and focus lands on the button that can undo it',
      key.enterOn.maximized === true
        && key.enterOn.activeId === 'analysis-dock-maximize'
        && key.enterOff.maximized === false
        && key.enterOff.main.h > 0,
      JSON.stringify({
        on: key.enterOn.maximized, focus: key.enterOn.activeId,
        off: key.enterOff.maximized, main: key.enterOff.main.h,
      }));
    check('a key the separator does not own changes nothing',
      key.refocus.focused === true && key.pageDown.height === key.enterOff.height
        && key.pageDown.saves === 0,
      JSON.stringify({ h: key.pageDown.height, was: key.enterOff.height, saves: key.pageDown.saves }));
    // A separator with no value tells a screen reader nothing. The announced
    // range has to be the one the arrows can actually reach in this window, and
    // the announced value has to be the box on screen -- not the remembered
    // height, which may be far above it.
    check('the separator announces the height it is laid out at',
      key.pageDown.handleAriaNow === String(key.pageDown.dock.h)
        && key.pageDown.handleAriaMin === '140',
      JSON.stringify({
        now: key.pageDown.handleAriaNow, dock: key.pageDown.dock.h,
        min: key.pageDown.handleAriaMin,
      }));
    check('the separator announces the range this workspace allows',
      key.pageDown.handleAriaMax === String(key.pageDown.ceiling)
        && key.pageDown.handleControls === 'analysis-dock',
      JSON.stringify({
        max: key.pageDown.handleAriaMax, ceiling: key.pageDown.ceiling,
        controls: key.pageDown.handleControls,
      }));
  }

  // --- A short workspace under a tall remembered height ----------------------
  const short = out.shortWorkspace;
  if (short) {
    // The panel is at the CSS ceiling, and the remembered height is above it.
    check('a tall remembered height is laid out at the ceiling',
      short.start.height === 900 && near(short.start.dock.h, short.start.ceiling)
        && short.start.dock.h < short.start.height,
      JSON.stringify({
        remembered: short.start.height, dock: short.start.dock.h, ceiling: short.start.ceiling,
      }));
    // The fix: one ArrowDown moves the panel on screen. Before it, the key
    // stepped the remembered height (900 -> 884 -> 868 ...) while the panel
    // stayed pinned to the ceiling for ~19 presses.
    check('ArrowDown moves a clamped panel on the first press',
      short.start.dock.h - short.afterOneDown.dock.h === 16,
      JSON.stringify({ before: short.start.dock.h, after: short.afterOneDown.dock.h }));
    check('a second press keeps stepping from what is on screen',
      short.afterOneDown.dock.h - short.afterTwoDown.dock.h === 16,
      JSON.stringify({ before: short.afterOneDown.dock.h, after: short.afterTwoDown.dock.h }));
    // Pressing the track and letting go without moving used to snap the panel
    // down to the JS ceiling, because the drag started from the remembered
    // height rather than the one on screen.
    check('pressing the track without moving does not move the panel',
      near(short.zeroDrag.dock.h, short.afterTwoDown.dock.h, 1),
      JSON.stringify({ held: short.zeroDrag.dock.h, before: short.afterTwoDown.dock.h }));
  }

  // --- The tab pattern ------------------------------------------------------
  const tabs = out.tabs;
  if (tabs) {
    check('the dock body is the tabpanel, and it names its tab',
      tabs.start.tabpanel === 'tabpanel'
        && tabs.start.labelledby === 'console-tab-output',
      JSON.stringify({ role: tabs.start.tabpanel, labelledby: tabs.start.labelledby }));
    check('exactly one tab is selected',
      tabs.start.selected.length === 1 && tabs.start.selected[0] === 'output',
      JSON.stringify(tabs.start.selected));
    // One stop in the tab order, not five.
    check('only the selected tab is in the tab order',
      tabs.start.tabindex.filter((t) => t === '0').length === 1
        && tabs.start.tabindex[tabs.start.ids.indexOf('console-tab-output')] === '0',
      JSON.stringify(tabs.start.tabindex));
    check('ArrowRight selects the next tab and carries the caret to it',
      tabs.afterRight.selected.length === 1 && tabs.afterRight.selected[0] === 'device'
        && tabs.afterRight.labelledby === 'console-tab-device'
        && tabs.afterRightKey.focusTab === 'device',
      JSON.stringify({
        selected: tabs.afterRight.selected, labelledby: tabs.afterRight.labelledby,
        focus: tabs.afterRightKey.focusTab,
      }));
    check('the tab order follows the selection',
      tabs.afterRight.tabindex.filter((t) => t === '0').length === 1
        && tabs.afterRight.tabindex[tabs.afterRight.ids.indexOf('console-tab-device')] === '0',
      JSON.stringify(tabs.afterRight.tabindex));
  }

  // --- The two other doors -------------------------------------------------
  const rail = out.railToggle;
  if (rail) {
    // The mode behind the dock is whatever the app booted to (Home today), so
    // pin "did not move" rather than a tab name that changes with the start
    // view: all three reads must name the same mode.
    check('the rail button opens the dock without changing the mode',
      rail.closed.open === false && rail.opened.open === true
        && rail.opened.railDockActive.indexOf('analysis') !== -1
        && rail.opened.activeMode === rail.closed.activeMode,
      JSON.stringify({ closed: rail.closed.open, opened: rail.opened.open, mode: rail.opened.activeMode }));
    check('the rail button closes the dock again',
      rail.closedAgain.open === false && rail.closedAgain.railDockActive.length === 0
        && rail.closedAgain.activeMode === rail.closed.activeMode,
      JSON.stringify({ open: rail.closedAgain.open, lit: rail.closedAgain.railDockActive }));
    check('the mode is a real workspace tab, not the dock',
      Boolean(rail.closed.activeMode) && rail.closed.activeMode !== 'analysis'
        && rail.closed.activeMode !== 'logs',
      rail.closed.activeMode);
  }
  const footer = out.footerMarkers;
  if (footer) {
    check('the status bar Markers item opens the scan view',
      footer.open === true && footer.consoleTab === 'scan',
      JSON.stringify({ open: footer.open, tab: footer.consoleTab }));
  }
  // Ctrl+F, pressed for real. The rendered dock is on Scan for both reads, so
  // the only difference between them is where the caret sits.
  const ctrlF = out.ctrlF;
  if (ctrlF) {
    // Scan renders into the detail view and hides the <pre>, so focus() on the
    // console goes nowhere. The key used to be swallowed here: it reported
    // success and nothing happened. It has to reach the find bar instead.
    check('Ctrl+F inside the dock on a detail view opens the find bar',
      ctrlF.scanBefore.inDock === true && ctrlF.scanBefore.consoleText === false
        && ctrlF.scanBefore.findShown === false
        && ctrlF.scan.findShown === true && ctrlF.scan.focus === 'find-input',
      JSON.stringify({ before: ctrlF.scanBefore, after: ctrlF.scan }));

    // The dock being open is not where the caret is. With focus in a terminal
    // the key is the terminal's, which is what the old code got wrong by
    // diverting it to the console the moment the panel was on screen.
    check('Ctrl+F in the terminal stays the terminal\'s while the dock is open',
      ctrlF.terminalBefore.inDock === false && ctrlF.terminalBefore.findShown === false
        && ctrlF.terminal.findShown === true && ctrlF.terminal.focus === 'find-input',
      JSON.stringify({ before: ctrlF.terminalBefore, after: ctrlF.terminal }));
  }
  const closed = out.closedByButton;
  if (closed) {
    check('the dock close button shuts it',
      closed.open === false && closed.dockHidden && closed.handleHidden
        && closed.rows.length === 2,
      JSON.stringify({ open: closed.open, rows: closed.rows }));
    // Closing with the caret inside used to drop it on <body>, so a keyboard
    // user had to tab in from the top of the page. The rail's Analysis button
    // is the panel's standing door and the one control that can take it back.
    check('closing the dock hands focus to the button that reopens it',
      closed.focusRail === 'analysis',
      JSON.stringify({ focus: closed.activeId, rail: closed.focusRail }));
  }

  if (out.shot) {
    check('the screenshot is a real image of this window',
      out.shot.empty === false && near(out.shot.width, out.shot.inner[0], 4)
        && near(out.shot.height, out.shot.inner[1], 4),
      JSON.stringify(out.shot));
  }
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

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

app.whenReady().then(async () => {
  if (process.env.ANALYSIS_DOCK_RECHECK) {
    const saved = JSON.parse(fs.readFileSync(process.env.ANALYSIS_DOCK_RECHECK, 'utf8'));
    app.exit(report(runChecks(saved), `recheck of ${process.env.ANALYSIS_DOCK_RECHECK}`) === 0 ? 0 : 1);
    return;
  }

  const win = new BrowserWindow({
    width: 1680,
    height: 1200,
    show: false,
    webPreferences: {
      contextIsolation: true,
      nodeIntegration: false,
      // With the window hidden, a throttled renderer stops servicing the rAF
      // the app's own layout is merged onto.
      backgroundThrottling: false,
      // This probe's own partition: Chromium stores page zoom per origin, and a
      // persisted zoom would rescale every bound recorded here.
      partition: 'analysis-dock-probe',
      // Point the renderer away from a real app server, so the profile it boots
      // from is the built-in default and the dock starts shut.
      additionalArguments: ['--probex-api-port=1', '--probex-api-token='],
    },
  });

  const out = { requested: { width: 1680, height: 1200 } };
  const run = async (script) => {
    if (win.isDestroyed()) { throw new Error('window closed mid-run'); }
    return win.webContents.executeJavaScript(script);
  };
  const send = (type, point, extra = {}) => win.webContents.sendInputEvent({
    type, x: point.x, y: point.y, button: 'left', clickCount: 1, ...extra,
  });
  const click = async (point) => {
    send('mouseMove', point);
    send('mouseDown', point);
    send('mouseUp', point);
    await sleep(140);
  };
  /** Real click twice, so Chromium synthesises dblclick. */
  const doubleClick = async (point) => {
    send('mouseMove', point);
    send('mouseDown', point, { clickCount: 1 });
    send('mouseUp', point, { clickCount: 1 });
    await sleep(40);
    send('mouseDown', point, { clickCount: 2 });
    send('mouseUp', point, { clickCount: 2 });
    await sleep(260);
  };
  /**
   * Press on the grab track, walk to `toY` so mousemove fires, then release.
   * Chromium dispatches input asynchronously, so the mid-gesture read is taken
   * right after the press (for the held class) and the settled state after the
   * release -- reading the height mid-drag would race the event queue.
   */
  const dragTo = async (point, toY, steps = 10) => {
    send('mouseMove', point);
    send('mouseDown', point);
    await sleep(60);
    const before = await run(HELD_READ);
    for (let i = 1; i <= steps; i += 1) {
      await win.webContents.sendInputEvent({
        type: 'mouseMove',
        x: point.x,
        y: Math.round(point.y + ((toY - point.y) * i) / steps),
        button: 'left',
      });
      await sleep(20);
    }
    const mid = await run(HELD_READ);
    await win.webContents.sendInputEvent({ type: 'mouseUp', x: point.x, y: Math.round(toY), button: 'left', clickCount: 1 });
    await sleep(160);
    const after = await run(HELD_READ);
    return { before, mid, after };
  };
  // keyDown/keyUp is enough for the separator, which acts on keydown. A button
  // activates on the keypress, which sendInputEvent spells as a separate `char`
  // event -- without it, Enter on a focused button would do nothing at all and a
  // passing check would only prove the probe never pressed the key.
  const key = async (keyCode, modifiers = [], activate = false) => {
    await win.webContents.sendInputEvent({ type: 'keyDown', keyCode, modifiers });
    if (activate) {
      await win.webContents.sendInputEvent({
        type: 'char', keyCode: keyCode === 'Return' ? '\r' : ' ', modifiers,
      });
    }
    await win.webContents.sendInputEvent({ type: 'keyUp', keyCode, modifiers });
    await sleep(180);
    return run(KEY_READ);
  };

  try {
    await win.loadURL(`file://${path.join(__dirname, '..', 'index.html')}`);
    // Boot is async (settings, tools, xterm); give it room to settle.
    await sleep(2500);
    out.ready = await run('typeof state !== "undefined" && typeof analysisDockCeiling !== "undefined" && state.xtermReady === true');
    // Recorded rather than assumed: every number in this output is in CSS
    // pixels, and a page zoom is the one thing that can rescale all of them.
    out.zoom = {
      factor: win.webContents.getZoomFactor(),
      dpr: (await run('devicePixelRatio')) || null,
    };
    win.webContents.setZoomFactor(1);
    out.bounds = win.getBounds();
    out.contentBounds = win.getContentBounds();
    // The size the window actually got. A 1680x1200 request is clamped by the
    // window manager on a smaller screen, and the short-workspace scenario below
    // has to restore this, not the request.
    out.bootContentSize = [out.contentBounds.width, out.contentBounds.height];

    if (out.ready) {
      const first = await run(PROBE);
      out.env = first.env;
      out.modePanels = first.modePanels;
      out.dockMarker = first.dockMarker;
      out.boot = first.boot;
      out.opened = first.opened;
      out.consoleText = first.consoleText;
      out.settle = await run('window.__dockSettle');

      // 1. Drag the grab track up 100px, from a freshly reset counter.
      await run(RESET_SAVES);
      let p = first.handlePoint;
      out.dragUp = await dragTo(p, p.y - 100);

      // 2. Drag far past the top: the workspace, not 900, is the ceiling.
      p = (await run(AFTER_CLICK_READ)).handlePoint;
      out.clampedUp = (await dragTo(p, 4, 12)).after;

      // 3. Drag far past the bottom: the minimum wins.
      p = (await run(AFTER_CLICK_READ)).handlePoint;
      const innerHeight = await run('window.innerHeight');
      out.clampedDown = (await dragTo(p, innerHeight - 6, 14)).after;

      // 4. Double click on the track maximizes. The handle steps out of the
      // layout while maximized, so the way back is the panel's own button --
      // double-click is documented as maximize-only, not a toggle.
      p = (await run(AFTER_CLICK_READ)).handlePoint;
      await doubleClick(p);
      out.maximized = await run(PHASE_READ);
      await click(await run(POINT_OF('#analysis-dock-maximize')));
      out.restored = await run(PHASE_READ);

      // 5. Keyboard on the focused separator.
      const focus = await run(RESTORE_AND_FOCUS);
      out.keyboard = { focus };
      out.keyboard.up = await key('Up');
      out.keyboard.shiftDown = await key('Down', ['shift']);
      // Enter maximizes and, because the grab track leaves the layout, hands
      // focus to the button that can undo it. That button is what the second
      // press activates.
      out.keyboard.enterOn = await key('Return');
      out.keyboard.enterOff = await key('Return', [], true);
      out.keyboard.refocus = await run(FOCUS_HANDLE);
      out.keyboard.pageDown = await key('PageDown');

      // 5b. A short workspace under a tall remembered height. Both bugs this
      // covers were invisible at 1680x1200 with a 400px restore: the panel was
      // never at the CSS ceiling, so the keyboard always had somewhere to go.
      win.setContentSize(1000, 640);
      await sleep(700);
      out.shortWorkspace = { start: await run(SHRINK_AND_STEP) };
      out.shortWorkspace.afterOneDown = await key('Down');
      out.shortWorkspace.afterTwoDown = await key('Down');
      // A press on the track with no movement at all, read while it is held:
      // starting from the remembered height made this snap the panel down.
      const held = await dragTo(out.shortWorkspace.afterTwoDown.handlePoint, out.shortWorkspace.afterTwoDown.handlePoint.y, 1);
      out.shortWorkspace.zeroDrag = held.mid;
      // Back to the size the window actually booted at -- not the size that was
      // asked for. On a screen smaller than the request the window manager
      // clamps the window, and setting the full request here would grow the
      // window past its own recorded inner size (and past the screenshot check
      // that compares the two).
      win.setContentSize(...out.bootContentSize);
      await sleep(700);

      // 5c. The tab pattern. One tab in the tab order, arrows carry it, and the
      // panel points back at the tab that labels it.
      await run(FOCUS_TAB('output'));
      await sleep(160);
      out.tabs = { start: await run(DOCK_TABS), afterRight: null };
      out.tabs.afterRightKey = await key('Right');
      out.tabs.afterRight = await run(DOCK_TABS);

      // 6. The rail button, as a door and as a toggle.
      await run('closeAnalysisDock({ persist: false }); 1');
      await sleep(160);
      const railPoint = await run(POINT_OF('[data-rail-action="analysis"]'));
      out.railToggle = { closed: await run(AFTER_CLICK_READ) };
      await click(railPoint);
      out.railToggle.opened = await run(AFTER_CLICK_READ);
      await click(railPoint);
      out.railToggle.closedAgain = await run(AFTER_CLICK_READ);

      // 7. The status bar Markers item opens the scan view.
      await click(await run(POINT_OF('#footer-markers')));
      out.footerMarkers = await run(FINAL_READ);

      // 7b. Ctrl+F from the dock and from the terminal, through the real key
      // path. The unit test stubs the containment walk that decides "the key
      // came from inside the panel", so this is the only place that question is
      // answered by Chromium: it needs a real focus, a real key event, and the
      // real handler that xterm's key hook sits in front of.
      out.ctrlF = {};
      await run(FIND_RESET(`document.querySelector('[data-console-tab="scan"]').focus()`));
      await sleep(200);
      out.ctrlF.scanBefore = await run(FIND_READ);
      await key('F', ['control', 'shift']);
      out.ctrlF.scan = await run(FIND_READ);

      // Same key with the caret in the terminal and the dock still open on
      // Scan: the panel on screen is not where focus is, so the key belongs to
      // the terminal.
      await run(FIND_RESET('document.querySelector("#xterm-host textarea, .xterm-helper-textarea").focus()'));
      await sleep(200);
      out.ctrlF.terminalBefore = await run(FIND_READ);
      await key('F', ['control', 'shift']);
      out.ctrlF.terminal = await run(FIND_READ);
      await run('closeFindBar(); 1');
      await sleep(140);

      // 8. The dock's own close button.
      await run(FOCUS_TAB('output'));
      await click(await run(POINT_OF('#analysis-dock-close')));
      out.closedByButton = await run(CLOSE_READ);

      // 9. A screenshot, so a human can see what the run measured. Written only
      // when asked for.
      if (shotPath) {
        const image = await win.webContents.capturePage();
        const size = image.getSize();
        if (!image.isEmpty()) { fs.writeFileSync(shotPath, image.toPNG()); }
        out.shot = {
          empty: image.isEmpty(),
          width: size.width,
          height: size.height,
          inner: out.env.inner,
          file: image.isEmpty() ? null : shotPath,
        };
      }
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

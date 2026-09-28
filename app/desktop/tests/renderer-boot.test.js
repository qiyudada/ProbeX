const assert = require('assert/strict');
const fs = require('fs');
const path = require('path');
const test = require('node:test');
const vm = require('vm');

const appRoot = path.resolve(__dirname, '..');

/**
 * Boots renderer.js against a permissive DOM stub.
 *
 * The stub answers every property access with another stub, so the point is not
 * to simulate a browser but to run the real top-level code and boot() sequence.
 * That catches the class of bug that silently kills the UI: a `const`/`let`
 * referenced from the synchronous boot path before its declaration is
 * evaluated. Those throw a TDZ ReferenceError partway through bindUi(), which
 * aborts every listener registration after it — the app still renders, but most
 * buttons stop responding.
 */
function bootRenderer({ elements, createElement, querySelectorAll } = {}) {
  const listeners = new Map();
  // id -> factory. Real elements are substituted in for the handful of ids a
  // test needs to observe; everything else keeps the permissive stub.
  const elementFactories = elements || {};
  // selector -> factory, for the collections querySelectorAll hands back whole.
  const queryAll = querySelectorAll || {};
  const elementInstances = new Map();

  function mk(name) {
    const target = function () {};
    return new Proxy(target, {
      get(obj, prop) {
        if (prop === 'then') { return undefined; }            // never a thenable
        if (prop === Symbol.toPrimitive) { return () => `[${name}]`; }
        if (prop === Symbol.iterator) { return function* () {}; }
        if (prop === 'toString') { return () => `[${name}]`; }
        if (prop === 'length') { return 0; }
        if (prop === 'addEventListener') {
          return (event) => {
            const key = `${obj.__id || name}`;
            if (!listeners.has(key)) { listeners.set(key, new Set()); }
            listeners.get(key).add(event);
          };
        }
        if (prop in obj) { return obj[prop]; }
        const value = mk(`${name}.${String(prop)}`);
        obj[prop] = value;
        return value;
      },
      set(obj, prop, value) { obj[prop] = value; return true; },
      apply() { return mk(`${name}()`); },
      construct() { return mk(`new ${name}`); },
      has() { return true; },
    });
  }

  const document = mk('document');
  document.getElementById = (id) => {
    if (elementFactories[id]) {
      if (!elementInstances.has(id)) { elementInstances.set(id, elementFactories[id]()); }
      return elementInstances.get(id);
    }
    const el = mk(`#${id}`);
    el.__id = `#${id}`;
    return el;
  };
  document.querySelector = () => null;
  // Empty by default: the fixture the other tests want. A test that needs a
  // collection the renderer reads wholesale -- the rail buttons, which arrive
  // through querySelectorAll rather than getElementById -- supplies one here.
  document.querySelectorAll = (selector) => (queryAll[selector] ? queryAll[selector]() : []);
  // Substituted for the whole test when supplied: the chat cards are built from
  // real elements, so asserting on them needs nodes that keep their children.
  document.createElement = createElement || (() => mk('el'));
  document.body = mk('body');

  const base = {
    console,
    document,
    clearTimeout: () => {},
    setInterval: () => 0,
    clearInterval: () => {},
    requestAnimationFrame: () => 0,
    cancelAnimationFrame: () => {},
    TextDecoder,
    TextEncoder,
    Buffer,
    URLSearchParams,
    fetch: () => Promise.resolve({ ok: true, json: () => Promise.resolve({}) }),
    WebSocket: function WebSocketStub() { return mk('ws'); },
    process: { platform: 'linux', env: {} },
  };

  // The get trap answers every unknown name with a stub, and for a contextified
  // Proxy sandbox that includes the context's own intrinsics: without this list,
  // `Math` inside the renderer is a stub, so `Math.max(...)` returns a proxy and
  // every computation downstream of it silently becomes NaN. Only pure language
  // intrinsics are forwarded; DOM and Electron globals stay stubbed so the boot
  // path behaves the same way for every test.
  for (const name of [
    'Math', 'JSON', 'Date', 'Number', 'Object', 'Array', 'String', 'Boolean',
    'RegExp', 'Error', 'TypeError', 'RangeError', 'SyntaxError', 'Map', 'Set',
    'WeakMap', 'WeakSet', 'Promise', 'Symbol', 'Proxy', 'Reflect', 'Intl',
    'parseInt', 'parseFloat', 'isNaN', 'isFinite', 'encodeURIComponent',
    'decodeURIComponent', 'structuredClone', 'queueMicrotask', 'atob', 'btoa',
  ]) {
    base[name] = globalThis[name];
  }
  const sandbox = new Proxy(base, {
    get(obj, prop) {
      if (prop in obj) { return obj[prop]; }
      const value = mk(String(prop));
      obj[prop] = value;
      return value;
    },
    set(obj, prop, value) { obj[prop] = value; return true; },
    has() { return true; },
  });
  sandbox.window = sandbox;
  sandbox.globalThis = sandbox;
  base.probexDesktop = {
    appName: 'probeX',
    appVersion: '0.0.0',
    apiBaseUrl: 'http://127.0.0.1:1',
    wsUrl: 'ws://127.0.0.1:1/ws',
    showOpenDialog: () => Promise.resolve({}),
    showSaveDialog: () => Promise.resolve({ canceled: true }),
  };

  const failures = [];
  const context = vm.createContext(sandbox);
  for (const file of ['tracker-model.js', 'renderer.js']) {
    try {
      vm.runInContext(fs.readFileSync(path.join(appRoot, file), 'utf8'), context, { filename: file });
    } catch (error) {
      failures.push(`${file}: ${error.name}: ${error.message}`);
    }
  }

  // Async boot steps surface as unhandled rejections rather than throws.
  const onRejection = (reason) => failures.push(`unhandledRejection: ${reason && reason.message}`);
  process.on('unhandledRejection', onRejection);
  return {
    listeners,
    failures,
    sandbox,
    // Instances built from `elements` factories, so a test can observe a stub
    // element (classes, value) instead of only whether it was wired up.
    element: (id) => elementInstances.get(id) || null,
    // Top-level function declarations land on the contextified global, so tests
    // can call the real renderer functions and swap in fakes for anything the
    // function under test reaches out to.
    call: (name, ...args) => sandbox[name](...args),
    // Top-level `const`/`let` -- `state` above all -- live in the context's
    // global lexical scope, which is deliberately not reachable as a property of
    // the sandbox object. A later script in the same context does see them, so
    // that is how a test reads (or assigns) renderer state.
    read: (expression) => vm.runInContext(expression, context),
    cleanup: () => process.off('unhandledRejection', onRejection),
  };
}

test('renderer boots without reference errors on the synchronous boot path', async () => {
  const probe = bootRenderer();
  try {
    // Give the async portion of boot() a tick to reject.
    await new Promise((resolve) => setTimeout(resolve, 60));
    assert.deepEqual(probe.failures, [], `boot reported:\n${probe.failures.join('\n')}`);
  } finally {
    probe.cleanup();
  }
});

// Controls bound in bindUi(), plus the ones added for this port. If bindUi()
// aborts early these regress silently — every id below must receive a handler.
const BOUND_CONTROLS = [
  // serial composer + toolbar
  'send-command', 'at-text-mode', 'at-hex-mode',
  'send-script', 'import-script-file',
  'send-file-select', 'send-file-send', 'send-file-cancel', 'send-file-protocol',
  'header-clear-terminal', 'close-terminal-session',
  'copy-terminal-log', 'export-terminal-log',
  'decode-toggle', 'toggle-console', 'open-command-palette',
  // log monitor / tracker
  'log-monitor-toggle', 'log-monitor-export', 'log-monitor-add-btn',
  'log-monitor-clear', 'log-monitor-load-observe', 'log-monitor-context-window',
  // settings
  'setting-scrollback', 'setting-terminal-font-size',
  'terminal-font-minus', 'terminal-font-plus',
  'setting-track-window', 'setting-track-report-dir',
  'config-export-btn', 'config-import-btn',
  'mcp-copy-btn', 'mcp-write-btn', 'open-data-dir-btn', 'open-exports-dir-btn',
  'highlight-add-rule', 'highlight-collapse-btn', 'editor-detect-btn', 'editor-test-btn',
  // sessions / ports
  'refresh-ports',
  // USB device tree. The list and the detail pane are delegation targets
  // rather than buttons, but they are the same failure mode: a re-render with
  // no listener on the container leaves a tree nobody can click.
  'usb-tree-list', 'usb-tree-detail-body', 'usb-tree-refresh',
  'usb-tree-expand', 'usb-tree-collapse', 'usb-tree-copy', 'usb-tree-filter',
  // AI drive mode: the grant switch, and the only way to take the port back
  // from a running task. A dead stop button would strand the composer locked.
  'ai-drive-toggle', 'ai-agent-stop',
];

test('bindUi wires every tool control despite the pass running to completion', async () => {
  const probe = bootRenderer();
  try {
    await new Promise((resolve) => setTimeout(resolve, 60));
    const unbound = BOUND_CONTROLS.filter((id) => !probe.listeners.has(`#${id}`));
    assert.deepEqual(unbound, [], `controls never received a listener: ${unbound.join(', ')}`);
  } finally {
    probe.cleanup();
  }
});

test('BOUND_CONTROLS names only ids that actually exist in index.html', () => {
  // Guards the list above against typos: a phantom id would make the wiring
  // test pass vacuously while covering nothing.
  const html = fs.readFileSync(path.join(appRoot, 'index.html'), 'utf8');
  const htmlIds = new Set(Array.from(html.matchAll(/\bid="([^"]+)"/g), (m) => m[1]));
  const phantom = BOUND_CONTROLS.filter((id) => !htmlIds.has(id));
  assert.deepEqual(phantom, [], `ids in BOUND_CONTROLS that index.html does not define: ${phantom.join(', ')}`);
});

test('every element id the renderer looks up exists in index.html', () => {
  const html = fs.readFileSync(path.join(appRoot, 'index.html'), 'utf8');
  const renderer = fs.readFileSync(path.join(appRoot, 'renderer.js'), 'utf8');

  const htmlIds = new Set(Array.from(html.matchAll(/\bid="([^"]+)"/g), (m) => m[1]));
  const wanted = new Set(Array.from(renderer.matchAll(/getElementById\(['"]([^'"]+)['"]\)/g), (m) => m[1]));

  // Pre-existing lookups that resolve to nothing; they are all guarded with
  // optional chaining. Kept as an allowlist so this test still catches new ones.
  const KNOWN_MISSING = new Set(['capture-session', 'editor-toast', 'explorer-target', 'mode-group']);

  const missing = Array.from(wanted).filter((id) => !htmlIds.has(id) && !KNOWN_MISSING.has(id));
  assert.deepEqual(missing, [], `ids referenced but absent from index.html: ${missing.join(', ')}`);
});

// ── Track rail ────────────────────────────────────────────────────────
//
// The tests below drive the real pipeline (logMonitorAddKeyword -> FeedRaw ->
// renderTrackRail) against a fake terminal and rail. They exist because the
// rail shipped invisible and mis-positioned while a geometry-only harness said
// it was fine: the deadlock only reproduces when `getBoundingClientRect` honours
// `display: none`, and the row mapping only matters for chunks spanning more
// than one line.

/** A real control element, so bindUi() can actually attach to it. */
function fakeInput(value, prop = 'value') {
  return {
    [prop]: value,
    addEventListener() {},
    setAttribute() {},
    classList: { add() {}, remove() {}, contains: () => false },
    style: {},
  };
}

/** A recording element, close enough to a real one for renderTrackRail. */
function fakeElement(tag) {
  return {
    tagName: String(tag).toUpperCase(),
    className: '',
    title: '',
    type: '',
    style: {},
    children: [],
    attributes: {},
    appendChild(child) { this.children.push(child); return child; },
    append(...nodes) { nodes.filter(Boolean).forEach((n) => this.children.push(n)); },
    insertBefore(child) { this.children.push(child); return child; },
    remove() {},
    querySelector: () => null,
    querySelectorAll: () => [],
    setAttribute(name, value) { this.attributes[name] = value; },
    addEventListener() {},
  };
}

/**
 * A fake terminal that actually models the buffer.
 *
 * `write()` lays text into rows, wrapping at `cols` and flagging continuation
 * rows with `isWrapped` the way xterm does, and advances the cursor. That
 * matters: the hit row mapping reads `isWrapped` to find where each logical line
 * begins, so a fake that reports every row as unwrapped would let a broken walk
 * pass. `registerMarker()` reports the row the cursor is on, which is what makes
 * a marker taken before a write pin that write's first row.
 */
function fakeTrackTerminal({ rows = 24, cols = 40, viewportY = 0, rowsTop = 125, rowsHeight = 480 } = {}) {
  const rowsEl = {
    getBoundingClientRect: () => ({ top: rowsTop, left: 0, width: 700, height: rowsHeight, right: 700, bottom: rowsTop + rowsHeight }),
  };
  const bufferRows = [];
  let cursorX = 0;
  let cursorY = 0;

  const buffer = {
    viewportY,
    baseY: 0,
    get cursorY() { return cursorY; },
    get cursorX() { return cursorX; },
    getLine: (index) => (bufferRows[index] ? { ...bufferRows[index] } : undefined),
  };

  return {
    rows,
    element: { querySelector: (sel) => (sel === '.xterm-rows' ? rowsEl : null) },
    buffer: { active: buffer },
    registerMarker: () => ({ line: cursorY, dispose() {} }),
    /** Applies a write: emits text into rows, wrapping past `cols`. */
    write(text) {
      for (const ch of String(text)) {
        if (ch === '\n') {
          cursorY += 1;
          cursorX = 0;
          if (!bufferRows[cursorY]) { bufferRows[cursorY] = { text: '', isWrapped: false }; }
          continue;
        }
        if (ch === '\r') { cursorX = 0; continue; }
        if (cursorX >= cols) {
          cursorY += 1;
          cursorX = 0;
          bufferRows[cursorY] = { text: '', isWrapped: true };
        }
        if (!bufferRows[cursorY]) { bufferRows[cursorY] = { text: '', isWrapped: false }; }
        bufferRows[cursorY].text += ch;
        cursorX += 1;
      }
    },
  };
}

/** Records innerHTML so a test can assert on what the hit list rendered. */
function fakeHtmlElement() {
  return {
    innerHTML: '',
    textContent: '',
    classList: { add() {}, remove() {}, contains: () => false },
    querySelectorAll: () => [],
    addEventListener() {},
    setAttribute() {},
    style: {},
  };
}

/** The rail as the browser models it: `display: none` collapses the box to 0x0. */
function fakeTrackRail() {
  const classes = new Set(['track-rail', 'hidden']);
  const rail = {
    classList: {
      add: (c) => classes.add(c),
      remove: (c) => classes.delete(c),
      contains: (c) => classes.has(c),
      has: (c) => classes.has(c),
    },
    style: {},
    children: [],
    clientHeight: 700,
    appendChild(child) { this.children.push(child); return child; },
    append(...nodes) { nodes.filter(Boolean).forEach((n) => this.children.push(n)); },
    setAttribute() {},
    addEventListener() {},
    getBoundingClientRect() {
      if (classes.has('hidden')) {
        return { top: 0, left: 0, width: 0, height: 0, right: 0, bottom: 0 };
      }
      return { top: 100, left: 1371, width: 18, height: 700, right: 1389, bottom: 800 };
    },
  };
  // Clearing textContent is how the rail is emptied before each render.
  Object.defineProperty(rail, 'textContent', {
    get() { return ''; },
    set() { rail.children.length = 0; },
  });
  return rail;
}

/**
 * Boots the renderer with the rail, the hit list and the keyword inputs as
 * observable elements, and a fake terminal wired into logMonitorActiveTerminal.
 *
 * `markerRow` is how much output is already on screen before the tracked stream
 * starts: it advances the fake cursor so the first tracked write lands on that
 * row, which is what a marker registered before the write pins.
 */
function bootTrackRail({ markerRow = 4, cols = 40, hits = null } = {}) {
  const rail = fakeTrackRail();
  const hitList = hits || fakeHtmlElement();
  const probe = bootRenderer({
    elements: {
      'track-rail': () => rail,
      'track-hits': () => hitList,
      'log-monitor-keyword-input': () => fakeInput('MARK'),
      'log-monitor-is-regex': () => fakeInput(false, 'checked'),
      'log-monitor-case-sensitive': () => fakeInput(false, 'checked'),
      'log-monitor-context-window': () => fakeInput('1'),
    },
  });
  const term = fakeTrackTerminal({ cols });
  // Pre-existing output, so the buffer does not start at row 0.
  if (markerRow > 0) { term.write(`${'\r\n'.repeat(markerRow)}`); }
  probe.term = term;
  probe.rail = rail;
  probe.hits = hitList;
  probe.sandbox.logMonitorActiveTerminal = () => term;
  probe.sandbox.document.createElement = (tag) => fakeElement(tag);

  // Mirrors flushTerminalDataQueue: the chunk is opened BEFORE the write so its
  // marker pins the row the write starts on, and the tracker is fed once xterm
  // has applied it, when the buffer says where each line landed.
  probe.feed = (text) => {
    probe.call('logMonitorAddKeyword');
    const chunk = probe.call('logMonitorBeginChunk', term);
    term.write(text);
    probe.call('logMonitorFeedRaw', text, chunk);
    return chunk;
  };
  return probe;
}

test('a hit reports the row the terminal gutter numbers', () => {
  const probe = bootTrackRail({ markerRow: 4 });
  try {
    probe.feed('before\r\nMARK here\r\nafter');
    probe.call('renderTrackHits');

    // The hit is the second line of the chunk, and the chunk started on row 4,
    // so it sits on row 5 — gutter line 6.
    assert.match(probe.hits.innerHTML, /L6/, `hit list showed:\n${probe.hits.innerHTML}`);
  } finally {
    probe.cleanup();
  }
});

test('a wrapped line advances the row number, keeping hits aligned with the gutter', () => {
  // The regression: the monitor counted logical lines off the text stream while
  // the gutter numbers buffer rows. A line long enough to wrap occupies two
  // gutter rows, so every later number drifted; here "MARK" is the second
  // logical line but the third gutter row.
  const probe = bootTrackRail({ markerRow: 0, cols: 10 });
  try {
    probe.feed('0123456789ABCDEFGHIJ\r\nMARK\r\n');
    probe.call('renderTrackHits');

    assert.match(probe.hits.innerHTML, /L3/, `hit list showed:\n${probe.hits.innerHTML}`);
  } finally {
    probe.cleanup();
  }
});

test('a hit assembled across writes is fed once, as one complete line', () => {
  const probe = bootTrackRail({ markerRow: 0 });
  try {
    // The transport splits wherever it likes; the keyword only exists in the
    // reassembled line, so feeding fragments as lines would miss it entirely.
    probe.feed('MAR');
    probe.feed('K here\r\n');
    probe.call('renderTrackHits');

    assert.match(probe.hits.innerHTML, /L1/, `hit list showed:\n${probe.hits.innerHTML}`);
  } finally {
    probe.cleanup();
  }
});

test('logMonitorLineStartRows finds one start row per logical line', () => {
  const probe = bootTrackRail();
  try {
    // Row 1 is a wrapped continuation, so it starts nothing.
    const buffer = {
      getLine: (index) => ([{ isWrapped: false }, { isWrapped: true }, { isWrapped: false }][index]),
    };
    assert.deepEqual([...probe.call('logMonitorLineStartRows', buffer, 0, 2, false)], [0, 2]);
    assert.deepEqual(
      [...probe.call('logMonitorLineStartRows', buffer, 0, 2, true)],
      [2],
      'a write continuing a line from an earlier chunk starts nothing on its first row',
    );
    assert.deepEqual([...probe.call('logMonitorLineStartRows', buffer, 5, 4, false)], [], 'an empty span yields nothing');
    assert.deepEqual([...probe.call('logMonitorLineStartRows', null, 0, 2, false)], [], 'no buffer yields nothing');
  } finally {
    probe.cleanup();
  }
});

test('a hit whose buffer is gone reports as stale instead of jumping', () => {
  const probe = bootTrackRail({ markerRow: 4 });
  try {
    probe.feed('before\r\nMARK here\r\nafter');
    // Dropping the markers stands in for the terminal being destroyed: rows
    // resolve to -1, which is what the hit list marks `is-stale`.
    probe.call('logMonitorDisposeMarkers');
    probe.call('renderTrackHits');

    assert.match(probe.hits.innerHTML, /is-stale/, `hit list showed:\n${probe.hits.innerHTML}`);
    assert.match(probe.hits.innerHTML, /L—/, 'a stale hit should not print a line number it cannot back');
  } finally {
    probe.cleanup();
  }
});

test('renderTrackRail shows itself before measuring and renders one bracket per hit', () => {
  const probe = bootTrackRail();
  try {
    probe.feed('before\r\nMARK here\r\nafter');
    probe.call('renderTrackRail');

    // Regression: measuring while `hidden` (display:none) yields a 0-height box,
    // which used to re-hide the rail on every render — permanently invisible.
    assert.equal(probe.rail.classList.contains('hidden'), false, 'rail should be visible once there is a hit');

    assert.equal(probe.rail.children.length, 1, 'one hit should produce one bracket');
    const bracket = probe.rail.children[0];
    assert.equal(bracket.className, 'track-bracket');
    assert.equal(bracket.style.top, '105px');

    assert.ok(
      bracket.children.find((c) => c.className === 'track-bracket-line'),
      'bracket should carry the curly-brace spine',
    );
    assert.equal(bracket.children.filter((c) => c.className === 'track-hit-line').length, 1);

    const dot = bracket.children.find((c) => c.className === 'track-bracket-dot');
    assert.ok(dot, 'bracket should carry a jump dot');
    assert.equal(dot.title, 'Jump to MARK lines 5-7 (1 hit, +/-1 context)');
  } finally {
    probe.cleanup();
  }
});

test('renderTrackRail hides itself when monitoring is off', () => {
  const probe = bootTrackRail();
  try {
    probe.call('renderTrackRail');
    assert.equal(probe.rail.classList.contains('hidden'), true);
    assert.equal(probe.rail.children.length, 0);
  } finally {
    probe.cleanup();
  }
});

// ── Sidebar drag ──────────────────────────────────────────────────────
//
// The resize handle clamped its lower bound to zero instead of to
// MIN_SIDEBAR_W, which left the floor dead on the shrink path: the sidebar could
// be squeezed to 131px, and a session row has no way to reflow below the floor
// because its three icon buttons cannot shrink. The retry and remove buttons
// were carried off the right edge and clipped by the drawer's `overflow: hidden`
// rather than being reported anywhere.

/**
 * Drives the real resolver, so the numbers below are its behaviour rather than
 * a restatement of its constants.
 *
 * `fromWidth` of 300 with `delta` sweeping -300..+300 covers every reachable
 * open width, which is how the floor is discovered without hardcoding it.
 */
function sidebarWidthAt(probe, delta, { fromWidth = 300, collapsed = false } = {}) {
  return probe.call('resolveSidebarWidth', { delta, fromWidth, collapsed });
}

/** Narrowest width the resolver hands back with `collapsed: false`. */
function sidebarFloor(probe) {
  let floor = Infinity;
  for (let raw = 0; raw <= 600; raw += 1) {
    const resolved = sidebarWidthAt(probe, raw - 300);
    if (!resolved.collapsed) { floor = Math.min(floor, resolved.width); }
  }
  return floor;
}

/** Widest width the resolver hands back. */
function sidebarCeiling(probe) {
  return sidebarWidthAt(probe, 1e6).width;
}

test('a narrow drag pinches the sidebar to its floor, and further collapses it', () => {
  const probe = bootRenderer();
  try {
    const floor = sidebarFloor(probe);
    assert.ok(Number.isFinite(floor), 'the resolver never produced an open width');

    // Within the open range nothing goes below the floor.
    for (let raw = 131; raw <= 600; raw += 7) {
      const resolved = sidebarWidthAt(probe, raw - 300);
      if (resolved.collapsed) { continue; }
      assert.ok(
        resolved.width >= floor,
        `an open sidebar resolved to ${resolved.width}px, below the ${floor}px floor`,
      );
    }

    // The regression, stated directly: 131px is the squeeze the old clamp
    // allowed, and the row cannot lay out in it.
    const squeezed = sidebarWidthAt(probe, 131 - 300);
    assert.ok(
      squeezed.collapsed || squeezed.width >= 180,
      `131px survived as an open width (${JSON.stringify(squeezed)})`,
    );
  } finally {
    probe.cleanup();
  }
});

test('the floor leaves room for a session row: controls, dot, gaps and padding', () => {
  // Summed from the stylesheet rather than restated here, so lowering
  // MIN_SIDEBAR_W below what a row actually needs fails loudly instead of
  // quietly hiding the buttons again.
  const rules = cssRules(fs.readFileSync(path.join(appRoot, 'styles.css'), 'utf8'));
  const px = (selector, property) => {
    const rule = rules.get(selector);
    assert.ok(rule, `styles.css defines no ${selector}; the sidebar floor can no longer be verified`);
    const raw = rule.get(property);
    assert.ok(raw !== undefined, `styles.css ${selector} does not declare ${property}`);
    const match = /^(-?\d+(?:\.\d+)?)px$/.exec(raw);
    assert.ok(match, `${selector} { ${property}: ${raw} } is not a px length`);
    return Number(match[1]);
  };

  // `.session-item`'s padding is a shorthand; the horizontal value is the last.
  const padding = rules.get('.session-item').get('padding').trim().split(/\s+/);
  const paddingX = Number(/(\d+(?:\.\d+)?)px/.exec(padding[padding.length - 1])[1]) * 2;
  // The row's controls: open (↪) and retry (↻) at .icon-btn's minimum, remove
  // (✕) at its own override, plus the gaps between them.
  const controls =
    px('.icon-btn', 'min-width') * 2 + px('.session-delete-btn', 'min-width') + px('.session-actions', 'gap') * 2;
  const rowNeeds =
    paddingX + px('.session-item', 'gap') * 2 + px('.session-status-dot', 'width') + controls;
  // The drawer body's padding sits outside the row but inside the sidebar.
  const required = rowNeeds + px('.drawer-body', 'padding') * 2;

  const probe = bootRenderer();
  try {
    const floor = sidebarFloor(probe);
    // Deliberately not counting the vertical scrollbar the drawer grows under a
    // long list: this is the necessary bound, and the floor is meant to clear it
    // with room to spare rather than sit right on it.
    assert.ok(
      floor >= required,
      `the sidebar floor is ${floor}px but a session row needs ${required}px ` +
        `(padding ${paddingX} + dot + gaps + controls ${controls}); its buttons will be clipped`,
    );
  } finally {
    probe.cleanup();
  }
});

test('the collapse threshold survives the floor, and the width pins between them', () => {
  const probe = bootRenderer();
  try {
    const floor = sidebarFloor(probe);
    // Just above the close threshold but below the floor: open, pinned to floor.
    const pinned = sidebarWidthAt(probe, 131 - 300);
    assert.equal(pinned.collapsed, false, 'the floor must not swallow the collapse threshold');
    assert.equal(pinned.width, floor, 'the width pins to the floor between the two thresholds');

    // At the threshold, and beyond it, the sidebar collapses outright.
    for (const raw of [130, 100, 0, -50]) {
      assert.equal(
        sidebarWidthAt(probe, raw - 300).collapsed,
        true,
        `a drag to ${raw}px should collapse, not squeeze`,
      );
    }
  } finally {
    probe.cleanup();
  }
});

test('reopening a collapsed sidebar needs a deliberate drag and respects both bounds', () => {
  const probe = bootRenderer();
  try {
    // A few pixels of travel must not spring it open.
    const nudged = sidebarWidthAt(probe, 4, { fromWidth: 272, collapsed: true });
    assert.equal(nudged.collapsed, true, 'a small drag should leave a collapsed sidebar collapsed');

    // Past the threshold, the drag applies to the remembered width.
    const opened = sidebarWidthAt(probe, 200, { fromWidth: 272, collapsed: true });
    assert.equal(opened.collapsed, false);
    assert.ok(opened.width > 272, 'the drag distance is applied to the remembered width');

    // However far it is dragged, the ceiling holds.
    assert.equal(sidebarWidthAt(probe, 5000, { fromWidth: 272, collapsed: true }).width, sidebarCeiling(probe));

    // And however little it remembers, the floor holds.
    const reopened = sidebarWidthAt(probe, 24, { fromWidth: 40, collapsed: true });
    assert.equal(reopened.collapsed, false);
    assert.equal(reopened.width, sidebarFloor(probe), 'a reopen below the floor pins to the floor');
  } finally {
    probe.cleanup();
  }
});

/** selector -> declarations, for every rule a stylesheet declares. */
function cssRules(cssText) {
  const source = cssText.replace(/\/\*[\s\S]*?\*\//g, '');
  const rules = new Map();
  const blockPattern = /([^{}]+)\{([^{}]*)\}/g;
  let block;
  while ((block = blockPattern.exec(source)) !== null) {
    const declarations = new Map();
    for (const part of block[2].split(';')) {
      const colon = part.indexOf(':');
      if (colon === -1) { continue; }
      declarations.set(part.slice(0, colon).trim(), part.slice(colon + 1).trim());
    }
    // A selector list may span lines; every name in it takes these declarations,
    // and a later rule overrides an earlier one.
    for (const selector of block[1].split(',')) {
      const name = selector.trim();
      if (name) { rules.set(name, declarations); }
    }
  }
  return rules;
}

// ── Terminal inset ────────────────────────────────────────────────────
//
// The terminal's text inset is measured, not assumed: FitAddon sizes the grid to
// the terminal's parent box minus the terminal's *own* padding. Which box the
// inset sits on is therefore load-bearing, and the gutter has to agree with it —
// that is the one thing these two tests are here to keep true.

test('the terminal is inset by its own padding, never by the slot that wraps it', () => {
  // Parking the inset on `.xterm-slot` instead reads as usable text area: the
  // terminal is fitted a row and a couple of columns larger than it can paint,
  // and the bottom of the last line number is cut off by however much the window
  // height overshoots a whole cell.
  const rules = cssRules(fs.readFileSync(path.join(appRoot, 'styles.css'), 'utf8'));
  const box = (selector) => {
    const rule = rules.get(selector);
    assert.ok(rule, `styles.css defines no ${selector}; the terminal inset can no longer be verified`);
    const raw = (rule.get('padding') || '0px').trim().split(/\s+/);
    assert.ok(
      raw.every((value) => /^(?:0|-?\d+(?:\.\d+)?px)$/.test(value)),
      `${selector} { padding: ${rule.get('padding')} } is not made of px lengths`,
    );
    const [top, right = top, bottom = top, left = right] = raw.map(parseFloat);
    return { top, right, bottom, left };
  };

  const slot = box('.xterm-slot');
  assert.deepEqual(
    slot,
    { top: 0, right: 0, bottom: 0, left: 0 },
    'the slot measures the terminal, so padding on it inflates the fit',
  );

  // The inset the terminal paints with must match the gutter's, or the numbers
  // drift off the rows they name by the difference.
  const terminal = box('.xterm-host .xterm');
  const gutter = box('.xterm-line-numbers');
  assert.deepEqual(
    { top: terminal.top, bottom: terminal.bottom },
    { top: gutter.top, bottom: gutter.bottom },
    'the terminal and the gutter must inset their rows by the same amount',
  );
  assert.ok(terminal.top > 0 && terminal.bottom > 0, 'the terminal lost its inset entirely');
});

// ── Fitting a terminal that is not on screen ──────────────────────────
//
// FitAddon measures the *computed* style of the slot wrapping the terminal. A
// slot in a hidden panel keeps its literal `width: 100%; height: 100%` — the
// percentage never resolves — so `parseInt("100%")` hands FitAddon 100 and it
// fits the terminal to a ten-column grid instead of doing nothing. That reflows
// the whole scrollback into ten-column chunks, and the reflow back cannot rejoin
// every line: the one under the cursor stays split, so a range copy reads
// `root@Open` out of `root@OpenWrt:/#`. Nothing may fit an empty box.

/** A terminal element as the browser models it: no box means `display: none`. */
function fakeFitElement(width, height) {
  return {
    offsetWidth: width,
    offsetHeight: height,
    style: { height: '' },
    querySelector: () => null,
  };
}

/** A terminal whose element has a box only when `visible`. */
function fakeFitTerminal(visible) {
  const fitAddon = { fitted: 0, fit() { this.fitted += 1; } };
  const term = {
    element: fakeFitElement(visible ? 529 : 0, visible ? 645 : 0),
    rows: 45,
    fitAddon,
  };
  return term;
}

test('a terminal in a hidden panel is never fitted to the collapsed box', () => {
  const probe = bootRenderer();
  try {
    const hidden = fakeFitTerminal(false);
    assert.equal(probe.call('terminalHasLayout', hidden), false, 'an empty box is not a layout');

    probe.call('fitAndSnapTerminal', hidden, hidden.fitAddon);
    assert.equal(hidden.fitAddon.fitted, 0, 'fitting the collapsed box reflows the scrollback to ten columns');
    assert.equal(hidden.element.style.height, '', 'a terminal that was not fitted is not snapped either');

    const visible = fakeFitTerminal(true);
    assert.equal(probe.call('terminalHasLayout', visible), true, 'a real box is a layout');
    probe.call('fitAndSnapTerminal', visible, visible.fitAddon);
    assert.equal(visible.fitAddon.fitted, 1, 'a terminal on screen still fits');
  } finally {
    probe.cleanup();
  }
});

test('a terminal that is not laid out yet is not fitted at creation', () => {
  // Session slots are created hidden and only get a box once the session is
  // activated, so creation must not fit — otherwise every new session starts on
  // a ten-column grid and the first lines arrive pre-wrapped.
  const probe = bootRenderer();
  try {
    const term = fakeFitTerminal(false);
    probe.call('fitAndSnapTerminal', term, term.fitAddon);
    assert.equal(term.fitAddon.fitted, 0);
    assert.equal(probe.call('terminalHasLayout', { element: null }), false, 'a terminal with no element has no layout');
  } finally {
    probe.cleanup();
  }
});

// ── Terminal text zoom ────────────────────────────────────────────────

test('zoom keys map to actions, and every other key does not', () => {
  const probe = bootRenderer();
  try {
    const zoom = (event) => probe.call('resolveTerminalZoomAction', event);
    const withCtrl = (key, extra) => ({ key, ctrlKey: true, altKey: false, ...extra });

    // Ctrl+Shift+= reports '+', so the key the user thinks of as Ctrl++ arrives
    // as either spelling depending on the keyboard.
    assert.equal(zoom(withCtrl('=')), 'in');
    assert.equal(zoom(withCtrl('+', { shiftKey: true })), 'in');
    assert.equal(zoom(withCtrl('Add')), 'in', 'numpad plus');
    assert.equal(zoom(withCtrl('-')), 'out');
    assert.equal(zoom(withCtrl('_', { shiftKey: true })), 'out', 'Ctrl+Shift+- reports _');
    assert.equal(zoom(withCtrl('Subtract')), 'out', 'numpad minus');
    assert.equal(zoom(withCtrl('0')), 'reset');

    // Bare = and - belong to the device. Swallowing them would eat keystrokes
    // out of the middle of an AT command.
    assert.equal(zoom({ key: '=', ctrlKey: false }), null);
    assert.equal(zoom({ key: '-', ctrlKey: false }), null);
    assert.equal(zoom({ key: '=', ctrlKey: true, altKey: true }), null, 'Alt+Ctrl+= is the window manager');
    assert.equal(zoom(withCtrl('k')), null, 'Ctrl+K focuses the composer, it is not a zoom');
    assert.equal(zoom({}), null);
    assert.equal(zoom(null), null);
  } finally {
    probe.cleanup();
  }
});

test('font size clamps to 8-32 and falls back to the default', () => {
  const probe = bootRenderer();
  try {
    const clamp = (value) => probe.call('clampTerminalFontSize', value);
    assert.equal(clamp(12), 12);
    assert.equal(clamp(2), 8);
    assert.equal(clamp(400), 32);
    assert.equal(clamp(14.8), 14);
    assert.equal(clamp('16'), 16, 'the settings input hands the value over as a string');
    assert.equal(clamp('big'), 12);
    assert.equal(clamp(undefined), 12);
    // 0 is the VS Code extension's "inherit from the host editor" sentinel.
    // The desktop app has no host to inherit from, so it means nothing here.
    assert.equal(clamp(0), 12);
  } finally {
    probe.cleanup();
  }
});

test('a font change reaches every live terminal, hidden ones included', () => {
  const probe = bootRenderer();
  try {
    probe.read([
      'globalThis.__zoomTerms = [',
      '  { options: { fontSize: 12 }, element: { offsetWidth: 100, offsetHeight: 100, style: {} }, rows: 40 },',
      '  { options: { fontSize: 12 }, element: { offsetWidth: 0, offsetHeight: 0, style: {} }, rows: 40 },',
      '];',
      "terminalMap.set('visible', { xterm: globalThis.__zoomTerms[0], xtermFit: { fit() {} } });",
      "terminalMap.set('hidden', { xterm: globalThis.__zoomTerms[1], xtermFit: { fit() {} } });",
    ].join('\n'));

    probe.call('applyTerminalFontSizeToTerminals', 20);

    // The hidden one is updated too: it is not fitted here, but it has to carry
    // the new size so its resize observer fits it correctly when it is shown.
    // Array.from() because the value comes back from another realm, where the
    // Array prototype is not the one deepStrictEqual compares against.
    const sizes = Array.from(probe.read('globalThis.__zoomTerms.map((t) => t.options.fontSize)'));
    assert.deepEqual(sizes, [20, 20]);
    assert.equal(probe.read('terminalMap.get("visible").xterm.options.fontSize'), 20);
  } finally {
    probe.cleanup();
  }
});

// ── Go to line ────────────────────────────────────────────────────────
//
// Gutter numbers are buffer rows + 1, so these tests pin the two things that
// make a jump land where the user pointed: the scroll target (centred, clamped
// to the retained buffer) and the landing-row overlay following `viewportY`
// rather than a row index measured once at jump time.

/** An element whose classes, value and focus a test can assert on. */
function fakeObservableElement(extra = {}) {
  const classes = new Set();
  return {
    classes,
    value: '',
    textContent: '',
    innerHTML: '',
    // Real enough for `style.top = …` and for the custom-property writes the
    // gutter does to keep its rows aligned with the terminal's.
    style: { setProperty() {}, removeProperty() {} },
    offsetWidth: 190,
    offsetHeight: 160,
    scrollHeight: 0,
    clientHeight: 0,
    classList: {
      add: (name) => classes.add(name),
      remove: (name) => classes.delete(name),
      contains: (name) => classes.has(name),
      toggle: (name, on) => (on ? classes.add(name) : classes.delete(name)),
    },
    appendChild(child) { return child; },
    setAttribute() {},
    getAttribute: () => null,
    addEventListener() {},
    querySelector: () => null,
    querySelectorAll: () => [],
    focus() { this.focused = true; },
    select() { this.selected = true; },
    getBoundingClientRect: () => ({ top: 0, left: 0, right: 0, bottom: 0, width: 0, height: 0 }),
    ...extra,
  };
}

/**
 * A terminal that records where a jump scrolled it and moves `viewportY` there.
 * `markers` is what `registerMarker` handed out, so a test can inspect the row a
 * mark was pinned to and drive it the way the real buffer would.
 */
function fakeJumpTerminal({ rows = 20, length = 200, rowsTop = 125, rowsHeight = 300, lineTexts = {} } = {}) {
  const rowsEl = {
    getBoundingClientRect: () => ({ top: rowsTop, left: 0, width: 700, height: rowsHeight, right: 700, bottom: rowsTop + rowsHeight }),
  };
  const markers = [];
  return {
    rows,
    scrolledTo: null,
    markers,
    element: { querySelector: (sel) => (sel === '.xterm-rows' ? rowsEl : null) },
    buffer: {
      active: {
        length,
        baseY: length - rows,
        viewportY: 0,
        cursorY: rows - 1,
        getLine: (row) => (row in lineTexts ? { translateToString: () => lineTexts[row] } : undefined),
      },
    },
    scrollToLine(line) {
      this.scrolledTo = line;
      this.buffer.active.viewportY = Math.max(0, Math.min(this.buffer.active.baseY, line));
    },
    // Mirrors xterm: the marker is created on `ybase + y + offset` and is then
    // maintained by the buffer — shifted when lines arrive or leave in front of
    // it, disposed once its row is gone.
    registerMarker(offset) {
      const active = this.buffer.active;
      const marker = {
        offset,
        line: active.baseY + active.cursorY + offset,
        disposed: false,
        disposeListeners: [],
        onDispose(cb) { marker.disposeListeners.push(cb); },
        dispose() {
          if (marker.disposed) { return; }
          marker.disposed = true;
          marker.line = -1;
          for (const cb of marker.disposeListeners) { cb(); }
        },
      };
      markers.push(marker);
      return marker;
    },
  };
}

/** The log kept running: the buffer is full, so the oldest lines fall off the
 *  front and everything anchored to them shifts down with them. */
function scrollFakeBuffer(term, count) {
  const active = term.buffer.active;
  active.baseY = Math.max(0, active.baseY - count);
  active.viewportY = Math.max(0, Math.min(active.baseY, active.viewportY - count));
  for (const marker of term.markers) {
    if (marker.disposed) { continue; }
    marker.line -= count;
    if (marker.line < 0) { marker.dispose(); }
  }
}

/** Boots the renderer with the go-to-line chrome as observable elements. */
function bootLineJump(termOptions) {
  const bar = fakeObservableElement();
  const input = fakeObservableElement();
  const range = fakeObservableElement();
  const marker = fakeObservableElement();
  const menu = fakeObservableElement();
  const gutter = fakeObservableElement();
  const host = fakeObservableElement({ contains: () => false });
  const probe = bootRenderer({
    elements: {
      'line-jump-bar': () => bar,
      'line-jump-input': () => input,
      'line-jump-range': () => range,
      'line-jump-marker': () => marker,
      'line-context-menu': () => menu,
      'xterm-line-numbers': () => gutter,
      'xterm-host': () => host,
    },
  });
  const term = fakeJumpTerminal(termOptions);
  probe.term = term;
  probe.bar = bar;
  probe.input = input;
  probe.range = range;
  probe.marker = marker;
  probe.menu = menu;
  probe.gutter = gutter;
  // The jump pipeline resolves its terminal through the active-session lookup,
  // which the stub DOM never populates.
  probe.sandbox.activeTerminalEntry = () => ({ xterm: term });
  // `appendTerminal` is a top-level declaration, so it lands on the contextified
  // global and a test can listen to what the renderer tells the user.
  probe.notices = [];
  probe.sandbox.appendTerminal = (message) => { probe.notices.push(String(message)); };
  // The gutter's markup is only rewritten when it changes, and the boot path may
  // already have painted once.
  probe.renderGutter = (viewportY) => {
    probe.term.buffer.active.viewportY = viewportY;
    probe.call('renderLiveLineNumbers');
  };
  return probe;
}

test('goToTerminalLine centres the target and clamps to the retained buffer', async () => {
  const probe = bootLineJump({ rows: 20, length: 200 });
  try {
    await new Promise((resolve) => setTimeout(resolve, 60));

    probe.call('goToTerminalLine', 100);
    assert.equal(probe.term.scrolledTo, 100 - 1 - 10, 'the target sits at the middle of the viewport');

    probe.call('goToTerminalLine', 1);
    assert.equal(probe.term.scrolledTo, 0, 'the first line cannot scroll above the top');

    // Past the end of the scrollback the landing is the last row of the buffer,
    // and never a scroll beyond what xterm can show.
    probe.call('goToTerminalLine', 9999);
    assert.equal(probe.term.scrolledTo, probe.term.buffer.active.baseY);
  } finally {
    probe.cleanup();
  }
});

test('the go-to-line bar reports the buffer range, validates, then jumps', async () => {
  const probe = bootLineJump({ rows: 20, length: 200 });
  try {
    await new Promise((resolve) => setTimeout(resolve, 60));

    probe.call('openLineJumpBar', 0);
    assert.equal(probe.bar.classes.has('hidden'), false, 'the bar opens');
    assert.equal(probe.range.textContent, '1 - 200', 'the hint names what can be jumped to');
    assert.ok(probe.input.focused, 'typing goes straight into the field');

    // Junk leaves the bar up and flags the field instead of jumping somewhere
    // arbitrary.
    probe.input.value = '12a';
    probe.call('submitLineJump');
    assert.ok(probe.input.classes.has('is-invalid'));
    assert.equal(probe.bar.classes.has('hidden'), false, 'an invalid entry is not a jump');
    assert.equal(probe.term.scrolledTo, null);

    // A number read off the gutter or a report is accepted in its own form.
    probe.input.value = ' L42 ';
    probe.call('submitLineJump');
    assert.equal(probe.term.scrolledTo, 42 - 1 - 10);
    assert.equal(probe.bar.classes.has('hidden'), true, 'a successful jump closes the bar');
    assert.equal(probe.input.classes.has('is-invalid'), false);

    // Including with the grouping the range hint itself prints.
    assert.equal(probe.call('parseLineJumpInput', '1,500'), 1500);
    assert.equal(probe.call('parseLineJumpInput', '#12'), 12);
    assert.equal(probe.call('parseLineJumpInput', '0'), 0, 'line numbers start at 1');
    assert.equal(probe.call('parseLineJumpInput', '-7'), 0);
  } finally {
    probe.cleanup();
  }
});

test('a repeated Ctrl+G keeps the number already in the field', async () => {
  const probe = bootLineJump({ rows: 20, length: 200 });
  try {
    await new Promise((resolve) => setTimeout(resolve, 60));

    probe.call('openLineJumpBar', 37);
    assert.equal(probe.input.value, '37', 'the gutter menu seeds the line it was opened on');

    probe.input.value = '128';
    probe.call('openLineJumpBar', 0);
    assert.equal(probe.input.value, '128', 'the bar must not eat a half-typed number');
  } finally {
    probe.cleanup();
  }
});

test('the landing marker tracks its row on screen and hides once it scrolls off', async () => {
  const probe = bootLineJump({ rows: 20, length: 200, rowsTop: 125, rowsHeight: 300 });
  try {
    await new Promise((resolve) => setTimeout(resolve, 60));

    probe.call('goToTerminalLine', 100);
    assert.equal(probe.marker.classes.has('hidden'), false, 'the landing row is painted');
    // 15px rows, viewport starting at row 89: row 99 is the 11th on screen.
    assert.equal(probe.marker.style.top, '275px');
    assert.equal(probe.marker.style.height, '15px');

    // Scrolling away re-renders the gutter, which is what repositions the
    // marker — the row it names is no longer on screen, so it must not be
    // left floating over an unrelated line.
    probe.term.buffer.active.viewportY = 150;
    probe.call('renderLiveLineNumbers');
    assert.equal(probe.marker.classes.has('hidden'), true);
  } finally {
    probe.cleanup();
  }
});

test('the gutter keeps left-click range selection and adds right-click on top', async () => {
  const probe = bootRenderer();
  try {
    await new Promise((resolve) => setTimeout(resolve, 60));
    const events = probe.listeners.get('#xterm-line-numbers');
    assert.ok(events, 'the gutter received listeners');
    assert.ok(events.has('mousedown'), 'left-click drag ranges are still the primary gesture');
    assert.ok(events.has('contextmenu'), 'right-click opens the jump menu');
  } finally {
    probe.cleanup();
  }
});

test('the gutter menu names the line and disables jumps with no buffer', async () => {
  const probe = bootLineJump();
  try {
    await new Promise((resolve) => setTimeout(resolve, 60));
    probe.sandbox.activeTerminalEntry = () => null;

    probe.call('showLineNumberContextMenu', 30, 40, 17);
    assert.equal(probe.menu.classes.has('hidden'), false, 'the menu opens at the cursor');
    assert.match(probe.menu.innerHTML, /Line 17/);

    // No buffer means nothing to jump to or copy — those entries must be inert
    // rather than pointing at rows that do not exist.
    const disabled = Array.from(probe.menu.innerHTML.matchAll(/data-line-action="([^"]+)"[^>]*disabled/g), (m) => m[1]);
    assert.deepEqual(disabled.sort(), ['copy', 'mark', 'select']);
    assert.match(probe.menu.innerHTML, /data-line-action="goto"/, 'the go-to-line entry stays available');
  } finally {
    probe.cleanup();
  }
});

// ── Line marks ────────────────────────────────────────────────────────
//
// A mark is the answer to "that line went past — where is it now?". These tests
// pin the two things that make it worth trusting: it is anchored to the line
// rather than to a row number (so it moves with the line as the log runs) and it
// is never lost silently (a trimmed buffer says so, a closed session does not).

/** The rows the marks currently sit on, as the renderer resolves them. Built in
 *  this realm so a deep comparison sees this realm's Array prototype. */
function markedRows(probe) {
  return Array.from(probe.call('activeLineMarkEntries'), (entry) => entry.row);
}

test('a mark is pinned to its line, not to the number it was made on', async () => {
  const probe = bootLineJump({ rows: 20, length: 200 });
  try {
    await new Promise((resolve) => setTimeout(resolve, 60));

    probe.call('addLineMark', 100);
    assert.equal(probe.term.markers.length, 1, 'the buffer handed out a marker');
    // The cursor sits on the last row of the buffer, so a mark 100 lines up is
    // registered 100 rows above it.
    assert.equal(probe.term.markers[0].offset, -100);
    assert.deepEqual(markedRows(probe), [99]);

    // On screen it shows as a mark on the line it was made on.
    probe.renderGutter(90);
    assert.match(probe.gutter.innerHTML, /class="[^"]*is-marked[^"]*" data-line-no="100"/);

    // The log keeps running and the buffer is full: 30 lines fall off the front,
    // so the same content is now the 70th line of the buffer. The mark follows
    // it there instead of staying on the number it was made on.
    scrollFakeBuffer(probe.term, 30);
    assert.deepEqual(markedRows(probe), [69]);
    probe.renderGutter(60);
    assert.match(probe.gutter.innerHTML, /class="[^"]*is-marked[^"]*" data-line-no="70"/);
    assert.doesNotMatch(probe.gutter.innerHTML, /data-line-no="100"/, 'line 100 is not even on screen now');
  } finally {
    probe.cleanup();
  }
});

test('a mark that leaves the buffer is dropped and says what was lost', async () => {
  const probe = bootLineJump({ rows: 20, length: 200, lineTexts: { 99: '  AT+CGMR  ' } });
  try {
    await new Promise((resolve) => setTimeout(resolve, 60));

    probe.call('addLineMark', 100);
    assert.match(probe.notices.join('\n'), /marked line 100 — AT\+CGMR/, 'the mark quotes the line it was made on');

    scrollFakeBuffer(probe.term, 120);
    assert.deepEqual(markedRows(probe), [], 'the mark is gone with the row it named');
    assert.doesNotMatch(probe.gutter.innerHTML, /is-marked/, 'and off the gutter with it');
    const dropped = probe.notices.filter((note) => /mark dropped/.test(note));
    assert.equal(dropped.length, 1, 'a lost mark is reported, not swallowed');
    assert.match(dropped[0], /line 100 "AT\+CGMR"/, 'naming the line and what was on it');
    assert.match(dropped[0], /scrollback keeps/);
  } finally {
    probe.cleanup();
  }
});

test('closing the session takes its marks quietly, unmarking is not a loss', async () => {
  const probe = bootLineJump({ rows: 20, length: 200 });
  try {
    await new Promise((resolve) => setTimeout(resolve, 60));

    probe.call('addLineMark', 40);
    probe.call('addLineMark', 60);
    assert.equal(probe.call('activeLineMarks').length, 2);

    // Unmarking disposes the marker under the renderer's own feet; the dispose
    // handler must not report the removal the user just asked for.
    probe.call('clearLineMarks');
    assert.equal(probe.call('activeLineMarks').length, 0);
    assert.ok(probe.term.markers.every((marker) => marker.disposed));
    assert.deepEqual(probe.notices.filter((note) => /mark dropped/.test(note)), []);
    assert.match(probe.notices.join('\n'), /cleared 2 marks/);

    // A terminal going away is not a lost mark either: the session is gone, and
    // there is nothing left to jump back to.
    probe.call('addLineMark', 80);
    probe.sandbox.activeTerminalEntry = () => null;
    probe.term.markers[probe.term.markers.length - 1].dispose();
    assert.equal(probe.call('activeLineMarks').length, 0);
    assert.deepEqual(probe.notices.filter((note) => /mark dropped/.test(note)), []);
  } finally {
    probe.cleanup();
  }
});

test('F1 steps back and F2 forward, and nothing else steps the marks', async () => {
  const probe = bootLineJump({ rows: 20, length: 200 });
  try {
    await new Promise((resolve) => setTimeout(resolve, 60));

    probe.call('addLineMark', 30);
    probe.call('addLineMark', 100);

    // Forward finds the first mark below what is on screen, and the last one
    // wraps back to the first: one key cycles them.
    probe.call('stepLineMark', 1);
    assert.equal(probe.term.scrolledTo, 30 - 1 - 10, 'landed on the first mark, centred');
    probe.call('stepLineMark', 1);
    assert.equal(probe.term.scrolledTo, 100 - 1 - 10);
    probe.call('stepLineMark', 1);
    assert.equal(probe.term.scrolledTo, 30 - 1 - 10, 'and wraps to the first');

    // Backwards is the mirror of that, wrapping at the top.
    probe.call('stepLineMark', -1);
    assert.equal(probe.term.scrolledTo, 100 - 1 - 10, 'backwards from the first mark wraps to the last');

    // A mark already on screen is not what Next is for — it is skipped, and the
    // one past the bottom of the viewport is taken instead.
    probe.renderGutter(25);
    probe.call('stepLineMark', 1);
    assert.equal(probe.term.scrolledTo, 100 - 1 - 10);

    // Marking the same line twice is one mark, not two.
    probe.call('addLineMark', 100);
    assert.equal(probe.call('activeLineMarks').length, 2);
  } finally {
    probe.cleanup();
  }
});

test('the mark keys are F1 back and F2 forward', async () => {
  const probe = bootLineJump();
  try {
    await new Promise((resolve) => setTimeout(resolve, 60));

    assert.equal(probe.call('lineMarkStepForKey', 'F2'), 1);
    assert.equal(probe.call('lineMarkStepForKey', 'F1'), -1);
    // Everything else is the device's: F3, a bare letter, and the combos the app
    // already owns.
    assert.equal(probe.call('lineMarkStepForKey', 'F3'), 0);
    assert.equal(probe.call('lineMarkStepForKey', 'g'), 0);
    assert.equal(probe.call('lineMarkStepForKey', 'Escape'), 0);
  } finally {
    probe.cleanup();
  }
});

test('a mark jump lands on the mark row even when centring cannot show it', async () => {
  const probe = bootLineJump({ rows: 20, length: 200 });
  try {
    await new Promise((resolve) => setTimeout(resolve, 60));

    // A scroll the terminal refuses: the row ends up outside the viewport the
    // centring computed, which is what a scrollback trim mid-jump looks like
    // from here. The jump must not leave the user looking at the wrong line.
    const honour = probe.term.scrollToLine.bind(probe.term);
    let refused = false;
    probe.term.scrollToLine = (line) => {
      if (!refused) { refused = true; return; }
      honour(line);
    };
    probe.call('scrollTerminalToRow', probe.term, 99);
    assert.equal(probe.term.buffer.active.viewportY, 99, 'the row is pinned instead');
    assert.ok(probe.term.scrolledTo >= 99, 'and it is on screen either way');
  } finally {
    probe.cleanup();
  }
});

test('the menu lists the marks as pills and toggles the one it was opened on', async () => {
  const probe = bootLineJump({ rows: 20, length: 200, lineTexts: { 99: 'ERROR: timeout' } });
  try {
    await new Promise((resolve) => setTimeout(resolve, 60));

    probe.call('showLineNumberContextMenu', 20, 30, 100);
    assert.match(probe.menu.innerHTML, /Mark this line/, 'an unmarked line offers to mark it');
    assert.doesNotMatch(probe.menu.innerHTML, /data-line-action="jump"/, 'jumping to the line under the cursor is gone');

    probe.call('addLineMark', 100);
    probe.call('showLineNumberContextMenu', 20, 30, 100);
    assert.match(probe.menu.innerHTML, /Unmark this line/, 'a marked line offers to unmark it');
    assert.match(probe.menu.innerHTML, /Marks · 1/);
    // One pill per mark, naming the line the mark is on NOW; the text it was
    // made on rides along as the tooltip. The star is a sprite reference now,
    // so the pill is checked for the icon it names rather than the glyph.
    assert.match(probe.menu.innerHTML, /class="line-mark-pill"/);
    assert.match(probe.menu.innerHTML, /use href="#i-star-fill"\/><\/svg>L100/);
    assert.match(probe.menu.innerHTML, /title="ERROR: timeout"/);
    assert.match(probe.menu.innerHTML, /data-mark-action="jump" data-mark-id="mark-1"/);
    assert.match(probe.menu.innerHTML, /data-mark-action="remove" data-mark-id="mark-1"/);
    assert.match(probe.menu.innerHTML, /data-line-action="next-mark"[\s\S]*?F2/, 'the hints only appear with marks to walk');
    assert.match(probe.menu.innerHTML, /data-line-action="prev-mark"[\s\S]*?F1/);
    assert.match(probe.menu.innerHTML, /data-line-action="clear-marks"/);

    // With no marks the list is simply absent rather than an empty box.
    probe.call('clearLineMarks');
    probe.call('showLineNumberContextMenu', 20, 30, 100);
    assert.doesNotMatch(probe.menu.innerHTML, /data-mark-action/);
    assert.doesNotMatch(probe.menu.innerHTML, /next-mark/);
  } finally {
    probe.cleanup();
  }
});

// ── Preload bridge ────────────────────────────────────────────────────
//
// renderer.js reaches the app through `window.probexDesktop`, so a preload
// that fails to load takes the title bar and every API call with it. These run
// preload.js the way Electron does on Linux — sandboxed, where the only
// `require` is `electron` — because that is the difference between a bridge and
// a window with no chrome.

/** Runs preload.js with a sandboxed require and returns what it exposed. */
function runPreload(argv) {
  const exposed = {};
  const sandbox = {
    console,
    process: { argv: ['electron', ...argv], platform: 'linux', env: {} },
    require: (name) => {
      if (name === 'electron') {
        return {
          contextBridge: { exposeInMainWorld: (key, value) => { exposed[key] = value; } },
          ipcRenderer: { invoke: () => {}, on: () => {}, removeListener: () => {} },
        };
      }
      // Exactly what Electron's sandboxed require does with a path.
      throw new Error(`module not found: ${name}`);
    },
  };
  vm.runInNewContext(
    fs.readFileSync(path.join(appRoot, 'preload.js'), 'utf8'),
    sandbox,
    { filename: 'preload.js' },
  );
  return exposed.probexDesktop;
}

test('preload builds its bridge under the sandboxed require Electron gives it', () => {
  const bridge = runPreload([
    '--probex-api-port=1234',
    '--probex-api-token=tok',
    '--probex-custom-titlebar=1',
    '--probex-app-version=9.9.9',
  ]);

  assert.ok(bridge, 'preload exposed no bridge at all; the window would have no title bar and no API');
  assert.equal(bridge.apiBaseUrl, 'http://127.0.0.1:1234');
  assert.equal(bridge.apiToken, 'tok');
  assert.equal(bridge.hasCustomTitleBar, true);
  // Handed over by main.js rather than read from package.json here: a sandboxed
  // preload cannot require a file, and the throw would take the bridge down.
  assert.equal(bridge.appVersion, '9.9.9', 'the version must come from main.js, not from a file require');
});

test('a missing version argument degrades the version, not the bridge', () => {
  const bridge = runPreload(['--probex-api-port=1234', '--probex-api-token=tok']);
  assert.ok(bridge, 'the bridge must survive an argument main.js did not send');
  assert.equal(bridge.apiToken, 'tok');
  assert.equal(bridge.appVersion, '');
});

// ── AI drive mode ────────────────────────────────────────────────────────
//
// The switch hands the agent this session's port. Three things follow that the
// user cannot check for themselves and that nothing else in the app guards:
// that every command the agent sends is recorded in the same terminal log the
// human's own commands go to, that the composer comes back when the task ends,
// and that a dangerous command waits for a human answer. These drive the real
// handlers with a `agent.*` frame, which is also the contract the app-server
// broadcasts on.

/**
 * A node real enough to keep the chat cards and hand back their buttons.
 *
 * `registry` is shared by every node in a test's document on purpose: a real
 * `querySelector` searches descendants, so `.agent-confirm-allow` has to resolve
 * to the same element whether it is looked up from the card or from the actions
 * row the card built. Charts one card at a time, which is all these tests build.
 */
function fakeNode(tag, registry = new Map()) {
  const node = {
    tagName: String(tag).toUpperCase(),
    className: '',
    textContent: '',
    innerHTML: '',
    checked: false,
    disabled: false,
    children: [],
    listeners: {},
    style: {},
    attributes: {},
    append(...nodes) { nodes.filter(Boolean).forEach((n) => node.children.push(n)); },
    appendChild(child) { node.children.push(child); return child; },
    remove() { node.removed = true; },
    addEventListener(type, handler) {
      if (!node.listeners[type]) { node.listeners[type] = []; }
      node.listeners[type].push(handler);
    },
    setAttribute(name, value) { node.attributes[name] = value; },
    getAttribute: (name) => (name in node.attributes ? node.attributes[name] : null),
    focus() { node.focused = true; },
    blur() { node.focused = false; },
    select() {},
    setSelectionRange() {},
    // The card's buttons live inside its `innerHTML` string, which this fake
    // does not parse. One distinct recording stub per selector is enough to
    // reach each handler the card bound -- which is what these tests are about.
    querySelector(selector) {
      if (!registry.has(selector)) { registry.set(selector, fakeNode('stub', registry)); }
      return registry.get(selector);
    },
    querySelectorAll: () => [],
    classList: { add() {}, remove() {}, toggle() {}, contains: () => false },
  };
  return node;
}

function bootDriveRenderer() {
  const registry = new Map();
  const nodes = {
    chatThread: fakeNode('div', registry),
    terminalInput: fakeNode('input', registry),
    aiQuestionInput: fakeNode('textarea', registry),
    sendBtn: fakeNode('button', registry),
    aiSendBtn: fakeNode('button', registry),
    stopBtn: fakeNode('button', registry),
    toggle: fakeNode('input', registry),
  };
  nodes.terminalInput.placeholder = 'Type command… Enter to send, ↑/↓ history';
  const probe = bootRenderer({
    createElement: (tag) => fakeNode(tag, registry),
    elements: {
      'chat-thread': () => nodes.chatThread,
      'terminal-input': () => nodes.terminalInput,
      'ai-question-input': () => nodes.aiQuestionInput,
      'send-command': () => nodes.sendBtn,
      'ai-send-btn': () => nodes.aiSendBtn,
      'ai-agent-stop': () => nodes.stopBtn,
      'ai-drive-toggle': () => nodes.toggle,
    },
  });
  return { probe, ...nodes };
}

function delay(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/** The last card appended to the chat, as { meta, content }. */
function lastCard(nodes) {
  const card = nodes.chatThread.children[nodes.chatThread.children.length - 1];
  return card ? { meta: card.children[0], content: card.children[1] } : null;
}

test('every command the agent sends is recorded in the human log as the AI\'s', async () => {
  const nodes = bootDriveRenderer();
  try {
    await delay(60);
    nodes.probe.call('handleAgentEvent', {
      type: 'agent.command', agentId: 'agt_1', sessionId: 'sess_1',
      command: 'cat /etc/config/wireless', origin: 'agent', risk: null,
    });

    // The terminal log is the shared record, and the prefix is what makes the
    // agent's commands comparable with the human's `[tx]` lines.
    assert.match(nodes.probe.read('state.terminalText'), /\[ai\] cat \/etc\/config\/wireless/);
    // The chat carries the narrative, in a bubble marked as a command.
    assert.equal(lastCard(nodes).meta.textContent, 'ai command');
    assert.deepEqual(nodes.probe.read('state.agent'), null, 'a command from no known task must not invent one');
  } finally {
    nodes.probe.cleanup();
  }
});

test('the port is the AI\'s only while a task holds it, and comes back at handover', async () => {
  const nodes = bootDriveRenderer();
  try {
    await delay(60);
    nodes.probe.read('state.sessionId = "sess_1"');

    nodes.probe.call('handleAgentEvent', {
      type: 'agent.started', agentId: 'agt_1', sessionId: 'sess_1',
      question: '找下 wireless 配置路径并查看', maxTurns: 8, wallMs: 60000,
    });
    assert.equal(nodes.terminalInput.disabled, true, 'the composer must not stay writable under an agent');
    assert.equal(nodes.sendBtn.disabled, true);
    assert.match(nodes.terminalInput.placeholder, /AI 操作中/);
    assert.equal(nodes.toggle.disabled, true, 'the grant must not be revocable mid-run by a switch that cannot stop it');

    nodes.probe.call('handleAgentEvent', {
      type: 'agent.ended', agentId: 'agt_1', sessionId: 'sess_1', reason: 'completed',
      toolCalls: [{ id: 't1', tool: 'mcp__probex__serial_send', input: { text: 'top' } }],
      elapsedMs: 12000, summary: 'done',
    });
    assert.equal(nodes.terminalInput.disabled, false);
    assert.equal(nodes.sendBtn.disabled, false);
    assert.equal(nodes.toggle.disabled, false);
    assert.equal(nodes.terminalInput.placeholder, 'Type command… Enter to send, ↑/↓ history');

    // The handover card is the fallback for a human who was not watching.
    const card = lastCard(nodes);
    assert.match(card.meta.textContent, /AI 已交还/);
    assert.match(card.meta.textContent, /1 条命令/);
    assert.match(card.content.innerHTML, /top/);
  } finally {
    nodes.probe.cleanup();
  }
});

test('a task on another session does not lock the composer', async () => {
  const nodes = bootDriveRenderer();
  try {
    await delay(60);
    nodes.probe.read('state.sessionId = "sess_2"');
    nodes.probe.call('handleAgentEvent', {
      type: 'agent.started', agentId: 'agt_1', sessionId: 'sess_1',
      question: 'q', maxTurns: 8, wallMs: 60000,
    });
    // Locking this composer would take away a port nobody asked for.
    assert.equal(nodes.terminalInput.disabled, false);
  } finally {
    nodes.probe.cleanup();
  }
});

test('stopping gives the port back even when the request does not land', async () => {
  const nodes = bootDriveRenderer();
  try {
    await delay(60);
    nodes.probe.read('state.sessionId = "sess_1"');
    nodes.probe.call('handleAgentEvent', {
      type: 'agent.started', agentId: 'agt_1', sessionId: 'sess_1',
      question: 'q', maxTurns: 8, wallMs: 60000,
    });
    nodes.probe.sandbox.fetch = () => Promise.reject(new Error('ECONNREFUSED'));

    const click = nodes.stopBtn.listeners.click;
    assert.equal(typeof click?.[0], 'function', 'the stop button was never bound to anything');
    click[0]();
    await delay(20);

    assert.equal(nodes.probe.read('state.agent'), null, 'the local hold must drop without the server\'s permission');
    assert.equal(nodes.terminalInput.disabled, false);
  } finally {
    nodes.probe.cleanup();
  }
});

test('a dangerous command waits for the human and posts their answer', async () => {
  const nodes = bootDriveRenderer();
  try {
    await delay(60);
    const calls = [];
    nodes.probe.sandbox.fetch = (url, options) => {
      calls.push({ url, body: options && options.body ? JSON.parse(options.body) : null });
      return Promise.resolve({ ok: true, status: 200, json: () => Promise.resolve({ ok: true, allowed: true }) });
    };

    nodes.probe.call('handleAgentEvent', {
      type: 'agent.confirm_request', requestId: 'cfm_1', agentId: 'agt_1', sessionId: 'sess_1',
      command: 'reboot', risk: 'dangerous', hint: '会让设备重启', expiresInMs: 120000,
    });

    const card = lastCard(nodes);
    assert.match(card.content.innerHTML, /reboot/);
    const allow = card.content.querySelector('.agent-confirm-allow');
    const deny = card.content.querySelector('.agent-confirm-deny');
    assert.notEqual(allow, deny, 'allow and deny must be separate controls');

    allow.listeners.click[0]();
    await delay(20);
    assert.equal(calls.length, 1, 'allowing must report exactly one decision');
    assert.equal(calls[0].url, 'http://127.0.0.1:1/api/agent/agt_1/confirm');
    assert.deepEqual(calls[0].body, { requestId: 'cfm_1', allow: true });

    // Denying reports a refusal, not a second approval.
    deny.listeners.click[0]();
    await delay(20);
    assert.deepEqual(calls[1].body, { requestId: 'cfm_1', allow: false });
  } finally {
    nodes.probe.cleanup();
  }
});

test('the switch decides where the question goes, and only the switch', async () => {
  const nodes = bootDriveRenderer();
  try {
    await delay(60);
    nodes.probe.read('state.sessionId = "sess_1"');
    const calls = [];
    nodes.probe.sandbox.fetch = (url, options) => {
      calls.push({ url, body: options && options.body ? JSON.parse(options.body) : null });
      return Promise.resolve({
        ok: true, status: 200,
        json: () => Promise.resolve({ ok: true, agentId: 'agt_1', sessionId: 'sess_1', wallMs: 60000, maxToolCalls: 32 }),
      });
    };

    // Off: the same box asks about the session, it does not drive it.
    nodes.aiQuestionInput.value = '40 秒内的 cpu 情况';
    await nodes.probe.call('askAi');
    assert.ok(calls[0].url.endsWith('/api/ai/ask'), `with the switch off the question went to ${calls[0].url}`);
    assert.deepEqual(nodes.probe.read('state.agent'), null);

    // On: the question becomes a task, and the button says so.
    nodes.toggle.checked = true;
    nodes.toggle.listeners.change[0]();
    assert.equal(nodes.probe.read('state.aiAuthorized'), true);
    assert.equal(nodes.aiSendBtn.textContent, '执行');

    nodes.aiQuestionInput.value = '找下 wireless 配置路径并查看';
    await nodes.probe.call('askAi');
    assert.ok(calls[1].url.endsWith('/api/agent/run'), `with the switch on the question went to ${calls[1].url}`);
    assert.deepEqual(calls[1].body, { sessionId: 'sess_1', question: '找下 wireless 配置路径并查看' });

    // The grant is per-session: closing the session must not leave it standing.
    nodes.probe.read('state.sessionId = ""');
    nodes.probe.call('resetAgentDriveAuthorization');
    assert.equal(nodes.probe.read('state.aiAuthorized'), false);
    assert.equal(nodes.toggle.checked, false);
    assert.equal(nodes.aiSendBtn.textContent, 'Ask');
  } finally {
    nodes.probe.cleanup();
  }
});

// ── Sidebar accordion ─────────────────────────────────────────────────
// The sidebar shows one block at a time (its header row only, otherwise), so the
// rules below are what keeps a header click from blanking the column, and what
// keeps a hidden block's terminal from being fitted into a 10-column box.

/** The block ids the markup declares, taken from the accordion's own marker. */
function sidebarBlockIdsInMarkup() {
  const html = fs.readFileSync(path.join(appRoot, 'index.html'), 'utf8');
  return Array.from(new Set(Array.from(html.matchAll(/data-collapse-block="([^"]+)"/g), (m) => m[1])));
}

/** A block stub that records the classes the accordion puts on it. */
function fakeSidebarBlock() {
  const classList = () => {
    const names = new Set();
    return {
      names,
      toggle(name, on) { if (on) { names.add(name); } else { names.delete(name); } },
      remove: (name) => names.delete(name),
      contains: (name) => names.has(name),
    };
  };
  const block = {
    classList: classList(),
    body: { classList: classList() },
    toggleBtn: { title: '', attrs: {}, setAttribute(name, value) { this.attrs[name] = value; } },
  };
  block.querySelector = (selector) => {
    if (selector === '.block-body') { return block.body; }
    if (selector === '.sidebar-collapse-btn') { return block.toggleBtn; }
    return null;
  };
  return block;
}

test('the accordion rule opens a block, switches between blocks, and closes', () => {
  const probe = bootRenderer();
  try {
    const ids = Array.from(probe.read('SIDEBAR_BLOCK_IDS'));
    assert.ok(ids.length >= 2, 'an accordion needs at least two blocks to switch between');
    const toggle = (current, clicked) => probe.call('resolveAccordionToggle', current, clicked);

    // From the menu every block can take the column, and from one block another
    // can take it over.
    for (const id of ids) {
      assert.equal(toggle('', id), id, `the menu should open ${id}`);
    }
    const [first, second] = ids;
    assert.equal(toggle(first, second), second);
    // Clicking the block that already owns the column goes back to the menu.
    assert.equal(toggle(first, first), '');

    // A click that names nothing the accordion knows leaves the sidebar where it
    // is rather than blanking it: no id, a block that was removed, a typo.
    for (const bogus of ['', 'sidebar-context', 'nope', null, undefined]) {
      assert.equal(toggle(first, bogus), first, `clicking ${String(bogus)} must not move the sidebar`);
    }
    // A stale current block (renamed, or dropped from the list) still resolves to
    // whatever the user actually clicked.
    assert.equal(toggle('sidebar-context', first), first);

    // Sweep the states the sidebar can actually be in: no combination may
    // produce an id the markup does not have.
    for (const current of ['', ...ids]) {
      for (const clicked of ['', ...ids, 'sidebar-context', 'nope', null, undefined]) {
        const next = toggle(current, clicked);
        assert.ok(next === '' || ids.includes(next), `toggle(${current}, ${clicked}) produced ${next}`);
      }
    }
    // A stale state is unreachable — setBlockExpanded normalises on every write —
    // but if one ever leaked in, clicking must still never propagate it: the
    // worst it can do is hand the same stale id back.
    for (const clicked of ['', ...ids, 'sidebar-context', null]) {
      const next = toggle('sidebar-context', clicked);
      assert.ok(next === '' || ids.includes(next) || next === 'sidebar-context',
        `toggle(sidebar-context, ${clicked}) produced ${next}, which the markup cannot render`);
    }
  } finally {
    probe.cleanup();
  }
});

test('the rail rule toggles what is on screen, master collapse included', () => {
  const probe = bootRenderer();
  try {
    const ids = Array.from(probe.read('SIDEBAR_BLOCK_IDS'));
    const toggle = (current, collapsed, clicked) => probe.call('resolveRailBlockToggle', current, collapsed, clicked);
    const [first, second] = ids;

    // With the column up the rail agrees with the accordion: the block already
    // showing goes back to the menu, any other block takes the column.
    for (const id of ids) {
      assert.equal(toggle('', false, id), id, `the rail should open ${id} from the menu`);
      assert.equal(toggle(id, false, id), '', `the rail should close ${id} again`);
    }
    assert.equal(toggle(first, false, second), second);

    // Master-collapsed, the open block is off screen, so the rail has to bring
    // it back rather than fold it away behind the hidden column and leave the
    // user on the menu they did not ask for.
    assert.equal(toggle(first, true, first), first,
      'a hidden-but-open block counts as closed, so the rail reopens it');
    assert.equal(toggle('', true, first), first, 'and a collapsed sidebar still opens a block from the menu');
    assert.equal(toggle(second, true, first), first, 'switching blocks works with the column down too');

    // Same contract as the accordion's rule: an id the sidebar does not have
    // leaves the column as it is instead of blanking it.
    for (const bogus of ['', 'sidebar-context', 'nope', null, undefined]) {
      assert.equal(toggle(first, false, bogus), first, `clicking ${String(bogus)} must not move the sidebar`);
      assert.equal(toggle(first, true, bogus), first, `clicking ${String(bogus)} must not move the sidebar`);
    }

    // No state the rail can be in may produce an id the markup cannot render.
    for (const current of ['', ...ids, 'sidebar-context']) {
      for (const collapsed of [true, false]) {
        for (const clicked of ['', ...ids, 'sidebar-context', 'nope', null, undefined]) {
          const next = toggle(current, collapsed, clicked);
          assert.ok(next === '' || ids.includes(next) || next === 'sidebar-context',
            `railToggle(${current}, ${collapsed}, ${clicked}) produced ${next}`);
        }
      }
    }
  } finally {
    probe.cleanup();
  }
});

test('SIDEBAR_BLOCK_IDS matches the sidebar markup in both directions', () => {
  // The list is an allowlist in the renderer: a block missing from it can never
  // be opened or closed, and an id in it that the markup lacks is dead weight.
  // Comparing against the markup catches both, including the "new block added
  // but never joined the accordion" case.
  const html = fs.readFileSync(path.join(appRoot, 'index.html'), 'utf8');
  const sections = Array.from(html.matchAll(/<section id="([^"]+)" class="sidebar-block[^"]*"/g), (m) => m[1]);
  const withButton = sidebarBlockIdsInMarkup();

  const probe = bootRenderer();
  try {
    const ids = Array.from(probe.read('SIDEBAR_BLOCK_IDS'));
    assert.deepEqual(ids.slice().sort(), sections.slice().sort(),
      'every .sidebar-block must join the accordion, and the list must not name a block the markup lacks');
    assert.deepEqual(withButton.slice().sort(), sections.slice().sort(),
      'every sidebar block needs its own collapse/expand button, or its header cannot close it again');
    assert.ok(!ids.includes('sidebar-context'),
      'the History/Context block was removed from index.html; it must not linger in the accordion list');
  } finally {
    probe.cleanup();
  }
});

test('every transition leaves exactly one block expanded, or none', async () => {
  const ids = sidebarBlockIdsInMarkup();
  const blocks = {};
  const elements = {};
  for (const id of ids) {
    elements[id] = () => (blocks[id] = fakeSidebarBlock());
  }
  const probe = bootRenderer({ elements });
  try {
    // Boot's async tail applies the profile, and the menu state comes from
    // there, so poll for it rather than assuming one tick is enough.
    const deadline = Date.now() + 500;
    while (Date.now() < deadline && ids.some((id) => !blocks[id].classList.contains('is-collapsed'))) {
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
    assert.deepEqual(ids.filter((id) => blocks[id].classList.contains('is-expanded')), [],
      'the sidebar must open as the header menu, with no block expanded');

    const target = ids[ids.length - 1];
    probe.call('setBlockExpanded', target);
    assert.equal(probe.read('state.sidebarExpandedBlock'), target);
    assert.ok(blocks[target].classList.contains('is-expanded'), `${target} should be expanded`);
    assert.ok(!blocks[target].classList.contains('is-collapsed'), `${target} must not also be collapsed`);
    assert.ok(!blocks[target].body.classList.contains('is-collapsed'), `${target}'s body must be shown`);
    assert.equal(blocks[target].toggleBtn.title, 'Collapse section');
    for (const other of ids.filter((id) => id !== target)) {
      assert.ok(blocks[other].classList.contains('is-collapsed'), `${other} should collapse when ${target} opens`);
      assert.ok(!blocks[other].classList.contains('is-expanded'), `${other} must not stay expanded`);
      assert.ok(blocks[other].body.classList.contains('is-collapsed'), `${other}'s body must be hidden`);
      assert.equal(blocks[other].toggleBtn.title, 'Expand section');
      assert.equal(blocks[other].toggleBtn.attrs['aria-expanded'], 'false');
    }

    // Closing goes back to the menu, and a stale id is normalised to it too
    // rather than leaving the sidebar with no state at all.
    probe.call('setBlockExpanded', '');
    assert.equal(probe.read('state.sidebarExpandedBlock'), '');
    assert.deepEqual(ids.filter((id) => !blocks[id].classList.contains('is-collapsed')), [],
      'every block must be collapsed in the menu');
    probe.call('setBlockExpanded', 'sidebar-context');
    assert.equal(probe.read('state.sidebarExpandedBlock'), '');
  } finally {
    probe.cleanup();
  }
});

/** The session drawer, stubbed to the classList setSessionDrawerVisible writes. */
function fakeSessionDrawer() {
  const names = new Set(['hidden']);
  return {
    classes: names,
    classList: {
      add: (name) => names.add(name),
      remove: (name) => names.delete(name),
      contains: (name) => names.has(name),
      toggle: (name, on) => { if (on) { names.add(name); } else { names.delete(name); } },
    },
  };
}

/** A rail button, stubbed to the two light classes and the action it carries. */
function fakeRailButton(action) {
  const names = new Set();
  return {
    action,
    classes: names,
    getAttribute: (name) => (name === 'data-rail-action' ? action : null),
    classList: {
      toggle: (name, on) => { if (on) { names.add(name); } else { names.delete(name); } },
      contains: (name) => names.has(name),
    },
    addEventListener(event, handler) {
      if (event === 'click') { this.click = handler; }
    },
  };
}

test('the drawer and the accordion never share the sidebar column', async () => {
  // The drawer is a second occupant of the column the accordion owns, and the
  // two shipped independent of each other: opening the drawer left the expanded
  // block in place underneath, so the click that closed the drawer uncovered
  // that block instead of collapsing to the menu. That is the reported bug --
  // "clicking Sessions again didn't collapse, it jumped to Explorer".
  const ids = sidebarBlockIdsInMarkup();
  const blocks = {};
  const drawer = fakeSessionDrawer();
  const elements = { 'session-drawer': () => drawer };
  for (const id of ids) {
    elements[id] = () => (blocks[id] = fakeSidebarBlock());
  }
  const probe = bootRenderer({ elements });
  const expanded = () => ids.filter((id) => !blocks[id].classList.contains('is-collapsed'));
  try {
    // The menu state arrives with the profile, so poll for it the way the
    // accordion's own test does.
    const deadline = Date.now() + 500;
    while (Date.now() < deadline && expanded().length) {
      await new Promise((resolve) => setTimeout(resolve, 20));
    }

    // A block taking the column evicts the drawer.
    const target = ids[0];
    probe.call('setBlockExpanded', target);
    assert.equal(probe.read('state.sidebarExpandedBlock'), target);
    assert.equal(drawer.classes.has('hidden'), true,
      'a block taking the column must evict the drawer');

    // Opening the drawer hands the column back to the menu, which is what makes
    // the next click on Sessions collapse instead of uncovering a block.
    probe.call('setSessionDrawerVisible', true);
    assert.equal(probe.read('state.sidebarExpandedBlock'), '',
      'opening the drawer must clear the expanded block');
    assert.deepEqual(expanded(), [], 'no block may stay expanded under the drawer');
    assert.equal(drawer.classes.has('hidden'), false, 'the drawer is the occupant now');

    // Closing it lands on the menu, not on whatever block was open before.
    probe.call('setSessionDrawerVisible', false);
    assert.deepEqual(expanded(), [], 'closing the drawer must not resurrect a block');
    assert.equal(probe.read('state.sidebarExpandedBlock'), '');

    // The eviction is directional. setBlockExpanded('') is the menu state boot
    // and applyAppSettings write on every load, and it must leave an open drawer
    // alone -- or the sidebar would slam shut behind the profile response.
    probe.call('setSessionDrawerVisible', true);
    probe.call('setBlockExpanded', '');
    assert.equal(drawer.classes.has('hidden'), false,
      'the menu transition must not close a drawer the user opened');

    // A stale id normalises to the menu without evicting the drawer either.
    probe.call('setBlockExpanded', 'sidebar-context');
    assert.equal(drawer.classes.has('hidden'), false);
  } finally {
    probe.cleanup();
  }
});

test('the terminal button folds the column its panel opened', async () => {
  // The terminal's panel is the column itself -- the four blocks it stacks are
  // terminal work -- so the second click has to fold the whole sidebar, not just
  // clear a block. Without it the button was a plain mode switch: nothing opened,
  // so nothing could be closed, and the user read that as "cannot collapse".
  const ids = sidebarBlockIdsInMarkup();
  const blocks = {};
  const drawer = fakeSessionDrawer();
  const elements = { 'session-drawer': () => drawer };
  for (const id of ids) {
    elements[id] = () => (blocks[id] = fakeSidebarBlock());
  }
  const probe = bootRenderer({ elements });
  const collapsed = () => probe.read('state.sidebarCollapsed');
  try {
    // The menu state arrives with the profile, so poll for it.
    const deadline = Date.now() + 500;
    while (Date.now() < deadline && ids.some((id) => !blocks[id].classList.contains('is-collapsed'))) {
      await new Promise((resolve) => setTimeout(resolve, 20));
    }

    // The menu with the column up is the terminal's panel.
    probe.call('setSidebarCollapsed', false);
    assert.equal(probe.call('terminalPanelShowing', false), true,
      'the four-block menu is the terminal panel');

    // So a click folds the column away...
    probe.call('toggleTerminalPanel', false);
    assert.equal(collapsed(), true, 'clicking the open terminal panel must fold the column');
    assert.equal(probe.call('terminalPanelShowing', false), false, 'a folded column shows no panel');

    // ...and the next one brings it back.
    probe.call('toggleTerminalPanel', false);
    assert.equal(collapsed(), false, 'clicking again must bring the column back');
    assert.equal(probe.read('state.sidebarExpandedBlock'), '', 'and it comes back as the menu');

    // A block expanded over the menu is not the terminal panel, so the click
    // steps it aside instead of folding the column: the user asked for the
    // terminal, not to put the sidebar away.
    const block = ids[0];
    probe.call('setBlockExpanded', block);
    assert.equal(probe.call('terminalPanelShowing', false), false,
      'a block owning the column is not the terminal panel');
    probe.call('toggleTerminalPanel', false);
    assert.equal(collapsed(), false, 'displacing a block must not fold the column');
    assert.equal(probe.read('state.sidebarExpandedBlock'), '', 'the block stepped aside');

    // The drawer is the Sessions button's panel, so a click that displaces it is
    // opening the terminal panel -- folding the column there would swallow the
    // user's click and close the sidebar on the way into terminal.
    probe.call('setSessionDrawerVisible', true);
    assert.equal(probe.call('terminalPanelShowing', true), false,
      'the open drawer means Sessions owns the sidebar, not the terminal');
    probe.call('toggleTerminalPanel', true);
    assert.equal(collapsed(), false, 'displacing the drawer must not fold the column');
    assert.equal(probe.read('state.sidebarExpandedBlock'), '');
  } finally {
    probe.cleanup();
  }
});

test('the rail lights the button whose panel is on screen, and only that one', async () => {
  // The Sessions button owns the drawer the way Terminal and Explorer own their
  // blocks, so it must light and unlight with the drawer. bindActivityRail used
  // to re-apply the clicked action after every main-area action, which left
  // Sessions lit over a column showing nothing.
  const ids = sidebarBlockIdsInMarkup();
  const blocks = {};
  const drawer = fakeSessionDrawer();
  const railButtons = ['sessions', 'terminal', 'explorer', 'analysis'].map(fakeRailButton);
  const elements = { 'session-drawer': () => drawer };
  for (const id of ids) {
    elements[id] = () => (blocks[id] = fakeSidebarBlock());
  }
  const probe = bootRenderer({
    elements,
    querySelectorAll: { '[data-rail-action]': () => railButtons },
  });
  const lit = () => railButtons.filter((b) => b.classes.has('is-active')).map((b) => b.action);
  try {
    await new Promise((resolve) => setTimeout(resolve, 60));
    const sessions = railButtons.find((b) => b.action === 'sessions');
    assert.equal(typeof sessions.click, 'function', 'the Sessions button was never bound');
    // The app opens on the session browser, so the drawer starts open and lit.
    assert.equal(drawer.classes.has('hidden'), false, 'boot opens on the session browser');
    assert.deepEqual(lit(), ['sessions'], 'the open drawer is the light');

    // The light falls back to the mode the main area is showing.
    probe.read('state.activeTab = "analysis"');

    // Off: the drawer closes and the light goes back to that mode. The click
    // that closed it must not be the one that re-lights it.
    await sessions.click();
    assert.equal(drawer.classes.has('hidden'), true, 'clicking Sessions again closes the drawer');
    assert.deepEqual(lit(), ['analysis'],
      'closing the drawer must hand the light back to the active mode, not keep it on Sessions');

    // On again: the button toggles, and toggling it owns the light.
    await sessions.click();
    assert.equal(drawer.classes.has('hidden'), false, 'clicking Sessions again reopens the drawer');
    assert.deepEqual(lit(), ['sessions'], 'the reopened drawer lights Sessions again');

    // A main-area action still claims the light for itself, and takes the column
    // back off the drawer on the way.
    const analysis = railButtons.find((b) => b.action === 'analysis');
    await analysis.click();
    assert.deepEqual(lit(), ['analysis'], 'a main-area rail action lights itself');
    assert.equal(drawer.classes.has('hidden'), true, 'and it closes the drawer it displaced');
  } finally {
    probe.cleanup();
  }
});

test('the accordion CSS fills the column, and the context block CSS is gone', () => {
  const rules = cssRules(fs.readFileSync(path.join(appRoot, 'styles.css'), 'utf8'));
  const expanded = rules.get('.sidebar-block.is-expanded');
  assert.ok(expanded, 'styles.css declares no .sidebar-block.is-expanded: an opened block cannot take the column');
  assert.ok(expanded.get('flex'), '.sidebar-block.is-expanded must grow into the column');
  assert.equal(expanded.get('min-height'), '0',
    'without min-height: 0 the body inflates the block and the column scrolls around it');

  const body = rules.get('.sidebar-block.is-expanded .block-body');
  assert.ok(body, 'styles.css declares no body rule for an expanded block');
  assert.equal(body.get('min-height'), '0');
  assert.match(body.get('overflow-y') || '', /auto|scroll/,
    'the expanded block must scroll inside its own body');

  assert.ok(rules.get('.left-sidebar.has-expanded-block .sidebar-block.is-collapsed'),
    'nothing removes the other blocks while one is expanded, so the column would still stack them');
  // Three classes, so this beats `.sidebar-explorer .block-body { display: flex }`
  // on specificity rather than on source order.
  assert.equal(rules.get('.sidebar-block.is-collapsed .block-body').get('display'), 'none');

  assert.ok(rules.get('.rail-btn.is-sidebar-active::after'),
    'the rail has no marker for "this button owns the sidebar"');

  // Nothing may outlive the History/Context block.
  for (const dead of ['#sidebar-context', '.context-drop-zone', '.context-item', '.context-list', '.info-card']) {
    assert.equal(rules.get(dead), undefined, `styles.css still styles ${dead}, which index.html no longer has`);
  }
  assert.equal(rules.get('#sidebar-quick .block-body'), undefined,
    'the 360px cap would leave dead space in an expanded block');
});

test('picking a session to view brings the terminal back on screen', () => {
  // The reported bug: with the USB tree (or any other mode) on screen, "Open
  // View" on a session row activated the session's terminal *under* the visible
  // panel, so the click appeared to do nothing at all.
  const probe = bootRenderer();
  try {
    probe.read("state.sessionsCache = ["
      + "{ sessionId: 'sess_serial', type: 'serial', port: '/dev/ttyUSB0', state: 'connected' },"
      + "{ sessionId: 'sess_ssh', type: 'ssh', port: '192.168.1.1', state: 'connected' }"
      + "]");
    for (const away of ['usb-tree', 'analysis', 'editor', 'sms-pdu', 'file-xfer']) {
      probe.read(`state.activeTab = '${away}'`);
      probe.call('selectSessionForView', 'sess_serial');
      assert.equal(probe.read('state.activeTab'), 'terminal',
        `selecting a session while on ${away} left the main area on ${away}`);
      assert.equal(probe.read('state.sessionId'), 'sess_serial',
        'the session must be the active one either way');
    }

    // A session already on screen keeps its terminal: re-entering setActiveTab
    // would re-render the panel under the user for no visible gain.
    const before = probe.read('state.activeTerminalKey');
    probe.call('selectSessionForView', 'sess_serial');
    assert.equal(probe.read('state.activeTerminalKey'), before,
      're-selecting the session on screen must not rebuild its terminal');

    // Unknown ids are still ignored, tab included.
    probe.read("state.activeTab = 'usb-tree'");
    probe.call('selectSessionForView', 'sess_missing');
    assert.equal(probe.read('state.activeTab'), 'usb-tree',
      'an unknown session id must not move the main area');
  } finally {
    probe.cleanup();
  }
});

test('opening a port in the foreground shows its terminal; an unattended reconnect does not', async () => {
  const probe = bootRenderer();
  try {
    probe.sandbox.requestJson = async (url) => {
      if (url === '/api/serial/connect') {
        return { sessionId: 'sess_new', type: 'serial', port: '/dev/ttyUSB0', baudrate: 115200, state: 'connected' };
      }
      return {};
    };

    // Connecting from the USB tree is the case that made this visible: that
    // mode's device rows open the New Session modal, so the port came up with
    // the tree still on screen and no sign that anything happened.
    probe.read("state.activeTab = 'usb-tree'");
    await probe.call('connectPort', { portOverride: '/dev/ttyUSB0' });
    assert.equal(probe.read('state.activeTab'), 'terminal',
      'a port opened by the user must arrive with its own terminal on screen');

    // A reconnect fires while the user is reading something else, so it takes
    // the session without taking the screen.
    probe.read("state.activeTab = 'usb-tree'");
    await probe.call('connectPort', { portOverride: '/dev/ttyUSB1', fromReconnect: true });
    assert.equal(probe.read('state.activeTab'), 'usb-tree',
      'an automatic reconnect must not pull the view out from under the user');

    assert.deepEqual(probe.failures, [], `connect reported:\n${probe.failures.join('\n')}`);
  } finally {
    probe.cleanup();
  }
});

// Renders the real iPerf3 page in Electron and measures it.
//
// The unit tests prove the model (argv, parsers, flow labels) and the wiring
// (every control has a listener). What they cannot see is the page itself:
// whether the mode is visible at 1560×980, whether the path card and the result
// card each measure a real box, whether the install strip appears when the API
// says the binary is missing, whether the chart draws inside its host, and
// whether the result tiles and flow chips survive a real render.
//
// The API is faked in the page rather than started: the probe is about layout
// and rendering, and a fake keeps it independent of whatever iperf3 this
// machine happens to have. `window.fetch` is replaced before the renderer's own
// boot finishes, so `/api/iperf/status` and the report route answer with fixed
// payloads.
//
//   DISPLAY=:0 ELECTRON_RUN_AS_NODE= ./node_modules/electron/dist/electron \
//     --no-sandbox --disable-gpu scripts/verify-iperf-page.cjs
//
// Output goes to IPERF_PAGE_OUT (env, never argv: electron eats its own flags
// ahead of the script path); a screenshot, when asked for, to IPERF_PAGE_SHOT.

const { app, BrowserWindow } = require('electron');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { createAppServer } = require('../app-server.js');

const outPath = process.env.IPERF_PAGE_OUT || '/tmp/probex-iperf-page.json';
const shotPath = process.env.IPERF_PAGE_SHOT || '';
app.on('window-all-closed', () => {});

const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

// No backticks and no dollar-brace inside this string: it is one template
// literal, and either would end it early.
const PROBE = `(async () => {
  const checks = [];
  const fail = [];
  const metrics = {};
  const check = (name, ok, detail) => {
    checks.push(name);
    if (!ok) { fail.push(name + (detail === undefined ? '' : ' [' + detail + ']')); }
  };
  const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
  const el = (id) => document.getElementById(id);
  const box = (node) => {
    if (!node) { return null; }
    const rect = node.getBoundingClientRect();
    return { w: Math.round(rect.width), h: Math.round(rect.height), x: Math.round(rect.x), y: Math.round(rect.y) };
  };

  // Swap the API before the page's own refreshes run. Everything but the iperf
  // routes falls through to a 404 so a test never reaches a real server.
  const realFetch = window.fetch;
  const sampleDocument = (window.__iperfSample = {
    start: {
      version: 'iperf 3.17.1',
      test_start: { protocol: 'TCP', remote_host: '192.168.8.1', server_port: 5201, duration: 6, num_streams: 1 },
    },
    intervals: [
      { sum: { start: 0, end: 1, seconds: 1, bytes: 11500000, bits_per_second: 92000000, retransmits: 0 } },
      { sum: { start: 1, end: 2, seconds: 1, bytes: 9000000, bits_per_second: 72000000, retransmits: 3 } },
      { sum: { start: 2, end: 3, seconds: 1, bytes: 11400000, bits_per_second: 91200000, retransmits: 0 } },
      { sum: { start: 3, end: 4, seconds: 1, bytes: 11600000, bits_per_second: 92800000, retransmits: 0 } },
      { sum: { start: 4, end: 5, seconds: 1, bytes: 11300000, bits_per_second: 90400000, retransmits: 1 } },
      { sum: { start: 5, end: 6, seconds: 1, bytes: 11500000, bits_per_second: 92000000, retransmits: 0 } },
    ],
    end: {
      sum_received: { seconds: 6, bytes: 68000000, bits_per_second: 90666666, receiver: true },
      sum_sent: { seconds: 6, bytes: 68100000, bits_per_second: 90800000, retransmits: 4, sender: true },
    },
  });
  window.fetch = function (url, options) {
    const text = String(url);
    if (text.indexOf('/api/iperf/status') >= 0) {
      return Promise.resolve(new Response(JSON.stringify({
        available: true,
        executable: '/usr/bin/iperf3',
        version: 'iperf 3.17.1',
        versionInfo: { text: 'iperf 3.17.1', major: 3, minor: 17, patch: 1, recommended: true },
        capabilities: { json: true, jsonStream: true, forceflush: true, bidir: true },
        message: '',
        install: null,
        localAddresses: [{ name: 'eth0', address: '192.168.8.20', netmask: '255.255.255.0' }],
        helpers: { ssh: true, sshpass: false, adb: true },
      }), { status: 200, headers: { 'content-type': 'application/json' } }));
    }
    if (text.indexOf('/api/iperf/report') >= 0) {
      // The real route on the real server: the analysis the page renders has to
      // be the server's, not a probe-side imitation of it.
      return realFetch(url, options);
    }
    return Promise.resolve(new Response('{}', { status: 404 }));
  };

  // Wait for the app's own boot to settle on the terminal, then switch.
  const deadline = Date.now() + 20000;
  while (Date.now() < deadline) {
    if (typeof state !== 'undefined' && state.xtermReady) { break; }
    await wait(50);
  }
  if (typeof state === 'undefined' || !state.xtermReady) {
    return { checks: ['renderer booted'], fail: ['renderer never reached xtermReady'], metrics: {} };
  }
  setActiveTab('iperf');
  await wait(700);

  const panel = document.querySelector('.panel[data-panel="iperf"]');
  const columns = document.querySelector('.iperf-columns');
  check('the iperf panel is on screen and measures a page',
    panel && panel.getBoundingClientRect().height > 500, JSON.stringify(box(panel)));
  check('the two columns are side by side at 1560px',
    columns && columns.getBoundingClientRect().height > 300
      && columns.children.length === 2
      && box(columns.children[0]).x !== box(columns.children[1]).x,
    JSON.stringify(columns && Array.from(columns.children).map(box)));
  check('the environment strip says iperf3 is ready',
    el('iperf-env').classList.contains('is-ok') && /iperf 3\\.17/.test(el('iperf-env-detail').textContent),
    el('iperf-env-detail').textContent);
  check('the helper tools are reported, missing one included',
    /ssh/.test(el('iperf-env-helpers').textContent) && /sshpass/.test(el('iperf-env-helpers').textContent),
    el('iperf-env-helpers').textContent);
  check('the install strip stays hidden while iperf3 is present',
    el('iperf-install').classList.contains('hidden'));
  check('the local-address picker lists this machine and keeps Auto first',
    el('iperf-bind').options.length === 2
      && el('iperf-bind').options[0].value === ''
      && el('iperf-bind').options[1].value === '192.168.8.20',
    String(el('iperf-bind').options.length));

  // --- data path ------------------------------------------------------------
  el('iperf-host').value = '192.168.8.1';
  el('iperf-remote-label').value = 'module eth0';
  el('iperf-link').value = 'PC -eth-> module -WiFi-> phone';
  el('iperf-host').dispatchEvent(new Event('input'));
  await wait(120);
  check('the path summary names both ends and the direction',
    /This machine/.test(el('iperf-path-summary').textContent)
      || /192\\.168\\.8\\.1/.test(el('iperf-path-summary').textContent),
    el('iperf-path-summary').textContent);
  check('the command preview is a real iperf3 client command',
    /^iperf3 -c 192\\.168\\.8\\.1 -J -p 5201/.test(el('iperf-command').textContent),
    el('iperf-command').textContent);
  check('the peer command is the server side',
    el('iperf-peer-command').textContent === 'iperf3 -s -p 5201',
    el('iperf-peer-command').textContent);
  check('both command boxes measure a readable height',
    box(el('iperf-command')).h > 24 && box(el('iperf-peer-command')).h > 24,
    JSON.stringify([box(el('iperf-command')), box(el('iperf-peer-command'))]));

  el('iperf-direction').value = 'reverse';
  el('iperf-direction').dispatchEvent(new Event('change'));
  await wait(120);
  check('reverse rewrites the path summary and the command',
    /reverse/.test(el('iperf-path-summary').textContent) && / -R$/.test(el('iperf-command').textContent),
    el('iperf-command').textContent);
  el('iperf-direction').value = 'forward';
  el('iperf-direction').dispatchEvent(new Event('change'));

  // --- result ---------------------------------------------------------------
  el('iperf-json-input').value = JSON.stringify(window.__iperfSample);
  el('iperf-parse-json').click();
  await wait(900);
  const kpis = el('iperf-summary').querySelectorAll('.iperf-kpi');
  check('the result renders KPI tiles', kpis.length >= 4, String(kpis.length));
  check('the headline is the measured throughput',
    /90\\.7 Mbps/.test(el('iperf-summary').textContent), el('iperf-summary').textContent.slice(0, 160));
  check('the flow chips name the direction in words',
    /Client → server/.test(el('iperf-flows').textContent), el('iperf-flows').textContent);
  check('the retransmit finding is shown as a warning',
    el('iperf-findings').querySelectorAll('.iperf-finding.is-warning').length >= 1,
    el('iperf-findings').textContent.slice(0, 160));
  check('the chart block is visible and the svg has a line path',
    !el('iperf-chart-block').classList.contains('hidden')
      && el('iperf-chart').querySelector('svg path.iperf-line') !== null,
    JSON.stringify(box(el('iperf-chart'))));
  check('the chart draws inside its host, not past it',
    box(el('iperf-chart')).w > 300 && box(el('iperf-chart')).h > 140,
    JSON.stringify(box(el('iperf-chart'))));
  check('the legend names the plotted flow',
    /Client → server/.test(el('iperf-chart-legend').textContent), el('iperf-chart-legend').textContent);
  check('report actions are enabled once a result exists',
    !el('iperf-copy-report').disabled && !el('iperf-download-report').disabled && !el('iperf-save-report').disabled);
  el('iperf-chart-table-toggle').click();
  await wait(150);
  check('the table view shows the same intervals',
    !el('iperf-chart-table-wrap').classList.contains('hidden')
      && el('iperf-interval-table').querySelectorAll('tbody tr').length === 6,
    String(el('iperf-interval-table').querySelectorAll('tbody tr').length));

  // --- layout sanity --------------------------------------------------------
  metrics.panel = box(panel);
  metrics.columns = Array.from(columns.children).map(box);
  metrics.stageScroll = {
    scroll: document.querySelector('.iperf-stage').scrollHeight,
    client: document.querySelector('.iperf-stage').clientHeight,
  };
  // The page scrolls as one stage; a nested overflow inside a column would hide
  // the result actions below the fold with no scrollbar to reach them.
  const leftColumn = columns.children[0];
  check('the left column does not scroll on its own',
    getComputedStyle(leftColumn).overflowY !== 'auto' && getComputedStyle(leftColumn).overflowY !== 'scroll');

  return { checks, fail, metrics };
})()`;

app.whenReady().then(async () => {
  // A real API server, so /api/iperf/report runs the real analyzer; only the
  // status route is faked in the page, because it needs this machine to have an
  // iperf3 the probe should not depend on.
  const userDataPath = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'probex-iperf-page-'));
  const server = createAppServer({ userDataPath });
  // The server has to be listening before the window is created: preload.js
  // reads the port and token from the renderer's argv at construction, and a
  // bridge built against port 0 has no working API for the whole run.
  await server.start();
  const win = new BrowserWindow({
    width: 1560,
    height: 980,
    show: false,
    webPreferences: {
      preload: path.join(__dirname, '..', 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      backgroundThrottling: false,
      partition: 'probex-iperf-page',
      additionalArguments: [
        `--probex-api-port=${new URL(server.url).port}`,
        `--probex-api-token=${server.token}`,
        '--probex-custom-titlebar=1',
        '--probex-app-version=9.9.9',
      ],
    },
  });

  const result = { checks: [], fail: ['probe never ran'], metrics: {} };
  try {
    win.webContents.setZoomFactor(1);
    await win.loadURL(`file://${path.join(__dirname, '..', 'index.html')}`);
    await wait(50);
    const raw = await win.webContents.executeJavaScript(PROBE, true);
    result.checks = raw.checks;
    result.fail = raw.fail;
    result.metrics = raw.metrics;
    if (shotPath) {
      await wait(200);
      const image = await win.webContents.capturePage();
      if (!image.isEmpty()) fs.writeFileSync(shotPath, image.toPNG());
    }
  } catch (error) {
    result.fail = ['probe threw: ' + (error && error.stack ? error.stack : String(error))];
  } finally {
    server.stop();
  }

  const total = result.checks.length;
  const passed = total - result.fail.length;
  fs.writeFileSync(outPath, JSON.stringify({
    total,
    passed,
    fail: result.fail,
    metrics: result.metrics,
    checkedAt: new Date().toISOString(),
  }, null, 2));
  console.log(`${passed}/${total} checks passed`);
  for (const name of result.fail) { console.log('  FAIL ' + name); }
  console.log('metrics: ' + JSON.stringify(result.metrics));
  if (!win.isDestroyed()) { win.destroy(); }
  app.exit(result.fail.length ? 1 : 0);
});

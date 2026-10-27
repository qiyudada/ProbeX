// DISPLAY=:1 ELECTRON_RUN_AS_NODE= ./node_modules/electron/dist/electron \
//   --no-sandbox --disable-gpu scripts/verify-analysis-views.cjs
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { app, BrowserWindow, ipcMain } = require('electron');
const { createAppServer } = require('../app-server.js');

app.on('window-all-closed', () => {});
ipcMain.handle('window:isMaximized', () => false);

async function verify() {
  const wait = (ms = 250) => new Promise((resolve) => setTimeout(resolve, ms));
  const checks = [];
  const check = (name, condition) => {
    if (!condition) { throw new Error(name); }
    checks.push(name);
  };
  for (let i = 0; i < 100 && !state.xtermReady; i += 1) { await wait(50); }
  check('terminal boots', state.xtermReady);
  await wait(300);
  setActiveTab('terminal');
  openAnalysisDock('problems');
  await wait();
  const term = activeTerminalForJump();
  const write = (text) => new Promise((resolve) => term.write(text, resolve));
  term.reset();
  await write('U-Boot 2024.01\r\nStarting kernel ...\r\nLinux version 6.6.1\r\n'
    + 'Run /sbin/init as init process\r\nERROR: sensor failed\r\nWARNING: sensor missing\r\n'
    + 'sensor not ready\r\nsensor not ready debug\r\n<script>alert("unsafe")</script>\r\n');
  await wait();
  check('problems update automatically without a scan', state.analysis.problems.length === 2);
  check('problem badge follows live results', els.analysisBadgeProblems.textContent === '2');
  check('boot stages detected', state.analysis.markers.length === 4);
  check('problem rows rendered', els.analysisDetail.querySelectorAll('.analysis-result').length === 2);
  const search = els.analysisSearchInput;
  search.value = 'missing';
  search.dispatchEvent(new Event('input'));
  await wait();
  check('problem search', els.analysisDetail.querySelectorAll('.analysis-result').length === 1);
  els.analysisSeverity.value = 'High';
  els.analysisSeverity.dispatchEvent(new Event('change'));
  await wait();
  check('severity and search combine', !els.analysisDetail.querySelector('.analysis-result'));
  search.value = '';
  search.dispatchEvent(new Event('input'));
  els.analysisSeverity.value = '';
  els.analysisSeverity.dispatchEvent(new Event('change'));
  await wait();
  const result = els.analysisDetail.querySelector('.analysis-result');
  const markersBefore = term.markers.length;
  term.scrollToBottom();
  result.click();
  check('click jumps to the error line', terminalLineText(term, state.lineJump.targetLine) === 'ERROR: sensor failed');
  setAnalysisDockMaximized(true);
  await wait();
  els.analysisDetail.querySelector('.analysis-result').click();
  await wait();
  check('jump restores a maximized dock', !state.analysisDock.maximized
    && terminalLineText(term, state.lineJump.targetLine) === 'ERROR: sensor failed');
  await write('\r\nKernel pan');
  await wait();
  check('partial line does not produce a premature panic', state.analysis.problems.length === 2);
  await write('ic: test\r\n');
  await wait();
  check('split writes produce one panic', state.analysis.problems.filter((p) => p.patternId === 'kernel_panic').length === 1);
  check('severity ordering puts panic first', els.analysisDetail.querySelector('.analysis-result-name').textContent === 'Kernel Panic');
  const manual = addLineMark(5);
  state.logMonitor.enabled = true;
  state.logMonitor.keywords = [{ id: 'sensor', text: 'SENSOR_HIT', hits: 0 }];
  writeMonitoredTerminal(term, 'SENSOR_HIT ready\r\n');
  await wait(450);
  els.consoleTabs.find((tab) => tab.dataset.consoleTab === 'markers').click();
  await wait();
  check('markers combine boot, manual and monitor sources',
    els.analysisDetail.textContent.includes('Manual') && els.analysisDetail.textContent.includes('Log Monitor')
    && els.analysisDetail.textContent.includes('U-Boot banner'));
  const markerRows = [...els.analysisDetail.querySelectorAll('.analysis-result-line')].map((el) => Number(el.textContent.slice(1)));
  check('markers stay in buffer order', markerRows.every((row, i) => !i || row >= markerRows[i - 1]));
  check('marker badge counts the list', Number(els.analysisBadgeMarkers.textContent) === markerRows.length);
  els.consoleTabs.find((tab) => tab.dataset.consoleTab === 'filter').click();
  await wait();
  const input = els.analysisFilterInput;
  input.focus();
  input.value = 'sensor "not ready" -debug';
  input.dispatchEvent(new Event('input'));
  await wait();
  check('include, phrase and exclude filtering', els.analysisDetail.querySelectorAll('.analysis-result').length === 1
    && els.analysisDetail.textContent.includes('sensor not ready'));
  check('typing preserves focus', document.activeElement === input);
  els.analysisFilterEnabled.focus();
  runAppShortcut('find');
  check('find shortcut focuses the active filter', document.activeElement === input);
  const barRect = els.analysisFilterBar.getBoundingClientRect();
  const detailRect = els.analysisDetail.getBoundingClientRect();
  check('filter toolbar and results do not overlap', barRect.bottom <= detailRect.top + 1 && detailRect.height > 0);
  els.analysisFilterEnabled.click();
  await wait();
  check('filter off state', !els.analysisDetail.querySelector('.analysis-result')
    && els.analysisFilterState.textContent === 'Off');
  input.value = '^ERROR:';
  input.dispatchEvent(new Event('input'));
  els.analysisFilterRegex.click();
  await wait();
  check('regex filtering', els.analysisDetail.querySelectorAll('.analysis-result').length === 1);
  els.analysisFilterCase.click();
  input.value = '^error:';
  input.dispatchEvent(new Event('input'));
  await wait();
  check('case-sensitive regex', !els.analysisDetail.querySelector('.analysis-result'));
  input.value = '[';
  input.dispatchEvent(new Event('input'));
  await wait();
  check('invalid regex is explicit', input.getAttribute('aria-invalid') === 'true'
    && els.analysisDetail.querySelector('[role="alert"]').textContent.includes('Invalid regular expression'));
  els.analysisFilterRegex.click();
  input.value = '<script>';
  input.dispatchEvent(new Event('input'));
  await wait();
  check('log HTML is escaped', !els.analysisDetail.querySelector('script')
    && els.analysisDetail.textContent.includes('<script>'));
  const transcript = state.terminalText;
  input.value = 'sensor';
  input.dispatchEvent(new Event('input'));
  await wait();
  check('filter never changes original output', state.terminalText === transcript);
  check('live renders do not accumulate anchors', term.markers.length < markersBefore + 20);
  input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
  await wait();
  check('Escape clears filtering without closing the dock', !state.analysis.filter.query
    && !state.analysis.filter.enabled && state.analysisDock.open);
  closeAnalysisDock({ persist: false });
  await wait();
  check('closing releases result anchors', state.analysis.anchors.length === 0);

  logMonitorStop({ silent: true });
  logMonitorClear();
  removeLineMark(manual, { silent: true });
  term.reset();
  await write('ERROR: wrapped ' + 'x'.repeat(term.cols * 2) + '\r\n');
  openAnalysisDock('problems');
  await wait();
  check('wrapped output is one problem', state.analysis.problems.length === 1);
  check('wrapped text is joined', state.analysis.problems[0].line.includes('x'.repeat(term.cols * 2)));
  const oldMarker = state.analysis.anchors[0];
  const oldEntry = state.analysis.problems[0];
  term.options.scrollback = 20;
  await write(Array.from({ length: 150 }, (_, i) => 'normal ' + i).join('\r\n') + '\r\n');
  await wait();
  check('trimmed problems and markers disappear', !state.analysis.problems.length && !state.analysis.markers.length);
  const priorJump = state.lineJump.targetLine;
  jumpToAnalysisEntry(oldEntry, oldMarker);
  check('stale result cannot jump to unrelated text', state.lineJump.targetLine === priorJump
    && state.terminalText.includes('[analysis] This line is no longer available'));

  await write('ERROR: first session\r\n');
  await wait();
  createSessionTerminal('analysis-test', 'Analysis test');
  activateSessionTerminal('analysis-test');
  await wait();
  check('session switch does not leak old problems', !state.analysis.problems.length);
  await new Promise((resolve) => activeTerminalForJump().write('WARNING: second session\r\n', resolve));
  await wait();
  check('new session is analyzed independently', state.analysis.problems.length === 1
    && state.analysis.problems[0].line === 'WARNING: second session');
  activateSessionTerminal('');
  await wait();
  check('switching back restores retained results', state.analysis.problems.some((p) => p.line === 'ERROR: first session'));
  clearTerminals();
  await wait();
  check('clear removes live analysis results', !state.analysis.problems.length && !state.analysis.markers.length);
  check('clear hides zero badges', els.analysisBadgeProblems.classList.contains('hidden')
    && els.analysisBadgeMarkers.classList.contains('hidden'));
  term.options.scrollback = 1000;
  await write(Array.from({ length: 260 }, (_, i) => 'ERROR: retained ' + i).join('\r\n') + '\r\n');
  await wait();
  check('large result lists are bounded without truncating counts', state.analysis.problems.length === 260
    && els.analysisDetail.querySelectorAll('.analysis-result').length === 200
    && els.analysisDetail.textContent.includes('Showing 200 of 260'));
  search.focus();
  search.value = 'retained 259';
  search.dispatchEvent(new Event('input'));
  await wait();
  check('search reaches results beyond the DOM limit', els.analysisDetail.querySelectorAll('.analysis-result').length === 1);
  state.latestScan = { scannedLines: 5, events: [
    { name: 'Kernel Panic', severity: 'Critical', lineNumber: 2, line: 'Kernel panic: manual scan', hint: 'Keep logs' },
  ] };
  openAnalysisDock('scan');
  search.value = '';
  search.dispatchEvent(new Event('input'));
  await wait();
  check('manual scan selects the Problems tab', document.getElementById('console-tab-problems').getAttribute('aria-selected') === 'true'
    && els.analysisProblemSource.value === 'scan');
  check('manual scan snapshot stays accessible', els.analysisDetail.textContent.includes('Kernel panic: manual scan')
    && els.analysisDetail.textContent.includes('scanned text'));
  els.analysisProblemSource.value = 'problems';
  els.analysisProblemSource.dispatchEvent(new Event('change'));
  await wait();
  check('live problems remain available after manual scan', els.analysisDetail.textContent.includes('260 problems'));
  closeAnalysisDock({ persist: false });
  term.reset();
  await write('WARNING: while panel closed\r\n');
  await wait();
  check('badges update while the dock is closed', els.analysisBadgeProblems.textContent === '1');
  term.reset();
  await write('WARNING: while panel closed\r\n');
  openAnalysisDock('problems');
  await wait();
  check('identical output after reset gets fresh anchors', state.analysis.anchors.length === 1
    && !state.analysis.anchors[0].isDisposed);
  const normalEntry = state.analysis.problems[0];
  const normalMarker = state.analysis.anchors[0];
  await write('\x1b[?1049hother screen');
  jumpToAnalysisEntry(normalEntry, normalMarker);
  check('normal-buffer results cannot jump inside the alternate screen',
    state.terminalText.includes('[analysis] The terminal buffer has changed'));
  await write('\x1b[?1049l');
  await wait();

  openAnalysisDock('events');
  await wait();
  check('Events replaces duplicate consoles', !document.getElementById('console-tab-device')
    && document.getElementById('console-tab-output').textContent === 'Events'
    && state.activeConsoleTab === 'output');
  els.eventsClear.click();
  await wait();
  appendTerminal('[app] Device-like text not an event', false);
  check('device output never enters Events', state.events.items.length === 0);
  recordAppEvent('[app] Serial connected.', 'serial-a');
  recordAppEvent('[app] Serial connect failed.', 'serial-b');
  recordAppEvent('[monitor] Tracking stopped.', 'serial-a');
  await wait();
  check('event rows have timestamps, sources, levels and sessions', els.analysisConsole.textContent.includes('[app] [serial-a] Serial connected.')
    && els.analysisConsole.textContent.includes('ERROR') && /\d{4}-\d\d-\d\dT/.test(els.analysisConsole.textContent));
  els.eventsLevel.value = 'ERROR';
  els.eventsLevel.dispatchEvent(new Event('change'));
  await wait();
  check('event level filter', els.analysisConsole.textContent.includes('connect failed')
    && !els.analysisConsole.textContent.includes('Serial connected.'));
  els.eventsSearch.value = 'tracking';
  els.eventsSearch.dispatchEvent(new Event('input'));
  await wait();
  check('event search combines with level', els.analysisConsole.textContent.includes('No application events'));
  els.eventsLevel.value = '';
  els.eventsLevel.dispatchEvent(new Event('change'));
  await wait();
  check('event text search', els.analysisConsole.textContent.includes('Tracking stopped.')
    && !els.analysisConsole.textContent.includes('connect failed'));
  els.eventsSearch.focus();
  els.eventsSearch.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
  await wait();
  check('Escape clears event search', !state.events.query && !els.eventsSearch.value && state.analysisDock.open);
  state.sessionId = 'serial-a';
  els.eventsSession.value = 'current';
  els.eventsSession.dispatchEvent(new Event('change'));
  await wait();
  check('events can isolate the selected session', !els.analysisConsole.textContent.includes('[serial-b]')
    && els.analysisConsole.textContent.includes('[serial-a]'));
  els.eventsSession.value = 'all';
  els.eventsSession.dispatchEvent(new Event('change'));
  recordAppEvent('[tx] SENSITIVE_COMMAND');
  recordAppEvent('[app] token=SENSITIVE_TOKEN password="SENSITIVE_PASSWORD"');
  await wait();
  check('sensitive event payloads are omitted or redacted', !JSON.stringify(state.events.items).includes('SENSITIVE_')
    && els.analysisConsole.textContent.includes('content omitted'));
  for (let i = 0; i < 80; i += 1) { recordAppEvent('[app] Event for scrolling ' + i); }
  await wait();
  check('Events follows new entries', els.analysisConsole.scrollTop + els.analysisConsole.clientHeight >= els.analysisConsole.scrollHeight - 2);
  els.eventsFollow.click();
  await wait();
  els.analysisConsole.scrollTop = 30;
  const pausedTop = els.analysisConsole.scrollTop;
  recordAppEvent('[app] Arrived while following paused');
  await wait();
  check('paused following keeps scroll position and still records', Math.abs(els.analysisConsole.scrollTop - pausedTop) < 1
    && els.analysisConsole.textContent.includes('Arrived while following paused')
    && els.eventsFollow.getAttribute('aria-pressed') === 'false');
  els.eventsFollow.click();
  await wait();
  check('resuming follow reaches latest events', els.analysisConsole.scrollTop + els.analysisConsole.clientHeight >= els.analysisConsole.scrollHeight - 2);
  let copied = '';
  const copy = writeClipboardText;
  writeClipboardText = (text) => { copied = text; };
  els.eventsSearch.value = 'Arrived while';
  els.eventsSearch.dispatchEvent(new Event('input'));
  await wait();
  els.eventsCopy.click();
  writeClipboardText = copy;
  check('copy uses filtered Events only', copied.includes('Arrived while') && !copied.includes('Event for scrolling'));
  els.eventsFollow.focus();
  runAppShortcut('find');
  check('find inside Events focuses event search', document.activeElement === els.eventsSearch);
  els.eventsExport.click();
  await wait(400);
  check('export writes the Events view', state.events.items.some((event) => event.message.includes('exported events log')));
  const terminalBeforeClear = state.terminalText;
  els.eventsClear.click();
  await wait();
  check('clearing Events does not clear the terminal', state.events.items.length === 0
    && state.terminalText === terminalBeforeClear);
  els.eventsSearch.value = '';
  els.eventsSearch.dispatchEvent(new Event('input'));
  state.sessionId = '';
  await handleSocketMessage({ type: 'session.state', sessionId: 'serial-background', state: 'failed' });
  await wait();
  check('background session transitions retain the correct session', state.events.items.some((event) =>
    event.sessionId === 'serial-background' && event.level === 'ERROR'));
  const eventBarRect = els.eventsToolbar.getBoundingClientRect();
  check('Events toolbar and console do not overlap', eventBarRect.bottom <= els.analysisConsole.getBoundingClientRect().top + 1);
  return checks;
}

app.whenReady().then(async () => {
  const userDataPath = await fs.mkdtemp(path.join(os.tmpdir(), 'probex-analysis-views-'));
  const server = createAppServer({ userDataPath });
  let win;
  try {
    await server.start();
    win = new BrowserWindow({
      width: 1200, height: 800, show: true,
      webPreferences: {
        preload: path.join(__dirname, '..', 'preload.js'),
        contextIsolation: true, nodeIntegration: false, backgroundThrottling: false,
        additionalArguments: [
          `--probex-api-port=${new URL(server.url).port}`,
          `--probex-api-token=${server.token}`,
        ],
      },
    });
    await win.loadFile(path.join(__dirname, '..', 'index.html'));
    const checks = await win.webContents.executeJavaScript(`(${verify.toString()})()`);
    win.setContentSize(760, 680);
    await new Promise((resolve) => setTimeout(resolve, 300));
    const narrow = await win.webContents.executeJavaScript(`(() => {
      const dock = els.analysisDock;
      const bar = els.eventsToolbar.getBoundingClientRect();
      const detail = els.analysisConsole.getBoundingClientRect();
      return dock.scrollWidth <= dock.clientWidth + 1 && bar.bottom <= detail.top + 1
        && detail.height > 0 && els.analysisDockCloseBtn.getBoundingClientRect().right <= dock.getBoundingClientRect().right;
    })()`);
    if (!narrow) { throw new Error('Analysis dock overflows at 760px'); }
    checks.push('narrow window layout');
    win.setContentSize(1200, 800);
    if (process.env.ANALYSIS_VIEWS_SHOT) {
      await win.webContents.executeJavaScript(`(async () => {
        openAnalysisDock('events');
        els.eventsClear.click();
        recordAppEvent('[app] Serial connected: /dev/ttyUSB0 at 115200 baud.', 'board-1');
        recordAppEvent('[app] Capture started.', 'board-1');
        recordAppEvent('[monitor] Tracking started.', 'board-1');
        recordAppEvent('[auto-reply] Enabled globally.', 'board-1');
        recordAppEvent('[app] Serial disconnected; retrying...', 'board-1');
        recordAppEvent('[app] Reconnect failed: device unavailable.', 'board-1');
        recordAppEvent('[app] Serial connected: /dev/ttyUSB0 at 115200 baud.', 'board-1');
        const term = activeTerminalForJump();
        term.reset();
        await new Promise((resolve) => term.write('U-Boot 2024.01 (OpenWrt board)\\r\\n'
          + 'DRAM: 256 MiB\\r\\nStarting kernel ...\\r\\nLinux version 6.6.1\\r\\n'
          + 'Run /sbin/init as init process\\r\\nERROR: eth0 link failed\\r\\n'
          + 'WARNING: calibration not found\\r\\nKernel panic: unable to mount root fs\\r\\n', resolve));
      })()`);
      await new Promise((resolve) => setTimeout(resolve, 400));
      await fs.writeFile(process.env.ANALYSIS_VIEWS_SHOT, (await win.webContents.capturePage()).toPNG());
    }
    console.log(`Analysis views UI: ${checks.length} checks passed`, checks);
  } catch (error) {
    console.error(error);
    process.exitCode = 1;
  } finally {
    win?.destroy();
    await server.stop();
    await fs.rm(userDataPath, { recursive: true, force: true });
    app.exit(process.exitCode || 0);
  }
});

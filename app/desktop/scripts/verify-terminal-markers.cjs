const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { app, BrowserWindow, ipcMain } = require('electron');
const { createAppServer } = require('../app-server.js');

app.on('window-all-closed', () => {});
ipcMain.handle('window:isMaximized', () => false);

app.whenReady().then(async () => {
  const userDataPath = await fs.mkdtemp(path.join(os.tmpdir(), 'probex-markers-'));
  const server = createAppServer({ userDataPath });
  let win;
  try {
    await server.start();
    win = new BrowserWindow({
      width: 1200,
      height: 800,
      show: true,
      webPreferences: {
        preload: path.join(__dirname, '..', 'preload.js'),
        contextIsolation: true,
        nodeIntegration: false,
        backgroundThrottling: false,
        additionalArguments: [
          `--probex-api-port=${new URL(server.url).port}`,
          `--probex-api-token=${server.token}`,
        ],
      },
    });
    await win.loadFile(path.join(__dirname, '..', 'index.html'));
    const result = await win.webContents.executeJavaScript(`(async () => {
      const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
      for (let i = 0; i < 100 && !state.xtermReady; i++) { await wait(50); }
      if (!state.xtermReady) { throw new Error('terminal did not boot'); }
      await wait(300);
      setActiveTab('terminal');
      setTerminalMarkersVisible(true);
      fitAllTerminals();
      const term = logMonitorActiveTerminal();
      state.logMonitor.enabled = true;
      state.logMonitor.keywords = [{ id: 'test', text: 'MARK', hits: 0 }];
      const chunk = logMonitorBeginChunk(term);
      const text = Array.from({ length: 300 }, (_, i) =>
        (i === 10 || i === 150 || i === 290 ? 'MARK ' : 'line ') + i
      ).join('\\r\\n') + '\\r\\n';
      await new Promise((resolve) => term.write(text, resolve));
      logMonitorFeedRaw(text, chunk);
      await wait(250);
      term.scrollToLine(0);
      await wait(100);
      renderTrackRail();
      const rail = document.getElementById('track-rail');
      const footer = document.getElementById('footer-markers');
      const setting = document.getElementById('setting-terminal-markers-visible');
      const capsuleStyle = getComputedStyle(footer);
      const capsule = parseFloat(capsuleStyle.borderRadius) >= footer.offsetHeight / 2
        && parseFloat(capsuleStyle.borderTopWidth) >= 1
        && capsuleStyle.borderTopStyle === 'solid';
      const blocks = [...rail.querySelectorAll('.track-marker')];
      const rect = rail.getBoundingClientRect();
      const terminalRect = term.element.getBoundingClientRect();
      const aligned = (block, row) => {
        const rowsRect = term.element.querySelector('.xterm-rows').getBoundingClientRect();
        const rowHeight = rowsRect.height / term.rows;
        const expected = rowsRect.top + (row - term.buffer.active.viewportY) * rowHeight;
        const actual = block?.getBoundingClientRect();
        return !!actual && Math.abs(actual.top - expected) < 1
          && Math.abs(actual.height - rowHeight) < 1;
      };
      const count = blocks.length;
      blocks[0]?.click();
      await wait(80);
      const row = logMonitorRowForPosition(state.logMonitor.matches[0].position);
      const landed = row >= term.buffer.active.viewportY
        && row < term.buffer.active.viewportY + term.rows;
      const stable = aligned(rail.querySelector('.track-marker'), row);
      const manualMark = addLineMark(151);
      const markedText = term.buffer.active.getLine(lineMarkRow(manualMark)).translateToString(true);
      await wait(100);
      term.scrollToLine(140);
      await wait(100);
      const manualInRail = rail.querySelectorAll('.track-marker.is-manual').length === 1;
      term.scrollToBottom();
      await wait(100);
      const viewportFollowsScroll = !rail.querySelector('.track-marker.is-manual')
        && state.lineMarks.items.includes(manualMark);
      term.scrollToLine(140);
      await wait(100);
      const gutterHasMark = () => !!document.querySelector(
        '.xterm-line-number.is-marked[data-line-no="' + (lineMarkRow(manualMark) + 1) + '"]');
      const markVisible = gutterHasMark();
      term.scrollToBottom();
      await wait(100);
      term.scrollToLine(140);
      await wait(100);
      const markSurvivesScroll = gutterHasMark() && lineMarkRow(manualMark) >= 0;
      const manualBlock = rail.querySelector('.track-marker.is-manual');
      manualBlock.click();
      await wait(100);
      const manualJump = gutterHasMark()
        && footer.textContent === 'Markers 4';
      const nativeViewport = term.element.querySelector('.xterm-viewport');
      nativeViewport.scrollTop = nativeViewport.scrollHeight;
      await wait(150);
      nativeViewport.scrollTop = 140 * measureTerminalCellHeight(term);
      await wait(150);
      const viewport = term.buffer.active.viewportY;
      const nativeScrollSynced = aligned(rail.querySelector('.track-marker.is-manual'), lineMarkRow(manualMark))
        && Number(document.querySelector('.xterm-line-number').dataset.lineNo) === viewport + 1
        && gutterHasMark();
      await new Promise((resolve) => term.write('more output\\r\\n'.repeat(40), resolve));
      term.scrollToLine(lineMarkRow(manualMark) - 5);
      await wait(150);
      const markSurvivesOutput = gutterHasMark()
        && term.buffer.active.getLine(lineMarkRow(manualMark)).translateToString(true) === markedText;
      await wait(2700);
      const markOutlivesJumpHighlight = gutterHasMark()
        && state.lineJump.targetLine === 0
        && rail.querySelectorAll('.track-marker.is-manual').length === 1;
      removeLineMark(manualMark, { silent: true });
      footer.click();
      await wait(150);
      const hidden = rail.classList.contains('hidden') && footer.getAttribute('aria-pressed') === 'false';
      const settingSynced = !setting.checked;
      const offStyle = getComputedStyle(footer);
      const offCapsule = parseFloat(offStyle.borderRadius) >= footer.offsetHeight / 2
        && parseFloat(offStyle.borderTopWidth) >= 1;
      const monitoring = state.logMonitor.enabled;
      const dockClosed = !state.analysisDock.open;
      footer.click();
      await wait(150);
      const restored = !rail.classList.contains('hidden') && rail.querySelectorAll('.track-marker').length === 1;
      const settingRestored = setting.checked;
      setting.click();
      await wait(150);
      const settingControlsRail = rail.classList.contains('hidden')
        && footer.getAttribute('aria-pressed') === 'false';
      const saved = await requestJson('/api/profile');
      const settingSaved = saved.settings.terminalMarkersVisible === false;
      await loadProfile();
      const settingReloaded = !setting.checked && !state.logMonitor.markersVisible;
      setting.click();
      await wait(150);
      state.logMonitor.enabled = false;
      term.scrollToLine(0);
      await wait(100);
      renderTrackRail();
      const stoppedHits = rail.querySelectorAll('.track-marker').length;
      logMonitorClear();
      await wait(80);
      renderTrackRail();
      const cleared = rail.querySelectorAll('.track-marker').length === 0;
      const footerCleared = footer.textContent === 'Markers 0';
      term.reset();
      state.logMonitor.enabled = true;
      state.logMonitor.keywords = ProbexTracker.normalizeGroups([
        { id: 'errors', name: 'Errors', patterns: ['ERROR', 'panic'], color: '#ff4d4f' },
        { id: 'network', name: 'Network', patterns: ['CONNECT', 'timeout'], color: '#40a9ff' }
      ]).map(group => ({ ...group, hits: 0 }));
      writeMonitoredTerminal(term, 'before\\r\\nER');
      writeMonitoredTerminal(term, 'ROR CONNECT\\r\\nother\\r\\nCONNECT ready');
      await wait(400);
      renderTrackRail();
      const groupedEvents = state.logMonitor.matches.slice();
      const first = groupedEvents[0];
      const second = groupedEvents[1];
      const groupedMatching = groupedEvents.length === 2
        && first.matchedGroupIds.join(',') === 'errors,network'
        && second.line === 'CONNECT ready'
        && state.logMonitor.keywords[0].hits === 1
        && state.logMonitor.keywords[1].hits === 2;
      const groupedBlocks = [...rail.querySelectorAll('.track-marker')];
      const groupColors = new Set(groupedBlocks.map(block => block.style.backgroundColor));
      const multiColorRail = groupedBlocks.length === 3 && groupColors.size === 2;
      const markersAlignedToBackgrounds = groupedBlocks.every(block => {
        const lineNumber = Number(block.title.match(/^L(\\d+)/)[1]);
        return aligned(block, lineNumber - 1);
      });
      const anchorsCorrect = groupedEvents.every(event => term.buffer.active
        .getLine(logMonitorRowForPosition(event.position)).translateToString(true) === event.line);
      jumpToTrackMatch(first);
      await wait(120);
      const decoration = logMonitorHighlights.get(first)?.decoration;
      const highlight = decoration?.element;
      const lineHighlighted = !!highlight
        && getComputedStyle(highlight).backgroundColor !== 'rgba(0, 0, 0, 0)'
        && highlight.getBoundingClientRect().width >= term.element.querySelector('.xterm-screen').getBoundingClientRect().width - 1;
      const clickEmphasis = !!highlight && highlight.style.boxShadow.includes('inset');
      const markerAtHighlight = [...rail.querySelectorAll('.track-marker')]
        .find(block => block.title.startsWith('L' + (logMonitorRowForPosition(first.position) + 1) + ' '));
      const backgroundAligned = !!markerAtHighlight && !!highlight
        && Math.abs(markerAtHighlight.getBoundingClientRect().top - highlight.getBoundingClientRect().top) < 1;
      writeMonitoredTerminal(term, '\\r\\n');
      await wait(180);
      const noDuplicates = state.logMonitor.matches.length === 2
        && state.logMonitor.keywords[1].hits === 2;
      logMonitorRemoveKeyword('network');
      await wait(120);
      const removeGroupPreservesOthers = state.logMonitor.matches.length === 1
        && state.logMonitor.matches[0] === first
        && first.matchedGroupIds.join(',') === 'errors'
        && logMonitorHighlights.size === 1;
      logMonitorStop({ silent: true });
      const stopKeepsHighlights = logMonitorHighlights.size === 1;
      logMonitorClear();
      await wait(100);
      const clearRemovesHighlights = logMonitorHighlights.size === 0
        && term.element.querySelectorAll('.log-monitor-line-highlight').length === 0;
      term.reset();
      term.options.scrollback = 50;
      state.logMonitor.enabled = true;
      writeMonitoredTerminal(term, Array.from({ length: 150 }, (_, index) =>
        index === 140 ? 'ERROR retained 140' : 'row ' + index).join('\\r\\n') + '\\r\\n');
      await wait(250);
      const retainedEvent = state.logMonitor.matches[0];
      const retainedRow = logMonitorRowForPosition(retainedEvent?.position);
      const burstTrimKeepsRetainedHits = retainedRow >= 0
        && term.buffer.active.getLine(retainedRow).translateToString(true) === 'ERROR retained 140';
      writeMonitoredTerminal(term, 'later\\r\\n'.repeat(120));
      await wait(250);
      renderTrackRail();
      const trimmedHitReleased = logMonitorRowForPosition(retainedEvent.position) < 0
        && logMonitorHighlights.size === 0
        && rail.querySelectorAll('.track-marker').length === 0;
      logMonitorClear();
      term.reset();
      const originalCols = term.cols;
      term.resize(35, term.rows);
      writeMonitoredTerminal(term, 'prefix ' + 'x'.repeat(60) + ' ERROR wrapped\\r\\n');
      await wait(200);
      const wrappedEvent = state.logMonitor.matches[0];
      const wrappedRecord = logMonitorHighlights.get(wrappedEvent);
      const wrappedHighlight = wrappedRecord?.height > 1
        && logMonitorVisibleLine(wrappedEvent.position, '') === wrappedEvent.line;
      const wrappedRow = logMonitorRowForPosition(wrappedEvent.position);
      term.scrollToLine(wrappedRow + 1);
      await wait(100);
      const wrappedMarkersAligned = [...rail.querySelectorAll('.track-marker')].every((block, index) =>
        aligned(block, Math.max(wrappedRow, term.buffer.active.viewportY) + index))
        && rail.querySelectorAll('.track-marker').length > 1;
      term.resize(originalCols, term.rows);
      await wait(200);
      const resizedHighlight = logMonitorHighlights.get(wrappedEvent)?.cols === originalCols
        && logMonitorVisibleLine(wrappedEvent.position, '') === wrappedEvent.line;
      logMonitorClear();
      state.logMonitor.keywords = [];
      state.logMonitor.enabled = false;
      const stringsInput = document.getElementById('log-monitor-keyword-input');
      const addGroup = document.getElementById('log-monitor-add-btn');
      stringsInput.value = 'FAIL';
      addGroup.click();
      await wait(150);
      const uiFirst = state.logMonitor.keywords[0];
      stringsInput.value = 'CONNECT';
      addGroup.click();
      await wait(150);
      const uiSecond = state.logMonitor.keywords[1];
      const nextColorDistinct = uiFirst.color !== uiSecond.color;
      const groupedFormWorks = state.logMonitor.enabled
        && uiFirst.text === 'FAIL' && uiFirst.patterns.join(',') === 'FAIL'
        && uiSecond.text === 'CONNECT'
        && !document.getElementById('log-monitor-group-name')
        && document.querySelectorAll('.log-monitor-group-color').length === 2;
      enqueueTerminalData(state.sessionId || '', 'FAIL CONNECT\\r\\n');
      flushTerminalDataQueue();
      await wait(200);
      const formHits = state.logMonitor.matches[0];
      const uiColor = document.querySelector('.log-monitor-group-color');
      uiColor.value = '#73d13d';
      uiColor.dispatchEvent(new Event('change'));
      await wait(180);
      const colorEditorWorks = uiFirst.color === '#73d13d'
        && logMonitorHighlights.get(formHits)?.color === '#73d13d';
      const savedGroups = (await requestJson('/api/profile')).settings.logMonitorKeywords;
      const groupsSaved = savedGroups.length === 2
        && savedGroups[0].text === 'FAIL' && savedGroups[0].color === '#73d13d'
        && savedGroups[1].patterns.join(',') === 'CONNECT';
      state.logMonitor.keywords = [];
      await loadProfile();
      const groupsRestored = state.logMonitor.keywords.length === 2
        && state.logMonitor.keywords[0].id === uiFirst.id
        && state.logMonitor.keywords[1].color === uiSecond.color;
      logMonitorClear();
      return {
        count, landed, stable, hidden, monitoring, dockClosed, restored, stoppedHits,
        capsule, offCapsule, settingSynced, settingRestored, settingControlsRail, settingSaved, settingReloaded,
        manualInRail, viewportFollowsScroll, markVisible, markSurvivesScroll,
        manualJump, nativeScrollSynced, markSurvivesOutput,
        markOutlivesJumpHighlight,
        groupedMatching, multiColorRail, anchorsCorrect, lineHighlighted, clickEmphasis,
        noDuplicates, removeGroupPreservesOthers, stopKeepsHighlights, clearRemovesHighlights,
        burstTrimKeepsRetainedHits, trimmedHitReleased, wrappedHighlight, resizedHighlight,
        nextColorDistinct, groupedFormWorks, colorEditorWorks, groupsSaved, groupsRestored,
        markersAlignedToBackgrounds,
        backgroundAligned, wrappedMarkersAligned,
        noOverlap: terminalRect.right <= rect.left,
        width: rect.width,
        cleared, footerCleared,
      };
    })()`, true);
    assert.equal(result.count, 1);
    assert.equal(result.stoppedHits, 1);
    assert.equal(result.width, 10);
    for (const key of ['landed', 'stable', 'hidden', 'monitoring', 'dockClosed', 'restored', 'noOverlap', 'cleared', 'footerCleared',
      'capsule', 'offCapsule', 'settingSynced', 'settingRestored', 'settingControlsRail', 'settingSaved', 'settingReloaded',
      'manualInRail', 'viewportFollowsScroll', 'markVisible', 'markSurvivesScroll',
      'manualJump', 'nativeScrollSynced', 'markSurvivesOutput', 'markOutlivesJumpHighlight',
      'groupedMatching', 'multiColorRail', 'anchorsCorrect', 'lineHighlighted', 'clickEmphasis',
      'noDuplicates', 'removeGroupPreservesOthers', 'stopKeepsHighlights', 'clearRemovesHighlights',
      'burstTrimKeepsRetainedHits', 'trimmedHitReleased', 'wrappedHighlight', 'resizedHighlight',
      'nextColorDistinct', 'groupedFormWorks', 'colorEditorWorks', 'groupsSaved', 'groupsRestored',
      'markersAlignedToBackgrounds', 'backgroundAligned', 'wrappedMarkersAligned']) {
      assert.equal(result[key], true, key);
    }
    console.log('Terminal markers UI checks passed:', result);
  } finally {
    if (win && !win.isDestroyed()) { win.destroy(); }
    server.stop();
    await fs.rm(userDataPath, { recursive: true, force: true });
  }
}).then(() => app.exit(0), (error) => {
  console.error(error);
  app.exit(1);
});

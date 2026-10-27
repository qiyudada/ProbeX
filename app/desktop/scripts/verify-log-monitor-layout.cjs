const assert = require('node:assert/strict');
const path = require('node:path');
const { app, BrowserWindow } = require('electron');

app.on('window-all-closed', () => {});

app.whenReady().then(async () => {
  let win;
  try {
    win = new BrowserWindow({
      width: 1200,
      height: 800,
      show: false,
      webPreferences: { backgroundThrottling: false },
    });
    await win.loadFile(path.join(__dirname, '..', 'index.html'));
    const result = await win.webContents.executeJavaScript(`(() => {
      document.querySelectorAll('.sidebar-block').forEach((block) => {
        block.classList.toggle('is-expanded', block.id === 'sidebar-log-monitor');
        block.classList.toggle('is-collapsed', block.id !== 'sidebar-log-monitor');
      });
      document.querySelector('.left-sidebar').classList.add('has-expanded-block');
      const hits = document.getElementById('track-hits');
      state.logMonitor.matches = Array.from({ length: 50 }, (_, index) => ({
        line: 'ERROR ' + 'long log content '.repeat(30) + 'END',
        position: { marker: { line: 12344 + index } },
        matchedGroupIds: [],
        timestamp: '2026-10-27T08:00:00Z',
      }));
      renderTrackHits();
      const results = [];
      for (const width of [220, 280, 360]) {
        const sidebar = document.querySelector('.left-sidebar');
        sidebar.style.width = width + 'px';
        sidebar.style.minWidth = width + 'px';
        sidebar.style.maxWidth = width + 'px';
        hits.scrollLeft = 0;
        const meta = hits.querySelector('.track-hit-meta');
        const text = hits.querySelector('.track-hit-text');
        const beforeMeta = meta.getBoundingClientRect().left;
        const beforeText = text.getBoundingClientRect().left;
        hits.scrollLeft = 150;
        const moved = hits.scrollLeft;
        const rect = hits.getBoundingClientRect();
        const actions = document.querySelector('.log-monitor-actions-row').getBoundingClientRect();
        results.push({
          width,
          horizontal: hits.scrollWidth > hits.clientWidth && moved > 0,
          vertical: hits.scrollHeight > hits.clientHeight,
          metaMoves: Math.abs(beforeMeta - meta.getBoundingClientRect().left - moved) < 1,
          textMoves: Math.abs(beforeText - text.getBoundingClientRect().left - moved) < 1,
          gap: actions.top - rect.bottom,
          contained: rect.right <= sidebar.getBoundingClientRect().right,
          fullText: text.textContent.endsWith('END'),
        });
      }
      return results;
    })()`);
    for (const row of result) {
      for (const key of ['horizontal', 'vertical', 'metaMoves', 'textMoves', 'contained', 'fullText']) {
        assert.equal(row[key], true, `${key} at sidebar width ${row.width}`);
      }
      assert.ok(row.gap >= 10, `actions gap at sidebar width ${row.width}: ${row.gap}`);
    }
    console.log(JSON.stringify(result, null, 2));
  } finally {
    win?.destroy();
  }
}).then(() => app.exit(0), (error) => {
  console.error(error);
  app.exit(1);
});

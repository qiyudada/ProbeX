// Renders the real desktop UI in Electron and measures the AI-drive banner.
//
// The thing worth checking here is geometry: the banner is added to the AI
// panel, and the plan's promise was that showing it costs the transcript a few
// pixels and moves nothing in the terminal. jsdom cannot see that.
//
//   DISPLAY=:0 ELECTRON_RUN_AS_NODE= ./node_modules/electron/dist/electron \
//     --no-sandbox --disable-gpu scripts/verify-agent-ui.cjs
//
// Output path comes from AGENT_UI_OUT (never argv: electron eats its own flags
// ahead of the script path).

const { app, BrowserWindow } = require('electron');
const fs = require('fs');
const path = require('path');

const outPath = process.env.AGENT_UI_OUT || '/tmp/agent-ui.json';
app.on('window-all-closed', () => {});

const PROBE = `(async () => {
  const rect = (selector) => {
    const el = document.querySelector(selector);
    if (!el) { return null; }
    const r = el.getBoundingClientRect();
    return { x: Math.round(r.x), y: Math.round(r.y), w: Math.round(r.width), h: Math.round(r.height) };
  };
  const out = {};
  const banner = document.getElementById('ai-agent-banner');
  const input = document.getElementById('terminal-input');
  const send = document.getElementById('send-command');
  const chat = document.getElementById('chat-thread');
  const toggle = document.getElementById('ai-drive-toggle');

  if (document.querySelector('.app-shell').classList.contains('ai-panel-collapsed')) {
    window.toggleConsolePanel();
  }
  window.ensureActiveSessionSelection([{ sessionId: 'sess_1', state: 'connected', port: '/dev/ttyUSB0' }]);
  window.updateFooterStatus();

  const paint = () => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
  // A human command, so the [ai] line lands next to a [tx] line and the two
  // prefixes can be compared as rendered.
  window.appendTerminal('[tx] AT+CSQ');

  // Phase 1, on the Terminal tab: does a running task move the terminal?
  out.before = {
    terminal: rect('#xterm-host'),
    liveBody: rect('.terminal-live-body'),
    chat: rect('#chat-thread'),
    bannerHidden: banner.classList.contains('hidden'),
    inputDisabled: input.disabled,
    sendDisabled: send.disabled,
    toggleDisabled: toggle.disabled,
    sendLabel: document.getElementById('ai-send-btn').textContent,
  };

  window.handleAgentEvent({
    type: 'agent.started', agentId: 'agt_1', sessionId: 'sess_1',
    question: '找下 wireless 配置路径并查看', maxTurns: 12, wallMs: 300000,
  });
  window.handleAgentEvent({
    type: 'agent.command', agentId: 'agt_1', sessionId: 'sess_1',
    command: 'cat /etc/config/wireless',
  });
  window.handleAgentEvent({
    type: 'agent.message', agentId: 'agt_1', sessionId: 'sess_1',
    text: '先看一下 wireless 配置文件里都写了什么。',
  });
  window.handleAgentEvent({
    type: 'agent.tool_call', agentId: 'agt_1', sessionId: 'sess_1',
    tool: 'mcp__probex__log_grep', input: { pattern: 'wlan0', capture: 'cap_1' },
  });
  window.handleAgentEvent({
    type: 'agent.confirm_request', requestId: 'cfm_1', agentId: 'agt_1', sessionId: 'sess_1',
    command: 'reboot', risk: 'dangerous', hint: '会让设备重启', expiresInMs: 120000,
  });
  await paint();

  out.after = {
    terminal: rect('#xterm-host'),
    liveBody: rect('.terminal-live-body'),
    chat: rect('#chat-thread'),
    banner: rect('#ai-agent-banner'),
    bannerHidden: banner.classList.contains('hidden'),
    inputDisabled: input.disabled,
    sendDisabled: send.disabled,
    toggleDisabled: toggle.disabled,
    sendLabel: document.getElementById('ai-send-btn').textContent,
    placeholder: input.placeholder,
  };

  // Phase 2, on the Analysis panel: the terminal log is the only place the [ai]
  // prefix actually paints, and the terminal lives in the workspace while the
  // panel sits below it -- which is why it is read here rather than in phase 1.
  // setActiveTab('analysis') is the pre-dock spelling and is kept as an alias
  // for "open the panel", so this also proves old callers still reach it.
  window.setActiveTab('analysis');
  await paint();
  // This window is never shown, and a renderer that is not painting gets almost
  // no frames, so the scheduled render may not have run. Rendering explicitly
  // puts the panel's own content under test rather than the frame clock.
  window.renderConsole();
  const dockEl = document.getElementById('analysis-dock');
  const consoleEl = document.getElementById('analysis-console');
  // \`state\` is a top-level const, so it is in the global lexical scope and not on
  // window -- a bare identifier is how another script reaches it.
  out.dock = {
    open: !!dockEl && !dockEl.hidden,
    stateOpen: !!state.analysisDock.open,
    activeMode: state.activeTab,
    visible: !!consoleEl && consoleEl.getBoundingClientRect().height > 0,
    consoleTab: state.activeConsoleTab,
  };
  out.consoleTail = consoleEl ? consoleEl.textContent.split('\\n').filter(Boolean).slice(-5) : null;

  const card = chat.lastElementChild;
  out.confirmCard = card ? {
    cls: card.className,
    meta: card.querySelector('.bubble-meta').textContent,
    buttons: Array.from(card.querySelectorAll('button')).map((b) => b.textContent),
    command: (card.querySelector('.agent-confirm-cmd') || {}).textContent || null,
    cmdStyle: (() => {
      const el = card.querySelector('.agent-confirm-cmd');
      if (!el) { return null; }
      const s = getComputedStyle(el);
      const r = el.getBoundingClientRect();
      return { font: s.fontFamily, size: s.fontSize, w: Math.round(r.width), h: Math.round(r.height), overflow: el.scrollWidth > el.clientWidth + 1 };
    })(),
  } : null;

  out.commandBubbles = Array.from(chat.querySelectorAll('.agent-command-bubble'))
    .map((b) => ({ text: b.querySelector('.bubble-content').textContent, border: getComputedStyle(b).borderColor }));

  out.chatTexts = Array.from(chat.children).map((c) => c.querySelector('.bubble-meta').textContent);
  out.terminalUnmoved = JSON.stringify(out.before.terminal) === JSON.stringify(out.after.terminal)
    && JSON.stringify(out.before.liveBody) === JSON.stringify(out.after.liveBody);
  out.cardBorders = Array.from(chat.children).map((c) => ({
    cls: c.className,
    border: getComputedStyle(c).borderColor,
    background: getComputedStyle(c).backgroundColor,
  }));

  const rows = document.querySelector('.xterm-rows');
  out.xtermTail = rows ? rows.textContent.slice(-160) : null;

  // Now flip the switch itself, which is a different thing from a running task:
  // it relabels the button and turns the toggle amber, and it must NOT lock the
  // composer on its own.
  const input2 = document.getElementById('terminal-input');
  toggle.checked = true;
  toggle.dispatchEvent(new Event('change'));
  await paint();
  out.switchOn = {
    sendLabel: document.getElementById('ai-send-btn').textContent,
    sendTitle: document.getElementById('ai-send-btn').title,
    toggleLabelColor: getComputedStyle(toggle.closest('.ctx-toggle')).color,
    toggleLabelBg: getComputedStyle(toggle.closest('.ctx-toggle')).backgroundColor,
    inputDisabled: input2.disabled,
    placeholder: input2.placeholder,
  };
  return out;
})()`;

app.whenReady().then(async () => {
  const win = new BrowserWindow({
    width: 1680,
    height: 1000,
    show: false,
    webPreferences: { contextIsolation: true, nodeIntegration: false },
  });
  try {
    await win.loadURL(`file://${path.join(__dirname, '..', 'index.html')}`);
    // Boot is async (settings, tools, xterm); give it room to settle.
    await new Promise((resolve) => setTimeout(resolve, 2500));
    const result = await win.webContents.executeJavaScript(PROBE);
    fs.writeFileSync(outPath, JSON.stringify(result, null, 2));
    win.destroy();
    app.quit();
  } catch (error) {
    fs.writeFileSync(outPath, JSON.stringify({ error: String(error && error.stack || error) }, null, 2));
    app.quit();
  }
});

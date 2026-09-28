# Ask AI Implementation Plan

## Goal

Turn the "Ask AI" feature from a prompt-generating button into a **natural-language → AI-analysis → executable-command loop**: the user types a question in probeX Assistant, probeX sends it together with hardware/serial context to a local AI tool (Claude Code), parses the structured response, and renders actionable command cards with one-click **[Send]** to the serial terminal.

probeX does **not** become an AI agent. It is a **context bridge** that lets a local AI tool (Claude Code, Codex, Copilot) see the serial terminal context, and renders the AI's response in an executable form.

---

## Architecture

```
User types in probeX Assistant input bar
        │
        ▼
┌──────────────────────────────┐
│  Context Assembler           │
│  app-server.js               │
│                              │
│  Collects:                   │
│  · Hardware info (new)       │
│  · Current session metadata  │
│  · Terminal log snippet      │
│  · Failure signals (已有)     │
│  · Codebase workspace paths  │
│  · Conversation history      │
└──────────┬───────────────────┘
           │ structured Markdown prompt
           ▼
┌──────────────────────────────┐
│  Claude Code CLI             │
│  claude -p "$PROMPT"         │
│  --output-format json        │
│                              │
│  Reads local SDK source,     │
│  returns structured JSON     │
└──────────┬───────────────────┘
           │ JSON: { answer, commands[], codeRefs[], notes }
           ▼
┌──────────────────────────────┐
│  Response Parser             │
│  app-server.js               │
│                              │
│  Extracts:                   │
│  · Markdown answer text      │
│  · Executable command list   │
│  · Code references           │
└──────────┬───────────────────┘
           │ SSE streaming
           ▼
┌──────────────────────────────┐
│  probeX Assistant UI         │
│  renderer.js                 │
│                              │
│  · Streams answer markdown   │
│  · Renders command cards     │
│  · Shows code refs           │
│  · [Send] button per command │
└──────────┬───────────────────┘
           │ user clicks [Send]
           ▼
┌──────────────────────────────┐
│  Serial Terminal (xterm.js)  │
│                              │
│  Command sent via            │
│  POST /api/serial/:id/       │
│  send-text (已有)             │
└──────────────────────────────┘
```

---

## Phase 1 — Hardware Info Collection

### 1.1 New file: `src/probex_debug_tool/hwinfo.py`

A standalone module that runs common Linux commands to gather the debugging-relevant hardware picture. Every sub-collector is independent — one failure does not block the others.

```python
# Collected fields:
#   uname           — uname -a
#   os_release      — /etc/os-release (PRETTY_NAME, VERSION_ID, ID)
#   hostname        — hostname
#   cpu_model       — /proc/cpuinfo model name (first processor)
#   memory_total    — /proc/meminfo MemTotal
#   tty_devices     — /dev/ttyUSB*, /dev/ttyACM*, /dev/serial/by-id/* (ls -la)
#   usb_serial      — lsusb filtered: serial, modem, quectel, sierra, telit, ftdi, cp210, ch341, pl2303
#   pci_serial      — lspci filtered: serial, uart, modem
#   kernel_modules  — lsmod filtered: usb_serial, cp210x, ch341, pl2303, option, qcserial, cdc_acm, ftdi_sio
#   dmesg_serial    — dmesg filtered: tty, usb, serial, modem, cp210, ch341, pl2303 | tail -50
#   disk_usage      — df -h /
#   dmidecode       — dmidecode -t system (best-effort, skipped on permission error)
#
# Caching: 120-second TTL per report instance
# Timeout: 5 s per sub-command
```

**Output formats:**
- `json` — structured for API consumption
- `markdown` — ready to inject into an AI prompt
- `text` — coloured terminal table for direct CLI use

**Public API:**
```python
def collect_hwinfo(cache_seconds: int = 120) -> HwinfoReport: ...
def format_hwinfo(report: HwinfoReport, fmt: str = "markdown") -> str: ...
```

### 1.2 CLI command in `cli.py`

```bash
probex hwinfo                    # coloured table
probex hwinfo --format markdown  # Markdown for AI
probex hwinfo --format json      # machine-readable
```

Implementation: a Typer command that calls `collect_hwinfo()` and prints in the requested format. No new CLI flags beyond `--format` / `-f`.

### 1.3 API endpoint in `app-server.js`

```
GET /api/hwinfo
Query: ?format=json|markdown  (default: json)
```

Calls `runCli(repoRoot, resourcesPath, ['hwinfo', '--format', fmt])` and returns the result. This follows the existing CLI-subprocess pattern used by every other `app-server.js` route.

Cached in-memory for 60 s to avoid repeated subprocess spawns (a simple `{ timestamp, data }` module-level variable).

---

## Phase 2 — AI Chat Backend

### 2.1 AI tool detection: `GET /api/ai/status`

```json
{
  "available": ["claude"],
  "default": "claude",
  "claude": {
    "version": "2.1.90",
    "model": "deepseek-v4-pro",
    "ready": true,
    "error": null
  }
}
```

Detection logic (sync, called once at startup and cached):
- `claude`: `which claude` + `claude --version`
- `codex`: `which codex` + `codex --version`
- `copilot`: `which copilot` + `copilot --version`

Only tools that return exit code 0 are listed as `available`.

### 2.2 Main endpoint: `POST /api/ai/ask`

**Request:**
```json
{
  "question": "帮我看下当前 wireless 配置是什么",
  "sessionId": "sess_abc123",
  "tool": "claude",
  "includeHwinfo": true,
  "includeLog": true,
  "logLines": 200,
  "logRange": null,
  "workspacePaths": ["/home/user/Sdk/RG255AAI/"],
  "extraContext": ""
}
```

**Implementation notes:**
- `tool` defaults to `"claude"` (the first available tool)
- `logLines` controls tail from the session's `logText` buffer
- `logRange` takes precedence over `logLines` when both are given
- `workspacePaths` comes from probeX profile/settings, can be overridden per-request

**Response: SSE (text/event-stream)**

```
event: status
data: {"phase":"collecting","message":"Collecting hardware info…"}

event: status
data: {"phase":"assembling","message":"Assembling prompt…"}

event: status
data: {"phase":"asking","message":"Asking Claude Code…"}

event: answer_chunk
data: {"text":"查看 wireless"}

event: answer_chunk
data: {"text":" 配置可以用以下命令："}

event: result
data: {
  "answer": "查看 wireless 配置可以用以下命令：\n\n...",
  "commands": [
    {"cmd": "cat /etc/config/wireless", "desc": "查看无线配置文件", "risk": "safe"},
    {"cmd": "wifi status", "desc": "查看当前 WiFi 状态", "risk": "safe"}
  ],
  "codeRefs": [
    {"file": "package/.../wifi.sh", "line": 42, "snippet": "wifi detect > /tmp/..."}
  ],
  "notes": "如果 /etc/config/wireless 不存在，说明 wireless 未初始化"
}

event: done
data: {"elapsed": 3.2}
```

**SSE implementation:**
```javascript
// Use the existing http server — setHeader + res.write for SSE
res.writeHead(200, {
  'Content-Type': 'text/event-stream',
  'Cache-Control': 'no-cache',
  'Connection': 'keep-alive',
});
const emit = (event, data) => res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
```

**Backend flow inside the handler:**

1. Emit `status: collecting` — gather `hwinfo` (from cache or spawn CLI)
2. Emit `status: assembling` — build the prompt string
3. Emit `status: asking`
4. Spawn `claude -p "$PROMPT" --output-format json`
5. Pipe stdout lines as `answer_chunk` events (for streaming text preview)
6. Wait for exit
7. Parse the full stdout for the JSON block
8. Emit `result` with parsed `{answer, commands, codeRefs, notes}`
9. Emit `done`

**Prompt template** (built in `assembleAiPrompt()`):

````markdown
## Role
You are an embedded Linux debugging assistant. The user is debugging a module
via a serial terminal. You have access to the local SDK source code.

## Hardware Context
{hwinfo_markdown}

## Active Serial Session
- Port: {port} @ {baudrate} {bytesize}{parity}{stopbits}
- Module: {module}  Firmware: {firmware}  SDK: {sdk_version}
- Session duration: {duration}

## Workspace / SDK Paths
{workspace_paths}

## Recent Terminal Output (last {logLines} lines)
```text
{log_snippet}
```

## Conversation History
{previous_q_and_a}

## User Question
{question}

## Response Format
Return a single JSON object with these fields:
{
  "answer": "Your analysis and answer in Markdown",
  "commands": [
    {"cmd": "cat /etc/config/wireless", "desc": "Short description", "risk": "safe|caution|dangerous"}
  ],
  "codeRefs": [
    {"file": "relative/path/to/file", "line": 42, "snippet": "relevant code line"}
  ],
  "notes": "Any additional caveats or follow-up suggestions"
}

About the `risk` field:
- "safe" — read-only, no side effects
- "caution" — may have side effects (e.g., writes a config)
- "dangerous" — destructive (rm, reboot, flash, fw_setenv, etc.)

Only include the JSON. No markdown fences, no extra commentary.
````

### 2.3 Response parsing: `parseAiResponse(rawText)`

```javascript
function parseAiResponse(raw) {
  // Try to extract JSON from Claude's output
  // Claude Code with --output-format json should produce clean JSON,
  // but be defensive:
  // 1. Try JSON.parse(raw) directly
  // 2. Try matching the first { ... } block
  // 3. Fallback: treat the entire output as `answer`, no commands
  try {
    const parsed = JSON.parse(raw);
    return normalizeResponse(parsed);
  } catch {
    const match = raw.match(/\{[\s\S]*\}/);
    if (match) {
      try { return normalizeResponse(JSON.parse(match[0])); } catch { /* fallthrough */ }
    }
  }
  return { answer: raw, commands: [], codeRefs: [], notes: '' };
}

function normalizeResponse(parsed) {
  return {
    answer: String(parsed.answer || ''),
    commands: (parsed.commands || []).map(c => ({
      cmd: String(c.cmd || ''),
      desc: String(c.desc || ''),
      risk: ['safe', 'caution', 'dangerous'].includes(c.risk) ? c.risk : 'caution',
    })),
    codeRefs: (parsed.codeRefs || []).map(r => ({
      file: String(r.file || ''),
      line: Number(r.line) || 0,
      snippet: String(r.snippet || ''),
    })),
    notes: String(parsed.notes || ''),
  };
}
```

---

## Phase 3 — Assistant UI

### 3.1 HTML: chat input bar + tool selector

Replace the current `#ai-assistant-panel` content area with a chat thread + input bar:

```html
<aside id="ai-assistant-panel" class="ai-assistant-panel">
  <div class="ai-panel-head">
    <span class="section-label">probeX Assistant</span>
    <div class="ai-panel-head-actions">
      <select id="ai-tool-select" class="ai-tool-select">
        <option value="claude">🧠 Claude</option>
        <!-- populated dynamically -->
      </select>
      <button id="toggle-console" class="icon-btn" title="Collapse panel">▾</button>
    </div>
  </div>
  <div id="chat-thread" class="chat-thread" aria-live="polite"></div>
  <div class="chat-input-bar">
    <textarea id="ai-question-input"
              placeholder="Ask about the current debug session…"
              rows="2"
              aria-label="AI question input"></textarea>
    <div class="chat-input-actions">
      <div class="ctx-toggles">
        <label class="ctx-toggle" title="Include hardware info">
          <input type="checkbox" id="ctx-hw" checked> HW
        </label>
        <label class="ctx-toggle" title="Include terminal log">
          <input type="checkbox" id="ctx-log" checked> Log
        </label>
      </div>
      <button id="ai-send-btn" class="ai-send-btn">Ask</button>
    </div>
  </div>
</aside>
```

### 3.2 CSS additions (~150 lines)

New style blocks for:
- `.chat-input-bar` — pinned to bottom of AI panel, border-top
- `#ai-question-input` — textarea matching the dark theme, resize vertical only
- `.ctx-toggles` / `.ctx-toggle` — small toggle chips (HW / Log)
- `.ai-tool-select` — compact inline select in the panel header
- `.cmd-card` — command card with risk-coloured left border
- `.cmd-card.risk-safe` — green left border
- `.cmd-card.risk-caution` — amber left border
- `.cmd-card.risk-dangerous` — red left border + subtle warning background
- `.cmd-text` — monospace code block inside card
- `.cmd-send-btn` / `.cmd-copy-btn` — action buttons in card footer
- `.code-ref` — code reference with file path + line number
- `.ai-send-btn` — primary action button, matches existing `.action-ai` violet gradient

### 3.3 JavaScript: renderer.js additions (~300 lines)

#### 3.3.1 New DOM element references in `els`

```javascript
aiToolSelect: document.getElementById('ai-tool-select'),
aiQuestionInput: document.getElementById('ai-question-input'),
aiSendBtn: document.getElementById('ai-send-btn'),
ctxHw: document.getElementById('ctx-hw'),
ctxLog: document.getElementById('ctx-log'),
```

#### 3.3.2 Input handling

```javascript
// Enter sends, Shift+Enter inserts newline
els.aiQuestionInput?.addEventListener('keydown', (event) => {
  if (event.key === 'Enter' && !event.shiftKey) {
    event.preventDefault();
    void askAi();
  }
});

els.aiSendBtn?.addEventListener('click', () => void askAi());
```

#### 3.3.3 Core function: `askAi()`

```javascript
async function askAi() {
  const question = (els.aiQuestionInput?.value || '').trim();
  if (!question) return;
  if (!state.sessionId) {
    addChatMessage({ role: 'system', meta: 'warning', content: 'Connect a session first.' });
    return;
  }

  // Clear input
  els.aiQuestionInput.value = '';

  // Show user message
  addChatMessage({ role: 'user', meta: 'question', content: question });

  // Show streaming assistant bubble
  const streamEntry = addChatMessage({ role: 'assistant', meta: 'thinking', content: '…', markdown: false });
  const streamBubble = streamEntry?.bubble;
  const streamContent = streamEntry?.contentEl;

  const tool = els.aiToolSelect?.value || 'claude';
  const logText = getEffectiveTerminalContext().text;

  try {
    const response = await fetch(`${apiBaseUrl}/api/ai/ask`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        question,
        sessionId: state.sessionId,
        tool,
        includeHwinfo: els.ctxHw?.checked ?? true,
        includeLog: els.ctxLog?.checked ?? true,
        logLines: 200,
        workspacePaths: state.profile?.workspacePaths || [],
      }),
    });

    const reader = response.body.getReader();
    const decoder = new TextDecoder();
    let buffer = '';
    let answerText = '';
    let result = null;

    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });

      // Parse SSE events
      const lines = buffer.split('\n');
      buffer = lines.pop() || ''; // keep incomplete line

      for (const line of lines) {
        if (line.startsWith('event: ')) {
          currentEvent = line.slice(7).trim();
        } else if (line.startsWith('data: ') && currentEvent) {
          const data = JSON.parse(line.slice(6));
          if (currentEvent === 'answer_chunk' && streamContent) {
            answerText += data.text;
            streamContent.innerHTML = renderRichMarkdown(answerText);
            scrollChatToEnd();
          } else if (currentEvent === 'result') {
            result = data;
          }
          currentEvent = null;
        }
      }
    }

    // Replace streaming bubble with final rendered result
    if (streamBubble && result) {
      streamBubble.innerHTML = renderAiResult(result);
      scrollChatToEnd();
      bindCommandCardButtons(streamBubble);
      // Save to conversation history
      state.aiHistory = state.aiHistory || [];
      state.aiHistory.push({ question, answer: result.answer, commands: result.commands, ts: Date.now() });
      if (state.aiHistory.length > 20) state.aiHistory.shift();
    }
  } catch (error) {
    if (streamBubble) {
      streamBubble.classList.add('error');
      streamContent.innerHTML = `<p class="error-msg">${escapeHtml(error.message)}</p>`;
    }
  } finally {
    setBusy(false);
  }
}
```

#### 3.3.4 Command card rendering

```javascript
function renderAiResult(result) {
  const html = [];
  // Answer text
  if (result.answer) {
    html.push(`<div class="ai-answer">${renderRichMarkdown(result.answer)}</div>`);
  }
  // Command cards
  if (result.commands && result.commands.length) {
    html.push('<div class="cmd-cards">');
    for (const c of result.commands) {
      html.push(`
        <div class="cmd-card risk-${c.risk}">
          <div class="cmd-card-body">
            <span class="cmd-risk-badge risk-${c.risk}">${c.risk}</span>
            <span class="cmd-desc">${escapeHtml(c.desc)}</span>
            <code class="cmd-text">${escapeHtml(c.cmd)}</code>
          </div>
          <div class="cmd-card-actions">
            <button class="cmd-send-btn" data-cmd="${escapeHtml(c.cmd)}" data-risk="${c.risk}">
              ⏎ Send
            </button>
            <button class="cmd-copy-btn" data-cmd="${escapeHtml(c.cmd)}">
              📋 Copy
            </button>
          </div>
        </div>`);
    }
    html.push('</div>');
  }
  // Code references
  if (result.codeRefs && result.codeRefs.length) {
    html.push('<div class="code-refs"><div class="code-refs-title">📁 Related Code</div>');
    for (const r of result.codeRefs) {
      html.push(`
        <div class="code-ref">
          <span class="code-ref-loc">${escapeHtml(r.file)}${r.line ? ':' + r.line : ''}</span>
          ${r.snippet ? `<code class="code-ref-snippet">${escapeHtml(r.snippet)}</code>` : ''}
        </div>`);
    }
    html.push('</div>');
  }
  // Notes
  if (result.notes) {
    html.push(`<div class="ai-notes">💡 ${escapeHtml(result.notes)}</div>`);
  }
  return html.join('');
}

function bindCommandCardButtons(container) {
  // Send buttons
  container.querySelectorAll('.cmd-send-btn').forEach(btn => {
    btn.addEventListener('click', () => {
      const cmd = btn.dataset.cmd;
      const risk = btn.dataset.risk;
      if (risk === 'dangerous') {
        if (!confirm(`⚠️ Dangerous command:\n\n${cmd}\n\nSend anyway?`)) return;
      }
      // Fill terminal input and send
      if (els.terminalInput) {
        els.terminalInput.value = cmd;
      }
      void sendCommand();
    });
  });
  // Copy buttons
  container.querySelectorAll('.cmd-copy-btn').forEach(btn => {
    btn.addEventListener('click', () => {
      navigator.clipboard.writeText(btn.dataset.cmd).catch(() => {});
    });
  });
}
```

#### 3.3.5 Tool selector population

```javascript
async function loadAiTools() {
  try {
    const status = await requestJson('/api/ai/status');
    const sel = els.aiToolSelect;
    if (!sel) return;
    sel.innerHTML = '';
    for (const tool of status.available) {
      const opt = document.createElement('option');
      opt.value = tool;
      opt.textContent = tool === 'claude' ? '🧠 Claude' : tool === 'codex' ? '📦 Codex' : '🤖 Copilot';
      if (tool === status.default) opt.selected = true;
      sel.appendChild(opt);
    }
  } catch {
    // keep default options
  }
}

// Call on init
loadAiTools();
```

#### 3.3.6 Conversation history in `state`

```javascript
// Add to state declaration (~line 52-132):
aiHistory: [],  // { question, answer, commands, ts }[] — last 20 rounds
```

Used when building the next prompt — inject the last 5 Q&A pairs into the prompt context.

### 3.4 "Ask AI" button behaviour update

The existing `#build-prompt` button (line 77 in `index.html`) changes behaviour:

- **Click** → focuses the AI input bar and optionally pre-fills it with: `"Analyze this terminal output"` — the current prompt-generation-to-chat-panel workflow is preserved as a secondary path (the `exportAiPrompt()` command in the palette)
- **Button label** changes from `"⚡ Ask AI"` to `"⚡ Ask AI"` (unchanged, semantics change)

---

## Phase 4 — Right-click Integration

Add two entries to the terminal context menu (build on existing right-click infrastructure, if any, or add a simple `contextmenu` listener on the terminal container):

```
Terminal selected text → right-click →
  "🔍 Ask AI about this"        → opens AI input with selected text as extraContext
  "❓ What does this mean?"      → auto-asks "这个输出是什么意思？" with selected text
```

Implementation in `renderer.js`:

```javascript
// On terminal container contextmenu
terminalContainer.addEventListener('contextmenu', (event) => {
  const selection = getTerminalSelection(); // existing logic
  if (!selection) return;

  // Show custom context menu (extend existing palette/menu pattern)
  showTerminalContextMenu(event.clientX, event.clientY, [
    { label: '🔍 Ask AI about this', action: () => prefillAiInput(selection) },
    { label: '❓ What does this mean?', action: () => askAboutSelection(selection) },
  ]);
});
```

---

## Phase 5 — Failure Detection → AI Bridge

When `failure_patterns.py` (or the in-server `FAILURE_PATTERNS` regex set) detects a critical event, push a notification to the Assistant panel.

### 5.1 New WebSocket event

```javascript
// In app-server.js, after scanLogInput() detects a failure:
broadcast(sockets, {
  type: 'failure.detected',
  sessionId,
  pattern: { patternId, name, severity, hint, lineNumber, line },
  timestamp: new Date().toISOString(),
});
```

### 5.2 UI reaction

```javascript
// In renderer.js handleSocketMessage():
if (payload.type === 'failure.detected') {
  const { pattern } = payload;
  addChatMessage({
    role: 'system',
    meta: 'failure',
    content: `⚠️ Detected **${pattern.name}** at line ${pattern.lineNumber}\n\n` +
             `\`${escapeHtml(pattern.line)}\`\n\n` +
             `<button class="analyze-failure-btn" data-event="${encodeURIComponent(JSON.stringify(pattern))}">` +
             `🔍 Ask AI to analyze</button>`,
    markdown: true,
  });
}
```

---

## File Change Summary

| File | Action | Lines (est.) | Description |
|---|---|---|---|
| `src/probex_debug_tool/hwinfo.py` | New | ~200 | Hardware info collector |
| `src/probex_debug_tool/cli.py` | Edit | ~25 | Add `hwinfo` command |
| `desktop-app/app-server.js` | Edit | ~250 | `/api/ai/ask`, `/api/ai/status`, `/api/hwinfo`, prompt assembly, SSE, Claude Code spawn |
| `desktop-app/renderer.js` | Edit | ~350 | `askAi()`, `renderAiResult()`, `bindCommandCardButtons()`, `loadAiTools()`, input bar events, command card Send, conversation history, failure alert |
| `desktop-app/index.html` | Edit | ~30 | AI input bar, tool selector, context toggles inside `#ai-assistant-panel` |
| `desktop-app/styles.css` | Edit | ~180 | Command cards, input bar, context toggles, risk badges, code refs |

---

## What Does NOT Change

- `ai_export.py` — the existing prompt-generation path remains as a fallback
- `failure_patterns.py` — the existing pattern matcher stays; failure-detected event is sent from `app-server.js`
- VS Code extension bridge — unchanged
- Terminal engine, session management, xterm.js integration — unchanged

---

## Dependencies & Risk

| Item | Mitigation |
|---|---|
| `claude` CLI must be in PATH | `/api/ai/status` detects; UI shows a "Claude Code not found" hint with install link |
| Claude Code `-p` may take 10-30 s on large codebases | Timeout set at 60 s; SSE status events keep the user informed |
| Claude Code output may not be valid JSON even with `--output-format json` | `parseAiResponse()` has fallback: treat entire output as `answer` |
| `dmidecode` requires root | Wrapped in try/except; field is `null` if permission denied, UI shows no error |
| Large terminal logs exceed context window | Already capped at 80K chars by existing `ai_export.py`; applied in prompt assembly too |
| `claude` session may consume credits (cloud model) | User controls when to invoke; each Ask is explicit |

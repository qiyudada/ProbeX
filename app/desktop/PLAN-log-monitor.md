# Log Monitor Implementation Plan

## Goal
Port the log monitoring capabilities from `src/probex_debug_tool/` (Python) into the Electron desktop app as a native JS feature: keyword tracking, failure pattern scanning, context window capture, and report export.

## What Already Exists
- **Backend** (`app-server.js`): `FAILURE_PATTERNS` array (10 patterns), `scanLogInput()` function, `POST /api/analysis/scan-log` endpoint
- **Frontend** (`renderer.js`): `scanCurrentLog()`, `renderScanResult()`, `updateSummary()`, `captureSessionLog()`, "Export Log" button, the Analysis panel (a bottom dock, not a tab) with console tabs, `state.terminalText` accumulates all serial output
- **HTML** (`index.html`): Analysis panel with summary card + console tabs, header overflow menu with "Export Log" / "Export AI Prompt"

## What's Missing (from Python src)

| Python Feature | Desktop Equivalent Needed |
|---|---|
| `log_tracker.py` — keyword tracking with ring buffer & context windows | JS `LogMonitor` — track keywords against live terminal text with ring buffer |
| `failure_patterns.py` — offline pattern scanning | Already exists in `app-server.js`; needs better UI |
| `tracking_report.py` — markdown report generation | JS report formatter + file export |
| `observe.py` / `observe_config.py` — YAML-configured observation | YAML config loader (backend) + observe panel (frontend) |
| `logging_utils.py` — session logging with rotation | Already backing serial bridge; expose save-to-file in UI |

## Implementation Plan

### Phase 1: Log Monitor Sidebar Block (core tracking)

**Files: `index.html`, `renderer.js`, `styles.css`**

Add a new collapsible sidebar block **"Log Monitor"** between Quick Commands and History/Context:

```
┌─ Log Monitor ───────────────────────────┐
│ [+Add] [▶ Start] [⬇ Export]  [▾]        │
│ ┌──────────────────────────────────────┐ │
│ │ keyword input...           [✕ clear] │ │
│ └──────────────────────────────────────┘ │
│ Keywords:                               │
│  ● "ERROR"       (regex)    hits: 12   │
│  ● "timeout"     (plain)    hits: 3    │
│  ● "panic|oops"  (regex)    hits: 0    │
│ ─────────────────────────────────────  │
│ Stats: 15 total hits, 3,421 lines      │
│ Last: "ERROR: modem..." @ L3,201       │
└─────────────────────────────────────────┘
```

**State additions** (`state` object):
```js
logMonitor: {
  enabled: false,
  keywords: [],          // { id, text, isRegex, caseSensitive, hits, lastMatch }
  ringBuffer: [],        // deque of recent lines (window size)
  contextWindow: 3,      // ±N lines around matches
  matches: [],           // { keywordId, line, lineNumber, contextBefore[], contextAfter[], timestamp }
  maxMatches: 1000,
  totalLines: 0,
}
```

**Core logic** (`renderer.js`):
- `logMonitorAddKeyword(text, isRegex)` — add a tracking keyword
- `logMonitorRemoveKeyword(id)` — remove keyword
- `logMonitorFeedLine(line)` — called from `appendTerminal()` path; checks all keywords, captures context from ring buffer
- `logMonitorStart()` / `logMonitorStop()` — toggle monitoring
- `logMonitorRender()` — update the sidebar block UI
- `logMonitorExport()` — generate markdown report and save via `window.probexDesktop.showSaveDialog()`

**Hook point**: Call `logMonitorFeedLine(line)` from within `setTerminal()` or at the point where new lines are appended. Since the terminal text is accumulated as a single string, we need to detect new lines. The easiest hook: after `appendTerminal(decoded, false)` in `handleSocketMessage()` for `serial.data`, feed the decoded text line-by-line to the monitor.

### Phase 2: Enhanced Analysis Panel

**Files: `index.html`, `renderer.js`, `styles.css`**

Add two new console tabs to the Analysis dock: **"Monitor"** and **"Scan Results"**

Current tabs: Output | Device | AI Trace  
New tabs: Output | Device | AI Trace | **Monitor** | **Scan**

- **"Monitor" tab**: Shows the live match timeline — a scrollable table of all keyword matches with line numbers, keyword name, matched line text, and timestamp. Clicking a match scrolls the Output console to that line.
- **"Scan" tab**: Structured display of `scanCurrentLog()` results — cards grouped by severity (Critical/High/Medium), each showing the failure name, hint, and matched line with context.

The existing terminal secondary view (`analysis-console`) continues to serve Output/Device/AI Trace. The new tabs render into a different container (`analysis-detail`) below the console.

### Phase 3: Observe Config Support

**Files: `app-server.js`, `renderer.js`, `index.html`**

Add ability to load a YAML observe config file and run observation rules against the terminal buffer:

- **Backend**: `POST /api/observe/parse-config` — accepts YAML text (or file path), parses it using the Python CLI (`probex observe --dry-run`), returns structured watch items and assertions
- **Backend**: `POST /api/observe/run` — runs observe engine against provided log text, returns `ObserveReport` as JSON
- **Frontend**: "Load Observe Config" button in Log Monitor sidebar, file picker dialog, render parsed rules as keyword entries, show assertion results

### Phase 4: Export & Polish

- Markdown report export with save dialog
- Keyboard shortcuts: `Ctrl+Shift+M` → toggle monitor, `Ctrl+Shift+S` → scan log
- Persist monitor keywords to profile (so they survive app restart)
- Color-coded match highlighting in the terminal (reuse existing highlight engine)

## Changes by File

### `index.html`
1. Add **Log Monitor sidebar block** (`#sidebar-log-monitor`) after `#sidebar-quick`, before `#sidebar-context`
2. Add **Monitor** and **Scan** console tabs in the Analysis panel
3. Add **analysis-detail** container for structured results rendering
4. Add hidden file input for observe YAML loading

### `renderer.js`
1. **New state**: `logMonitor` object (see above)
2. **New functions** (~400 lines):
   - `logMonitorAddKeyword()`, `logMonitorRemoveKeyword()`, `logMonitorToggleRegex()`
   - `logMonitorStart()`, `logMonitorStop()`, `logMonitorReset()`
   - `logMonitorFeedLine(line)` — ring buffer push + keyword matching
   - `logMonitorFeedRaw(text)` — split raw text into lines and feed
   - `logMonitorRender()`, `logMonitorRenderKeywords()`, `logMonitorRenderStats()`
   - `logMonitorExport()` — markdown generation + save dialog
   - `renderMonitorTab()` — match timeline for Analysis panel
   - `renderScanTab()` — structured scan results
   - `loadObserveConfig()` — file picker + parse
3. **Hook into data flow**: Modify `handleSocketMessage()` serial.data handler to call `logMonitorFeedRaw(decoded)` when monitor is enabled
4. **Hook into UI**: Event listeners for the new sidebar block buttons
5. **Profile persistence**: Save/load `logMonitor.keywords` in profile
6. **Command palette entries**: "Toggle Log Monitor", "Scan Log for Failures", "Export Monitor Report"

### `app-server.js`
1. **New endpoint**: `POST /api/observe/parse-config` — accepts YAML text, runs Python CLI dry-run, returns parsed config
2. **New endpoint**: `POST /api/observe/run` — runs observe engine against log text
3. **New endpoint**: `POST /api/log/save` — saves text to a user-chosen file path (for export)

### `styles.css`
1. Log Monitor sidebar block styles (reuse existing `.sidebar-block` patterns)
2. Keyword chip/tag styles
3. Monitor match timeline table styles
4. Scan result card styles (severity-colored)
5. Monitor toggle indicator

## Estimated Line Count

| File | Additions |
|------|-----------|
| `index.html` | ~80 lines |
| `renderer.js` | ~450 lines |
| `app-server.js` | ~80 lines |
| `styles.css` | ~150 lines |
| **Total** | ~760 lines |

## Key Design Decisions

1. **Frontend-first keyword tracking**: Since all terminal text is already in `state.terminalText` and streams via WebSocket, keyword matching happens entirely in the renderer. This avoids backend round-trips and keeps it real-time.

2. **Ring buffer in JS**: A simple array-as-deque (`push` + `shift`) with configurable window size (default: 2 × contextWindow + 1). Same algorithm as Python `log_tracker.py`.

3. **Markdown report in JS**: Template literal approach — generate the same report structure as `tracking_report.py` in pure JS, then save via Electron's save dialog.

4. **Reuse existing patterns**: The highlight engine already colors ERROR/FAIL patterns in the terminal. The log monitor provides the structured tracking layer on top.

5. **Observe YAML via Python CLI**: Parsing YAML in Node.js would require adding a dependency. Instead, send YAML text to the Python CLI (`probex observe --dry-run`) which already validates and parses observe configs, then return structured JSON.

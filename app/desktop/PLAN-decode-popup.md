# Plan: Desktop App Decode Popup

## Overview
Port the VS Code extension's hover-based numeral decode popup to the Electron desktop app, with UX improvements.

## Files to Modify
1. **`desktop-app/index.html`** — Popup HTML + toggle button
2. **`desktop-app/styles.css`** — Popup & toggle styles
3. **`desktop-app/renderer.js`** — Decoder logic, event handlers, state

---

## 1. HTML Changes ([index.html](desktop-app/index.html))

### 1a. Toggle Button
Add `#decode-toggle` button in `.header-toolbar` after the TXT/HEX mode group (line 174).

### 1b. Decode Popup
Add `#decode-popup` inside `.terminal-live-body` (after `#xterm-host`, line 210), positioned absolutely relative to the terminal grid:
```html
<div id="decode-popup" class="hidden">
  <div class="decode-popup-header">
    <span class="decode-popup-title">Decode</span>
    <span class="decode-popup-actions">
      <button id="decode-popup-pin" title="Pin popup">📌</button>
      <button id="decode-popup-close" title="Close">×</button>
    </span>
  </div>
  <div id="decode-popup-results"></div>
</div>
```

## 2. CSS Changes ([styles.css](desktop-app/styles.css))

### 2a. Toggle Active State
Add `#decode-toggle.active` to existing active button rule.

### 2b. Popup Styles (~60 lines)
Dark glassmorphism matching app theme:
- `position: absolute; z-index: 70;` inside relative `terminal-live-body`
- `background: linear-gradient(160deg, #171e26, #0f161d)`
- Border + glow shadow, border-radius 8px
- Header with accent border, monospace values
- Copy button per row (appears on hover)
- "Copied!" feedback animation
- Pin filled-icon state

## 3. JS Changes ([renderer.js](desktop-app/renderer.js))

### 3a. State
```js
decodeEnabled: false,
decodePopupMode: '',      // 'hover' | 'selection'
decodePopupPinned: false,
lastHoverToken: '',
```

### 3b. Decoder Functions (~200 lines ported)
- `toBinString(value, bitWidth)` — nibble-grouped binary
- `inferBitWidth(value)` — auto bit-width from magnitude
- `parseBigIntBase(text, base)` — BigInt parser for radix 2/10/16
- `formatNumeralInterpretation(label, value)` — single-value cross-base display
- `numeralDecode(text)` — main converter (single + multi-token)
- `timestampDecode(text)` — Unix timestamp → UTC/Local
- `decodeSelected(text)` — decoder chain
- `escapeHtmlSimple(str)`

### 3c. Popup Management
- `showDecodePopup(results, x, y, mode)`
- `hideDecodePopup()` — respects pin state
- `renderDecodeResults(results)` — HTML with copy buttons

### 3d. Token Extraction (hover)
- `getCellSize()`, `getFirstVisibleBufferRow()`
- `findNumeralTokenAtColumn(text, col)`
- `getNumeralTokenAtMouse(event)`

### 3e. Triggers
- `tryDecodeHover(event)` — debounced 150ms
- `tryDecodeSelection(event)`

### 3f. Event Wiring
- Toggle button → enable/disable
- `mousemove` on xtermHost → debounced hover decode
- `mouseup` on xtermHost → selection decode
- `mouseleave` on xtermHost → dismiss (unless pinned)
- Escape key → dismiss (unless pinned)
- Close / Pin button handlers
- Copy button → clipboard + "Copied!" toast

## 4. Improvements Over VS Code Extension

| Feature | Extension | Desktop |
|---------|-----------|---------|
| Copy per row | ❌ | ✅ with feedback animation |
| Pin mode | ❌ | ✅ keep popup visible |
| Debounced hover | ❌ | ✅ 150ms reduces flicker |
| Visual style | Basic | Glassmorphism matching app |
| Signed int display | ❌ | ✅ int8/int16/int32 interpretations |

## 5. Implementation Order
1. HTML: toggle button + popup div
2. CSS: popup styles, toggle active, copy animation
3. JS: state + DOM refs
4. JS: utility functions
5. JS: numeralDecode + timestampDecode + decodeSelected
6. JS: popup management
7. JS: token extraction + triggers
8. JS: event listeners
9. Test on linux-app branch

# Standalone App Migration Plan (Linux First)

## Goal

Make `probeX` runnable and distributable as a standalone desktop app without depending on VS Code runtime or extension APIs.

## Constraints

- Keep existing Python CLI (`src/`) as the execution backend.
- Keep VS Code extension as optional integration layer only.
- Prioritize Linux workflow first, then Windows/macOS packaging alignment.

## Architecture Direction

- **Desktop shell:** Electron (`app/desktop/`)
- **Local API bridge:** `app/desktop/app-server.js`
- **Core execution:** `probex` CLI / bundled binary
- **Optional integrations:** external tools can push context via local HTTP API

## Phased Plan

### Phase 1 — Decouple naming & contracts (Completed)

- [x] Replace VS Code-specific context semantics in desktop API capabilities.
- [x] Add generic context import endpoint: `POST /api/context/import`.
- [x] Keep backward compatibility with legacy `/api/context/:kind` routes.
- [x] Replace VS Code wording in desktop UI copy.
- [x] Add tests covering new context endpoint + compatibility route.

### Phase 2 — Linux runtime & packaging baseline (Completed)

- [x] Add `start:linux` adaptive startup (GUI => desktop, headless => API mode).
- [x] Add `dist:linux` build script in `app/desktop/package.json`.
- [x] Add `package:linux` full packaging script (build CLI + AppImage).
- [x] Add `electron-builder` Linux AppImage target.
- [x] Update desktop README with Linux startup and packaging instructions.

### Phase 3 — Feature parity with extension workflows (Next)

- [ ] Add drag/drop context import (file, snippet, diagnostics) in desktop UI.
- [ ] Replace `<pre>` terminal viewport with xterm.js for full ANSI/TUI behavior.
- [ ] Add local “Export to AI” panel independent of editor plugins.

### Phase 4 — Distribution hardening (Next)

- [ ] Add Linux DEB/RPM targets.
- [ ] Add CI packaging matrix (linux/windows/mac).
- [ ] Add smoke tests for packaged binaries.

## Definition of Done

1. Linux users can run desktop or API mode with `npm run start:linux`.
2. Linux users can produce a portable artifact (`AppImage`) from `app/desktop`.
3. Context import and AI prompt build are available through desktop local API.
4. Core desktop flows are covered by automated tests.

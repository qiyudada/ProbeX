# probeX architecture

```text
┌──────────────────────────────────────────────────────────────┐
│ Tauri WebView — app/desktop-tauri/src                        │
│ index.html · renderer.js · styles · xterm.js (unchanged UI)  │
│ probex-bridge.js: window.probexDesktop, fetch/WS → IPC       │
└───────────────┬──────────────────────────────────────────────┘
                │ api_request (+ Channel: head, raw body chunks, end)
                │ events_subscribe (+ Channel: JSON events, binary data frames)
                │ desktop_* (dialogs, clipboard, drag-out, window)
┌───────────────▼──────────────────────────────────────────────┐
│ probex-api — one axum Router: /api/* and /ws                 │◄── 127.0.0.1 HTTP/WS
│ auth gate (master token / scoped attach token), SSE, errors  │    (VS Code, MCP routed
└───────────────┬──────────────────────────────────────────────┘     mode, scripts)
┌───────────────▼──────────────────────────────────────────────┐
│ probex-runtime — ProbeXService                               │◄── probex-mcp (stdio)
│ sessions · FIFO write lock · event bus (sequenced data)      │◄── probex-cli
│ lossless capture queue · approvals · attachments · agents    │
└──────┬─────────────────┬──────────────────┬──────────────────┘
   probex-device    probex-storage    probex-analysis / probex-iperf
   serial, USB,     paths, profile,   purity, patterns, context,
   SSH/SFTP/FTP,    recents, token,   SMS, observe, tracker,
   Telnet, RDP,     captures, audit   knowledge base, iperf
   transfers
                └──── probex-domain (errors, models, events) ────┘
```

## Why the UI talks IPC, not HTTP

The workbench was written against an HTTP + WebSocket API. Instead of rewriting
20k lines of renderer code, the bridge intercepts `fetch(apiBaseUrl + '/api/…')`
and `new WebSocket(wsUrl)` and carries them over Tauri IPC into the *same* axum
router the loopback server uses (`tower::ServiceExt::oneshot`). Consequences:

- One implementation of every route; the UI, external callers and tests exercise
  identical code.
- Streaming responses (SSE for file sends, transfers, iperf, AI answers, model
  pulls) stream over a Channel; aborting the request drops the body, which
  cancels the producer exactly like a closed socket.
- The UI keeps working even if the loopback port cannot be bound; only external
  callers lose access.

## Byte path for a serial session

```text
serial reader thread ──► Session::ingest
                          ├─► capture queue ─► writer thread ─► raw.bin / lines.jsonl / meta.json  (lossless)
                          ├─► bounded in-memory tail (8 MiB) for agents and quick saves
                          ├─► collectors (agent exec/capture windows)
                          ├─► live failure detector ─► failure.detected
                          └─► event bus: Data{session, sequence, bytes}  (lossy under pressure)
                                 └─► IPC: [1][u64 seq][u16 len][session id][bytes]
                                        └─► bridge reports sequence gaps ─► "显示不完整"
```

Writes from every actor go through `Session::write`, which takes the session's
FIFO `tokio::sync::Mutex`. Scripts, file sends and protocol transfers hold it for
their whole duration, so nothing interleaves with their frames.

## Authorization

| Caller | Token | Reach |
|---|---|---|
| Workbench (IPC) | master (injected by the shell) | everything |
| Local scripts / VS Code | master, from `<data>/api-token` (0600) | everything |
| External agent | `atk_…` attach token, TTL 5 min–24 h | `agent-exec` (write mode only), `agent-capture`, `agent-session` of its sessions |
| Anyone | none | `GET /api/health` (minimal payload) |

Dangerous commands (flash, reboot, destructive filesystem operations) are
classified in the core and held for a human decision; a timeout denies.
Detaching, expiry, session close and shutdown revoke tokens, release pending
approvals and delete the attach config file.

## Compatibility rules

- Route paths, methods, request bodies and response JSON follow
  `app-server.js`; error bodies are `{ "error": { code, message, details } }`.
  Where a module reports a legacy route-specific code it is carried in
  `details.code`/`details.legacyCode` and rendered as the wire code.
- Data formats on disk (profile, recents, capture bundles) are byte-compatible
  with the Python/Electron build; golden tests compare against output produced by
  the original code.

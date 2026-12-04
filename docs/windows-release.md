# Windows release runbook

Target: one signed `probeX.exe` (x64) plus `SHA256SUMS`. No Python, Node.js,
Electron, VC++ redistributable or administrator rights are needed on the target.

## Build machine

- Windows 10/11 x64, Visual Studio 2022 Build Tools ("Desktop development with C++").
- Rust stable (`rustup default stable-x86_64-pc-windows-msvc`).
- Node.js LTS (build time only, for the Tauri CLI).
- Windows SDK `signtool.exe` and the code-signing certificate.

Build from a local NTFS path, not a network share: Cargo and the WebView2 loader
do not cope well with SMB-mapped drives.

## Build, sign, hash

```powershell
cd C:\Dev\probex
# Optional signing: certificate thumbprint in the current user's store
$env:PROBEX_SIGN_THUMBPRINT = '<thumbprint>'
powershell -ExecutionPolicy Bypass -File scripts\build-windows.ps1
```

The script runs `tauri build --no-bundle` (static CRT), signs the executable
with SHA-256 and an RFC 3161 timestamp when a thumbprint is set, verifies the
signature, and writes `dist\windows\probeX.exe` and `dist\windows\SHA256SUMS`.
Pass `-Installer` to also build the NSIS installer.

Build on Windows with the MSVC toolchain for releases: Tauri then links the
WebView2 loader statically and the exe imports only system DLLs. A Linux
cross-build (`x86_64-pc-windows-gnu`) is useful for CI checks but links
`WebView2Loader.dll` dynamically, which would have to ship next to the exe.

## WebView2

probeX uses the system Evergreen WebView2 runtime (present on current Windows 10
and 11). If a machine lacks it, the window cannot open: install the Evergreen
runtime from Microsoft, or build the installer (`-Installer`), which bootstraps
it. A fixed-version runtime is possible but makes the release a folder rather
than a single file.

## Portable mode

Create an empty `probeX.portable` next to `probeX.exe` on a writable location
(USB stick, project folder). All user data, workspace and output then live in
`<exe dir>\data`; nothing is written to the profile or registry.

## Acceptance on a clean VM

1. Copy `probeX.exe` (and `SHA256SUMS`), verify: `Get-FileHash probeX.exe`.
2. Double-click; the workbench opens without an install step or UAC prompt.
3. Task Manager → Details: only `probeX.exe` and `msedgewebview2.exe` children;
   no `python.exe`, `node.exe` or Electron.
4. Connect a multi-interface module: Serial ports and USB tree show AT/debug/diag
   roles; unknown interfaces show "unknown" with their basis.
5. Open the debug UART; capture for 30 minutes; send text, HEX and a script.
6. Disconnect; `output\captures\<id>\meta.json` has a `raw_sha256` that matches
   `Get-FileHash raw.bin -Algorithm SHA256`.
7. Assistant → MCP → Attach (write); run the printed `claude --mcp-config …`
   command; approve one dangerous command and deny one; detach; confirm the token
   is rejected afterwards and `<data>\audit\audit.jsonl` lists the agent writes.
8. Close the window; no `probeX.exe` remains and the COM port reopens in another tool.

## Troubleshooting

| Symptom | Cause / fix |
|---|---|
| "Windows protected your PC" / AppLocker block | Unsigned or unknown publisher: sign the exe, or have IT allow-list the publisher or hash. probeX does not try to bypass policy. |
| Window opens blank | WebView2 missing or broken: repair/install the Evergreen runtime. |
| `Failed to open serial port COMx: access denied` | Another program holds the port (vendor tool, another probeX, a serial monitor). |
| Port list shows no module names | SetupAPI found the COM port but no USB parent (e.g. virtual or Bluetooth COM). Roles stay "unknown" by design. |
| External agent cannot reach the app | It must use the generated config; the local API only listens on 127.0.0.1 and checks the token. |
| Logs for support | `%LOCALAPPDATA%\probeX\audit\audit.jsonl`, `output\captures\…`; run with `PROBEX_LOG=debug` from a console for core diagnostics. |

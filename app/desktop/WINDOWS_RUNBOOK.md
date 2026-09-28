# Windows Runbook

## Why Samba Mapped Drives Are Risky

Running Electron from a Samba mapped drive such as `Z:\...` is fragile because
the files live on Linux while `npm` and Electron are executed by Windows.

The source files can be shared this way, but `node_modules` should not be shared
between Windows and Linux. Electron installs a platform-specific runtime:

- Windows expects `node_modules\electron\dist\electron.exe`
- Linux expects `node_modules/electron/dist/electron`

If both systems touch the same `node_modules`, Electron can end up missing the
runtime for the OS that is trying to start it.

## Recommended Windows Workflow

Use a Windows-local path for the repo runtime, for example:

```powershell
mkdir C:\Dev\probex
robocopy Z:\Sdk\Saikia-Project\probex C:\Dev\probex /MIR /XD node_modules .venv build app\desktop\release app\desktop\build
cd C:\Dev\probex\app\desktop
npm install --ignore-scripts=false --registry=https://registry.npmjs.org
npm start
```

For running and packaging the desktop app, keep a full Windows-local copy of
the repo. The desktop app still needs the shared Python source while building
the bundled CLI.

## Build Portable EXE

Run the full first-version packaging flow on Windows x64:

```powershell
cd C:\Dev\probex\app\desktop
npm run package:win
```

The generated portable executable is:

```powershell
.\release\probeX-Desktop-0.1.0-x64.exe
```

This command builds a bundled `probex.exe` with PyInstaller first, then
packages Electron with that CLI under:

```text
resources\bin\win32-x64\probex.exe
```

Use this faster rebuild if Python dependencies are already installed:

```powershell
powershell -ExecutionPolicy Bypass -File .\scripts\package-win.ps1 -SkipInstall
```

If you only need to refresh the bundled CLI:

```powershell
npm run build:cli
```

## Repair Existing Install

If you still want to run from the mapped drive, repair Electron from Windows:

```powershell
cd Z:\Sdk\Saikia-Project\probex\app\desktop
npm config set ignore-scripts false
npm run fix:electron
npm start
```

If Electron still cannot find `electron.exe`, remove the shared dependency
folder and reinstall on Windows:

```powershell
Remove-Item -Recurse -Force node_modules
npm install --ignore-scripts=false --registry=https://registry.npmjs.org
npm rebuild electron --ignore-scripts=false
npm start
```

If the install finishes very quickly but `electron.exe` is still missing,
Electron's binary download was likely skipped. Run:

```powershell
Remove-Item Env:ELECTRON_SKIP_BINARY_DOWNLOAD -ErrorAction SilentlyContinue
npm config set ignore-scripts false
npm run fix:electron
npm start
```

For deeper diagnostics:

```powershell
npm config get registry
npm config get ignore-scripts
npm config get electron_mirror
npm config get electron_custom_dir
Test-Path .\node_modules\electron\path.txt
Test-Path .\node_modules\electron\dist\electron.exe
node .\node_modules\electron\install.js
```

## API-only Linux Mode

On an SSH-only Linux server, Electron cannot open a window. Use:

```bash
cd app/desktop
npm run api
```

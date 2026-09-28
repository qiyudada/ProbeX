@echo off
:: Show or update the probeX version.
::
:: Windows wrapper around app\desktop\scripts\bump-version.mjs, which owns the
:: logic. app\desktop\package.json is the single source of truth; the Python side
:: (src\__init__.py, read by pyproject.toml) is synced from it.
::
:: Usage:
::   bump-version.cmd              :: show the current version and the options
::   bump-version.cmd patch        :: 0.1.7 -> 0.1.8
::   bump-version.cmd minor        :: 0.1.7 -> 0.2.0
::   bump-version.cmd major        :: 0.1.7 -> 1.0.0
::   bump-version.cmd 1.0.0-rc.1   :: set an exact version
::   bump-version.cmd --check      :: report drift, write nothing (good for CI)
setlocal
set "SCRIPT_DIR=%~dp0"
for %%I in ("%SCRIPT_DIR%..\..") do set "BUMP_MJS=%%~fI\app\desktop\scripts\bump-version.mjs"

if not exist "%BUMP_MJS%" (
    echo ERROR: Cannot find version script: %BUMP_MJS% 1>&2
    exit /b 1
)

where node >nul 2>nul
if errorlevel 1 (
    echo ERROR: node is not installed or not on PATH. 1>&2
    exit /b 1
)

node "%BUMP_MJS%" %*
exit /b %errorlevel%

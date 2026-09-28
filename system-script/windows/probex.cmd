@echo off
:: Cross-platform shim for probex.
:: Tries .venv\Scripts\python.exe first, then falls back to python on PATH.
:: Usage: probex.cmd [args...]
setlocal
set "SCRIPT_DIR=%~dp0"
for %%I in ("%SCRIPT_DIR%..\..") do set "PROJECT_ROOT=%%~fI"
set "VENV_PYTHON=%PROJECT_ROOT%\.venv\Scripts\python.exe"
set "PYTHONPATH=%PROJECT_ROOT%;%PYTHONPATH%"
set "PYTHONUTF8=1"
set "PYTHONIOENCODING=utf-8"
cd /d "%PROJECT_ROOT%"
if exist "%VENV_PYTHON%" (
    "%VENV_PYTHON%" -m src.cli %*
) else (
    python -m src.cli %*
)
endlocal

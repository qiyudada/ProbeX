#!/usr/bin/env bash
# Build, package, install, and verify the local probeX VS Code extension.
# Linux/macOS wrapper around app/vscode-extension/scripts/update-plugin.mjs.
#
# Usage:
#   ./update-plugin.sh                 # bump patch, full flow
#   ./update-plugin.sh --no-bump       # keep current version
#   ./update-plugin.sh --no-install    # build/package only, skip VS Code install (recommended for remote SSH)
#   ./update-plugin.sh --no-bump --install-deps --skip-check
#   ./update-plugin.sh --code-cli /usr/bin/code
#
#   # Linux build → download VSIX → install on Windows (recommended):
#   ./update-plugin.sh --no-install --skip-cli-bin
#
# Flags: --skip-check --install-deps --bump-patch --no-bump --keep-old-packages
#        --no-install --code-cli <path> --skip-cli-bin

set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "$0")" && pwd)"
UPDATE_MJS="${SCRIPT_DIR}/../../app/vscode-extension/scripts/update-plugin.mjs"

if [[ ! -f "$UPDATE_MJS" ]]; then
  echo "ERROR: Cannot find update script: ${UPDATE_MJS}" >&2
  exit 1
fi

if ! command -v node &>/dev/null; then
  echo "ERROR: node is not installed or not on PATH." >&2
  exit 1
fi

exec node "$UPDATE_MJS" "$@"

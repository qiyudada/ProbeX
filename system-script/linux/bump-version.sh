#!/usr/bin/env bash
# Show or update the probeX version.
#
# Linux/macOS wrapper around app/desktop/scripts/bump-version.mjs, which owns the
# logic. app/desktop/package.json is the single source of truth; the Python side
# (src/__init__.py, read by pyproject.toml) is synced from it.
#
# Usage:
#   ./bump-version.sh              # show the current version and the options
#   ./bump-version.sh patch        # 0.1.7 -> 0.1.8
#   ./bump-version.sh minor        # 0.1.7 -> 0.2.0
#   ./bump-version.sh major        # 0.1.7 -> 1.0.0
#   ./bump-version.sh 1.0.0-rc.1   # set an exact version
#   ./bump-version.sh --check      # report drift, write nothing (good for CI)

set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "$0")" && pwd)"
BUMP_MJS="${SCRIPT_DIR}/../../app/desktop/scripts/bump-version.mjs"

if [[ ! -f "$BUMP_MJS" ]]; then
  echo "ERROR: Cannot find version script: ${BUMP_MJS}" >&2
  exit 1
fi

if ! command -v node &>/dev/null; then
  echo "ERROR: node is not installed or not on PATH." >&2
  exit 1
fi

exec node "$BUMP_MJS" "$@"

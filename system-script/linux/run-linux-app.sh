#!/usr/bin/env bash
set -euo pipefail

REPO_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
APP_DIR="$REPO_ROOT/app/desktop"

if [[ ! -d "$APP_DIR" ]]; then
  echo "ERROR: app/desktop directory not found: $APP_DIR" >&2
  exit 1
fi

cd "$APP_DIR"

if [[ ! -d node_modules ]]; then
  echo "[probex] node_modules not found, running npm install..."
  npm install
fi

echo "[probex] starting Linux app (GUI if available, API fallback otherwise)..."
npm run start:linux

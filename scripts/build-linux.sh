#!/usr/bin/env bash
# Build the Linux release (portable binary + deb/AppImage) and SHA256SUMS.
set -euo pipefail
root="$(cd "$(dirname "$0")/.." && pwd)"
dist="$root/dist/linux"
cd "$root/app/desktop-tauri"
[ -d node_modules ] || npm ci --no-audit --no-fund
npx tauri build --bundles deb,appimage
mkdir -p "$dist"
cp "$root/target/release/probeX" "$dist/"
cp "$root"/target/release/bundle/deb/*.deb "$root"/target/release/bundle/appimage/*.AppImage "$dist/" 2>/dev/null || true
(cd "$dist" && sha256sum -- * | grep -v SHA256SUMS > SHA256SUMS)
echo "Release artifacts in $dist"
cat "$dist/SHA256SUMS"

#!/usr/bin/env bash
# Install probeX as a desktop application, so it launches from the app grid like
# any other program instead of `./system-script/linux/run-linux-app.sh`.
#
# Two install modes:
#
#   ./install-linux-app.sh            per-user install under ~/.local
#                                     Shows up in the app grid, `probex` lands on
#                                     PATH. No sudo, works on any distribution, and
#                                     re-running upgrades in place.
#
#   ./install-linux-app.sh --system   build a .deb and hand it to apt
#                                     System-wide under /opt, tracked by the package
#                                     manager. Needs sudo.
#
# Flags: --no-build (reuse the last packaging output), --uninstall, -h/--help.
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_ROOT="$(cd "$SCRIPT_DIR/../.." && pwd)"
APP_DIR="$REPO_ROOT/app/desktop"

# The per-user mode mirrors the XDG layout, so any PREFIX below $HOME works. The
# desktop entry and the icon are looked up through the XDG data dirs, which is what
# puts the app in the grid.
PREFIX="${PROBEX_PREFIX:-$HOME/.local}"
APP_DEST="$PREFIX/opt/probex"
BIN_LINK="$PREFIX/bin/probex"
DESKTOP_DIR="$PREFIX/share/applications"
DESKTOP_FILE="$DESKTOP_DIR/probex.desktop"
ICON_FILE="$PREFIX/share/icons/hicolor/128x128/apps/probex.png"

UNPACKED="$APP_DIR/release/linux-unpacked"
# `linux.executableName` in app/desktop/package.json — the packaged binary, the
# desktop-entry file name and the icon name all have to agree on it.
EXECUTABLE="probex"
# Name= is what the app grid shows, so it stays the product's name rather than the
# package name. StartupWMClass has to match the WM_CLASS Electron actually sets, or the
# running window shows up as a second, iconless dock entry. Electron derives WM_CLASS
# from the package.json `name` (`probex`), while electron-builder's default for this
# field is `productName` (`probeX`) -- the two differ only in case, which is easy to
# miss and produces exactly that duplicate icon. Re-check with `xprop WM_CLASS` against
# a running window if either name changes; the same override lives in
# app/desktop/package.json under linux.desktop.
APP_NAME="probeX"
WM_CLASS="probex"
# What `apt-get remove` wants. electron-builder derives it from the package.json `name`,
# not from productName or executableName.
DEB_PACKAGE="probex"

MODE="user"
ACTION="install"
DO_BUILD=1

usage() {
  # Print the file header: everything from line 2 up to the first line that is not a
  # comment (dropped again by `$d`). Reading it back beats a hardcoded line range,
  # which would silently truncate the help as soon as the header changes.
  sed -n '2,/^[^#]/p' "${BASH_SOURCE[0]}" | sed '$d' | sed 's/^# \{0,1\}//'
  cat <<'EOF'

Options:
  --system      install system-wide from a .deb (needs sudo)
  --uninstall   remove a previous install
  --no-build    reuse the existing release/ output instead of packaging again
  -h, --help    show this message
EOF
}

parse_args() {
  for arg in "$@"; do
    case "$arg" in
      --system) MODE="system" ;;
      --uninstall) ACTION="uninstall" ;;
      --no-build) DO_BUILD=0 ;;
      -h|--help) usage; exit 0 ;;
      *) echo "ERROR: unknown argument: $arg" >&2; usage >&2; exit 1 ;;
    esac
  done
}

log() {
  echo "[probex] $*"
}

fail() {
  echo "ERROR: $*" >&2
  exit 1
}

# node-pty is a native module and needs C++20; node-gyp spells that `-std=gnu++20`,
# which only g++ 10+ understands. The default `g++` on older Ubuntu is 9.x, so pick a
# newer one when it exists. An explicitly exported CXX/CC always wins.
resolve_compiler() {
  if [[ -n "${CXX:-}" ]]; then
    return
  fi
  for candidate in g++-13 g++-12 g++-11 g++-10; do
    if command -v "$candidate" >/dev/null 2>&1; then
      export CXX="$candidate"
      export CC="${candidate/g++/gcc}"
      log "using $CXX for the native module build"
      return
    fi
  done
  if ! g++ -std=gnu++20 -x c++ -E /dev/null >/dev/null 2>&1; then
    fail "the default g++ is too old for C++20 (node-pty needs it) and no g++-10..13 was found.
       Install one with: sudo apt-get install g++-11"
  fi
}

# `build/bin` is an extraResource in app/desktop/package.json. The PyInstaller CLI that
# normally fills it is optional here: the app prefers the bundled Python source under
# `python/`, so an empty directory is enough to keep electron-builder happy.
ensure_build() {
  local target="$1"

  if [[ ! -d "$APP_DIR/node_modules" ]]; then
    log "node_modules missing, running npm install..."
    (cd "$APP_DIR" && npm install)
  fi

  log "syncing bundled Python source..."
  (cd "$APP_DIR" && npm run --silent build:python)

  mkdir -p "$APP_DIR/build/bin"
  resolve_compiler

  log "packaging ($target) — this takes a minute..."
  (cd "$APP_DIR" && ./node_modules/.bin/electron-builder --linux "$target" --x64)
}

refresh_caches() {
  # Refreshes the MIME cache. Deliberately not `gtk-update-icon-cache`: a user-local
  # hicolor tree is read directly by GTK and GNOME, and dropping an `icon-theme.cache`
  # there risks shadowing the system theme with a partial one for no benefit.
  if command -v update-desktop-database >/dev/null 2>&1; then
    update-desktop-database "$DESKTOP_DIR" >/dev/null 2>&1 || true
  fi
}

write_desktop_entry() {
  mkdir -p "$DESKTOP_DIR"
  cat > "$DESKTOP_FILE" <<EOF
[Desktop Entry]
Type=Application
Version=1.0
Name=$APP_NAME
GenericName=Serial Debug Console
Comment=AT commands, log capture and failure-pattern scanning over a serial port
Exec=$APP_DEST/$EXECUTABLE %U
Icon=$EXECUTABLE
Terminal=false
Categories=Development;
Keywords=serial;uart;at;console;debug;modem;probex;
StartupWMClass=$WM_CLASS
StartupNotify=true
EOF
}

install_user() {
  [[ -x "$UNPACKED/$EXECUTABLE" ]] || fail "packaging output missing: $UNPACKED/$EXECUTABLE
       Run without --no-build, or run ./system-script/linux/build-linux-app.sh first."

  log "installing to $APP_DEST"
  rm -rf "$APP_DEST"
  mkdir -p "$APP_DEST"
  cp -a "$UNPACKED/." "$APP_DEST/"

  mkdir -p "$(dirname "$BIN_LINK")"
  ln -sfn "$APP_DEST/$EXECUTABLE" "$BIN_LINK"

  mkdir -p "$(dirname "$ICON_FILE")"
  cp -f "$APP_DIR/assets/app-icon.png" "$ICON_FILE"

  write_desktop_entry
  refresh_caches

  if command -v desktop-file-validate >/dev/null 2>&1; then
    desktop-file-validate "$DESKTOP_FILE" || fail "generated desktop entry is invalid: $DESKTOP_FILE"
  fi

  local version
  version="$(node -e 'process.stdout.write(require(process.argv[1]).version)' \
    "$APP_DIR/package.json" 2>/dev/null || true)"
  log "installed $APP_NAME${version:+ $version}"
  log "launch it from the app grid, or run: $BIN_LINK"
  if [[ ":$PATH:" != *":$PREFIX/bin:"* ]]; then
    log "note: $PREFIX/bin is not on PATH — add it to use the \`$EXECUTABLE\` command."
  fi
  log "workspace data lives in $HOME/.probeX (see docs/development.md)."
}

uninstall_user() {
  log "removing $APP_DEST"
  rm -rf "$APP_DEST"
  rm -f "$BIN_LINK" "$DESKTOP_FILE" "$ICON_FILE"
  refresh_caches
  log "removed. Workspace data in $HOME/.probeX was left alone."
}

install_system() {
  # Newest first: an old .deb is often still lying around from a previous version.
  local deb=""
  local candidate
  for candidate in "$APP_DIR"/release/probeX-Desktop-*.deb; do
    [[ -e "$candidate" ]] || continue
    if [[ -z "$deb" || "$candidate" -nt "$deb" ]]; then
      deb="$candidate"
    fi
  done
  [[ -n "$deb" ]] || fail "no .deb found under $APP_DIR/release
       Run without --no-build, or run ./system-script/linux/build-linux-app.sh first."
  log "using $(basename "$deb")"

  log "installing $deb with apt (sudo required)..."
  # `apt install ./file.deb` rather than `dpkg -i`: apt pulls in the dependencies
  # (libgtk, libnss3, ...) that a bare dpkg would leave broken.
  sudo apt-get install -y "$deb"
  log "installed system-wide. Launch it from the app grid, or run: $EXECUTABLE"
}

uninstall_system() {
  log "removing the $DEB_PACKAGE package (sudo required)..."
  sudo apt-get remove -y "$DEB_PACKAGE"
}

main() {
  parse_args "$@"

  [[ -d "$APP_DIR" ]] || fail "app/desktop not found: $APP_DIR"

  if [[ "$MODE" == "system" ]]; then
    if [[ "$ACTION" == "uninstall" ]]; then
      uninstall_system
    else
      if [[ "$DO_BUILD" == "1" ]]; then
        ensure_build deb
      fi
      install_system
    fi
    return
  fi

  if [[ "$ACTION" == "uninstall" ]]; then
    uninstall_user
  else
    if [[ "$DO_BUILD" == "1" ]]; then
      ensure_build dir
    fi
    install_user
  fi
}

main "$@"

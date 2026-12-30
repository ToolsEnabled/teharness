#!/bin/sh
# TEHarness standalone installer for macOS (Apple Silicon & Intel) and Linux (x86-64).
# Downloads the pinned standalone bundle (includes Node 24.22.1 + TESolo + Agent Launcher),
# verifies SHA-256 against SHA256SUMS.txt, provisions a SHA-256-verified private Python 3.14
# runtime only if the host lacks a suitable non-stub Python 3.10+, and installs into ~/.local
# without sudo or pre-installed Node.js.
set -eu

VERSION="${TEHARNESS_VERSION:-0.4.2}"
BASE_URL="${TEHARNESS_DOWNLOAD_BASE:-https://toolsenabled.ai/download/teharness/${VERSION}}"
PREFIX="${TEHARNESS_PREFIX:-$HOME/.local}"
NO_MODIFY_PATH="${TEHARNESS_NO_MODIFY_PATH:-0}"
SKIP_PYTHON_BOOTSTRAP="${TEHARNESS_SKIP_PYTHON_BOOTSTRAP:-0}"

# Pinned private Python fallback (from astral-sh/python-build-standalone), used only when the
# machine has no non-stub Python 3.10+ with required stdlib modules (e.g. clean macOS without CLT).
PYTHON_VERSION="3.14.11"
PYTHON_RELEASE="20261215"
PYTHON_BASE_URL="${TEHARNESS_PYTHON_URL:-https://github.com/astral-sh/python-build-standalone/releases/download}"

while [ $# -gt 0 ]; do
  case "$1" in
    --prefix)
      PREFIX="${2:?--prefix requires a path}"
      shift 2
      ;;
    --version)
      VERSION="${2:?--version requires a value}"
      BASE_URL="${TEHARNESS_DOWNLOAD_BASE:-https://toolsenabled.ai/download/teharness/${VERSION}}"
      shift 2
      ;;
    --no-modify-path)
      NO_MODIFY_PATH="1"
      shift 1
      ;;
    --skip-python-bootstrap)
      SKIP_PYTHON_BOOTSTRAP="1"
      shift 1
      ;;
    -h|--help)
      echo "Usage: install.sh [--prefix DIR] [--version VER] [--no-modify-path] [--skip-python-bootstrap]"
      exit 0
      ;;
    *)
      echo "Unknown option: $1" >&2
      exit 2
      ;;
  esac
done

OS=$(uname -s)
ARCH=$(uname -m)

case "$OS" in
  Darwin)
    # Detect Apple Silicon even when invoked inside a Rosetta 2 shell.
    if [ "$ARCH" = "x86_64" ] && [ "$(sysctl -n sysctl.proc_translated 2>/dev/null || echo 0)" = "1" ]; then
      ARCH="arm64"
    fi
    case "$ARCH" in
      arm64|aarch64) TARGET="macos-arm64"; PY_KIND="aarch64-apple-darwin" ;;
      x86_64)        TARGET="macos-x64";   PY_KIND="x86_64-apple-darwin" ;;
      *)
        echo "Unsupported macOS architecture: $ARCH. Try: npm install -g @toolsenabled/teharness" >&2
        exit 1
        ;;
    esac
    ;;
  Linux)
    case "$ARCH" in
      x86_64|amd64)
        TARGET="linux-x64"
        if [ ! -e "/lib64/ld-linux-x86-64.so.2" ] && [ -e "/lib/ld-musl-x86_64.so.1" ]; then
          PY_KIND="x86_64-unknown-linux-musl"
        else
          PY_KIND="x86_64-unknown-linux-gnu"
        fi
        ;;
      *)
        echo "No standalone binary for Linux $ARCH yet. Install via npm (Node 22.19+): npm install -g @toolsenabled/teharness" >&2
        exit 1
        ;;
    esac
    ;;
  *)
    echo "Unsupported OS: $OS. On Windows, download TEHarness-${VERSION}-windows-x64.zip from https://toolsenabled.ai/download/" >&2
    exit 1
    ;;
esac

ARCHIVE="TEHarness-${VERSION}-${TARGET}.tar.gz"
STEM="TEHarness-${VERSION}-${TARGET}"
BASE_URL="${BASE_URL%/}"
PYTHON_BASE_URL="${PYTHON_BASE_URL%/}"

curl_proto_for() {
  case "$1" in
    *@*) printf '' ;;
    https://*) printf '=https' ;;
    http://127.0.0.1|http://127.0.0.1:[0-9]*|http://127.0.0.1/*) printf '=http' ;;
    http://localhost|http://localhost:[0-9]*|http://localhost/*) printf '=http' ;;
    http://\[::1\]|http://\[::1\]:[0-9]*|http://\[::1\]/*) printf '=http' ;;
    *) printf '' ;;
  esac
}

# HTTPS only. Plain HTTP is accepted solely for a loopback test server (the native qualification serves the bundle
# on 127.0.0.1); redirects may only go to HTTPS, so a download can never be downgraded on the way.
CURL_PROTO=$(curl_proto_for "$BASE_URL")
if [ -z "$CURL_PROTO" ]; then
  echo "Refusing to download from ${BASE_URL}: an https:// URL is required (plain http only for a loopback test server)." >&2
  exit 1
fi

if ! command -v curl >/dev/null 2>&1; then
  echo "curl is required to download TEHarness." >&2
  exit 1
fi

sha256_of() {
  if command -v shasum >/dev/null 2>&1; then
    shasum -a 256 "$1" | awk '{print $1}'
  elif command -v sha256sum >/dev/null 2>&1; then
    sha256sum "$1" | awk '{print $1}'
  else
    echo "Neither shasum nor sha256sum was found; cannot verify download integrity." >&2
    exit 1
  fi
}

python_sha256_for() {
  case "$1" in
    aarch64-apple-darwin)       echo "31560ea435133f1f81691492e56a84471e618ce242a835eb87e24c79c57c993c" ;;
    x86_64-apple-darwin)        echo "9e108fdb39f20ebcd1e618c3ece8d34e9b98731429e5f81729c867e94604b191" ;;
    x86_64-unknown-linux-gnu)   echo "af8720bd1e0d71d84f3da6cbf0d8ac93fc1bc381e868f173c880a3f134bd0b19" ;;
    aarch64-unknown-linux-gnu)  echo "0d5e1d3b73331d78d11d2d8653f20fb6efb1ac2fac62845cd7fdd87dc2da2758" ;;
    x86_64-unknown-linux-musl)  echo "9e78ba6b59e5d13fc9055d96908a6c15611e414d89ef9513debc6e5e7159f8f4" ;;
    aarch64-unknown-linux-musl) echo "a9c3edce9dbf8ebebabec2f3c4cae02953f2f4d85bb6d9ae1962bf614720a56e" ;;
    *) echo "" ;;
  esac
}

suitable_python() {
  [ -x "$1" ] || return 1
  "$1" -ISB -c '
import sys
if sys.version_info < (3, 10):
    sys.exit(1)
import asyncio, dataclasses, fcntl, hashlib, http.client, json, pathlib, pwd, sqlite3, ssl, subprocess, tarfile, tempfile, termios, threading, tty, urllib.request, zipfile
' >/dev/null 2>&1 </dev/null
}

ensure_python_runtime() {
  dest_dir="$1"
  py_store="$PREFIX/lib/teharness-python"
  py_home="$py_store/cpython-${PYTHON_VERSION}-${PYTHON_RELEASE}-${PY_KIND}"

  if [ -n "${TEHARNESS_PYTHON:-}" ] && suitable_python "$TEHARNESS_PYTHON"; then
    return 0
  fi
  if suitable_python "$py_home/bin/python3"; then
    ln -sfn "$py_home" "$dest_dir/runtime/python"
    return 0
  fi

  for name in /opt/homebrew/bin/python3 /usr/local/bin/python3 python3 python3.14 python3.13 python3.12 python3.11 python3.10; do
    found=$(command -v "$name" 2>/dev/null) || continue
    # On macOS, /usr/bin/python3 can be an Xcode Command Line Tools stub that pops a GUI prompt.
    [ "${OS}:${found}" != "Darwin:/usr/bin/python3" ] || continue
    if suitable_python "$found"; then
      return 0
    fi
  done

  if [ "$SKIP_PYTHON_BOOTSTRAP" = "1" ] || [ "$SKIP_PYTHON_BOOTSTRAP" = "true" ]; then
    return 0
  fi

  py_expected=$(python_sha256_for "$PY_KIND")
  py_proto=$(curl_proto_for "$PYTHON_BASE_URL")
  if [ -z "$py_expected" ] || [ -z "$py_proto" ]; then
    echo "Warning: No suitable Python 3.10+ found; install Python 3.10+ to use TESolo and Agent Launcher." >&2
    return 0
  fi

  py_url="${PYTHON_BASE_URL}/${PYTHON_RELEASE}/cpython-${PYTHON_VERSION}%2B${PYTHON_RELEASE}-${PY_KIND}-install_only_stripped.tar.gz"
  echo "No Python 3.10+ detected; downloading private Python ${PYTHON_VERSION} runtime for TESolo & Agent Launcher..."
  if ! curl -fsSL --proto "$py_proto" --proto-redir '=https' -o "$TMP/python.tar.gz" "$py_url"; then
    echo "Warning: Could not download private Python runtime. Install Python 3.10+ to use TESolo and Agent Launcher." >&2
    return 0
  fi
  py_actual=$(sha256_of "$TMP/python.tar.gz")
  if [ "$py_actual" != "$py_expected" ]; then
    echo "Refusing private Python download: SHA-256 mismatch (expected ${py_expected}, got ${py_actual})." >&2
    exit 1
  fi
  mkdir -p "$TMP/py-stage" "$py_store"
  tar -xzf "$TMP/python.tar.gz" -C "$TMP/py-stage"
  if ! suitable_python "$TMP/py-stage/python/bin/python3"; then
    echo "Warning: Extracted private Python failed verification; install Python 3.10+ manually." >&2
    return 0
  fi
  rm -rf "$py_home"
  mv "$TMP/py-stage/python" "$py_home"
  ln -sfn "$py_home" "$dest_dir/runtime/python"
  echo "Verified private Python ${PYTHON_VERSION} (SHA-256: ${py_actual})"
}

TMP=$(mktemp -d "${TMPDIR:-/tmp}/teharness-install.XXXXXX")
cleanup() { rm -rf "$TMP"; }
trap cleanup EXIT HUP INT TERM

echo "Downloading TEHarness ${VERSION} (${TARGET})..."
curl -fsSL --proto "$CURL_PROTO" --proto-redir '=https' -o "$TMP/SHA256SUMS.txt" "${BASE_URL}/SHA256SUMS.txt"
EXPECTED=$(awk -v f="$ARCHIVE" '$2 == f || $2 == "*" f { print $1; exit }' "$TMP/SHA256SUMS.txt")
if [ -z "$EXPECTED" ]; then
  echo "Refusing to install: ${ARCHIVE} not listed in SHA256SUMS.txt" >&2
  exit 1
fi

curl -fsSL --proto "$CURL_PROTO" --proto-redir '=https' -o "$TMP/$ARCHIVE" "${BASE_URL}/${ARCHIVE}"
ACTUAL=$(sha256_of "$TMP/$ARCHIVE")
if [ "$ACTUAL" != "$EXPECTED" ]; then
  echo "Refusing to install: SHA-256 mismatch for ${ARCHIVE}" >&2
  echo "  expected: $EXPECTED" >&2
  echo "  actual:   $ACTUAL" >&2
  exit 1
fi
echo "Verified SHA-256: ${ACTUAL}"

mkdir -p "$PREFIX/lib" "$PREFIX/bin"
STAGE="$PREFIX/lib/.teharness-stage.$$"
rm -rf "$STAGE"
mkdir -p "$STAGE"
tar -xzf "$TMP/$ARCHIVE" -C "$STAGE"
if [ ! -x "$STAGE/$STEM/bin/teharness" ] || [ ! -x "$STAGE/$STEM/runtime/bin/node" ]; then
  rm -rf "$STAGE"
  echo "Extracted archive is missing expected launcher or bundled Node runtime." >&2
  exit 1
fi

DEST="$PREFIX/lib/teharness"
BACKUP="$PREFIX/lib/.teharness-prev.$$"
rm -rf "$BACKUP"
if [ -d "$DEST" ]; then
  mv "$DEST" "$BACKUP"
fi
if ! mv "$STAGE/$STEM" "$DEST"; then
  [ -d "$BACKUP" ] && mv "$BACKUP" "$DEST"
  rm -rf "$STAGE"
  exit 1
fi
rm -rf "$BACKUP" "$STAGE"

ln -sf "$DEST/bin/teharness" "$PREFIX/bin/teharness"
for extra_cmd in tesolo toolsenabled instance-manager te-instance-manager; do
  if [ -x "$DEST/bin/$extra_cmd" ]; then
    ln -sf "$DEST/bin/$extra_cmd" "$PREFIX/bin/$extra_cmd"
  fi
done

ensure_python_runtime "$DEST"

INSTALLED_VER=$("$PREFIX/bin/teharness" --version)
echo "Installed ${INSTALLED_VER} to ${PREFIX}/bin/teharness"
if [ -x "$PREFIX/bin/tesolo" ] && [ -x "$PREFIX/bin/instance-manager" ]; then
  echo "Included commands: toolsenabled, teharness, tesolo, instance-manager, te-instance-manager"
fi

PREFIX="${PREFIX%/}"
[ -z "$PREFIX" ] && PREFIX="/"
BIN_DIR="${PREFIX}/bin"
case ":${PATH:-}:" in
  *":${BIN_DIR}:"*) ;;
  *)
    if [ "$OS" = "Darwin" ]; then
      PRIMARY_RC="~/.zshrc"
      set -- "$HOME/.zshrc" "$HOME/.zprofile"
    else
      PRIMARY_RC="~/.bashrc"
      set -- "$HOME/.bashrc" "$HOME/.profile"
    fi
    SAFE_BIN_DIR="1"
    case "$BIN_DIR" in
      *'"'*|*'$'*|*'`'*|*\\*|*[[:cntrl:]]*) SAFE_BIN_DIR="0" ;;
    esac
    PATH_LINE="export PATH=\"${BIN_DIR}:\$PATH\" # TEHarness"
    if [ "$NO_MODIFY_PATH" = "1" ] || [ "$NO_MODIFY_PATH" = "true" ] || [ "$SAFE_BIN_DIR" != "1" ]; then
      echo "Add to PATH: export PATH=\"${BIN_DIR}:\$PATH\""
    elif [ -n "${HOME:-}" ] && [ -d "$HOME" ] && [ -w "$HOME" ]; then
      PATH_REGISTERED="0"
      for rc in "$@"; do
        if [ -f "$rc" ]; then
          if grep -Fq "${BIN_DIR}:" "$rc" 2>/dev/null || grep -Fq ":${BIN_DIR}" "$rc" 2>/dev/null || grep -Fq "$PATH_LINE" "$rc" 2>/dev/null; then
            PATH_REGISTERED="1"
            continue
          fi
          if [ ! -w "$rc" ]; then
            continue
          fi
          if [ -s "$rc" ] && [ -n "$(tail -c 1 "$rc" 2>/dev/null || true)" ]; then
            printf '\n%s\n' "$PATH_LINE" >> "$rc" 2>/dev/null && PATH_REGISTERED="1" || true
          else
            printf '%s\n' "$PATH_LINE" >> "$rc" 2>/dev/null && PATH_REGISTERED="1" || true
          fi
        else
          printf '%s\n' "$PATH_LINE" >> "$rc" 2>/dev/null && PATH_REGISTERED="1" || true
        fi
      done
      if [ "$PATH_REGISTERED" = "1" ]; then
        echo "Added ${BIN_DIR} to PATH. Run: source ${PRIMARY_RC}  (or open a new terminal)"
      else
        echo "Add to PATH: export PATH=\"${BIN_DIR}:\$PATH\""
      fi
    else
      echo "Add to PATH: export PATH=\"${BIN_DIR}:\$PATH\""
    fi
    ;;
esac
# The icon people click: Applications and the desktop on a Mac, the app menu and the desktop on Linux.
# TEHARNESS_NO_ICON=1 leaves it out. A computer without a screen gets none. Nothing here can stop the install.
add_icon() {
  case "${TEHARNESS_NO_ICON:-0}" in 1|true|yes) return 1 ;; esac
  [ -x "$DEST/bin/toolsenabled" ] && [ -n "${HOME:-}" ] && [ -w "$HOME" ] || return 1
  case "$DEST" in *[!A-Za-z0-9/._+@-]*) return 1 ;; esac
  ICON_NAME="ToolsEnabled Agent Launcher"
  if [ "$OS" = "Darwin" ]; then
    APP="$HOME/Applications/$ICON_NAME.app"
    mkdir -p "$APP/Contents/MacOS" "$APP/Contents/Resources" || return 1
    cp "$DEST/app/web/assets/agent-launcher.icns" "$APP/Contents/Resources/icon.icns" || return 1
    printf '#!/bin/sh\nexec /usr/bin/open -a Terminal "%s"\n' "$DEST/bin/toolsenabled" > "$APP/Contents/MacOS/launch" || return 1
    chmod 755 "$APP/Contents/MacOS/launch" || return 1
    cat > "$APP/Contents/Info.plist" <<PLIST || return 1
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
<key>CFBundleName</key><string>$ICON_NAME</string>
<key>CFBundleIdentifier</key><string>ai.toolsenabled.agent-launcher</string>
<key>CFBundleExecutable</key><string>launch</string>
<key>CFBundleIconFile</key><string>icon</string>
<key>CFBundlePackageType</key><string>APPL</string>
<key>CFBundleShortVersionString</key><string>$VERSION</string>
</dict></plist>
PLIST
    if [ -d "$HOME/Desktop" ] && { [ -L "$HOME/Desktop/$ICON_NAME" ] || [ ! -e "$HOME/Desktop/$ICON_NAME" ]; }; then
      ln -sfn "$APP" "$HOME/Desktop/$ICON_NAME" || true
    fi
    return 0
  fi
  [ -n "${DISPLAY:-}${WAYLAND_DISPLAY:-}" ] || return 1
  MENU_DIR="${XDG_DATA_HOME:-$HOME/.local/share}/applications"
  mkdir -p "$MENU_DIR" || return 1
  cat > "$MENU_DIR/toolsenabled-agent-launcher.desktop" <<ENTRY || return 1
[Desktop Entry]
Type=Application
Name=$ICON_NAME
Comment=Run AI agents on your own GPU, or on one you rent
Exec=$DEST/bin/toolsenabled
Icon=$DEST/app/web/assets/agent-launcher.svg
Terminal=true
Categories=Development;
ENTRY
  DESK_DIR=$(xdg-user-dir DESKTOP 2>/dev/null || true)
  [ -n "$DESK_DIR" ] || DESK_DIR="$HOME/Desktop"
  if [ -d "$DESK_DIR" ] && [ "${DESK_DIR%/}" != "${HOME%/}" ]; then
    DESK_FILE="$DESK_DIR/toolsenabled-agent-launcher.desktop"
    if cp "$MENU_DIR/toolsenabled-agent-launcher.desktop" "$DESK_FILE"; then
      chmod 755 "$DESK_FILE" || true
      # Some desktops ask before they start a new file on the desktop. This is the answer to that question.
      gio set "$DESK_FILE" metadata::trusted true || true
    fi
  fi
  return 0
}
if add_icon 2>/dev/null; then echo "Added the icon: $ICON_NAME"; fi
echo "Quickstart:"
echo "  toolsenabled (Agent Launcher: start here)"
echo "  teharness (teams, TUI & window)        |  tesolo (single-folder agent)"
echo "  teharness connect (link a machine)"

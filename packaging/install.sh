#!/bin/sh
# TEHarness standalone installer for macOS (Apple Silicon & Intel) and Linux (x86-64).
# Downloads the pinned standalone bundle (includes Node 24.22.1), verifies SHA-256 against
# SHA256SUMS.txt, and installs into ~/.local without sudo or pre-installed Node.js.
set -eu

VERSION="${TEHARNESS_VERSION:-0.2.2}"
BASE_URL="${TEHARNESS_DOWNLOAD_BASE:-https://toolsenabled.ai/download/teharness/${VERSION}}"
PREFIX="${TEHARNESS_PREFIX:-$HOME/.local}"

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
    -h|--help)
      echo "Usage: install.sh [--prefix DIR] [--version VER]"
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
      arm64|aarch64) TARGET="macos-arm64" ;;
      x86_64)        TARGET="macos-x64" ;;
      *)
        echo "Unsupported macOS architecture: $ARCH. Try: npm install -g @toolsenabled/teharness" >&2
        exit 1
        ;;
    esac
    ;;
  Linux)
    case "$ARCH" in
      x86_64|amd64) TARGET="linux-x64" ;;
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

# HTTPS only. Plain HTTP is accepted solely for a loopback test server (the native qualification serves the bundle
# on 127.0.0.1); redirects may only go to HTTPS, so a download can never be downgraded on the way.
case "$BASE_URL" in
  *@*) CURL_PROTO="" ;;
  https://*) CURL_PROTO="=https" ;;
  http://127.0.0.1|http://127.0.0.1:[0-9]*|http://127.0.0.1/*) CURL_PROTO="=http" ;;
  http://localhost|http://localhost:[0-9]*|http://localhost/*) CURL_PROTO="=http" ;;
  http://\[::1\]|http://\[::1\]:[0-9]*|http://\[::1\]/*) CURL_PROTO="=http" ;;
  *) CURL_PROTO="" ;;
esac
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
INSTALLED_VER=$("$PREFIX/bin/teharness" --version)
echo "Installed ${INSTALLED_VER} to ${PREFIX}/bin/teharness"

case ":${PATH:-}:" in
  *":${PREFIX}/bin:"*) ;;
  *)
    PROFILE="$HOME/.zprofile"
    [ "$OS" = "Linux" ] && PROFILE="$HOME/.bashrc"
    echo ""
    echo "Add TEHarness to your PATH:"
    echo "  export PATH=\"${PREFIX}/bin:\$PATH\""
    echo "  echo 'export PATH=\"${PREFIX}/bin:\$PATH\"' >> \"${PROFILE}\""
    ;;
esac
echo "Run: teharness"

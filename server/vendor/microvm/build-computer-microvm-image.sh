#!/usr/bin/env bash
# Deterministic, unprivileged builder for the TEHarness Computer Card MicroVM Guest Image (Linux x86_64).
# Produces:
#   <OUT_DIR>/computer-vmlinuz              (Linux x86_64 kernel)
#   <OUT_DIR>/initramfs-computer.cpio.gz    (Minimal busybox initramfs mounting read-only SquashFS + tmpfs overlays)
#   <OUT_DIR>/computer-rootfs.sqsh          (Read-only minimal X11/VNC + Chromium/Chrome/Firefox guest rootfs)
#   <OUT_DIR>/computer-manifest.json        (SHA-256 digests + isolation metadata)
#
# Zero host /home, zero host credentials, zero host X11/D-Bus, zero host filesystem mounts.
# Usage:
#   build-computer-microvm-image.sh [--out <dir>] [--kernel <vmlinuz>] [--browser <path>]
set -euo pipefail

DEFAULT_STATE_HOME="${XDG_STATE_HOME:-$HOME/.local/state}"
OUT_DIR="${TEHARNESS_MICROVM_IMAGE_DIR:-$DEFAULT_STATE_HOME/teharness/microvm-images}"
KERNEL_SRC="${TEHARNESS_KERNEL_SRC:-}"
BROWSER_SRC="${TEHARNESS_COMPUTER_MICROVM_BROWSER:-}"

while [ "$#" -gt 0 ]; do
  case "$1" in
    --out)
      shift
      [ "$#" -gt 0 ] || { echo "ERROR: --out requires a directory path" >&2; exit 2; }
      OUT_DIR="$1"
      ;;
    --kernel)
      shift
      [ "$#" -gt 0 ] || { echo "ERROR: --kernel requires a file path" >&2; exit 2; }
      KERNEL_SRC="$1"
      ;;
    --browser)
      shift
      [ "$#" -gt 0 ] || { echo "ERROR: --browser requires a file path" >&2; exit 2; }
      BROWSER_SRC="$1"
      ;;
    -h|--help)
      cat <<'HELP'
Usage: teharness microvm build-computer-image [--out <dir>] [--kernel <vmlinuz>] [--browser <path>]

Builds the isolated Linux x86_64 KVM MicroVM guest image used by MicroVM-backed
TEHarness Computer Cards (read-only SquashFS browser rootfs + busybox initramfs +
SHA-256 manifest). Runs completely unprivileged (no sudo required).
HELP
      exit 0
      ;;
    *)
      if [[ "$1" != -* ]]; then
        OUT_DIR="$1"
      else
        echo "ERROR: Unknown option: $1" >&2
        exit 2
      fi
      ;;
  esac
  shift
done

if [ "$(uname -s)" != "Linux" ] || [ "$(uname -m)" != "x86_64" ]; then
  echo "ERROR: Computer Card MicroVM image building requires Linux x86_64 with KVM." >&2
  exit 1
fi

for bin in mksquashfs cpio gzip busybox ldd python3; do
  if ! command -v "$bin" >/dev/null 2>&1; then
    echo "ERROR: Required build tool missing: $bin (install squashfs-tools cpio gzip busybox-static)." >&2
    exit 1
  fi
done

REAL_USER_HOME="${TEHARNESS_REAL_HOME:-$(getent passwd "$(id -un)" 2>/dev/null | awk -F: '{print $6; exit}')}"
if [ -z "${HOME:-}" ] && [ -n "$REAL_USER_HOME" ]; then
  HOME="$REAL_USER_HOME"
  export HOME
fi
REAL_STATE_HOME="${REAL_USER_HOME:-$HOME}/.local/state"

# Auto-discover readable x86_64 vmlinuz kernel (prefer existing MicroVM image dir first)
if [ -z "$KERNEL_SRC" ]; then
  for cand in \
    "$OUT_DIR/vmlinuz" \
    "$OUT_DIR/computer-vmlinuz" \
    "${TEHARNESS_STATE_DIR:+$TEHARNESS_STATE_DIR/microvm-images/vmlinuz}" \
    "${TEHARNESS_STATE_DIR:+$TEHARNESS_STATE_DIR/microvm-images/computer-vmlinuz}" \
    "$DEFAULT_STATE_HOME/teharness/microvm-images/vmlinuz" \
    "$DEFAULT_STATE_HOME/teharness/microvm-images/computer-vmlinuz" \
    "$REAL_STATE_HOME/teharness/microvm-images/vmlinuz" \
    "$REAL_STATE_HOME/teharness/microvm-images/computer-vmlinuz" \
    "$REAL_STATE_HOME/teharness-live/microvm-images/vmlinuz" \
    "$REAL_STATE_HOME/teharness-live/microvm-images/computer-vmlinuz" \
    "/boot/vmlinuz-$(uname -r)" \
    "/boot/vmlinuz"; do
    if [ -n "$cand" ] && [ -r "$cand" ] && [ -f "$cand" ]; then
      KERNEL_SRC="$cand"
      break
    fi
  done
fi

if [ -z "$KERNEL_SRC" ] || [ ! -r "$KERNEL_SRC" ]; then
  echo "ERROR: Readable x86_64 vmlinuz kernel not found. Pass --kernel <path> or build the workspace MicroVM image first." >&2
  exit 1
fi

# Auto-discover VNC display server: prefer single-binary Xtigervnc, fall back to Xvfb + x11vnc
VNC_MODE=""
XTIGERVNC_BIN="${TEHARNESS_XVNC:-}"
if [ -z "$XTIGERVNC_BIN" ]; then
  for cand in \
    "$(command -v Xtigervnc 2>/dev/null || true)" \
    "$HOME/.local/lib/teharness-computer/Xtigervnc" \
    "${REAL_USER_HOME:-$HOME}/.local/lib/teharness-computer/Xtigervnc"; do
    if [ -n "$cand" ] && [ -x "$cand" ] && [ -f "$cand" ]; then
      XTIGERVNC_BIN="$cand"
      break
    fi
  done
fi

XVFB_BIN="$(command -v Xvfb 2>/dev/null || true)"
X11VNC_BIN="$(command -v x11vnc 2>/dev/null || true)"
XKBCOMP_BIN="$(command -v xkbcomp 2>/dev/null || true)"

if [ -n "$XTIGERVNC_BIN" ] && [ -x "$XTIGERVNC_BIN" ]; then
  VNC_MODE="xtigervnc"
elif [ -n "$XVFB_BIN" ] && [ -x "$XVFB_BIN" ] && [ -n "$X11VNC_BIN" ] && [ -x "$X11VNC_BIN" ]; then
  VNC_MODE="xvfb-x11vnc"
else
  echo "ERROR: Need either Xtigervnc (tigervnc-standalone-server) or Xvfb + x11vnc installed on the build host." >&2
  exit 1
fi

# Auto-discover real ELF browser binary (prefer Chrome/Chromium for CDP form-card + browser support)
BROWSER_KIND=""
BROWSER_DIR=""
BROWSER_BIN=""
if [ -z "$BROWSER_SRC" ]; then
  for cand in \
    "/opt/google/chrome/chrome" \
    "/opt/chromium/chrome" \
    "/usr/lib/chromium/chromium" \
    "/usr/lib/chromium-browser/chromium-browser" \
    "/usr/bin/chromium" \
    "/usr/bin/chromium-browser" \
    "/usr/bin/google-chrome-stable" \
    "/usr/bin/google-chrome"; do
    if [ -x "$cand" ] && [ -f "$cand" ] && file -L "$cand" 2>/dev/null | grep -q 'ELF'; then
      BROWSER_SRC="$cand"
      break
    fi
  done
fi

if [ -z "$BROWSER_SRC" ] || [ ! -x "$BROWSER_SRC" ]; then
  echo "ERROR: Native ELF Chromium or Google Chrome binary not found. Install google-chrome-stable or chromium, or pass --browser <elf-path>." >&2
  exit 1
fi

BROWSER_REAL="$(readlink -f "$BROWSER_SRC")"
BROWSER_DIR="$(dirname "$BROWSER_REAL")"
BROWSER_BIN="$(basename "$BROWSER_REAL")"
BROWSER_KIND="chromium"

WORK="$(mktemp -d)"
trap 'rm -rf "$WORK"' EXIT

ROOT="$WORK/rootfs"
INITRD_ROOT="$WORK/initrd"
mkdir -p \
  "$ROOT/bin" "$ROOT/sbin" "$ROOT/usr/bin" "$ROOT/usr/local/bin" \
  "$ROOT/lib" "$ROOT/lib64" "$ROOT/usr/lib" "$ROOT/etc/ssl/certs" "$ROOT/etc/fonts" \
  "$ROOT/usr/share/fonts" "$ROOT/usr/share/X11" "$ROOT/opt/browser" \
  "$ROOT/tmp" "$ROOT/run" "$ROOT/var/tmp" "$ROOT/var/run" "$ROOT/var/lib/browser" \
  "$ROOT/dev/shm" "$ROOT/proc" "$ROOT/sys" "$ROOT/var/lib/browser"

echo "[computer-microvm] Staging minimal isolated guest rootfs (vnc=$VNC_MODE, browser=$BROWSER_REAL)..."

# Busybox userland
cp -L "$(command -v busybox)" "$ROOT/bin/busybox"
chmod 0755 "$ROOT/bin/busybox"
for cmd in sh ash ls cat cp mv rm mkdir rmdir chmod ln ps kill pidof sleep usleep echo printf head tail tr cut sed grep egrep awk wc stat test '[' env id uname hostname ip ifconfig route mount umount setsid nc touch sync find xargs basename dirname mktemp; do
  ln -sf /bin/busybox "$ROOT/bin/$cmd"
done

# Copy browser directory (excluding unnecessary crashpad/installer bloat if present)
cp -a "$BROWSER_DIR/." "$ROOT/opt/browser/"
chmod 0755 "$ROOT/opt/browser/$BROWSER_BIN"

# Stage display & VNC servers
BINARIES_FOR_LDD=("$ROOT/opt/browser/$BROWSER_BIN")
if [ "$VNC_MODE" = "xtigervnc" ]; then
  cp -L "$XTIGERVNC_BIN" "$ROOT/usr/bin/Xtigervnc"
  chmod 0755 "$ROOT/usr/bin/Xtigervnc"
  BINARIES_FOR_LDD+=("$ROOT/usr/bin/Xtigervnc")
else
  cp -L "$XVFB_BIN" "$ROOT/usr/bin/Xvfb"
  cp -L "$X11VNC_BIN" "$ROOT/usr/bin/x11vnc"
  chmod 0755 "$ROOT/usr/bin/Xvfb" "$ROOT/usr/bin/x11vnc"
  BINARIES_FOR_LDD+=("$ROOT/usr/bin/Xvfb" "$ROOT/usr/bin/x11vnc")
fi
if [ -n "$XKBCOMP_BIN" ] && [ -x "$XKBCOMP_BIN" ]; then
  cp -L "$XKBCOMP_BIN" "$ROOT/usr/bin/xkbcomp"
  chmod 0755 "$ROOT/usr/bin/xkbcomp"
  BINARIES_FOR_LDD+=("$ROOT/usr/bin/xkbcomp")
fi
# Window manager, X11 geometry helpers, and guest loopback CDP relay (socat)
for wm in openbox fluxbox; do
  wm_path="$(command -v "$wm" 2>/dev/null || true)"
  if [ -n "$wm_path" ] && [ -x "$wm_path" ]; then
    cp -L "$wm_path" "$ROOT/usr/bin/$wm"
    chmod 0755 "$ROOT/usr/bin/$wm"
    BINARIES_FOR_LDD+=("$ROOT/usr/bin/$wm")
    break
  fi
done
for xtool in xsetroot xrandr wmctrl socat; do
  xt_path="$(command -v "$xtool" 2>/dev/null || true)"
  if [ -n "$xt_path" ] && [ -x "$xt_path" ]; then
    cp -L "$xt_path" "$ROOT/usr/bin/$xtool"
    chmod 0755 "$ROOT/usr/bin/$xtool"
    BINARIES_FOR_LDD+=("$ROOT/usr/bin/$xtool")
  fi
done

# Collect shared library closure via Python + ldd cleanly (preserving real paths & soname symlinks)
python3 - "$ROOT" "${BINARIES_FOR_LDD[@]}" <<'PY'
import os, re, shutil, subprocess, sys
from pathlib import Path

root = Path(sys.argv[1])
bins = sys.argv[2:]
seen = set()
queue = list(bins)

# Also seed NSS/DNS + EGL/GL/X11/GSettings/PKI dlopen libs needed by Chrome & X11
extra_globs = [
    '/lib/x86_64-linux-gnu/libnss_dns.so*',
    '/lib/x86_64-linux-gnu/libnss_files.so*',
    '/lib/x86_64-linux-gnu/libresolv.so*',
    '/usr/lib/x86_64-linux-gnu/libnss_dns.so*',
    '/usr/lib/x86_64-linux-gnu/libnss_files.so*',
    '/usr/lib/x86_64-linux-gnu/libresolv.so*',
    '/usr/lib/x86_64-linux-gnu/nss/libsoftokn3.*',
    '/usr/lib/x86_64-linux-gnu/nss/libfreebl*',
    '/usr/lib/x86_64-linux-gnu/nss/libnssckbi.so*',
    '/usr/lib/x86_64-linux-gnu/nss/libnssdbm3.*',
    '/usr/lib/x86_64-linux-gnu/libsoftokn3.*',
    '/usr/lib/x86_64-linux-gnu/libfreebl*',
    '/usr/lib/x86_64-linux-gnu/libnssckbi.so*',
    '/usr/lib/x86_64-linux-gnu/libnssdbm3.*',
    '/usr/lib/x86_64-linux-gnu/libsqlite3.so*',
    '/lib/x86_64-linux-gnu/libsoftokn3.*',
    '/lib/x86_64-linux-gnu/libfreebl*',
    '/lib/x86_64-linux-gnu/libnssckbi.so*',
    '/lib/x86_64-linux-gnu/libnssdbm3.*',
    '/lib/x86_64-linux-gnu/libsqlite3.so*',
    '/usr/lib64/libsoftokn3.*',
    '/usr/lib64/libfreebl*',
    '/usr/lib64/libnssckbi.so*',
    '/usr/lib64/libnssdbm3.*',
    '/usr/lib64/libsqlite3.so*',
    '/usr/lib/x86_64-linux-gnu/libnss3.so*',
    '/usr/lib/x86_64-linux-gnu/libnssutil3.so*',
    '/usr/lib/x86_64-linux-gnu/libsmime3.so*',
    '/usr/lib/x86_64-linux-gnu/libnspr4.so*',
    '/usr/lib/x86_64-linux-gnu/libplc4.so*',
    '/usr/lib/x86_64-linux-gnu/libplds4.so*',
    '/usr/lib/x86_64-linux-gnu/libXcursor.so*',
    '/usr/lib/x86_64-linux-gnu/libXfixes.so*',
    '/usr/lib/x86_64-linux-gnu/libXi.so*',
    '/usr/lib/x86_64-linux-gnu/libXrandr.so*',
    '/usr/lib/x86_64-linux-gnu/libXrender.so*',
    '/usr/lib/x86_64-linux-gnu/libXss.so*',
    '/usr/lib/x86_64-linux-gnu/libXtst.so*',
    '/usr/lib/x86_64-linux-gnu/libEGL.so*',
    '/usr/lib/x86_64-linux-gnu/libGLESv2.so*',
    '/usr/lib/x86_64-linux-gnu/libGLX.so*',
    '/usr/lib/x86_64-linux-gnu/libvulkan.so*',
    '/usr/lib/x86_64-linux-gnu/gdk-pixbuf-2.0/*/loaders/*.so',
    '/usr/lib/x86_64-linux-gnu/gdk-pixbuf-2.0/*/loaders.cache',
    '/usr/lib/x86_64-linux-gnu/gio/modules/*.so',
    '/lib64/ld-linux-x86-64.so.2',
]
import glob
for pat in extra_globs:
    for hit in glob.glob(pat):
        if os.path.isfile(hit):
            queue.append(hit)

def stage_path(src_str):
    src = Path(src_str)
    if not src.exists():
        return
    # Copy both the requested path (e.g. symlink soname) and its resolved target
    real = Path(os.path.realpath(src_str))
    for p in (src, real):
        rel = str(p).lstrip('/')
        dst = root / rel
        if dst.exists() or dst.is_symlink():
            continue
        dst.parent.mkdir(parents=True, exist_ok=True)
        if p.is_symlink() and p != real:
            # Copy resolved bytes directly so broken relative cross-tree links never occur
            shutil.copy2(real, dst)
        elif p.is_file():
            shutil.copy2(p, dst)
    # Mirror /usr/lib/x86_64-linux-gnu <-> /lib/x86_64-linux-gnu if needed
    s = str(src)
    if s.startswith('/lib/x86_64-linux-gnu/'):
        alt = root / ('usr' + s)
        if not alt.exists():
            alt.parent.mkdir(parents=True, exist_ok=True)
            shutil.copy2(real, alt)
    elif s.startswith('/usr/lib/x86_64-linux-gnu/'):
        alt = root / s[len('/usr/'):]
        if not alt.exists():
            alt.parent.mkdir(parents=True, exist_ok=True)
            shutil.copy2(real, alt)

while queue:
    item = queue.pop(0)
    if item in seen:
        continue
    seen.add(item)
    if item.startswith('/') and not item.startswith(str(root)):
        stage_path(item)
    if item.endswith('.cache'):
        continue
    try:
        out = subprocess.run(['ldd', item], capture_output=True, text=True, timeout=15).stdout
    except Exception:
        continue
    for line in out.splitlines():
        m = re.search(r'=>\s+(/\S+)', line)
        if m:
            lib = m.group(1)
            if lib not in seen:
                queue.append(lib)
            continue
        m2 = re.match(r'^\s*(/\S+)\s+\(', line)
        if m2:
            lib = m2.group(1)
            if lib not in seen:
                queue.append(lib)

# Ensure /lib64/ld-linux-x86-64.so.2 exists
ld = root / 'lib64/ld-linux-x86-64.so.2'
if not ld.exists():
    for cand in ['/lib64/ld-linux-x86-64.so.2', '/lib/x86_64-linux-gnu/ld-linux-x86-64.so.2']:
        if os.path.exists(cand):
            ld.parent.mkdir(parents=True, exist_ok=True)
            shutil.copy2(os.path.realpath(cand), ld)
            break

print(f'[computer-microvm] Staged {len(seen)} binary/library dependencies')
PY

# Minimal CA certs, fonts, fontconfig, X11/XKB, and clean guest /etc (zero host secrets!)
[ -f /etc/ssl/certs/ca-certificates.crt ] && cp -L /etc/ssl/certs/ca-certificates.crt "$ROOT/etc/ssl/certs/ca-certificates.crt"
[ -d /etc/fonts ] && cp -a /etc/fonts/. "$ROOT/etc/fonts/"
[ -d /usr/share/X11/xkb ] && cp -a /usr/share/X11/xkb "$ROOT/usr/share/X11/xkb"
[ -d /usr/share/X11/locale ] && cp -a /usr/share/X11/locale "$ROOT/usr/share/X11/locale"
for fontdir in /usr/share/fonts/truetype/dejavu /usr/share/fonts/truetype/liberation /usr/share/fonts/truetype/noto /usr/share/fonts/opentype/noto; do
  if [ -d "$fontdir" ]; then
    mkdir -p "$ROOT/usr/share/fonts/truetype"
    cp -a "$fontdir" "$ROOT/usr/share/fonts/truetype/"
  fi
done
# GLib schemas if present (prevents Chrome GTK warnings)
if [ -d /usr/share/glib-2.0/schemas ]; then
  mkdir -p "$ROOT/usr/share/glib-2.0"
  cp -a /usr/share/glib-2.0/schemas "$ROOT/usr/share/glib-2.0/schemas"
fi

cat > "$ROOT/etc/passwd" <<'EOF'
root:x:0:0:root:/root:/bin/sh
browser:x:1000:1000:Browser:/var/lib/browser:/bin/sh
EOF
cat > "$ROOT/etc/group" <<'EOF'
root:x:0:
browser:x:1000:
EOF
cat > "$ROOT/etc/hosts" <<'EOF'
127.0.0.1 localhost
::1 localhost
EOF
cat > "$ROOT/etc/nsswitch.conf" <<'EOF'
passwd: files
group: files
hosts: files dns
EOF
# Populated dynamically via DHCP in /init (symlink to writable /run/resolv.conf)
ln -sf /run/resolv.conf "$ROOT/etc/resolv.conf" 
chmod 0644 "$ROOT/etc/passwd" "$ROOT/etc/group" "$ROOT/etc/hosts" "$ROOT/etc/nsswitch.conf"

# Guest session runner inside chrooted SquashFS
cat > "$ROOT/usr/local/bin/computer-vm-session.sh" <<SESSION
#!/bin/sh
set -eu
export PATH=/usr/local/bin:/usr/bin:/bin:/sbin
export HOME=/var/lib/browser
export XDG_CONFIG_HOME=/var/lib/browser/.config
export XDG_CACHE_HOME=/tmp/cache
export XDG_RUNTIME_DIR=/run/browser
export DISPLAY=:99
export SSL_CERT_FILE=/etc/ssl/certs/ca-certificates.crt
export FONTCONFIG_PATH=/etc/fonts
export LD_LIBRARY_PATH=/opt/browser:/usr/lib/x86_64-linux-gnu:/lib/x86_64-linux-gnu

mkdir -p "\$HOME/.config" "\$HOME/profile" "\$XDG_CACHE_HOME" "\$XDG_RUNTIME_DIR" /tmp/.X11-unix
# Saved profile (encrypted disk mounted at \$HOME): caches stay with it, and lock files from the last run are
# cleared because only this VM can hold the profile.
if [ -f /run/profile-persistent ]; then
  export XDG_CACHE_HOME="\$HOME/.cache"
  mkdir -p "\$XDG_CACHE_HOME"
  rm -f "\$HOME/profile/SingletonLock" "\$HOME/profile/SingletonSocket" "\$HOME/profile/SingletonCookie"
fi
chmod 1777 /tmp /tmp/.X11-unix /dev/shm

CFG=/run/card-config.json
URL="about:blank"
MODE="browser"
GEOM="1440x900"
if [ -f "\$CFG" ]; then
  URL_PARSED="\$(sed -n 's/.*"url"[[:space:]]*:[[:space:]]*"\\([^"]*\\)".*/\\1/p' "\$CFG" | head -n 1 || true)"
  MODE_PARSED="\$(sed -n 's/.*"mode"[[:space:]]*:[[:space:]]*"\\([^"]*\\)".*/\\1/p' "\$CFG" | head -n 1 || true)"
  GEOM_PARSED="\$(sed -n 's/.*"geometry"[[:space:]]*:[[:space:]]*"\\([^"]*\\)".*/\\1/p' "\$CFG" | head -n 1 || true)"
  [ -n "\$URL_PARSED" ] && URL="\$URL_PARSED"
  [ -n "\$MODE_PARSED" ] && MODE="\$MODE_PARSED"
  [ -n "\$GEOM_PARSED" ] && GEOM="\$GEOM_PARSED"
fi
WIDTH="\$(printf '%s' "\$GEOM" | cut -dx -f1)"
HEIGHT="\$(printf '%s' "\$GEOM" | cut -dx -f2)"
[ -n "\$WIDTH" ] || WIDTH=1440
[ -n "\$HEIGHT" ] || HEIGHT=900

VNC_MODE="$VNC_MODE"
if [ "\$VNC_MODE" = "xtigervnc" ]; then
  /usr/bin/Xtigervnc :99 \\
    -rfbport 5900 \\
    -SecurityTypes None \\
    -UseBlacklist 0 \\
    -AlwaysShared \\
    -IdleTimeout 0 \\
    -AcceptSetDesktopSize 1 \\
    -FrameRate 60 \\
    -CompareFB 2 \\
    -ZlibLevel 1 \\
    -dpi 96 \\
    -AcceptCutText 1 \\
    -SendCutText 1 \\
    -MaxCutText 131073 \\
    -geometry "\${WIDTH}x\${HEIGHT}" \\
    -depth 24 \\
    -desktop "TEHarness MicroVM Computer" \\
    -nolisten tcp >/run/vnc.log 2>&1 &
  VNC_PID=\$!
else
  /usr/bin/Xvfb :99 -screen 0 "\${WIDTH}x\${HEIGHT}x24" -ac -nolisten tcp >/run/xvfb.log 2>&1 &
  sleep 0.2
  /usr/bin/x11vnc -display :99 -forever -shared -rfbport 5900 -nopw -noxdamage >/run/vnc.log 2>&1 &
  VNC_PID=\$!
fi

i=0
while [ "\$i" -lt 300 ]; do
  [ -S /tmp/.X11-unix/X99 ] && break
  usleep 10000 2>/dev/null || sleep 0.02
  i=\$((i + 1))
done

[ -x /usr/bin/xsetroot ] && /usr/bin/xsetroot -solid '#142230' >/dev/null 2>&1 || true
if [ -x /usr/bin/openbox ]; then
  /usr/bin/openbox >/run/wm.log 2>&1 &
elif [ -x /usr/bin/fluxbox ]; then
  /usr/bin/fluxbox >/run/wm.log 2>&1 &
fi

if [ -x /usr/bin/xrandr ] && [ -x /usr/bin/wmctrl ]; then
  (
    LAST_DIM=""
    while true; do
      CUR_DIM="\$(/usr/bin/xrandr 2>/dev/null | sed -n 's/.*current \([0-9][0-9]*\) x \([0-9][0-9]*\).*/\1,\2/p' | head -n 1 || true)"
      if [ -n "\$CUR_DIM" ] && [ "\$CUR_DIM" != "\$LAST_DIM" ]; then
        LAST_DIM="\$CUR_DIM"
        /usr/bin/wmctrl -r :ACTIVE: -b add,maximized_vert,maximized_horz >/dev/null 2>&1 || true
        /usr/bin/wmctrl -r :ACTIVE: -e "0,0,0,\$CUR_DIM" >/dev/null 2>&1 || true
      fi
      sleep 0.4
    done
  ) &
fi

CDP_ARGS=""
CDP_PROXY_PID=""
if [ "\$MODE" = "form" ] || [ "\$MODE" = "assisted" ] || grep -q '"cdp"[[:space:]]*:[[:space:]]*true' "\$CFG" 2>/dev/null; then
  if [ -x /usr/bin/socat ]; then
    CDP_ARGS="--remote-debugging-port=9223 --remote-allow-origins=*"
    /usr/bin/socat TCP-LISTEN:9222,bind=0.0.0.0,reuseaddr,fork TCP:127.0.0.1:9223 >/run/cdp-proxy.log 2>&1 &
    CDP_PROXY_PID=\$!
  else
    CDP_ARGS="--remote-debugging-address=0.0.0.0 --remote-debugging-port=9222 --remote-allow-origins=*"
  fi
fi

/opt/browser/$BROWSER_BIN \\
  --no-sandbox \\
  --disable-infobars \\
  --disable-gpu \\
  --disable-software-rasterizer \\
  --disable-dev-shm-usage \\
  --password-store=basic \\
  --no-first-run \\
  --no-default-browser-check \\
  --disable-sync \\
  --disable-background-networking \\
  --disable-session-crashed-bubble \\
  --start-maximized \\
  --window-position=0,0 \\
  --window-size="\${WIDTH},\${HEIGHT}" \\
  --user-data-dir="\$HOME/profile" \\
  \$CDP_ARGS \\
  "\$URL" >/run/browser.log 2>&1 &
BROWSER_PID=\$!
echo "\$BROWSER_PID" > /run/browser.pid

echo "COMPUTER_MICROVM_READY vnc=\$VNC_MODE mode=\$MODE"
BROWSER_RC=0
wait "\$BROWSER_PID" || BROWSER_RC=\$?
if [ "\$BROWSER_RC" -ne 0 ] && [ -f /run/browser.log ]; then
  echo "COMPUTER_MICROVM_BROWSER_RC=\$BROWSER_RC"
  tail -n 25 /run/browser.log 2>/dev/null || true
fi
[ -n "\$CDP_PROXY_PID" ] && kill "\$CDP_PROXY_PID" 2>/dev/null || true
kill "\$VNC_PID" 2>/dev/null || true
echo "COMPUTER_MICROVM_BROWSER_EXITED"
SESSION
chmod 0755 "$ROOT/usr/local/bin/computer-vm-session.sh"

# Build minimal initramfs
mkdir -p "$INITRD_ROOT/bin" "$INITRD_ROOT/dev" "$INITRD_ROOT/proc" "$INITRD_ROOT/sys" "$INITRD_ROOT/sysroot" "$INITRD_ROOT/run"
cp -L "$(command -v busybox)" "$INITRD_ROOT/bin/busybox"
chmod 0755 "$INITRD_ROOT/bin/busybox"
for cmd in sh mount umount mkdir chmod cat cp head tr ip route udhcpc sleep usleep echo chroot poweroff reboot switch_root; do
  ln -sf /bin/busybox "$INITRD_ROOT/bin/$cmd"
done

# Saved browser profile support: dm-crypt modules, cryptsetup and e2fsprogs from the workspace MicroVM
# initramfs built for this same kernel (matched by digest). Without it the image still works, with an
# ephemeral profile, and the manifest says so.
PERSISTENT_PROFILE=0
CRYPTO_INITRD="${TEHARNESS_COMPUTER_CRYPTO_INITRD:-}"
KERNEL_SHA="$(sha256sum "$KERNEL_SRC" | cut -d' ' -f1)"
if [ -z "$CRYPTO_INITRD" ]; then
  for dir in "$(dirname "$KERNEL_SRC")" "$OUT_DIR" "${TEHARNESS_STATE_DIR:+$TEHARNESS_STATE_DIR/microvm-images}" \
      "$DEFAULT_STATE_HOME/teharness/microvm-images" "$REAL_STATE_HOME/teharness/microvm-images" "$REAL_STATE_HOME/teharness-live/microvm-images"; do
    [ -n "$dir" ] || continue
    if [ -r "$dir/initramfs-microvm.cpio.gz" ] && [ -r "$dir/vmlinuz" ] && [ "$(sha256sum "$dir/vmlinuz" | cut -d' ' -f1)" = "$KERNEL_SHA" ]; then
      CRYPTO_INITRD="$dir/initramfs-microvm.cpio.gz"
      break
    fi
  done
fi
if [ -n "$CRYPTO_INITRD" ] && [ -r "$CRYPTO_INITRD" ]; then
  (cd "$INITRD_ROOT" && gzip -dc "$CRYPTO_INITRD" | cpio -idm --quiet 'lib/modules/*' 'usr/sbin/cryptsetup' 'usr/sbin/mke2fs' 'usr/sbin/e2fsck' \
    'lib/x86_64-linux-gnu/*' 'usr/lib/x86_64-linux-gnu/*' 'lib64/*') || true
  if [ -x "$INITRD_ROOT/usr/sbin/cryptsetup" ] && [ -x "$INITRD_ROOT/usr/sbin/mke2fs" ] && [ -f "$INITRD_ROOT/lib/modules/dm-crypt.ko" ]; then
    PERSISTENT_PROFILE=1
    echo "[computer-microvm] Saved profile support from $CRYPTO_INITRD"
  fi
fi
[ "$PERSISTENT_PROFILE" = "1" ] || echo "[computer-microvm] No matching workspace MicroVM initramfs: cards keep an ephemeral profile."
printf '%s\n' "$BROWSER_BIN" > "$INITRD_ROOT/browser-name"

cat > "$INITRD_ROOT/init" <<'INIT'
#!/bin/busybox sh
set -eu
/bin/busybox mount -t proc proc /proc
/bin/busybox mount -t sysfs sysfs /sys
/bin/busybox mount -t devtmpfs devtmpfs /dev || true
/bin/busybox mkdir -p /dev/pts /dev/shm /sysroot /run
/bin/busybox mount -t devpts devpts /dev/pts || true

# Configure loopback + instant 0 ms QEMU user-mode static IP (10.0.2.15/24, gw 10.0.2.2, dns 10.0.2.3)
/bin/busybox ip link set lo up || true
if [ -d /sys/class/net/eth0 ]; then
  /bin/busybox ip link set eth0 up || true
  /bin/busybox ip addr add 10.0.2.15/24 dev eth0 2>/dev/null || true
  /bin/busybox ip route replace default via 10.0.2.2 dev eth0 2>/dev/null || true
  /bin/busybox echo "nameserver 10.0.2.3" > /run/resolv.conf
fi

# Wait briefly for /dev/vda (read-only SquashFS rootfs, 10 ms poll)
i=0
while [ "$i" -lt 300 ]; do
  [ -b /dev/vda ] && break
  /bin/busybox usleep 10000 2>/dev/null || /bin/busybox sleep 0.02
  i=$((i + 1))
done
if [ ! -b /dev/vda ]; then
  /bin/busybox echo "COMPUTER_MICROVM_ERROR missing /dev/vda rootfs"
  /bin/busybox poweroff -f
fi

/bin/busybox mount -t squashfs -o ro /dev/vda /sysroot

# Mount writable ephemeral tmpfs overlays inside read-only SquashFS
/bin/busybox mount -t tmpfs -o mode=1777,size=512M tmpfs /sysroot/tmp
/bin/busybox mount -t tmpfs -o mode=0755,size=128M tmpfs /sysroot/run
/bin/busybox mount -t tmpfs -o mode=1777,size=128M tmpfs /sysroot/var/tmp
/bin/busybox mount -t tmpfs -o mode=1777,size=256M tmpfs /sysroot/dev/shm
# Saved browser profile: the encrypted LUKS2 disk /dev/vdc, unlocked with a key the host sends once over the
# te.profile-key port. A new disk is formatted only when the host says it is new and it holds no filesystem.
PROFILE_OK=0
if [ -b /dev/vdc ] && [ -x /usr/sbin/cryptsetup ]; then
  for m in cryptd crypto_simd aesni-intel sha256-ssse3 af_alg algif_hash algif_skcipher dm-crypt; do
    [ -f "/lib/modules/$m.ko" ] && /bin/busybox insmod "/lib/modules/$m.ko" 2>/dev/null || true
  done
  /bin/busybox mkdir -p /dev/mapper /run/cryptsetup
  KEYDEV=""
  i=0
  while [ "$i" -lt 200 ]; do
    for p in /sys/class/virtio-ports/vport*; do
      [ -f "$p/name" ] || continue
      if [ "$(/bin/busybox cat "$p/name")" = "te.profile-key" ]; then KEYDEV="/dev/$(/bin/busybox basename "$p")"; fi
    done
    if [ -n "$KEYDEV" ] && [ -c "$KEYDEV" ]; then break; fi
    KEYDEV=""
    /bin/busybox usleep 25000 2>/dev/null || /bin/busybox sleep 1
    i=$((i + 1))
  done
  if [ -n "$KEYDEV" ]; then
    exec 3<>"$KEYDEV"
    /bin/busybox echo READY_FOR_UNLOCK >&3
    VERB=""
    KEYHEX=""
    read -r VERB KEYHEX <&3 || true
    if [ "$VERB" = "UNLOCK" ] && [ -n "$KEYHEX" ] && /bin/busybox printf '%s' "$KEYHEX" | /usr/sbin/cryptsetup open --type luks2 --key-file - /dev/vdc teprofile; then
      KEYHEX=""
      /bin/busybox echo UNLOCK_OK >&3
      MAGIC="$(/bin/busybox dd if=/dev/mapper/teprofile bs=1 skip=1080 count=2 2>/dev/null | /bin/busybox od -An -tx1 | /bin/busybox tr -d ' \n')"
      FRESH=0
      if /bin/busybox head -c 4096 /dev/vdb 2>/dev/null | /bin/busybox tr -d '\000' | /bin/busybox grep -q '"profileFresh"[[:space:]]*:[[:space:]]*true'; then FRESH=1; fi
      if [ "$MAGIC" != "53ef" ] && [ "$FRESH" = "1" ]; then
        /usr/sbin/mke2fs -q -t ext4 -L teprofile -E lazy_itable_init=1,lazy_journal_init=1 /dev/mapper/teprofile || true
      elif [ "$MAGIC" = "53ef" ]; then
        /usr/sbin/e2fsck -p /dev/mapper/teprofile >/dev/null 2>&1 || true
      fi
      if /bin/busybox mount -t ext4 -o noatime /dev/mapper/teprofile /sysroot/var/lib/browser; then
        /bin/busybox chmod 0700 /sysroot/var/lib/browser
        /bin/busybox touch /sysroot/run/profile-persistent
        PROFILE_OK=1
        /bin/busybox echo "COMPUTER_MICROVM_PROFILE_READY"
      else
        /bin/busybox echo "COMPUTER_MICROVM_PROFILE_ERROR mount"
        /usr/sbin/cryptsetup close teprofile 2>/dev/null || true
      fi
    else
      KEYHEX=""
      /bin/busybox echo UNLOCK_ERR >&3
      /bin/busybox echo "COMPUTER_MICROVM_PROFILE_ERROR unlock"
    fi
    exec 3>&-
  fi
fi
if [ "$PROFILE_OK" != "1" ]; then
  /bin/busybox mount -t tmpfs -o mode=0700,size=256M tmpfs /sysroot/var/lib/browser
fi

# Host requests on the te.control port: "shutdown" closes the browser so it saves its profile.
CTLDEV=""
for p in /sys/class/virtio-ports/vport*; do
  [ -f "$p/name" ] || continue
  if [ "$(/bin/busybox cat "$p/name")" = "te.control" ]; then CTLDEV="/dev/$(/bin/busybox basename "$p")"; fi
done
if [ -n "$CTLDEV" ]; then
  (
    while true; do
      while read -r CMD; do
        if [ "$CMD" = "shutdown" ] && [ -f /sysroot/run/browser.pid ]; then
          /bin/busybox kill -TERM "$(/bin/busybox cat /sysroot/run/browser.pid)" 2>/dev/null || true
        fi
      done < "$CTLDEV" || true
      /bin/busybox sleep 1
    done
  ) &
fi
/bin/busybox mount --bind /dev /sysroot/dev
/bin/busybox mount --bind /proc /sysroot/proc
/bin/busybox mount --bind /sys /sysroot/sys

[ -f /run/resolv.conf ] && /bin/busybox cp /run/resolv.conf /sysroot/run/resolv.conf || true
# Read card launch config from read-only config block device /dev/vdb (4 KiB JSON)
if [ -b /dev/vdb ]; then
  /bin/busybox head -c 4096 /dev/vdb | /bin/busybox tr -d '\000' > /sysroot/run/card-config.json || true
fi

/bin/busybox chroot /sysroot /usr/local/bin/computer-vm-session.sh || true
/bin/busybox sync
if [ "$PROFILE_OK" = "1" ]; then
  # Let every browser process finish writing the profile (cookies are committed by a helper process).
  BROWSER_NAME="$(/bin/busybox cat /browser-name 2>/dev/null || echo chrome)"
  i=0
  while [ "$i" -lt 150 ] && [ -n "$(/bin/busybox pidof "$BROWSER_NAME" 2>/dev/null || true)" ]; do
    /bin/busybox usleep 100000 2>/dev/null || /bin/busybox sleep 1
    i=$((i + 1))
  done
  /bin/busybox sync
  /bin/busybox kill -TERM -1 2>/dev/null || true
  /bin/busybox usleep 500000 2>/dev/null || /bin/busybox sleep 1
  /bin/busybox kill -KILL -1 2>/dev/null || true
  /bin/busybox sync
  /bin/busybox umount /sysroot/var/lib/browser 2>/dev/null || /bin/busybox umount -l /sysroot/var/lib/browser 2>/dev/null || true
  /usr/sbin/cryptsetup close teprofile 2>/dev/null || true
  /bin/busybox echo "COMPUTER_MICROVM_PROFILE_CLOSED"
fi
/bin/busybox poweroff -f
INIT
chmod 0755 "$INITRD_ROOT/init"

mkdir -p "$OUT_DIR"
chmod 0700 "$OUT_DIR"

echo "[computer-microvm] Packing read-only SquashFS ($OUT_DIR/computer-rootfs.sqsh)..."
mksquashfs "$ROOT" "$WORK/computer-rootfs.sqsh" -comp zstd -Xcompression-level 3 -noappend -quiet -all-root
echo "[computer-microvm] Packing initramfs ($OUT_DIR/initramfs-computer.cpio.gz)..."
(cd "$INITRD_ROOT" && find . | LC_ALL=C sort | cpio -H newc -o --quiet | gzip -6 > "$WORK/initramfs-computer.cpio.gz")

install -m 0600 "$KERNEL_SRC" "$OUT_DIR/computer-vmlinuz.tmp"
install -m 0600 "$WORK/initramfs-computer.cpio.gz" "$OUT_DIR/initramfs-computer.cpio.gz.tmp"
install -m 0600 "$WORK/computer-rootfs.sqsh" "$OUT_DIR/computer-rootfs.sqsh.tmp"
mv -f "$OUT_DIR/computer-vmlinuz.tmp" "$OUT_DIR/computer-vmlinuz"
mv -f "$OUT_DIR/initramfs-computer.cpio.gz.tmp" "$OUT_DIR/initramfs-computer.cpio.gz"
mv -f "$OUT_DIR/computer-rootfs.sqsh.tmp" "$OUT_DIR/computer-rootfs.sqsh"

python3 - "$OUT_DIR" "$VNC_MODE" "$BROWSER_KIND" "$BROWSER_BIN" "$PERSISTENT_PROFILE" <<'PY'
import hashlib, json, sys
from datetime import datetime, timezone
from pathlib import Path

out = Path(sys.argv[1])
vnc_mode, browser_kind, browser_bin = sys.argv[2:5]
persistent_profile = len(sys.argv) > 5 and sys.argv[5] == '1'

def entry(name):
    p = out / name
    h = hashlib.sha256()
    with p.open('rb') as f:
        for chunk in iter(lambda: f.read(1024 * 1024), b''):
            h.update(chunk)
    return {'file': name, 'bytes': p.stat().st_size, 'sha256': h.hexdigest()}

manifest = {
    'version': 1,
    'kind': 'computer-card-microvm',
    'arch': 'x86_64',
    'builtAt': datetime.now(timezone.utc).strftime('%Y-%m-%dT%H:%M:%SZ'),
    'vncServer': vnc_mode,
    'browser': {'kind': browser_kind, 'binary': browser_bin},
    'vmlinuz': entry('computer-vmlinuz'),
    'initramfs': entry('initramfs-computer.cpio.gz'),
    'rootfs': entry('computer-rootfs.sqsh'),
    'guestIsolation': {
        'kvm': True,
        'readOnlyRootfs': True,
        'ephemeralOverlay': True,
        'zeroHostFsMount': True,
        'zeroHostX11': True,
        'zeroHostDbus': True,
        'outboundOnlySlirpNat': True,
    },
    'features': {
        'persistentProfile': persistent_profile,
        'profileEncryption': 'luks2-guest' if persistent_profile else None,
    },
}
tmp = out / 'computer-manifest.json.tmp'
tmp.write_text(json.dumps(manifest, indent=2) + '\n', encoding='utf-8')
tmp.chmod(0o600)
tmp.replace(out / 'computer-manifest.json')
print(json.dumps(manifest, indent=2))
PY
echo "[computer-microvm] Build complete: $OUT_DIR/computer-manifest.json"

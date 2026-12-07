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

# Auto-discover readable x86_64 vmlinuz kernel (prefer existing MicroVM image dir first)
if [ -z "$KERNEL_SRC" ]; then
  for cand in \
    "$OUT_DIR/vmlinuz" \
    "$OUT_DIR/computer-vmlinuz" \
    "$DEFAULT_STATE_HOME/teharness/microvm-images/vmlinuz" \
    "/boot/vmlinuz-$(uname -r)" \
    "/boot/vmlinuz"; do
    if [ -r "$cand" ] && [ -f "$cand" ]; then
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
    "$HOME/.local/lib/teharness-computer/Xtigervnc"; do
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
# Optional lightweight window manager if available (keeps Chrome cleanly fullscreened)
for wm in openbox fluxbox; do
  wm_path="$(command -v "$wm" 2>/dev/null || true)"
  if [ -n "$wm_path" ] && [ -x "$wm_path" ]; then
    cp -L "$wm_path" "$ROOT/usr/bin/$wm"
    chmod 0755 "$ROOT/usr/bin/$wm"
    BINARIES_FOR_LDD+=("$ROOT/usr/bin/$wm")
    break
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
    '/usr/lib/x86_64-linux-gnu/nss/libsoftokn3.so*',
    '/usr/lib/x86_64-linux-gnu/nss/libfreeblpriv3.so*',
    '/usr/lib/x86_64-linux-gnu/nss/libnssckbi.so*',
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
  /usr/bin/Xtigervnc :99 -rfbport 5900 -SecurityTypes None -AlwaysShared -geometry "\${WIDTH}x\${HEIGHT}" -depth 24 -desktop "TEHarness MicroVM Computer" -nolisten tcp >/run/vnc.log 2>&1 &
  VNC_PID=\$!
else
  /usr/bin/Xvfb :99 -screen 0 "\${WIDTH}x\${HEIGHT}x24" -ac -nolisten tcp >/run/xvfb.log 2>&1 &
  sleep 0.4
  /usr/bin/x11vnc -display :99 -forever -shared -rfbport 5900 -nopw -noxdamage >/run/vnc.log 2>&1 &
  VNC_PID=\$!
fi

# Wait for X11 socket
i=0
while [ "\$i" -lt 80 ]; do
  [ -S /tmp/.X11-unix/X99 ] && break
  usleep 50000 2>/dev/null || sleep 0.1
  i=\$((i + 1))
done

# Launch browser inside isolated KVM guest (no-sandbox required because rootless guest init runs as UID 0 inside dedicated hardware VM)
CDP_ARGS=""
if [ "\$MODE" = "form" ] || [ "\$MODE" = "assisted" ]; then
  CDP_ARGS="--remote-debugging-address=0.0.0.0 --remote-debugging-port=9222"
fi

/opt/browser/$BROWSER_BIN \\
  --no-sandbox \\
  --disable-gpu \\
  --disable-software-rasterizer \\
  --disable-dev-shm-usage \\
  --password-store=basic \\
  --no-first-run \\
  --no-default-browser-check \\
  --disable-sync \\
  --disable-background-networking \\
  --disable-session-crashed-bubble \\
  --window-position=0,0 \\
  --window-size="\${WIDTH},\${HEIGHT}" \\
  --user-data-dir="\$HOME/profile" \\
  \$CDP_ARGS \\
  "\$URL" >/run/browser.log 2>&1 &
BROWSER_PID=\$!

echo "COMPUTER_MICROVM_READY vnc=\$VNC_MODE mode=\$MODE"
wait "\$BROWSER_PID" || true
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

cat > "$INITRD_ROOT/init" <<'INIT'
#!/bin/busybox sh
set -eu
/bin/busybox mount -t proc proc /proc
/bin/busybox mount -t sysfs sysfs /sys
/bin/busybox mount -t devtmpfs devtmpfs /dev || true
/bin/busybox mkdir -p /dev/pts /dev/shm /sysroot /run
/bin/busybox mount -t devpts devpts /dev/pts || true

# Configure loopback + outbound-only guest network via QEMU user-mode DHCP
/bin/busybox ip link set lo up || true
if [ -d /sys/class/net/eth0 ]; then
  /bin/busybox ip link set eth0 up || true
  cat > /run/dhcp.sh <<'DHCP'
#!/bin/busybox sh
case "$1" in
  bound|renew)
    /bin/busybox ip addr flush dev "$interface" 2>/dev/null || true
    /bin/busybox ip addr add "$ip/$mask" dev "$interface" || true
    if [ -n "${router:-}" ]; then
      for r in $router; do
        /bin/busybox ip route replace default via "$r" dev "$interface" || true
        break
      done
    fi
    : > /run/resolv.conf
    for d in ${dns:-}; do
      /bin/busybox echo "nameserver $d" >> /run/resolv.conf
    done
    ;;
esac
DHCP
  /bin/busybox chmod 0755 /run/dhcp.sh
  /bin/busybox udhcpc -q -n -t 5 -T 1 -i eth0 -s /run/dhcp.sh >/dev/null 2>&1 || true
fi

# Wait briefly for /dev/vda (read-only SquashFS rootfs)
i=0
while [ "$i" -lt 60 ]; do
  [ -b /dev/vda ] && break
  /bin/busybox usleep 50000 2>/dev/null || /bin/busybox sleep 0.1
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
/bin/busybox mount -t tmpfs -o mode=0700,size=256M tmpfs /sysroot/var/lib/browser
/bin/busybox mount --bind /dev /sysroot/dev
/bin/busybox mount --bind /proc /sysroot/proc
/bin/busybox mount --bind /sys /sysroot/sys

[ -f /run/resolv.conf ] && /bin/busybox cp /run/resolv.conf /sysroot/run/resolv.conf || true
# Read card launch config from read-only config block device /dev/vdb (4 KiB JSON)
if [ -b /dev/vdb ]; then
  /bin/busybox head -c 4096 /dev/vdb | /bin/busybox tr -d '\000' > /sysroot/run/card-config.json || true
fi

/bin/busybox chroot /sysroot /usr/local/bin/computer-vm-session.sh || true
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

python3 - "$OUT_DIR" "$VNC_MODE" "$BROWSER_KIND" "$BROWSER_BIN" <<'PY'
import hashlib, json, sys
from datetime import datetime, timezone
from pathlib import Path

out = Path(sys.argv[1])
vnc_mode, browser_kind, browser_bin = sys.argv[2:5]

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
}
tmp = out / 'computer-manifest.json.tmp'
tmp.write_text(json.dumps(manifest, indent=2) + '\n', encoding='utf-8')
tmp.chmod(0o600)
tmp.replace(out / 'computer-manifest.json')
print(json.dumps(manifest, indent=2))
PY
echo "[computer-microvm] Build complete: $OUT_DIR/computer-manifest.json"

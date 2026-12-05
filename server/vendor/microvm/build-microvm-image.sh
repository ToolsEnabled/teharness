#!/usr/bin/env bash
# Deterministic builder for the TEHarness MicroVM Guest Image (Linux x86_64).
# Produces:
#   <OUT_DIR>/vmlinuz                     (Linux x86_64 kernel)
#   <OUT_DIR>/initramfs-microvm.cpio.gz   (Minimal guest rootfs: dm-crypt + cryptsetup + mke2fs + busybox + teharnes-guest-portal)
#   <OUT_DIR>/manifest.json               (SHA-256 digests + metadata)
#
# Usage:
#   build-microvm-image.sh [--out <dir>] [--kernel <vmlinuz>] [--initrd <initrd>]
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
DEFAULT_STATE_HOME="${XDG_STATE_HOME:-$HOME/.local/state}"
OUT_DIR="${TEHARNESS_MICROVM_IMAGE_DIR:-$DEFAULT_STATE_HOME/teharness/microvm-images}"
KERNEL_SRC="${TEHARNESS_KERNEL_SRC:-}"
INITRD_SRC="${TEHARNESS_INITRD_SRC:-}"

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
    --initrd)
      shift
      [ "$#" -gt 0 ] || { echo "ERROR: --initrd requires a file path" >&2; exit 2; }
      INITRD_SRC="$1"
      ;;
    -h|--help)
      cat <<'HELP'
Usage: teharness microvm build-image [--out <dir>] [--kernel <vmlinuz>] [--initrd <initrd>]

Builds the minimal Linux x86_64 MicroVM guest image (vmlinuz + dm-crypt initramfs +
SHA-256 manifest) used by TEHarness Tier-3 (microvm-luks2) workspaces.

Environment overrides:
  TEHARNESS_MICROVM_IMAGE_DIR   Output directory (default: ~/.local/state/teharness/microvm-images)
  TEHARNESS_KERNEL_SRC          Readable x86_64 bzImage kernel path
  TEHARNESS_INITRD_SRC          Matching host initramfs path (for dm-crypt/crypto modules)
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
  echo "ERROR: MicroVM guest image building currently requires Linux x86_64 with KVM." >&2
  echo "       On macOS or Windows, use Tier-2 Encrypted Folders (MicroVM Mode off in Settings)." >&2
  exit 1
fi

# Auto-discover readable Linux kernel + matching initrd
if [ -z "$KERNEL_SRC" ]; then
  for cand in \
    "/boot/vmlinuz-$(uname -r)" \
    "/boot/vmlinuz"; do
    if [ -r "$cand" ] && [ -f "$cand" ]; then
      KERNEL_SRC="$cand"
      break
    fi
  done
fi

if [ -z "$INITRD_SRC" ]; then
  for cand in \
    "/boot/initrd.img-$(uname -r)" \
    "/boot/initramfs-$(uname -r).img" \
    "/boot/initrd.img"; do
    if [ -r "$cand" ] && [ -f "$cand" ]; then
      INITRD_SRC="$cand"
      break
    fi
  done
fi

if [ -z "$KERNEL_SRC" ] || [ ! -r "$KERNEL_SRC" ]; then
  echo "ERROR: Readable x86_64 vmlinuz kernel not found." >&2
  if [ -f "/boot/vmlinuz-$(uname -r)" ]; then
    echo "       /boot/vmlinuz-$(uname -r) exists but is root-only on this distro." >&2
    echo "       Pass --kernel <readable-vmlinuz> --initrd <readable-initrd>, or copy a readable kernel pair and run:" >&2
    echo "       teharness microvm build-image --kernel <path> --initrd <path> --out \"$OUT_DIR\"" >&2
  else
    echo "       Set TEHARNESS_KERNEL_SRC or pass --kernel <path>." >&2
  fi
  exit 1
fi
if [ -z "$INITRD_SRC" ] || [ ! -r "$INITRD_SRC" ]; then
  echo "ERROR: Readable matching initrd not found. Set TEHARNESS_INITRD_SRC or pass --initrd <path>." >&2
  exit 1
fi

for bin in gcc unmkinitramfs cpio gzip zstd busybox; do
  if ! command -v "$bin" >/dev/null 2>&1; then
    echo "ERROR: Required build tool missing: $bin (install build-essential initramfs-tools cpio gzip zstd busybox-static)." >&2
    exit 1
  fi
done

WORK="$(mktemp -d)"
trap 'rm -rf "$WORK"' EXIT

UNPACK="$WORK/unpack"
ROOT="$WORK/rootfs"
mkdir -p "$UNPACK" "$ROOT"

echo "[microvm-image] Unpacking source initrd: $INITRD_SRC"
unmkinitramfs "$INITRD_SRC" "$UNPACK"
SRC_MAIN="$UNPACK/main"
[ -d "$SRC_MAIN" ] || SRC_MAIN="$UNPACK"

mkdir -p \
  "$ROOT/bin" "$ROOT/sbin" "$ROOT/usr/bin" "$ROOT/usr/sbin" "$ROOT/usr/local/bin" \
  "$ROOT/lib" "$ROOT/lib64" "$ROOT/lib/modules" "$ROOT/usr/lib/x86_64-linux-gnu" \
  "$ROOT/proc" "$ROOT/sys" "$ROOT/dev" "$ROOT/dev/mapper" "$ROOT/run" "$ROOT/tmp" "$ROOT/workspace" "$ROOT/etc"

cp -a "$(command -v busybox)" "$ROOT/bin/busybox"
chmod 0755 "$ROOT/bin/busybox"
for app in sh ash ls cat cp mv rm mkdir rmdir ln chmod chown touch stat df du find grep egrep sed awk head tail wc cut tr sort uniq ps kill pidof sleep usleep sync uname env id echo printf test '[' base64 sha256sum tar gzip gunzip insmod mount umount hexdump strings diff xargs setsid true false; do
  if "$ROOT/bin/busybox" --list | grep -F -qx "$app"; then
    ln -sf /bin/busybox "$ROOT/bin/$app"
  fi
done
ln -sf /bin/busybox "$ROOT/bin/sh"

copy_with_libs() {
  local src_bin="$1"
  local dst_bin="$2"
  [ -f "$src_bin" ] || { echo "WARN: missing $src_bin" >&2; return 0; }
  cp -L "$src_bin" "$dst_bin"
  chmod 0755 "$dst_bin"
  ldd "$src_bin" 2>/dev/null | awk '{for(i=1;i<=NF;i++) if ($i ~ /^\//) print $i}' | sort -u | while read -r lib; do
    local rel="${lib#/}"
    local chosen=""
    if [ -f "$SRC_MAIN/$rel" ]; then
      chosen="$SRC_MAIN/$rel"
    elif [ -f "$SRC_MAIN/usr/$rel" ]; then
      chosen="$SRC_MAIN/usr/$rel"
    elif [ -f "$lib" ]; then
      chosen="$lib"
    fi
    if [ -n "$chosen" ]; then
      local dest_dir="$ROOT/$(dirname "$rel")"
      mkdir -p "$dest_dir"
      [ -f "$ROOT/$rel" ] || cp -L "$chosen" "$ROOT/$rel"
    fi
  done
}

copy_with_libs "$SRC_MAIN/usr/sbin/cryptsetup" "$ROOT/usr/sbin/cryptsetup"
copy_with_libs "$SRC_MAIN/usr/sbin/dmsetup"    "$ROOT/usr/sbin/dmsetup"
copy_with_libs "$SRC_MAIN/usr/sbin/mke2fs"     "$ROOT/usr/sbin/mke2fs"
copy_with_libs "$SRC_MAIN/usr/sbin/blkid"      "$ROOT/usr/sbin/blkid"
if [ -f "$SRC_MAIN/usr/sbin/e2fsck" ]; then
  copy_with_libs "$SRC_MAIN/usr/sbin/e2fsck" "$ROOT/usr/sbin/e2fsck"
elif [ -f "/usr/sbin/e2fsck" ]; then
  copy_with_libs "/usr/sbin/e2fsck" "$ROOT/usr/sbin/e2fsck"
elif [ -f "/sbin/e2fsck" ]; then
  copy_with_libs "/sbin/e2fsck" "$ROOT/usr/sbin/e2fsck"
fi
ln -sf /usr/sbin/cryptsetup "$ROOT/sbin/cryptsetup"
ln -sf /usr/sbin/dmsetup    "$ROOT/sbin/dmsetup"
ln -sf /usr/sbin/mke2fs     "$ROOT/sbin/mke2fs"
ln -sf /usr/sbin/mke2fs     "$ROOT/sbin/mkfs.ext4"
[ -f "$ROOT/usr/sbin/e2fsck" ] && ln -sf /usr/sbin/e2fsck "$ROOT/sbin/e2fsck" || true

if [ -d "$ROOT/lib/x86_64-linux-gnu" ] && [ -d "$ROOT/usr/lib/x86_64-linux-gnu" ]; then
  cp -an "$ROOT/lib/x86_64-linux-gnu/." "$ROOT/usr/lib/x86_64-linux-gnu/" 2>/dev/null || true
fi
if [ -d "$ROOT/usr/lib/x86_64-linux-gnu" ]; then
  mkdir -p "$ROOT/lib/x86_64-linux-gnu"
  cp -an "$ROOT/usr/lib/x86_64-linux-gnu/." "$ROOT/lib/x86_64-linux-gnu/" 2>/dev/null || true
fi

echo "[microvm-image] Compiling teharnes-guest-portal"
gcc -O2 -Wall -Wextra -o "$ROOT/usr/local/bin/teharness-guest-portal" "$SCRIPT_DIR/guest-portal.c"
chmod 0755 "$ROOT/usr/local/bin/teharness-guest-portal"
copy_with_libs "$ROOT/usr/local/bin/teharness-guest-portal" "$ROOT/usr/local/bin/teharness-guest-portal.chk"
rm -f "$ROOT/usr/local/bin/teharness-guest-portal.chk"

MOD_ROOT="$(find "$UNPACK" -type d -path '*/lib/modules/*-*' 2>/dev/null | head -n 1 || true)"
KVER="$(basename "${MOD_ROOT:-unknown}")"
echo "[microvm-image] Extracting kernel modules for $KVER"

extract_mod() {
  local name="$1"
  local found
  found="$(find -L "$UNPACK" -type f \( -name "${name}.ko" -o -name "${name}.ko.zst" -o -name "${name}.ko.gz" \) 2>/dev/null | head -n 1 || true)"
  if [ -z "$found" ]; then
    echo "[microvm-image]   (skip optional module: $name)"
    return 0
  fi
  echo "[microvm-image]   + $name <- $(basename "$found")"
  case "$found" in
    *.ko.zst) zstd -dq -c "$found" > "$ROOT/lib/modules/${name}.ko" ;;
    *.ko.gz)  gzip -dc "$found"    > "$ROOT/lib/modules/${name}.ko" ;;
    *.ko)     cp -L "$found"         "$ROOT/lib/modules/${name}.ko" ;;
  esac
}

for mod in cryptd crypto_simd aesni-intel sha256-ssse3 af_alg algif_hash algif_skcipher virtio-rng dm-crypt; do
  extract_mod "$mod"
done

if [ ! -f "$ROOT/lib/modules/dm-crypt.ko" ]; then
  echo "ERROR: dm-crypt.ko not found in source initrd ($INITRD_SRC)" >&2
  exit 1
fi

cat > "$ROOT/etc/passwd" << 'EOF'
root:x:0:0:root:/workspace:/bin/sh
EOF
cat > "$ROOT/etc/group" << 'EOF'
root:x:0:
EOF
echo "teharness-microvm" > "$ROOT/etc/hostname"

cat > "$ROOT/init" << 'EOF'
#!/bin/sh
export PATH=/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin
mount -t proc proc /proc
mount -t sysfs sysfs /sys
mount -t devtmpfs devtmpfs /dev
mkdir -p /dev/pts /dev/shm /dev/mapper /run /tmp /workspace
mount -t devpts devpts /dev/pts
mount -t tmpfs -o mode=0700 tmpfs /run
mount -t tmpfs -o mode=1777 tmpfs /tmp

for m in \
  /lib/modules/cryptd.ko \
  /lib/modules/crypto_simd.ko \
  /lib/modules/aesni-intel.ko \
  /lib/modules/sha256-ssse3.ko \
  /lib/modules/af_alg.ko \
  /lib/modules/algif_hash.ko \
  /lib/modules/algif_skcipher.ko \
  /lib/modules/virtio-rng.ko \
  /lib/modules/dm-crypt.ko; do
  [ -f "$m" ] && /bin/busybox insmod "$m" 2>/dev/null || true
done

i=0
while [ "$i" -lt 160 ]; do
  if [ -b /dev/vda ] && [ -d /sys/class/virtio-ports ] && ls /sys/class/virtio-ports/vport* >/dev/null 2>&1; then
    break
  fi
  /bin/busybox usleep 50000 2>/dev/null || sleep 1
  i=$((i + 1))
done
echo "[te-init] ready vda=$(ls -l /dev/vda 2>&1 | head -n1) ports=$(ls /sys/class/virtio-ports 2>/dev/null | tr '\n' ' ')" >&2
exec /usr/local/bin/teharness-guest-portal
EOF
chmod 0755 "$ROOT/init"

mkdir -p "$OUT_DIR"
chmod 0700 "$OUT_DIR"

TMP_INITRD="$OUT_DIR/initramfs-microvm.cpio.gz.$$.tmp"
TMP_KERNEL="$OUT_DIR/vmlinuz.$$.tmp"
TMP_MANIFEST="$OUT_DIR/manifest.json.$$.tmp"

echo "[microvm-image] Packing initramfs..."
(cd "$ROOT" && find . -print0 | LC_ALL=C sort -z | cpio --null -o -H newc --quiet | gzip -6 > "$TMP_INITRD")
cp -L "$KERNEL_SRC" "$TMP_KERNEL"
chmod 0644 "$TMP_INITRD" "$TMP_KERNEL"

K_SHA="$(sha256sum "$TMP_KERNEL" | awk '{print $1}')"
I_SHA="$(sha256sum "$TMP_INITRD" | awk '{print $1}')"
K_BYTES="$(stat -c %s "$TMP_KERNEL")"
I_BYTES="$(stat -c %s "$TMP_INITRD")"
BUILT_AT="$(date -u +%Y-%m-%dT%H:%M:%SZ)"

mv "$TMP_KERNEL" "$OUT_DIR/vmlinuz"
mv "$TMP_INITRD" "$OUT_DIR/initramfs-microvm.cpio.gz"

cat > "$TMP_MANIFEST" << EOF
{
  "version": 1,
  "arch": "x86_64",
  "kernelVersion": "${KVER}",
  "builtAt": "${BUILT_AT}",
  "vmlinuz": {
    "file": "vmlinuz",
    "bytes": ${K_BYTES},
    "sha256": "${K_SHA}"
  },
  "initramfs": {
    "file": "initramfs-microvm.cpio.gz",
    "bytes": ${I_BYTES},
    "sha256": "${I_SHA}"
  },
  "features": {
    "guestSideLuks2": true,
    "dmCrypt": true,
    "aesNi": true,
    "virtioSerialUnlock": "ai.toolsenabled.unlock.0",
    "virtioSerialPortal": "ai.toolsenabled.portal.0",
    "eastWestNetworkBlocked": true,
    "plaintextVmMemDisabled": true
  }
}
EOF
chmod 0644 "$TMP_MANIFEST"
mv "$TMP_MANIFEST" "$OUT_DIR/manifest.json"

echo "[microvm-image] Built successfully into $OUT_DIR"
ls -lh "$OUT_DIR/vmlinuz" "$OUT_DIR/initramfs-microvm.cpio.gz" "$OUT_DIR/manifest.json"

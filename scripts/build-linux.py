"""Build reproducible standalone Linux x64 archive from npm's actual release payload.

Bundles the pinned official Node.js 24.22.1 Linux x64 runtime with symlink-safe POSIX launchers
(`bin/teharness`, `bin/tesolo`, `bin/instance-manager`, `bin/te-instance-manager`) so Linux users
get a zero-prerequisite install (including Node >= 22.19 for bundled Fleet V6, plus bundled TESolo
and Agent Launcher) matching the standalone macOS and Windows bundles.
"""
import argparse
import gzip
import hashlib
import io
import json
import os
from pathlib import Path, PurePosixPath
import shutil
import subprocess
import tarfile
import tempfile
import urllib.request

ROOT = Path(__file__).resolve().parents[1]
NODE = "24.22.1"
NODE_DIST = f"node-v{NODE}-linux-x64"
NODE_FILENAME = f"{NODE_DIST}.tar.xz"
NODE_SHA256 = "6c172a9ab6718f7b801fb5a7bd486af2ee5e32758086a04b84fcce2aa77095e6"

EXEC_APP_PATHS = {
    "bin/teharness.mjs",
    "bin/tesolo.mjs",
    "bin/instance-manager.mjs",
    "tui/computer/viewer.mjs",
    "tesolo/tesolo_native.py",
    "instance-manager/cli/te-instance-manager",
}

REQUIRED_APP_PATHS = (
    "bin/teharness.mjs",
    "bin/tesolo.mjs",
    "bin/instance-manager.mjs",
    "tesolo/tesolo_native.py",
    "instance-manager/cli/te-instance-manager",
)

POSIX_LAUNCHERS = (
    ("bin/teharness", "app/bin/teharness.mjs"),
    ("bin/tesolo", "app/bin/tesolo.mjs"),
    ("bin/toolsenabled", "app/bin/instance-manager.mjs"),
    ("bin/instance-manager", "app/bin/instance-manager.mjs"),
    ("bin/te-instance-manager", "app/bin/instance-manager.mjs"),
)


def make_launcher(app_entry_rel: str) -> str:
    return f"""#!/bin/sh
# Standalone TEHarness POSIX launcher (resolves symlinks cleanly on Linux and macOS).
set -eu
TARGET="$0"
while [ -L "$TARGET" ]; do
  DIR=$(CDPATH= cd -- "$(dirname -- "$TARGET")" && pwd -P)
  LINK=$(readlink "$TARGET")
  case "$LINK" in
    /*) TARGET="$LINK" ;;
    *)  TARGET="$DIR/$LINK" ;;
  esac
done
BIN_DIR=$(CDPATH= cd -- "$(dirname -- "$TARGET")" && pwd -P)
ROOT_DIR=$(CDPATH= cd -- "$BIN_DIR/.." && pwd -P)
NODE_BIN="$ROOT_DIR/runtime/bin/node"
APP_ENTRY="$ROOT_DIR/{app_entry_rel}"
if [ ! -x "$NODE_BIN" ]; then
  echo "TEHarness runtime missing or not executable: $NODE_BIN" >&2
  exit 1
fi
export TEHARNESS_BUNDLE_ROOT="$ROOT_DIR"
exec "$NODE_BIN" "$APP_ENTRY" "$@"
"""


def sha(data: bytes) -> str:
    return hashlib.sha256(data).hexdigest()


def sha_file(path: Path) -> str:
    h = hashlib.sha256()
    with path.open("rb") as fh:
        for chunk in iter(lambda: fh.read(1024 * 1024), b""):
            h.update(chunk)
    return h.hexdigest()


def pack_app(scratch: Path):
    npm = os.environ.get("npm_execpath")
    node = os.environ.get("npm_node_execpath") or shutil.which("node")
    if not node:
        raise SystemExit("node executable is required to run npm pack")
    cmd = [node, npm] if npm else [shutil.which("npm") or "npm"]
    pack_env = dict(
        os.environ,
        npm_config_logs_max="0",
        npm_config_update_notifier="false",
        npm_config_audit="false",
        npm_config_fund="false",
    )
    result = subprocess.check_output(
        [*cmd, "pack", "--ignore-scripts", "--json", "--pack-destination", str(scratch)],
        cwd=ROOT,
        env=pack_env,
        text=True,
    )
    meta, = json.loads(result)
    files = {}
    modes = {}
    with tarfile.open(scratch / meta["filename"], "r:gz") as tar:
        for member in tar:
            path = PurePosixPath(member.name)
            if not member.isfile() or path.parts[0] != "package" or ".." in path.parts:
                raise ValueError(f"Unexpected npm entry {path}")
            name = path.relative_to("package").as_posix()
            if name.endswith((".orig", ".rej", ".bak", ".tmp")):
                raise ValueError(f"Forbidden backup or merge artifact in npm payload: {name}")
            rel = "app/" + name
            files[rel] = tar.extractfile(member).read()
            modes[rel] = 0o755 if name in EXEC_APP_PATHS else 0o644
    if {f["path"] for f in meta["files"]} != {n[4:] for n in files}:
        raise ValueError("npm inventory differs from packed files")
    missing = [req for req in REQUIRED_APP_PATHS if ("app/" + req) not in files]
    if missing:
        raise ValueError(f"npm payload missing required bundled entrypoints: {missing}")
    return files, modes, meta["version"]


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--out", required=True, type=Path)
    parser.add_argument("--cache-dir", type=Path, help="Optional directory to cache pinned Node distributions")
    parser.add_argument("--node-tar", type=Path, help="Offline pinned Node tarball")
    args = parser.parse_args()
    args.out.mkdir(parents=True, exist_ok=True)
    with tempfile.TemporaryDirectory(prefix="teharness-linux-build-") as tmp:
        scratch = Path(tmp)
        files, modes, version = pack_app(scratch)
        if args.node_tar:
            node_tar = args.node_tar
        else:
            dest_dir = args.cache_dir if args.cache_dir else scratch
            dest_dir.mkdir(parents=True, exist_ok=True)
            node_tar = dest_dir / NODE_FILENAME
            if not node_tar.is_file():
                url = f"https://nodejs.org/dist/v{NODE}/{NODE_FILENAME}"
                partial = node_tar.with_suffix(".partial")
                try:
                    with urllib.request.urlopen(url, timeout=120) as response, partial.open("wb") as target:
                        shutil.copyfileobj(response, target)
                    os.replace(partial, node_tar)
                finally:
                    partial.unlink(missing_ok=True)
        actual = sha_file(node_tar)
        if actual != NODE_SHA256:
            raise ValueError(f"Node linux-x64 failed pinned SHA-256 check: expected {NODE_SHA256}, got {actual}")

        node_member = f"{NODE_DIST}/bin/node"
        lic_member = f"{NODE_DIST}/LICENSE"
        found_node = False
        found_lic = False
        with tarfile.open(node_tar, "r:xz") as tar:
            for member in tar:
                if member.name == node_member and member.isfile():
                    files["runtime/bin/node"] = tar.extractfile(member).read()
                    modes["runtime/bin/node"] = 0o755
                    found_node = True
                elif member.name == lic_member and member.isfile():
                    files["runtime/LICENSE"] = tar.extractfile(member).read()
                    modes["runtime/LICENSE"] = 0o644
                    found_lic = True
                if found_node and found_lic:
                    break
        if not (found_node and found_lic):
            raise ValueError(f"Missing expected runtime members in {node_tar}")

        for bin_rel, app_entry in POSIX_LAUNCHERS:
            files[bin_rel] = make_launcher(app_entry).encode("utf-8")
            modes[bin_rel] = 0o755
        files["README.md"] = (ROOT / "README.md").read_bytes()
        modes["README.md"] = 0o644

        manifest = {
            "product": "TEHarness",
            "version": version,
            "platform": "linux-x64",
            "node": NODE,
            "nodeDistSha256": NODE_SHA256,
            "files": {name: sha(data) for name, data in sorted(files.items())},
        }
        files["release-manifest.json"] = (json.dumps(manifest, indent=2) + "\n").encode("utf-8")
        modes["release-manifest.json"] = 0o644

        stem = f"TEHarness-{version}-linux-x64"
        with tempfile.NamedTemporaryFile(dir=args.out, suffix=".partial", delete=False) as partial:
            staged = Path(partial.name)
        try:
            with staged.open("wb") as raw_out:
                with gzip.GzipFile(filename="", mode="wb", fileobj=raw_out, compresslevel=9, mtime=0) as gz:
                    with tarfile.open(fileobj=gz, mode="w", format=tarfile.PAX_FORMAT) as tar:
                        for name in sorted(files.keys()):
                            data = files[name]
                            info = tarfile.TarInfo(name=f"{stem}/{name}")
                            info.size = len(data)
                            info.mode = modes.get(name, 0o644)
                            info.mtime = 0
                            info.uid = 0
                            info.gid = 0
                            info.uname = ""
                            info.gname = ""
                            info.pax_headers = {}
                            tar.addfile(info, io.BytesIO(data))
            os.chmod(staged, 0o644)
            final = args.out / f"{stem}.tar.gz"
            digest = sha_file(staged)
            if final.exists() and sha_file(final) != digest:
                raise FileExistsError(f"{final} has different contents. Choose a fresh output directory.")
            os.replace(staged, final)
            print(f"{digest}  {final.name}")
        finally:
            staged.unlink(missing_ok=True)


if __name__ == "__main__":
    main()

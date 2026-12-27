"""Build reproducible standalone macOS (Apple Silicon arm64 & Intel x64) archives from npm's actual release payload.

Each archive bundles the pinned, Apple-notarized OpenJS Foundation Node.js runtime together with
POSIX shell launchers (`bin/teharness`, `bin/tesolo`, `bin/instance-manager`, `bin/te-instance-manager`)
and Terminal launcher (`TEHarness.command`) so macOS users get a zero-prerequisite install (including
Node >= 22.19 for bundled Fleet V6, plus bundled TESolo and Agent Launcher) without introducing
unsigned Mach-O executables.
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
NODE_ARCHS = {
    "arm64": {
        "dist": f"node-v{NODE}-darwin-arm64",
        "filename": f"node-v{NODE}-darwin-arm64.tar.gz",
        "sha256": "89c682593d76cd44233fa53b1563264e7de9cbb189cad169135c5b4fadfbc0a7",
        "platform": "darwin-arm64",
    },
    "x64": {
        "dist": f"node-v{NODE}-darwin-x64",
        "filename": f"node-v{NODE}-darwin-x64.tar.gz",
        "sha256": "d132557e7ee2b85af08b0c8c34338e65c6430f2238d01f727728ef42dc83b035",
        "platform": "darwin-x64",
    },
}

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
# Standalone TEHarness POSIX launcher (resolves symlinks cleanly on BSD/macOS and Linux).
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


MACOS_COMMAND = """#!/bin/sh
# Double-clickable macOS Terminal launcher for standalone TEHarness.
set -eu
ROOT_DIR=$(CDPATH= cd -- "$(dirname -- "$0")" && pwd -P)
exec "$ROOT_DIR/bin/teharness"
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


def fetch_node_tar(arch: str, scratch: Path, cache_dir: Path | None, override: Path | None) -> Path:
    spec = NODE_ARCHS[arch]
    if override:
        tar_path = override
    else:
        dest_dir = cache_dir if cache_dir else scratch
        dest_dir.mkdir(parents=True, exist_ok=True)
        tar_path = dest_dir / spec["filename"]
        if not tar_path.is_file():
            url = f"https://nodejs.org/dist/v{NODE}/{spec['filename']}"
            partial = tar_path.with_suffix(".partial")
            try:
                with urllib.request.urlopen(url, timeout=120) as response, partial.open("wb") as target:
                    shutil.copyfileobj(response, target)
                os.replace(partial, tar_path)
            finally:
                partial.unlink(missing_ok=True)
    actual = sha_file(tar_path)
    if actual != spec["sha256"]:
        raise ValueError(f"Node {arch} distribution failed pinned SHA-256 check: expected {spec['sha256']}, got {actual}")
    return tar_path


def write_reproducible_targz(out_dir: Path, stem: str, files: dict[str, bytes], modes: dict[str, int]) -> tuple[Path, str]:
    with tempfile.NamedTemporaryFile(dir=out_dir, suffix=".partial", delete=False) as partial:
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
        final = out_dir / f"{stem}.tar.gz"
        digest = sha_file(staged)
        if final.exists() and sha_file(final) != digest:
            raise FileExistsError(f"{final} has different contents. Choose a fresh output directory.")
        os.replace(staged, final)
        return final, digest
    finally:
        staged.unlink(missing_ok=True)


def build_one(arch: str, app_files: dict[str, bytes], app_modes: dict[str, int], version: str,
              out_dir: Path, scratch: Path, cache_dir: Path | None, node_tar_override: Path | None):
    spec = NODE_ARCHS[arch]
    node_tar = fetch_node_tar(arch, scratch, cache_dir, node_tar_override)
    files = dict(app_files)
    modes = dict(app_modes)
    node_member = f"{spec['dist']}/bin/node"
    lic_member = f"{spec['dist']}/LICENSE"
    found_node = False
    found_lic = False
    with tarfile.open(node_tar, "r:gz") as tar:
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
    files["TEHarness.command"] = MACOS_COMMAND.encode("utf-8")
    modes["TEHarness.command"] = 0o755
    files["MACOS.md"] = (ROOT / "docs/MACOS.md").read_bytes()
    modes["MACOS.md"] = 0o644

    manifest = {
        "product": "TEHarness",
        "version": version,
        "platform": spec["platform"],
        "node": NODE,
        "nodeDistSha256": spec["sha256"],
        "files": {name: sha(data) for name, data in sorted(files.items())},
    }
    files["release-manifest.json"] = (json.dumps(manifest, indent=2) + "\n").encode("utf-8")
    modes["release-manifest.json"] = 0o644

    stem = f"TEHarness-{version}-macos-{arch}"
    final, digest = write_reproducible_targz(out_dir, stem, files, modes)
    print(f"{digest}  {final.name}")


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--out", required=True, type=Path)
    parser.add_argument("--arch", choices=("arm64", "x64", "all"), default="all")
    parser.add_argument("--cache-dir", type=Path, help="Optional directory to cache pinned Node distributions")
    parser.add_argument("--node-tar", type=Path, help="Offline pinned Node tarball (only with single --arch)")
    args = parser.parse_args()
    if args.node_tar and args.arch == "all":
        raise SystemExit("--node-tar requires --arch arm64 or --arch x64")
    args.out.mkdir(parents=True, exist_ok=True)
    archs = ("arm64", "x64") if args.arch == "all" else (args.arch,)
    with tempfile.TemporaryDirectory(prefix="teharness-macos-build-") as tmp:
        scratch = Path(tmp)
        app_files, app_modes, version = pack_app(scratch)
        for arch in archs:
            build_one(arch, app_files, app_modes, version, args.out, scratch, args.cache_dir, args.node_tar)


if __name__ == "__main__":
    main()

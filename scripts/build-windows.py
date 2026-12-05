"""Build the portable Windows x64 ZIP from npm's actual release payload."""
import argparse
import hashlib
import json
import os
from pathlib import Path, PurePosixPath
import shutil
import subprocess
import tarfile
import tempfile
import urllib.request
import zipfile

ROOT = Path(__file__).resolve().parents[1]
NODE = "24.22.1"
NODE_DIST = f"node-v{NODE}-win-x64"
NODE_ZIP_SHA256 = "d2046d28c2c3dcd211ac5145c0bf30e2047ef9dfb306693c8c6e2eccd8b95fa5"


def sha(data):
    return hashlib.sha256(data).hexdigest()


def pack_app(scratch):
    # npm injects its own CLI path when invoked with npm run. Calling the JS
    # entry directly avoids batch-file argument interpolation on Windows.
    npm = os.environ.get("npm_execpath")
    if not npm:
        raise SystemExit("Run npm run package:windows -- --out <release-folder>")
    node = os.environ["npm_node_execpath"]
    pack_env = dict(
        os.environ,
        npm_config_logs_max="0",
        npm_config_update_notifier="false",
        npm_config_audit="false",
        npm_config_fund="false",
    )
    result = subprocess.check_output(
        [node, npm, "pack", "--ignore-scripts", "--json", "--pack-destination", str(scratch)],
        cwd=ROOT, env=pack_env, text=True,
    )
    meta, = json.loads(result)
    files = {}
    with tarfile.open(scratch / meta["filename"], "r:gz") as tar:
        for member in tar:
            path = PurePosixPath(member.name)
            if not member.isfile() or path.parts[0] != "package" or ".." in path.parts:
                raise ValueError(f"Unexpected npm entry {path}")
            name = path.relative_to("package").as_posix()
            if name.endswith((".orig", ".rej", ".bak", ".tmp")):
                raise ValueError(f"Forbidden backup or merge artifact in npm payload: {name}")
            files["app/" + name] = tar.extractfile(member).read()
    if {f["path"] for f in meta["files"]} != {n[4:] for n in files}:
        raise ValueError("npm inventory differs from packed files")
    return files, meta["version"]


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--out", required=True, type=Path)
    parser.add_argument("--node-zip", type=Path, help="Offline copy of the pinned Node distribution")
    parser.add_argument("--go", default="go", help="Go compiler for the Windows launcher")
    args = parser.parse_args()
    args.out.mkdir(parents=True, exist_ok=True)
    with tempfile.TemporaryDirectory(prefix="teharness-build-") as tmp:
        scratch = Path(tmp)
        files, version = pack_app(scratch)
        node_zip = args.node_zip
        if not node_zip:
            node_zip = scratch / (NODE_DIST + ".zip")
            url = f"https://nodejs.org/dist/v{NODE}/{NODE_DIST}.zip"
            with urllib.request.urlopen(url, timeout=90) as response, node_zip.open("wb") as target:
                shutil.copyfileobj(response, target)
        node_hash = hashlib.sha256()
        with node_zip.open("rb") as source:
            for chunk in iter(lambda: source.read(1024 * 1024), b""):
                node_hash.update(chunk)
        if node_hash.hexdigest() != NODE_ZIP_SHA256:
            raise ValueError("Node distribution failed its pinned SHA-256 check")
        with zipfile.ZipFile(node_zip) as archive:
            for name in ("node.exe", "LICENSE"):
                files["runtime/" + name] = archive.read(NODE_DIST + "/" + name)
        launcher = scratch / "TEHarness.exe"
        env = dict(os.environ, GOOS="windows", GOARCH="amd64", CGO_ENABLED="0", GOTOOLCHAIN="local")
        subprocess.run([args.go, "build", "-trimpath", "-buildvcs=false", "-ldflags=-s -w -buildid=",
                        "-o", str(launcher), str(ROOT / "packaging/windows/launcher.go")], env=env, check=True)
        files["TEHarness.exe"] = launcher.read_bytes()
        goroot = subprocess.check_output([args.go, "env", "GOROOT"], env=env, text=True).strip()
        go_license_candidates = [
            Path(goroot) / "LICENSE",
            Path(f"/usr/share/doc/golang-{Path(goroot).name.removeprefix('go-')}-go/copyright"),
            Path("/usr/share/doc/golang-go/copyright"),
        ]
        go_license = next((p for p in go_license_candidates if p.is_file()), None)
        if not go_license:
            raise FileNotFoundError(f"Could not find Go LICENSE under {goroot} or /usr/share/doc/golang*")
        files["licenses/Go-LICENSE"] = go_license.read_bytes()
        files["WINDOWS.md"] = (ROOT / "docs/WINDOWS.md").read_bytes()
        manifest = {
            "product": "TEHarness", "version": version, "platform": "win32-x64", "node": NODE,
            "go": subprocess.check_output([args.go, "env", "GOVERSION"], env=env, text=True).strip(),
            "files": {name: sha(data) for name, data in sorted(files.items())},
        }
        files["release-manifest.json"] = (json.dumps(manifest, indent=2) + "\n").encode()
        stem = f"TEHarness-{version}-windows-x64"
        # Fixed metadata and stable order make repeat builds byte-identical.
        with tempfile.NamedTemporaryFile(dir=args.out, suffix=".partial", delete=False) as partial:
            staged = Path(partial.name)
        try:
            with zipfile.ZipFile(staged, "w") as archive:
                for name, data in sorted(files.items()):
                    entry = zipfile.ZipInfo(stem + "/" + name, date_time=(1980, 1, 1, 0, 0, 0))
                    entry.create_system = 3
                    entry.external_attr = 0o100644 << 16
                    archive.writestr(entry, data, compress_type=zipfile.ZIP_DEFLATED, compresslevel=9)
            final = args.out / (stem + ".zip")
            digest = sha(staged.read_bytes())
            if final.exists() and sha(final.read_bytes()) != digest:
                raise FileExistsError(f"{final} has different contents. Choose a fresh output directory.")
            os.replace(staged, final)
            print(f"{digest}  {final.name}")
        finally:
            staged.unlink(missing_ok=True)


if __name__ == "__main__":
    main()

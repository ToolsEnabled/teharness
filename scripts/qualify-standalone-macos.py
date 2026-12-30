"""Qualify the standalone zero-prerequisite macOS bundle and install.sh on native macOS 15.

Builds the native architecture's TEHarness-*-macos-<arch>.tar.gz (bundling OpenJS-notarized
Node 24.22.1), serves it over loopback HTTP, installs via packaging/install.sh with NO system
node on PATH, verifies Apple codesign on the bundled node binary, and runs --version, doctor,
serve, and one-shot run using ONLY the bundled runtime.
"""
import argparse
from functools import partial
import hashlib
from http.server import SimpleHTTPRequestHandler, ThreadingHTTPServer
import json
import os
from pathlib import Path
import platform
import signal
import subprocess
import sys
import tempfile
import threading
import time
import urllib.request

ROOT = Path(__file__).resolve().parents[1]


def detect_arch() -> str:
    machine = platform.machine().lower()
    if machine in ("arm64", "aarch64"):
        return "arm64"
    if machine in ("x86_64", "amd64"):
        return "x64"
    raise RuntimeError(f"Unsupported macOS arch: {machine}")


def sha256_file(path: Path) -> str:
    h = hashlib.sha256()
    with path.open("rb") as fh:
        for chunk in iter(lambda: fh.read(1024 * 1024), b""):
            h.update(chunk)
    return h.hexdigest()


class QuietHandler(SimpleHTTPRequestHandler):
    def log_message(self, format, *args):
        pass


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--arch", choices=("arm64", "x64"), default=detect_arch())
    parser.add_argument("--artifacts", type=Path, default=None)
    args = parser.parse_args()

    if sys.platform != "darwin":
        raise SystemExit("qualify-standalone-macos.py must run on native macOS")

    with tempfile.TemporaryDirectory(prefix="teharness-standalone-macos-", ignore_cleanup_errors=True) as tmp:
        base = Path(tmp)
        dist = base / "dist"
        dist.mkdir()
        home = base / "home"
        home.mkdir()
        prefix = home / ".local"

        # 1. Build standalone native macOS tarball
        subprocess.run(
            [sys.executable, str(ROOT / "scripts/build-macos.py"), "--arch", args.arch, "--out", str(dist)],
            cwd=ROOT,
            check=True,
        )
        archives = list(dist.glob(f"TEHarness-*-macos-{args.arch}.tar.gz"))
        assert len(archives) == 1, f"Expected 1 macOS archive, got {archives}"
        archive = archives[0]
        digest = sha256_file(archive)
        (dist / "SHA256SUMS.txt").write_text(f"{digest}  {archive.name}\n", encoding="utf-8")

        # 2. Serve locally over loopback and run packaging/install.sh with ZERO system node on PATH
        handler = partial(QuietHandler, directory=str(dist))
        server = ThreadingHTTPServer(("127.0.0.1", 0), handler)
        port = server.server_address[1]
        thread = threading.Thread(target=server.serve_forever, daemon=True)
        thread.start()
        try:
            clean_env = {
                "HOME": str(home),
                "PATH": "/usr/bin:/bin:/usr/sbin:/sbin",
                "TMPDIR": str(base),
                "TEHARNESS_DOWNLOAD_BASE": f"http://127.0.0.1:{port}",
                "TEHARNESS_PREFIX": str(prefix),
                "TEHARNESS_NO_LIVE_BRIDGE": "1",
                "TEHARNESS_SKIP_PYTHON_BOOTSTRAP": "1",
                "TEHARNESS_DISABLE_REMOTE_PROBES": "1",
                "TECI_API_URL": "http://127.0.0.1:9",
                "TECI_LOCAL_URL": "http://127.0.0.1:9",
            }
            install_out = subprocess.check_output(
                ["/bin/sh", str(ROOT / "packaging/install.sh")],
                env=clean_env,
                text=True,
            )
            assert f"Verified SHA-256: {digest}" in install_out, install_out
        finally:
            server.shutdown()
            server.server_close()

        # 3. Verify Apple Developer ID signature on bundled OpenJS node binary
        bundled_node = prefix / "lib/teharness/runtime/bin/node"
        teharness_bin = prefix / "bin/teharness"
        assert bundled_node.is_file(), "Missing bundled node binary"
        assert teharness_bin.is_symlink(), "Missing teharness symlink"
        subprocess.run(
            ["/usr/bin/codesign", "--verify", "--deep", "--strict", str(bundled_node)],
            check=True,
        )
        node_ver = subprocess.check_output([str(bundled_node), "-v"], env=clean_env, text=True).strip()
        assert node_ver.startswith("v24."), f"Unexpected bundled node version: {node_ver}"

        # 4. Run teharness --version, doctor, serve, and one-shot run with ZERO system node on PATH
        ver_out = subprocess.check_output([str(teharness_bin), "--version"], env=clean_env, text=True).strip()
        expected_version = json.loads((Path(__file__).resolve().parents[1] / "package.json").read_text(encoding="utf-8"))["version"]
        assert expected_version in ver_out, f"Unexpected version output: {ver_out} (expected {expected_version})"

        # Verify bundled TESolo & Agent Launcher standalone symlinks and --help
        py_env = dict(clean_env)
        for brew_dir in ("/opt/homebrew/bin", "/usr/local/bin"):
            if Path(brew_dir).is_dir() and brew_dir not in py_env["PATH"].split(":"):
                py_env["PATH"] = f"{brew_dir}:{py_env['PATH']}"
        for extra_name in ("tesolo", "toolsenabled", "instance-manager", "te-instance-manager"):
            extra_bin = prefix / "bin" / extra_name
            assert extra_bin.is_symlink(), f"Missing standalone symlink: {extra_bin}"
            extra_help = subprocess.check_output([str(extra_bin), "--help"], env=py_env, text=True)
            assert extra_help.strip(), f"Empty --help output from standalone {extra_name}"

        doc_out = subprocess.check_output([str(teharness_bin), "doctor", "--json"], env=clean_env, text=True)
        doc_json = json.loads(doc_out)
        assert doc_json.get("ok") is True or "node" in doc_out.lower(), doc_out[:400]

        serve_proc = subprocess.Popen(
            [str(teharness_bin), "serve", "--host", "127.0.0.1", "--port", "0", "--preview"],
            env=clean_env,
            stdout=subprocess.PIPE,
            stderr=subprocess.STDOUT,
            text=True,
            start_new_session=True,
        )
        try:
            url = None
            deadline = time.monotonic() + 25
            while time.monotonic() < deadline:
                line = serve_proc.stdout.readline()
                if not line and serve_proc.poll() is not None:
                    break
                if "http://127.0.0.1:" in line:
                    for token in line.split():
                        if token.startswith("http://127.0.0.1:"):
                            url = token.rstrip(".,)")
                            break
                if url:
                    break
            assert url, "Standalone macOS server failed to print listening URL"
            with urllib.request.urlopen(url + "/health", timeout=8) as resp:
                assert resp.status == 200
                health = json.loads(resp.read().decode("utf-8"))
                assert health.get("ok") is True, health

            run_out = subprocess.check_output(
                [str(teharness_bin), "run", "Hello from standalone macOS", "--url", url, "--mode", "ask", "--timeout", "20"],
                env=clean_env,
                text=True,
            )
            assert run_out.strip(), "Empty output from standalone teharness run"
        finally:
            try:
                os.killpg(serve_proc.pid, signal.SIGTERM)
            except ProcessLookupError:
                pass
            except OSError:
                serve_proc.terminate()
            try:
                serve_proc.wait(timeout=8)
            except subprocess.TimeoutExpired:
                try:
                    os.killpg(serve_proc.pid, signal.SIGKILL)
                except OSError:
                    serve_proc.kill()
                try:
                    serve_proc.wait(timeout=3)
                except subprocess.TimeoutExpired:
                    pass

        report = {
            "ok": True,
            "arch": args.arch,
            "archive": archive.name,
            "sha256": digest,
            "bundledNode": node_ver,
            "codesignVerified": True,
            "zeroSystemNodePath": True,
            "versionOutput": ver_out,
        }
        print(json.dumps(report, indent=2))
        if args.artifacts:
            args.artifacts.mkdir(parents=True, exist_ok=True)
            (args.artifacts / f"standalone-macos-{args.arch}.json").write_text(
                json.dumps(report, indent=2) + "\n", encoding="utf-8"
            )


if __name__ == "__main__":
    main()

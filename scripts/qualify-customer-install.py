"""Run the shipped npm commands in a fresh installation on each native host."""
import hashlib
import json
import os
from pathlib import Path
import platform
import re
import shutil
import subprocess
import time
from urllib.request import Request, urlopen

work = Path(os.environ["RUNNER_TEMP"])
package = work / "customer-package"
archive, = package.glob("*.tgz")
digest, expected_name = (package / "SHA256SUMS.txt").read_text().split()
assert expected_name == archive.name
assert hashlib.sha256(archive.read_bytes()).hexdigest() == digest
prefix = work / "TEHarness npm prefix"
env = dict(os.environ, TEHARNESS_STATE_DIR=str(work / "TEHarness state"),
           npm_config_cache=str(work / "TEHarness npm cache"))
windows = os.name == "nt"
npm = "npm.cmd" if windows else "npm"
subprocess.run([npm, "install", "--global", "--prefix", str(prefix), "--offline",
                "--no-audit", "--no-fund", str(archive)], env=env, check=True)
cli = str(prefix / ("teharness.cmd" if windows else "bin/teharness"))
version = subprocess.check_output([cli, "--version"], text=True, env=env).strip()
expected_version = json.loads((Path(__file__).resolve().parents[1] / "package.json").read_text(encoding="utf-8"))["version"]
assert expected_version in version, (expected_version, version)
for extra_name in ("tesolo", "toolsenabled", "instance-manager", "te-instance-manager"):
    extra_cli = str(prefix / (f"{extra_name}.cmd" if windows else f"bin/{extra_name}"))
    assert Path(extra_cli).exists(), f"Missing installed bundled command: {extra_cli}"
    extra_out = subprocess.check_output([extra_cli, "--help"], text=True, env=env)
    assert extra_out.strip(), f"Empty --help output from {extra_name}"
log_path = work / "installed-server.log"
with log_path.open("w") as log:
    server = subprocess.Popen([cli, "serve", "--live", "--host", "127.0.0.1", "--port", "0"],
                              env=env, stdout=log, stderr=subprocess.STDOUT)
    try:
        for _ in range(300):
            match = re.search(r"http://127\.0\.0\.1:\d+", log_path.read_text(errors="replace"))
            if match or server.poll() is not None:
                break
            time.sleep(0.1)
        assert match and server.poll() is None, log_path.read_text(errors="replace")
        # A new install requires operator sign-in; the token is in the install's private state folder.
        token = (work / "TEHarness state" / "operator-token").read_text().strip()
        def read(path):
            req = Request(match[0] + path, headers={"Authorization": "Bearer " + token} if path.startswith("/api/") else {})
            with urlopen(req, timeout=12) as response:
                return response.read()
        assert json.loads(read("/health"))["ok"] is True
        assert b"TEHarness" in read("/")
        state = json.loads(read("/api/state"))
        assert isinstance(state, dict) and state
        print(platform.platform(), platform.machine(), version, digest)
    finally:
        if server.poll() is None:
            if windows:
                subprocess.run(["taskkill", "/PID", str(server.pid), "/T", "/F"], check=True)
            else:
                server.terminate()
        server.wait(timeout=15)

# Exercise the installed modules and CLI with a provider fixture, then read its result after restart.
installed = (prefix if windows else prefix / "lib") / "node_modules" / "@toolsenabled" / "teharness"
fixture_tests = work / "customer-worker-fixture" / "tests"
fixture_tests.mkdir(parents=True)
source_tests = Path(__file__).resolve().parents[1] / "tests"
for filename in ("fixture-resources.mjs", "test_installed_worker.mjs"):
    shutil.copyfile(source_tests / filename, fixture_tests / filename)
if windows:
    # Directory junctions work without Windows developer mode or elevation.
    subprocess.run(["cmd.exe", "/d", "/c", "mklink", "/J", str(fixture_tests.parent / "server"),
                    str(installed / "server")], check=True)
else:
    (fixture_tests.parent / "server").symlink_to(installed / "server", target_is_directory=True)
subprocess.run(["node", "--test", str(fixture_tests / "test_installed_worker.mjs")],
               env={**env, "TEHARNESS_TEST_CLI": str(installed / "bin" / "teharness.mjs")}, check=True)

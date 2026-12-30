#!/usr/bin/env python3
"""Qualify an offline TEHarness npm install with native macOS PTYs, processes and Safari."""
import argparse
import base64
from contextlib import contextmanager
import hashlib
import json
import os
from pathlib import Path
import platform
import re
import shutil
import socket
import subprocess
import sys
import tempfile
import time
import urllib.error
import urllib.request

from macos_desktop_probe import github_hosted_mac, qualify_browser_launch, qualify_terminal_app

ROOT = Path(__file__).resolve().parents[1]
ELEMENT = "element-6066-11e4-a52e-4f735466cecf"
HTTP = urllib.request.build_opener(urllib.request.ProxyHandler({}))


# The fresh hub requires operator sign-in: its token is read from the hub's private state folder.
HUB_AUTH = {"url": None, "token": None}


def read_hub_token(state_dir):
    try:
        value = (Path(state_dir) / "operator-token").read_text().strip()
    except OSError:
        return None
    return value if re.fullmatch(r"thop_[A-Za-z0-9_-]{43}", value) else None


def signed_in(url):
    """A one-time browser sign-in address for the hub page."""
    return request(url + "/api/operator/login-code", "POST")["url"] if HUB_AUTH["token"] else url + "/"


def request(url, method="GET", body=None, timeout=15):
    data = json.dumps(body).encode() if body is not None else None
    headers = {"Content-Type": "application/json"}
    if HUB_AUTH["token"] and HUB_AUTH["url"] and url.startswith(HUB_AUTH["url"] + "/"):
        headers["Authorization"] = "Bearer " + HUB_AUTH["token"]
    req = urllib.request.Request(url, data=data, method=method, headers=headers)
    try:
        with HTTP.open(req, timeout=timeout) as response:
            return json.load(response)
    except urllib.error.HTTPError as error:
        raise RuntimeError(f"{method} {url} returned {error.code}: {error.read(3000).decode(errors='replace')}") from error


def wait_for(check, description, seconds=30, *, process=None):
    deadline = time.monotonic() + seconds
    last = None
    while time.monotonic() < deadline:
        if process is not None and process.poll() is not None:
            raise RuntimeError(f"{description}: process exited {process.returncode}; check the process log")
        try:
            value = check()
            if value:
                return value
        except (OSError, RuntimeError, ValueError) as error:
            last = error
        time.sleep(0.2)
    raise RuntimeError(f"Timed out waiting for {description}. {last or ''}")


@contextmanager
def service(argv, env, cwd, log):
    with log.open("wb") as output:
        process = subprocess.Popen(argv, cwd=cwd, env=env, stdin=subprocess.DEVNULL, stdout=output, stderr=subprocess.STDOUT)
        try:
            yield process
        finally:
            if process.poll() is None:
                process.terminate()
                try:
                    process.wait(timeout=12)
                except subprocess.TimeoutExpired:
                    process.kill()
                    process.wait()


def run(argv, env, cwd, output, timeout=120):
    with output.open("wb") as log:
        proc = subprocess.run(argv, cwd=cwd, env=env, stdin=subprocess.DEVNULL, stdout=log, stderr=subprocess.STDOUT,
                              timeout=timeout, check=False)
    if proc.returncode != 0:
        try:
            tail = output.read_text(encoding="utf-8", errors="replace").splitlines()[-60:]
            if tail:
                sys.stderr.write(f"--- tail of {output} (exit {proc.returncode}) ---\n" + "\n".join(tail) + "\n--- end tail ---\n")
                sys.stderr.flush()
        except OSError:
            pass
        raise subprocess.CalledProcessError(proc.returncode, argv)


def safari(url, env, workspace, artifacts):
    driver = "/usr/bin/safaridriver"
    if not Path(driver).is_file():
        raise RuntimeError("Native Safari WebDriver is unavailable at /usr/bin/safaridriver")
    # Remote Automation is authorized for the logged-in macOS account. Safari uses an isolated automation window.
    driver_env = {**env, "HOME": str(Path.home())}
    last_error = None
    for attempt in range(1, 4):
        with socket.socket() as sock:
            sock.bind(("127.0.0.1", 0))
            port = sock.getsockname()[1]
        endpoint = f"http://127.0.0.1:{port}"
        log_path = artifacts / (f"safaridriver-try{attempt}.log" if attempt > 1 else "safaridriver.log")
        try:
            with service([driver, "--port", str(port)], driver_env, workspace, log_path) as process:
                def ready():
                    # Safari serves W3C /status on current macOS releases.
                    return request(endpoint + "/status", timeout=2)
                wait_for(ready, "Safari WebDriver startup", process=process)
                try:
                    info = request(endpoint + "/session", "POST", {"capabilities": {"alwaysMatch": {"browserName": "safari"}}},
                                   timeout=75)["value"]
                except Exception as error:
                    last_error = error
                    if attempt < 3:
                        time.sleep(2.0)
                        continue
                    raise RuntimeError(f"Safari could not create an automation session after {attempt} attempts. Check Remote Automation and the "
                                       f"runner's graphical login session. {error}") from error
                return _run_safari_session(url, workspace, artifacts, endpoint, info)
        except RuntimeError:
            if attempt >= 3:
                raise
            time.sleep(2.0)
    raise RuntimeError(f"Safari could not create an automation session. {last_error}")


def _run_safari_session(url, workspace, artifacts, endpoint, info):
    if True:
        session = endpoint + "/session/" + info["sessionId"]
        try:
            caps = info["capabilities"]
            if str(caps.get("browserName", "")).lower() != "safari":
                raise RuntimeError(f"Unexpected WebDriver browser {caps.get('browserName')!r}")
            result = {key: caps.get(key) for key in ("browserName", "browserVersion", "platformName")}
            (artifacts / "safari.json").write_text(json.dumps(result, indent=2) + "\n")
            def call(path, method="GET", body=None):
                return request(session + path, method, body)["value"]
            def element(selector):
                return call("/element", "POST", {"using": "css selector", "value": selector})[ELEMENT]
            def script(code):
                return call("/execute/sync", "POST", {"script": code, "args": []})
            lead = request(url + "/api/leads", "POST", {"name": "Safari qualification", "workspace": str(workspace),
                                                       "mode": "READ", "provider": "claude"})["lead"]
            request(url + "/api/settings", "POST", {"activeLeadId": lead["id"], "execMode": "preview"})
            call("/url", "POST", {"url": signed_in(url)})
            # The page is the TUI on a canvas. Its screen is read as rows of text; keys and clicks go in as a person's would.
            rows = "const rows = teharnessScreen.buf.grid.map(row => row.map(cell => cell.ch || ' ').join(''));"

            def shows(text):
                return script(f"{rows} return rows.some(row => row.includes({json.dumps(text)}))")

            def press(*keys):
                call("/actions", "POST", {"actions": [{"type": "key", "id": "keyboard", "actions": [
                    {"type": kind, "value": key} for key in keys for kind in ("keyDown", "keyUp")]}]})

            wait_for(lambda: shows("Safari qualification"), "active lead in Safari")
            message = "Safari preview verification"
            press(*message)
            wait_for(lambda: shows(message), "typed text in Safari")
            press("\ue007")
            def posted():
                messages = request(url + "/api/leads/" + lead["id"] + "/messages?limit=40")["messages"]
                return sum(row.get("role") == "user" and row.get("text") == message for row in messages)
            wait_for(posted, "the message on the hub")
            if posted() != 1:
                raise RuntimeError("Safari submission did not produce exactly one matching user message")
            x, y = script(rows + """ const box = document.querySelector('canvas').getBoundingClientRect();
                let r = rows.findIndex((row, idx) => idx < 3 && row.includes('Workers'));
                if (r < 0) r = rows.findIndex(row => row.includes('Workers'));
                return [box.left + (rows[r].indexOf('Workers') + 2) * box.width / rows[r].length, box.top + (r + 0.5) * box.height / rows.length].map(Math.round)""")
            call("/actions", "POST", {"actions": [{"type": "pointer", "id": "mouse", "parameters": {"pointerType": "mouse"}, "actions": [
                {"type": "pointerMove", "duration": 0, "x": x, "y": y}, {"type": "pointerDown", "button": 0}, {"type": "pointerUp", "button": 0}]}]})
            wait_for(lambda: shows("WORKER DAG") or shows("WORKER INSPECTOR"), "Workers tab in Safari")
            result.update(leadSelected=True, messagePostedOnce=True, workersTabOpened=True)
            (artifacts / "safari.json").write_text(json.dumps(result, indent=2) + "\n")
        except Exception:
            try:
                (artifacts / "safari-failure.png").write_bytes(base64.b64decode(request(session + "/screenshot")["value"]))
            except Exception as error:
                print(f"Safari screenshot unavailable: {error}", file=sys.stderr)
            raise
        finally:
            request(session, "DELETE")


def qualify(args, artifacts, report, work):
    system = platform.system()
    hosted_desktop = args.component in ("desktop", "chromium") or (args.component == "all" and github_hosted_mac())
    if hosted_desktop and not github_hosted_mac():
        raise RuntimeError("Desktop launches require a disposable GitHub-hosted macOS runner")
    if system != "Darwin" and not (args.portable_smoke and args.component in ("core", "launcher", "worker") and system == "Linux"):
        raise RuntimeError("Native macOS is required. Use --portable-smoke with core, launcher or worker on Linux.")
    node, npm = shutil.which("node"), shutil.which("npm")
    if not node or not npm:
        raise RuntimeError("Node.js 20+ and npm are required")
    private_home = work / "home"
    private_home.mkdir()
    # Keep provider credentials, npm configuration and proxy configuration outside the test process.
    env = {key: os.environ[key] for key in ("PATH", "TMPDIR", "LANG", "LC_CTYPE") if key in os.environ}
    env.update(HOME=str(private_home), XDG_STATE_HOME=str(work / "local-state"), XDG_CONFIG_HOME=str(work / "config"),
               TEHARNESS_STATE_DIR=str(work / "hub-state"), TEHARNESS_EXEC_MODE="preview",
               TEHARNESS_NO_LIVE_BRIDGE="1", TEHARNESS_DISABLE_REMOTE_PROBES="1",
               TECI_API_URL="http://127.0.0.1:9", TECI_LOCAL_URL="http://127.0.0.1:9", TERM="xterm-256color",
               NPM_CONFIG_CACHE=str(work / "cache"), NPM_CONFIG_USERCONFIG=os.devnull, NPM_CONFIG_OFFLINE="true",
               NPM_CONFIG_UPDATE_NOTIFIER="false", NODE_BIN=node, PYTHONDONTWRITEBYTECODE="1")
    runtime = json.loads(subprocess.check_output([node, "-p", "JSON.stringify({platform:process.platform,arch:process.arch,version:process.versions.node})"],
                                                 env=env, cwd=work))
    report.update(system=system, machine=platform.machine(), runtime=runtime)
    if system == "Darwin":
        report["swVers"] = subprocess.check_output(["/usr/bin/sw_vers"], text=True, env=env).strip()
    if int(runtime["version"].split(".")[0]) < 20:
        raise RuntimeError("Node.js 20 or newer is required")
    if system == "Darwin" and (runtime["platform"] != "darwin" or
                               runtime["arch"] != {"arm64": "arm64", "x86_64": "x64"}.get(platform.machine())):
        raise RuntimeError("The selected Node runtime does not match the native runner architecture")
    stage = report["stages"]
    if args.tarball:
        tarball = args.tarball.resolve(strict=True)
    else:
        run([npm, "pack", "--offline", "--ignore-scripts", "--json", "--pack-destination", str(work)],
            env, ROOT, artifacts / "npm-pack.json")
        tarball = work / json.loads((artifacts / "npm-pack.json").read_text())[0]["filename"]
    report["packageSha256"] = hashlib.sha256(tarball.read_bytes()).hexdigest()
    prefix = work / "installed prefix"
    run([npm, "install", "--global", "--offline", "--prefix", str(prefix), "--ignore-scripts", "--no-audit",
         "--no-fund", str(tarball)], env, work, artifacts / "npm-install.log")
    cli = prefix / "bin" / "teharness"
    package = cli.resolve(strict=True).parents[1]
    run([cli, "--version"], env, work, artifacts / "version.log")
    stage["installed"] = True
    if args.component in ("launcher", "worker", "all"):
        tests = work / "worker-fixture" / "tests"
        tests.mkdir(parents=True)
        (tests.parent / "server").symlink_to(package / "server", target_is_directory=True)
        for name in ("fixture-resources.mjs", "test_installed_worker.mjs"):
            shutil.copyfile(ROOT / "tests" / name, tests / name)
        fixture = tests / "test_installed_worker.mjs"
        fixture_env = {**env, "TEHARNESS_TEST_CLI": str(cli.resolve(strict=True))}
        run([node, "--test", "--test-name-pattern", "^installed provider driver ", fixture],
            fixture_env, work, artifacts / "launcher.tap", timeout=30)
        stage["nativeWorkerLauncherFixture"] = True
        if args.component == "launcher":
            return
        run([node, "--test", "--test-name-pattern", "^installed worker CLI ", fixture],
            fixture_env, work, artifacts / "worker.tap", timeout=60)
        stage["nativeWorkerFixture"] = True
        if args.component == "worker":
            return
    hub_log = artifacts / "hub.log"
    hub_env = env.copy()
    command = [cli, "serve", "--host", "127.0.0.1", "--port", "0"]
    if hosted_desktop:
        hub_env["TEHARNESS_BROWSER_RECEIPT"] = str(artifacts / "browser-requests.jsonl")
        command = [node, "--require", ROOT / "scripts/macos-browser-requests.cjs", *command]
    with service(command, hub_env, work, hub_log) as hub:
        def address():
            match = re.search(r"TEHarness GUI: (http://127\.0\.0\.1:\d+)", hub_log.read_text(errors="replace"))
            return match.group(1) if match else None
        url = wait_for(address, "the installed hub's ephemeral address", process=hub)
        HUB_AUTH.update(url=url, token=read_hub_token(work / "hub-state"))
        health = request(url + "/health")
        if health.get("ok") is not True or health.get("execMode") != "preview":
            raise RuntimeError("The installed hub failed /health")
        (artifacts / "health.json").write_text(json.dumps({key: health.get(key) for key in
                                                ("ok", "service", "version", "execMode", "storeHealthy")}, indent=2) + "\n")
        stage["health"] = True
        if args.component in ("core", "all"):
            # The tests import their sibling product directories. Run them against the installed package.
            tests = work / "tests"
            shutil.copytree(ROOT / "tests", tests)
            for name in ("server", "tui", "web", "desktop", "bin"):
                (work / name).symlink_to(package / name, target_is_directory=True)
            run([node, "--test", "--test-name-pattern", "native watchdog retains|native macOS ps|R25 heartbeat",
                 tests / "test_lead_watchdog.mjs", tests / "test_doctor_no_false_kills.mjs"],
                env, work, artifacts / "watchdog.tap")
            stage["watchdog"] = True
            run([node, "--test", tests / "test_tui_worker_rows.mjs"], env, work, artifacts / "unicode-workers.tap")
            run([sys.executable, ROOT / "tests/test_tui_pty.py", package / "tui/teharness-tui.mjs"],
                {**env, "TEHARNESS_URL": url}, work, artifacts / "terminal.log", timeout=420)
            stage["terminal"] = True
        if hosted_desktop:
            if args.component != "chromium":
                qualify_terminal_app(cli, url, env, work, artifacts, run, wait_for, stage)
            qualify_browser_launch(cli, url, env, work, artifacts, run, wait_for, stage, chromium=args.component == "chromium")
        if args.component in ("safari", "all"):
            safari(url, env, work, artifacts)
            stage["safari"] = True


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--artifacts", type=Path, required=True, help="new or empty directory for receipts and diagnostics")
    parser.add_argument("--tarball", type=Path, help="existing npm tarball, defaults to packing this checkout offline")
    parser.add_argument("--component", choices=["core", "launcher", "worker", "safari", "desktop", "chromium", "all"], default="all",
                        help="desktop launches Terminal.app and the normal browser on disposable hosted Mac runners; "
                             "all includes desktop on those runners")
    parser.add_argument("--portable-smoke", action="store_true", help="allow core, launcher or worker checks on Linux")
    args = parser.parse_args()
    artifacts = args.artifacts.resolve()
    artifacts.mkdir(parents=True, exist_ok=True)
    if any(artifacts.iterdir()):
        parser.error("choose an empty artifacts directory")
    report = {"component": args.component, "stages": {}, "ok": False}
    @contextmanager
    def work_directory(prefix):
        tmp = Path(tempfile.mkdtemp(prefix=prefix))
        try:
            yield tmp
        finally:
            for attempt in range(8):
                try:
                    shutil.rmtree(tmp)
                    break
                except FileNotFoundError:
                    break
                except OSError:
                    if attempt == 7:
                        shutil.rmtree(tmp, ignore_errors=True)
                        break
                    time.sleep(0.25)

    try:
        with work_directory("teharness qualification ") as tmp:
            qualify(args, artifacts, report, tmp)
        report["ok"] = True
    except Exception as error:
        report["error"] = str(error)
        print(report["error"], file=sys.stderr)
    finally:
        (artifacts / "result.json").write_text(json.dumps(report, indent=2) + "\n")
    return 0 if report["ok"] else 1


if __name__ == "__main__":
    sys.exit(main())

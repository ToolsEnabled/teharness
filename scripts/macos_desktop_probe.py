"""Observe TEHarness on the disposable runner's Terminal.app and Launch Services."""
import json
import os
from pathlib import Path
import shlex
import signal
import subprocess
import sys
import time


def github_hosted_mac():
    return (sys.platform == "darwin" and os.environ.get("GITHUB_ACTIONS") == "true"
            and os.environ.get("RUNNER_OS") == "macOS" and os.environ.get("RUNNER_ENVIRONMENT") == "github-hosted")


def terminal_child(cli, url, config, receipt):
    # This process inherits Terminal.app's actual stdin, stdout, and stderr.
    import termios

    observed = {"ok": False, "terminalProgram": os.environ.get("TERM_PROGRAM", "")}
    child = None
    before = None
    try:
        if observed["terminalProgram"] != "Apple_Terminal":
            raise RuntimeError("The .command file did not run under Terminal.app")
        if not all(os.isatty(fd) for fd in (0, 1, 2)) or len({os.ttyname(fd) for fd in (0, 1, 2)}) != 1:
            raise RuntimeError("Terminal.app did not provide one real TTY on all three standard streams")
        before = termios.tcgetattr(0)
        if not before[3] & termios.ICANON:
            raise RuntimeError("The host terminal did not start in canonical mode")
        observed["tty"] = os.ttyname(0)
        observed["foreground"] = os.tcgetpgrp(0) == os.getpgrp()
        if not observed["foreground"]:
            raise RuntimeError("The .command file did not own its terminal's foreground process group")
        env = json.loads(config.read_text())
        child = subprocess.Popen([cli, "tui", "--url", url], env=env, cwd=config.parent)
        deadline = time.monotonic() + 20
        while termios.tcgetattr(0)[3] & termios.ICANON:
            if child.poll() is not None or time.monotonic() >= deadline:
                raise RuntimeError(f"The installed interactive TUI did not enter raw mode (exit {child.poll()})")
            time.sleep(0.05)
        observed["rawMode"] = True
        child.send_signal(signal.SIGTERM)
        observed["exitCode"] = child.wait(timeout=10)
        observed["restoredTermios"] = termios.tcgetattr(0) == before
        if observed["exitCode"] != 0 or not observed["restoredTermios"]:
            raise RuntimeError("The installed TUI did not exit successfully and restore the original terminal attributes")
        observed["ok"] = True
    except Exception as error:
        observed["error"] = str(error)
    finally:
        if child is not None and child.poll() is None:
            child.kill()
            child.wait()
        if before is not None and not observed.get("restoredTermios"):
            termios.tcsetattr(0, termios.TCSANOW, before)
        pending = receipt.with_suffix(".tmp")
        pending.write_text(json.dumps(observed, indent=2) + "\n")
        pending.replace(receipt)
    return 0 if observed["ok"] else 1


def qualify_terminal_app(cli, url, env, work, artifacts, run, wait_for, stage):
    if not github_hosted_mac():
        raise RuntimeError("Desktop launches require a disposable GitHub-hosted macOS runner")
    config = work / "terminal-env.json"
    config.write_text(json.dumps(env))
    config.chmod(0o600)
    receipt = artifacts / "terminal-app.json"
    command = work / "TEHarness qualification.command"
    command.write_text("#!/bin/sh\nexec " + shlex.join([
        sys.executable, str(Path(__file__).resolve()), str(cli), url, str(config), str(receipt)
    ]) + "\n")
    command.chmod(0o700)
    run(["/usr/bin/open", "-g", "-b", "com.apple.Terminal", command], env, work,
        artifacts / "terminal-open.log", timeout=15)
    wait_for(receipt.is_file, "the launched Terminal.app command's receipt", seconds=50)
    result = json.loads(receipt.read_text())
    if not result.get("ok"):
        raise RuntimeError("Terminal.app: " + result.get("error", "check terminal-app.json"))
    stage["terminalApp"] = True

def qualify_browser_launch(cli, url, env, work, artifacts, run, wait_for, stage, chromium=False):
    if not github_hosted_mac():
        raise RuntimeError("Desktop launches require a disposable GitHub-hosted macOS runner")
    opener = artifacts / "opener.jsonl"
    # The hub is on this computer, as after a plain `teharness app`: the browser opens the hub's own page.
    launch_env = {**env, "HOME": str(Path.home()), "TEHARNESS_LAUNCH_RECEIPT": str(opener),
                  "TEHARNESS_APP": "chromium" if chromium else "browser",
                  "NODE_OPTIONS": "--require=" + json.dumps(str(Path(__file__).with_name("macos-browser-requests.cjs")))}
    run([cli, "app", "--port", url.rsplit(":", 1)[1]], launch_env, work, artifacts / "app-launch.log", timeout=25)
    launches = [json.loads(line) for line in opener.read_text().splitlines()]
    starts = [event for event in launches if event["event"] == "start"]
    expected_mode = "app-window" if chromium else "url"
    if len(starts) != 1 or starts[0]["mode"] != expected_mode:
        raise RuntimeError(f"Expected exactly one {expected_mode} launch, observed {starts}")
    traffic = artifacts / "browser-requests.jsonl"
    required = {"/", "/theme.js", "/api/events"}   # the page, its files, and what the hub sends it once it is signed in

    def opened():
        browsers = {}
        if traffic.is_file():
            for line in traffic.read_text().splitlines():
                event = json.loads(line)
                browsers.setdefault(event["browser"], set()).add(event["path"])
        return next((name for name, paths in browsers.items() if paths >= required), None)

    browser = wait_for(opened, "browser navigation, the page's files and its connection to the hub", seconds=50)
    if chromium and browser not in {"Chromium", "Edge"}:
        raise RuntimeError(f"Requested Chromium but observed {browser}")
    (artifacts / "launch-services.json").write_text(json.dumps({
        "browser": browser, "launch": starts[0], "installedGuiRequests": sorted(required),
    }, indent=2) + "\n")
    stage["chromiumAppWindow" if chromium else "appLaunchServices"] = True


if __name__ == "__main__":
    sys.exit(terminal_child(sys.argv[1], sys.argv[2], Path(sys.argv[3]), Path(sys.argv[4])))

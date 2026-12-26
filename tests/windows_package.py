"""Exercise a completed ZIP through its Windows executable, console, GUI and API."""
import argparse
from contextlib import contextmanager, ExitStack
import hashlib
import http.client
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
import json
import os
from pathlib import Path
import re
import shutil
import signal
import subprocess
import sys
import tempfile
import threading
import time
import urllib.error
import urllib.request
from urllib.parse import urlparse
import zipfile

from winpty import PtyProcess


def wait_until(check, label, seconds=20):
    deadline = time.monotonic() + seconds
    while time.monotonic() < deadline:
        value = check()
        if value:
            return value
        time.sleep(0.05)
    raise TimeoutError(label)


@contextmanager
def terminal(argv, env, cwd):
    is_serve = len(argv) > 1 and str(argv[1]) == "serve"
    proc = PtyProcess.spawn([str(arg) for arg in argv], env=env, cwd=str(cwd), dimensions=(36, 160))
    output = []
    def drain():
        try:
            while True:
                output.append(proc.read(8192))
        except (EOFError, OSError, ValueError):
            pass
    reader = threading.Thread(target=drain, daemon=True)
    reader.start()
    try:
        yield proc, lambda: "".join(output)
    except Exception:
        print("Console tail:", ascii("".join(output)[-2200:]))
        raise
    finally:
        try:
            if proc.isalive():
                proc.write("\x03" if is_serve else "\x1b[27;5u")
            wait_until(lambda: not proc.isalive(),
                       f"{'Ctrl+C' if is_serve else 'Ctrl+Esc'} did not exit the packaged program")
            assert proc.exitstatus == 0, f"Exit {proc.exitstatus}: {''.join(output)[-350:]}"
        finally:
            proc.close(force=True)
            reader.join(timeout=2)


# Operator sign-in (server/lib/operator-auth.mjs): every /api/* call needs the hub's token, which the hub
# keeps in its state folder. Hubs started here are remembered by address with the folder they use.
HUB_TOKENS = {}


def remember_hub(url, state_dir):
    token = (Path(state_dir) / "operator-token").read_text(encoding="utf-8").strip()
    assert re.fullmatch(r"thop_[A-Za-z0-9_-]{43}", token), "the hub wrote no operator token"
    HUB_TOKENS[urlparse(url).netloc] = token
    return token


def auth_headers(url):
    token = HUB_TOKENS.get(urlparse(url).netloc)
    return {"Authorization": "Bearer " + token} if token else {}


def request(url, payload=None):
    data = None if payload is None else json.dumps(payload).encode()
    req = urllib.request.Request(url, data, headers={"Content-Type": "application/json", **auth_headers(url)})
    with urllib.request.urlopen(req, timeout=8) as response:
        return json.load(response)


def refused_without_token(url):
    try:
        urllib.request.urlopen(url + "/api/state", timeout=8)
    except urllib.error.HTTPError as error:
        return error.code == 401
    return False


def ensure_preview_leads(url, workspace, minimum=2):
    state = request(url + "/api/state")
    leads = list(state.get("leads") or [])
    while len(leads) < minimum:
        idx = len(leads) + 1
        created = request(url + "/api/leads", {
            "name": f"Windows verification lead {idx}",
            "workspace": str(workspace),
            "mode": "READ",
            "provider": "claude" if idx % 2 else "codex",
        })
        leads.append(created["lead"])
    if leads and not state.get("activeLeadId"):
        request(url + "/api/settings", {"activeLeadId": leads[0]["id"], "execMode": "preview"})
    return leads


def check_unicode_editing(tui, url):
    cases = [
        ("Accent e\u0301", ["\x7f", "Z"], "Accent Z"),
        ("Left A\U0001f9ea", ["\x1b[D", "X"], "Left AX\U0001f9ea"),
        ("Delete \U0001f9eaB", ["\x1b[D", "\x1b[D", "\x1b[3~"], "Delete B"),
        ("Right A\U0001f9eaB", ["\x1b[D", "\x1b[D", "\x1b[C", "X"], "Right A\U0001f9eaXB"),
        ("Joined \U0001f469\u200d\U0001f4bb", ["\x7f", "Z"], "Joined Z"),
    ]
    for draft, edits, expected in cases:
        tui.write(draft + "".join(edits) + "\r")
        def read_submission():
            for lead in request(url + "/api/state")["leads"]:
                for message in lead["messages"]:
                    if message.get("role") == "user" and message.get("text", "").startswith(draft.split()[0] + " "):
                        return message["text"]
        actual = wait_until(read_submission, f"Unicode prompt submission for {draft!a}")
        assert actual == expected, f"{actual!a} != {expected!a}"


def check_multiline_paste(tui, frame, url):
    def pasted_messages():
        return [m["text"] for lead in request(url + "/api/state")["leads"] for m in lead["messages"]
                if m.get("role") == "user" and m.get("text", "").startswith("Paste ")]

    tui.write("\x1b[200~Paste one\r\ntwo\nthree\tend paste\x1b[201~")
    wait_until(lambda: "end paste" in frame(), "pasted draft not shown")
    assert pasted_messages() == [], "pasting submitted a partial message"
    tui.write("\r")
    assert wait_until(pasted_messages, "submitted multiline draft") == ["Paste one\ntwo\nthree\tend paste"]


def check_wide_draft_viewport(tui, frame):
    tui.setwinsize(24, 80)
    for character in ("\u732b", "\U0001f9ea", "e\u0301"):
        before = len(frame())
        tui.write(character * 110 + "END")
        def rendered_row():
            plain = re.sub(r"\x1b\[[0-9;?]*[a-zA-Z]", "", frame()[before:])
            return plain if "END\u258f" in plain else None
        visible = wait_until(rendered_row, f"wide draft tail or cursor clipped for {character!a}")
        assert "\ufffd" not in visible, "viewport split a character"
        tui.write("\x15")


def check_recipient_drafts(tui, frame, url):
    def active():
        return request(url + "/api/state")["activeLeadId"]

    def recipients(text):
        return [lead["id"] for lead in request(url + "/api/state")["leads"] for msg in lead["messages"]
                if msg.get("role") == "user" and msg.get("text") == text]

    main = active()
    first = "This draft belongs to the first lead"
    second = "This draft belongs to the second lead"
    tui.write(first)
    wait_until(lambda: first in frame(), "first draft")
    # Type immediately after switching. The hub may still be acknowledging navigation.
    tui.write("\x1b[1;2B" + second + "\r")
    other = wait_until(lambda: (current if (current := active()) != main else None), "select next lead")
    assert wait_until(lambda: recipients(second), "second draft submitted") == [other]
    tui.write("\x1b[1;2A\r")
    wait_until(lambda: active() == main, "restore first lead")
    assert wait_until(lambda: recipients(first), "first draft restored") == [main]

    # The side composer uses the same recipient draft as that lead's main view.
    tui.write("Main pane draft\x1bw")
    tui.write("Side pane draft\r")
    side, = wait_until(lambda: recipients("Side pane draft"), "side draft submitted")
    assert side != main
    tui.write("\x1bw\r")
    assert wait_until(lambda: recipients("Main pane draft"), "main pane draft restored") == [main]

    # A second client can navigate while a large paste is still being delivered.
    peers = {lead["id"]: lead["name"] for lead in request(url + "/api/state")["leads"]}
    def change_from_another_client(lead_id):
        before = len(frame())
        request(url + "/api/settings", {"activeLeadId": lead_id})
        wait_until(lambda: "MAIN LEAD → " + peers[lead_id] in frame()[before:], "observed external lead switch")

    tui.write("Draft marker \x1b[200~paste still in progress")
    wait_until(lambda: "Draft marker" in frame(), "started editing the original recipient")
    change_from_another_client(other)
    tui.write(" for original lead\x1b[201~Other recipient\r")
    assert wait_until(lambda: recipients("Other recipient"), "submitted to new lead") == [other]
    change_from_another_client(main)
    tui.write("\r")
    assert wait_until(lambda: recipients("Draft marker paste still in progress for original lead"), "retained partial paste") == [main]


def check_rejected_account_change(tui, frame, url, settings_file):
    accounts = request(url + "/api/telogins")["accounts"]
    first = sorted(accounts, key=lambda a: a["priority"])[0]
    def enabled():
        return next(a["enabled"] for a in request(url + "/api/telogins")["accounts"] if a["id"] == first["id"])
    tui.write("\x1ba")
    wait_until(lambda: "LOCAL TELOGINS" in frame(), "account list")
    # A normal open Windows handle prevents the package from replacing this file.
    with settings_file.open("rb"):
        before = len(frame())
        tui.write(" ")
        wait_until(lambda: "Could not save account settings" in frame()[before:], "failed account save surfaced")
        assert enabled() == first["enabled"]
    tui.write(" ")
    wait_until(lambda: enabled() != first["enabled"], "retry used the confirmed account state")
    tui.write(" ")
    wait_until(lambda: enabled() == first["enabled"], "restore tested account")
    tui.write("\x1ba")


def check_delayed_snapshot(exe, env, root, url):
    held, release = threading.Event(), threading.Event()
    board_ids = []
    class Proxy(BaseHTTPRequestHandler):
        def log_message(self, *args):
            pass

        def forward(self):
            upstream = http.client.HTTPConnection(urlparse(url).netloc)
            try:
                body = self.rfile.read(int(self.headers.get("Content-Length", 0)))
                headers = {"Content-Type": "application/json"}
                if self.headers.get("Authorization"):
                    headers["Authorization"] = self.headers["Authorization"]  # the terminal's operator token
                upstream.request(self.command, self.path, body, headers)
                response = upstream.getresponse()
                if self.path.startswith("/api/events"):
                    self.send_response(response.status)
                    self.send_header("Content-Type", "text/event-stream")
                    self.end_headers()
                    while line := response.readline():
                        self.wfile.write(line)
                    return
                data = response.read()
                if self.command == "POST" and self.path == "/api/board":
                    board_ids.append(json.loads(body).get("requestId"))
                    if len(board_ids) == 1 and response.status == 201:
                        return  # First note committed, but its reply never reaches the terminal.
                if self.command == "POST" and self.path == "/api/settings" and "uiTheme" in json.loads(body):
                    held.set()
                    release.wait(15)
                self.send_response(response.status)
                self.send_header("Content-Type", "application/json")
                self.send_header("Content-Length", str(len(data)))
                self.end_headers()
                self.wfile.write(data)
            except (BrokenPipeError, ConnectionResetError, ConnectionAbortedError):
                pass
            finally:
                upstream.close()

        do_GET = do_POST = do_PATCH = forward

    state = request(url + "/api/state")
    original = {"activeLeadId": state["activeLeadId"], "uiTheme": state["uiTheme"]}
    other = next(lead for lead in state["leads"] if lead["id"] != original["activeLeadId"])
    with ThreadingHTTPServer(("127.0.0.1", 0), Proxy) as proxy:
        threading.Thread(target=proxy.serve_forever, daemon=True).start()
        try:
            with terminal([exe, "tui", "--url", f"http://127.0.0.1:{proxy.server_port}"], env, root) as (tui, frame):
                wait_until(lambda: "MAIN LEAD" in frame(), "terminal started")
                tui.write("/theme light\r")
                wait_until(held.is_set, "settings response held")
                start = len(frame())
                request(url + "/api/settings", {"activeLeadId": other["id"]})
                wait_until(lambda: "MAIN LEAD → " + other["name"] in frame()[start:], "newer stream selection rendered")
                start = len(frame())
                release.set()
                wait_until(lambda: "Theme →" in frame()[start:], "older response consumed")
                text = "Delayed response recipient"
                tui.write(text + "\r")
                def recipients():
                    return [lead["id"] for lead in request(url + "/api/state")["leads"]
                            if any(msg.get("role") == "user" and msg.get("text") == text for msg in lead["messages"])]
                assert wait_until(recipients, "prompt delivered") == [other["id"]]
                note = "Native Board retry note"
                start = len(frame())
                tui.write("/board " + note + "\r")
                wait_until(lambda: len(board_ids) == 2, "Board retry")
                wait_until(lambda: "Posted to shared board" in frame()[start:], "successful Board retry")
                assert board_ids[0] and board_ids[0] == board_ids[1]
                tui.write("/board " + note + "\r")
                wait_until(lambda: len(board_ids) == 3, "intentional duplicate note")
                assert board_ids[2] != board_ids[0]
                assert len([b for b in request(url + "/api/board")["entries"] if b["text"] == note]) == 2
        finally:
            release.set()
            proxy.shutdown()
            request(url + "/api/settings", original)


def check_disconnected_draft(exe, env, root):
    env = dict(env, TEHARNESS_STATE_DIR=str(root / "Disconnected hub state"))
    with ExitStack() as processes:
        # Keep the terminal open while its hub stops, then bring the same hub back.
        first_hub = processes.enter_context(ExitStack())
        _, log = first_hub.enter_context(terminal([exe, "serve", "--port", "0"], env, root))
        url = wait_until(lambda: re.search(r"TEHarness GUI:\s*(http://127\.0\.0\.1:\d+)", log()), "hub address").group(1)
        remember_hub(url, root / "Disconnected hub state")
        ensure_preview_leads(url, root, minimum=1)
        tui, frame = processes.enter_context(terminal([exe, "tui", "--url", url], env, root))
        wait_until(lambda: "MAIN LEAD" in frame() or "Harness GUI & TUI" in frame(), "terminal startup")
        draft = "Keep the unsent draft"
        tui.write(draft)
        wait_until(lambda: draft in frame(), "initial draft")
        first_hub.close()
        wait_until(lambda: "reconnecting" in frame().lower() or "offline" in frame().lower(), "disconnect feedback")
        tui.write("\r")
        _, log = processes.enter_context(terminal([exe, "serve", "--port", url.rsplit(":", 1)[1]], env, root))
        wait_until(lambda: url in log(), "same hub restarted")
        def submitted():
            return [m["text"] for lead in request(url + "/api/state")["leads"] for m in lead["messages"]
                    if m.get("role") == "user" and m.get("text") == draft]
        assert wait_until(submitted, "retained draft resubmitted") == [draft]


def main():
    args = argparse.ArgumentParser(description=__doc__)
    args.add_argument("zip", type=Path)
    args.add_argument("--gui-suite", action="store_true", help="Also run the Playwright suite against this isolated installation")
    args = args.parse_args()
    if os.name != "nt":
        raise SystemExit("Windows and pywinpty are required")
    git = shutil.which("git")
    with tempfile.TemporaryDirectory(prefix="TEHarness native checks ") as temp:
        root = Path(temp)
        local = root / "User Data"
        local.mkdir()
        # No installed Node, provider sign-ins or hosted endpoints are needed.
        env = {k: v for k, v in os.environ.items() if k.upper() in {
            "SYSTEMROOT", "WINDIR", "PATHEXT", "TEMP", "TMP", "COMSPEC", "SYSTEMDRIVE",
        }}
        env.update(LOCALAPPDATA=str(local), USERPROFILE=str(root), HOME=str(root),
                   APPDATA=str(root / "Roaming"), PATH=os.path.join(env["SYSTEMROOT"], "System32"),
                   TEHARNESS_APP="chromium", TEHARNESS_PORT="0",
                   TECI_API_URL="http://127.0.0.1:0", TECI_LOCAL_URL="http://127.0.0.1:0")
        if git:
            env["PATH"] += os.pathsep + str(Path(git).parent)
        with zipfile.ZipFile(args.zip) as archive:
            names = archive.namelist()
            assert len(set(names)) == len(names)
            prefix, = {n.split("/")[0] for n in names}
            manifest = json.loads(archive.read(prefix + "/release-manifest.json"))
            expected = manifest["files"]
            assert {n[len(prefix) + 1:] for n in names} == set(expected) | {"release-manifest.json"}
            assert all(hashlib.sha256(archive.read(prefix + "/" + n)).hexdigest() == h for n, h in expected.items())
            for phase in ("First install", "Replacement release"):
                location = root / phase / prefix
                archive.extractall(location.parent)
                exe = location / "TEHarness.exe"
                version = subprocess.check_output([exe, "--version"], env=env, cwd=root, text=True, timeout=10).strip()
                assert version == manifest["version"]
                if phase == "First install":
                    # Bundled CLI shims ship alongside TEHarness.exe in the portable ZIP root.
                    shim_env = dict(env, TEHARNESS_PYTHON=sys.executable)
                    for shim in ("tesolo.cmd", "instance-manager.cmd", "te-instance-manager.cmd"):
                        shim_path = location / shim
                        assert shim_path.is_file(), f"missing bundled shim {shim}"
                        shim_res = subprocess.run(["cmd", "/c", str(shim_path), "--help"], cwd=root, env=shim_env,
                                                  capture_output=True, text=True, timeout=20)
                        assert shim_res.returncode == 0, f"{shim} --help failed ({shim_res.returncode}): {shim_res.stderr}"
                    # Bare TEHarness.exe launches TUI-first cleanly in ConPTY (v0.4.0 default live-cli 0-lead hub).
                    bare_env = dict(env, TEHARNESS_STATE_DIR=str(root / "Bare launch state"))
                    with terminal([exe], bare_env, root) as (_, bare_frame):
                        wait_until(lambda: "TEHarness" in bare_frame() and ("Palette" in bare_frame() or "No active leads" in bare_frame()),
                                   "bare TEHarness.exe TUI-first launch did not render")
                # Start the headless hub explicitly for API, reuse, ConPTY TUI, and upgrade checks.
                with terminal([exe, "serve", "--port", "0"], env, root) as (_, output):
                    match = wait_until(lambda: re.search(r"TEHarness GUI:\s*(http://127\.0\.0\.1:\d+)", output()), "server did not print its address")
                    url = match.group(1)
                    remember_hub(url, local / "teharness")
                    # A new install requires sign-in at once; the replacement keeps that decision.
                    assert refused_without_token(url), "/api/state answered without the operator token"
                    health = request(url + "/health")
                    assert health["ok"] and health["service"] == "teharness" and health["execMode"] == "preview"
                    assert b"TEHarness" in urllib.request.urlopen(url, timeout=5).read()
                    doctor = json.loads(subprocess.check_output([exe, "doctor", "--json", "--url", url], env=env, cwd=root, timeout=15))
                    assert doctor["ok"] and doctor["harnessServer"]["reachable"] and len(doctor["doctorRoles"]) == 3
                    assert doctor["node"]["version"] == manifest["node"]
                    if phase == "First install":
                        ensure_preview_leads(url, root, minimum=2)
                        # Running bare TEHarness.exe on an already-listening port reuses the running hub and attaches the TUI.
                        with terminal([exe], dict(env, TEHARNESS_PORT=url.rsplit(":", 1)[1]), root) as (_, reuse_frame):
                            wait_until(lambda: "TEHarness" in reuse_frame() and ("MAIN LEAD" in reuse_frame() or "Harness GUI & TUI" in reuse_frame()),
                                       "bare TEHarness.exe did not attach TUI to running hub")
                            assert "TEHarness running:" not in reuse_frame()
                        events = urllib.request.Request(url + "/api/events?patch=1", headers=auth_headers(url))
                        with urllib.request.urlopen(events, timeout=8) as stream:
                            assert any(stream.readline().strip() == b"event: state" for _ in range(10))
                        with terminal([exe, "tui", "--url", url], env, root) as (tui, frame):
                            wait_until(lambda: "MAIN LEAD" in frame() or "Harness GUI & TUI" in frame(), "lead view did not render")
                            check_rejected_account_change(tui, frame, url, local / "teharness/telogins-local.json")
                            check_unicode_editing(tui, url)
                            check_multiline_paste(tui, frame, url)
                            check_recipient_drafts(tui, frame, url)
                            check_wide_draft_viewport(tui, frame)
                            tui.setwinsize(24, 80)
                            before = len(frame())
                            tui.write("\x1b6")
                            def hero_plain():
                                return re.sub(r"\x1b\[[0-9;?]*[a-zA-Z]", "", frame()[before:])
                            wait_until(
                                lambda: ("Engine:" in hero_plain() and "Saved:" in hero_plain()) or "OPEN MULTI-LEAD HARNESS" in hero_plain(),
                                "terminal hero did not render",
                            )
                        check_delayed_snapshot(exe, env, root, url)
                        if args.gui_suite:
                            qa_env = dict(os.environ, TEHARNESS_URL=request(url + "/api/operator/login-code", {})["url"])
                            result = subprocess.run([str(location / "runtime/node.exe"), str(Path(__file__).with_name("verify_window.mjs").resolve())],
                                                    env=qa_env, cwd=root, timeout=210)
                            result.check_returncode()
                        result = request(url + "/api/workspaces", {"action": "upsert", "id": "ws-native-proof",
                                         "name": "Windows restart check", "computerId": "local", "path": str(root)})
                        assert result["ok"]
                    else:
                        assert any(w["id"] == "ws-native-proof" for w in request(url + "/api/state")["workspaces"])
                assert not (location / "app/state").exists()
                assert (local / "teharness/harness-state.json").is_file()
                print(phase + " passed", flush=True)
        check_disconnected_draft(exe, env, root)
        # Track only the hub started by this invocation, and close it after checking its assigned port.
        tracker = root / "started-hub.cjs"
        pid_file = root / "started-hub.pid"
        tracker.write_text("if (process.argv[2] === 'serve') require('node:fs').writeFileSync(process.env.QA_PID_FILE, String(process.pid));")
        app_env = dict(env, TEHARNESS_STATE_DIR=str(root / "App state"), QA_PID_FILE=str(pid_file),
                       NODE_OPTIONS=f'--require "{tracker.as_posix()}"')
        try:
            result = subprocess.run([exe, "app", "--port", "0"], cwd=root, env=app_env,
                                    capture_output=True, text=True, timeout=25)
            assert result.returncode == 2 and "no Chromium-family browser found" in result.stderr, (result.returncode, result.stdout, result.stderr)
            address = re.search(r"Started the TEHarness hub at (http://127\.0\.0\.1:\d+)", result.stdout)
            assert address and request(address.group(1) + "/health")["service"] == "teharness"
        finally:
            if pid_file.is_file():
                try:
                    os.kill(int(pid_file.read_text()), signal.SIGTERM)
                except ProcessLookupError:
                    pass
        print(json.dumps({"version": version, "runtime": manifest["node"], "filesVerified": len(expected),
                          "guiSuite": args.gui_suite, "restart": True, "tuiConPTY": True}))


if __name__ == "__main__":
    main()

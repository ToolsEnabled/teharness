#!/usr/bin/env python3
"""End-to-end checks for sharing ToolsEnabled rentals between TESolo and TEHarness.

Everything runs locally with stand-ins: a fake model endpoint, fake TESolo,
fake TEHarness and a fake ssh that runs the remote command under a separate
hub home and really forwards -R/-L ports. No network, no GPU, no spend.
Usage: test_managed_share.py CLI_DIR
"""
import sys as _im_sys
from pathlib import Path as _im_Path
_IM_ROOT = _im_Path(__file__).resolve().parents[2] / 'instance-manager'
for _p in (str(_IM_ROOT), str(_IM_ROOT / 'cli'), str(_im_Path(__file__).resolve().parent)):
    if _p not in _im_sys.path:
        _im_sys.path.insert(0, _p)
import http.server
import json
import os
import secrets
import shutil
import socket
import subprocess
import sys
import tempfile
import threading
import time
from pathlib import Path

CLI = (_IM_ROOT / "cli").resolve()
ROOT = Path(tempfile.mkdtemp(prefix="tegpu-share-"))
CLIENT, HUB, BIN = ROOT / "client", ROOT / "hub", ROOT / "bin"
FAILS = []


def check(name, cond, detail=""):
    print(("PASS " if cond else "FAIL ") + name + (f"  [{detail}]" if detail and not cond else ""))
    if not cond:
        FAILS.append(name)


def free_port():
    with socket.socket() as s:
        s.bind(("127.0.0.1", 0))
        return s.getsockname()[1]


MODEL = "test-model"
PORT = free_port()


class Models(http.server.BaseHTTPRequestHandler):
    def do_GET(self):
        body = json.dumps({"data": [{"id": MODEL}]}).encode()
        self.send_response(200)
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def log_message(self, *a):
        pass


threading.Thread(target=http.server.ThreadingHTTPServer(("127.0.0.1", PORT), Models).serve_forever,
                 daemon=True).start()

for home in (CLIENT, HUB):
    (home / ".local/bin").mkdir(parents=True)
    (home / ".config/tegpu").mkdir(parents=True, mode=0o700)
    os.chmod(home / ".config/tegpu", 0o700)
    (home / ".local/bin/te-instance-manager").symlink_to(CLI / "te-instance-manager")
BIN.mkdir()

# Fake TESolo: --help advertises the flags; a run checks the endpoint, writes a
# marker and lives for SHARE_TEST_SECONDS.
tesolo = '''#!/usr/bin/env python3
import json, os, sys, time, urllib.request
if "--help" in sys.argv:
    print("--endpoint --model --chat-only --rental-settings"); sys.exit(0)
ep = sys.argv[sys.argv.index("--endpoint") + 1]
ok = any(m["id"] == "%s" for m in json.load(urllib.request.urlopen(ep + "/models", timeout=5))["data"])
with open(os.environ["SHARE_TEST_MARK"], "a") as f:
    f.write(json.dumps({"endpoint": ep, "ok": ok, "pid": os.getpid()}) + "\\n")
time.sleep(float(os.environ.get("SHARE_TEST_SECONDS", "1")))
''' % MODEL
for home in (CLIENT, HUB):
    p = home / ".local/bin/tesolo"
    p.write_text(tesolo)
    p.chmod(0o755)

# Fake ssh: forwards -R/-L for real, runs the command with HOME=hub.
ssh = r'''#!/usr/bin/env python3
import os, socket, subprocess, sys, threading
args = sys.argv[1:]
fwd = []
i = 0
while i < len(args):
    a = args[i]
    if a in ("-o",):
        i += 2; continue
    if a in ("-R", "-L"):
        fwd.append(args[i + 1]); i += 2; continue
    if a.startswith("-"):
        i += 1; continue
    break
host, cmd = args[i], args[i + 1]
if host != "hub":
    sys.exit(255)
def pump(a, b):
    try:
        while (d := a.recv(65536)):
            b.sendall(d)
    except OSError:
        pass
    finally:
        try: b.shutdown(socket.SHUT_WR)
        except OSError: pass
for spec in fwd:
    _, lport, _, tport = spec.split(":")
    srv = socket.socket(); srv.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
    srv.bind(("127.0.0.1", int(lport))); srv.listen(8)
    def serve(srv=srv, tport=int(tport)):
        while True:
            c, _ = srv.accept()
            t = socket.create_connection(("127.0.0.1", tport))
            threading.Thread(target=pump, args=(c, t), daemon=True).start()
            threading.Thread(target=pump, args=(t, c), daemon=True).start()
    threading.Thread(target=serve, daemon=True).start()
hub_h = os.environ["HUB_HOME"]
env = dict(os.environ, HOME=hub_h, XDG_CONFIG_HOME=hub_h + "/.config", XDG_DATA_HOME=hub_h + "/.local/share", XDG_STATE_HOME=hub_h + "/.local/state", XDG_CACHE_HOME=hub_h + "/.cache")
sys.exit(subprocess.call(["sh", "-c", cmd], env=env))
'''
(BIN / "ssh").write_text(ssh)
(BIN / "ssh").chmod(0o755)

# Fake TEHarness for the client: `im managed list --json` reports leads from a file.
LEADS = ROOT / "leads.json"
teh = r'''#!/usr/bin/env python3
import json, os, sys
if sys.argv[1:3] == ["im", "--help"]:
    print("im managed join ID --instance-slots N --ctx N --output-limit N\nim detach LEAD --if-managed ID"); sys.exit(0)
if sys.argv[1:4] == ["im", "managed", "join"]:
    rid = sys.argv[4]
    try: data = json.load(open(os.environ["LEADS_FILE"]))
    except (OSError, ValueError): data = {}
    data[rid] = ["lead-abc123"]
    json.dump(data, open(os.environ["LEADS_FILE"], "w"))
    print(json.dumps({"ok": True, "managedId": rid, "leadId": "lead-abc123"})); sys.exit(0)
if sys.argv[1:3] == ["im", "detach"]:
    print(json.dumps({"ok": True, "detached": True, "leadId": sys.argv[3]})); sys.exit(0)
if sys.argv[1:4] == ["im", "managed", "list"]:
    try: data = json.load(open(os.environ["LEADS_FILE"]))
    except (OSError, ValueError): data = {}
    # Like the real hub: every registered rental is listed, with its leads.
    import subprocess
    hub = subprocess.run([os.path.join(os.environ["HUB_HOME"], ".local/bin/te-instance-manager"),
                          "managed", "list", "--json"], env=dict(os.environ, HOME=os.environ["HUB_HOME"]),
                         capture_output=True, text=True)
    for row in json.loads(hub.stdout)["instances"]:
        data.setdefault(row["id"], [])
    rows = [dict(id=k, model=os.environ["LEADS_MODEL"], status="running", ready=True,
                 boundLeads=[{"id": l} for l in v], boundCount=len(v)) for k, v in data.items()]
    print(json.dumps({"ok": True, "instances": rows})); sys.exit(0)
sys.exit(2)
'''
for home in (CLIENT, HUB):
    (home / ".local/bin/teharness").write_text(teh)
    (home / ".local/bin/teharness").chmod(0o755)

MARK = ROOT / "tesolo.jsonl"
_safe_dirs = [d for d in os.environ.get("PATH", "").split(os.pathsep) if "/.local/" not in d and (d.startswith("/usr") or d in ("/bin",))]
_py_dir = str(Path(sys.executable).resolve().parent)
if _py_dir not in _safe_dirs:
    _safe_dirs.insert(0, _py_dir)
SAFE_PATH = os.pathsep.join(_safe_dirs)
ENV = dict(os.environ, PATH=f"{BIN}{os.pathsep}{SAFE_PATH}", HUB_HOME=str(HUB), SHARE_TEST_MARK=str(MARK),
           LEADS_FILE=str(LEADS), LEADS_MODEL=MODEL, PYTHONDONTWRITEBYTECODE="1")
for _k in ("TEGPU_HARNESS_SSH", "TEHARNESS_INSTANCE_MANAGER", "XDG_CONFIG_HOME", "XDG_DATA_HOME", "XDG_STATE_HOME", "XDG_CACHE_HOME"):
    ENV.pop(_k, None)


def env_for(home, **extra):
    h = Path(home)
    return dict(
        ENV,
        HOME=str(h),
        XDG_CONFIG_HOME=str(h / ".config"),
        XDG_DATA_HOME=str(h / ".local/share"),
        XDG_STATE_HOME=str(h / ".local/state"),
        XDG_CACHE_HOME=str(h / ".cache"),
        **extra,
    )


def manager(home, *args, **kw):
    return subprocess.run([str(CLI / "te-instance-manager"), "managed", *args], env=env_for(home),
                          capture_output=True, text=True, timeout=60, **kw)


def listing(home):
    r = manager(home, "list", "--json")
    return json.loads(r.stdout)["instances"] if r.returncode == 0 else None


def row(seconds=600):
    return dict(id="tegpu-" + secrets.token_hex(12), endpoint_url=f"http://127.0.0.1:{PORT}/v1",
                gpu_id="H100", model=MODEL, expires=time.time() + seconds, tools=True, rate=1.5)


def start_open(home, r, **extra):
    script = (f"import sys; sys.path.insert(0, {str(CLI)!r}); import tegpu_managed as m; "
              f"p = m.start({r['endpoint_url']!r}, {r['model']!r}, rental_id={r['id']!r}, gpu={r['gpu_id']!r}, "
              f"expires={r['expires']!r}, rate=1.5, open='solo'); sys.exit(p.wait())")
    return subprocess.Popen([sys.executable, "-c", script], env=env_for(home, **extra))


def wait_for(fn, timeout=15):
    end = time.time() + timeout
    while time.time() < end:
        v = fn()
        if v:
            return v
        time.sleep(.2)
    return fn()


def find(items, rid):
    return next((x for x in items or [] if x.get("id") == rid), None)


import unittest

class TestManagedShare(unittest.TestCase):
    def test_managed_share_flow(self):
        FAILS.clear()
        try:
            # 1. Local hold counting, and a stale unlocked holder file never counts.
            r = row()
            rec = subprocess.Popen([str(CLI / "te-instance-manager"), "managed", "receive"], env=env_for(HUB),
                                   stdin=subprocess.PIPE, stdout=subprocess.PIPE, text=True)
            rec.stdin.write(json.dumps(dict(r, hold_solo=True)) + "\n"); rec.stdin.flush()
            check("receive ok line", json.loads(rec.stdout.readline()) == {"ok": True, "id": r["id"]})
            it = find(listing(HUB), r["id"])
            check("receive with hold_solo counts the opener", it and it.get("solo_windows") == 1, it)
            stale = HUB / ".local/state/tegpu/managed/holders" / r["id"] / "solo-deadbeefdeadbeef.lock"
            stale.write_text("")
            stale.chmod(0o600)
            it = find(listing(HUB), r["id"])
            check("unlocked stale holder file is not counted", it and it.get("solo_windows") == 1, it)
            rec.stdin.write('{"release_solo":true}\n'); rec.stdin.flush()
            it = wait_for(lambda: (x := find(listing(HUB), r["id"])) and x.get("solo_windows") == 0 and x)
            check("release line drops only the opener hold, rental stays listed", bool(it), it)
            # 2. Remote hold for a joining window.
            h = subprocess.Popen([str(CLI / "te-instance-manager"), "managed", "hold", r["id"]], env=env_for(HUB),
                                 stdin=subprocess.PIPE, stdout=subprocess.PIPE, text=True)
            reply = json.loads(h.stdout.readline())
            check("hold replies with the instance", reply.get("ok") is True and reply["instance"]["id"] == r["id"], reply)
            it = find(listing(HUB), r["id"])
            check("hold counts a joining window", it and it.get("solo_windows") == 1, it)
            h.stdin.close(); h.wait(10)
            it = wait_for(lambda: (x := find(listing(HUB), r["id"])) and x.get("solo_windows") == 0 and x)
            check("closing the joiner releases its hold", bool(it), it)
            rec.stdin.close(); rec.wait(10)
            check("EOF withdraws the registration", wait_for(lambda: find(listing(HUB), r["id"]) is None))
            check("hold refuses an unknown rental", manager(HUB, "hold", r["id"], input="").returncode != 0)

            # 3. Local opener (this computer is the hub, no TEHarness): TESolo alone, released on close.
            r = row()
            MARK.write_text("")
            t0 = time.time()
            p = start_open(HUB, r, SHARE_TEST_SECONDS="2")
            it = wait_for(lambda: find(listing(HUB), r["id"]))
            check("local TESolo rental is listed on the hub", it is not None)
            check("local opener counted as a TESolo window", it and it.get("solo_windows") == 1, it)
            code = p.wait(30)
            check("local opener exits after TESolo closes with no other holder",
                  code == 0 and time.time() - t0 < 12, (code, time.time() - t0))
            check("local registration removed after release", find(listing(HUB), r["id"]) is None)
            marks = [json.loads(x) for x in MARK.read_text().splitlines()]
            check("TESolo reached the rental model", marks and marks[0]["ok"], marks)

            # 4. Remote opener: client publishes through the hub; a TESolo joiner holds it.
            (CLIENT / ".config/tegpu/harness.json").write_text('{"sshHost": "hub"}')
            (CLIENT / ".config/tegpu/harness.json").chmod(0o600)
            r = row()
            MARK.write_text("")
            p = start_open(CLIENT, r, SHARE_TEST_SECONDS="14")
            it = wait_for(lambda: find(listing(HUB), r["id"]), timeout=20)
            check("client TESolo rental appears on the hub list", it is not None)
            check("hub endpoint is a relayed loopback port", it and it["endpoint_url"] != r["endpoint_url"], it)
            hl = manager(CLIENT, "hub-list", "--json")
            check("client hub-list reads the hub", hl.returncode == 0 and find(json.loads(hl.stdout)["instances"], r["id"]),
                  hl.stderr)
            j = subprocess.Popen([str(CLI / "te-instance-manager"), "managed", "join", r["id"]],
                                 env=env_for(CLIENT, SHARE_TEST_SECONDS="24"))
            two = wait_for(lambda: (x := find(listing(HUB), r["id"])) and x.get("solo_windows") == 2 and x, timeout=20)
            check("joiner and opener both counted on the hub", bool(two), find(listing(HUB), r["id"]))
            one = wait_for(lambda: (x := find(listing(HUB), r["id"])) and x.get("solo_windows") == 1 and x, timeout=24)
            check("opener keeps the rental while the joiner holds it", bool(one) and p.poll() is None, (one, p.poll()))
            j.wait(30)
            code = p.wait(30)
            check("opener releases after the last joiner leaves", code == 0, code)
            check("hub registration removed after release", wait_for(lambda: find(listing(HUB), r["id"]) is None))
            marks = [json.loads(x) for x in MARK.read_text().splitlines()]
            check("both TESolo windows reached the model", len(marks) == 2 and all(m["ok"] for m in marks), marks)
            check("joiner used a forwarded local port",
                  any(m["endpoint"] != r["endpoint_url"] for m in marks), marks)

            # 5. A TEHarness lead keeps a TESolo-opened rental after TESolo closes.
            r = row()
            LEADS.write_text(json.dumps({r["id"]: ["lead-abc123"]}))
            p = start_open(CLIENT, r, SHARE_TEST_SECONDS="1")
            check("rental listed for TEHarness", wait_for(lambda: find(listing(HUB), r["id"])) is not None)
            time.sleep(5)
            check("TEHarness lead holds the rental after TESolo closes", p.poll() is None)
            LEADS.write_text("{}")
            code = p.wait(30)
            check("rental released after the last TEHarness lead detaches", code == 0, code)
            check("hub registration removed", wait_for(lambda: find(listing(HUB), r["id"]) is None))

            # 7. Headless TEHarness lease: owner record, stoppable, released by `managed stop`.
            r = row()
            LEADS.write_text("{}")
            wrapper = (f"import signal, subprocess, sys; sys.path.insert(0, {str(CLI)!r}); import tegpu_managed as m; "
                       f"p = m.start({r['endpoint_url']!r}, {r['model']!r}, rental_id={r['id']!r}, gpu='H100', "
                       f"expires={r['expires']!r}, open='hub'); "
                       "\ndef stop(*a): raise KeyboardInterrupt\nsignal.signal(signal.SIGTERM, stop)\n"
                       "try:\n    sys.exit(p.wait())\nexcept KeyboardInterrupt:\n    p.terminate(); p.wait(); sys.exit(0)\n")
            p = subprocess.Popen([sys.executable, "-c", wrapper], env=env_for(HUB))
            it = wait_for(lambda: (x := find(listing(HUB), r["id"])) and x.get("stoppable") and x)
            check("headless rental listed and stoppable", bool(it), find(listing(HUB), r["id"]))
            check("headless rental joined a TEHarness lead",
                  json.loads(LEADS.read_text()).get(r["id"]) == ["lead-abc123"])
            time.sleep(3)
            check("headless lease holds while its lead is attached", p.poll() is None)
            st = manager(HUB, "stop", r["id"], "--json")
            check("managed stop accepted", st.returncode == 0 and json.loads(st.stdout).get("stopping") is True, st.stderr)
            check("managed stop ends the rental", p.wait(20) == 0)
            check("headless registration and owner record removed",
                  wait_for(lambda: find(listing(HUB), r["id"]) is None)
                  and not (HUB / ".local/state/tegpu/managed/owners" / (r["id"] + ".json")).exists())
            check("stop refuses a rental not started here", manager(HUB, "stop", r["id"]).returncode != 0)
            # Detaching the last lead releases a headless rental by itself.
            r = row()
            script = (f"import sys; sys.path.insert(0, {str(CLI)!r}); import tegpu_managed as m; "
                      f"p = m.start({r['endpoint_url']!r}, {r['model']!r}, rental_id={r['id']!r}, gpu='H100', "
                      f"expires={r['expires']!r}, open='hub'); sys.exit(p.wait())")
            p = subprocess.Popen([sys.executable, "-c", script], env=env_for(HUB))
            wait_for(lambda: json.loads(LEADS.read_text() or "{}").get(r["id"]))
            time.sleep(2)
            LEADS.write_text("{}")
            check("headless rental released after its last lead detaches", p.wait(30) == 0)
            md = manager(HUB, "models", "--vram", "24", "--json")
            models = json.loads(md.stdout)["models"] if md.returncode == 0 else []
            check("models lists the catalog with fit", models and all("fits" in m for m in models), md.stderr)

            # 6. Hub unreachable: TESolo still opens, the rental is just not shared.
            (CLIENT / ".config/tegpu/harness.json").write_text('{"sshHost": "nohub"}')
            r = row()
            MARK.write_text("")
            p = start_open(CLIENT, r, SHARE_TEST_SECONDS="1")
            code = p.wait(90)
            marks = [json.loads(x) for x in MARK.read_text().splitlines()]
            check("unreachable hub never blocks TESolo", code == 0 and marks and marks[0]["ok"], (code, marks))
        finally:
            shutil.rmtree(ROOT, ignore_errors=True)

        print(f"\n{'ALL PASS' if not FAILS else 'FAILED: ' + ', '.join(FAILS)}")
        self.assertEqual(FAILS, [])

if __name__ == '__main__':
    unittest.main()

"""Private loopback, simulated hub and SSH pipes. No provider or GPU calls."""
import sys as _im_sys
from pathlib import Path as _im_Path
_IM_ROOT = _im_Path(__file__).resolve().parents[2] / 'instance-manager'
for _p in (str(_IM_ROOT), str(_IM_ROOT / 'cli'), str(_im_Path(__file__).resolve().parent)):
    if _p not in _im_sys.path:
        _im_sys.path.insert(0, _p)

from contextlib import contextmanager, redirect_stderr, redirect_stdout
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
import io
import json
import os
from pathlib import Path
import select
import signal
import subprocess
import sys
import tempfile
import threading
import time
import unittest
from unittest import mock

from cli import tegpu_managed as m

CLI = (Path(__file__).resolve().parents[2] / "instance-manager") / "cli" / "te-instance-manager"
NAME = "tegpu-" + "aa" * 12
OTHER = "tegpu-" + "cc" * 12
LEAD = "lead-12abcd"
PEER = "lead-a1f123"
HELP = ("teharness im managed join <id> [--instance-slots <n>]\n"
        "teharness im detach <lead> [--if-managed <id>]\n--ctx <tokens>\n--output-limit <tokens>")


class Slots(unittest.TestCase):
    def setUp(self):
        home = self.enterContext(tempfile.TemporaryDirectory())
        self.base = Path(home)
        self.enterContext(mock.patch.dict(os.environ, {"HOME": home, "PATH": home, "LANG":"C.UTF-8"}, clear=True))
        self.queries = []
        self.model = "demo:7b"
        state = self

        class Handler(BaseHTTPRequestHandler):
            def log_message(self, *_):
                pass

            def do_GET(self):
                state.queries.append(self.path)
                data = json.dumps({"data": [{"id": state.model}]}).encode()
                self.send_response(200)
                self.send_header("Content-Length", str(len(data)))
                self.end_headers()
                self.wfile.write(data)

        server = ThreadingHTTPServer(("127.0.0.1", 0), Handler)
        self.addCleanup(server.server_close)
        self.addCleanup(server.shutdown)
        threading.Thread(target=server.serve_forever, kwargs={"poll_interval":0.02}, daemon=True).start()
        self.data = dict(id=NAME, gpu_id="H100", model=self.model, expires=time.time()+180,
                         endpoint_url=f"http://127.0.0.1:{server.server_port}/v1")

    def cli(self, *params, expected=0):
        result = subprocess.run([sys.executable, str(CLI), "managed", *params, "--json"],
                                text=True, capture_output=True, timeout=25)
        self.assertEqual(result.returncode, expected, result.stderr)
        return json.loads(result.stdout)

    def executable(self, name, body):
        file = self.base / name
        file.write_text("#!"+sys.executable+"\n"+body)
        file.chmod(0o700)

    def test_two_slots_and_status_are_scoped(self):
        self.assertEqual(self.cli("list"), {"ok": True, "instances":[]})
        with m.register(dict(self.data, unused_private_field="never return this")) as first:
            self.assertNotIn("unused_private_field", first)
            status = self.cli("status",NAME)["instance"]
            self.assertTrue(0 < status.pop("remaining_seconds") <= 180)
            self.assertEqual(status.pop("solo_windows"), 0)
            self.assertIs(status.pop("stoppable"), False)
            self.assertEqual(status.pop("provider"), "nebius")
            self.assertEqual(status.pop("vendor"), "nebius")
            self.assertEqual(status, first)
            with self.assertRaisesRegex(ValueError, "already"):
                with m.register(self.data):
                    pass
            with m.register(dict(self.data,id=OTHER)):
                self.assertEqual([r["id"] for r in self.cli("list")["instances"]],[NAME, OTHER])
            listed = self.cli("list")["instances"]
            self.assertTrue(0 < listed[0].pop("remaining_seconds") <= 180)
            self.assertEqual(listed[0].pop("solo_windows"), 0)
            self.assertIs(listed[0].pop("stoppable"), False)
            self.assertEqual(listed[0].pop("provider"), "nebius")
            self.assertEqual(listed[0].pop("vendor"), "nebius")
            self.assertEqual(listed, [first])
            self.assertFalse(self.cli("status", OTHER, expected=1)["ok"])
        self.assertEqual(self.cli("list")["instances"], [])
        self.assertEqual(self.queries, ["/v1/models"] * 3)

    def test_chat_only_is_per_slot_and_strictly_boolean(self):
        for value in ("false", None, 0, 1, []):
            with self.assertRaisesRegex(ValueError, "tool capability"):
                m.validate(dict(self.data, tools=value))
        with m.register(dict(self.data, tools=False)), m.register(dict(self.data,id=OTHER)):
            self.assertIs(self.cli("status", NAME)["instance"]["tools"], False)
            self.assertNotIn("tools", self.cli("status", OTHER)["instance"])

    def test_vast_secure_cloud_metadata_and_rejection(self):
        for bad_sc in (False, None, 0, 1, "true", "yes"):
            with self.subTest(secure_cloud=bad_sc), self.assertRaisesRegex(ValueError, "Secure Cloud"):
                m.validate(dict(self.data, provider="vast", secure_cloud=bad_sc))
        with self.assertRaisesRegex(ValueError, "Secure Cloud"):
            m.validate(dict(self.data, provider="vast"))
        vast_row = dict(
            self.data,
            provider="vast",
            region="Vast · US",
            preset_id="vast-rtx5090-qwen4-35b-a3b-balanced",
            custom_modified=True,
            tier="on_demand",
            vram_gb=32,
            secure_cloud=True,
            engine="ollama",
        )
        with m.register(vast_row):
            status = self.cli("status", NAME)["instance"]
            self.assertEqual(status["provider"], "vast")
            self.assertEqual(status["vendor"], "vast")
            self.assertIs(status["secure_cloud"], True)
            self.assertEqual(status["region"], "Vast · US")
            self.assertEqual(status["preset_id"], "vast-rtx5090-qwen4-35b-a3b-balanced")
            self.assertIs(status["custom_modified"], True)
            self.assertEqual(status["engine"], "ollama")

    def test_metadata_and_remaining_are_scoped_to_each_rental(self):
        settings = dict(rate=4.125, slots=3, instance_slots=5, timeout=75, idle_timeout=0,
                        output_limit=12345, context=65536)
        with mock.patch.object(m.subprocess, "Popen") as start:
            m.start(self.data["endpoint_url"], self.model, rental_id=NAME, gpu="H100",
                    expires=self.data["expires"], **settings)
            row = json.loads(start.call_args.args[0][-1])
            self.assertEqual(row, m.validate(dict(self.data, **settings)))
        with m.register(row), m.register(dict(self.data,id=OTHER,slots=2)):
            one, two = self.cli("list")["instances"]
            self.assertEqual({k: one[k] for k in settings}, settings)
            self.assertEqual(two["instance_slots"], 2)
            self.assertNotIn("rate", two)
            self.assertTrue(0 < one["remaining_seconds"] <= 180)
            result = subprocess.run([sys.executable,str(CLI),"managed","status",NAME], timeout=10,
                                    capture_output=True, text=True, check=True)
            for label in ("USD 4.1250/h", "left", "3 concurrent requests", "5 lead slots", "75s",
                          "Idle off", "12,345 reply tokens", "65,536 context tokens"):
                self.assertIn(label, result.stdout)

    def test_invalid_metadata_never_probes_a_model(self):
        for field, values in (
            ("rate", [True, -1, 0, float("nan"), float("inf"), "3.40"]),
            ("slots", [True, -1, 0, 1.25, "1"]), ("instance_slots", [0, 2**53, None]),
            ("timeout", [-1, 1.5]), ("idle_timeout", [False, -1]),
            ("output_limit", ["16K", 0]), ("context", [2**53, 0])
        ):
            for value in values:
                with self.subTest(field=field,value=value), self.assertRaises(ValueError):
                    with m.register(dict(self.data, **{field:value})):
                        pass
        for key in ("context", "output_limit", "instance_slots"):
            row = m.validate(dict(self.data, **{key:2**31}))
            with self.assertRaisesRegex(ValueError, "TEHarness accepts"):
                m.open_workspace(row)
        self.assertEqual(self.queries, [])

    def test_download_checks_custom_settings_before_renting(self):
        from cli import tegpu_nebius as cloud
        for mode in ("solo","harness"):
            with mock.patch.object(cloud,"solo_binary") as binary, \
                    mock.patch.object(cloud,"rental_client") as client, redirect_stdout(io.StringIO()) as text:
                self.assertEqual(m.main(["check","--open",mode,"--rental-settings","--json"]), 0)
                self.assertEqual(json.loads(text.getvalue()),{"ok":True,"open":mode})
                if mode == "solo":
                    binary.assert_called_once_with(check=True, settings=True)
                    client.assert_not_called()
                else:
                    client.assert_called_once_with("harness")
                    binary.assert_not_called()

    def test_preflight_requires_the_scoped_commands_and_a_reachable_hub(self):
        for option in ("managed join", "--if-managed", "--instance-slots", "--output-limit", "--ctx"):
            self.executable("teharness", f"print({HELP.replace(option, '')!r})")
            with self.subTest(option=option), mock.patch.object(m, "manager") as manager:
                with self.assertRaisesRegex(ValueError, "Update TEHarness"):
                    m.preflight()
                manager.assert_not_called()
        self.executable("teharness", f"print({HELP!r})")
        with mock.patch.object(m, "manager", return_value={"instances":None}) as manager:
            with self.assertRaisesRegex(ValueError, "workspace"):
                m.preflight()
            manager.assert_called_once_with("managed", "list")

    def test_standalone_checks_and_opens_a_chat_only_session(self):
        self.executable("tesolo", '''
import sys,os,json
if sys.argv[1:] == ["--help"]:
    print("--endpoint --chat-only")
else:
    assert "NEBIUS_PROFILE" not in os.environ
    print(json.dumps(sys.argv[1:]))
''')
        self.assertEqual(self.cli("check","--open","solo"), {"ok":True, "open":"solo"})
        self.assertFalse(self.cli("check","--open","harness",expected=1)["ok"])
        with mock.patch.dict(os.environ, NEBIUS_PROFILE="isolated"):
            result = subprocess.run([sys.executable,str(CLI),"managed","workspace","--open","solo",
                        "--route",json.dumps(dict(self.data, tools=False))], text=True,capture_output=True,timeout=15)
        self.assertEqual(result.returncode,0,result.stderr)
        self.assertEqual(json.loads(result.stdout),["--endpoint",self.data["endpoint_url"],"--model",self.model,"--chat-only"])
        self.assertEqual(self.queries,["/v1/models"])

    def test_solo_bridge_keeps_client_settings_separate_from_billing(self):
        from cli import tegpu_nebius as cloud
        settings = dict(slots=2, instance_slots=4, context=65536, output_limit=8192, timeout=90, idle_timeout=0)
        route = dict(self.data, **settings, rate=3.5, tools=False)
        with mock.patch.object(cloud, "solo_command", return_value=(["fake"],{})) as command, \
                mock.patch.object(m.subprocess, "Popen", side_effect=SystemExit) as launch:
            with self.assertRaises(SystemExit):
                m.main(["workspace", "--open", "solo", "--route", json.dumps(route)])
            command.assert_called_once_with(self.data["endpoint_url"], self.model, tools=False, settings=settings)
            launch.assert_called_once()
            del route["context"]
            with self.assertRaisesRegex(ValueError, "Incomplete"):
                m.main(["workspace", "--open", "solo", "--route", json.dumps(route)])
            launch.assert_called_once()
        self.assertEqual(self.queries, ["/v1/models"])

    def test_foreground_shared_slot_until_ctrl_c(self):
        self.executable("teharness", '''
import json,sys
from pathlib import Path
base = Path.home()
args = sys.argv[1:]
lead = "lead-12abcd"
slot = next((base/".local/state/tegpu/managed").glob("*.json")).stem
if args[:3] == ["im","managed","join"]:
    print(json.dumps(dict(ok=True, leadId=lead, managedId=slot)))
elif args[:3] == ["im","managed","list"]:
    ids = [dict(id="lead-a1f123")]
    if not (base/"closed").exists():
        ids.append(dict(id=lead))
    row = dict(status="running", ready=True, id=slot, model="demo:7b", boundCount=len(ids), boundLeads=ids)
    print(json.dumps(dict(ok=True, instances=[row])))
elif args == ["tui","--view","leads","--lead",lead]:
    pass
elif args == ["im","detach",lead,"--if-managed",slot,"--json"]:
    (base/"closed").touch(exist_ok=False)
    print(json.dumps(dict(ok=True,leadId=lead,detached=True)))
else:
    raise SystemExit(2)
''')
        proc = subprocess.Popen([sys.executable,str(CLI),"managed","workspace","--route",
                                 json.dumps(dict(self.data, slots=2, rate=4.125))],
                                stdout=subprocess.PIPE,stderr=subprocess.PIPE,text=True)
        try:
            self.assertTrue(select.select([proc.stdout],[],[],6)[0])
            self.assertIn("Shared GPU", proc.stdout.readline())
            self.assertTrue((self.base/"closed").is_file())
            self.assertEqual(self.cli("status",NAME)["instance"]["rate"],4.125)
            proc.send_signal(signal.SIGINT)
            out, err = proc.communicate(timeout=5)
            self.assertEqual(proc.returncode,130,err)
            self.assertNotIn("Traceback",err)
            self.assertFalse(self.cli("list")["instances"])
        finally:
            m.stop(proc)
            proc.stdout.close()
            proc.stderr.close()

    def test_orphan_expiry_and_tamper(self):
        with m.register(self.data):
            self.assertEqual(m.active(NAME)["model"], "demo:7b")
            with mock.patch.object(time,"time",return_value=self.data["expires"] + 1):
                self.assertIsNone(m.active(NAME))
        orphan = m.directory() / (NAME + ".json")
        orphan.write_text(json.dumps(self.data))
        orphan.chmod(0o600)
        self.assertEqual(m.records(),[])
        link = m.directory() / (OTHER + ".json")
        link.symlink_to(orphan)
        self.assertIsNone(m.active(OTHER))
        self.assertEqual(m.records(),[])
        with self.assertRaises(OSError):
            with m.register(dict(self.data,id=OTHER)):
                pass
        self.assertEqual(json.loads(orphan.read_text()), self.data)

    def test_no_invalid_provider_queries(self):
        for key, value in [("id", "invalid"),("id", "../"+NAME), ("expires", 0), ("expires", float("nan")),
                ("endpoint_url","http://example.invalid/v1"),("endpoint_url","http://127.0.0.1:1/v1"),
                ("endpoint_url","http://127.0.0.1:99999/v1"),("model","abc\nnot a model"),("gpu_id","bad\033")]:
            with self.subTest(key=key,value=value), self.assertRaises(ValueError):
                with m.register(dict(self.data,**{key:value})):
                    pass
        self.assertEqual(self.queries,[])
        self.model = "changed"
        with self.assertRaises(ValueError):
            with m.register(self.data):
                pass
        self.assertEqual(self.queries,["/v1/models"])

    def test_receipt_exists_only_while_connected(self):
        with subprocess.Popen([sys.executable,str(CLI),"managed","receive"],
            stdin=subprocess.PIPE,stdout=subprocess.PIPE,text=True) as process:
            process.stdin.write(json.dumps(self.data)+"\n")
            process.stdin.flush()
            self.assertTrue(json.loads(process.stdout.readline())["ok"])
            self.assertEqual(self.cli("list")["instances"][0]["id"], NAME)
            process.stdin.close()
            self.assertEqual(process.wait(timeout=12),0)
        self.assertEqual(m.records(),[])

    def test_hub_client_join_tui_and_guarded_detach(self):
        self.executable("teharness", '''
import json, sys, os
from pathlib import Path
base=Path.home()
args=sys.argv[1:]
with (base/"calls").open("a") as f:f.write(json.dumps(args)+"\\n")
if args==["im","--help"]:
    print("teharness im managed join <id> --instance-slots <n> --ctx <size> --output-limit <size>")
    print("teharness im detach <lead> --if-managed <id>")
elif args[:3]==["im","managed","list"]:
    leads=[] if (base/"detached").exists() else [dict(id="lead-12abcd")]
    rows=[dict(id=p.stem,status="running",ready=True,model="demo:7b",boundCount=len(leads),boundLeads=leads)
          for p in (base/".local/state/tegpu/managed").glob("*.json")]
    print(json.dumps(dict(ok=True,instances=rows)))
elif args[:3]==["im","managed","join"]:
    assert (base/".local/state/tegpu/managed"/(args[3]+".json")).exists()
    print(json.dumps(dict(ok=True, managedId=args[3],leadId="lead-12abcd")))
elif args[0]=="tui":
    assert args==["tui","--view","leads","--lead","lead-12abcd"]
elif args[:2]==["im","detach"]:
    (base/"detached").touch()
    print(json.dumps(dict(ok=True,leadId=args[2],detached=True)))
else:
    sys.exit(2)
''')
        m.preflight()
        self.assertEqual(m.open_workspace(dict(self.data, slots=2, instance_slots=6,
                                               context=77777, output_limit=16000)), 0)
        self.assertEqual(m.records(), [])
        calls = [json.loads(line) for line in (self.base/"calls").read_text().splitlines()]
        listing = ["im","managed","list","--json"]
        self.assertEqual(calls[1], listing)
        self.assertEqual(calls[-1], listing)
        self.assertEqual([call for call in calls if call != listing], [
            ["im","--help"],
            ["im","managed","join",NAME,"--instance-slots","6","--ctx","77777","--output-limit","16000","--json"],
            ["tui","--view","leads","--lead","lead-12abcd"],
            ["im","detach","lead-12abcd","--if-managed",NAME,"--json"],
        ])

    def test_hub_alias_and_shutdown(self):
        for host in ("-R", "host;id", "name remote", "../path"):
            with mock.patch.dict(os.environ, TEGPU_HARNESS_SSH=host), self.assertRaises(ValueError):
                m.hub_host()
        self.executable("ssh", '''
import json,sys,pathlib
args=sys.argv[1:]
assert "ForwardAgent=no" in args and "ExitOnForwardFailure=yes" in args
assert args[-2]=="example-hub"
mapping=args[args.index("-R")+1].split(":")
assert mapping[0]==mapping[2]=="127.0.0.1"
row=json.loads(sys.stdin.readline())
assert row["endpoint_url"]=="http://127.0.0.1:"+mapping[1]+"/v1"
print(json.dumps(dict(ok=True,id=row["id"])), flush=True)
assert not sys.stdin.read(1)
''')
        with m.relay("example-hub", self.data) as child:
            self.assertIsNone(child.poll())
        self.assertEqual(child.returncode,0)

    def test_partial_hub_acknowledgment_cannot_outlive_expiry(self):
        read, write = os.pipe()
        with os.fdopen(read, "rb") as stream, os.fdopen(write, "wb") as sender:
            sender.write(b'{"ok":')
            sender.flush()
            start = time.monotonic()
            self.assertFalse(m.relay_ready(mock.Mock(stdout=stream),self.data,start+.08))
            self.assertLess(time.monotonic()-start,1.5)


class SharedLease(unittest.TestCase):
    def setUp(self):
        self.elapsed = self.skew = 0
        self.row = dict(id=NAME, model="demo", expires=1000 + 120, rate=3.5)
        self.clock = mock.Mock()
        self.clock.monotonic.side_effect = lambda: self.elapsed
        self.clock.time.side_effect = lambda: 1000 + self.elapsed + self.skew

        def tick(delay):
            self.elapsed += delay
            if self.elapsed > 30:
                self.fail("Polling continued after the last valid binding.")

        self.clock.sleep.side_effect = tick
        self.enterContext(mock.patch.object(m,"time",self.clock))
        self.enterContext(mock.patch.object(m,"harness",return_value="fake"))
        self.ui = mock.Mock(returncode=None)
        self.close_at = None

        def poll():
            if self.close_at is not None and self.elapsed >= self.close_at:
                self.ui.returncode = 0
            return self.ui.returncode

        self.ui.poll.side_effect = poll
        self.launch = self.enterContext(mock.patch.object(m.subprocess,"Popen",return_value=self.ui))
        self.probes = []
        self.detaches = []
        self.answers = []
        self.detachable = True

        def manager(*args, timeout):
            if args[0] == "detach":
                self.assertEqual(args, ("detach",LEAD,"--if-managed",NAME))
                self.detaches.append(args)
                if not self.detachable:
                    raise ValueError("Busy or moved")
                return dict(ok=True,detached=True,leadId=LEAD)
            self.assertEqual(args, ("managed","list"))
            self.assertTrue(0 < timeout <= m.STATUS_TIMEOUT)
            self.probes.append(self.elapsed)
            value = self.answers.pop(0)
            if isinstance(value, Exception):
                raise value
            if callable(value):
                value = value()
            if isinstance(value, dict):
                return value
            return self.reply(*value)

        self.enterContext(mock.patch.object(m,"manager",side_effect=manager))
        self.out = self.enterContext(redirect_stdout(io.StringIO()))
        self.err = self.enterContext(redirect_stderr(io.StringIO()))

    def reply(self,*ids):
        record = dict(id=NAME,status="running",model="demo",ready=True,boundCount=len(ids),
                      boundLeads=[dict(id=value) for value in ids])
        sibling = dict(record,id=OTHER,boundCount=1,boundLeads=[dict(id=PEER)])
        return dict(ok=True,instances=[sibling,record])

    def watch(self, *samples, close_at=None, link=None, withdraw=None):
        self.answers = list(samples)
        self.close_at = close_at
        return m.watch_workspace(self.row, LEAD, link, self.row["expires"]-1000, withdraw)

    def test_workspace_exit_retains_peers_and_stops_on_last_detach(self):
        self.assertEqual(self.watch([LEAD,PEER], [PEER], [], [PEER], close_at=1),0)
        self.assertEqual(len(self.detaches),1)
        self.assertEqual(self.answers,[[PEER]])
        self.ui.terminate.assert_not_called()
        self.assertIn("Ctrl+C",self.out.getvalue())
        self.assertIn("USD 3.5000/h",self.out.getvalue())
        self.assertGreaterEqual(self.elapsed, 1 + m.STATUS_INTERVAL)

    def test_last_detach_with_workspace_open_and_sibling_active(self):
        withdrawn = mock.Mock()
        self.ui.terminate.side_effect = withdrawn.assert_called_once_with
        self.assertEqual(self.watch([LEAD], [], [PEER], withdraw=withdrawn),0)
        self.assertEqual(self.answers,[[PEER]])
        self.ui.terminate.assert_called_once()
        self.assertFalse(self.detaches)

    def test_original_lead_moved_never_detaches_a_replacement(self):
        self.assertEqual(self.watch([PEER], [PEER], [], close_at=1),0)
        self.assertFalse(self.detaches)
        self.assertIn("1 attached",self.out.getvalue())

    def test_busy_disconnect_cannot_keep_billing_alive_by_itself(self):
        self.detachable = False
        self.assertEqual(self.watch([LEAD,PEER], [LEAD], close_at=0),0)
        self.assertEqual(len(self.detaches),1)
        self.assertIn("Could not confirm",self.err.getvalue())

    def test_lost_status_recovers_then_bounded_repeated_failures_release(self):
        self.assertEqual(self.watch(ValueError("lost"), [LEAD], OSError("lost"), [LEAD], []),0)
        self.assertEqual(self.err.getvalue().count("Retrying"),2)
        self.assertFalse(self.detaches)

    def test_invalid_snapshots_never_count_as_a_final_detach_or_wait_forever(self):
        missing = self.reply()
        missing["instances"].pop()
        inconsistent = self.reply()
        inconsistent["instances"][-1]["boundCount"] = 1
        malformed = self.reply(LEAD, LEAD)
        with self.assertRaisesRegex(ValueError, "Releasing"):
            self.watch(missing, inconsistent, malformed, [PEER])
        self.assertEqual(len(self.probes),m.STATUS_ATTEMPTS)
        self.assertEqual(len(self.detaches),1)
        self.ui.terminate.assert_called_once()
        self.assertEqual(self.err.getvalue().count("Retrying"),2)

    def test_backward_clock_cannot_extend_the_lease(self):
        def rollback():
            self.skew = -300
            return [PEER]
        self.row["expires"] = 1002
        self.assertEqual(self.watch(rollback, close_at=0),0)
        self.assertEqual(self.elapsed,2)

    def test_forward_clock_stops_promptly(self):
        def suspend():
            self.skew = 300
            return [LEAD,PEER]
        self.assertEqual(self.watch(suspend),0)
        self.assertEqual(self.elapsed,0)
        self.assertEqual(len(self.detaches),1)
        self.ui.terminate.assert_called_once()

    def test_no_workspace_after_expiry(self):
        self.row["expires"] = 999
        self.assertEqual(self.watch(),0)
        self.launch.assert_not_called()
        self.assertFalse(self.probes)

    def test_ready_gpu_keeps_its_registration_through_a_status_blip(self):
        self.row["endpoint_url"] = "http://127.0.0.1:9/v1"
        samples = [ValueError("lost")] * (m.STATUS_ATTEMPTS + 2) + [[]]
        with mock.patch.object(m, "model_ready", return_value=True):
            self.assertEqual(self.watch(*samples), 0)
        self.assertNotIn("Releasing", self.err.getvalue())
        self.assertIn("keeps trying", self.err.getvalue())
        self.assertGreaterEqual(len(self.probes), m.STATUS_ATTEMPTS + 1)

    def test_down_model_still_releases_after_repeated_status_failures(self):
        self.row["endpoint_url"] = "http://127.0.0.1:9/v1"
        with mock.patch.object(m, "model_ready", return_value=False):
            with self.assertRaisesRegex(ValueError, "Releasing"):
                self.watch(*([ValueError("lost")] * m.STATUS_ATTEMPTS))
        self.assertEqual(len(self.probes), m.STATUS_ATTEMPTS)

    def test_hold_keeps_a_ready_gpu_when_status_fails(self):
        self.row["endpoint_url"] = "http://127.0.0.1:9/v1"
        calls = {"n": 0}

        def holders(*_a, **_k):
            calls["n"] += 1
            if calls["n"] <= m.STATUS_ATTEMPTS + 1:
                raise ValueError("lost")
            return set()

        with mock.patch.object(m, "current_holders", side_effect=holders), \
             mock.patch.object(m, "model_ready", return_value=True):
            m.hold_after_solo(self.row, None, self.row["expires"] - 1000, True)
        self.assertNotIn("Releasing", self.err.getvalue())
        self.assertIn("keeps trying", self.err.getvalue())
        self.assertGreater(calls["n"], m.STATUS_ATTEMPTS)

    def test_relay_exit_releases_without_touching_other_leads(self):
        relay = mock.Mock()
        relay.poll.return_value = 1
        with self.assertRaisesRegex(ValueError, "connection ended"):
            self.watch(link=relay)
        self.assertFalse(self.probes)
        self.assertEqual(len(self.detaches),1)
        self.ui.terminate.assert_called_once()
        relay.terminate.assert_not_called()


if __name__ == "__main__":
    unittest.main()

"""Fixture-only service tests. Every external process is replaced by a recorder."""
from __future__ import annotations

import json
import os
from pathlib import Path
import subprocess
import tempfile
from types import SimpleNamespace
import unittest
from unittest.mock import patch

from tesolo_commands import Commands,CommandResult,available_commands,available_help
from tesolo_command_services import Services,fleet_call,fleet_tools,_BIN
from tesolo_instance import DirectEndpoint


class FakeWindow:
    port=18110
    slot=1
    allocation="fixture"
    token="window"
    active=True

    def record(self):
        if not self.active:
            raise ValueError("Slot changed")
        return dict(depth=3,subagents=4,spawn_depth=2)


class Service(unittest.TestCase):
    def setUp(self):
        temp=tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.root=Path(temp.name)
        env=patch.dict(os.environ,{"HOME":str(self.root),"USERPROFILE":str(self.root),
                                  "TESOLO_WINDOW_TOKEN":"other","TESOLO_INSTANCE_SLOT":"2",
                                  "QWEN_FLEET_STATE_DIR":"other"},clear=True)
        env.start()
        self.addCleanup(env.stop)
        process=patch.object(subprocess,"Popen",side_effect=AssertionError("unexpected process"))
        process.start()
        self.addCleanup(process.stop)
        self.window=FakeWindow()
        self.window.home=self.root/"chat"
        (self.root/"bin").mkdir()
        self.manager=self.root/"instance-manager"
        self.manager.touch()
        for name in _BIN.values():
            (self.root/"bin"/name).touch()
        self.calls=[]
        self.response={"ok":True}
        self.code=0
        self.state={}
        self.svc = Services(self.root,self.manager,self.window.home,runner=self.runner,execute=self.execute)

    def runner(self,argv,done,**kwargs):
        self.calls.append((argv,kwargs))
        return done(self.code,json.dumps(self.response))

    def execute(self,argv,**kwargs):
        self.calls.append((argv,kwargs))
        return SimpleNamespace(returncode=self.code,stdout=json.dumps(self.response))

    def build(self,**updates):
        opts=dict(workspace=self.root,window=self.window,local=True,services=self.svc,
                  state=self.state,tools_enabled=True)
        opts.update(updates)
        return Commands("chat",**opts)

    def submit(self,text,**kwargs):
        result=self.build().command(text,**kwargs)
        self.assertIsInstance(result,CommandResult)
        self.state.update(result.changes)
        json.dumps(self.state)
        return result.message

    @property
    def args(self):
        return self.calls[-1][0]

    @property
    def env(self):
        return self.calls[-1][1]["env"]

    def option(self,key):
        return self.args[self.args.index(key)+1]

    def test_visibility(self):
        common=available_commands(False,True)
        listed=available_commands(True,True)
        self.assertIn("/fleet",listed)
        self.assertNotIn("/fleet",available_commands(True,False))
        self.assertNotIn("/colab",common)
        self.assertNotIn("/open-shell",common)
        self.assertTrue(available_help(True,True))
        self.assertIsNone(Commands("test").command("/fleet"))
        self.assertIsNone(self.build(local=False).command("/fleet"))

    def test_no_action_in_simulation(self):
        for cmd in ("/colab-account account","/vmproject create","/fleet on","/fra","/join-instance","/open-shell on"):
            self.assertIn("Simulation",self.build(simulation=True).command(cmd).message)
        self.assertFalse(self.calls)

    def test_profile_status_and_slot_selection(self):
        self.response.update(mode="auto",effective_profile="demo",
                             accounts=[dict(key="demo",authenticated=True,account="DO_NOT_PRINT",
                                            balance_cu=3.5,free_slots=2,sessions=[{"name":"item"}])])
        status=self.submit("/colab status")
        self.assertIn("demo",status)
        self.assertIn("3.5 CU",status)
        self.assertNotIn("DO_NOT_PRINT",status)
        self.assertEqual(self.option("--action"),"account-status")
        self.submit("/colab-account demo")
        self.assertEqual(self.option("--action"),"account-use")
        self.submit("/colab free demo item")
        self.assertEqual(self.option("--action"),"account-free")
        self.assertEqual(self.option("--session"),"item")
        self.assertNotIn("TESOLO_WINDOW_TOKEN",self.env)
        self.assertEqual(self.env["TESOLO_INSTANCE_SLOT"],"1")

    def test_fra_does_not_toggle_the_colab_tunnel_or_use_a_gpu_binding(self):
        self.window.active=False
        for text,mode in (("/fra","status"),("/fra disable","disable"),("/fra on","on"),("/fra status","status")):
            self.submit(text)
            self.assertEqual(Path(self.args[-2]).name,"tesolo_fra_access.py")
            self.assertEqual(self.args[-1],mode)
            self.assertNotIn("--slot",self.args)
            self.assertNotIn("--fra-mode",self.args)

    def test_colab_bridge_modes(self):
        self.response.update(enabled=True,slots={"1":{"tunnel_active":True}})
        for text,mode in (("/colab-bridge","status"),("/colab-bridge disable","off"),("/colab-bridge 1","on"),("/colab-bridge status","status")):
            self.assertIn("connected",self.submit(text))
            self.assertEqual(self.option("--action"),"fra")
            self.assertEqual(self.option("--fra-mode"),mode)
            self.assertEqual(self.option("--slot"),"1")

    def test_manager_owns_join_and_parent_keeps_lease(self):
        self.response.update(slots={"1":dict(active=True,healthy=True,instance_slots=2,bound_windows=["hidden"]),
                                    "2":dict(active=True,healthy=True,allocated_only=True)})
        status=self.submit("/join-instance list")
        self.assertIn("1/2 windows",status)
        self.assertNotIn("hidden",status)
        self.assertNotIn("/join-instance 2",status)
        self.submit("/join-instance --slot 2 --replace")
        self.assertEqual(self.args,[str(self.manager),"join","2","--replace"])
        self.assertTrue(self.calls[-1][1]["interactive"])
        self.assertFalse(self.state)

    def test_vm_lifecycle_and_aliases(self):
        self.response.update(vms=[dict(id="sample",name="Sample",attached_slots=[1])])
        for cmd in ("/vmproject","/pvm","/projectvm","/project-vm","/vm-project"):
            self.assertIn("Sample",self.submit(cmd))
        self.response.update(action="staged",vm=dict(id="sample"))
        self.submit("/pvm sample")
        self.assertTrue(self.state["vm_staged"])
        self.response.update(action="attach",active=dict(vm_id="sample",slot=1))
        self.submit("/pvm use sample --slot 1")
        self.assertEqual(self.args.count("--slot"),1)
        self.assertEqual(self.option("--window-token"),"window")
        self.assertEqual(self.state["vm_slot"],1)
        self.submit("/pvm sync")
        self.assertEqual(self.option("--current-vm"),"sample")
        self.assertEqual(self.option("--action"),"sync")
        self.response.update(action="detach",sync={"ok":False})
        self.assertIn("could not be synced",self.submit("/pvm off"))
        self.assertIsNone(self.state["vm_id"])

    def test_project_actions_preserve_spaces_and_paths(self):
        folder=self.root/"project folder"
        folder.mkdir()
        self.response.update(vm={"id":"registered"})
        self.submit(f'/pvm create registered "{folder}"')
        self.assertEqual(self.option("--path"),str(folder))
        self.assertEqual(self.option("--vm-id"),"registered")
        for request,mode in (("save-env","save-env"),("refresh","populate-mirror")):
            self.submit("/vmproject "+request)
            self.assertEqual(self.option("--action"),mode)

    def test_unbound_selection_never_touches_an_unrelated_colab_instance(self):
        c=self.build(window=None,port=18100)
        self.response.update(vms=[{"id":"sample"}],live_slots=[{"slot":1},{"slot":2}])
        staged=c.command("/pvm sample")
        self.assertEqual(self.option("--action"),"list")
        self.assertTrue(staged.changes["vm_staged"])
        c.state.update(staged.changes)
        c.command("/pvm sync")
        self.assertEqual(self.option("--action"),"populate-mirror")
        self.assertEqual(self.option("--vm-id"),"sample")
        with self.assertRaises(ValueError):
            c.command("/pvm save-env")
        before=len(self.calls)
        self.assertIsNone(c.command("/pvm off").changes["vm_id"])
        self.assertEqual(before,len(self.calls))
        self.response.update(action="attach",active={"vm_id":"sample","slot":2})
        c.command("/pvm use sample --slot 2")
        self.assertEqual(self.option("--action"),"attach")
        self.assertEqual(self.option("--slot"),"2")
        direct=self.build(window=None,port=18111)
        direct.command("/pvm sample")
        self.assertEqual(self.option("--slot"),"2")

    def test_shell_explicit_enable_scoped_result_and_cleanup(self):
        self.response.update(gateway={"connected":True})
        self.submit("/openshell")
        self.assertEqual(self.option("--action"),"status")
        sandbox=self.option("--sandbox")
        self.assertLessEqual(len(sandbox),19)
        self.response.update(sandbox=sandbox,phase="Ready")
        self.submit("/open-shell on")
        self.assertEqual(self.state["sandbox"],sandbox)
        self.response.update(stdout="ok")
        self.assertEqual(self.submit('/open-shell run echo "example text"'),"ok")
        self.assertEqual(self.option("--cmd"),'echo "example text"')
        self.submit("/open-shell exit")
        self.assertNotIn("--delete",self.args)
        self.assertIsNone(self.state["sandbox"])

    def test_stale_or_other_binding_refused(self):
        self.state.update(sandbox="other",vm_slot=2)
        for cmd in ("/openshell off --delete","/vmproject off","/pvm use other --slot 2"):
            with self.assertRaises(ValueError):
                self.submit(cmd)
        self.window.active=False
        with self.assertRaises(ValueError):
            self.submit("/colab-bridge on")
        self.assertFalse(self.calls)

    def test_invalid_or_busy_calls_are_never_dispatched(self):
        for text in ("/fra no","/pvm use a --slot 2","/colab-account --danger",
                     "/open-shell run echo hello","/openshell off --bad","/fleet stop a b",
                     "/join-instance --slot","/join-instance --replace","/colab free"):
            with self.subTest(text=text),self.assertRaises(ValueError):
                self.submit(text)
        for text in ("/fra on","/pvm refresh","/colab auto","/join-instance 1","/fleet on","/open-shell on"):
            with self.assertRaises(ValueError):
                self.submit(text,busy=True)
        self.assertFalse(self.calls)

    def test_failures_hide_helper_output(self):
        self.response={"ok":False,"code":"EXAMPLE_REFUSED","error":"secret protocol text"}
        result=self.submit("/fleet on")
        self.assertIn("EXAMPLE_REFUSED",result)
        self.assertNotIn("secret",result)
        self.assertFalse(self.state)

    def test_fleet_toggle_status_list_and_stop(self):
        self.submit("/qwen-fleet on")
        self.assertTrue(self.state.get("fleet"))
        self.assertEqual(self.option("--endpoint"),f"http://127.0.0.1:{18109+1}/v1")
        state=self.env["QWEN_FLEET_STATE_DIR"]
        self.assertNotEqual(state,"other")
        self.assertEqual(self.env["TESOLO_MAX_CONCURRENT_CHILDREN"],"4")
        self.response.update(workers=[dict(name="sample",node_id="abc",state="idle")])
        self.assertIn("sample",self.submit("/fleet list"))
        self.submit("/fleet stop abc")
        self.assertEqual(self.option("--id"),"abc")
        self.assertNotIn("--all",self.args)
        self.submit("/fleet off")
        self.assertIn("--all",self.args)
        self.assertFalse(self.state["fleet"])
        self.assertEqual(self.env["QWEN_FLEET_STATE_DIR"],state)

    def test_fleet_v6_selector_persists_and_resets_engine(self):
        self.submit("/fleet v6")
        self.assertEqual(self.state.get("fleet_engine"),"v6")
        self.submit("/fleet v4")
        self.assertEqual(self.state.get("fleet_engine"),"v4")
        # Default (no key) is v4: status must use the V4 binary and endpoint flag.
        self.state.pop("fleet_engine",None)
        self.response.update(active_workers=0,max_concurrent=4)
        self.submit("/fleet status")
        self.assertEqual(Path(self.args[0]).name,"tesolo-fleet-v4")
        self.assertEqual(self.option("--endpoint"),f"http://127.0.0.1:{18109+1}/v1")

    def test_fleet_v6_status_and_off_use_the_v6_cli(self):
        self.submit("/fleet v6")
        self.response.update(name="fleetV6",version="6.0.0-alpha.1",generation=6,workers=True)
        message=self.submit("/fleet status")
        self.assertIn("V6",message)
        self.assertIn("6.0.0-alpha.1",message)
        self.assertEqual(Path(self.args[0]).name,"tesolo-fleet-v6")
        self.assertEqual(self.args[1],"status")
        self.assertIn("--state-root",self.args)
        root=self.option("--state-root")
        self.assertIn("fleet-v6-tesolo",root)
        self.assertNotIn("fleet-v4-sessions",root)  # never shares V4 state
        self.assertEqual(self.env["QWEN_FLEET_STATE_DIR"],root)
        self.submit("/fleet off")  # plain 'off' while engine=v6 stops the hub
        self.assertEqual(self.args[1],"hub")
        self.assertEqual(self.args[2],"stop")
        self.assertFalse(self.state["fleet"])

    def test_bare_stop_never_implies_stop_all(self):
        self.submit("/fleet on")
        self.calls.clear()
        with self.assertRaises(ValueError):
            self.submit("/fleet stop")
        self.assertFalse(self.calls)

    def test_no_fleet_access_without_local_chat_and_matching_scope(self):
        self.assertEqual(fleet_tools(self.build()),[])
        self.submit("/fleet on")
        self.calls.clear()
        for c in (self.build(local=False),self.build(workspace=self.root/"other"),self.build(tools_enabled=False),
                  self.build(simulation=True),self.build(port=18100),self.build(state={})):
            self.assertFalse(fleet_tools(c))
            with self.assertRaises(ValueError):
                fleet_call(c,"qwen_fleet_status",{})
        self.assertFalse(self.calls)

    def test_all_eight_worker_tools_and_action_annotations(self):
        self.submit("/fleet on")
        c=self.build()
        schemas={item["name"]:item for item in self.svc.fleet_tools(c)}
        self.assertEqual(len(schemas),8)
        self.assertTrue(schemas["qwen_fleet_read"]["annotations"]["readOnlyHint"])
        self.assertFalse(schemas["qwen_fleet_spawn"]["annotations"]["readOnlyHint"])
        self.assertTrue(schemas["qwen_fleet_stop"]["annotations"]["destructiveHint"])
        self.response.update(state_dir="DO_NOT_PASS",worker=dict(report="fixture",api_key="DO_NOT_PASS"))
        for action,args in [
            ("status",{}),("spawn",dict(task="test only",name="sample",effort="high",depth=2)),
            ("read",dict(id="demo",full=True)),("list",{}),("send",dict(id="demo",message="message only")),
            ("wait",dict(id="demo",timeout_seconds=20)),("answer",dict(ask_id="ask",answer="example",resume=False)),
            ("stop",dict(id="demo"))]:
            result=self.svc.fleet_call(c,"qwen_fleet_"+action,args)
            self.assertEqual(self.args[1],action)
            self.assertIn("fixture",result)
            self.assertNotIn("DO_NOT_PASS",result)
            if action=="spawn":
                self.assertEqual(self.option("--cwd"),str(self.root))
                self.assertEqual(self.option("--endpoint"),f"http://127.0.0.1:{18109+1}/v1")
            if action=="answer":
                self.assertIn("--no-resume",self.args)

    def test_bad_tool_payloads_issue_no_command(self):
        self.submit("/fleet on")
        c=self.build()
        self.calls.clear()
        for op,args in (("spawn",dict(task="task",endpoint="external")),("stop",{}),("answer",{}),
                        ("wait",dict(timeout_seconds=True)),("stop",dict(id="demo",all=True)),
                        ("spawn",dict(task="task",cwd="/")),("spawn",dict(task="task",depth=25)),
                        ("status",dict(target="elsewhere")),("not_a_tool",{})):
            with self.assertRaises(ValueError):
                fleet_call(c,"qwen_fleet_"+op,args)
        self.assertFalse(self.calls)

    def test_v6_connector_prefers_standalone_binary_keeps_hub_attach_and_supports_direct_endpoint(self):
        ep = DirectEndpoint(8080, "demo-model-35b")
        # Install standalone tesolo-fleet-v6 binary alongside legacy binary -> standalone preferred!
        solo_v6 = self.root / "bin" / "tesolo-fleet-v6"
        solo_v6.touch()
        import tesolo_command_services as cs
        self.submit("/fleet v6")
        c = self.build(window=None, port=ep)
        self.state["fleet"] = True
        self.state["fleet_scope"] = cs._fleet_scope(c)
        c = self.build(window=None, port=ep)
        spec = self.svc.fleet_connector(c)
        self.assertIsNotNone(spec)
        self.assertEqual(Path(spec["command"]).name, "tesolo-fleet-v6")
        # Must preserve --attach, --tree-key, --tool-names underscore, and --result-view lead
        # so fleet_connector() stays valid for fleetV6.js and matches fleet_status() (call --tree-key).
        self.assertEqual(spec["args"][0:2], ["serve", "--attach"])
        self.assertIn("--tree-key", spec["args"])
        self.assertEqual(spec["args"][spec["args"].index("--tree-key") + 1], cs._fleet_tree_key(c))
        self.assertIn("--tool-names", spec["args"])
        self.assertIn("--result-view", spec["args"])
        # DirectEndpoint also works with V4 fleet_tools & _endpoint!
        self.state["fleet_engine"] = "v4"
        c4 = self.build(window=None, port=ep)
        self.assertEqual(len(self.svc.fleet_tools(c4)), 8)
        self.assertEqual(cs._endpoint(c4), "http://127.0.0.1:8080/v1")

    def test_worker_compression_from_locked_preset_and_explicit_off(self):
        record=dict(depth=3,subagents=4,locked_preset_config={"child_comp":42000})
        with patch.object(self.window,"record",return_value=record):
            self.assertEqual(self.svc._context(self.build())["TESOLO_CHILD_COMP_TOKENS"],"42000")
            record["child_comp"]=0
            self.assertEqual(self.svc._context(self.build())["TESOLO_CHILD_COMP_TOKENS"],"0")

    def test_fleet_status_passes_chat_scoped_env_and_hermes_home(self):
        import subprocess
        from unittest.mock import patch
        self.submit("/fleet on")
        c = self.build()
        seen = {}
        def fake_run(cmd, **kw):
            seen["cmd"] = cmd
            seen["env"] = kw.get("env") or {}
            return subprocess.CompletedProcess(cmd, 0, stdout='{"active_workers": 5, "max_concurrent": 16, "active_endpoint_healthy": true}', stderr="")
        with patch.object(subprocess, "run", side_effect=fake_run):
            badge = self.svc.fleet_status(c)
        self.assertEqual(badge, "fleet · 5/16")
        self.assertIn("--tesolo-home", seen["cmd"])
        self.assertIn("QWEN_FLEET_STATE_DIR", seen["env"])
        self.assertIn("fleet-v4-sessions/tesolo-", seen["env"]["QWEN_FLEET_STATE_DIR"])

    def test_badge_suppresses_offline_when_workers_active(self):
        import subprocess
        from unittest.mock import patch
        self.submit("/fleet on")
        c = self.build()
        def fake_run(cmd, **kw):
            return subprocess.CompletedProcess(cmd, 0, stdout=json.dumps(
                {"active_workers": 5, "max_concurrent": 16,
                 "active_endpoint_healthy": False,
                 "endpoints": {"desktop": {"healthy": False},
                               "colab": {"healthy": True},
                               "colab2": {"healthy": False}}}), stderr="")
        with patch.object(subprocess, "run", side_effect=fake_run):
            badge = self.svc.fleet_status(c)
        self.assertEqual(badge, "fleet · 5/16")
        self.assertNotIn("offline", badge)

    def test_badge_suppresses_offline_when_any_endpoint_healthy(self):
        import subprocess
        from unittest.mock import patch
        self.submit("/fleet on")
        c = self.build()
        def fake_run(cmd, **kw):
            return subprocess.CompletedProcess(cmd, 0, stdout=json.dumps(
                {"active_workers": 0, "max_concurrent": 16,
                 "active_endpoint_healthy": False,
                 "endpoints": {"desktop": {"healthy": False},
                               "colab": {"healthy": True},
                               "colab2": {"healthy": False}}}), stderr="")
        with patch.object(subprocess, "run", side_effect=fake_run):
            badge = self.svc.fleet_status(c)
        self.assertEqual(badge, "fleet · 0/16")
        self.assertNotIn("offline", badge)

    def test_badge_still_reports_offline_when_truly_down(self):
        import subprocess
        from unittest.mock import patch
        self.submit("/fleet on")
        c = self.build()
        def fake_run(cmd, **kw):
            return subprocess.CompletedProcess(cmd, 0, stdout=json.dumps(
                {"active_workers": 0, "max_concurrent": 16,
                 "active_endpoint_healthy": False,
                 "endpoints": {"desktop": {"healthy": False},
                               "colab": {"healthy": False},
                               "colab2": {"healthy": False}}}), stderr="")
        with patch.object(subprocess, "run", side_effect=fake_run):
            badge = self.svc.fleet_status(c)
        self.assertEqual(badge, "fleet · 0/16 · endpoint offline")

    def test_v6_computers_config_writes_valid_v1_outside_state_root(self):
        import tesolo_command_services as cs
        import tesolo_fra
        fra_dir = self.root / ".config" / "tesolo"
        fra_dir.mkdir(parents=True, mode=0o700)
        fra_cfg = fra_dir / "fra.json"
        fra_cfg.write_text(json.dumps({
            "computers": [
                {"id": "surface", "name": "Local", "local": True, "os": "linux"},
                {"id": "remote-box", "name": "Laptop", "sshHost": "remote-box", "os": "linux"},
                {"id": "win-box", "name": "Win", "sshHost": "win-box", "os": "windows"},
                {"id": "mac-box", "name": "Mac", "sshHost": "mac-box", "os": "macos"},
            ]
        }), encoding="utf-8")
        fra_cfg.chmod(0o600)
        v6_root = self.root / "fleet-v6-tesolo"
        with patch.object(cs, "_V6_STATE_ROOT", v6_root), patch.object(tesolo_fra, "_config_path", return_value=fra_cfg):
            c = self.build(state={"fleet_engine": "v6"})
            state_root = cs._fleet_state_root(c)
            self.assertFalse(state_root.exists())
            env = self.svc._context(c)
            self.assertFalse(state_root.exists())
            cfg_path = Path(env["TOOLSENABLED_COMPUTERS_CONFIG"])
            self.assertTrue(cfg_path.is_file())
            self.assertEqual(cfg_path.parent, state_root.parent)
            self.assertEqual(cfg_path.stat().st_mode & 0o777, 0o600)
            data = json.loads(cfg_path.read_text(encoding="utf-8"))
            self.assertEqual(data["version"], 1)
            self.assertEqual(data["localComputerId"], "surface")
            self.assertEqual(data["fleetStateRoot"], str(state_root.resolve()))
            by_id = {row["computerId"]: row for row in data["computers"]}
            self.assertEqual(set(by_id), {"surface", "remote-box", "win-box", "mac-box"})
            self.assertTrue(by_id["surface"]["allowWorkers"])
            self.assertEqual(by_id["surface"]["platform"], "linux")
            self.assertFalse(by_id["remote-box"]["allowWorkers"])
            self.assertFalse(by_id["win-box"]["allowWorkers"])
            self.assertEqual(by_id["win-box"]["platform"], "win32")
            self.assertFalse(by_id["mac-box"]["allowWorkers"])
            self.assertEqual(by_id["mac-box"]["platform"], "darwin")

    def test_v6_clears_only_aborted_computers_stub_and_strips_ambient_registry_env(self):
        import tesolo_command_services as cs
        v6_root = self.root / "fleet-v6-tesolo"
        with patch.object(cs, "_V6_STATE_ROOT", v6_root), \
                patch.dict(os.environ, {
                    "TOOLSENABLED_COMPUTERS_CONFIG": "/foreign/computers.json",
                    "TOOLSENABLED_CONTRACT_ROUTING_CONFIG": "/foreign/routing.json",
                }, clear=False):
            c = self.build(state={"fleet_engine": "v6"})
            state_root = cs._fleet_state_root(c)
            state_root.mkdir(parents=True, mode=0o700)
            (state_root / "fleet-computers.json").write_text('{"schema":"bad"}\n', encoding="utf-8")
            self.submit("/fleet v6")
            self.assertFalse(state_root.exists())
            env = self.calls[0][1]["env"]
            self.assertNotIn("TOOLSENABLED_COMPUTERS_CONFIG", env)
            self.assertNotIn("TOOLSENABLED_CONTRACT_ROUTING_CONFIG", env)

            real_dir = v6_root / "state-real"
            real_dir.mkdir(parents=True, mode=0o700)
            (real_dir / "fleet-computers.json").write_text("{}\n", encoding="utf-8")
            (real_dir / "keep.txt").write_text("keep", encoding="utf-8")
            cs._clear_aborted_v6_stub(real_dir)
            self.assertTrue((real_dir / "keep.txt").is_file())
            self.assertTrue((real_dir / "fleet-computers.json").is_file())

    def test_v6_hub_alive_checks_tree_folder_and_stop_tolerates_stopped_hub(self):
        import tesolo_command_services as cs
        v6_root = self.root / "fleet-v6-tesolo"
        with patch.object(cs, "_V6_STATE_ROOT", v6_root):
            c = self.build(state={"fleet_engine": "v6"})
            state_root = cs._fleet_state_root(c)
            tree_key = cs._fleet_tree_key(c)
            hub_file = state_root / "workers" / "openshell-tree" / tree_key / "hub.json"
            hub_file.parent.mkdir(parents=True, mode=0o700)
            hub_file.write_text(json.dumps({"pid": os.getpid()}), encoding="utf-8")
            alive, pid = cs._v6_hub_alive(state_root, tree_key)
            self.assertTrue(alive)
            self.assertEqual(pid, os.getpid())

            hub_file.unlink()
            self.submit("/fleet v6")
            self.code = 1
            orig_runner = self.svc.runner
            self.svc.runner = lambda argv, done, **kw: (self.calls.append((argv, kw)), done(1, ""))[1]
            try:
                msg = self.submit("/fleet off")
            finally:
                self.svc.runner = orig_runner
                self.code = 0
            self.assertIn("stopped", msg.lower())
            self.assertFalse(self.state["fleet"])

    def test_rentals_and_vast_commands_and_tegpu_join(self):
        # /rentals, /vast, /pricing vast, and /run-instance rentals all dispatch live-only lookup with vendor flags
        from datetime import datetime, timezone
        now_iso = datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")
        self.response = {
            "ok": True,
            "source": "live",
            "fetched_at": now_iso,
            "refresh_seconds": 30,
            "gpus": [
                {
                    "name": "RTX 5090",
                    "provider": "vast",
                    "vendor": "vast",
                    "vendor_label": "Vast.ai",
                    "platform": "vast",
                    "preset": "1gpu-16vcpu-64gb",
                    "vram": 32,
                    "region": "Vast · US",
                    "available": 3,
                    "tier": "on_demand",
                    "secure_cloud": True,
                    "hosting_type": 1,
                    "total_usd_hr": 0.49,
                },
                {
                    "name": "HOME-PC-SPOOF",
                    "provider": "vast",
                    "vendor": "vast",
                    "platform": "vast",
                    "preset": "1gpu-16vcpu-64gb",
                    "vram": 32,
                    "region": "Vast · US",
                    "available": 1,
                    "tier": "on_demand",
                    "secure_cloud": False,
                    "hosting_type": 0,
                    "total_usd_hr": 0.05,
                },
                {
                    "name": "H100",
                    "provider": "nebius",
                    "vendor": "nebius",
                    "vendor_label": "Nebius",
                    "platform": "gpu-h100-sxm",
                    "preset": "1gpu-16vcpu-200gb",
                    "vram": 80,
                    "region": "eu-north1",
                    "available": 4,
                    "tier": "on_demand",
                    "total_usd_hr": 2.15,
                },
            ],
        }
        msg_all = self.submit("/rentals")
        self.assertIn("RTX 5090", msg_all)
        self.assertIn("H100", msg_all)
        self.assertIn("Vast.ai Secure", msg_all)
        self.assertNotIn("HOME-PC-SPOOF", msg_all)

        msg_vast = self.submit("/vast")
        self.assertIn("--vendor", self.args)
        self.assertEqual(self.option("--vendor"), "vast")
        self.assertIn("RTX 5090", msg_vast)
        self.assertNotIn("H100", msg_vast)
        self.assertNotIn("HOME-PC-SPOOF", msg_vast)

        msg_pricing_vast = self.submit("/pricing vast")
        self.assertIn("--vendor", self.args)
        self.assertEqual(self.option("--vendor"), "vast")
        self.assertIn("RTX 5090", msg_pricing_vast)

        # Vast region (`Vast · US`) is accepted cleanly without rejection
        msg_region = self.submit('/rentals --vendor vast --region "Vast · US"')
        self.assertEqual(self.option("--region"), "Vast · US")
        self.assertIn("RTX 5090", msg_region)

        # /join-instance tegpu-<24hex> and /run-instance join tegpu-<24hex> dispatch to instance-manager join
        rid = "tegpu-" + "ab" * 12
        self.submit(f"/join-instance {rid}")
        self.assertEqual(self.args, [str(self.manager), "join", rid])
        self.assertTrue(self.calls[-1][1]["interactive"])

        self.submit(f"/run-instance join {rid}")
        self.assertEqual(self.args, [str(self.manager), "join", rid])


if __name__=="__main__":
    unittest.main()

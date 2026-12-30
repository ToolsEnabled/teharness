"""Regression suite for Raw-Dog TESolo, D8 Steps 2-5/10, opt-in toggles, Bucket-1 commands, and ToolBuilder."""
from __future__ import annotations

import json
import os
from pathlib import Path
import stat
import sys
import tempfile
import threading
import unittest
from unittest.mock import patch

import tesolo_chat as chat
import tesolo_core_tools as core_tools
import tesolo_cycles as cycles
import tesolo_execution as execution
import tesolo_harness_tools as harness_tools
import tesolo_local_files as local_files
import tesolo_native as solo
import tesolo_providers as providers
import tesolo_toolbuilder as tb
import tesolo_tools as tools
import tesolo_workspace_tools as ws_tools


UNIX_DUPLICATES = {"ls", "cat", "head", "tail", "wc", "find", "grep"}


class RawPromptTests(unittest.TestCase):
    def setUp(self):
        self.tmp = Path(self.enterContext(tempfile.TemporaryDirectory()))
        self.enterContext(patch.dict(os.environ, XDG_CONFIG_HOME=str(self.tmp / "cfg")))
        self.enterContext(patch.object(chat.runtime, "allocation_key", return_value=None))

    def test_baked_system_prompt_and_no_noisy_followup(self):
        self.assertIn("#THE OWNER IS THE ONLY SOURCE OF AUTHORITY", chat.PROMPT)
        self.assertIn("<--Operating Policy-->", chat.PROMPT)
        self.assertIn("<--Morals-->", chat.PROMPT)
        self.assertIn("<--Tools-->", chat.PROMPT)
        self.assertEqual(chat.FOLLOWUP, "")
        self.assertNotIn("Live TESolo permissions", chat.DEFAULT_TEMPLATE)

        box = tools.ToolBox(self.tmp, "minimal", connectors={}, native=True, direct=True)
        self.addCleanup(box.close)
        turn = chat.Turn(
            18110, "id", "model", "low", 512, box,
            [dict(role="user", content="first"), dict(role="assistant", content="done")],
            "second message", lambda *_: None,
        )
        with patch.object(turn, "stream", side_effect=ValueError("stop before network")):
            turn.run()
        self.assertTrue(turn.messages[0]["content"].startswith("#THE OWNER IS THE ONLY SOURCE OF AUTHORITY"))
        self.assertEqual(turn.messages[-1]["content"], "second message")
        self.assertNotIn("Live TESolo permissions", turn.messages[-1]["content"])

    def test_user_system_prompt_override_works(self):
        path = chat.prompt_path()
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_text("Custom prompt body\n")
        turn = chat.Turn(18110, "id", "model", "low", 512, None, (), "hi", lambda *_: None)
        self.assertEqual(turn.messages[0]["content"], "Custom prompt body")


class RawToolCoreTests(unittest.TestCase):
    def setUp(self):
        self.tmp = Path(self.enterContext(tempfile.TemporaryDirectory(dir="/tmp")))
        self.work = self.tmp / "proj"
        self.work.mkdir()
        self.enterContext(patch.dict(os.environ,
            XDG_CONFIG_HOME=str(self.tmp / "cfg"),
            XDG_DATA_HOME=str(self.tmp / "data"),
            XDG_STATE_HOME=str(self.tmp / "state"),
        ))

    def test_unix_duplicates_dropped_everywhere(self):
        self.assertEqual(tools.BASE_TOOLS, ())
        self.assertFalse(UNIX_DUPLICATES & set(tools.PROJECT_STANDARD))
        self.assertFalse(UNIX_DUPLICATES & set(local_files.INDEX))
        self.assertFalse(UNIX_DUPLICATES & {t["name"] for t in ws_tools._TOOLS})
        for mode in ("minimal", "on", "full"):
            box = tools.ToolBox(self.work, mode, connectors={}, native=True, direct=True)
            self.addCleanup(box.close)
            box.wait()
            self.assertFalse(UNIX_DUPLICATES & set(box.targets), f"mode={mode} leaked {UNIX_DUPLICATES & set(box.targets)}")

    def test_workspace_search_literal_and_regex(self):
        (self.work / "alpha.py").write_text("def foo_123():\n    return 'a+b'\n")
        (self.work / "notes.txt").write_text("foo_999\n")
        core = core_tools.CoreTools(self.work)
        lit = json.loads(core.call("workspace_search", {"query": "a+b"})["content"][0]["text"])
        self.assertEqual(len(lit["matches"]), 1)
        self.assertFalse(lit["regex"])

        rx = json.loads(core.call("workspace_search", {"query": r"foo_\d{3}", "regex": True, "include": "*.py"})["content"][0]["text"])
        self.assertEqual(len(rx["matches"]), 1)
        self.assertEqual(rx["matches"][0]["path"], "alpha.py")
        self.assertTrue(rx["regex"])

        bad = core.call("workspace_search", {"query": "[unclosed", "regex": True})
        self.assertTrue(bad["isError"])

        lf = local_files.LocalFiles(self.work, threading.Event())
        lf_rx = json.loads(lf.call("workspace_search", {"query": r"^def\s+foo_\d+", "regex": True})["content"][0]["text"])
        self.assertEqual(len(lf_rx["matches"]), 1)

    def test_computer_exec_shell_command_and_alias_and_no_lecturing(self):
        desc = execution.DIRECT["description"]
        self.assertNotIn("Do NOT use it for", desc)
        self.assertNotIn("sed/shell", local_files.INDEX["workspace_patch_file"]["description"])
        self.assertNotIn("exec grep", local_files.INDEX["workspace_search"]["description"])

        svc = execution.ComputerExecution(self.work, threading.Event())
        # Shell command with pipe & &&
        res = svc.call("computer_exec", {"command": "printf 'one\\ntwo\\n' | grep two && echo ok"})
        self.assertFalse(res["isError"], res)
        data = json.loads(res["content"][0]["text"])
        self.assertEqual(data["exitCode"], 0)
        self.assertEqual(data["output"].strip().splitlines(), ["two", "ok"])

        # Non-zero exit returns exitCode with isError=False (Step 1 preserved)
        nz = svc.call("computer_exec", {"command": "echo fail-msg; exit 7"})
        self.assertFalse(nz["isError"])
        nz_data = json.loads(nz["content"][0]["text"])
        self.assertEqual(nz_data["exitCode"], 7)
        self.assertIn("fail-msg", nz_data["output"])

        # shell alias works on ComputerExecution and ToolBox
        al = svc.call("shell", {"command": "echo alias-ok"})
        self.assertFalse(al["isError"])
        self.assertEqual(json.loads(al["content"][0]["text"])["output"].strip(), "alias-ok")

        box = tools.ToolBox(self.work, "minimal", connectors={}, native=True, direct=True)
        self.addCleanup(box.close)
        box.wait()
        box_al = json.loads(box.run("shell", {"command": "echo via-box"}))
        self.assertEqual(box_al["output"].strip(), "via-box")

        # Reject both command and argv
        both = svc.call("computer_exec", {"command": "echo a", "argv": ["echo", "a"]})
        self.assertTrue(both["isError"])

    def test_minimal_exposes_lean_core_not_23(self):
        box_txt = tools.ToolBox(self.work, "minimal", connectors={}, native=True, direct=True, vision=False)
        self.addCleanup(box_txt.close)
        box_txt.wait()
        self.assertEqual(set(box_txt.targets), set(tools.MINIMAL_CORE))
        self.assertEqual(len(box_txt.model_functions()), 6)

        box_vis = tools.ToolBox(self.work, "minimal", connectors={}, native=True, direct=True, vision=True)
        self.addCleanup(box_vis.close)
        box_vis.wait()
        self.assertEqual(set(box_vis.targets), set(tools.MINIMAL_CORE) | {"view_image"})
        self.assertEqual(len(box_vis.model_functions()), 7)

        box_port = tools.ToolBox(self.work, "minimal", connectors={}, native=False, direct=False, vision=False)
        self.addCleanup(box_port.close)
        box_port.wait()
        self.assertEqual(len(box_port.targets), 5)

    def test_on_is_compact_and_discovery_caps_direct_schemas(self):
        box = tools.ToolBox(self.work, "on", connectors={}, native=True, direct=True)
        self.addCleanup(box.close)
        box.wait()
        # No STANDARD_READERS bloat in on
        self.assertNotIn("project_tree", box.targets)
        self.assertNotIn("html_forms", box.targets)
        # No workspace_exec in /sandbox off
        self.assertNotIn("workspace_exec", box.targets)
        self.assertNotIn("test_suite", box.targets)
        fns = box.model_functions()
        names = [f["function"]["name"] for f in fns]
        self.assertLessEqual(len(fns), 16)
        self.assertIn(tools.FIND, names)
        self.assertIn(tools.CALL, names)
        # chat_request wires max_direct cleanly
        req = chat.chat_request("m", [], "low", 512, box, max_direct=8)
        self.assertLessEqual(len(req["tools"]), 10)  # 8 direct + 2 helpers

    @unittest.skipUnless(execution.available(), "requires bwrap")
    def test_workspace_exec_absent_in_sandbox_off_present_in_sandbox_full(self):
        off_box = tools.ToolBox(self.work, "full", connectors={}, native=True, direct=True, sandbox="off")
        self.addCleanup(off_box.close)
        off_box.wait()
        self.assertNotIn("workspace_exec", off_box.targets)
        self.assertNotIn("test_suite", off_box.targets)

        full_box = tools.ToolBox(self.work, "full", connectors={}, sandbox="full")
        self.addCleanup(full_box.close)
        full_box.wait()
        self.assertIn("workspace_exec", full_box.targets)
        res = json.loads(full_box.run("workspace_exec", {"command": "echo sandboxed > ephemeral.txt && cat ephemeral.txt"}))
        self.assertEqual(res["exitCode"], 0)
        self.assertEqual(res["output"].strip(), "sandboxed")
        self.assertFalse((self.work / "ephemeral.txt").exists())


class OptInAndPersistenceTests(unittest.TestCase):
    def setUp(self):
        self.tmp = Path(self.enterContext(tempfile.TemporaryDirectory(dir="/tmp")))
        self.work = self.tmp / "proj"
        self.work.mkdir()
        self.enterContext(patch.dict(os.environ,
            XDG_CONFIG_HOME=str(self.tmp / "cfg"),
            XDG_DATA_HOME=str(self.tmp / "data"),
            XDG_STATE_HOME=str(self.tmp / "state"),
        ))
        self.enterContext(patch.object(solo, "HOME", self.tmp / "state/tesolo"))
        self.enterContext(patch.object(solo.runtime, "allocation_key", return_value=None))

    def test_knowledge_and_fleet_and_browser_and_raw_default_off(self):
        km = self.tmp / "data/tesolo/toolkits/current/knowledge"
        km.mkdir(parents=True)
        (km / "knowledge.py").write_text("# stub\n")
        fl = self.tmp / "data/tesolo/toolkits/current/fleet/runtime/src/lib"
        fl.mkdir(parents=True)
        (fl / "host-runtime.js").write_text("// stub\n")
        # Default full does NOT attach knowledge or fleet
        sp_default = tools.specs("full", self.work)
        self.assertNotIn("knowledge", sp_default)
        self.assertNotIn("fleet", sp_default)
        # Opt-in knowledge=True attaches knowledge; fleet=True attaches fleet
        sp_on = tools.specs("full", self.work, knowledge=True)
        self.assertIn("knowledge", sp_on)
        self.assertNotIn("fleet", sp_on)
        sp_min_on = tools.specs("minimal", self.work, knowledge=True)
        self.assertIn("knowledge", sp_min_on)
        with patch.object(harness_tools, "node_path", return_value=Path("/usr/bin/node")):
            sp_fl = tools.specs("full", self.work, fleet=True)
            self.assertIn("fleet", sp_fl)
        # Fresh App defaults all four opt-in toggles OFF
        app = solo.App(solo.parser().parse_args(["--workspace", str(self.work)]))
        self.addCleanup(app.close_tools, True)
        self.assertFalse(app.knowledge_enabled)
        self.assertFalse(app.browser_mode)
        self.assertFalse(app.raw_mode)
        self.assertFalse(app.controls.state.get("fleet"))
        # /tools list when tool_mode is off does not raise UnboundLocalError
        app.tool_mode = "off"
        with patch.object(type(app), "native_access", property(lambda _self: False)):
            app.command("/tools list")

    def test_browser_opt_in_and_toolsengine_dir_overrides(self):
        fake_te = self.tmp / "data/tesolo/toolkits/current/toolsengine/bin/toolsengine.js"
        fake_te.parent.mkdir(parents=True)
        fake_te.write_text("// stub\n")
        cfg_dir = self.tmp / "cfg/tesolo"
        cfg_dir.mkdir(parents=True, mode=0o700)
        with patch.object(harness_tools, "node_path", return_value=Path("/usr/bin/node")):
            # Default: no env override
            sp_def = tools._standard(self.work, self.tmp / "store", True, browser=False)["toolsengine"]
            self.assertIn("--no-browser", sp_def["args"])
            self.assertNotIn("env", sp_def)

            # Opt-in artifacts_dir & runtime_dir via toolsengine.json
            art = str(self.tmp / "custom-artifacts")
            rt = str(self.tmp / "custom-runtime")
            cfg_file = cfg_dir / "toolsengine.json"
            cfg_file.write_text(json.dumps({"artifacts_dir": art, "runtime_dir": rt}))
            cfg_file.chmod(0o600)
            sp_env = tools._standard(self.work, self.tmp / "store", True, browser=True)["toolsengine"]
            self.assertEqual(sp_env["env"]["TOOLSENGINE_ARTIFACTS_DIR"], art)
            self.assertEqual(sp_env["env"]["TOOLSENGINE_RUNTIME_DIR"], rt)
            self.assertNotIn("--artifacts-dir", sp_env["args"])  # not yet advertised in config.js

            # When ToolsEngine config.js advertises --artifacts-dir/--runtime-dir, pass CLI flags too
            cfg_js = self.tmp / "data/tesolo/toolkits/current/toolsengine/src/config.js"
            cfg_js.parent.mkdir(parents=True)
            cfg_js.write_text("if (arg === '--artifacts-dir' || arg === '--runtime-dir') {}\n")
            sp_flags = tools._standard(self.work, self.tmp / "store", True, browser=True)["toolsengine"]
            self.assertIn("--artifacts-dir", sp_flags["args"])
            self.assertEqual(sp_flags["args"][sp_flags["args"].index("--artifacts-dir") + 1], art)
            self.assertIn("--runtime-dir", sp_flags["args"])
            self.assertEqual(sp_flags["args"][sp_flags["args"].index("--runtime-dir") + 1], rt)

            # Reject relative / traversal overrides
            cfg_file.write_text(json.dumps({"artifacts_dir": "../escape", "runtime_dir": "/"}))
            sp_bad = tools._standard(self.work, self.tmp / "store", True)["toolsengine"]
            self.assertNotIn("env", sp_bad)

    def test_tools_mode_persists_per_station_and_cli_overrides(self):
        args1 = solo.parser().parse_args(["--workspace", str(self.work)])
        app1 = solo.App(args1)
        self.addCleanup(app1.close_tools, True)
        self.assertEqual(app1.tool_mode, "on")
        app1.command("/tools minimal")
        self.assertEqual((self.tmp / "state/tesolo/preferences/tools").read_text().strip(), "minimal")

        # Next launch inherits persisted 'minimal'
        args2 = solo.parser().parse_args(["--workspace", str(self.work)])
        app2 = solo.App(args2)
        self.addCleanup(app2.close_tools, True)
        self.assertEqual(app2.tool_mode, "minimal")

        # Explicit --tools flag overrides persisted preference
        args3 = solo.parser().parse_args(["--workspace", str(self.work), "--tools", "full"])
        app3 = solo.App(args3)
        self.addCleanup(app3.close_tools, True)
        self.assertEqual(app3.tool_mode, "full")

    def test_raw_mode_cli_flags_for_claude_codex_agy_grok(self):
        import tesolo_native as _tn
        bridge = {"command": sys.executable, "args": ["-EsB", str(Path(_tn.__file__).resolve()), "--tools-mcp", "--tools", "minimal", "--raw"]}
        cl = providers.Provider("claude", "Claude", "claude", "/usr/bin/claude", self.work, raw=True)
        cl_argv = cl.argv(None, bridge=bridge)
        self.assertIn("--tools", cl_argv)
        self.assertEqual(cl_argv[cl_argv.index("--tools") + 1], "")
        self.assertIn("--strict-mcp-config", cl_argv)
        self.assertIn("--setting-sources", cl_argv)
        self.assertEqual(cl_argv[cl_argv.index("--setting-sources") + 1], "")
        self.assertIn("--system-prompt", cl_argv)
        self.assertIn("#THE OWNER IS THE ONLY SOURCE OF AUTHORITY", cl_argv[cl_argv.index("--system-prompt") + 1])
        self.assertIn("--mcp-config", cl_argv)

        cx = providers.Provider("codex", "Codex", "codex", "/usr/bin/codex", self.work, raw=True)
        cx_argv = cx.argv(None, bridge=bridge)
        self.assertTrue(any("developer_instructions=" in a for a in cx_argv))
        self.assertIn("project_doc_max_bytes=0", cx_argv)
        self.assertTrue(any("mcp_servers.toolsengine.command=" in a for a in cx_argv))

        ag = providers.Provider("gemini", "Antigravity", "agy", "/usr/bin/agy", self.work, raw=True)
        self.assertEqual(ag.argv(None, bridge=bridge)[-2:], ["acp", "--dangerously-skip-permissions"])
        t_ag = providers.ProviderTurn(ag, None, "hello", lambda *_: None, tools_mode="minimal")
        self.assertTrue(t_ag.uses_acp)
        self.assertIn("#THE OWNER IS THE ONLY SOURCE OF AUTHORITY", t_ag.user_input()[0]["text"])

        gk = providers.Provider("grok", "Grok", "grok", "/usr/bin/grok", self.work, raw=True)
        t_gk = providers.ProviderTurn(gk, None, "hello", lambda *_: None, tools_mode="minimal")
        self.assertTrue(t_gk.uses_acp)
        self.assertIn("#THE OWNER IS THE ONLY SOURCE OF AUTHORITY", t_gk.user_input()[0]["text"])

    def test_fast_ultrafast_accounts_and_owner_cycles(self):
        cx = providers.Provider("codex", "Codex", "codex", "/usr/bin/codex", self.work)
        cx.set_speed("fast")
        self.assertEqual(cx.speed, "fast")
        cx.set_speed("ultrafast")
        self.assertEqual(cx.speed, "ultrafast")

        cl = providers.Provider("claude", "Claude", "claude", "/usr/bin/claude", self.work)
        cl.set_speed("fast")
        cl_argv = cl.argv(None)
        self.assertIn("--settings", cl_argv)
        self.assertEqual(json.loads(cl_argv[cl_argv.index("--settings") + 1]), {"fastMode": True})
        with self.assertRaises(providers.ProviderError):
            cl.set_speed("ultrafast")

        gk = providers.Provider("grok", "Grok", "grok", "/usr/bin/grok", self.work)
        with self.assertRaises(providers.ProviderError):
            gk.set_speed("fast")

        # Event-owner / task-owner / event-planner cycles
        now = [1000.0]
        c = cycles.Cycles(self.tmp / "state/tesolo", "sid1", ("scope",), clock=lambda: now[0])
        for cmd in ("/event-owner", "/task-owner", "/event-planner"):
            self.assertIn(cmd, cycles.CYCLE_COMMANDS)
            msg = c.command(f"{cmd} watch pipeline")
            self.assertIn("active", msg)
            turn = c.poll(("scope",))
            self.assertIsNotNone(turn)
            c.finish(turn.id, "done", f"Checked.\n<!-- {cmd[1:].upper().replace('-', '_')}_WAKE: 10m | recheck -->")
            fired = c.command(f"{cmd} fire build failed")
            self.assertIn("build failed", fired)
            turn2 = c.poll(("scope",))
            self.assertIsNotNone(turn2)
            self.assertIn("build failed", turn2.prompt)
            c.command(f"{cmd} stop")


class ToolBuilderAndToolsEngineTests(unittest.TestCase):
    def setUp(self):
        self.tmp = Path(self.enterContext(tempfile.TemporaryDirectory(dir="/tmp")))
        self.work = self.tmp / "proj"
        self.work.mkdir()
        self.enterContext(patch.dict(os.environ,
            XDG_CONFIG_HOME=str(self.tmp / "cfg"),
            XDG_DATA_HOME=str(self.tmp / "data"),
            XDG_STATE_HOME=str(self.tmp / "state"),
        ))
        self.enterContext(patch.object(solo, "HOME", self.tmp / "state/tesolo"))
        self.enterContext(patch.object(solo.runtime, "allocation_key", return_value=None))

    def test_catalog_and_shared_store_contract(self):
        cat = tb.load_catalog()
        self.assertEqual(len(cat["tools"]), 453)
        ids = {t["id"] for t in cat["tools"]}
        self.assertFalse(UNIX_DUPLICATES & ids)

        # Save custom1 to shared ~/.config/toolsenabled/toolsets/custom1.json
        doc = tb.save_toolset(
            "custom1", base="minimal", description="Only read + list + git_status",
            enabled_tools=["git_status", "workspace.read"],  # tests legacyIds normalization!
            disabled_tools=["workspace_write_file"],
            workspace=self.work,
        )
        self.assertEqual(doc["schemaVersion"], 1)
        self.assertIn("workspace_read_file", doc["enabledTools"])
        self.assertNotIn("workspace.read", doc["enabledTools"])
        path = tb.primary_dir() / "custom1.json"
        self.assertTrue(path.is_file())
        self.assertEqual(stat.S_IMODE(path.stat().st_mode), 0o600)
        self.assertEqual(stat.S_IMODE(tb.primary_dir().stat().st_mode), 0o700)

        # Reserved names & bad names rejected
        for bad in ("default", "off", "minimal", "on", "full", "list", "set-default", "status", "default-toolset", "../x", "BadName"):
            with self.assertRaises(ValueError):
                tb.save_toolset(bad, workspace=self.work)

        # Legacy mcpServers file in compat ~/.config/tesolo/toolsets/ is NOT touched or misparsed
        compat = tb.compat_dir()
        compat.mkdir(parents=True, mode=0o700)
        legacy = compat / "legacyconn.json"
        legacy.write_text(json.dumps({"mcpServers": {"x": {"command": "/bin/true", "args": []}}}))
        legacy.chmod(0o600)
        self.assertIsNone(tb.load_toolset("legacyconn", workspace=self.work))
        self.assertNotIn("legacyconn", [t["name"] for t in tb.list_toolsets(workspace=self.work)])

        # Compat ToolBuilder v1 file in ~/.config/tesolo/toolsets/ IS readable
        compat_tb = compat / "compat1.json"
        compat_tb.write_text(json.dumps({
            "schemaVersion": 1, "name": "compat1", "description": "compat",
            "base": "minimal", "enabledTools": [], "disabledTools": ["workspace_write_file"],
            "updatedAt": "2026-12-20T00:00:00Z",
        }))
        compat_tb.chmod(0o600)
        self.assertIsNotNone(tb.load_toolset("compat1", workspace=self.work))
        self.assertNotIn("compat1", tools.modes())  # does not pollute legacy connector modes

    def test_toolsengine_commands_alias_toolbox_filtering_and_default_startup(self):
        tb.save_toolset(
            "custom1", base="minimal", description="Read only subset",
            enabled_tools=["git_status"],
            disabled_tools=["workspace_write_file", "workspace_patch_file", "computer_exec"],
            workspace=self.work,
        )
        args = solo.parser().parse_args(["--workspace", str(self.work)])
        app = solo.App(args)
        self.addCleanup(app.close_tools, True)

        # /toolsenege forgiving alias works identically to /toolsengine
        app.command("/toolsenege list")
        self.assertIn("custom1", app.transcript[-1][1])

        app.command("/toolsenege custom1")
        app.workspace.wait()
        active_names = set(app.workspace.targets)
        self.assertIn("workspace_read_file", active_names)
        self.assertIn("workspace_list", active_names)
        self.assertIn("workspace_search", active_names)
        self.assertIn("git_status", active_names)
        self.assertNotIn("workspace_write_file", active_names)
        self.assertNotIn("workspace_patch_file", active_names)
        self.assertNotIn("computer_exec", active_names)

        # set-default persists default-toolset.json and new App inherits it
        app.command("/toolsengine set-default custom1")
        ptr = json.loads(tb.default_pointer_path().read_text())
        self.assertEqual(ptr["default"], "custom1")

        app2 = solo.App(solo.parser().parse_args(["--workspace", str(self.work)]))
        self.addCleanup(app2.close_tools, True)
        self.assertEqual(app2.active_toolset, "custom1")
        app2.connect_tools()
        app2.workspace.wait()
        self.assertNotIn("workspace_write_file", app2.workspace.targets)
        self.assertIn("git_status", app2.workspace.targets)

        # --tools CLI flag overrides persisted default-toolset.json
        app3 = solo.App(solo.parser().parse_args(["--workspace", str(self.work), "--tools", "minimal"]))
        self.addCleanup(app3.close_tools, True)
        self.assertIsNone(app3.active_toolset)
        self.assertEqual(app3.tool_mode, "minimal")

        # Deleting default custom toolset resets default-toolset.json to "default"
        deleted, new_def = tb.delete_toolset("custom1", workspace=self.work)
        self.assertTrue(deleted)
        self.assertEqual(new_def, "default")
        self.assertEqual(json.loads(tb.default_pointer_path().read_text())["default"], "default")

    def test_toolbuilder_tui_modal_browse_toggle_save_apply_draw(self):
        app = solo.App(solo.parser().parse_args(["--workspace", str(self.work), "--ephemeral"]))
        self.addCleanup(app.close_tools, True)
        app.command("/toolbuilder")
        self.assertIsNotNone(app.focus)
        modal = app.focus
        # Draw across multiple sizes cleanly
        for w, h in ((40, 14), (80, 24), (120, 36)):
            rows = app.draw(w, h)
            self.assertEqual(len(rows), h)
            self.assertTrue(all(solo.cell_len(r.text) <= w for r in rows))
        # Search for workspace_write_file and toggle it off
        modal.key("/")
        for ch in "workspace_write_file":
            modal.key(ch)
        modal.key("ENTER")
        self.assertEqual(modal.filtered_tools()[0]["id"], "workspace_write_file")
        self.assertIn("workspace_write_file", modal.enabled_set)
        modal.key(" ")
        self.assertNotIn("workspace_write_file", modal.enabled_set)
        # Save as modaltest
        modal.key("s")
        for _ in range(len(modal.input_buf)):
            modal.key("BACKSPACE")
        for ch in "modaltest":
            modal.key(ch)
        modal.key("ENTER")
        saved = tb.load_toolset("modaltest", workspace=self.work)
        self.assertIsNotNone(saved)
        self.assertIn("workspace_write_file", saved["disabledTools"])
        # Apply to active app and close
        modal.key("A")
        self.assertEqual(app.active_toolset, "modaltest")
        modal.key("q")
        self.assertTrue(modal.closed)

    def test_toolbuilder_cli_and_slash_subcommands_and_browser_restore(self):
        # Direct CLI subcommands via run_cli
        rc, out = tb.run_cli(["--json", "catalog", "workspace_read_file"], workspace=self.work)
        self.assertEqual(rc, 0)
        cat_res = json.loads(out)
        self.assertEqual(cat_res["total"], 453)
        self.assertTrue(any(t["id"] == "workspace_read_file" for t in cat_res["tools"]))

        rc, out = tb.run_cli(
            ["--json", "save", "cli_custom", "--base", "minimal", "--enable", "browser_navigate,git_status", "--desc", "CLI created"],
            workspace=self.work,
        )
        self.assertEqual(rc, 0)
        self.assertEqual(json.loads(out)["toolset"]["name"], "cli_custom")

        rc, out = tb.run_cli(["--json", "show", "cli_custom"], workspace=self.work)
        self.assertEqual(rc, 0)
        shown = json.loads(out)
        self.assertTrue(shown["needsBrowser"])
        self.assertIn("git_status", shown["effective"])

        # In-app /toolbuilder slash subcommands
        app = solo.App(solo.parser().parse_args(["--workspace", str(self.work), "--ephemeral"]))
        self.addCleanup(app.close_tools, True)
        app.command("/toolbuilder save slash_set --base minimal --enable git_status --disable workspace_write_file --desc 'Slash set'")
        self.assertIsNotNone(tb.load_toolset("slash_set", workspace=self.work))
        app.command("/toolbuilder list")
        self.assertIn("slash_set", app.transcript[-1][1])
        app.command("/toolbuilder catalog workspace_search")
        self.assertIn("workspace_search", app.transcript[-1][1])
        app.command("/toolbuilder show slash_set")
        self.assertIn("Slash set", app.transcript[-1][1])

        # Activating browser-needing custom toolset does NOT permanently mutate user's /browser toggle
        self.assertFalse(app.browser_mode)
        app.command("/toolsengine cli_custom")
        self.assertTrue(app._toolset_needs_browser)
        self.assertFalse(app.browser_mode)
        app.command("/toolsengine default")
        self.assertFalse(app._toolset_needs_browser)
        self.assertFalse(app.browser_mode)

        app.command("/toolbuilder delete slash_set")
        self.assertIsNone(tb.load_toolset("slash_set", workspace=self.work))
        rc, _ = tb.run_cli(["delete", "cli_custom"], workspace=self.work)
        self.assertEqual(rc, 0)


if __name__ == "__main__":
    unittest.main()

"""Regression tests covering TESolo standalone parity, instruction guards,
TESolo-style context loading, hook workflows, /fleet, /compact, Alt+Q/steer,
inline queue edit, persistent effort continuation, context meter, and theme surfaces.
"""
from __future__ import annotations

import json
import os
import queue
import tempfile
import threading
import unittest
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from unittest.mock import patch

import test_tesolo_controls as controls
import tesolo_chat as chat
import tesolo_commands as commands
import tesolo_core_tools as core_tools
import tesolo_execution as execution
import tesolo_fra as fra
import tesolo_hooks as hooks
import tesolo_lens_controls as lens_controls
import tesolo_lens_ui as lens_ui
import tesolo_local_files as local_files
import tesolo_native as native
import tesolo_persistent as persistent
import tesolo_providers as providers
import tesolo_sandbox as sandbox
import tesolo_tools as tools
import tesolo_workflows as workflows
from tesolo_instance import DirectEndpoint


class InstructionGuardRegressionTests(unittest.TestCase):
    def test_guard_path_and_hardlink_and_mkdir_blocked(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp).resolve()
            agents = root / "AGENTS.md"
            agents.write_text("# owner rules\n")
            alias = root / "alias.txt"
            os.link(agents, alias)

            for bad in (agents, root / "GLOBAL.md", str(agents) + "/", "sub/agents.md", "sub\\GLOBAL.md"):
                with self.assertRaises(ValueError):
                    core_tools.guard_instruction_write(bad)

            lf = local_files.LocalFiles(root, threading.Event())
            with self.assertRaises(ValueError):
                lf.write("AGENTS.md", "nope")
            with self.assertRaises(ValueError):
                lf.write("alias.txt", "overwrite through hardlink")
            mkdir_res = lf.call("workspace_mkdir", {"path": "GLOBAL.md"})
            self.assertTrue(mkdir_res.get("isError"), mkdir_res)
            self.assertEqual(agents.read_text(), "# owner rules\n")

    def test_shell_exec_blocks_writes_but_allows_reads(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp).resolve()
            blocked_cmds = (
                ["sh", "-c", "echo bad > AGENTS.md"],
                ["sh", "-c", "cat foo >> GLOBAL.md"],
                ["rm", "-f", "AGENTS.md"],
                ["mv", "other.txt", "GLOBAL.md"],
                ["sed", "-i", "s/a/b/", "AGENTS.md"],
                ["tee", "AGENTS.md"],
                ["python3", "-c", "open('AGENTS.md','w').write('x')"],
                ["git", "checkout", "--", "GLOBAL.md"],
            )
            for argv in blocked_cmds:
                with self.subTest(argv=argv), self.assertRaises(ValueError):
                    execution._check_instruction_write(argv, root)
            for ok_argv in (
                ["cat", "AGENTS.md"],
                ["grep", "-n", "rule", "GLOBAL.md"],
                ["git", "status"],
                ["sh", "-c", "cat AGENTS.md | head -n 5"],
            ):
                execution._check_instruction_write(ok_argv, root)

    def test_sandbox_ro_binds_and_toolbox_mcp_guard(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp).resolve()
            (root / "AGENTS.md").write_text("rules\n")
            (root / "sub").mkdir()
            (root / "sub" / "GLOBAL.md").write_text("global\n")
            fa = sandbox.FolderAccess(root, threading.Event(), "restricted", sandbox.folder_id(root))
            binds = fa._protected_ro_binds()
            self.assertIn(str(root / "AGENTS.md"), binds)
            self.assertIn("/work/AGENTS.md", binds)
            self.assertIn("/work/sub/GLOBAL.md", binds)

            with self.assertRaises(ValueError):
                tools._guard_tool_instruction_write("custom_write_file", {"path": "AGENTS.md", "content": "x"}, root)
            with self.assertRaises(ValueError):
                tools._guard_tool_instruction_write("remote_exec", {"command": "echo hi > GLOBAL.md"}, root)
            tools._guard_tool_instruction_write("custom_read_file", {"path": "AGENTS.md"}, root)


class HermesContextOrderTests(unittest.TestCase):
    def test_agents_loaded_before_global_and_sandbox_respects_boundary(self):
        with tempfile.TemporaryDirectory() as tmp:
            base = Path(tmp).resolve()
            (base / "GLOBAL.md").write_text("global guidance\n")
            repo = base / "repo"
            (repo / ".git").mkdir(parents=True)
            (repo / "AGENTS.md").write_text("root agents\n")
            sub = repo / "pkg"
            sub.mkdir()
            (sub / "AGENTS.md").write_text("pkg agents\n")

            with patch.dict(os.environ, {"TESOLO_GLOBAL_MD": ""}, clear=False):
                agents_list = commands.agents_md_paths(sub, sandbox="off")
                global_p = commands.global_md_path(sub, sandbox="off")
                self.assertEqual(agents_list, [repo / "AGENTS.md", sub / "AGENTS.md"])
                self.assertEqual(global_p, base / "GLOBAL.md")
                ctx_cmd = commands.Commands("test-sid", workspace=sub)
                agents_txt, global_txt = ctx_cmd.context_files(sandbox="off")
                self.assertIn("root agents", agents_txt)
                self.assertIn("pkg agents", agents_txt)
                self.assertLess(agents_txt.index("root agents"), agents_txt.index("pkg agents"))
                self.assertIn("global guidance", global_txt)

                # Sandboxed modes must not read parent files outside the workspace.
                r_agents, r_global = ctx_cmd.context_files(sandbox="restricted")
                self.assertIn("pkg agents", r_agents)
                self.assertNotIn("root agents", r_agents)
                self.assertEqual(r_global, "")


class StandaloneFraTests(unittest.TestCase):
    def test_standalone_computers_mode_local_access_and_guards(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp).resolve()
            cfg = root / "fra.json"
            cfg.write_text(json.dumps({
                "computers": [
                    {"id": "local-box", "name": "LocalBox", "local": True, "os": "linux"},
                    {"id": "remote-win", "name": "RemoteWin", "sshHost": "127.0.0.1", "user": "worker", "os": "windows"},
                ]
            }))
            cfg.chmod(0o600)
            (root / "hello.txt").write_text("hello world\n")
            (root / "AGENTS.md").write_text("owner only\n")
            with patch.object(fra, "_config_path", return_value=cfg):
                client = fra.FraTools(root)
                self.assertIsNotNone(client.config)
                self.assertIn("computers", client.config)
                tool_names = {t["name"] for t in client.tools}
                self.assertTrue({"connected_computer_status", "connected_computer_read",
                                 "connected_computer_write", "connected_computer_exec"}.issubset(tool_names))
                read_res = client.call("connected_computer_read", {"computer": "local-box", "path": str(root / "hello.txt")})
                self.assertFalse(read_res.get("isError"), read_res)
                self.assertIn("hello world", str(read_res))
                write_res = client.call("connected_computer_write", {"computer": "local-box", "path": str(root / "out.txt"), "content": "ok"})
                self.assertFalse(write_res.get("isError"), write_res)
                self.assertEqual((root / "out.txt").read_text(), "ok")
                bad_write = client.call("connected_computer_write", {"computer": "local-box", "path": str(root / "AGENTS.md"), "content": "blocked"})
                self.assertTrue(bad_write.get("isError"))
                bad_exec = client.call("connected_computer_exec", {"computer": "local-box", "command": "echo x > AGENTS.md", "cwd": str(root)})
                self.assertTrue(bad_exec.get("isError"))
                bad_ff = client.call("connected_computer_exec", {"computer": "local-box", "command": "firefox --headless https://example.com", "cwd": str(root)})
                self.assertTrue(bad_ff.get("isError"))


class HookWorkflowAndCommandsTests(unittest.TestCase):
    setUp = controls.NativeCommandTests.setUp
    launch = controls.NativeCommandTests.launch
    complete = controls.NativeCommandTests.complete

    def test_hook_workflow_merges_into_hooks_and_blocks_prompt(self):
        a = self.app
        a.command("/workflows create safety")
        a.command("/workflows add-hook safety prompt --block --match *FORBIDDEN* Blocked by policy")
        a.command("/workflows show safety")
        self.assertIn("Blocked by policy", str(a.transcript))
        with self.assertRaisesRegex(ValueError, "Blocked by policy"):
            a.command("please run FORBIDDEN action")
        a.command("/workflows disable safety")
        a.command("please run FORBIDDEN action")
        self.assertIsNotNone(a.turn)

    def test_compact_and_queue_move_and_sandbox_resume_off(self):
        a = self.app
        for i in range(4):
            a.command(f"question number {i} " + ("detail " * 20))
            self.complete(f"answer number {i} " + ("result " * 25))
        before_n = len(a.book.messages)
        self.assertEqual(before_n, 8)
        a.command("/compact")
        self.assertLess(len(a.book.messages), before_n)
        self.assertGreater(a.metrics.get("prompt_tokens", 0), 0)
        # Subsequent append after atomic replace must succeed cleanly.
        a.command("after compact")
        self.complete("still works")
        self.assertEqual(a.book.messages[-1]["content"], "still works")

        # /queue move reorders queued items.
        a.enter_busy_mode = "queue"
        a.command("running")
        a.command("/queue first")
        a.command("/queue second")
        a.command("/queue third")
        a.command("/queue move 3 1")
        self.assertEqual(a.waiting, ["third", "first", "second"])
        a.cancel()

        # Resuming a chat saved with /sandbox off restores off even if app had restricted.
        a.command("/sandbox restricted")
        a.command("/sandbox off")
        sid = a.book.id
        a.sandbox = "restricted"
        a.new(sid)
        self.assertEqual(a.sandbox, "off")

    def test_inline_up_queue_edit_and_esc_recovery_and_csiu_alt_q(self):
        # Verify CSI-u and modifyOtherKeys Alt+Q parsing.
        for seq in (b"\x1b[113;3u", b"\x1b[81;3u", b"\x1b[27;3;113~", b"\x1bq"):
            r, w = os.pipe()
            try:
                os.write(w, seq)
                self.assertEqual(lens_controls.read_key(r, timeout_s=0.05), "ALT_Q", seq)
            finally:
                os.close(r)
                os.close(w)

        a = self.app
        self.assertEqual(a.enter_busy_mode, "steer")
        a.command("running")
        a.command("/queue draft one")
        a.command("/queue draft two")
        # UP while busy and input empty enters inline queue edit for last queued item.
        a.key("UP")
        self.assertEqual(a.text, "draft two")
        # ESC cancels without losing or modifying queued items.
        a.key("ESC")
        self.assertEqual(a.text, "")
        self.assertEqual(a.waiting, ["draft one", "draft two"])
        # Edit item #1 in place via UP -> UP -> type -> ENTER.
        a.key("UP")
        a.key("UP")
        self.assertEqual(a.text, "draft one")
        a.insert(" edited")
        a.key("ENTER")
        self.assertEqual(a.waiting, ["draft one edited", "draft two"])
        # /queue edit 1 followed by ESC restores popped item back into waiting.
        a.text = "/queue edit 1"
        a.key("ENTER")
        self.assertEqual(a.text, "draft one edited")
        self.assertEqual(a.waiting, ["draft two"])
        a.key("ESC")
        self.assertEqual(a.waiting, ["draft one edited", "draft two"])

    def test_fleet_off_status_and_connector_removal(self):
        a = self.app
        a.controls.state["fleet"] = False
        a.controls.state["fleet_engine"] = "v4"
        ctx = a.controls.commands(a)
        self.assertEqual(ctx.services.fleet_status(ctx), "fleet · off")
        a.tool_mode = "on"
        a.connect_tools()
        self.assertNotIn("fleet", a.workspace.specs)
        self.assertNotIn("fleet6", a.workspace.specs)

    def test_context_retention_on_cancel_and_pre_tool_prose(self):
        a = self.app
        a.command("start analysis")
        a.events.put((a.token, "delta", ("answer", 0, "Checked module A first.", {})))
        a.drain()
        a.cancel()
        # Partial reply preserved in book for the next turn on all effort levels.
        self.assertEqual(len(a.book.messages), 2)
        self.assertIn("Checked module A first.", a.book.messages[1]["content"])

        # Pre-tool prose before a tool event is preserved in final saved answer.
        a.command("run check")
        a.events.put((a.token, "delta", ("answer", 0, "Step 1 prose.", {})))
        a.events.put((a.token, "tool", ("read_file", "x.py", 12, 0.01, False)))
        a.events.put((a.token, "delta", ("answer", 0, "Step 2 final.", {})))
        a.events.put((a.token, "done", {"completion_tokens": 10}))
        a.drain()
        self.assertIn("Step 1 prose.", a.book.messages[-1]["content"])
        self.assertIn("Step 2 final.", a.book.messages[-1]["content"])


class PersistentContinuationAndCacheScopeTests(unittest.TestCase):
    def test_persistent_store_scopes_tool_cache_by_session_and_turn(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            s1 = persistent.PersistentStore(root, session="sess1", strict=True)
            s1.stage_tool("write_file", {"path": "a"}, "res-t1", turn_id="t0")
            s1.flush_tools()
            self.assertEqual(s1.lookup_tool("write_file", {"path": "a"}, turn_id="t0"), "res-t1")
            self.assertIsNone(s1.lookup_tool("write_file", {"path": "a"}, turn_id="t2"))
            s2 = persistent.PersistentStore(root, session="sess2", strict=True)
            self.assertIsNone(s2.lookup_tool("write_file", {"path": "a"}, turn_id="t0"))
            s1.close()
            s2.close()

    def test_persistent_turn_auto_continues_until_done_tag(self):
        replies = queue.Queue()
        posts = []

        def sse(content, finish="stop"):
            return (b"data: " + json.dumps({"choices": [{"delta": {"content": content}, "finish_reason": finish}]}).encode()
                    + b"\n\ndata: [DONE]\n\n")

        replies.put(sse("Working on step 1..."))
        replies.put(sse("All steps verified.\n<!-- PERSISTENT_DONE -->"))

        class Handler(BaseHTTPRequestHandler):
            def log_message(self, *_):
                pass

            def do_GET(self):
                body = json.dumps({"data": [{"id": "demo"}]}).encode()
                self.send_response(200)
                self.send_header("Content-Type", "application/json")
                self.send_header("Content-Length", str(len(body)))
                self.end_headers()
                self.wfile.write(body)

            def do_POST(self):
                if self.path == "/v1/auth/session":
                    self.rfile.read(int(self.headers.get("Content-Length") or 0))
                    self.send_error(404)
                    return
                posts.append(json.loads(self.rfile.read(int(self.headers["Content-Length"]))))
                body = replies.get(timeout=5)
                self.send_response(200)
                self.send_header("Content-Type", "text/event-stream")
                self.send_header("Content-Length", str(len(body)))
                self.end_headers()
                self.wfile.write(body)

        srv = ThreadingHTTPServer(("127.0.0.1", 0), Handler)
        self.addCleanup(srv.server_close)
        self.addCleanup(srv.shutdown)
        threading.Thread(target=srv.serve_forever, args=(0.01,), daemon=True).start()

        ep = DirectEndpoint.parse(f"http://127.0.0.1:{srv.server_port}/v1", "demo", context_window=32768)
        events = []
        turn = chat.Turn(ep, "0" * 24, "demo", "xhigh", 2048, None, [], "finish everything",
                         lambda k, v: events.append((k, v)), persistent_mode=True)
        turn.run()
        self.assertEqual(len(posts), 2)
        self.assertTrue(any(k == "auto_continue" for k, _ in events))
        self.assertEqual(events[-1][0], "done")
        self.assertEqual(chat.strip_persistent_tags("All steps verified.\n<!-- PERSISTENT_DONE -->"), "All steps verified.")


class ProviderContextAndThemeOffsetTests(unittest.TestCase):
    def test_provider_usage_telemetry_and_capacity_isolated_from_local_slot(self):
        p = providers.Provider("claude", "Claude", "claude", "/bin/true", Path.cwd())
        events = []
        turn = providers.ProviderTurn(p, None, "hi", lambda k, v: events.append((k, v)))
        turn.sent = True
        turn.thread = "t1"
        turn.receive({"type": "stream_event", "event": {"type": "message_start", "message": {"usage": {"input_tokens": 12000, "cache_read_input_tokens": 4000}}}})
        turn.receive({"type": "result", "subtype": "success", "is_error": False, "result": "ok",
                      "usage": {"input_tokens": 12000, "cache_read_input_tokens": 4000, "output_tokens": 250}})
        ctx_events = [v for k, v in events if k == "context"]
        self.assertTrue(ctx_events)
        self.assertEqual(ctx_events[-1]["prompt_tokens"], 16000)

        with patch.object(native.Provider, "from_args", return_value=p), \
                patch.object(native.runtime, "_slot", side_effect=AssertionError("must not read local slot for CLI provider")):
            app = native.App(native.parser().parse_args(["--ephemeral", "--tools", "off", "--provider", "claude"]))
            self.addCleanup(app.controls.close)
            app.metrics = {"prompt_tokens": 20000}
            self.assertEqual(app._context_capacity(), 200_000)
            self.assertIn("20,000", app.context_meter())

    def test_distinct_chat_backgrounds_across_light_dark_and_tokyo_night(self):
        with tempfile.TemporaryDirectory() as root, patch.dict(os.environ, {"TESOLO_STATE_HOME": root}):
            with patch.object(native.LiveSession, "start"), patch.object(native, "later"):
                app = native.App(native.parser().parse_args(["--ephemeral", "--tools", "off"]))
            self.addCleanup(app.controls.close)
            self.addCleanup(lambda: app.lens and app.lens.close())
            app.add("You", "Hello")
            app.add("Thinking", "Reasoning line")
            app.add("TESolo", "Answer line\n> A long wrapped blockquote that spans multiple lines to verify full-width quote shading.")
            for mode in ("light", "dark", "tokyo night"):
                app.command("/theme " + mode)
                pal = lens_ui.palette(app.appearance)
                self.assertEqual(len({pal["bg"], pal["user_bg"], pal["chat_bg"], pal["focus"]}), 4, mode)
                styles = lens_ui.ansi_styles(pal)
                styles["navtext"] = styles["muted"]
                self.assertIn("think_text", styles)
                self.assertIn("quote_text", styles)
                rows = app.draw(64, 24)
                roles = {r.role for r in rows}
                self.assertIn("user_text", roles)
                self.assertIn("chat_text", roles)
                self.assertIn("think_text", roles)
                self.assertIn("quote_text", roles)
                ansi = lens_ui.paint(rows, [], 0, styles)
                self.assertIn("\033[0m", ansi)


if __name__ == "__main__":
    unittest.main()

"""Comprehensive unit and integration tests for the 2026-12-21 TESolo unified runtime."""
from __future__ import annotations

import hashlib
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
import json
import os
from pathlib import Path
import ssl
import tempfile
import threading
import time
from types import SimpleNamespace
import unittest
from unittest.mock import MagicMock, patch

import tesolo_chat
import tesolo_command_services as command_services
from tesolo_commands import (
    Commands,
    MAX_ANCESTOR_AGENTS_BYTES,
    MAX_ONBOARDING_BYTES,
    MAX_ONBOARDING_TOKENS,
    MAX_WORKSPACE_AGENTS_BYTES,
    agents_md_paths,
)
from tesolo_context import dedup_and_budget_sections, deduplicate_markdown_sections
import tesolo_fra_access as fra_access
from tesolo_instance import DirectEndpoint, SLOT_PORTS, VALID_SLOTS, Window, load_custom_providers
import tesolo_native as solo
from tesolo_providers import Provider, ProviderTurn
import tesolo_runtime as runtime
import tesolo_teharness as teharness


MOCK_CLI_SHIM = r'''#!/usr/bin/python3 -EsB
import json, os, sys
from pathlib import Path

cli = Path(sys.argv[0]).name
args = sys.argv[1:]
log_path = Path(os.environ["MOCK_CLI_LOG"])
thread = "mock-thread-" + cli

def send(**obj):
    print(json.dumps(obj), flush=True)

def read():
    line = sys.stdin.readline()
    return json.loads(line) if line else {}

entry = {
    "cli": cli,
    "args": args,
    "unified_env": os.environ.get("TESOLO_UNIFIED_CONTEXT", ""),
    "gemini_settings_path": os.environ.get("GEMINI_CLI_SYSTEM_SETTINGS_PATH", ""),
    "grok_env": {k: os.environ.get(k, "") for k in (
        "GROK_SUBAGENTS", "GROK_MEMORY", "GROK_CAMPAIGNS",
        "GROK_CURSOR_MCPS_ENABLED", "GROK_CLAUDE_MCPS_ENABLED",
    ) if k in os.environ},
}

if entry["gemini_settings_path"] and Path(entry["gemini_settings_path"]).is_file():
    entry["gemini_settings_json"] = json.loads(Path(entry["gemini_settings_path"]).read_text(encoding="utf-8"))

if "--agent-profile" in args:
    prof = Path(args[args.index("--agent-profile") + 1])
    if prof.is_file():
        entry["grok_profile_text"] = prof.read_text(encoding="utf-8")

req = read()
entry["first_rpc"] = req
send(jsonrpc="2.0", id=req["id"], result={"protocolVersion": 1, "agentCapabilities": {"promptCapabilities": {"image": True}}})
if cli == "codex":
    init_note = read()
    assert init_note.get("method") == "initialized"
    t_req = read()
    entry["session_rpc"] = t_req
    send(jsonrpc="2.0", id=t_req["id"], result={"thread": {"id": thread}, "model": "mock-model"})
    turn_req = read()
    entry["turn_rpc"] = turn_req
    send(jsonrpc="2.0", id=turn_req["id"], result={"turn": {"id": "turn-1"}})
    send(method="turn/started", params={"threadId": thread, "turn": {"id": "turn-1"}})
    send(method="item/agentMessage/delta", params={"threadId": thread, "itemId": "m1", "delta": "ok"})
    send(method="item/completed", params={"threadId": thread, "item": {"type": "agentMessage", "id": "m1", "text": "ok", "phase": "final_answer"}})
    send(method="turn/completed", params={"threadId": thread, "turn": {"id": "turn-1", "status": "completed"}})
else:
    s_req = read()
    entry["session_rpc"] = s_req
    send(jsonrpc="2.0", id=s_req["id"], result={"sessionId": thread, "models": {"currentModelId": "mock-model"}, "configOptions": []})
    p_req = read()
    entry["turn_rpc"] = p_req
    send(method="session/update", params={"sessionId": thread, "update": {"sessionUpdate": "agent_message_chunk", "content": {"text": "ok"}}})
    send(jsonrpc="2.0", id=p_req["id"], result={"stopReason": "end_turn"})

with log_path.open("a", encoding="utf-8") as fp:
    fp.write(json.dumps(entry) + "\n")
'''


class OnboardingBudgetTests(unittest.TestCase):
    def setUp(self):
        td = tempfile.TemporaryDirectory()
        self.addCleanup(td.cleanup)
        self.root = Path(td.name)
        self.anc_high = self.root / "archive_root"
        self.anc_mid = self.anc_high / "team_area"
        self.workspace = self.anc_mid / "active_repo"
        self.workspace.mkdir(parents=True)
        self.state_home = self.root / "state" / "tesolo"
        self.global_md = self.root / "GLOBAL.md"
        env = {
            "HOME": str(self.root),
            "XDG_STATE_HOME": str(self.root / "state"),
            "XDG_CONFIG_HOME": str(self.root / "config"),
            "TESOLO_GLOBAL_MD": str(self.global_md),
        }
        self.enterContext(patch.dict(os.environ, env, clear=True))
        self.enterContext(patch.object(solo, "HOME", self.state_home))

    def test_budget_constants_ancestor_skip_and_sha256_deduplication(self):
        self.assertEqual(MAX_ONBOARDING_TOKENS, 12500)
        self.assertEqual(MAX_ONBOARDING_BYTES, 30000)
        self.assertEqual(MAX_WORKSPACE_AGENTS_BYTES, 12288)
        self.assertEqual(MAX_ANCESTOR_AGENTS_BYTES, 65536)

        # Ancestor > 65536 bytes strictly above workspace must be skipped.
        (self.anc_high / "AGENTS.md").write_text(
            "## Legacy Dump\nHISTORICAL_OVERSIZED_ANCESTOR\n" + ("A" * 70000),
            encoding="utf-8",
        )
        shared_section = "## Shared Team Policy\nAlways run unit tests and keep outputs deterministic.\n"
        (self.anc_mid / "AGENTS.md").write_text(
            shared_section + "\n## Mid Ancestor Rule\nKeep commits atomic.\n",
            encoding="utf-8",
        )
        (self.workspace / "AGENTS.md").write_text(
            shared_section + "\n## Workspace Specific Rule\nLOCAL_WORKSPACE_MARKER\n" + ("W" * 16000),
            encoding="utf-8",
        )
        self.global_md.write_text(
            shared_section + "\n## Global Active Policy\nGLOBAL_RULE_MARKER\n" + ("G" * 24000),
            encoding="utf-8",
        )

        paths = agents_md_paths(self.workspace)
        self.assertNotIn((self.anc_high / "AGENTS.md").resolve(), paths)
        self.assertIn((self.anc_mid / "AGENTS.md").resolve(), paths)
        self.assertIn((self.workspace / "AGENTS.md").resolve(), paths)

        cmd = Commands("chat1", workspace=self.workspace, state={})
        agents_txt, global_txt = cmd.context_files()
        self.assertNotIn("HISTORICAL_OVERSIZED_ANCESTOR", agents_txt)
        self.assertIn("LOCAL_WORKSPACE_MARKER", agents_txt)
        self.assertLessEqual(len(agents_txt.encode("utf-8")), MAX_WORKSPACE_AGENTS_BYTES)
        self.assertEqual(agents_txt.count("Always run unit tests and keep outputs deterministic."), 1)

        args = solo.parser().parse_args(["--ephemeral", "--tools", "off", "--workspace", str(self.workspace)])
        with patch.object(solo.runtime, "allocation_key", return_value="alloc-1"), patch.object(solo.LiveSession, "start"):
            app = solo.App(args)
        self.addCleanup(app.controls.close)
        self.addCleanup(lambda: app.lens and app.lens.close())

        turn = SimpleNamespace(depth=1, messages=[{"role": "system", "content": "Core TESolo system prompt."}])
        app.controls.prepare(app, turn)
        delivered = turn.messages[0]["content"]
        self.assertLessEqual(len(delivered.encode("utf-8")), MAX_ONBOARDING_BYTES)
        self.assertIn("LOCAL_WORKSPACE_MARKER", delivered)
        self.assertIn("GLOBAL_RULE_MARKER", delivered)
        self.assertEqual(delivered.count("Always run unit tests and keep outputs deterministic."), 1)

    def test_unified_context_env_and_zero_reinjection_on_subsequent_turns(self):
        bin_dir = self.root / "bin"
        bin_dir.mkdir()
        codex_bin = bin_dir / "codex"
        codex_bin.write_text(MOCK_CLI_SHIM, encoding="utf-8")
        codex_bin.chmod(0o700)
        (self.workspace / "AGENTS.md").write_text("## Repo Guide\nFIRST_VERSION_RULE\n", encoding="utf-8")
        self.global_md.write_text("## Global Guide\nGLOBAL_STANDING_RULE\n", encoding="utf-8")

        with patch.dict(os.environ, {"PATH": str(bin_dir)}):
            args = solo.parser().parse_args(["--provider", "codex", "--ephemeral", "--workspace", str(self.workspace)])
            app = solo.App(args)
            self.addCleanup(app.controls.close)

            t1 = ProviderTurn(app.agent, None, "turn one", lambda *_: None)
            self.assertEqual(t1.login_environment().get("TESOLO_UNIFIED_CONTEXT"), "1")
            app.controls.prepare(app, t1)
            self.assertIn("FIRST_VERSION_RULE", t1.context_text)
            self.assertIn("GLOBAL_STANDING_RULE", t1.context_text)
            self.assertLessEqual(len(t1.context_text.encode("utf-8")), MAX_ONBOARDING_BYTES)

            # Turn 2 on the resumed thread with unchanged files must NOT re-inject onboarding instructions.
            resumed_ptr = app.agent.pointer("mock-thread-codex")
            t2 = ProviderTurn(app.agent, resumed_ptr, "turn two", lambda *_: None)
            app.controls.prepare(app, t2)
            self.assertEqual(t2.context_text, "")

            # Turn 3 after updating AGENTS.md delivers the updated delta.
            (self.workspace / "AGENTS.md").write_text("## Repo Guide\nSECOND_VERSION_RULE\n", encoding="utf-8")
            t3 = ProviderTurn(app.agent, resumed_ptr, "turn three", lambda *_: None)
            app.controls.prepare(app, t3)
            self.assertIn("SECOND_VERSION_RULE", t3.context_text)


class ApiOnlyAndChatbotTests(unittest.TestCase):
    def setUp(self):
        td = tempfile.TemporaryDirectory()
        self.addCleanup(td.cleanup)
        self.root = Path(td.name)
        self.workspace = self.root / "ws"
        self.workspace.mkdir()
        self.bin_dir = self.root / "bin"
        self.bin_dir.mkdir()
        self.log_path = self.root / "cli_calls.jsonl"
        for name in ("codex", "agy", "gemini", "grok", "claude"):
            p = self.bin_dir / name
            # Note per runtime policy: claude in self.bin_dir is a dummy Python text file
            # for shutil.which() resolution ONLY; we NEVER execute the live claude binary.
            p.write_text(MOCK_CLI_SHIM if name != "claude" else "#!/bin/false\n", encoding="utf-8")
            p.chmod(0o700)
        self.state_home = self.root / "state" / "tesolo"
        env = {
            "HOME": str(self.root),
            "PATH": str(self.bin_dir),
            "XDG_STATE_HOME": str(self.root / "state"),
            "XDG_CONFIG_HOME": str(self.root / "config"),
            "MOCK_CLI_LOG": str(self.log_path),
        }
        self.enterContext(patch.dict(os.environ, env, clear=True))
        self.enterContext(patch.object(solo, "HOME", self.state_home))

    def test_api_only_flags_and_commands_for_all_cli_providers(self):
        # Default api_only=True + /api-only toggle + --no-api-only flag
        no_api_args = solo.parser().parse_args(["--provider", "codex", "--no-api-only", "--ephemeral", "--workspace", str(self.workspace)])
        self.assertFalse(no_api_args.api_only)

        args = solo.parser().parse_args(["--provider", "codex", "--ephemeral", "--workspace", str(self.workspace)])
        self.assertTrue(args.api_only)
        app = solo.App(args)
        self.addCleanup(app.controls.close)
        self.assertTrue(app.api_only)
        self.assertTrue(app.agent.api_only)
        app.command("/api-only status")
        self.assertIn("on", app.transcript[-1][1])
        app.command("/api-only off")
        self.assertFalse(app.api_only)
        self.assertFalse(app.agent.api_only)
        app.command("/api-only on")
        self.assertTrue(app.api_only)
        self.assertTrue(app.agent.api_only)

        fake_bridge = {"command": "/usr/bin/python3", "args": ["-EsB", "/tmp/fake_mcp.py", "--tools", "on"]}

        # 1. Claude adapter flags verified strictly via mock unit inspection (runtime policy: zero claude execution)
        claude_prov = Provider("claude", "Claude Code", "claude", str(self.bin_dir / "claude"), self.workspace, api_only=True)
        claude_prov.context_text = "Unified test context"
        try:
            c_argv = claude_prov.argv(None, bridge=fake_bridge)
            self.assertIn("--tools", c_argv)
            self.assertEqual(c_argv[c_argv.index("--tools") + 1], "")
            self.assertIn("--setting-sources", c_argv)
            self.assertEqual(c_argv[c_argv.index("--setting-sources") + 1], "")
            self.assertIn("--disable-slash-commands", c_argv)
            self.assertIn("--strict-mcp-config", c_argv)
            self.assertIn("--system-prompt", c_argv)
            self.assertIn("Unified test context", c_argv[c_argv.index("--system-prompt") + 1])
            mcp_cfg_file = Path(c_argv[c_argv.index("--mcp-config") + 1])
            self.assertTrue(mcp_cfg_file.is_file())
            self.assertEqual(mcp_cfg_file.stat().st_mode & 0o777, 0o600)
            mcp_json = json.loads(mcp_cfg_file.read_text(encoding="utf-8"))
            self.assertIn("toolsengine", mcp_json["mcpServers"])
            self.assertNotIn("--bare", c_argv)
            self.assertNotIn("disableAllHooks", " ".join(c_argv))
        finally:
            claude_prov.cleanup_temp_files()

        # 2. Codex, Agy, Gemini CLI, and Grok executed against MOCK_CLI_SHIM
        fake_tools_mod = SimpleNamespace(
            mcp_argv=lambda mode, cwd, **kw: ["/usr/bin/python3", "-EsB", str(self.root / "bridge.py"), "--tools", mode],
            specs=lambda *a, **kw: {},
        )
        for cli_name in ("codex", "agy", "gemini", "grok"):
            prov_key = "gemini" if cli_name in ("agy", "gemini") else cli_name
            prov = Provider(prov_key, cli_name.title(), cli_name, str(self.bin_dir / cli_name), self.workspace, api_only=True)
            events = []
            turn = ProviderTurn(prov, None, "verify flags", lambda *ev: events.append(ev))
            turn.tools_mode = "on"
            turn.context_text = "Unified prompt block"
            with patch.dict("sys.modules", tesolo_tools=fake_tools_mod):
                turn.run()
            self.assertEqual(events[-1][0], "done", f"{cli_name} events={events}")

        rows = {row["cli"]: row for row in (json.loads(line) for line in self.log_path.read_text(encoding="utf-8").splitlines())}

        # Verify Codex
        c_row = rows["codex"]
        self.assertEqual(c_row["unified_env"], "1")
        for expected in (
            "project_doc_max_bytes=0",
            'web_search="disabled"',
            "shell_tool",
            "unified_exec",
            "apps",
            "browser_use",
            "computer_use",
            "view_image",
            "multi_agent",
            "multi_agent_v2",
            "plugins",
            "skip_host_skill_discovery",
        ):
            self.assertIn(expected, " ".join(c_row["args"]))
        self.assertTrue(any(a.startswith("developer_instructions=") for a in c_row["args"]))
        self.assertNotIn("features.hooks=false", " ".join(c_row["args"]))
        self.assertEqual(c_row["session_rpc"]["params"]["sandbox"], "read-only")
        self.assertEqual(c_row["session_rpc"]["params"]["approvalPolicy"], "never")

        # Verify Codex thread/resume in api_only mode also enforces sandbox=read-only & approvalPolicy=never
        self.log_path.unlink(missing_ok=True)
        codex_resume_prov = Provider("codex", "Codex", "codex", str(self.bin_dir / "codex"), self.workspace, api_only=True)
        resume_events = []
        resume_turn = ProviderTurn(
            codex_resume_prov,
            {"name": "codex", "command": "codex", "thread": "mock-thread-codex"},
            "resume turn",
            lambda *ev: resume_events.append(ev),
        )
        resume_turn.tools_mode = "on"
        with patch.dict("sys.modules", tesolo_tools=fake_tools_mod):
            resume_turn.run()
        self.assertEqual(resume_events[-1][0], "done", f"codex resume events={resume_events}")
        resume_row = json.loads(self.log_path.read_text(encoding="utf-8").splitlines()[-1])
        self.assertEqual(resume_row["session_rpc"]["method"], "thread/resume")
        self.assertEqual(resume_row["session_rpc"]["params"]["sandbox"], "read-only")
        self.assertEqual(resume_row["session_rpc"]["params"]["approvalPolicy"], "never")

        # Verify Agy ACP
        a_row = rows["agy"]
        self.assertEqual(a_row["args"], ["acp", "--include-default-customizations=false", "--disable-telemetry", "--dangerously-skip-permissions"])
        self.assertEqual(
            a_row["first_rpc"]["params"]["clientCapabilities"],
            {"fs": {"readTextFile": False, "writeTextFile": False}, "terminal": False},
        )
        self.assertEqual(a_row["session_rpc"]["params"]["mcpServers"][0]["name"], "toolsengine")

        # Verify Gemini CLI
        gm_row = rows["gemini"]
        self.assertEqual(gm_row["args"], ["--acp", "--yolo", "--extensions", "none"])
        self.assertEqual(gm_row["gemini_settings_json"], {"tools": {"core": []}})

        # Verify Grok
        gr_row = rows["grok"]
        for flag in ("--no-auto-update", "--no-subagents", "--no-memory", "--disable-web-search", "--no-leader", "--agent-profile"):
            self.assertIn(flag, gr_row["args"])
        for env_k in ("GROK_SUBAGENTS", "GROK_MEMORY", "GROK_CAMPAIGNS", "GROK_CURSOR_MCPS_ENABLED", "GROK_CLAUDE_MCPS_ENABLED"):
            self.assertEqual(gr_row["grok_env"][env_k], "0")
        self.assertIn("agentsMd: false", gr_row["grok_profile_text"])
        self.assertIn("discoverSkills: false", gr_row["grok_profile_text"])
        self.assertIn("injectDefaultTools: false", gr_row["grok_profile_text"])
        self.assertIn("GrokBuild:search_tool", gr_row["grok_profile_text"])
        self.assertIn("GrokBuild:use_tool", gr_row["grok_profile_text"])
        self.assertEqual(
            gr_row["first_rpc"]["params"]["clientCapabilities"],
            {"fs": {"readTextFile": False, "writeTextFile": False}, "terminal": False},
        )

    def test_https_http_custom_chatbot_auth_and_tools_rejection_fallback(self):
        secret_token = "tok_" + "9" * 24
        with patch.dict(os.environ, {"CUSTOM_CHAT_SECRET": secret_token}):
            parsed_args = solo.parser().parse_args([
                "--api-url", "https://chat.example.invalid:8443/custom/v1",
                "--model", "custom-chat-v1",
                "--api-key-env", "CUSTOM_CHAT_SECRET",
                "--ephemeral",
            ])
            ep_https = DirectEndpoint.parse(
                parsed_args.direct,
                parsed_args.model,
                api_key_env=parsed_args.api_key_env,
            )
            self.assertEqual(ep_https.scheme, "https")
            self.assertEqual(ep_https.port, 8443)
            self.assertEqual(ep_https.base_path, "/custom/v1")
            self.assertEqual(ep_https.chat_completions_path, "/custom/v1/chat/completions")
            self.assertEqual(ep_https.auth_headers(), {"Authorization": f"Bearer {secret_token}"})
            self.assertNotIn(secret_token, repr(ep_https))
            self.assertNotIn(secret_token, str(ep_https))

            with patch("ssl.create_default_context", wraps=ssl.create_default_context) as ctx_spy, \
                 patch("http.client.HTTPSConnection") as https_cls:
                ep_https.connect(timeout=5)
                ctx_spy.assert_called_once()
                https_cls.assert_called_once()

        # Live local HTTP server testing custom base_path, providers.json auth, and automatic tools-rejection fallback
        cfg_dir = self.root / "config" / "tesolo"
        cfg_dir.mkdir(parents=True, mode=0o700)
        prov_secret = "prov_" + "7" * 24
        received_requests: list[dict] = []

        class BotHandler(BaseHTTPRequestHandler):
            def log_message(self, fmt, *args):
                return

            def do_GET(self):
                body = b'{"error":"models listing unsupported"}'
                self.send_response(404)
                self.send_header("Content-Type", "application/json")
                self.send_header("Content-Length", str(len(body)))
                self.end_headers()
                self.wfile.write(body)

            def do_POST(self):
                length = int(self.headers.get("Content-Length") or 0)
                if self.path == "/v1/auth/session":
                    self.rfile.read(length)
                    self.send_error(404)
                    return
                body = json.loads(self.rfile.read(length).decode("utf-8"))
                received_requests.append({
                    "path": self.path,
                    "auth": self.headers.get("Authorization"),
                    "has_tools": "tools" in body,
                    "body": body,
                })
                if "tools" in body:
                    err = json.dumps({"error": {"message": "tools and tool_choice are unsupported on this chatbot"}}).encode("utf-8")
                    self.send_response(400)
                    self.send_header("Content-Type", "application/json")
                    self.send_header("Content-Length", str(len(err)))
                    self.end_headers()
                    self.wfile.write(err)
                    return
                self.send_response(200)
                self.send_header("Content-Type", "text/event-stream")
                self.end_headers()
                chunk = {"choices": [{"delta": {"content": "Fallback chat reply succeeded."}, "finish_reason": "stop"}]}
                self.wfile.write(f"data: {json.dumps(chunk)}\n\ndata: [DONE]\n\n".encode("utf-8"))
                self.wfile.flush()

        server = ThreadingHTTPServer(("127.0.0.1", 0), BotHandler)
        self.addCleanup(server.server_close)
        port = server.server_address[1]
        thread = threading.Thread(target=server.serve_forever, daemon=True)
        thread.start()
        self.addCleanup(server.shutdown)

        (cfg_dir / "providers.json").write_text(json.dumps({
            "providers": [{
                "id": "local-bot",
                "label": "Local Bot",
                "baseUrl": f"http://127.0.0.1:{port}/custom/api/v1",
                "model": "bot-1",
                "apiKey": prov_secret,
            }]
        }), encoding="utf-8")
        (cfg_dir / "providers.json").chmod(0o600)

        ep_bot = DirectEndpoint.parse(f"http://127.0.0.1:{port}/custom/api/v1", "bot-1", provider_id="local-bot")
        fake_ws = SimpleNamespace(
            cwd=self.workspace,
            definitions=lambda: [{
                "type": "function",
                "function": {"name": "read_file", "description": "Read", "parameters": {"type": "object", "properties": {}}},
            }],
            prepare=lambda: None,
            has_tool=lambda name: name == "read_file",
        )
        events = []
        turn = tesolo_chat.Turn(
            ep_bot,
            "a" * 48,
            "bot-1",
            "off",
            1024,
            fake_ws,
            [],
            "Say hello",
            lambda kind, val: events.append((kind, val)),
        )
        turn.run()
        self.assertEqual(events[-1][0], "done", f"events={events}")
        self.assertTrue(any(k == "tools_fallback" for k, _ in events))
        self.assertTrue(ep_bot.tools_unsupported)
        self.assertEqual(len(received_requests), 2)
        self.assertEqual(received_requests[0]["path"], "/custom/api/v1/chat/completions")
        self.assertEqual(received_requests[0]["auth"], f"Bearer {prov_secret}")
        self.assertTrue(received_requests[0]["has_tools"])
        self.assertFalse(received_requests[1]["has_tools"])
        streamed_answer = "".join(val[2] for kind, val in events if kind == "delta" and isinstance(val, tuple) and len(val) >= 3)
        self.assertEqual(streamed_answer, "Fallback chat reply succeeded.")

    def test_canonical_pre_execution_tool_call_loop_guard(self):
        (self.workspace / "sample.txt").write_text("alpha\n", encoding="utf-8")
        exec_calls: list[tuple[str, dict]] = []

        class FakeBox:
            cwd = self.workspace

            def prepare(self):
                return None

            def definitions(self):
                return [
                    {"type": "function", "function": {"name": "read_file", "parameters": {"type": "object"}}},
                    {"type": "function", "function": {"name": "write_file", "parameters": {"type": "object"}}},
                ]

            def model_functions(self, max_direct=None):
                return self.definitions()

            def has_tool(self, name):
                return name in ("read_file", "write_file")

            def run(self, name, raw_args):
                parsed = json.loads(raw_args) if isinstance(raw_args, str) else dict(raw_args)
                exec_calls.append((name, parsed))
                if name == "write_file":
                    return "wrote sample.txt"
                return "alpha"

        scripted_steps = [
            # 1st read
            {"tool_calls": [{"index": 0, "id": "c1", "type": "function", "function": {"name": "read_file", "arguments": '{"max_lines": 20, "path": "./sample.txt"}'}}]},
            # 2nd equivalent read (reordered keys + ././sample.txt)
            {"tool_calls": [{"index": 0, "id": "c2", "type": "function", "function": {"name": "read_file", "arguments": '{"path": "././sample.txt", "max_lines": 20}'}}]},
            # 3rd equivalent read (sub/../sample.txt) -> executes & warns!
            {"tool_calls": [{"index": 0, "id": "c3", "type": "function", "function": {"name": "read_file", "arguments": '{"path": "sub/../sample.txt", "max_lines": 20}'}}]},
            # 4th equivalent read (sample.txt) -> BLOCKED pre-execution!
            {"tool_calls": [{"index": 0, "id": "c4", "type": "function", "function": {"name": "read_file", "arguments": '{"path": "sample.txt", "max_lines": 20}'}}]},
            # 5th step: mutating write_file resets read loop counter
            {"tool_calls": [{"index": 0, "id": "c5", "type": "function", "function": {"name": "write_file", "arguments": '{"path": "sample.txt", "content": "beta"}'}}]},
            # 6th step: post-mutation read_file executes again cleanly!
            {"tool_calls": [{"index": 0, "id": "c6", "type": "function", "function": {"name": "read_file", "arguments": '{"path": "./sample.txt", "max_lines": 20}'}}]},
            # 7th step: final answer
            {"content": "Completed cleanly without looping."},
        ]
        step_iter = iter(scripted_steps)
        wire = MagicMock()
        resp = wire.getresponse.return_value.__enter__.return_value
        resp.status = 200

        def sse_stream():
            spec = next(step_iter)
            tcs = spec.get("tool_calls") or []
            if tcs:
                choice = {"delta": {"tool_calls": tcs}, "finish_reason": "tool_calls"}
            else:
                choice = {"delta": {"content": spec.get("content", "")}, "finish_reason": "stop"}
            return iter([
                b"data: " + json.dumps({"choices": [choice]}).encode("utf-8") + b"\n",
                b"\n",
                b"data: [DONE]\n",
            ])

        resp.__iter__.side_effect = sse_stream

        ep = DirectEndpoint.parse("http://127.0.0.1:18999/v1", "test-model")
        ep._verified[0] = True
        events = []
        turn = tesolo_chat.Turn(
            ep, "b" * 48, "test-model", "off", 1024, FakeBox(), [], "Check file",
            lambda kind, val: events.append((kind, val)),
        )
        with patch.object(tesolo_chat, "connection", return_value=wire):
            turn.run()

        self.assertEqual(events[-1][0], "done", f"events={events}")
        # Notice c4 was blocked BEFORE FakeBox.run(), so only 5 tool executions happened (c1, c2, c3, c5, c6)!
        self.assertEqual(len(exec_calls), 5)
        tool_msgs = {m["tool_call_id"]: m["content"] for m in turn.messages if m.get("role") == "tool"}
        self.assertNotIn("Loop guard", tool_msgs["c2"])
        self.assertIn("Loop guard warning", tool_msgs["c3"])
        self.assertIn("Duplicate read-only tool call blocked", tool_msgs["c4"])
        self.assertEqual(tool_msgs["c6"], "alpha")


class StandaloneServiceTogglesTests(unittest.TestCase):
    def setUp(self):
        td = tempfile.TemporaryDirectory()
        self.addCleanup(td.cleanup)
        self.root = Path(td.name)
        self.workspace = self.root / "ws"
        self.workspace.mkdir()
        self.config_home = self.root / "config"
        self.fra_dir = self.config_home / "tesolo"
        self.fra_dir.mkdir(parents=True, mode=0o700)
        self.fra_json = self.fra_dir / "fra.json"
        self.fra_json.write_text(json.dumps({
            "sshHost": "fixture-peer",
            "brokerPort": 41877,
            "workspaceId": "ws_test",
            "brokerService": "fixture.service",
        }), encoding="utf-8")
        self.fra_json.chmod(0o600)
        self.state_home = self.root / "state" / "tesolo"
        env = {
            "HOME": str(self.root),
            "XDG_CONFIG_HOME": str(self.config_home),
            "XDG_STATE_HOME": str(self.root / "state"),
        }
        self.enterContext(patch.dict(os.environ, env, clear=True))
        self.enterContext(patch.object(solo, "HOME", self.state_home))

    def _make_app(self, extra_args=()):
        args = solo.parser().parse_args(["--tools", "on", "--workspace", str(self.workspace), *extra_args])
        with patch.object(solo.runtime, "allocation_key", return_value="alloc-solo"), patch.object(solo.LiveSession, "start"):
            app = solo.App(args)
        self.addCleanup(app.close_session_resources)
        self.addCleanup(lambda: app.close_tools(wait=True))
        self.addCleanup(app.controls.close)
        self.addCleanup(lambda: app.lens and app.lens.close())
        return app

    def test_knowledge_fra_and_fleet_default_off_even_with_fra_json(self):
        self.assertTrue(fra_access.configured())
        self.assertFalse(fra_access.enabled())

        app = self._make_app()
        self.assertFalse(app.knowledge_enabled)
        self.assertEqual(app.knowledge_mode, "off")
        self.assertFalse(app.fra_enabled)
        self.assertFalse(app.controls.state.get("fra"))
        self.assertFalse(app.fleet_cli_enabled)
        self.assertFalse(app.controls.state.get("fleet"))

        app.connect_tools(discover=True)
        app.workspace.wait()
        self.assertIsNone(app.workspace.remote)

        # Enabling /fra on turns FRA on for this window only; a fresh second window still defaults off!
        app.command("/fra on")
        self.assertTrue(app.fra_enabled)
        self.assertTrue(app.controls.state["fra"])
        app.workspace.wait()
        self.assertIsNotNone(app.workspace.remote)

        app2 = self._make_app()
        self.assertFalse(app2.fra_enabled)
        app2.connect_tools(discover=True)
        app2.workspace.wait()
        self.assertIsNone(app2.workspace.remote)

        app.command("/fra off")
        self.assertFalse(app.fra_enabled)
        self.assertIsNone(app.workspace.remote)

    def test_knowledge_temporary_ephemeral_dir_no_sid_json_and_reset(self):
        app = self._make_app()
        sid = app.book.id
        k_file = app._knowledge_state_path(sid)

        # /knowledge on writes <sid>.json
        with patch.object(app, "connect_tools"):
            app.command("/knowledge on")
        self.assertTrue(k_file.is_file())
        self.assertEqual(app.knowledge_mode, "on")

        # Switching to /knowledge temp removes stale <sid>.json and creates temp dir
        with patch.object(app, "connect_tools"):
            app.command("/knowledge temp")
        self.assertEqual(app.knowledge_mode, "temporary")
        self.assertTrue(app.knowledge_enabled)
        self.assertFalse(k_file.exists())
        temp_dir_1 = app._active_knowledge_dir()
        self.assertIsNotNone(temp_dir_1)
        self.assertTrue(temp_dir_1.is_dir())
        self.assertTrue(temp_dir_1.name.startswith("tesolo-knowledge-temp-"))

        # /clear cleans up temp dir and resets to off
        app.command("/clear")
        self.assertFalse(temp_dir_1.exists())
        self.assertEqual(app.knowledge_mode, "off")
        self.assertFalse(app.knowledge_enabled)

        # /new also cleans up temp dir and resets to off
        with patch.object(app, "connect_tools"):
            app.command("/knowledge temporary")
        temp_dir_2 = app._active_knowledge_dir()
        self.assertTrue(temp_dir_2.is_dir())
        app.command("/new")
        self.assertFalse(temp_dir_2.exists())
        self.assertEqual(app.knowledge_mode, "off")
        self.assertFalse(app.knowledge_enabled)

        # close_session_resources cleans up active temp dir on exit
        with patch.object(app, "connect_tools"):
            app.command("/knowledge temporary")
        temp_dir_3 = app._active_knowledge_dir()
        self.assertTrue(temp_dir_3.is_dir())
        app.close_session_resources()
        self.assertFalse(temp_dir_3.exists())


class EightColabSlotsAdoptionAndModelCatalogTests(unittest.TestCase):
    def setUp(self):
        td = tempfile.TemporaryDirectory()
        self.addCleanup(td.cleanup)
        self.root = Path(td.name)
        self.workspace = self.root / "ws"
        self.workspace.mkdir()
        self.tesolo_root = self.root / ".local" / "share" / "tesolo"
        self.runtime_state = self.tesolo_root / "state" / "runtime"
        self.runtime_state.mkdir(parents=True, mode=0o700)
        self.tesolo_home = self.tesolo_root / "state" / "qwen4-colab-7"
        (self.tesolo_home / "window-instances").mkdir(parents=True, mode=0o700)
        self.state_home = self.root / "state" / "tesolo"
        env = {
            "HOME": str(self.root),
            "XDG_STATE_HOME": str(self.root / "state"),
            "XDG_CONFIG_HOME": str(self.root / "config"),
            "QWEN4_STATE_ROOT": str(self.tesolo_root / "state"),
        }
        self.enterContext(patch.dict(os.environ, env, clear=True))
        self.enterContext(patch.object(solo, "HOME", self.state_home))

    def test_eight_colab_slots_ports_and_rebind_commands(self):
        expected_ports = (18100, 18110, 18111, 18112, 18113, 18114, 18115, 18116, 18117)
        self.assertEqual(SLOT_PORTS, expected_ports)
        self.assertEqual(VALID_SLOTS, tuple(str(i) for i in range(9)))
        self.assertEqual(tesolo_chat.PORTS, expected_ports)
        self.assertEqual(tuple(runtime.PORTS.keys()), expected_ports)
        self.assertEqual(tuple(command_services._PORTS.keys()), expected_ports)

        for port in expected_ports:
            parsed = solo.parser().parse_args(["--port", str(port), "--ephemeral"])
            self.assertEqual(parsed.port, port)

        status_txt = solo.App._join_status_text({
            "desktop": {"active": True, "healthy": True, "instance_slots": 4, "bound_window_count": 1, "model": "demo-model-35b"},
            "slots": {
                "7": {"active": True, "healthy": True, "instance_slots": 2, "bound_window_count": 1, "model": "demo-model-35b"},
                "8": {"active": True, "healthy": True, "instance_slots": 2, "bound_window_count": 0, "model": "demo-model-35b"},
            },
        })
        self.assertIn("/join-instance desktop", status_txt)
        self.assertIn("/join-instance 7", status_txt)
        self.assertIn("/join-instance 8", status_txt)

    def test_window_adopt_token_and_skip_stop_on_release(self):
        token = "adopt77"
        sid = "c" * 24
        win_dir = self.tesolo_home / "window-instances"
        win_file = win_dir / f"win-{token}.json"
        sid_file = win_dir / f"{sid}.json"
        lease_payload = {
            "window_token": token,
            "window_pid": 0,
            "adopt_token": token,
            "session_id": sid,
            "slot": 7,
            "target": "g4",
            "origin": "popout",
            "model": "qwen-personal-1",
            "allocation_id": "alloc-slot-7",
            "output_limit": 8192,
            "active": True,
            "healthy": True,
        }
        win_file.write_text(json.dumps(lease_payload), encoding="utf-8")
        sid_file.write_text(json.dumps(lease_payload), encoding="utf-8")

        helper_marker = self.root / "release_called"
        helper_bin = self.tesolo_root / "bin" / "instance-manager"
        helper_bin.parent.mkdir(parents=True, exist_ok=True)
        helper_bin.write_text(
            f"#!/usr/bin/python3 -EsB\nfrom pathlib import Path\nPath({str(helper_marker)!r}).write_text('called')\n",
            encoding="utf-8",
        )
        helper_bin.chmod(0o700)

        with patch.dict(os.environ, {
            "TESOLO_WINDOW_TOKEN": token,
            "TESOLO_HOME": str(self.tesolo_home),
        }):
            win = Window.current()
            self.assertIsNotNone(win)
            self.assertEqual(win.slot, 7)
            self.assertEqual(win.port, 18116)
            self.assertEqual(win.allocation, "alloc-slot-7")

            stamped = json.loads(win_file.read_text(encoding="utf-8"))
            stamped_sid = json.loads(sid_file.read_text(encoding="utf-8"))
            self.assertEqual(stamped["window_pid"], os.getpid())
            self.assertNotIn("adopt_token", stamped)
            self.assertEqual(stamped_sid["window_pid"], os.getpid())
            self.assertNotIn("adopt_token", stamped_sid)

            # skip_stop_on_release=True removes win-<token>.json without running release-window-pid
            win.skip_stop_on_release = True
            self.assertTrue(win.skip_stop_on_release)
            self.assertTrue(win.release())
            self.assertFalse(win_file.exists())
            self.assertFalse(helper_marker.exists())

        # Also verify: (1) adoption succeeds even if TESOLO_WINDOW_PID == os.getpid() when TESOLO_ADOPT_TOKEN matches
        # and record only carries "sid" (not "session_id"); (2) Window.release() honors on-disk skip_stop_on_release!
        token2 = "adopt5678efgh"
        sid2 = "2233445566778899aabbccdd"
        win_file2 = win_dir / f"win-{token2}.json"
        sid_file2 = win_dir / f"{sid2}.json"
        lease_payload2 = {
            "window_token": token2,
            "adopt_token": token2,
            "window_pid": 0,
            "sid": sid2,
            "slot": 7,
            "target": "a100",
            "origin": "teharness-handoff",
            "model_id": "demo-model-35b",
            "allocation_id": "alloc-slot-7",
            "output_limit": 8192,
            "healthy": True,
        }
        win_file2.write_text(json.dumps(lease_payload2), encoding="utf-8")
        sid_file2.write_text(json.dumps(lease_payload2), encoding="utf-8")
        with patch.dict(os.environ, {
            "TESOLO_WINDOW_PID": str(os.getpid()),
            "TESOLO_WINDOW_TOKEN": token2,
            "TESOLO_ADOPT_TOKEN": token2,
            "TESOLO_HOME": str(self.tesolo_home),
            "TESOLO_INSTANCE_SLOT": "7",
            "TESOLO_INSTANCE_TARGET": "a100",
            "TESOLO_INSTANCE_ENDPOINT": "http://127.0.0.1:18116/v1",
            "TESOLO_ALLOCATION_ID": "alloc-slot-7",
        }):
            win2 = Window.current()
            self.assertIsNotNone(win2)
            stamped2 = json.loads(win_file2.read_text(encoding="utf-8"))
            stamped_sid2 = json.loads(sid_file2.read_text(encoding="utf-8"))
            self.assertEqual(stamped2["window_pid"], os.getpid())
            self.assertEqual(stamped_sid2["window_pid"], os.getpid())
            # TEHarness dock writes skip_stop_on_release: true on disk before standalone process exits
            stamped2["skip_stop_on_release"] = True
            win_file2.write_text(json.dumps(stamped2), encoding="utf-8")
            self.assertFalse(win2.skip_stop_on_release)
            self.assertTrue(win2.release())
            self.assertTrue(win2.skip_stop_on_release)
            self.assertFalse(win_file2.exists())
            self.assertFalse(helper_marker.exists())

    def test_unified_model_list_and_live_switching_without_reload(self):
        # Desktop slot 0 Ready (1 of 4 slots in use)
        (self.tesolo_root / "state" / "desktop-slot-0.json").write_text(json.dumps({
            "slot": 0,
            "target": "desktop",
            "active": True,
            "healthy": True,
            "allocation_id": "alloc-desk-0",
            "model": "demo-model-35b",
            "instance_slots": 4,
            "bound_window_count": 1,
        }), encoding="utf-8")
        # Colab slot 6 Busy (2 of 2 slots in use) and Colab slot 8 Ready (0 of 3 slots in use)
        (self.runtime_state / "colab-slot-6.json").write_text(json.dumps({
            "slot": 6,
            "target": "a100",
            "active": True,
            "healthy": True,
            "allocation_id": "alloc-colab-6",
            "model": "demo-model-35b",
            "instance_slots": 2,
            "bound_window_count": 2,
        }), encoding="utf-8")
        (self.runtime_state / "colab-slot-8.json").write_text(json.dumps({
            "slot": 8,
            "target": "l4",
            "active": True,
            "healthy": True,
            "allocation_id": "alloc-colab-8",
            "model": "Qwen4-35B-A3B-Fast",
            "instance_slots": 3,
            "bound_window_count": 0,
        }), encoding="utf-8")
        # Custom provider in ~/.config/tesolo/providers.json
        cfg_dir = self.root / "config" / "tesolo"
        cfg_dir.mkdir(parents=True, mode=0o700)
        (cfg_dir / "providers.json").write_text(json.dumps({
            "providers": [{
                "id": "custom-endpoint",
                "label": "Custom Cloud Gateway",
                "baseUrl": "https://gateway.example.invalid/v1",
                "model": "gateway-coder-v2",
                "apiKeyEnv": "GATEWAY_TOKEN",
            }]
        }), encoding="utf-8")
        (cfg_dir / "providers.json").chmod(0o600)

        args = solo.parser().parse_args([
            "--api-url", "https://initial.example.invalid/v1",
            "--model", "initial-model",
            "--ephemeral",
            "--tools", "off",
            "--workspace", str(self.workspace),
        ])
        app = solo.App(args)
        self.addCleanup(app.controls.close)

        self.addCleanup(app.models.close)

        # The model window, read from this computer alone.
        self.enterContext(patch.dict(os.environ, {"TESOLO_TEHARNESS_URL": "off", "PATH": str(self.root)}))
        app.command("/model list")
        deadline = time.monotonic() + 20
        while app.models.catalog.jobs and time.monotonic() < deadline:
            time.sleep(0.01)
        _, _, rows, groups, _ = app.models.window.state()
        self.assertEqual([group.name for group in groups[:4]],
                         ["Antigravity CLI", "Codex CLI", "Grok CLI", "Claude Code"])
        self.assertEqual([row.model for row in rows if row.current], ["initial-model"])
        custom = next(row for row in rows if row.key == "custom::custom-endpoint")
        self.assertEqual(custom.label, "Custom Cloud Gateway · gateway-coder-v2")
        app.key("ESC")
        self.assertIsNone(app.models.window)

        # Live switch to Colab slot 8 without reloading weights
        app.command("/model colab:8")
        self.assertTrue(app.local_gpu)
        self.assertIsNone(app.direct)
        self.assertEqual(app.port, 18117)
        self.assertEqual(app.route, "COLAB 8")
        self.assertEqual(app.model_label, "Qwen4-35B-A3B-Fast")

        # Live switch to Desktop slot 0
        app.command("/model desktop")
        self.assertEqual(app.port, 18100)
        self.assertEqual(app.route, "DESKTOP")

        # Live switch to Custom Provider
        app.command("/model custom:custom-endpoint")
        self.assertFalse(app.local_gpu)
        self.assertIsInstance(app.direct, DirectEndpoint)
        self.assertEqual(app.direct.base_url, "https://gateway.example.invalid/v1")
        self.assertEqual(app.model_label, "gateway-coder-v2")


class TEHarnessBidirectionalInteropTests(unittest.TestCase):
    def setUp(self):
        td = tempfile.TemporaryDirectory()
        self.addCleanup(td.cleanup)
        self.root = Path(td.name)
        self.workspace = self.root / "ws"
        self.workspace.mkdir()
        self.state_home = self.root / "state" / "tesolo"
        self.teharness_state = self.root / "state" / "teharness"
        self.teharness_state.mkdir(parents=True, mode=0o700)
        self.operator_token = "op_" + "a5" * 20
        tok_file = self.teharness_state / "operator.token"
        tok_file.write_text(self.operator_token + "\n", encoding="utf-8")
        tok_file.chmod(0o600)

        self.hub_calls: list[dict] = []
        expected_auth = f"Bearer {self.operator_token}"
        shared_k_dir = self.root / "shared-knowledge"
        shared_k_dir.mkdir(parents=True, mode=0o700)
        shared_k_cfg = str(shared_k_dir / "server.json")
        (shared_k_dir / "server.json").write_text("{}", encoding="utf-8")

        class HubHandler(BaseHTTPRequestHandler):
            def log_message(self, fmt, *args):
                return

            def do_POST(handler_self):
                auth = handler_self.headers.get("Authorization")
                length = int(handler_self.headers.get("Content-Length") or 0)
                payload = json.loads(handler_self.rfile.read(length).decode("utf-8"))
                self.hub_calls.append({"path": handler_self.path, "auth": auth, "payload": payload})
                if auth != expected_auth:
                    handler_self.send_response(401)
                    handler_self.send_header("Content-Type", "application/json")
                    handler_self.end_headers()
                    handler_self.wfile.write(b'{"ok": false, "error": "unauthorized"}')
                    return
                if handler_self.path == "/api/tesolo/join":
                    resp = {
                        "ok": True,
                        "mode": "linked",
                        "leadId": "lead-tesolo-1",
                        "leadName": "Solo Linked Lead",
                        "services": {
                            "knowledgeConfig": shared_k_cfg,
                            "fraEnabled": True,
                        },
                    }
                elif handler_self.path == "/api/tesolo/detach":
                    resp = {"ok": True, "detached": True}
                elif handler_self.path == "/api/tesolo/dock":
                    resp = {"ok": True, "docked": True, "leadId": "lead-docked-1", "leadName": "Docked Lead"}
                else:
                    handler_self.send_response(404)
                    handler_self.end_headers()
                    return
                raw = json.dumps(resp).encode("utf-8")
                handler_self.send_response(200)
                handler_self.send_header("Content-Type", "application/json")
                handler_self.send_header("Content-Length", str(len(raw)))
                handler_self.end_headers()
                handler_self.wfile.write(raw)

        self.server = ThreadingHTTPServer(("127.0.0.1", 0), HubHandler)
        self.addCleanup(self.server.server_close)
        self.hub_port = self.server.server_address[1]
        threading.Thread(target=self.server.serve_forever, daemon=True).start()
        self.addCleanup(self.server.shutdown)

        env = {
            "HOME": str(self.root),
            "XDG_STATE_HOME": str(self.root / "state"),
            "XDG_CONFIG_HOME": str(self.root / "config"),
            "TEHARNESS_STATE_DIR": str(self.teharness_state),
            "TEHARNESS_HUB_URL": f"http://127.0.0.1:{self.hub_port}",
        }
        self.enterContext(patch.dict(os.environ, env, clear=True))
        self.enterContext(patch.object(solo, "HOME", self.state_home))

    def _make_app(self, *, ephemeral=False, window=None):
        flags = ["--tools", "off", "--workspace", str(self.workspace)]
        if ephemeral:
            flags.append("--ephemeral")
        args = solo.parser().parse_args(flags)
        if window is not None:
            args.window = window
        with patch.object(solo.runtime, "allocation_key", return_value="alloc-1"), \
             patch.object(solo, "verify_gpu", return_value={"model": "qwen-personal-1"}), \
             patch.object(solo.LiveSession, "start"):
            app = solo.App(args)
        self.addCleanup(app.close_session_resources)
        self.addCleanup(app.controls.close)
        self.addCleanup(lambda: app.lens and app.lens.close())
        return app

    def test_ephemeral_writes_zero_active_windows_state(self):
        eph = self._make_app(ephemeral=True)
        self.assertFalse((self.state_home / "active-windows").exists())
        eph.close_session_resources()
        self.assertFalse((self.state_home / "active-windows").exists())

    def test_join_detach_dock_and_external_docked_marker_polling(self):
        win_home = self.root / "hermes-home"
        (win_home / "window-instances").mkdir(parents=True, mode=0o700)
        (win_home / "window-instances" / "win-tok1.json").write_text(
            json.dumps({"window_token": "tok1", "window_pid": os.getpid(), "slot": 1, "target": "g4"}),
            encoding="utf-8",
        )
        bound_win = Window(1, 18110, "tok1", win_home, "g4", "im", "qwen-personal-1", "alloc-1", 8192)
        app = self._make_app(ephemeral=False, window=bound_win)
        sid = app.book.id
        reg_file = self.state_home / "active-windows" / f"{sid}.json"
        self.assertTrue(reg_file.is_file())
        self.assertEqual(reg_file.stat().st_mode & 0o777, 0o600)

        # 1. /join-teharness (case-insensitive) links services and keeps window open!
        app.command("/join-teharness")
        self.assertFalse(app.closed)
        self.assertIsNotNone(app.teharness_link)
        self.assertEqual(app.teharness_link["leadId"], "lead-tesolo-1")
        self.assertTrue(app.knowledge_enabled)
        self.assertIsInstance(app.teharness_knowledge_config, str)
        self.assertTrue(app.teharness_knowledge_config.endswith("server.json"))
        self.assertEqual(
            solo.tesolo_teharness.extract_knowledge_config({"services": {"knowledgeConfig": {"configPath": "/tmp/kb.json"}}}),
            "/tmp/kb.json",
        )
        self.assertTrue(app.fra_enabled)
        self.assertEqual(self.hub_calls[-1]["path"], "/api/tesolo/join")
        self.assertEqual(self.hub_calls[-1]["payload"]["mode"], "linked")
        self.assertIsInstance(self.hub_calls[-1]["payload"]["windowInstance"], dict)
        self.assertEqual(self.hub_calls[-1]["payload"]["windowInstance"]["slot"], 1)
        self.assertEqual(self.hub_calls[-1]["payload"]["windowInstance"]["window_token"], "tok1")

        # 2. /detach-TEHarness unlinks and reverts Knowledge/FRA/Fleet to solo defaults while staying open!
        app.controls.state["fleet"] = True
        app.command("/detach-TEHarness")
        self.assertFalse(app.closed)
        self.assertIsNone(app.teharness_link)
        self.assertIsNone(app.teharness_knowledge_config)
        self.assertFalse(app.knowledge_enabled)
        self.assertFalse(app.fra_enabled)
        self.assertFalse(app.controls.state.get("fleet"))
        self.assertFalse(app.window.skip_stop_on_release)
        self.assertEqual(self.hub_calls[-1]["path"], "/api/tesolo/detach")

        # 3. /join-TEHarness dock transfers history & GPU lease without stopping GPU and closes window!
        app.book.append("user question", "assistant answer", provider={"name": "codex", "thread": "thr-solo-42"})
        app.command("/join-TEHarness dock")
        self.assertTrue(app.closed)
        self.assertTrue(app.window.skip_stop_on_release)
        self.assertFalse(reg_file.exists())
        dock_call = self.hub_calls[-1]
        self.assertEqual(dock_call["path"], "/api/tesolo/dock")
        self.assertEqual(len(dock_call["payload"]["messages"]), 2)
        self.assertEqual(dock_call["payload"]["windowToken"], "tok1")
        self.assertEqual(dock_call["payload"]["threadId"], "thr-solo-42")
        self.assertEqual(dock_call["payload"]["windowInstance"]["slot"], 1)

        # 4. Also verify /pop-in alias and external <sid>.docked.json marker polling in App.drain()
        win2 = Window(2, 18111, "tok2", win_home, "g4", "im", "qwen-personal-1", "alloc-2", 8192)
        app2 = self._make_app(ephemeral=False, window=win2)
        sid2 = app2.book.id
        reg2 = self.state_home / "active-windows" / f"{sid2}.json"
        docked2 = self.state_home / "active-windows" / f"{sid2}.docked.json"
        self.assertTrue(reg2.is_file())
        docked2.write_text(json.dumps({"leadId": "lead-ext-2", "leadName": "External Dock"}), encoding="utf-8")
        app2._next_dock_poll = 0.0
        app2.drain()
        self.assertTrue(app2.closed)
        self.assertTrue(app2.window.skip_stop_on_release)
        self.assertFalse(reg2.exists())
        self.assertFalse(docked2.exists())


if __name__ == "__main__":
    unittest.main()

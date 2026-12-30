"""Regression tests for TESolo Muse fixes: direct tool argument coercion, symlink-safe BFS search,
actionable schema errors, MCP/local-file cancellation, and SSE keepalive waiting status."""
from __future__ import annotations

import json
import os
from pathlib import Path
import sys
import tempfile
import threading
import time
import unittest
from unittest.mock import MagicMock, patch

import tesolo_chat as chat
import tesolo_core_tools as core
import tesolo_grep as grep
import tesolo_local_files as local_files
import tesolo_mcp as mcp
import tesolo_native as native
import tesolo_tools as tools


class DirectToolCoercionTests(unittest.TestCase):
    def setUp(self):
        self.tmp = Path(self.enterContext(tempfile.TemporaryDirectory()))
        (self.tmp / "alpha.txt").write_text("fleetV6 reference line\nsecond line\n", encoding="utf-8")
        (self.tmp / "beta.txt").write_text("another FLEETV6 hit\n", encoding="utf-8")

    def test_toolbox_run_coerces_direct_tool_arguments(self):
        box = tools.ToolBox(self.tmp, "on", connectors={}, native=True, direct=True)
        self.addCleanup(box.close)
        box.wait()
        # Model servers (e.g. Muse Glimmer) can serialize integer/boolean fields as JSON strings.
        out = box.run("workspace_search", {
            "path": str(self.tmp),
            "query": "fleetV6",
            "caseSensitive": "false",
            "maxResults": "1",
            "maxFiles": "25",
        })
        self.assertFalse(getattr(out, "failed", False), out)
        data = json.loads(str(out))
        self.assertEqual(len(data["matches"]), 1)
        self.assertTrue(data["truncated"])

        listed = box.run("workspace_list", {"path": str(self.tmp), "limit": "1", "offset": "0"})
        self.assertFalse(getattr(listed, "failed", False), listed)
        ldata = json.loads(str(listed))
        self.assertEqual(len(ldata["entries"]), 1)

    def test_local_turn_coerces_direct_tool_calls_without_direct_endpoint(self):
        d = chat.Delta(expect_reason=False)
        d.push({
            "choices": [{
                "delta": {
                    "tool_calls": [{
                        "index": 0,
                        "id": "call_0",
                        "type": "function",
                        "function": {
                            "name": "workspace_search",
                            "arguments": json.dumps({
                                "path": str(self.tmp),
                                "query": "fleetV6",
                                "caseSensitive": "false",
                                "maxResults": "10",
                            }),
                        },
                    }],
                },
                "finish_reason": "tool_calls",
            }]
        })
        box = tools.ToolBox(self.tmp, "on", connectors={}, native=True, direct=True)
        self.addCleanup(box.close)
        box.wait()
        schemas = chat.index_tool_schemas(box.model_functions())
        calls, arguments, problem = d.tool_batch(schemas=None, coerce_schemas=schemas)
        self.assertEqual(problem, "")
        self.assertEqual(arguments[0]["maxResults"], 10)
        self.assertIs(arguments[0]["caseSensitive"], False)

    def test_check_errors_are_actionable_without_echoing_untrusted_values(self):
        with self.assertRaises(core.Refused) as ctx1:
            core._check("workspace_search", {"path": ".", "pattern": "SECRET_CANARY"}, local_files.INDEX)
        msg1 = str(ctx1.exception)
        self.assertIn("missing required: query", msg1)
        self.assertIn("valid:", msg1)
        self.assertIn("maxResults", msg1)
        self.assertNotIn("SECRET_CANARY", msg1)
        self.assertNotIn("pattern", msg1)

        with self.assertRaises(core.Refused) as ctx2:
            core._check("workspace_search", {"query": "x", "maxResults": "10"}, local_files.INDEX)
        msg2 = str(ctx2.exception)
        self.assertIn("maxResults", msg2)
        self.assertIn("integer", msg2)


class LocalFilesWalkAndSearchTests(unittest.TestCase):
    def setUp(self):
        self.tmp = Path(self.enterContext(tempfile.TemporaryDirectory()))

    def test_walk_does_not_stat_symlinks_and_uses_bfs_skipping_noise(self):
        # Create a broken symlink (simulating an unreachable/slow FUSE mount target)
        # and a symlink cycle, plus .git / node_modules noise and real target files.
        (self.tmp / "00_cloud_offload_link").symlink_to("/nonexistent/fuse/mount/target")
        (self.tmp / "01_cycle_link").symlink_to(self.tmp)
        git_dir = self.tmp / ".git" / "objects"
        git_dir.mkdir(parents=True)
        (git_dir / "pack.txt").write_text("needle inside git\n", encoding="utf-8")
        nm_dir = self.tmp / "node_modules" / "pkg"
        nm_dir.mkdir(parents=True)
        (nm_dir / "index.js").write_text("needle inside node_modules\n", encoding="utf-8")
        # Deep alphabetical folder 'a_deep' vs shallow 'z_proj/target.py'
        deep = self.tmp / "a_deep" / "l1" / "l2" / "l3"
        deep.mkdir(parents=True)
        (deep / "deep.txt").write_text("needle deep\n", encoding="utf-8")
        proj = self.tmp / "z_proj"
        proj.mkdir()
        (proj / "target.py").write_text("needle shallow\n", encoding="utf-8")
        # Large binary file should not blow the search budget.
        (self.tmp / "02_blob.bin").write_bytes(b"\x00" * (2 * 1024 * 1024))
        (self.tmp / "03_raw_binary").write_bytes(b"ELF\x00" + b"x" * 10000)

        lf = local_files.LocalFiles(self.tmp, threading.Event())
        res = lf.call("workspace_search", {"path": str(self.tmp), "query": "needle", "maxResults": 10})
        self.assertFalse(res.get("isError"), res)
        data = json.loads(res["content"][0]["text"])
        paths = [m["path"] for m in data["matches"]]
        self.assertTrue(any(p.endswith("z_proj/target.py") for p in paths), paths)
        self.assertFalse(any("/.git/" in p or "/node_modules/" in p for p in paths), paths)
        # Shallow match appears before deep match thanks to BFS.
        shallow_idx = next(i for i, p in enumerate(paths) if p.endswith("z_proj/target.py"))
        deep_idx = next(i for i, p in enumerate(paths) if p.endswith("deep.txt"))
        self.assertLess(shallow_idx, deep_idx)

    def test_explicit_symlink_path_still_searchable(self):
        target = self.tmp / "real.txt"
        target.write_text("explicit symlink target text\n", encoding="utf-8")
        link = self.tmp / "sym.txt"
        link.symlink_to(target)
        lf = local_files.LocalFiles(self.tmp, threading.Event())
        res = lf.call("workspace_search", {"path": "sym.txt", "query": "symlink target"})
        self.assertFalse(res.get("isError"), res)
        data = json.loads(res["content"][0]["text"])
        self.assertEqual(len(data["matches"]), 1)

    def test_local_files_respects_cancel_event(self):
        (self.tmp / "file.txt").write_text("hello world\n", encoding="utf-8")
        lf = local_files.LocalFiles(self.tmp, threading.Event())
        cancel = threading.Event()
        cancel.set()
        lf.cancel = cancel
        res = lf.call("workspace_search", {"path": str(self.tmp), "query": "hello"})
        self.assertTrue(res.get("isError"))
        self.assertIn("stopped", res["content"][0]["text"].lower())


class McpCancelAndKeepaliveTests(unittest.TestCase):
    def test_mcp_client_cancels_blocking_call_promptly(self):
        # Minimal fake MCP server that initializes cleanly, then sleeps 30s on tools/call.
        script = r"""
import json, sys, time
for raw in sys.stdin:
    req = json.loads(raw)
    mid = req.get("id")
    m = req.get("method")
    if m == "initialize":
        out = {"jsonrpc":"2.0","id":mid,"result":{"protocolVersion":"2025-06-18","capabilities":{"tools":{}},"serverInfo":{"name":"slow","version":"1"}}}
    elif m == "tools/list":
        out = {"jsonrpc":"2.0","id":mid,"result":{"tools":[{"name":"hang","description":"sleeps","inputSchema":{"type":"object","properties":{}}}]}}
    elif m == "tools/call":
        time.sleep(30)
        out = {"jsonrpc":"2.0","id":mid,"result":{"content":[{"type":"text","text":"done"}]}}
    else:
        continue
    sys.stdout.write(json.dumps(out) + "\n")
    sys.stdout.flush()
"""
        with tempfile.TemporaryDirectory() as td:
            client = mcp.Client("slow", {"command": sys.executable, "args": ["-c", script], "timeout": 30}, td)
            self.addCleanup(client.close)
            self.assertIn("hang", client.list())
            cancel = threading.Event()
            client.cancel = cancel
            timer = threading.Timer(0.15, cancel.set)
            timer.start()
            t0 = time.monotonic()
            try:
                with self.assertRaisesRegex(mcp.Unavailable, "cancelled"):
                    client.call("hang", {})
            finally:
                timer.cancel()
            elapsed = time.monotonic() - t0
            self.assertLess(elapsed, 2.0, f"cancel took too long: {elapsed:.2f}s")
            # Clearing cancel allows a fresh reconnect and list.
            cancel.clear()
            self.assertIn("hang", client.list())

    def test_payloads_emits_keepalive_and_activity_shows_alive_status(self):
        lines = [b": keepalive\n", b"\n", b'data: {"choices":[{"delta":{"content":"hi"},"finish_reason":"stop"}]}\n', b"data: [DONE]\n"]
        vals = list(chat.Turn.payloads(lines))
        self.assertIn(b":", vals)
        self.assertTrue(any(isinstance(v, dict) for v in vals))

        # Check App.activity displays alive wait status during long prefill heartbeats.
        with tempfile.TemporaryDirectory() as td:
            base = Path(td)
            env = dict(HOME=str(base), LANG="C.UTF-8", TERM="xterm-256color", PATH="/usr/bin:/bin",
                       XDG_STATE_HOME=str(base / "state"))
            with patch.dict(os.environ, env, clear=True), patch.object(native, "HOME", base / "state/tesolo"):
                args = native.parser().parse_args(["--tools", "off", "--ephemeral"])
                app = native.App(args)
                app.turn = MagicMock()
                app.phase = "Reading prompt"
                now = time.monotonic()
                app.start = now - 12.0
                app.hop_start = now - 12.0
                app.keepalive_at = now - 1.0
                state = MagicMock(current={})
                row = app.activity(120, state)
                self.assertIn("Reading prompt", row.text)
                self.assertIn("alive", row.text)


if __name__ == "__main__":
    unittest.main()

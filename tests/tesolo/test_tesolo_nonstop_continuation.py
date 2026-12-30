"""Regression tests for nonstop autonomous Turn continuation across normal turns and cycles.

Uses only loopback HTTP servers, fake clocks, and temporary directories.
"""
from __future__ import annotations

from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
import json
import os
from pathlib import Path
import queue
import tempfile
import threading
import time
from types import SimpleNamespace
import unittest
from unittest.mock import patch

import tesolo_chat as chat
import tesolo_native as native
import tesolo_tools as toolsets


def _sse(delta: dict, *, finish: str | None = None, usage: dict | None = None) -> bytes:
    payload: dict = {"choices": [{"index": 0, "delta": delta, "finish_reason": finish}]}
    if usage is not None:
        payload["usage"] = usage
    return b"data: " + json.dumps(payload).encode("utf-8") + b"\n\n"


class NonstopContinuationTests(unittest.TestCase):
    def setUp(self):
        self.replies: queue.Queue = queue.Queue()
        self.posts: list[dict] = []
        replies = self.replies
        posts = self.posts

        class Handler(BaseHTTPRequestHandler):
            def log_message(self, *_):
                pass

            def do_GET(self):
                if self.path == "/v1/models":
                    raw = json.dumps({"data": [{"id": "demo-model"}]}).encode("utf-8")
                    self.send_response(200)
                    self.send_header("Content-Type", "application/json")
                    self.send_header("Content-Length", str(len(raw)))
                    self.end_headers()
                    self.wfile.write(raw)
                else:
                    self.send_error(404)

            def do_POST(self):
                length = int(self.headers.get("Content-Length", "0"))
                if self.path == "/v1/auth/session":
                    self.rfile.read(length)
                    self.send_error(404)
                    return
                posts.append(json.loads(self.rfile.read(length)))
                item = replies.get(timeout=5)
                if isinstance(item, tuple):
                    status, body = item
                    ctype = "application/json"
                else:
                    status, body = 200, item
                    ctype = "text/event-stream"
                self.send_response(status)
                self.send_header("Content-Type", ctype)
                self.send_header("Content-Length", str(len(body)))
                self.end_headers()
                self.wfile.write(body)
                self.wfile.flush()

        self.server = ThreadingHTTPServer(("127.0.0.1", 0), Handler)
        self.port = self.server.server_port
        self.addCleanup(self.server.server_close)
        self.addCleanup(self.server.shutdown)
        threading.Thread(target=self.server.serve_forever, args=(0.01,), daemon=True).start()

    def test_normal_turn_survives_bad_json_length_cut_large_args_and_20_call_batch(self):
        with tempfile.TemporaryDirectory() as td:
            base = Path(td)
            ws = base / "work"
            ws.mkdir()

            # Hop 1: malformed tool JSON -> self-corrects
            self.replies.put(
                _sse(
                    {"tool_calls": [{"index": 0, "id": "bad_0", "type": "function",
                                     "function": {"name": "workspace_write_file", "arguments": '{"path":"a.gd","content":'}}]},
                    finish="tool_calls",
                    usage={"prompt_tokens": 200, "completion_tokens": 30},
                )
                + b"data: [DONE]\n\n"
            )
            # Hop 2: visible status text + half-streamed tool call cut off at finish_reason="length" (32,768 tokens)
            self.replies.put(
                _sse({"content": "Staging 20 build lanes inside /work now."})
                + _sse(
                    {"tool_calls": [{"index": 0, "id": "cut_len", "type": "function",
                                     "function": {"name": "workspace_write_file", "arguments": '{"path":"big.gd","content":"unclosed'}}]},
                    finish="length",
                    usage={"prompt_tokens": 260, "completion_tokens": 32768},
                )
                + b"data: [DONE]\n\n"
            )
            # Hop 3: 65 KB (> 32,768 chars!) file write + 19 additional parallel writes (20 calls > old 16 cap!)
            big_text = "L" * 65_000
            batch_calls = [
                {
                    "index": 0,
                    "id": "call_big",
                    "type": "function",
                    "function": {
                        "name": "workspace_write_file",
                        "arguments": json.dumps({"path": "big.txt", "content": big_text}),
                    },
                }
            ]
            for idx in range(1, 20):
                batch_calls.append({
                    "index": idx,
                    "id": f"call_{idx}",
                    "type": "function",
                    "function": {
                        "name": "workspace_write_file",
                        "arguments": json.dumps({"path": f"lane_{idx:02d}.txt", "content": f"lane-{idx}"}),
                    },
                })
            self.replies.put(
                _sse({"tool_calls": batch_calls}, finish="tool_calls",
                     usage={"prompt_tokens": 400, "completion_tokens": 18000})
                + b"data: [DONE]\n\n"
            )
            # Hops 4..7: 4 consecutive invalid tool batches (> old max_tool_corrections=3) -> tools NEVER disabled!
            for idx in range(4):
                self.replies.put(
                    _sse(
                        {"tool_calls": [{"index": 0, "id": f"retry_{idx}", "type": "function",
                                         "function": {"name": "workspace_write_file", "arguments": "{oops"}}]},
                        finish="tool_calls",
                        usage={"prompt_tokens": 500, "completion_tokens": 15},
                    )
                    + b"data: [DONE]\n\n"
                )
            # Hop 8: valid verification write
            self.replies.put(
                _sse(
                    {"tool_calls": [{"index": 0, "id": "call_verify", "type": "function",
                                     "function": {"name": "workspace_write_file",
                                                  "arguments": json.dumps({"path": "verified.txt", "content": "all-20-ok"})}}]},
                    finish="tool_calls",
                    usage={"prompt_tokens": 550, "completion_tokens": 25},
                )
                + b"data: [DONE]\n\n"
            )
            # Hop 9: final completion text
            self.replies.put(
                _sse({"content": "All 20 lanes built and verified."}, finish="stop",
                     usage={"prompt_tokens": 600, "completion_tokens": 20})
                + b"data: [DONE]\n\n"
            )

            env = dict(HOME=str(base), PATH="/usr/bin:/bin", LANG="C.UTF-8", XDG_STATE_HOME=str(base / "state"))
            with patch.dict(os.environ, env, clear=True), \
                 patch.object(native, "HOME", base / "state/tesolo"), \
                 patch.object(chat.Turn, "_wait_retry", return_value=False):
                app = native.App(native.parser().parse_args([
                    "--endpoint", f"http://127.0.0.1:{self.port}/v1",
                    "--model", "demo-model",
                    "--workspace", str(ws),
                    "--timeout", "0",
                ]))
                try:
                    app.command("Build all 20 lanes nonstop")
                    deadline = time.monotonic() + 8.0
                    while app.turn and time.monotonic() < deadline:
                        app.drain()
                        time.sleep(0.01)
                    app.drain()
                    self.assertIsNone(app.turn)
                    speakers = [s for s, _ in app.transcript]
                    self.assertNotIn("Reply limit", speakers)
                    self.assertNotIn("Error", speakers)
                    self.assertEqual((ws / "big.txt").read_text(), big_text)
                    self.assertEqual((ws / "lane_19.txt").read_text(), "lane-19")
                    self.assertEqual((ws / "verified.txt").read_text(), "all-20-ok")
                    # Every POST kept tools enabled (zero force_no_tools amputation).
                    self.assertTrue(all("tools" in post for post in self.posts))
                    # Truncated length-cut tool call was never replayed into history, and nudge named it.
                    hop3_user = self.posts[2]["messages"][-1]["content"]
                    self.assertIn("workspace_write_file", hop3_user)
                    for post in self.posts[2:]:
                        for msg in post["messages"]:
                            for tc in msg.get("tool_calls") or ():
                                self.assertNotEqual(tc.get("id"), "cut_len")
                    # Saved archive preserved BOTH the pre-continuation prose and final completion prose!
                    saved_reply = app.book.messages[-1]["content"]
                    self.assertIn("Staging 20 build lanes inside /work now.", saved_reply)
                    self.assertIn("All 20 lanes built and verified.", saved_reply)
                finally:
                    if app.turn:
                        app.turn.cancel() if hasattr(app.turn, "cancel") else app.cancel()
                    app.controls.close()
                    app.close_tools(True)

    def test_normal_turn_recovers_unknown_context_overflow_and_empty_final_hop_after_tools(self):
        with tempfile.TemporaryDirectory() as td:
            base = Path(td)
            ws = base / "work"
            ws.mkdir()
            box = toolsets.ToolBox(ws, "minimal", connectors={}, direct=True)
            self.addCleanup(box.close)
            box.wait()

            # Hop 1: HTTP 400 context overflow with NO server_limit numbers
            self.replies.put((400, json.dumps({"error": {"message": "context length exceeded"}}).encode("utf-8")))
            # Hop 2: executes a real tool write
            self.replies.put(
                _sse(
                    {"tool_calls": [{"index": 0, "id": "w1", "type": "function",
                                     "function": {"name": "workspace_write_file",
                                                  "arguments": json.dumps({"path": "out.txt", "content": "done"})}}]},
                    finish="tool_calls",
                    usage={"prompt_tokens": 180, "completion_tokens": 20},
                )
                + b"data: [DONE]\n\n"
            )
            # Hops 3..6: empty replies after tool execution -> nudges 3x then completes "done" cleanly!
            for _ in range(4):
                self.replies.put(_sse({"content": ""}, finish="stop",
                                      usage={"prompt_tokens": 200, "completion_tokens": 2}) + b"data: [DONE]\n\n")

            history = []
            for i in range(6):
                history.append({"role": "user", "content": f"step {i} " + ("x" * 1200)})
                history.append({"role": "assistant", "content": f"ans {i} " + ("y" * 1200)})

            events = []
            ep = native.DirectEndpoint(self.port, "demo-model")
            turn = chat.Turn(ep, "sid-norm", "demo-model", "low", 512, box, history,
                             "Write out.txt", lambda k, v: events.append((k, v)))
            turn._wait_retry = lambda _d: False
            turn.run()
            kinds = [k for k, _ in events]
            self.assertIn("compacted", kinds)
            self.assertIn("done", kinds)
            self.assertNotIn("error", kinds)
            self.assertEqual((ws / "out.txt").read_text(), "done")
            streamed = "".join(v[2] for k, v in events if k == "delta")
            self.assertIn("Completed 1 tool step.", streamed)

    def test_transient_reconnect_after_completed_tool_hop_and_toolbox_runtime_error_isolation(self):
        with tempfile.TemporaryDirectory() as td:
            ws = Path(td) / "work"
            ws.mkdir()
            box = toolsets.ToolBox(ws, "minimal", connectors={}, direct=True)
            self.addCleanup(box.close)
            box.wait()
            # RuntimeError/OSError inside ToolBox.call returns ToolFailure instead of crashing Turn.
            with patch.object(box, "call", side_effect=RuntimeError("connector pipe reset")):
                res = box.run("workspace_read_file", {"path": "missing.txt"})
            self.assertTrue(getattr(res, "failed", False))
            self.assertIn("RuntimeError", str(res))

        # After hop 0 completes a tool (progress.steps == 1), a pre-send ConnectionError on hop 1 still retries!
        with patch.object(chat.runtime, "allocation_key", return_value="alloc-1"), \
             patch.object(chat.runtime, "outcome"):
            turn = chat.Turn(18110, "sid-hop", "demo", "low", 512, None, [], "work", lambda *_: None)
        turn._wait_retry = lambda _d: False
        turn.check_gpu = lambda: None
        done_prog = chat.CompletedTools(turn)
        done_prog.steps = 1
        turn.progress = done_prog
        attempts = []
        ok_delta = chat.Delta(expect_reason=False)
        ok_delta.answer = "recovered on hop 1"
        ok_delta.finish = "stop"

        def flaky_stream(hop=0, *, allow_tools=True):
            attempts.append(hop)
            if len(attempts) == 1:
                raise ConnectionError("tunnel reconnect")
            return ok_delta

        events = []
        turn.stream = flaky_stream
        turn.emit = lambda k, v: events.append(k)
        with patch.object(chat.runtime, "outcome"):
            turn.run()
        self.assertEqual(len(attempts), 2)
        self.assertIn("reconnect", events)
        self.assertEqual(events[-1], "done")
        self.assertEqual(turn.gpu_error, "")

    def test_active_goal_and_scheduler_cycles_keep_gpu_client_activity_heartbeat_alive(self):
        with tempfile.TemporaryDirectory() as td:
            folder = Path(td)
            heartbeats = []
            args = SimpleNamespace(
                port=18110, model="qwen-personal-1", effort="high", limit=None, budget=None,
                timeout=0, resume=None, ephemeral=True, workspace=str(folder), tools="off",
                provider=None, endpoint=None, rental_settings=None, chat_only=False, window=None,
            )
            with patch.object(native, "HOME", folder), \
                 patch.object(native, "verify_gpu", return_value={"port": 18110}), \
                 patch.object(native.runtime, "allocation_key", return_value="alloc-goal"), \
                 patch.object(native.runtime, "output_limit", return_value=32768), \
                 patch.object(native.LiveSession, "start"), \
                 patch.object(
                     native, "later",
                     side_effect=lambda fn, *a, **kw: (
                         heartbeats.append((a, kw)) if fn is native.report_client_activity else None
                     ),
                 ):
                app = native.App(args)
                try:
                    app.window = SimpleNamespace(token="win-tok", slot=1, target="a100")
                    app._sync_client_activity()
                    self.assertEqual(heartbeats, [])

                    # Starting /scheduler keeps client-activity alive even between wakes so Colab watchdog won't kill it.
                    app.command("/scheduler 1h 4t check build")
                    app._sync_client_activity()
                    self.assertEqual(len(heartbeats), 1)
                    self.assertEqual(heartbeats[-1][0], (18110, True))

                    # Pausing or stopping the cycle immediately clears client-activity so 15-min idle auto-stop resumes!
                    app.command("/scheduler stop")
                    app._sync_client_activity()
                    self.assertEqual(len(heartbeats), 2)
                    self.assertEqual(heartbeats[-1][0], (18110, False))
                finally:
                    app.controls.close()
                    app.close_tools(True)


if __name__ == "__main__":
    unittest.main()

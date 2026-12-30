"""End-to-end integration tests for standalone DirectEndpoint + Turn.run + tesolo_context + App(--direct)."""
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
from tesolo_instance import DirectEndpoint
import tesolo_native as native


def _sse_event(delta: dict, finish: str | None = None, usage: dict | None = None) -> bytes:
    payload: dict = {"choices": [{"delta": delta, "finish_reason": finish}]}
    if usage is not None:
        payload["usage"] = usage
    return b"data: " + json.dumps(payload).encode() + b"\n\n"


class _WorkshopFixture:
    def __init__(self, handler):
        self._handler = handler
        self._funcs = [
            {
                "type": "function",
                "function": {
                    "name": "clean",
                    "description": "Clean an engine surface.",
                    "parameters": {
                        "type": "object",
                        "properties": {
                            "target": {"type": "string", "minLength": 1},
                            "method": {"type": "string", "enum": ["solvent", "plastic_scraper"]},
                            "robot": {"type": "string", "enum": ["r01", "r02"]},
                        },
                        "required": ["target", "method", "robot"],
                        "additionalProperties": False,
                    },
                },
            },
            {
                "type": "function",
                "function": {
                    "name": "read_sensors",
                    "description": "Read robot sensors.",
                    "parameters": {
                        "type": "object",
                        "properties": {"robot": {"type": "string", "enum": ["r01", "r02"]}},
                        "required": ["robot"],
                        "additionalProperties": False,
                    },
                },
            },
        ]
        self.catalog = SimpleNamespace(
            rows={
                f["function"]["name"]: {
                    "name": f["function"]["name"],
                    "inputSchema": f["function"]["parameters"],
                    "annotations": {"readOnlyHint": f["function"]["name"] == "read_sensors"},
                }
                for f in self._funcs
            }
        )

    def model_functions(self):
        return self._funcs

    def run(self, name, args):
        return self._handler(name, args)


class DirectTurnEndToEndTests(unittest.TestCase):
    def setUp(self):
        self.gets: list[str] = []
        self.posts: list[dict] = []
        self.headers_seen: list[dict] = []
        self.replies: queue.Queue = queue.Queue()
        state = self

        class Handler(BaseHTTPRequestHandler):
            def log_message(self, *_):
                pass

            def do_GET(self):
                state.gets.append(self.path)
                if self.path == "/v1/models":
                    raw = json.dumps({"data": [{"id": "demo-model-35b"}]}).encode()
                elif self.path == "/props":
                    raw = json.dumps({
                        "default_generation_settings": {"n_ctx": 49152},
                        "chat_template_caps": {
                            "supports_reasoning_effort": True,
                            "reasoning_effort_levels": ["low", "high", "xhigh"],
                            "supports_preserve_reasoning": True,
                        },
                    }).encode()
                else:
                    self.send_error(404)
                    return
                self.send_response(200)
                self.send_header("Content-Type", "application/json")
                self.send_header("Content-Length", str(len(raw)))
                self.end_headers()
                self.wfile.write(raw)

            def do_POST(self):
                if self.path == "/v1/auth/session":
                    self.rfile.read(int(self.headers.get("Content-Length") or 0))
                    self.send_error(404)
                    return
                raw = self.rfile.read(int(self.headers["Content-Length"]))
                state.posts.append(json.loads(raw))
                state.headers_seen.append(dict(self.headers))
                item = state.replies.get(timeout=5)
                if isinstance(item, tuple):
                    status, body = item
                    ctype = "application/json" if status != 200 else "text/event-stream"
                else:
                    status, body, ctype = 200, item, "text/event-stream"
                self.send_response(status)
                self.send_header("Content-Type", ctype)
                self.send_header("Content-Length", str(len(body)))
                self.end_headers()
                self.wfile.write(body)

        self.server = ThreadingHTTPServer(("127.0.0.1", 0), Handler)
        self.addCleanup(self.server.server_close)
        self.addCleanup(self.server.shutdown)
        threading.Thread(target=self.server.serve_forever, args=(0.01,), daemon=True).start()
        self.port = self.server.server_port

    def _run_turn(self, ep: DirectEndpoint, workspace, prompt="Inspect and clean", **turn_kw):
        events = []
        turn = chat.Turn(
            ep, "sid_test_1", "demo-model-35b", "xhigh", 8192,
            workspace, [], prompt, lambda k, v: events.append((k, v)),
            budget=6144, **turn_kw,
        )
        turn.run()
        return turn, events

    def test_direct_endpoint_preserves_xhigh_verify_once_and_intra_turn_reasoning(self):
        # Hop 1: reasoning + valid read_sensors tool call
        self.replies.put(
            _sse_event({"reasoning_content": "Step 1 plan: inspect r01 first."})
            + _sse_event(
                {"tool_calls": [{"index": 0, "id": "call_1", "type": "function",
                                 "function": {"name": "read_sensors", "arguments": '{"robot":"r01"}'}}]},
                finish="tool_calls",
                usage={"prompt_tokens": 500, "completion_tokens": 40},
            )
            + b"data: [DONE]\n\n"
        )
        # Hop 2: reasoning + clean call
        self.replies.put(
            _sse_event({"reasoning_content": "Step 2 plan: clean block_deck with solvent."})
            + _sse_event(
                {"tool_calls": [{"index": 0, "id": "call_2", "type": "function",
                                 "function": {"name": "clean", "arguments": '{"target":"block_deck","method":"solvent","robot":"r01"}'}}]},
                finish="tool_calls",
                usage={"prompt_tokens": 620, "completion_tokens": 45},
            )
            + b"data: [DONE]\n\n"
        )
        # Hop 3: final answer
        self.replies.put(
            _sse_event({"reasoning_content": "All verified."})
            + _sse_event({"content": "Cleaned block_deck cleanly."}, finish="stop",
                         usage={"prompt_tokens": 700, "completion_tokens": 25})
            + b"data: [DONE]\n\n"
        )
        executed = []
        ws = _WorkshopFixture(lambda name, args: (executed.append((name, args)), f"ok:{name}")[1])
        ep = DirectEndpoint(self.port, "demo-model-35b", context_window=49152, preserve_reasoning=True, verify_once=True)
        turn, events = self._run_turn(ep, ws)

        self.assertEqual([e[0] for e in executed], ["read_sensors", "clean"])
        # Verify ONLY ONE /v1/models check across all 3 hops!
        self.assertEqual(self.gets.count("/v1/models"), 1)
        # Verify native xhigh kwargs + reasoning_budget_tokens + cache_prompt preserved!
        req0 = self.posts[0]
        self.assertEqual(req0["chat_template_kwargs"], {"reasoning_effort": "xhigh"})
        self.assertEqual(req0["reasoning_budget_tokens"], 6144)
        self.assertEqual(req0["reasoning_format"], "deepseek")
        self.assertTrue(req0["cache_prompt"])
        # Verify intra-turn reasoning_content WAS preserved on Hop 2!
        hop2_assistants = [m for m in self.posts[1]["messages"] if m.get("role") == "assistant"]
        self.assertEqual(hop2_assistants[0].get("reasoning_content"), "Step 1 plan: inspect r01 first.")
        # Verify reasoning_content was STRIPPED from turn.messages after turn exit (safe for next turn / Archive)!
        self.assertFalse(any("reasoning_content" in m for m in turn.messages))
        self.assertIn("done", [k for k, _ in events])

    def test_pre_dispatch_schema_validation_self_corrects_and_bounds_infinite_loops(self):
        # Hop 1: bad enum + missing required robot -> pre-dispatch validator catches BEFORE ws.run!
        self.replies.put(
            _sse_event(
                {"tool_calls": [{"index": 0, "id": "bad_1", "type": "function",
                                 "function": {"name": "clean", "arguments": '{"target":"block_deck","method":"wire_brush"}'}}]},
                finish="tool_calls",
                usage={"prompt_tokens": 500, "completion_tokens": 20},
            )
            + b"data: [DONE]\n\n"
        )
        # Hop 2: corrected valid call
        self.replies.put(
            _sse_event(
                {"tool_calls": [{"index": 0, "id": "ok_2", "type": "function",
                                 "function": {"name": "clean", "arguments": '{"target":"block_deck","method":"solvent","robot":"r01"}'}}]},
                finish="tool_calls",
                usage={"prompt_tokens": 600, "completion_tokens": 25},
            )
            + b"data: [DONE]\n\n"
        )
        # Hop 3: final reply
        self.replies.put(
            _sse_event({"content": "Fixed and cleaned."}, finish="stop",
                       usage={"prompt_tokens": 650, "completion_tokens": 12})
            + b"data: [DONE]\n\n"
        )
        executed = []
        ws = _WorkshopFixture(lambda name, args: (executed.append((name, args)), "ok")[1])
        ep = DirectEndpoint(self.port, "demo-model-35b")
        _, events = self._run_turn(ep, ws)

        self.assertEqual(len(executed), 1)
        self.assertEqual(executed[0][0], "clean")
        # Feedback sent on Hop 2 named 'clean', missing 'robot', and allowed enum values!
        tool_fb = [m["content"] for m in self.posts[1]["messages"] if m["role"] == "tool"][0]
        self.assertIn("Call 1 (clean):", tool_fb)
        self.assertIn("missing required parameter 'robot'", tool_fb)
        self.assertIn("solvent", tool_fb)
        self.assertIn("done", [k for k, _ in events])

        # Now prove bounded correction cap runs one clean no-tools recovery hop (NEVER a fatal infra error!).
        posts_before = len(self.posts)
        for i in range(3):
            self.replies.put(
                _sse_event(
                    {"tool_calls": [{"index": 0, "id": f"loop_{i}", "type": "function",
                                     "function": {"name": "clean", "arguments": "{bad json"}}]},
                    finish="tool_calls",
                    usage={"prompt_tokens": 500, "completion_tokens": 10},
                )
                + b"data: [DONE]\n\n"
            )
        # Hop 4 (after max_tool_corrections=2 retries -> attempt 3 pauses tools): plain-text summary without tools!
        self.replies.put(
            _sse_event({"content": "Paused tools and summarized progress cleanly."}, finish="stop",
                       usage={"prompt_tokens": 520, "completion_tokens": 14})
            + b"data: [DONE]\n\n"
        )
        ep2 = DirectEndpoint(self.port, "demo-model-35b")
        _, cap_events = self._run_turn(ep2, ws, max_tool_corrections=2)
        self.assertEqual([v for k, v in cap_events if k == "error"], [])
        self.assertIn("done", [k for k, _ in cap_events])
        paused_tools = [v for k, v in cap_events if k == "tool" and v[0] == "Tool retries paused"]
        self.assertEqual(len(paused_tools), 1)
        # Verify final recovery hop omitted tools from the request payload!
        final_req = self.posts[-1]
        self.assertEqual(len(self.posts) - posts_before, 4)
        self.assertNotIn("tools", final_req)
        self.assertIn("Tool calls are paused", final_req["messages"][-1]["content"])

        # Even if the model ignores the pause and emits another broken tool call on the no-tools hop,
        # Turn still finishes cleanly with "done" (zero infra fault!).
        for i in range(3):
            self.replies.put(
                _sse_event(
                    {"tool_calls": [{"index": 0, "id": f"still_bad_{i}", "type": "function",
                                     "function": {"name": "clean", "arguments": "{bad"}}]},
                    finish="tool_calls",
                    usage={"prompt_tokens": 500, "completion_tokens": 8},
                )
                + b"data: [DONE]\n\n"
            )
        ep3 = DirectEndpoint(self.port, "demo-model-35b")
        _, cap2_events = self._run_turn(ep3, ws, max_tool_corrections=1)
        self.assertEqual([v for k, v in cap2_events if k == "error"], [])
        self.assertIn("done", [k for k, _ in cap2_events])
        deltas = "".join(v[2] for k, v in cap2_events if k == "delta")
        self.assertIn("Tool calls were paused", deltas)

    def test_bounded_recovery_on_empty_reply_after_reasoning_and_length_truncation(self):
        # Empty visible reply after reasoning -> 1-hop automatic recovery nudge -> final answer!
        self.replies.put(
            _sse_event({"reasoning_content": "Thinking about what to say..."}, finish="stop",
                       usage={"prompt_tokens": 400, "completion_tokens": 60})
            + b"data: [DONE]\n\n"
        )
        self.replies.put(
            _sse_event({"content": "Recovered visible answer."}, finish="stop",
                       usage={"prompt_tokens": 460, "completion_tokens": 15})
            + b"data: [DONE]\n\n"
        )
        ep = DirectEndpoint(self.port, "demo-model-35b")
        _, events = self._run_turn(ep, None)
        self.assertIn("done", [k for k, _ in events])
        self.assertEqual(len(self.posts), 2)
        self.assertIn("finished reasoning without emitting", self.posts[1]["messages"][-1]["content"])

        # Length truncation during thinking (zero visible text) -> 1-hop recovery nudge -> final answer!
        self.replies.put(
            _sse_event({"reasoning_content": "Very long thought..."}, finish="length",
                       usage={"prompt_tokens": 400, "completion_tokens": 8192})
            + b"data: [DONE]\n\n"
        )
        self.replies.put(
            _sse_event({"content": "Concise recovered answer."}, finish="stop",
                       usage={"prompt_tokens": 470, "completion_tokens": 18})
            + b"data: [DONE]\n\n"
        )
        ep2 = DirectEndpoint(self.port, "demo-model-35b")
        _, events2 = self._run_turn(ep2, None)
        self.assertIn("done", [k for k, _ in events2])
        self.assertIn("hit the generation token limit", self.posts[-1]["messages"][-1]["content"])

        # Partial visible text hitting length auto-continues seamlessly across hops without stopping!
        posts_before = len(self.posts)
        self.replies.put(
            _sse_event({"reasoning_content": "Short thought."})
            + _sse_event({"content": "Partial visible sentence"}, finish="length",
                         usage={"prompt_tokens": 410, "completion_tokens": 8192})
            + b"data: [DONE]\n\n"
        )
        self.replies.put(
            _sse_event({"content": " completed seamlessly."}, finish="stop",
                       usage={"prompt_tokens": 430, "completion_tokens": 12})
            + b"data: [DONE]\n\n"
        )
        ep3 = DirectEndpoint(self.port, "demo-model-35b")
        _, events3 = self._run_turn(ep3, None)
        self.assertEqual(len(self.posts) - posts_before, 2)
        self.assertIn("auto_continue", [k for k, _ in events3])
        self.assertIn("done", [k for k, _ in events3])
        self.assertNotIn("length", [k for k, _ in events3])

        # Explicit max_length_retries=0 still honors caller opt-out cleanly.
        posts_before = len(self.posts)
        self.replies.put(
            _sse_event({"reasoning_content": "Short thought."})
            + _sse_event({"content": "Single-hop capped"}, finish="length",
                         usage={"prompt_tokens": 410, "completion_tokens": 8192})
            + b"data: [DONE]\n\n"
        )
        ep4 = DirectEndpoint(self.port, "demo-model-35b")
        _, events4 = self._run_turn(ep4, None, max_length_retries=0)
        self.assertEqual(len(self.posts) - posts_before, 1)
        self.assertIn("length", [k for k, _ in events4])

    def test_delta_withholds_undecided_prefilled_reasoning_on_length_and_preserves_visible_answer(self):
        # Security invariant: when undecided (prefilled <think> may be open) and truncated at length,
        # never leak potential unclosed hidden reasoning into visible answer.
        d = chat.Delta(expect_reason=True)
        d.push({"choices": [{"delta": {"content": "unclosed prefilled thinking"}, "finish_reason": None}]})
        d.push({"choices": [{"delta": {"content": " cut off"}, "finish_reason": "length"}]})
        self.assertEqual(d.answer, "")
        # Once separate reasoning_content arrives (decided), visible answer text before length IS preserved.
        d2 = chat.Delta(expect_reason=True)
        d2.push({"choices": [{"delta": {"reasoning_content": "thought"}, "finish_reason": None}]})
        d2.push({"choices": [{"delta": {"content": "Visible answer"}, "finish_reason": "length"}]})
        self.assertEqual(d2.answer, "Visible answer")

    def test_kv_friendly_block_compaction_inside_turn_run(self):
        # Small context window (2400, reserve 512 -> ceiling 1376, high ~1210, low ~798)
        for i in range(4):
            self.replies.put(
                _sse_event(
                    {"tool_calls": [{"index": 0, "id": f"c{i}", "type": "function",
                                     "function": {"name": "read_sensors", "arguments": '{"robot":"r01"}'}}]},
                    finish="tool_calls",
                    usage={"prompt_tokens": 700 + i * 250, "completion_tokens": 20},
                )
                + b"data: [DONE]\n\n"
            )
        self.replies.put(
            _sse_event({"content": "Done after compaction."}, finish="stop",
                       usage={"prompt_tokens": 850, "completion_tokens": 15})
            + b"data: [DONE]\n\n"
        )
        ws = _WorkshopFixture(lambda name, args: "sensor-data-" + ("Z" * 1600))
        ep = DirectEndpoint(self.port, "demo-model-35b", context_window=2400)
        events = []
        turn = chat.Turn(
            ep, "sid_compact", "demo-model-35b", "xhigh", 512,
            ws, [], "Collect sensor readings", lambda k, v: events.append((k, v)),
            compaction_mode="block_drop", tool_output_limit=1800,
        )
        turn.run()
        compactions = [v for k, v in events if k == "compacted"]
        self.assertGreaterEqual(len(compactions), 1)
        self.assertIn("done", [k for k, _ in events])
        # Verify block_drop inserted ZERO synthetic user messages!
        for req in self.posts:
            self.assertNotIn("Context compacted", str(req["messages"]))

    def test_native_app_cli_direct_flag_allows_effort_budget_and_context_meter(self):
        with tempfile.TemporaryDirectory() as td:
            base = Path(td)
            env = dict(HOME=str(base), LANG="C.UTF-8", TERM="xterm-256color", PATH="/usr/bin:/bin",
                       XDG_STATE_HOME=str(base / "state"))
            with patch.dict(os.environ, env, clear=True), patch.object(native, "HOME", base / "state/tesolo"):
                url = f"http://127.0.0.1:{self.port}/v1"
                args = native.parser().parse_args([
                    "--direct", url, "--model", "demo-model-35b",
                    "--effort", "xhigh", "--budget", "6144", "--limit", "8192",
                    "--context-window", "49152", "--preserve-reasoning",
                    "--tools", "off", "--ephemeral",
                ])
                app = native.App(args)
                self.assertIsNotNone(app.direct)
                self.assertIsNone(app.rental)
                self.assertIsNone(app.lens)
                self.assertIn("/effort ", app.commands)
                self.assertIn("/budget ", app.commands)
                self.assertFalse(any(c.startswith("/jlens") for c in app.commands))
                self.assertEqual(app._context_capacity(), 49152)

                self.replies.put(
                    _sse_event({"reasoning_content": "Direct app test."})
                    + _sse_event({"content": "Hello from standalone direct!"}, finish="stop",
                                 usage={"prompt_tokens": 12288, "completion_tokens": 20})
                    + b"data: [DONE]\n\n"
                )
                app.command("hi")
                deadline = time.monotonic() + 5
                while app.turn and time.monotonic() < deadline:
                    app.drain()
                    time.sleep(0.01)
                self.assertIsNone(app.turn)
                self.assertEqual(app.book.messages[-1]["content"], "Hello from standalone direct!")
                self.assertEqual(app.context_meter(), "ctx 12K/48K 25%")
                self.assertEqual(self.posts[-1]["chat_template_kwargs"], {"reasoning_effort": "xhigh"})
                self.assertEqual(self.posts[-1]["reasoning_budget_tokens"], 6144)

    def test_direct_budget_cli_does_not_consult_desktop_slot_18100(self):
        # Even if Desktop slot 18100 reports a smaller output_limit (e.g. 2048),
        # --direct URL --budget 6144 without --limit must use the standalone default (8192).
        url = f"http://127.0.0.1:{self.port}/v1"
        argv = ["tesolo", "--direct", url, "--model", "demo-model-35b",
                "--effort", "xhigh", "--budget", "6144", "--list"]
        with tempfile.TemporaryDirectory() as td:
            base = Path(td)
            env = dict(HOME=str(base), LANG="C.UTF-8", TERM="xterm-256color", PATH="/usr/bin:/bin")
            with (patch.dict(os.environ, env, clear=True),
                  patch("sys.argv", argv),
                  patch.object(native.runtime, "output_limit", side_effect=AssertionError("must not query slot 18100"))):
                native.main()

    def test_hot_path_none_derefs_and_direct_header_never_crash(self):
        # J-Lens frame with explicit JSON nulls (checkpoint: None, validation: None, missing layer/position)
        malformed_frame = {
            "layer": None,
            "position": None,
            "checkpoint": None,
            "validation": None,
            "pin_ids": None,
            "active_adapters": None,
            "observed": True,
            "completion": "active",
            "atoms": [{"id": 1, "token": "ok", "coefficient": None}],
        }
        snap = native.Snapshot(malformed_frame)
        rows = native.lens_rows(snap, "Thinking", 80, 6, True)
        self.assertTrue(rows)

        with tempfile.TemporaryDirectory() as td:
            base = Path(td)
            env = dict(HOME=str(base), LANG="C.UTF-8", TERM="xterm-256color", PATH="/usr/bin:/bin")
            with patch.dict(os.environ, env, clear=True), patch.object(native, "HOME", base / "state"):
                url = f"http://127.0.0.1:{self.port}/v1"
                args = native.parser().parse_args(["--direct", url, "--model", "demo-model-35b", "--tools", "off", "--ephemeral"])
                app = native.App(args)
                hdr = app.header(120).text
                self.assertIn(f"Direct {self.port}", hdr)
                self.assertNotIn("DirectEndpoint(", hdr)
                # Malformed call_info, metrics, and pointer sequences must never raise.
                app.call_info(0, None, {"prompt_tokens": None, "completion_tokens": True, "decode_rate": "bad"})
                app.pointer("MOUSE,not,valid")
                app._selection = {"anchor": (1, 1), "end": (2, 2), "dragging": True}
                app.pointer_up("MOUSE_UP,bad")
                self.assertIsNone(app._selection)
                # Bounded crash log with 0600 permissions + symlink refusal.
                log_path = native._crash_log_path()
                native._log_crash("test_event", "hello crash log", app=app)
                self.assertTrue(log_path.is_file())
                self.assertEqual(log_path.stat().st_mode & 0o777, 0o600)
                self.assertIn("kind=test_event", log_path.read_text())
                with patch.object(native, "_CRASH_LOG_MAX", 256), patch.object(native, "_CRASH_LOG_KEEP", 128):
                    for i in range(6):
                        native._log_crash("rotate", f"entry-{i}-" + ("x" * 60), app=app)
                self.assertLessEqual(log_path.stat().st_size, 512)
                self.assertEqual(log_path.stat().st_mode & 0o777, 0o600)

    def test_app_run_loop_survives_render_exception_and_logs_traceback(self):
        with tempfile.TemporaryDirectory() as td:
            base = Path(td)
            env = dict(HOME=str(base), LANG="C.UTF-8", TERM="xterm-256color", PATH="/usr/bin:/bin")
            with patch.dict(os.environ, env, clear=True), patch.object(native, "HOME", base / "state"):
                url = f"http://127.0.0.1:{self.port}/v1"
                args = native.parser().parse_args(["--direct", url, "--model", "demo-model-35b", "--tools", "off", "--ephemeral"])
                app = native.App(args)
                draw_calls = {"n": 0}
                orig_draw = app.draw

                def flaky_draw(w, h):
                    draw_calls["n"] += 1
                    if draw_calls["n"] == 1:
                        raise RuntimeError("synthetic render boom")
                    app.closed = True
                    return orig_draw(w, h)

                fake_tty = SimpleNamespace(
                    isatty=lambda: True,
                    fileno=lambda: 0,
                    write=lambda s: len(s),
                    flush=lambda: None,
                )
                with (patch.object(app, "draw", side_effect=flaky_draw),
                      patch.object(native.sys, "stdin", fake_tty),
                      patch.object(native.sys, "stdout", fake_tty),
                      patch.object(native.termios, "tcgetattr", return_value=[]),
                      patch.object(native.termios, "tcsetattr"),
                      patch.object(native.tty, "setraw"),
                      patch.object(native, "terminal_size", return_value=(80, 24)),
                      patch.object(native, "read_key", return_value=None)):
                    app.run()

                # Survived the iteration-1 render exception, ran iteration 2 cleanly, and logged traceback!
                self.assertEqual(draw_calls["n"], 2)
                self.assertIn("crashes.log", app.status)
                log_text = native._crash_log_path().read_text()
                self.assertIn("kind=loop_error", log_text)
                self.assertIn("synthetic render boom", log_text)
                self.assertIn("Traceback (most recent call last):", log_text)

    def test_vision_turn_delivers_and_prunes_tool_image_attachments(self):
        import tesolo_tools as tt
        # Simulate a vision-capable endpoint with 5 sequential image-returning tool calls.
        for i in range(5):
            self.replies.put(
                _sse_event(
                    {"tool_calls": [{"index": 0, "id": f"img{i}", "type": "function",
                                     "function": {"name": "read_sensors", "arguments": '{"robot":"r01"}'}}]},
                    finish="tool_calls",
                )
                + b"data: [DONE]\n\n"
            )
        self.replies.put(_sse_event({"content": "I viewed the captured images."}, finish="stop") + b"data: [DONE]\n\n")

        seen_vision = []

        class _VisionWorkshop(_WorkshopFixture):
            def run(self, name, args, *, vision=False):
                seen_vision.append(vision)
                idx = len(seen_vision)
                return tt.ToolOutput(f"capture {idx}", images=(("image/png", f"AAAA{idx}"),) if vision else ())

        ws = _VisionWorkshop(lambda *_: "")
        ep = DirectEndpoint(self.port, "demo-model-35b", context_window=32768)
        events = []
        turn = chat.Turn(
            ep, "sid_vis", "demo-model-35b", "low", 512,
            ws, [], "Look at the screen", lambda k, v: events.append((k, v)),
            supports_vision=True,
        )
        turn.run()
        self.assertEqual(seen_vision, [True] * 5)
        self.assertIn("done", [k for k, _ in events])
        final_msgs = self.posts[-1]["messages"]
        image_blocks = [
            b for m in final_msgs if isinstance(m.get("content"), list)
            for b in m["content"] if isinstance(b, dict) and b.get("type") == "image_url"
        ]
        # Bounded sliding window keeps the 4 most recent images (2..5) and prunes image 1.
        self.assertEqual(len(image_blocks), 4)
        urls = [b["image_url"]["url"] for b in image_blocks]
        self.assertEqual(urls, [f"data:image/png;base64,AAAA{i}" for i in (2, 3, 4, 5)])
        omitted = [
            b for m in final_msgs if isinstance(m.get("content"), list)
            for b in m["content"] if isinstance(b, dict) and "omitted" in str(b.get("text", ""))
        ]
        self.assertEqual(len(omitted), 1)

    def test_http_400_context_overflow_auto_compacts_and_recovers(self):
        err_payload = json.dumps({
            "error": {
                "message": "request (98595 tokens) exceeds the available context size (98304 tokens), try increasing it",
                "type": "exceed_context_size_error",
                "n_prompt_tokens": 98595,
                "n_ctx": 98304,
            }
        }).encode()
        self.replies.put((400, err_payload))
        self.replies.put(
            _sse_event({"content": "Recovered cleanly after emergency compaction."}, finish="stop",
                       usage={"prompt_tokens": 42000, "completion_tokens": 12})
            + b"data: [DONE]\n\n"
        )
        history = []
        for i in range(6):
            history.append({"role": "user", "content": f"Step {i}: " + ("A" * 4000)})
            history.append({"role": "assistant", "content": f"Result {i}: " + ("B" * 4000)})
        ep = DirectEndpoint(self.port, "demo-model-35b", context_window=None)
        events = []
        turn = chat.Turn(
            ep, "sid_overflow", "demo-model-35b", "high", 32768,
            None, history, "Continue from here", lambda k, v: events.append((k, v)),
        )
        # Even starting with compactor=None, the server's n_ctx=98304 error arms compaction and recovers.
        self.assertIsNone(turn.compactor)
        turn.run()
        self.assertIsNotNone(turn.compactor)
        self.assertEqual(turn.context_window, 98304)
        self.assertIn("compacted", [k for k, _ in events])
        self.assertIn("done", [k for k, _ in events])
        self.assertEqual(len(self.posts), 2)
        self.assertLess(len(self.posts[1]["messages"]), len(self.posts[0]["messages"]))

    def test_local_gpu_app_passes_context_capacity_to_turn_compactor(self):
        with tempfile.TemporaryDirectory() as td:
            base = Path(td)
            env = dict(HOME=str(base), LANG="C.UTF-8", TERM="xterm-256color", PATH="/usr/bin:/bin",
                       XDG_STATE_HOME=str(base / "state"))
            with (patch.dict(os.environ, env, clear=True),
                  patch.object(native, "HOME", base / "state/tesolo"),
                  patch.object(native.LiveSession, "start"),
                  patch.object(native, "later")):
                args = native.parser().parse_args(["--ephemeral", "--tools", "off"])
                app = native.App(args)
                self.addCleanup(app.controls.close)
                self.addCleanup(lambda: app.lens and app.lens.close())
                slot=dict(ctx=98304,locked_preset_config=dict(parent_comp=64000))
                with patch.object(native.runtime, "_slot", return_value=slot):
                    app.begin("hello local gpu")
                self.assertIsNotNone(app.turn)
                self.assertEqual(app.turn.context_window, 98304)
                self.assertIsNotNone(app.turn.compactor)
                self.assertEqual(app.turn.compactor.high_watermark,64000)
                self.assertIsNotNone(app.turn.tool_output_limit)


if __name__ == "__main__":
    unittest.main()

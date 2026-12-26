"""Live /monitor cycle, unstoppable Turn recovery, and UI integration tests.

Uses only fake clocks, held turns, and loopback mock HTTP servers.
"""
from __future__ import annotations

from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
import json
import queue
import threading
import unittest
from unittest.mock import patch

import tesolo_chat as chat
from tesolo_cycles import CYCLE_COMMANDS, CYCLE_HELP, Cycles, _parse
from tesolo_instance import DirectEndpoint
import tesolo_native as n
import test_tesolo_controls as controls
from test_tesolo_cycles import FakeClock


def _sse_event(delta, *, finish=None, usage=None):
    payload = {"choices": [{"index": 0, "delta": delta, "finish_reason": finish}]}
    if usage is not None:
        payload["usage"] = usage
    return f"data: {json.dumps(payload)}\n\n".encode("utf-8")


class _ToolFixture:
    def __init__(self, runner):
        self._runner = runner
        self.status = "Tools ready"
        self.closed = threading.Event()
        self.ready = threading.Event()
        self.ready.set()

    def model_functions(self):
        return [{
            "type": "function",
            "function": {
                "name": "check_status",
                "description": "Check a monitored target.",
                "parameters": {
                    "type": "object",
                    "properties": {"target": {"type": "string"}},
                    "required": ["target"],
                    "additionalProperties": False,
                },
            },
        }]

    def run(self, name, args):
        return self._runner(name, args)


class MonitorCyclesTests(unittest.TestCase):
    def setUp(self):
        self.clock = FakeClock()
        self.c = Cycles(None, "chat", "scope", clock=self.clock)

    def test_monitor_registered_and_help_works(self):
        self.assertIn("/monitor", CYCLE_COMMANDS)
        self.assertTrue(any(title == "Monitor" for title, _ in CYCLE_HELP))
        self.assertIn("stays alive continuously", self.c.command("/monitor help"))
        self.assertIn("No monitor set", self.c.command("/monitor"))
        self.assertIn("No monitor set", self.c.command("/monitor status"))

    def test_monitor_parse_preserves_user_prompt_verbatim(self):
        self.assertEqual(_parse("monitor", "watch GPU temps"), ("start", {}, "watch GPU temps"))
        # Leading numbers/durations/words must NEVER be eaten as turn/time limits!
        for prompt in (
            "5 workers on port 8080",
            "10m build log for regressions",
            "#3 queues in production",
            "status of port 8080",
            "stop button latency on checkout",
            "line one\n\nline two",
        ):
            self.assertEqual(_parse("monitor", prompt), ("start", {}, prompt))
        self.assertEqual(_parse("monitor", "-- stop"), ("start", {}, "stop"))
        self.assertEqual(_parse("monitor", "edit watch memory usage"), ("edit", {}, "watch memory usage"))
        self.assertEqual(_parse("monitor", "pause"), ("pause", {}, ""))
        self.assertEqual(_parse("monitor", "stop"), ("stop", {}, ""))
        self.assertEqual(_parse("monitor", "resume"), ("resume", {}, ""))
        self.assertEqual(_parse("monitor", "restart"), ("restart", {}, ""))
        for bad in ("--", "edit", "resume extra", "restart extra"):
            with self.assertRaises(ValueError):
                _parse("monitor", bad)

    def test_monitor_never_stops_on_done_empty_tags_length_partial_or_errors(self):
        self.c.command("/monitor watch training loss")
        self.assertTrue(self.c.has_active_monitor())

        # Normal replies, empty replies, and any completion/stop markers never stop monitor.
        for reply in (
            "Loss is 0.42",
            "",
            "   \n  ",
            "All done!\n<!-- MONITOR_DONE -->",
            "<!-- GOAL_ACHIEVED -->",
            "<!-- LOOP_STOP -->",
            "<!-- SCHEDULER_DONE -->",
            "<!-- HILLCLIMB_DONE -->",
            "<!-- MONITOR_BLOCKED: waiting -->",
            "<!-- MONITOR_CANCELLED -->",
        ):
            turn = self.c.poll("scope")
            self.assertIsNotNone(turn)
            self.assertEqual(turn.mode, "monitor")
            self.assertEqual(self.c.clean(reply), reply)
            self.c.finish(turn.id, "done", reply)
            self.assertTrue(self.c.has_active_monitor())

        # Length and partial restart immediately (zero backoff).
        for kind in ("length", "partial"):
            turn = self.c.poll("scope")
            self.assertIsNotNone(turn)
            note = self.c.finish(turn.id, kind, "cut off")
            self.assertIn("Continuing", note)
            self.assertTrue(self.c.has_active_monitor())
            self.assertIsNotNone(self.c.poll("scope"))
            # Finish that polled turn cleanly so next check starts fresh
            self.c.finish(self.c._turn.id, "done", "recovered")

        # Repeated errors back off 1s, 2s, 4s, 8s, 16s, 30s, 30s and NEVER pause!
        expected_backoffs = [1, 2, 4, 8, 16, 30, 30]
        for idx, secs in enumerate(expected_backoffs, 1):
            turn = self.c.poll("scope")
            self.assertIsNotNone(turn)
            note = self.c.finish(turn.id, "error", "")
            self.assertIn(f"#{idx}", note)
            self.assertTrue(self.c.has_active_monitor())
            self.clock.advance(secs - 0.1)
            self.assertIsNone(self.c.poll("scope"))
            self.clock.advance(0.1)

        # Once a turn succeeds, error streak resets back to 0 (immediate restart).
        turn = self.c.poll("scope")
        self.assertIsNotNone(turn)
        self.assertIn("temporary error", turn.prompt)
        self.c.finish(turn.id, "done", "healthy again")
        next_turn = self.c.poll("scope")
        self.assertIsNotNone(next_turn)
        self.assertNotIn("temporary error", next_turn.prompt)

    def test_monitor_ignores_interrupted_tool_locks_and_supports_edit_pause_stop(self):
        self.c.command("/monitor watch disk space")
        t1 = self.c.poll("scope")
        self.c.mark_actions(t1)
        self.c.finish(t1.id, "error", "blip")
        self.clock.advance(1)
        t2 = self.c.poll("scope")
        self.assertIsNotNone(t2)
        self.assertFalse(t2.retry)
        self.c.command("/monitor edit watch disk and cpu")
        self.assertFalse(self.c.owns(t2.id))
        t3 = self.c.poll("scope")
        self.assertIsNotNone(t3)
        self.assertTrue(t3.prompt.endswith("watch disk and cpu"))

        self.c.command("/monitor pause")
        self.assertFalse(self.c.has_active_monitor())
        self.assertIsNone(self.c.poll("scope"))

        self.c.command("/monitor resume")
        self.assertTrue(self.c.has_active_monitor())
        self.assertIsNotNone(self.c.poll("scope"))

        self.c.command("/monitor stop")
        self.assertFalse(self.c.has_active_monitor())
        self.assertIsNone(self.c.poll("scope"))
        self.assertIn("No monitor set", self.c.command("/monitor"))

    def test_monitor_ready_runs_independently_of_normal_ready(self):
        self.c.command("/monitor watch logs")
        # Normal ready=False, monitor_ready=True -> monitor STILL runs!
        self.assertIsNotNone(self.c.poll("scope", ready=False, monitor_ready=True))
        self.c.finish(self.c._turn.id, "done", "ok")
        # When monitor_ready=False (e.g. user queue waiting), monitor yields.
        self.assertIsNone(self.c.poll("scope", ready=False, monitor_ready=False))

    def test_pause_include_monitor_flag_and_partner_exclusivity(self):
        self.c.command("/goal finish refactor")
        self.c.command("/monitor watch server")
        self.assertIn("paused", self.c.command("/goal"))
        self.assertTrue(self.c.has_active_monitor())
        # Non-monitor automatic pause leaves monitor alive.
        self.c.pause("Non-monitor turn failed.", include_monitor=False)
        self.assertTrue(self.c.has_active_monitor())
        # Explicit pause stops monitor.
        self.c.pause("Paused by user.", include_monitor=True)
        self.assertFalse(self.c.has_active_monitor())


class MonitorAppIntegrationTests(unittest.TestCase):
    launch = controls.NativeCommandTests.launch
    complete = controls.NativeCommandTests.complete

    def setUp(self):
        controls.NativeCommandTests.setUp(self)
        self.heartbeats = []
        self.enterContext(patch.object(
            n, "later",
            side_effect=lambda f, *args, **kw: (
                self.heartbeats.append((args, kw)) if f is n.report_client_activity
                else self.sends.append(f)
            ),
        ))

    def test_monitor_restarts_immediately_and_survives_all_failure_kinds(self):
        a = self.app
        a.command("/monitor watch build queue")
        a.drain()
        self.assertIsNotNone(a.turn)
        self.assertTrue(a.turn.monitor_mode)
        self.assertIn("LIVE MONITOR", a.activity(120, n.Snapshot({})).text)

        # Turn 1 completes -> turn 2 starts immediately in the same drain()!
        self.complete("Build queue healthy")
        self.assertIsNotNone(a.turn)
        self.assertEqual(len(self.sends), 2)
        self.assertEqual(len(a.book.messages), 2)

        # Turn 2 returns empty answer -> does NOT pause and does NOT append blank row to book!
        self.complete("")
        self.assertIsNotNone(a.turn)
        self.assertEqual(len(self.sends), 3)
        self.assertEqual(len(a.book.messages), 2)

        # Turn 3 hits reply limit -> immediately starts turn 4!
        self.complete("Partial text", "length")
        self.assertIsNotNone(a.turn)
        self.assertEqual(len(self.sends), 4)

        # Turn 4 hits error -> schedules 1s backoff and auto-restarts!
        self.complete("err", "error")
        self.assertIsNone(a.turn)
        self.assertIn("live", a.controls.cycles.summary())
        self.clock += 1
        a.drain()
        self.assertIsNotNone(a.turn)
        self.assertEqual(len(self.sends), 5)

        # Typing a draft in the composer does NOT stall live monitor between turns!
        a.text = "draft note while watching"
        self.complete("Still healthy")
        self.assertIsNotNone(a.turn)
        self.assertEqual(len(self.sends), 6)

        # Explicit /monitor stop immediately cancels the running turn and stops the monitor.
        a.command("/monitor stop")
        self.assertIsNone(a.turn)
        self.assertFalse(a.controls.monitor_active())
        self.clock += 600
        a.drain()
        self.assertIsNone(a.turn)

    def test_monitor_bypasses_turn_timeout_and_allows_live_steering_and_queueing(self):
        a = self.app
        a.timeout = 10
        a.allocation = "held"
        self.enterContext(patch.object(n, "verify_gpu", return_value="held"))
        a.command("/monitor watch gpu")
        a.drain()
        first = a.turn
        self.assertIsNotNone(first)

        # Exceeding /timeout must NOT kill a live monitor turn.
        a.start -= 600
        a.drain()
        self.assertIs(a.turn, first)
        # Live monitor keeps the local GPU heartbeat active while bound.
        self.assertTrue(any(args[1] is True for args, _ in self.heartbeats))

        # Live steering (Alt+Q steer mode) interrupts monitor for the user message,
        # and once steered reply finishes, monitor seamlessly continues!
        a.enter_busy_mode = "steer"
        a.command("also check fan speed")
        self.assertIsNot(a.turn, first)
        self.assertEqual(a.active_prompt, "also check fan speed")
        self.assertTrue(a.controls.monitor_active())
        self.complete("Fan speed is 45%.")
        # Monitor immediately resumed!
        self.assertIsNotNone(a.turn)
        self.assertEqual(a.controls.active.mode, "monitor")

        # Queued message while monitor errors still delivers the user message first,
        # and then monitor resumes cleanly!
        a.enter_busy_mode = "queue"
        a.command("check memory too")
        self.assertEqual(a.waiting, ["check memory too"])
        self.complete("transient err", "error")
        self.assertIsNotNone(a.turn)
        self.assertEqual(a.active_prompt, "check memory too")
        self.clock += 2
        self.complete("Memory is 30%.")
        self.assertIsNotNone(a.turn)
        self.assertEqual(a.controls.active.mode, "monitor")
        # Stopping monitor clears the local GPU heartbeat cleanly.
        a.command("/monitor stop")
        a.drain()
        self.assertTrue(any(args[1] is False for args, _ in self.heartbeats))

    def test_monitor_menu_help_provider_and_explicit_stop(self):
        a = self.app
        a.text = "/"
        self.assertIn("/monitor", [v.strip() for v in a.menu_items()])
        a.text = "/monitor "
        sub = a.menu_items()
        for opt in ("/monitor status", "/monitor pause", "/monitor resume", "/monitor stop", "/monitor edit "):
            self.assertIn(opt, sub)
        a.text = ""
        a.command("/help monitor")
        self.assertIn("/monitor", str(a.transcript))

        # /stop pauses monitor cleanly.
        a.command("/monitor watch alerts")
        a.drain()
        self.assertIsNotNone(a.turn)
        a.command("/stop")
        self.assertIsNone(a.turn)
        self.assertFalse(a.controls.monitor_active())
        self.assertIn("paused", a.controls.cycles.summary())

        # CLI provider monitor auto-recovers on error and keeps its thread ID!
        provider = n.Provider("codex", "Codex", "codex", "/unused/codex", self.projects)
        with patch.object(n.Provider, "from_args", return_value=provider):
            papp = self.launch("--provider", "codex")
        papp.command("/monitor watch ci")
        papp.drain()
        self.assertIsNotNone(papp.turn)
        papp.turn.thread = "thread-live-1"
        papp.events.put((papp.token, "error", "temporary disconnect"))
        papp.drain()
        self.assertEqual(papp.book.provider["thread"], "thread-live-1")
        self.assertTrue(papp.controls.monitor_active())
        self.clock += 2
        papp.drain()
        self.assertIsNotNone(papp.turn)
        self.assertEqual(papp.turn.thread, "thread-live-1")

    def test_monitor_bounds_transcript_and_history_for_long_runs(self):
        a = self.app
        for i in range(60):
            a.book.append(f"u{i}", f"a{i}")
        a.transcript = [("TESolo", f"msg {i}") for i in range(2500)]
        a.command("/monitor watch long job")
        a.drain()
        self.assertLessEqual(len(a.transcript), 1005)
        self.assertLessEqual(len(a.turn.messages), 85)


class MonitorTurnLoopbackTests(unittest.TestCase):
    def setUp(self):
        self.replies = queue.Queue()
        self.posts = []
        replies = self.replies
        posts = self.posts

        class Handler(BaseHTTPRequestHandler):
            def do_GET(self):
                if self.path == "/v1/models":
                    body = json.dumps({"data": [{"id": "demo-model"}]}).encode()
                    self.send_response(200)
                    self.send_header("Content-Type", "application/json")
                    self.send_header("Content-Length", str(len(body)))
                    self.end_headers()
                    self.wfile.write(body)
                else:
                    self.send_response(404)
                    self.end_headers()

            def do_POST(self):
                length = int(self.headers.get("Content-Length", "0"))
                if self.path == "/v1/auth/session":
                    self.rfile.read(length)
                    self.send_error(404)
                    return
                posts.append(json.loads(self.rfile.read(length)))
                item = replies.get()
                if isinstance(item, tuple):
                    status, body = item
                    self.send_response(status)
                    self.send_header("Content-Type", "application/json")
                    self.send_header("Content-Length", str(len(body)))
                    self.end_headers()
                    self.wfile.write(body)
                    return
                self.send_response(200)
                self.send_header("Content-Type", "text/event-stream")
                self.end_headers()
                self.wfile.write(item)
                self.wfile.flush()

            def log_message(self, fmt, *args):
                pass

        self.server = ThreadingHTTPServer(("127.0.0.1", 0), Handler)
        self.port = self.server.server_address[1]
        self.thread = threading.Thread(target=self.server.serve_forever, daemon=True)
        self.thread.start()

    def tearDown(self):
        self.server.shutdown()
        self.server.server_close()

    def _run_monitor_turn(self, workspace=None, **kw):
        events = []
        ep = DirectEndpoint(self.port, "demo-model")
        turn = chat.Turn(
            ep, "mon-sid", "demo-model", "low", 512, workspace, [],
            "Monitor turn 1\nLive monitor\n\nwatch server",
            lambda k, v: events.append((k, v)),
            monitor_mode=True, **kw,
        )
        turn._wait_retry = lambda _delay: False
        turn.run()
        return turn, events

    def test_length_limit_never_stops_monitor_turn_even_with_visible_text_or_partial_tools(self):
        # Hop 1: hits length with visible text
        self.replies.put(
            _sse_event({"content": "Chunk 1: server up. "}, finish="length",
                       usage={"prompt_tokens": 200, "completion_tokens": 512})
            + b"data: [DONE]\n\n"
        )
        # Hop 2: hits length mid-tool-call with truncated JSON args
        self.replies.put(
            _sse_event({"tool_calls": [{"index": 0, "id": "cut_1", "type": "function",
                                        "function": {"name": "check_status", "arguments": '{"target": "web'}}]},
                       finish="length",
                       usage={"prompt_tokens": 260, "completion_tokens": 512})
            + b"data: [DONE]\n\n"
        )
        # Hop 3: valid tool call executes
        self.replies.put(
            _sse_event({"tool_calls": [{"index": 0, "id": "ok_1", "type": "function",
                                        "function": {"name": "check_status", "arguments": '{"target": "web"}'}}]},
                       finish="tool_calls",
                       usage={"prompt_tokens": 300, "completion_tokens": 30})
            + b"data: [DONE]\n\n"
        )
        # Hop 4: final summary for this turn
        self.replies.put(
            _sse_event({"content": "Chunk 2: web healthy."}, finish="stop",
                       usage={"prompt_tokens": 340, "completion_tokens": 20})
            + b"data: [DONE]\n\n"
        )
        ran = []
        ws = _ToolFixture(lambda name, args: (ran.append((name, args)), "HTTP 200")[1])
        _, events = self._run_monitor_turn(workspace=ws)

        kinds = [k for k, _ in events]
        self.assertNotIn("length", kinds)
        self.assertIn("done", kinds)
        self.assertEqual(kinds.count("monitor_continue"), 2)
        self.assertEqual(ran, [("check_status", {"target": "web"})])
        # Truncated tool call must NOT have been replayed into subsequent messages!
        for post in self.posts[2:]:
            for m in post["messages"]:
                for tc in m.get("tool_calls") or ():
                    self.assertNotEqual(tc.get("id"), "cut_1")

    def test_repeated_tool_errors_and_tool_exceptions_never_disable_tools_in_monitor_mode(self):
        # 5 consecutive bad tool batches (exceeds normal max_tool_corrections=3!)
        for i in range(5):
            self.replies.put(
                _sse_event({"tool_calls": [{"index": 0, "id": f"bad_{i}", "type": "function",
                                            "function": {"name": "check_status", "arguments": "{broken"}}]},
                           finish="tool_calls",
                           usage={"prompt_tokens": 200, "completion_tokens": 12})
                + b"data: [DONE]\n\n"
            )
        # Hop 6: valid call whose tool raises an unexpected RuntimeError -> caught!
        self.replies.put(
            _sse_event({"tool_calls": [{"index": 0, "id": "crash_1", "type": "function",
                                        "function": {"name": "check_status", "arguments": '{"target":"db"}'}}]},
                       finish="tool_calls",
                       usage={"prompt_tokens": 250, "completion_tokens": 15})
            + b"data: [DONE]\n\n"
        )
        # Hop 7: model reports tool failure and finishes turn cleanly
        self.replies.put(
            _sse_event({"content": "DB check raised error; will keep watching."}, finish="stop",
                       usage={"prompt_tokens": 300, "completion_tokens": 15})
            + b"data: [DONE]\n\n"
        )

        def crashing_tool(name, args):
            raise RuntimeError("socket reset")

        ws = _ToolFixture(crashing_tool)
        _, events = self._run_monitor_turn(workspace=ws)
        kinds = [k for k, _ in events]
        self.assertIn("done", kinds)
        self.assertNotIn("error", kinds)
        # Every single POST kept tools enabled (never force_no_tools)!
        self.assertTrue(all("tools" in post for post in self.posts))
        tool_msgs = [m["content"] for m in self.posts[-1]["messages"] if m.get("role") == "tool"]
        self.assertTrue(any("socket reset" in c for c in tool_msgs))

    def test_empty_replies_and_unknown_limit_context_overflow_recover_in_monitor_mode(self):
        # 1st hop: 400 context overflow WITHOUT server_limit numbers -> fallback compactor recovers!
        self.replies.put((400, json.dumps({"error": {"message": "prompt is too long: context length exceeded"}}).encode()))
        # 2nd hop: empty reply -> nudges in-turn
        self.replies.put(_sse_event({"content": ""}, finish="stop", usage={"prompt_tokens": 150, "completion_tokens": 5}) + b"data: [DONE]\n\n")
        # 3rd hop: another empty reply -> nudges in-turn
        self.replies.put(_sse_event({"content": ""}, finish="stop", usage={"prompt_tokens": 170, "completion_tokens": 5}) + b"data: [DONE]\n\n")
        # 4th hop: 3rd empty reply -> finishes cleanly with "done" instead of raising error!
        self.replies.put(_sse_event({"content": ""}, finish="stop", usage={"prompt_tokens": 190, "completion_tokens": 5}) + b"data: [DONE]\n\n")

        history = []
        for i in range(6):
            history.append(dict(role="user", content=f"turn {i} " + ("x" * 1000)))
            history.append(dict(role="assistant", content=f"reply {i} " + ("y" * 1000)))
        events = []
        ep = DirectEndpoint(self.port, "demo-model")
        turn = chat.Turn(
            ep, "mon-sid", "demo-model", "low", 512, None, history,
            "Monitor turn 7\nLive monitor\n\nwatch server",
            lambda k, v: events.append((k, v)),
            monitor_mode=True,
        )
        turn._wait_retry = lambda _delay: False
        turn.run()
        kinds = [k for k, _ in events]
        self.assertIn("compacted", kinds)
        self.assertIn("done", kinds)
        self.assertNotIn("error", kinds)

    def test_unreachable_transient_error_does_not_latch_gpu_error_in_monitor_mode(self):
        with patch.object(chat.runtime, "allocation_key", return_value=("alloc", "s", "id", 1, "desktop")), \
             patch.object(chat.runtime, "outcome"):
            turn = chat.Turn(18100, "mon-sid", "demo", "low", 512, None, [], "watch", lambda k, v: None, monitor_mode=True)
        turn._wait_retry = lambda _delay: False
        turn.stream = lambda hop=0, *, allow_tools=True: (_ for _ in ()).throw(ConnectionError("tunnel blip"))
        turn.check_gpu = lambda: None
        turn.run()
        self.assertEqual(turn.gpu_error, "")

    def test_end_to_end_live_monitor_continuous_loop_across_turns_and_failures(self):
        # Prove real App + real threaded Turn + loopback HTTP stays alive across:
        # Turn 1: hits token limit -> continues in-turn -> finishes Turn 1
        # Turn 2: immediately starts -> hits HTTP 503 error -> auto-retries after backoff
        # Turn 3: recovers -> finishes Turn 3 -> immediately starts Turn 4 -> user runs /monitor stop!
        import tempfile
        import time
        from pathlib import Path

        # Turn 1 hop 1 (length after reasoning + visible text) + hop 2 (done)
        self.replies.put(
            _sse_event({"reasoning_content": "Checking service status."})
            + _sse_event({"content": "T1 part A. "}, finish="length",
                         usage={"prompt_tokens": 100, "completion_tokens": 512})
            + b"data: [DONE]\n\n"
        )
        self.replies.put(_sse_event({"content": "T1 part B."}, finish="stop",
                                    usage={"prompt_tokens": 140, "completion_tokens": 20}) + b"data: [DONE]\n\n")
        # Turn 2: server returns 503
        self.replies.put((503, json.dumps({"error": {"message": "temporarily unavailable"}}).encode()))
        # Turn 3: recovers cleanly
        self.replies.put(_sse_event({"content": "T3 recovered."}, finish="stop",
                                    usage={"prompt_tokens": 180, "completion_tokens": 15}) + b"data: [DONE]\n\n")
        # Turn 4+: keep answering if polled before /monitor stop
        for i in range(4, 8):
            self.replies.put(_sse_event({"content": f"T{i} ok."}, finish="stop",
                                        usage={"prompt_tokens": 200, "completion_tokens": 10}) + b"data: [DONE]\n\n")

        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            ws = root / "work"
            ws.mkdir()
            with patch.object(n, "HOME", root / "chat"), \
                 patch.object(n.LiveSession, "start"):
                args = n.parser().parse_args([
                    "--direct", f"http://127.0.0.1:{self.port}/v1",
                    "--model", "demo-model",
                    "--workspace", str(ws),
                    "--tools", "off",
                    "--ephemeral",
                ])
                app = n.App(args)
                try:
                    app.command("/monitor watch live service")
                    deadline = time.monotonic() + 8.0
                    while time.monotonic() < deadline:
                        app.drain()
                        if any("T3 recovered." in body for _, body in app.transcript):
                            break
                        time.sleep(0.02)
                    self.assertTrue(any("T1 part A." in body for _, body in app.transcript))
                    self.assertTrue(any("T1 part B." in body for _, body in app.transcript))
                    self.assertTrue(any("T3 recovered." in body for _, body in app.transcript))
                    self.assertTrue(app.controls.monitor_active())
                    app.command("/monitor stop")
                    app.drain()
                    self.assertFalse(app.controls.monitor_active())
                    self.assertIsNone(app.turn)
                finally:
                    if app.turn:
                        app.turn.stop()
                    app.controls.close()
                    app.close_tools(True)


if __name__ == "__main__":
    unittest.main()

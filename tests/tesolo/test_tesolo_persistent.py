"""Persistent-mode tests: durable turns, tool receipt cache, resume context,
and opt-in flag.

Run: python3 -m unittest test_tesolo_persistent -v
Uses the same held-turn harness as test_tesolo_controls (no network, no GPU).
"""
import os
import sqlite3
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

import test_tesolo_controls as controls
import tesolo_native as n
from tesolo_persistent import PersistentStore, PersistentTurnBridge, cache_key


class StoreTests(unittest.TestCase):
    def setUp(self):
        self.root = Path(self.enterContext(tempfile.TemporaryDirectory()))
        self.store = PersistentStore(self.root, session="aaaa", strict=True)

    def test_turns_survive_reopen(self):
        """Req 1: chat history survives harness restarts (new store instance)."""
        self.store.record_turn("first question", "first answer", book="book1")
        self.store.record_turn("second question", "second answer", book="book1")
        self.store.close()
        again = PersistentStore(self.root, session="aaaa", strict=True)
        turns = again.turns()
        self.assertEqual([t["user"] for t in turns], ["first question", "second question"])
        self.assertEqual([t["answer"] for t in turns], ["first answer", "second answer"])

    def test_tool_cache_by_content_hash(self):
        """Req 2: tool results cached by content hash; resume does not re-execute."""
        self.store.stage_tool("write_file", {"path": "/tmp/x", "body": "hi"}, "written")
        self.assertEqual(self.store.flush_tools(), 1)
        # Same name+args (different dict order) -> same key -> receipt reused.
        hit = self.store.lookup_tool("write_file", {"body": "hi", "path": "/tmp/x"})
        self.assertEqual(hit, "written")
        # Different args -> miss.
        self.assertIsNone(self.store.lookup_tool("write_file", {"path": "/tmp/x", "body": "bye"}))
        self.assertEqual(cache_key("write_file", {"a": 1}), cache_key("write_file", {"a": 1}))

    def test_cache_survives_restart(self):
        self.store.stage_tool("computer_exec", {"argv": ["rm", "/tmp/y"]}, "removed")
        self.store.flush_tools()
        self.store.close()
        again = PersistentStore(self.root, session="aaaa", strict=True)
        self.assertEqual(again.lookup_tool("computer_exec", {"argv": ["rm", "/tmp/y"]}), "removed")

    def test_resume_context_orders_turns(self):
        """Req 3: context carried across turns/restarts."""
        self.store.record_turn("q1", "a1")
        self.store.record_turn("q2", "a2")
        rows = self.store.resume_context()
        self.assertEqual(rows, [
            dict(role="user", content="q1"), dict(role="assistant", content="a1"),
            dict(role="user", content="q2"), dict(role="assistant", content="a2")])

    def test_last_session_tracking(self):
        self.store.record_turn("q", "a", book="bookX")
        self.assertEqual(self.store.last_session(), ("aaaa", "bookX"))

    def test_corrupt_db_degrades_to_noop(self):
        """A broken store must never crash the UI loop."""
        bad = PersistentStore(self.root, strict=False)
        # Point root at a regular file: mkdir/connect must fail, not raise.
        blocker = self.root / "blocked"
        blocker.write_text("not a directory")
        bad.root = blocker
        self.assertFalse(bad.record_turn("q", "a"))
        self.assertEqual(bad.turns(), [])
        self.assertTrue(bad.last_error)

    def test_bridge_skips_readers_and_counts_reuse(self):
        bridge = PersistentTurnBridge(self.store, readers={"read_file"})
        self.assertIsNone(bridge.cached_output("read_file", {"path": "/x"}))
        bridge.remember("read_file", {"path": "/x"}, "contents")
        self.assertEqual(self.store.flush_tools(), 0)  # readers never cached
        bridge.remember("write_file", {"path": "/y"}, "ok")
        self.assertEqual(self.store.flush_tools(), 1)
        self.assertEqual(bridge.cached_output("write_file", {"path": "/y"}), "ok")
        self.assertEqual(bridge.reused, 1)


class AppIntegrationTests(unittest.TestCase):
    """Full App harness: --persistent flag wiring, record on done, steer receipt fix."""
    setUp = controls.NativeCommandTests.setUp
    launch = controls.NativeCommandTests.launch
    complete = controls.NativeCommandTests.complete

    def persistent_app(self):
        root = Path(self.enterContext(tempfile.TemporaryDirectory()))
        a = self.launch("--persistent")
        self.app = a  # launch() returns a fresh App; harness helpers drive self.app
        store = PersistentStore(root, session="test-session", strict=True)
        a.persistent = store
        return a, store

    def test_flag_defaults_off(self):
        """Req 4: opt-in only; default behavior unchanged."""
        a = self.launch()
        self.assertFalse(getattr(a, "persistent", False))
        a.command("hello")
        self.complete("hi there")
        # No store was created; nothing written anywhere new.
        self.assertFalse(getattr(a, "persistent", False))

    def test_persistent_flag_creates_store_and_records_turn(self):
        a, store = self.persistent_app()
        self.assertIsNot(a.persistent, False)
        a.command("remember this")
        self.complete("noted")
        turns = store.turns()
        self.assertEqual(len(turns), 1)
        self.assertEqual(turns[0]["user"], "remember this")
        self.assertEqual(turns[0]["answer"], "noted")

    def test_resume_rebuilds_context_from_store(self):
        a, store = self.persistent_app()
        a.command("first")
        self.complete("answer one")
        # Simulate harness restart: fresh app, same store.
        a.command("/clear")
        b, _ = self.persistent_app()
        b.persistent = store
        rows = store.resume_context()
        self.assertEqual(rows[0], dict(role="user", content="first"))
        self.assertEqual(rows[1], dict(role="assistant", content="answer one"))
        # Rehydrated context feeds the next request.
        b.command("continue")
        history = [m for m in b.turn.messages if m["role"] in ("user", "assistant")]
        self.assertIn(dict(role="user", content="first"), history)

    def test_steer_preserves_completed_tool_receipt(self):
        """steer() keeps the interrupted turn's receipt."""
        a, store = self.persistent_app()
        a.allocation = "held-slot"
        self.enterContext(patch.object(n, "verify_gpu", return_value="held-slot"))
        a.command("first task")
        self.complete("First answer.")
        a.command("second task")
        turn = a.turn
        turn.messages.append(dict(role="assistant", content="", tool_calls=[
            {"id": "t1", "function": {"name": "read_file", "arguments": "{}"}}]))
        turn.messages.append(dict(role="tool", tool_call_id="t1", name="read_file",
                                  content="file contents here"))
        from tesolo_chat import CompletedTools
        progress = CompletedTools(turn)
        progress.rows = list(turn.messages[2:])
        progress.steps = 1
        progress.outputs["k"] = "file contents here"
        turn.progress = progress
        a.answer = ""
        a.enter_busy_mode = "steer"
        for char in "urgent steer":
            a.key(char)
        a.key("ENTER")
        self.assertIsNotNone(a.retry_tools)
        self.assertEqual(a.retry_tools.outputs, {"k": "file contents here"})
        self.assertTrue(any(m.get("role") == "tool" and m["content"] == "file contents here"
                            for m in a.turn.messages))


import json as _json
import queue as _queue
import threading as _threading
import time as _time
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from types import SimpleNamespace

import tesolo_chat as chat
from tesolo_instance import DirectEndpoint


def _sse(delta, finish=None, usage=None):
    payload = {"choices": [{"delta": delta, "finish_reason": finish}]}
    if usage is not None:
        payload["usage"] = usage
    return b"data: " + _json.dumps(payload).encode() + b"\n\n"


class _FakeWorkspace:
    """Minimal catalog-backed workspace: clean is a writer, read_sensors a reader."""

    def __init__(self, handler):
        self._handler = handler
        self.catalog = SimpleNamespace(rows={
            "clean": {"name": "clean", "inputSchema": {}, "annotations": {"readOnlyHint": False}},
            "read_sensors": {"name": "read_sensors", "inputSchema": {}, "annotations": {"readOnlyHint": True}},
        })

    def model_functions(self):
        return []

    def run(self, name, args):
        return self._handler(name, args)


class ToolCacheWiringTests(unittest.TestCase):
    """End-to-end: Turn.run() writes receipts, replays across restarts, skips readers."""

    def setUp(self):
        self.replies = _queue.Queue()
        self.posts = []
        state = self

        class Handler(BaseHTTPRequestHandler):
            def log_message(self, *_):
                pass

            def do_GET(self):
                # DirectEndpoint verifies the model id via /v1/models once.
                raw = _json.dumps({"data": [{"id": "demo-model-35b"}]}).encode()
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
                state.posts.append(_json.loads(raw))
                item = state.replies.get(timeout=5)
                self.send_response(200)
                self.send_header("Content-Type", "text/event-stream")
                self.send_header("Content-Length", str(len(item)))
                self.end_headers()
                self.wfile.write(item)

        self.server = ThreadingHTTPServer(("127.0.0.1", 0), Handler)
        self.addCleanup(self.server.server_close)
        self.addCleanup(self.server.shutdown)
        _threading.Thread(target=self.server.serve_forever, args=(0.01,), daemon=True).start()
        self.root = Path(self.enterContext(tempfile.TemporaryDirectory()))
        self.executed = []

    def _run_turn(self, store, prompt="do the work", tool_calls=None):
        """Drive one real Turn.run() against the local SSE endpoint."""
        for calls in (tool_calls or []):
            self.replies.put(_sse({"tool_calls": calls}, finish="tool_calls") + b"data: [DONE]\n\n")
        self.replies.put(_sse({"content": "finished."}, finish="stop") + b"data: [DONE]\n\n")
        events = []
        turn = chat.Turn(
            DirectEndpoint(self.server.server_port, "demo-model-35b"),
            "sid_persist", "demo-model-35b", "high", 1024,
            _FakeWorkspace(lambda name, args: (self.executed.append((name, args)), f"done:{name}")[1]),
            [], prompt, lambda k, v: events.append((k, v)),
            persistent_store=store,
        )
        turn.run()
        return turn, events

    def test_turn_run_writes_receipts_and_skips_readers(self):
        """Live Turn.run() stages side-effecting results; readers are never cached."""
        store = PersistentStore(self.root, session="wiring-1", strict=True)
        _, events = self._run_turn(store, tool_calls=[[
            {"index": 0, "id": "c1", "type": "function",
             "function": {"name": "clean", "arguments": '{"target":"deck","method":"solvent"}'}},
            {"index": 1, "id": "c2", "type": "function",
             "function": {"name": "read_sensors", "arguments": '{"robot":"r01"}'}},
        ]])
        self.assertIn("done", [k for k, _ in events])
        self.assertEqual([n for n, _ in self.executed], ["clean", "read_sensors"])
        # The writer's receipt is durable; the reader's is not.
        self.assertEqual(store.lookup_tool("clean", {"target": "deck", "method": "solvent"}), "done:clean")
        self.assertIsNone(store.lookup_tool("read_sensors", {"robot": "r01"}))
        self.assertEqual(store.cached_tool_count(), 1)

    def test_receipt_replays_across_process_restart(self):
        """Restart simulation: a fresh store instance + fresh Turn never re-executes."""
        store = PersistentStore(self.root, session="wiring-2", strict=True)
        calls = [{"index": 0, "id": "c1", "type": "function",
                  "function": {"name": "clean", "arguments": '{"target":"deck","method":"solvent"}'}}]
        _, _ = self._run_turn(store, prompt="first process", tool_calls=[calls])
        self.assertEqual([n for n, _ in self.executed], ["clean"])
        # Simulate harness restart: close the db, reopen from disk, new Turn object.
        store.close()
        restarted = PersistentStore(self.root, session="wiring-2", strict=True)
        self.executed.clear()  # fresh process: no side effects may run at all
        turn, events = self._run_turn(restarted, prompt="second process", tool_calls=[calls])
        # The side effect did NOT run again; the receipt was replayed into the loop.
        self.assertEqual(self.executed, [])
        labels = [v[0] for k, v in events if k == "tool"]
        self.assertIn("Cached clean", labels)
        tool_rows = [m for m in turn.messages if m.get("role") == "tool"]
        self.assertEqual(tool_rows[0]["content"], "done:clean")
        self.assertIn("done", [k for k, _ in events])

    def test_readers_always_execute_fresh_even_when_cached(self):
        """A reader call is never served from the cache, even after a restart."""
        store = PersistentStore(self.root, session="wiring-3", strict=True)
        # Pre-seed a stale reader receipt directly; wiring must ignore it.
        store.stage_tool("read_sensors", {"robot": "r01"}, "STALE")
        store.flush_tools()
        calls = [{"index": 0, "id": "c1", "type": "function",
                  "function": {"name": "read_sensors", "arguments": '{"robot":"r01"}'}}]
        self._run_turn(store, tool_calls=[calls])
        self.assertEqual([n for n, _ in self.executed], ["read_sensors"])
        # Readers are never re-staged: the stale row is untouched, count stays 1.
        self.assertEqual(store.lookup_tool("read_sensors", {"robot": "r01"}), "STALE")
        self.assertEqual(store.cached_tool_count(), 1)

    def test_failed_tools_are_not_cached(self):
        """A failed tool result must not become a durable receipt."""
        import tesolo_tools as tt
        store = PersistentStore(self.root, session="wiring-4", strict=True)

        class FailingWorkspace(_FakeWorkspace):
            def run(self, name, args):
                self._handler(name, args)
                return tt.ToolOutput("nope", failed=True)

        calls = [{"index": 0, "id": "c1", "type": "function",
                  "function": {"name": "clean", "arguments": '{"target":"deck","method":"solvent"}'}}]
        # Drive the turn with a workspace whose tool fails.
        for _ in (calls,):
            self.replies.put(_sse({"tool_calls": calls}, finish="tool_calls") + b"data: [DONE]\n\n")
        self.replies.put(_sse({"content": "finished."}, finish="stop") + b"data: [DONE]\n\n")
        events = []
        turn = chat.Turn(
            DirectEndpoint(self.server.server_port, "demo-model-35b"),
            "sid_persist", "demo-model-35b", "high", 1024,
            FailingWorkspace(lambda name, args: self.executed.append((name, args))),
            [], "do the work", lambda k, v: events.append((k, v)),
            persistent_store=store,
        )
        turn.run()
        self.assertIn("done", [k for k, _ in events])
        self.assertEqual(len(self.executed), 1)
        self.assertIsNone(store.lookup_tool("clean", {"target": "deck", "method": "solvent"}))
        self.assertEqual(store.cached_tool_count(), 0)

    def test_no_store_means_untouched_behavior(self):
        """Default (persistent_store=None): no cache reads or writes, loop unchanged."""
        _, events = self._run_turn(None, tool_calls=[[
            {"index": 0, "id": "c1", "type": "function",
             "function": {"name": "clean", "arguments": '{"target":"deck","method":"solvent"}'}},
        ]])
        self.assertIn("done", [k for k, _ in events])
        self.assertEqual([n for n, _ in self.executed], ["clean"])
        labels = [v[0] for k, v in events if k == "tool"]
        self.assertNotIn("Cached clean", labels)


if __name__ == "__main__":
    unittest.main()
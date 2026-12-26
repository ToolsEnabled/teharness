"""Synthetic tool receipts and search metadata. No invocation or provider connection."""
import threading
from types import SimpleNamespace
import unittest
from unittest.mock import Mock, patch

import tesolo_native as native
import test_tesolo_controls as controls


class RetryActions(unittest.TestCase):
    launch = controls.NativeCommandTests.launch
    complete = controls.NativeCommandTests.complete

    def setUp(self):
        controls.NativeCommandTests.setUp(self)
        self.invoke = Mock(side_effect=AssertionError("No tools should run here"))
        self.enterContext(patch.object(native.toolsets, "ToolBox", side_effect=self.box))
        self.app.tool_mode = "full"

    def box(self, *args, **kwargs):
        rows = [dict(name=key, description="Example description",
                     inputSchema={"type": "object", "properties": {"file": {"type": "string"}}})
                for key in ("python_import_origins", "python_import_usage", "markdown_tables")]
        ready = threading.Event()
        ready.set()
        catalog = native.toolsets.Catalog(rows, {r["name"]: (None, r["name"]) for r in rows})
        return SimpleNamespace(ready=ready, closed=threading.Event(), close=lambda: None,
                               status="Ready", catalog=catalog, loading=False, call=self.invoke, prepare=lambda: None)

    def action(self, *, receipt=True, kind="error"):
        app = self.app
        app.command("original prompt")
        row = dict(role="assistant", content="", tool_calls=[{"id": "synthetic-action"}])
        app.turn.messages.append(row)
        if receipt:
            app.turn.progress = native.CompletedTools(app.turn)
            app.turn.progress.rows = [row, dict(role="tool", content="completed output")]
        self.complete("partial reply", kind)

    def test_same_profile_retry_reuses_receipt(self):
        self.action()
        app = self.app
        app.command("/retry")
        self.assertIn("completed output", str(app.turn.messages))
        self.assertNotIn("completed output", str(app.book.messages))
        self.invoke.assert_not_called()

    def test_switching_away_and_back_cannot_silently_replay_tools(self):
        app = self.app
        self.action()
        app.command("/tools off")
        self.assertIsNone(app.retry_tools)
        app.command("/tools full")
        app.drain()
        with self.assertRaisesRegex(ValueError, "/retry fresh"):
            app.command("/retry")
        self.assertEqual(len(self.sends), 1)
        self.assertFalse(app.turn)
        app.command("/retry fresh")
        self.assertEqual(len(self.sends), 2)
        self.assertNotIn("completed output", str(app.turn.messages))
        self.invoke.assert_not_called()

    def test_incomplete_batch_requires_explicit_restart_and_queue_stays_held(self):
        app = self.app
        app.enter_busy_mode = "queue"
        app.waiting.clear()
        app.command("first prompt")
        app.command("followup")
        app.turn.messages.append(dict(role="assistant", tool_calls=[{"id": "partial"}]))
        self.complete("incomplete", "error")
        self.assertIn("follow-ups held", app.status)
        self.assertNotIn("/retry", app.status)
        with self.assertRaisesRegex(ValueError, "/retry fresh"):
            app.command("/retry")
        self.assertEqual(app.waiting, ["followup"])
        self.assertEqual(len(self.sends), 1)
        app.command("/clear")
        self.assertEqual(app.held_drafts, ["followup"])
        with self.assertRaisesRegex(ValueError, "Send a message"):
            app.command("/retry")
        self.invoke.assert_not_called()

    def test_stopping_a_tool_batch_does_not_automatically_restart_it(self):
        app = self.app
        app.command("first prompt")
        app.turn.messages.append(dict(role="assistant", tool_calls=[{"id": "partial"}]))
        app.command("/stop")
        with self.assertRaisesRegex(ValueError, "/retry fresh"):
            app.command("/retry")
        app.command("unrelated")
        self.complete("interruption", "error")
        app.command("/retry")
        self.assertEqual(app.active_prompt, "unrelated")
        self.invoke.assert_not_called()

    def test_completed_action_cannot_be_repeated_by_plain_retry(self):
        self.action(kind="done")
        with self.assertRaisesRegex(ValueError, "/retry fresh"):
            self.app.command("/retry")
        self.assertEqual(len(self.sends), 1)
        self.invoke.assert_not_called()

    def test_tool_browse_search_resize_and_details_restore_the_original_draft(self):
        app = self.app
        app.insert("draft")
        app.key("LEFT")
        app.draw(72, 17)
        app.key("\x10")
        app.search = "tools list"
        app.key("ENTER")
        app.key("ENTER")
        app.drain()
        app.insert("python")
        self.assertEqual(len(app.menu_items()), 2)
        app.key("DOWN")
        for width, height in ((82, 18), (10, 4), (25, 9), (52, 20)):
            rows = app.draw(width, height)
            self.assertTrue(all(native.cell_len(row.text) <= width for row in rows))
            self.assertIn("/tools list python_import_usage", app.menu_mouse.values())
        app.key("ENTER")
        self.assertEqual((app.text, app.cursor), ("draft", 4))
        self.assertIn("python_import_usage", app.transcript[-1][1])
        self.assertFalse(self.sends)
        self.invoke.assert_not_called()


if __name__ == "__main__":
    unittest.main()

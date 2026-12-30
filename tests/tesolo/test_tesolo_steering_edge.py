"""Edge-case verification of the mid-turn steer path.

Covers: steer with zero completed tool calls, double-steer, steer after a partial
answer was already emitted, and retry-receipt preservation across a steer.
"""
import unittest
from unittest.mock import patch

import test_tesolo_controls as controls
import tesolo_native as n


class SteeringEdge(unittest.TestCase):
    setUp = controls.NativeCommandTests.setUp
    launch = controls.NativeCommandTests.launch
    complete = controls.NativeCommandTests.complete

    def enter(self, line):
        for char in line:
            self.app.key(char)
        self.app.key("ENTER")

    def steer_app(self):
        a = self.app
        a.allocation = "held-slot"
        self.enterContext(patch.object(n, "verify_gpu", return_value="held-slot"))
        return a

    def test_steer_with_zero_completed_tool_calls(self):
        """Steer before any tool row exists: history must be exactly the saved book."""
        a = self.steer_app()
        a.command("first task")
        self.complete("First answer.")
        a.command("second task")          # in flight, no tool rows yet
        a.answer = ""
        a.enter_busy_mode = "steer"
        self.enter("urgent steer")
        users = [m["content"] for m in a.turn.messages if m["role"] == "user"]
        # Saved history + the steer note; the interrupted turn contributed no rows.
        self.assertEqual(users[:2], ["first task", "second task"])
        self.assertTrue(users[-1].startswith("urgent steer"))
        self.assertFalse(any(m.get("tool_calls") for m in a.turn.messages))
        self.assertEqual(a.retry_at, len(a.book.messages))

    def test_double_steer_keeps_both_notes_in_order(self):
        a = self.steer_app()
        a.command("first task")
        self.complete("First answer.")
        a.command("second task")
        a.answer = "partial one"
        a.enter_busy_mode = "steer"
        self.enter("steer two")
        first_steer = a.turn
        a.answer = "partial two"
        self.enter("steer three")
        self.assertIsNot(a.turn, first_steer)
        users = [m["content"] for m in a.turn.messages if m["role"] == "user"]
        self.assertEqual(users[0], "first task")
        self.assertIn("second task", users)
        # Both steer notes survive, in order, each carrying its own partial tail.
        self.assertTrue(any(u.startswith("steer two") and "partial one" in u for u in users))
        self.assertTrue(any(u.startswith("steer three") and "partial two" in u for u in users))
        self.assertEqual(a.retry_at, len(a.book.messages))

    def test_steer_after_partial_answer_was_emitted(self):
        a = self.steer_app()
        a.command("first task")
        self.complete("First answer.")
        a.command("second task")
        token = a.token
        a.events.put((token, "delta", ("answer", 0, "long partial reply text", {})))
        a.drain()
        a.enter_busy_mode = "steer"
        self.enter("urgent steer")
        last_user = [m["content"] for m in a.turn.messages if m["role"] == "user"][-1]
        self.assertTrue(last_user.startswith("urgent steer"))
        self.assertIn("interrupted reply", last_user)
        self.assertIn("long partial reply text", last_user)
        self.assertIn("Steered", [title for title, _ in a.transcript])

    def test_steer_loses_the_completed_tool_receipt(self):
        """steer() preserves the interrupted turn's CompletedTools receipt."""
        a = self.steer_app()
        a.command("first task")
        self.complete("First answer.")
        a.command("second task")
        turn = a.turn
        turn.messages.append(dict(role="assistant", content="", tool_calls=[
            {"id": "t1", "function": {"name": "read_file", "arguments": "{}"}}]))
        turn.messages.append(dict(role="tool", tool_call_id="t1", name="read_file",
                                  content="file contents here"))
        # Simulate the receipt the running Turn holds.
        from tesolo_chat import CompletedTools
        progress = CompletedTools(turn)
        progress.rows = list(turn.messages[2:])
        progress.steps = 1
        progress.outputs["k"] = "file contents here"
        turn.progress = progress
        a.answer = ""
        a.enter_busy_mode = "steer"
        self.enter("urgent steer")
        self.assertIsNotNone(a.retry_tools)
        self.assertEqual(a.retry_tools.outputs.get("k"), "file contents here")
        # The rows themselves survive in the steered request (context OK), but
        # only as transcript text — nothing registers them as a resumable receipt.
        self.assertTrue(any(m.get("role") == "tool" and m["content"] == "file contents here"
                            for m in a.turn.messages))


if __name__ == "__main__":
    unittest.main()
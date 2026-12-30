"""Alt+Q toggles Enter-while-busy between steering and queueing. A steer must land in the
same conversation: one agent, one context, no restart."""
import unittest
from types import SimpleNamespace
from unittest.mock import patch

import test_tesolo_controls as controls
import tesolo_native as n


class BusySteer(unittest.TestCase):
    # Borrow the held-turn harness without inheriting its test methods.
    setUp = controls.NativeCommandTests.setUp
    launch = controls.NativeCommandTests.launch
    complete = controls.NativeCommandTests.complete

    def enter(self, line):
        for char in line:
            self.app.key(char)
        self.app.key("ENTER")

    def test_default_is_steer_and_alt_q_toggles_to_queue(self):
        a = self.app
        self.assertEqual(a.enter_busy_mode, "steer")
        a.key("ALT_Q")
        self.assertEqual(a.enter_busy_mode, "queue")
        a.key("ALT_Q")
        self.assertEqual(a.enter_busy_mode, "steer")

    def test_alt_q_persists_the_choice(self):
        a = self.app
        a.key("ALT_Q")  # -> queue
        self.assertEqual(a.text_preference("busy", "steer"), "queue")
        a.key("ALT_Q")  # -> steer
        self.assertEqual(a.text_preference("busy", "steer"), "steer")

    def test_busy_command_shows_and_sets_mode(self):
        a = self.app
        a.command("/busy")
        self.assertIn("steers into the current turn immediately", str(a.transcript))
        a.command("/busy queue")
        self.assertEqual(a.enter_busy_mode, "queue")
        a.command("/busy steer")
        self.assertEqual(a.enter_busy_mode, "steer")
        with self.assertRaises(ValueError):
            a.command("/busy nonsense")

    def test_queue_mode_still_queues_while_busy(self):
        a = self.app
        a.enter_busy_mode = "queue"
        self.enter("first")
        self.assertTrue(a.turn)
        self.enter("second")
        self.assertEqual(a.waiting, ["second"])

    def test_steer_mode_force_sends_while_busy(self):
        a = self.steer_app()
        a.enter_busy_mode = "steer"
        self.enter("first")
        self.assertTrue(a.turn)
        first_turn = a.turn
        self.enter("urgent steer")
        # The original turn was interrupted and a new turn started with the steer text.
        self.assertIsNot(a.turn, first_turn)
        self.assertEqual(a.active_prompt, "urgent steer")
        # The steered message is not sitting in the queue.
        self.assertEqual(a.waiting, [])

    def test_steer_keeps_other_queued_messages(self):
        a = self.steer_app()
        a.enter_busy_mode = "queue"
        self.enter("first")
        self.enter("later queued")
        self.assertEqual(a.waiting, ["later queued"])
        # Switch to steer and force a new message; the queued one must survive.
        a.enter_busy_mode = "steer"
        self.enter("urgent")
        self.assertEqual(a.active_prompt, "urgent")
        self.assertIn("later queued", a.waiting)

    # --- A steer must continue the conversation in flight, never start a fresh agent. ---

    def steer_app(self):
        """A local app whose GPU slot stays available and whose tools stay off."""
        a = self.app
        a.allocation = "held-slot"
        self.enterContext(patch.object(n, "verify_gpu", return_value="held-slot"))
        return a

    def test_steer_keeps_the_conversation_and_records_the_interrupted_reply(self):
        a = self.steer_app()
        a.command("read the log and summarise it")
        self.complete("Initial summary done.")
        a.command("check the disk errors")
        a.answer = "The log shows three failures so far, starting with the disk check."
        a.enter_busy_mode = "steer"
        self.enter("also check the network log")
        self.assertIsNotNone(a.turn)
        sent = [m["content"] for m in a.turn.messages if m["role"] == "user"]
        # One agent, one conversation: the earlier work is still in this request.
        self.assertEqual(sent[0], "read the log and summarise it")
        self.assertTrue(sent[-1].startswith("also check the network log"))
        self.assertIn("The log shows three failures", sent[-1])
        self.assertIn("interrupted reply", sent[-1])
        self.assertEqual(a.transcript[0][1], "read the log and summarise it")
        self.assertIn("Steered", [title for title, _ in a.transcript])

    def test_steer_after_a_finished_turn_is_an_ordinary_next_message(self):
        a = self.steer_app()
        a.command("first")
        self.complete("Done.")
        a.enter_busy_mode = "steer"
        self.enter("second")
        sent = [m["content"] for m in a.turn.messages if m["role"] == "user"]
        self.assertEqual(sent, ["first", "second"])

    def test_steer_resumes_the_live_cli_conversation_instead_of_a_new_one(self):
        provider = n.Provider("codex", "Fixture client", "codex", "/unused/codex", self.projects)
        with patch.object(n.Provider, "from_args", return_value=provider):
            a = self.launch("--provider", "codex")
        a.enter_busy_mode = "steer"
        a.command("the original prompt")
        first = a.turn
        first.thread = "fixture-thread"  # The CLI reported its conversation ID.
        self.assertIsNone(a.book.provider)
        a.command("steer now")
        second = a.turn
        self.assertIsNot(second, first)
        # The same conversation ID reaches the CLI, so its own context continues.
        self.assertEqual(second.thread, "fixture-thread")
        self.assertEqual(second.prompt, "steer now")
        self.assertEqual(a.active_prompt, "steer now")
        self.assertEqual(a.waiting, [])
        # A steer neither saves history nor moves a thread into the chat file.
        self.assertFalse(a.book.messages)
        self.assertIsNone(a.book.provider)

    def test_a_steer_that_cannot_send_is_kept_as_a_draft(self):
        a = self.steer_app()
        a.command("working")
        a.enter_busy_mode = "steer"
        a.waiting.append("kept follow-up")
        a.tool_mode = "on"
        a.workspace = None
        with patch.object(n.toolsets, "ToolBox", side_effect=OSError("The workspace is busy.")):
            # begin() must reach connect_tools before the new turn is allowed to start.
            a.steer("urgent steer")
        self.assertIsNone(a.turn)
        self.assertEqual(a.held_drafts, ["kept follow-up", "urgent steer"])
        self.assertEqual([title for title, _ in a.transcript][-1], "Draft held")

    def test_a_steer_after_a_lost_gpu_keeps_its_text(self):
        a = self.steer_app()
        a.command("working")
        a.enter_busy_mode = "steer"
        with patch.object(a, "check_allocation", side_effect=n.GPUUnavailable("The GPU changed.")):
            a.steer("urgent steer")
        self.assertIsNone(a.turn)
        self.assertEqual(a.held_drafts, ["urgent steer"])
        self.assertIn("GPU", a.gpu_error)

    # --- A steer must carry the interrupted turn's live tool context, not rewind. ---

    def test_steer_keeps_the_in_flight_tool_context(self):
        a = self.steer_app()
        a.command("first task")
        self.complete("First answer.")
        a.command("second task")
        turn = a.turn
        # Completed tool exchange plus a streamed partial answer, as mid-turn.
        turn.messages.append(dict(role="assistant",content="",tool_calls=[
            {"id":"t1","function":{"name":"read_file","arguments":"{}"}}]))
        turn.messages.append(dict(role="tool",tool_call_id="t1",name="read_file",
                                  content="file contents here"))
        turn.messages.append(dict(role="assistant",content="partial second answer"))
        a.answer = "partial second answer"
        a.enter_busy_mode = "steer"
        self.enter("urgent steer")
        users = [m["content"] for m in a.turn.messages if m["role"] == "user"]
        # The whole live conversation continues: no rewind to the last saved turn.
        self.assertEqual(len(users), 3)
        self.assertEqual(users[0], "first task")
        self.assertEqual(users[1], "second task")
        self.assertTrue(users[2].startswith("urgent steer"))
        # Completed tool work is still in the steered request.
        self.assertTrue(any(m.get("role") == "tool" and m["content"] == "file contents here"
                            for m in a.turn.messages))
        # retry_at keeps indexing the saved book, so /retry never replays the
        # steered turn's own rows or duplicates the saved pair.
        self.assertEqual(a.retry_at, len(a.book.messages))

    def test_steer_drops_an_unfinished_tool_batch(self):
        a = self.steer_app()
        a.command("first task")
        self.complete("First answer.")
        a.command("second task")
        turn = a.turn
        # Two calls announced, only one result appended: cancelling mid-batch.
        turn.messages.append(dict(role="assistant",content="",tool_calls=[
            {"id":"t1","function":{"name":"read_file","arguments":"{}"}},
            {"id":"t2","function":{"name":"read_file","arguments":"{}"}}]))
        turn.messages.append(dict(role="tool",tool_call_id="t1",name="read_file",content="one"))
        a.answer = ""
        a.enter_busy_mode = "steer"
        self.enter("urgent")
        roles = [m["role"] for m in a.turn.messages]
        # A dangling assistant/tool_calls row would make the next request invalid.
        self.assertNotIn("tool", roles)
        self.assertFalse(any(m.get("tool_calls") for m in a.turn.messages))
        users = [m["content"] for m in a.turn.messages if m["role"] == "user"]
        self.assertEqual(users[:2], ["first task", "second task"])

    def test_steer_does_not_duplicate_the_saved_history(self):
        a = self.steer_app()
        a.command("t1")
        self.complete("a1")
        a.command("t2")
        a.answer = "partial"
        a.enter_busy_mode = "steer"
        self.enter("redirect")
        users = [m["content"] for m in a.turn.messages if m["role"] == "user"]
        assistants = [m["content"] for m in a.turn.messages if m["role"] == "assistant"]
        self.assertEqual(users.count("t1"), 1)
        self.assertEqual(assistants.count("a1"), 1)

    def test_steering_goes_out_at_once_and_leaves_the_queue_alone(self):
        a = self.steer_app()
        a.command("working")
        a.waiting.append("queued instead")
        a.tool_mode = "on"
        a.workspace = None
        box = SimpleNamespace(ready=SimpleNamespace(is_set=lambda: True), closed=SimpleNamespace(set=lambda: None),
                              catalog=[], status="Tools off", close=lambda: None, prepare=lambda: None,
                              mode="on", root=a.tool_root, tool_root=a.tool_root,
                              sandbox="off", specs={}, clients={})
        with patch.object(n.toolsets, "ToolBox", return_value=box) as make:
            a.steer("urgent steer")
            self.assertTrue(make.called)  # The new call went straight out, no queue wait.
        self.assertEqual(a.waiting, ["queued instead"])
        self.assertEqual(a.active_prompt, "urgent steer")


if __name__ == "__main__":
    unittest.main()
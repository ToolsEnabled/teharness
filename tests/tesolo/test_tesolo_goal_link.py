"""A typed request ID creates a local reviewable task without sending a second message."""
import unittest
from unittest.mock import patch
import test_tesolo_controls as controls


class LinkedGoals(unittest.TestCase):
    setUp = controls.NativeCommandTests.setUp
    launch = controls.NativeCommandTests.launch
    complete = controls.NativeCommandTests.complete

    def test_optional_id_only_one_active_record(self):
        a=self.app
        a.command("/goal verify plain goal")
        a.command("/goal clear")
        a.command("/tasks")
        self.assertIn("No matching",a.transcript[-1][1])
        for _ in range(2):
            a.command("/goal 3t R123.6 check tools\n  then tests")
        a.command("/tasks")
        text=a.transcript[-1][1]
        self.assertIn("T01 · thread   R123.6 · check tools\n  then tests",text)
        self.assertEqual(text.count("R123.6"),1)
        self.assertFalse(self.sends)
        a.drain()
        self.assertEqual(len(self.sends),1)
        self.assertEqual(a.turn.messages[-1]["content"].count("check tools"),1)
        self.complete("Verified\n<!-- GOAL_ACHIEVED -->")
        a.command("/goal clear")
        a.command("/tasks")
        self.assertIn("R123.6",a.transcript[-1][1])
        a.command("/TaskThread unrelated record")
        a.command("new text")
        self.assertIn("unrelated record",a.turn.messages[-1]["content"])
        self.assertNotIn("check tools",a.turn.messages[-1]["content"])

    def test_reopen_archive_restore_and_chat_isolation(self):
        a=self.app
        a.book.append("previous prompt","previous reply")
        a.command("/goal R09 check current work")
        a.command("/goal clear")
        sid=a.book.id
        a.command("/new")
        a.command("/tasks")
        self.assertNotIn("R09",a.transcript[-1][1])
        resumed=self.launch("--resume",sid)
        resumed.command("/tasks")
        self.assertIn("R09",resumed.transcript[-1][1])
        resumed.command("/tasks done T01")
        resumed.command("/tasks")
        self.assertNotIn("R09",resumed.transcript[-1][1])
        resumed.command("/tasks archived")
        self.assertIn("R09",resumed.transcript[-1][1])
        resumed.command("/tasks restore T01")
        resumed.command("/tasks")
        self.assertIn("R09",resumed.transcript[-1][1])
        self.assertFalse(self.sends)

    def test_ephemeral_writes_no_action_file(self):
        a=self.launch("--ephemeral")
        a.command("/goal R21 temporary text")
        a.command("/tasks")
        self.assertIn("temporary text",a.transcript[-1][1])
        self.assertFalse(a.controls.actions.path.exists())
        self.assertFalse(self.sends)

    def test_local_record_failure_preserves_goal_and_hides_detail(self):
        a=self.app
        with patch.object(a.controls.actions,"record_goal",side_effect=OSError("private path")):
            a.command("/goal R01 retain this goal")
        text=a.transcript[-1][1]
        self.assertNotIn("private path",text)
        self.assertIn("Could not register",text)
        a.command("/goal")
        self.assertIn("R01",a.transcript[-1][1])
        self.assertFalse(self.sends)

    def test_late_callback_cannot_cross_threads(self):
        a=self.app
        callback=a.controls.cycles._record_goal
        a.command("/new")
        self.assertFalse(callback("R01","lost reference"))
        a.command("/tasks")
        self.assertNotIn("lost reference",a.transcript[-1][1])


if __name__=="__main__":
    unittest.main()

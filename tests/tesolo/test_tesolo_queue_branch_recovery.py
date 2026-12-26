"""In-memory held turns and temporary local transcripts only."""
import unittest
from unittest.mock import patch

import tesolo_native as native
import test_tesolo_controls as controls


class QueueBranch(unittest.TestCase):
    setUp = controls.NativeCommandTests.setUp
    launch = controls.NativeCommandTests.launch
    complete = controls.NativeCommandTests.complete

    def test_queue_hint_respects_a_guarded_retry(self):
        app = self.app
        app.command("request")
        app.command("/queue first")
        app.turn.messages.append(dict(role="assistant", tool_calls=[dict(id="attempt")]))
        self.complete("partial", "error")
        app.command("/queue second")
        self.assertIn("paused",app.status)
        self.assertNotIn("/retry",app.status)
        self.assertEqual(app.waiting, ["first", "second"])
        self.assertEqual(len(self.sends), 1)

    def test_review_while_editing_preserves_both_drafts_across_clear(self):
        app = self.app
        app.held_drafts.append("queued draft")
        app.insert("original composer")
        for choice in ("/queue edit", "/clear"):
            app.draw(70, 16)
            app.key("\x10")
            app.search = choice
            app.command_row = next(i for i, cmd in enumerate(app.matches()) if cmd == choice)
            app.key("ENTER")
            app.key("ENTER")
            if choice == "/queue edit":
                self.assertEqual(app.text, "queued draft")
                app.insert(" revised")
        self.assertEqual(app.text, "")
        self.assertCountEqual(app.held_drafts, ["original composer", "queued draft revised"])
        self.assertFalse(self.sends)

    def test_branch_undo_restores_newer_completed_replies(self):
        app = self.app
        app.command("original")
        self.complete("first")
        original = app.book
        app.command("/fork")
        app.command("branch")
        self.complete("separate")
        branch = app.book
        app.command("/resume " + original.id)
        app.command("later")
        self.complete("newer")
        app.command("/resume " + branch.id)
        app.command("/fork undo")
        self.assertEqual(app.book.id, original.id)
        self.assertEqual(app.book.messages, native.Archive(original.root, original.id).messages)
        self.assertIn(("TESolo", "newer"), app.transcript)
        app.command("final")
        self.assertIn("newer", str(app.turn.messages))
        self.assertNotIn("separate", str(app.turn.messages))

    def test_unsaved_original_reply_is_retained_on_undo(self):
        app = self.app
        app.book.append("first", "saved")
        with patch.object(app.book, "_flush", side_effect=OSError("transient")):
            with self.assertRaises(OSError):
                app.book.append("second", "pending")
        app.command("/fork")
        app.command("/fork undo")
        self.assertEqual(app.book.messages[-1]["content"], "pending")
        self.assertTrue(app.book._pending)

    def test_temporary_chat_label_survives_undo_without_writing(self):
        app = self.launch("--ephemeral")
        app.command("/rename Temporary name")
        app.book.append("question", "answer")
        app.command("/fork")
        app.command("/fork undo")
        self.assertEqual(app.chat_label, "Temporary name")
        self.assertIsNone(app.book.root)
        self.assertFalse(self.sends)

    def test_undo_reloads_newer_provider_continuation_after_an_append(self):
        client = native.Provider("codex", "Fixture", "codex", "unused", self.projects)
        with patch.object(native.Provider, "from_args", return_value=client):
            app = self.launch("--provider", "codex")
        provider = dict(name="codex", command="codex", thread="earlier")
        original = app.book
        original.append("old", "answer", provider=provider)
        app.command("/fork")
        latest = native.Archive(original.root, original.id)
        latest.append("newer", "reply", provider=dict(provider, thread="later"))
        app.command("/fork undo")
        app.command("continue")
        self.assertEqual(app.turn.thread, "later")
        self.assertEqual(len(self.sends), 1)

    def test_replaced_original_is_not_substituted_on_undo(self):
        app = self.app
        app.book.append("first", "original")
        original = app.book
        app.command("/fork")
        branch = app.book
        other = native.Archive(original.root)
        other.append("different", "keep")
        original.path.rename(original.path.with_suffix(".fixture"))
        other.path.rename(original.path)
        with self.assertRaisesRegex(ValueError, "original chat"):
            app.command("/fork undo")
        self.assertIs(app.book, branch)
        self.assertNotIn("different", str(app.transcript))

    def test_branch_registration_failure_keeps_current_chat_unchanged(self):
        app = self.app
        app.command("/rename Original name")
        app.command("first")
        self.complete("answer")
        app.command("/limit 9K")
        app.command("/goal 3t original goal")
        app.insert("work in progress")
        app.waiting.append("follow-up")
        original = app.book
        cycles = app.controls.cycles
        bound = app.controls.bound
        before = list(app.transcript)
        db = app.controls.actions._store(app)
        db.execute("""CREATE TEMP TRIGGER reject_branch BEFORE INSERT ON chats
                      WHEN NEW.parent IS NOT NULL BEGIN SELECT RAISE(ABORT, 'fixture'); END""")
        for command in ("/fork", "/rewind 1"):
            with self.subTest(command=command), self.assertRaises(ValueError):
                app.command(command)
            self.assertIs(app.book, original)
            self.assertIs(app.controls.cycles, cycles)
            self.assertEqual(app.controls.bound, bound)
            self.assertEqual(app.limit, 9216)
            self.assertEqual(app.text, "work in progress")
            self.assertEqual(app.waiting, ["follow-up"])
            self.assertEqual(app.chat_label, "Original name")
            self.assertEqual(app.transcript, before)
            self.assertEqual(len(self.sends), 1)


if __name__ == "__main__":
    unittest.main()

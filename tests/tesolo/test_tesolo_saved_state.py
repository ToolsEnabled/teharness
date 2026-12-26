"""Synthetic saved-chat, tool menu and draft transitions. No model or CLI runs."""
from __future__ import annotations

import unittest

import tesolo_native as native
import test_tesolo_controls as controls


class SavedState(unittest.TestCase):
    setUp = controls.NativeCommandTests.setUp
    launch = controls.NativeCommandTests.launch
    complete = controls.NativeCommandTests.complete

    def save_chat(self, label="First chat"):
        app = self.app
        app.command("/rename " + label)
        app.command("fixture question")
        self.complete("fixture answer")
        return app.book.id

    def pick(self, command, argument=""):
        app = self.app
        app.draw(80, 18)
        app.key("\x10")
        app.search = command
        app.command_row = next(i for i, choice in enumerate(app.matches()) if choice.strip() == command)
        app.key("ENTER")
        if argument:
            app.insert((" " if not app.text.endswith(" ") else "") + argument)
        app.key("ENTER")

    def test_explicit_resume_keeps_the_indexed_workspace_on_both_paths(self):
        app = self.app
        first = self.save_chat()
        other = self.projects / "second"
        other.mkdir()
        app.command("/workspace second")
        app.command("/rename Second chat")
        app.insert("keep this draft")
        current = app.book
        with self.assertRaisesRegex(ValueError, "workspace"):
            app.command("/resume " + first)
        self.assertIs(app.book, current)
        self.assertEqual(app.text, "keep this draft")
        self.assertEqual(app.chat_label, "Second chat")
        self.assertNotIn("fixture answer", str(app.transcript))
        with self.assertRaisesRegex(ValueError, "workspace"):
            self.launch("--workspace", str(other), "--resume", first)
        app.command("/workspace back")
        app.command("/resume " + first)
        self.assertEqual(app.chat_label, "First chat")
        self.assertEqual(app.book.id, first)
        self.assertEqual(len(self.sends), 1)

    def test_unindexed_legacy_archive_still_opens(self):
        app = self.app
        archive = native.Archive(app.book.root)
        archive.append("old", "old reply")
        app.command("/resume " + archive.id)
        self.assertEqual(app.book.messages, archive.messages)
        reopened = self.launch("--resume", archive.id)
        self.assertEqual(reopened.book.messages, archive.messages)
        self.assertFalse(self.sends)

    def test_implicit_resume_does_not_move_a_gpu_chat_to_desktop(self):
        g4=self.launch("--port","18110")
        g4.book.append("old","reply")
        self.assertTrue(g4.controls.actions.index_chat(g4))
        with self.assertRaisesRegex(ValueError,"another GPU"):
            self.launch("--resume",g4.book.id)
        with self.assertRaisesRegex(ValueError,"another GPU"):
            self.app.command("/resume "+g4.book.id)
        reopened=self.launch("--port","18110","--resume",g4.book.id)
        self.assertEqual(reopened.port,18110)
        self.assertEqual(reopened.book.messages,g4.book.messages)
        self.assertFalse(self.sends)

    def test_rename_cannot_move_an_indexed_chat_from_a_second_window(self):
        app = self.app
        archive = native.Archive(app.book.root)
        archive.append("old", "old reply")
        other = self.projects / "second"
        other.mkdir()
        app.command("/resume " + archive.id)
        second = self.launch("--workspace", str(other), "--resume", archive.id)
        app.command("/rename Original")
        with self.assertRaisesRegex(ValueError, "workspace"):
            second.command("/rename Wrong folder")
        self.assertEqual(app.controls.actions.title(app), "Original")
        self.assertEqual(second.chat_label, "")

    def test_picker_clear_holds_multiline_text_instead_of_erasing_it(self):
        app = self.app
        original = "A two-line draft\nwith a second line"
        app.insert(original)
        app.key("LEFT")
        self.pick("/clear")
        self.assertEqual((app.text, app.cursor), ("", 0))
        self.assertIsNone(app.saved_draft)
        self.assertEqual(app.held_drafts, [original])
        self.assertIn("/queue edit", app.status)
        self.assertNotIn("second line", str(app.draw(90, 30)))
        self.assertEqual(app.command("/queue edit"), original)
        self.assertFalse(self.sends)

    def test_picker_workspace_holds_old_input_outside_new_composer(self):
        app = self.app
        (self.projects / "next").mkdir()
        app.insert("old folder draft")
        self.pick("/workspace", "next")
        self.assertEqual(app.tool_root, self.projects / "next")
        self.assertEqual(app.text, "")
        self.assertEqual(app.held_drafts, ["old folder draft"])
        self.assertNotIn("old folder draft", str(app.draw(70, 20)))
        self.assertIn("/queue edit", app.status)
        app.key("ENTER")
        self.assertFalse(self.sends)
        app.command("new question")
        self.assertNotIn("old folder draft", str(app.turn.messages))
        self.complete("ok")
        self.assertEqual(len(self.sends), 1)
        self.assertEqual(app.command("/queue edit"), "old folder draft")

    def test_picker_resume_holds_draft_but_same_chat_keeps_it_editable(self):
        app = self.app
        first = self.save_chat()
        app.command("/new")
        app.command("/resume")
        app.insert("unsent in another chat")
        self.pick("/resume", "#1")
        self.assertEqual(app.book.id, first)
        self.assertEqual(app.text, "")
        self.assertEqual(app.held_drafts, ["unsent in another chat"])
        app.insert("this chat draft")
        self.pick("/resume", first)
        self.assertEqual(app.text, "this chat draft")
        self.assertEqual(app.held_drafts, ["unsent in another chat"])
        self.assertEqual(len(self.sends), 1)

    def test_history_navigation_keeps_an_unsubmitted_draft_on_clear(self):
        app = self.app
        app.command("/clear")
        app.command("/help")
        app.insert("in progress")
        app.key("UP")
        self.assertEqual(app.text, "/help")
        app.key("CTRL_U")
        app.insert("/clear")
        app.key("ENTER")
        self.assertEqual(app.text, "")
        self.assertEqual(app.held_drafts, ["in progress"])
        self.assertFalse(self.sends)


if __name__ == "__main__":
    unittest.main()


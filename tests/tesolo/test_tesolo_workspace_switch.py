"""Workspace activation must commit alongside a fresh archive and client only."""
import unittest
from unittest.mock import patch

import tesolo_native as native
import test_tesolo_controls as controls


class WorkspaceSwitch(unittest.TestCase):
    setUp = controls.NativeCommandTests.setUp
    launch = controls.NativeCommandTests.launch
    complete = controls.NativeCommandTests.complete

    def failed_switch(self, app):
        destination = self.projects / "new place"
        destination.mkdir()
        app.command("/rename Keep this")
        app.book.append("original", "retained answer")
        app.waiting.append("followup")
        app.insert("draft")
        previous = app.book
        original = app.agent
        bound = app.controls.bound
        epoch = app.controls.tool_epoch
        state = dict(app.controls.state)
        with patch.object(native, "Archive", side_effect=OSError("Cannot open archive")):
            with self.assertRaisesRegex(OSError, "Cannot open archive"):
                app.command('/workspace "new place"')
        self.assertEqual(app.tool_root, self.projects)
        self.assertIs(app.book, previous)
        self.assertIs(app.agent, original)
        self.assertEqual(app.controls.bound, bound)
        self.assertIs(app.controls.tool_epoch, epoch)
        self.assertEqual(app.controls.state, state)
        self.assertEqual(app.text, "draft")
        self.assertEqual(app.waiting, ["followup"])
        self.assertEqual(app.chat_label, "Keep this")
        if original:
            self.assertEqual(original.cwd, self.projects)
        app.command('/workspace "new place"')
        self.assertEqual(app.tool_root, destination)
        self.assertEqual(app.controls.bound, app.controls.scope(app))
        self.assertFalse(app.book.messages)
        self.assertIsNot(app.book, previous)
        self.assertEqual(app.text, "")
        self.assertEqual(app.held_drafts, ["followup", "draft"])
        if original:
            self.assertEqual(original.cwd, self.projects)
            self.assertEqual(app.agent.cwd, destination)
        self.assertFalse(self.sends)

    def test_sandbox_mode_follows_saved_chat_and_workspace(self):
        a=self.app
        a.command("/sandbox restricted")
        a.command("test")
        self.complete("saved")
        again=self.launch("--resume",a.book.id)
        self.assertEqual(again.sandbox,"restricted")
        again.command("/sandbox full")
        again.connect_tools()
        box=again.workspace
        again.command("/tools full")
        self.assertIs(again.workspace,box)
        self.assertEqual(self.launch("--resume",a.book.id).sandbox,"full")
        again.command("/sandbox off")
        self.assertEqual(self.launch("--resume",a.book.id).sandbox,"off")

    def test_local_workspace_switch_validates_before_switching(self):
        self.failed_switch(self.app)

    def test_client_switch_leaves_failed_attempt_in_original_folder(self):
        provider = native.Provider("codex", "Test client", "codex", "fake-cli", self.projects)
        with patch.object(native.Provider, "from_args", return_value=provider):
            self.failed_switch(self.launch("--provider", "codex"))


if __name__ == "__main__":
    unittest.main()

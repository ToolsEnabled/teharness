"""Exercise native keyboard and rendered cells for saved chat and file actions."""
import unittest

import tesolo_native as native
import test_tesolo_controls as controls


class SavedRender(unittest.TestCase):
    setUp = controls.NativeCommandTests.setUp
    launch = controls.NativeCommandTests.launch

    def pick(self, command, argument=""):
        app = self.app
        app.draw(55, 16)
        app.key("\x10")
        app.search = command
        app.command_row = next(i for i, choice in enumerate(app.matches()) if choice.strip() == command)
        app.key("ENTER")
        if argument:
            app.insert((" " if not app.text.endswith(" ") else "") + argument)
        app.key("ENTER")

    def test_renamed_chat_stays_identifiable_after_resize(self):
        app = self.app
        label = "Review 試験 and maintenance"
        app.command("/rename " + label)
        for width in (130, 80, 60, 38, 29, 82):
            with self.subTest(width=width):
                rows = app.draw(width, 16)
                self.assertTrue(all(native.cell_len(row.text) <= width for row in rows))
                self.assertIn("TESolo", rows[0].text)
                self.assertIn(label if width >= 60 else "Review 試験", rows[0].text)
        self.assertFalse(self.sends)

    def test_files_and_saved_chat_lists_keep_the_pick_and_scroll_shortcuts_visible(self):
        app = self.app
        for i in range(18):
            (self.projects / f"file{i:02}.txt").touch()
            native.Archive(app.book.root).append("private question", "private answer")
        for cmd in ("/files", "/resume"):
            with self.subTest(cmd=cmd):
                app.command("/rename Current chat")
                app.command(cmd)
                for width in (60, 29, 44):
                    rows = app.draw(width, 14)
                    self.assertIn(cmd + " #1", rows[-1].text)
                    self.assertIn("PgUp", rows[-1].text)
                    self.assertNotIn("private answer", str(rows))
                for _ in range(8):
                    app.key("PAGEUP")
                    app.draw(60, 14)
                self.assertIn("#1  ", "\n".join(row.text for row in app.draw(60, 14)))
                app.key("END")
        self.assertFalse(self.sends)

    def test_file_pick_in_middle_of_a_draft_inserts_only_at_the_cursor(self):
        app = self.app
        (self.projects / "sample file.txt").write_text("private sample text")
        for cmd in ("/files", "/mention"):
            with self.subTest(cmd=cmd):
                app.key("ESC")
                app.insert("Review these")
                for _ in " these":
                    app.key("LEFT")
                self.pick(cmd, "sample file.txt")
                self.assertEqual(app.text, "Review @'sample file.txt' these")
                self.assertEqual(app.cursor, app.text.index("these"))
                self.assertIsNone(app.saved_draft)
                app.insert("with ")
                self.assertEqual(app.text, "Review @'sample file.txt' with these")
                self.assertNotIn("private sample text", str(app.draw(70, 20)))
        self.assertFalse(self.sends)

    def test_clearing_a_restored_draft_does_not_resurrect_it_in_a_new_chat(self):
        app = self.app
        app.insert("discard this")
        self.pick("/files")
        self.assertEqual(app.text, "discard this")
        app.key("ESC")
        self.assertFalse(app.text)
        app.insert("/clear")
        app.key("ENTER")
        self.assertFalse(app.held_drafts)
        self.assertFalse(self.sends)

    def test_keyboard_browse_and_resize_restores_draft_without_dispatch(self):
        app=self.app
        folder=self.projects/"a folder"
        folder.mkdir()
        (folder/"漢字.txt").write_text("hidden body")
        for i in range(18):(self.projects/f"doc{i:02}.txt").touch()
        app.insert("Review")
        self.pick("/files")
        self.assertEqual(app.text,"/files #")
        self.assertEqual(app.menu_items()[0],"/files #1")
        for width,height in ((76,20),(27,9),(11,5),(35,8),(80,16)):
            rows=app.draw(width,height)
            self.assertEqual(len(rows),height)
            self.assertTrue(all(native.cell_len(r.text)<=width for r in rows))
            self.assertNotIn("hidden body",str(rows))
            if width>20:self.assertIn("a folder/",str(rows))
        app.key("ENTER")
        self.assertIn("漢字.txt",str(app.draw(80,16)))
        app.key("UP")
        app.key("ENTER")
        self.assertEqual(app.menu_items()[-1],"/files page 2")
        app.key("UP")
        app.key("ENTER")
        self.assertIn("doc17",str(app.draw(80,16)))
        app.key("ESC")
        self.assertEqual((app.text,app.cursor),("Review",6))
        self.pick("/files")
        app.key("DOWN")
        app.key("ENTER")
        self.assertEqual(app.text,"Review @doc00.txt ")
        self.assertFalse(self.sends)

    def test_resume_keyboard_selects_local_label_not_chat_text_or_command(self):
        app=self.app
        app.command("/rename /clear review")
        app.command("private title test")
        controls.NativeCommandTests.complete(self,"private response")
        key=app.book.id
        app.command("/clear")
        app.insert("/resume")
        app.key("ENTER")
        rows=app.draw(44,12)
        self.assertIn("/clear review",str(rows))
        self.assertNotIn("private response",str(rows))
        self.assertEqual(app.text,"/resume #")
        app.key("ENTER")
        self.assertEqual(app.book.id,key)
        self.assertFalse(app.text)
        self.assertEqual(len(self.sends),1)
        self.assertFalse(app.controls.actions.picks)

    def test_exact_numbers_and_tab_use_the_command_not_the_file_name(self):
        app=self.app
        for i in range(18):(self.projects/f"doc {i:02}.txt").touch()
        self.pick("/files")
        app.insert("11")
        app.key("ENTER")
        self.assertEqual(app.text,"@'doc 10.txt' ")
        app.key("ESC")
        self.pick("/files")
        app.key("DOWN")
        app.key("TAB")
        self.assertEqual(app.text,"/files #2")
        app.key("ENTER")
        self.assertEqual(app.text,"@'doc 01.txt' ")
        self.assertFalse(self.sends)

    def test_picker_prefix_never_joins_a_new_command_or_an_unrelated_paste(self):
        app=self.app
        (self.projects/"index.txt").touch()
        self.pick("/files")
        for ch in "/files #1":app.key(ch)
        self.assertEqual(app.text,"/files #1")
        app.key("ENTER")
        self.assertEqual(app.text,"@index.txt ")
        app.key("ESC")
        self.pick("/files")
        app.key("PASTE")
        for ch in "123 separate":app.key(ch)
        app.key("PASTE_END")
        self.assertEqual(app.text,"123 separate")
        self.assertFalse(self.sends)


if __name__ == "__main__":
    unittest.main()

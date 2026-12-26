"""Exercise archive write failures and local recovery with synthetic conversations."""
import json
import os
import unittest
from unittest.mock import patch

import tesolo_chat as chat
import test_tesolo_controls as controls


class Recovery(unittest.TestCase):
    setUp = controls.NativeCommandTests.setUp
    launch = controls.NativeCommandTests.launch
    complete = controls.NativeCommandTests.complete

    def fail_append(self, archive):
        original = os.open
        def attempt(path, flags, *args, **kwargs):
            if path == archive.path and flags & os.O_APPEND:
                raise OSError("Simulated transient write error")
            return original(path, flags, *args, **kwargs)
        return patch.object(chat.os, "open", attempt)

    def test_append_after_valid_json_without_final_newline(self):
        app = self.app
        key = "d" * 24
        path = app.book.root / (key + ".jsonl")
        path.write_text(json.dumps(dict(user="prior", answer="old reply")))
        app.command("/resume " + key)
        app.command("next")
        self.complete("next reply")
        self.assertEqual(chat.Archive(app.book.root, key).messages, app.book.messages)
        self.assertEqual(len(path.read_text().splitlines()), 2)

    def test_later_save_preserves_a_transiently_failed_reply_once(self):
        app = self.app
        app.command("first")
        self.complete("one")
        app.command("second")
        with self.fail_append(app.book):
            self.complete("two")
        self.assertIn("Could not save", app.status)
        self.assertIn("two", str(app.book.messages))
        app.command("third")
        self.complete("three")
        restored = chat.Archive(app.book.root, app.book.id)
        self.assertEqual(restored.messages, app.book.messages)
        self.assertEqual([r["content"] for r in restored.messages],
                         ["first", "one", "second", "two", "third", "three"])

    def test_failed_append_is_never_redirected_to_a_new_chat(self):
        app = self.app
        app.command("first")
        with self.fail_append(app.book):
            self.complete("unsaved answer")
        previous = app.book
        app.command("/clear")
        app.command("different")
        self.complete("other answer")
        restored = chat.Archive(app.book.root, app.book.id)
        self.assertEqual([r["content"] for r in restored.messages], ["different", "other answer"])
        self.assertIn("unsaved answer", str(previous.messages))
        self.assertNotIn("unsaved answer", app.book.path.read_text())

    def test_partial_write_keeps_previous_transcript_readable(self):
        book = self.app.book
        book.append("earlier", "complete")
        before = book.path.read_bytes()
        original = os.write
        writes = 0
        def short_write(fd, data):
            nonlocal writes
            writes += 1
            if writes == 1:
                return original(fd, data[:7])
            raise OSError("Simulated full filesystem")
        with patch.object(chat.os, "write", short_write), self.assertRaises(OSError):
            book.append("second", "reply")
        self.assertEqual(book.path.read_bytes(), before)
        self.assertEqual(len(chat.Archive(book.root, book.id).messages), 2)
        book.append("third", "last")
        self.assertEqual(chat.Archive(book.root, book.id).messages, book.messages)

    def test_replaced_archive_is_never_used_for_a_pending_reply(self):
        book = self.app.book
        book.append("earlier", "complete")
        with self.fail_append(book), self.assertRaises(OSError):
            book.append("unsaved", "reply")
        other = chat.Archive(book.root)
        other.append("other", "keep")
        original = book.path.with_suffix(".fixture")
        book.path.rename(original)
        other.path.rename(book.path)
        before = book.path.read_bytes()
        with self.assertRaises(OSError):
            book.append("latest", "answer")
        self.assertEqual(book.path.read_bytes(), before)
        self.assertNotIn("unsaved", original.read_text())

    def test_branch_prefix_retained_once_when_first_save_fails(self):
        app = self.app
        app.command("original")
        self.complete("first answer")
        original = app.book
        original_bytes = original.path.read_bytes()
        app.command("/fork")
        branch = app.book
        app.command("branch message")
        with self.fail_append(branch):
            self.complete("second answer")
        self.assertEqual([m["content"] for m in branch.messages],
                         ["original", "first answer", "branch message", "second answer"])
        app.command("followup")
        self.complete("third answer")
        self.assertEqual(chat.Archive(branch.root, branch.id).messages, branch.messages)
        self.assertEqual(original.path.read_bytes(), original_bytes)


if __name__ == "__main__":
    unittest.main()

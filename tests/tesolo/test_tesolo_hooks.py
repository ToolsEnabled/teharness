"""Isolated lifecycle checks with synthetic tool and disposable-execution results."""
from __future__ import annotations

from concurrent.futures import ThreadPoolExecutor
from dataclasses import FrozenInstanceError
import json
from pathlib import Path
import sqlite3
import tempfile
import unittest
from unittest.mock import Mock

import tesolo_hooks as hooks


def done(code=0, text="checked"):
    return {"isError":bool(code), "content":[{"type":"text","text":json.dumps(
        {"exitCode":code, "output":text, "disposable":True})}]}


class HookTests(unittest.TestCase):
    def setUp(self):
        self.folder = tempfile.TemporaryDirectory()
        self.addCleanup(self.folder.cleanup)
        self.path = Path(self.folder.name) / "local.db"
        self.db = self.connect()
        self.tool = Mock(return_value={"content":[{"type":"text", "text":"original"}]})
        self.execute = Mock(return_value=done())

    def connect(self):
        db = sqlite3.connect(self.path)
        self.addCleanup(db.close)
        db.row_factory = sqlite3.Row
        db.execute("PRAGMA trusted_schema=OFF")
        return db

    def cmd(self, line="", scope="workspace"):
        return hooks.command(self.db, scope, line)

    def snap(self, scope="workspace"):
        return hooks.snapshot(self.db, scope)

    def test_empty_workspace_is_passive(self):
        initial = self.db.total_changes
        for line in ("", "ls", "doctor", "help", "test before git_diff"):
            self.assertIsInstance(self.cmd(line), str)
        self.assertEqual(self.db.total_changes, initial)
        self.assertEqual(self.db.execute("SELECT name FROM sqlite_master").fetchall(), [])
        self.assertEqual(self.snap(), hooks.Hooks())
        self.assertEqual(hooks.snapshot(None, "workspace"), hooks.Hooks())
        self.assertIn("add before ", hooks.OPTIONS)
        self.assertIn("block", hooks.HELP)
        self.assertEqual(self.snap().prompt("Hello"), "")
        self.assertEqual(self.snap().turn("error"), "")
        result = self.snap().wrap("git_diff", {}, self.tool, self.execute)
        self.assertIs(result, self.tool.return_value)
        self.execute.assert_not_called()

    def test_scope_persistence_on_off_and_matching(self):
        self.assertIn("#1 added", self.cmd("add prompt --match Test* Review the examples."))
        self.cmd("add pre_llm_call Mention the tests.")
        self.cmd("add turn error Investigate {status}.")
        self.cmd("add post_llm_call Completed with {status}.")
        self.assertEqual(self.snap().prompt("Test syntax"), "Review the examples.\nMention the tests.")
        self.assertEqual(self.snap().prompt("Hello"), "Mention the tests.")
        self.assertEqual(self.snap().turn("error"), "Investigate error.\nCompleted with error.")
        self.assertEqual(self.snap().turn("stopped"), "Completed with stopped.")
        self.assertEqual(self.snap("other"), hooks.Hooks())
        self.assertNotIn("Review", self.cmd("show 1", "other"))
        for verb in ("disable", "enable", "remove", "edit"):
            self.assertNotIn("Changes apply", self.cmd(verb + " 1", "other"))
        self.assertIn("Review", self.cmd("show #1"))
        existing = self.snap()
        self.cmd("off #1")
        self.assertNotIn("Review", self.snap().prompt("Test syntax"))
        self.cmd("edit 1 prompt New note")
        self.assertNotIn("New note", self.snap().prompt("Test syntax"))
        self.cmd("on 1")
        self.assertIn("New note", self.snap().prompt("Hello"))
        self.assertIn("Review", existing.prompt("Test syntax"))
        self.assertEqual(hooks.snapshot(self.connect(), "workspace"), self.snap())
        self.cmd("revoke 1")
        self.assertIn("off", self.cmd("show 1"))
        self.cmd("rm 1")
        self.assertNotIn("New note", self.cmd("list"))
        self.assertNotIn("#1 added", self.cmd("add prompt One more."))

    def test_preview_and_doctor_never_execute(self):
        self.cmd("add before git_* exec --timeout-ms 100 unit-tests --report")
        self.cmd("add after workspace_* note done")
        self.assertIn("100 ms", self.cmd("list before"))
        self.assertIn("nothing ran", self.cmd("test before --for-tool git_diff"))
        self.assertIn("unit-tests", self.cmd("preview pre_tool_call git_status"))
        self.assertIn("unit-tests", self.cmd("test #1"))
        self.assertNotIn("unit-tests", self.cmd("test before workspace_exec"))
        self.assertIn("2 enabled", self.cmd("doctor"))
        self.assertIn("workspace_exec", self.cmd("doctor"))
        self.cmd("off 1")
        self.assertNotIn("unit-tests", self.cmd("test before git_diff"))
        self.assertIn("off", self.cmd("test 1"))
        self.tool.assert_not_called()
        self.execute.assert_not_called()

    def test_preblock_precedes_any_sandbox_action(self):
        self.cmd("add before * exec check")
        self.cmd("add PreToolUse file_* block First review {tool}.")
        result = self.snap().wrap("file_write", {"x":1}, self.tool, self.execute)
        self.assertTrue(result["isError"])
        self.assertIn("First review file_write.", str(result))
        self.tool.assert_not_called()
        self.execute.assert_not_called()
        self.assertFalse(self.snap().wrap("git_diff", {}, self.tool, self.execute).get("isError"))
        self.tool.assert_called_once_with("git_diff", {})

    def test_checks_are_literal_and_ordered(self):
        raw = 'check --json "{tool}" && report --all'
        self.cmd("add pre_tool_call --for-tool file_* exec --timeout-ms 0 " + raw)
        self.cmd("add post_tool_call file_* exec verify")
        self.cmd("add after file_* note Finished {tool} with {status}.")
        calls = []
        def run(key, args):
            calls.append((key, args))
            return done()
        result = self.snap().wrap("file_patch", {"path":"sample", "content":"untrusted"}, run, run)
        self.assertEqual(calls, [
            ("workspace_exec", {"command":raw, "timeoutMs":0}),
            ("file_patch", {"path":"sample", "content":"untrusted"}),
            ("workspace_exec", {"command":"verify", "timeoutMs":60000}),
        ])
        self.assertIn("Finished file_patch with success.", str(result))

    def test_after_note_reports_a_nonzero_exit_as_error(self):
        self.cmd("add after computer_* note Finished {tool} with {status}.")
        exited = dict(done(1), isError=False)  # the command ran; only its exit code failed
        result = self.snap().wrap("computer_exec", {"argv":["false"]}, lambda key, args: exited, None)
        self.assertFalse(result.get("isError"))
        self.assertIn("Finished computer_exec with error.", str(result))

    def test_checks_fail_closed_only_before_execution(self):
        self.cmd("add before write_* exec run-checks")
        for callback in (None, Mock(return_value=done(1)), Mock(return_value=None),
                         Mock(return_value={"content":[]}), Mock(side_effect=ValueError("internal"))):
            output = self.snap().wrap("write_file", {}, self.tool, callback)
            self.assertTrue(output["isError"])
            self.assertNotIn("internal", str(output))
        self.tool.assert_not_called()
        self.cmd("edit 1 after write_* exec run-checks")
        output = self.snap().wrap("write_file", {}, self.tool, Mock(return_value=done(1)))
        self.assertFalse(output.get("isError"))
        self.assertIn("original", str(output))
        self.assertIn("already ran", str(output))
        self.tool.assert_called_once()
        self.assertEqual(len(self.tool.return_value["content"]), 1)

    def test_preserve_mcp_errors_images_and_structured_data(self):
        self.cmd("add PostToolUse * note {tool} {status}")
        original = {"isError":True, "content":[{"type":"image","mimeType":"image/png","data":"fixture"}],
                    "structuredContent":{"detail":"record"}}
        self.tool.return_value = original
        result = self.snap().wrap("show", {}, self.tool, self.execute)
        self.assertTrue(result["isError"])
        self.assertEqual(result["structuredContent"], original["structuredContent"])
        self.assertEqual(result["content"][0], original["content"][0])
        self.assertIn("record", result["content"][1]["text"])
        self.assertIn("show error", result["content"][2]["text"])
        self.assertEqual(len(original["content"]), 1)
        self.execute.assert_not_called()

    def test_transport_exception_is_not_replayed(self):
        self.cmd("add after * exec verify")
        self.tool.side_effect = RuntimeError("interrupted")
        with self.assertRaisesRegex(RuntimeError, "interrupted"):
            self.snap().wrap("file_write", {}, self.tool, self.execute)
        self.tool.assert_called_once()
        self.execute.assert_not_called()

    def test_snapshot_survives_ui_database_changes_and_provider_thread(self):
        self.cmd("add prompt Check examples")
        current = self.snap()
        self.cmd("remove 1")
        self.db.close()
        with ThreadPoolExecutor(max_workers=1) as pool:
            self.assertEqual(pool.submit(current.prompt, "Hello").result(), "Check examples")
        with self.assertRaises(FrozenInstanceError):
            current.rules[0].matcher = "other"

    def test_ill_formed_rules_do_not_mutate_database(self):
        for line in ("add", "add foo", "add before x", "add after x block stop",
                     "add prompt", "add prompt --match", "add prompt ten\x1b[2J",
                     "add turn --match unrecognized text", "add before x exec --timeout-ms -1 test",
                     "add before x exec --timeout-ms 999999999999 test",
                     "add before x exec --timeout-ms 100", "add after x exec " + "X" * 16385,
                     "enable #", "remove 0", "remove 1 2", "disable all", "edit 1 prompt Hi"):
            self.assertNotIn("Changes apply", self.cmd(line))
        self.assertEqual(self.snap(), hooks.Hooks())
        self.cmd("add prompt valid")
        self.db.execute("UPDATE tesolo_hooks SET action='unknown'")
        self.assertIn("needs repair", self.cmd("doctor"))
        with self.assertRaises(ValueError):
            self.snap()
        self.cmd("remove 1")
        self.assertEqual(self.snap(), hooks.Hooks())

    def test_savepoint_leaves_outer_transaction_alone(self):
        self.db.execute("BEGIN")
        self.cmd("add prompt proposed")
        self.assertEqual(self.snap().prompt("turn"), "proposed")
        self.assertTrue(self.db.in_transaction)
        self.db.rollback()
        self.assertEqual(self.snap(), hooks.Hooks())


if __name__ == "__main__":
    unittest.main()

"""Use only held turns and synthetic action receipts. No tools or jobs run."""
import threading
from types import SimpleNamespace
import unittest
from unittest.mock import patch

import tesolo_native as native
import test_tesolo_controls as controls


class Recovery(unittest.TestCase):
    setUp = controls.NativeCommandTests.setUp
    launch = controls.NativeCommandTests.launch
    complete = controls.NativeCommandTests.complete

    def start(self, receipt=True, mode="goal"):
        app = self.app
        app.command(f"/{mode} 4t work")
        app.drain()
        turn = app.turn
        row = dict(role="assistant", content="", tool_calls=[dict(id="example-action")])
        turn.messages.append(row)
        if receipt:
            turn.progress = native.CompletedTools(turn)
            turn.progress.rows = [row, dict(role="tool", content="synthetic output")]
        return turn

    def test_resume_same_action_keeps_its_completed_results_once(self):
        for mode in ("goal", "loop", "scheduler", "hillclimb"):
            with self.subTest(mode=mode):
                app = self.app = self.launch()
                original = self.start(mode=mode)
                self.complete("interrupted", "error")
                self.assertIsNone(app.turn)
                self.assertIs(app.retry_tools, original.progress)
                app.command(f"/{mode} resume")
                app.drain()
                self.assertIs(app.turn.progress, original.progress)
                self.assertEqual(str(app.turn.messages).count("synthetic output"), 1)
                self.assertIsNotNone(app.controls.active)
                self.complete("verified\n<!-- " + mode.upper() + "_BLOCKED: waiting -->")
                self.assertNotIn("synthetic output", str(app.book.messages))
                self.assertNotIn("synthetic output", app.book.path.read_text())
                self.assertNotIn(b"synthetic output", app.controls.cycles._file.read_bytes())
                self.assertIn("blocked", app.controls.cycles.summary())

    def test_partial_action_stays_paused_after_reopen_until_restart(self):
        app = self.app
        app.book.append("earlier", "reply")
        self.start(receipt=False)
        self.complete("part", "error")
        self.assertIn("/goal restart", str(app.transcript))
        for other in (app, self.launch("--resume", app.book.id)):
            for op in ("resume", "wake"):
                with self.assertRaisesRegex(ValueError, "/goal restart"):
                    other.command("/goal " + op)
                other.drain()
                self.assertIsNone(other.turn)
        self.assertEqual(len(self.sends), 1)
        app.command("/goal restart")
        app.drain()
        self.assertIsNotNone(app.turn)
        self.assertIn("turn 1", app.turn.messages[-1]["content"])
        self.assertIsNone(app.turn.progress)

    def test_toolset_changes_before_and_after_resume_cannot_replay(self):
        for before in (True, False):
            with self.subTest(before=before):
                app = self.app = self.launch()
                app.tool_mode = "on"
                box = SimpleNamespace(ready=threading.Event(), closed=threading.Event(),
                                      loading=False, close=lambda: None, prepare=lambda: None)
                with patch.object(native.toolsets, "ToolBox", return_value=box):
                    self.start()
                    self.complete("stopped", "length")
                    if not before:
                        app.command("/goal resume")
                    app.command("/tools off")
                    app.command("/tools on")
                    if before:
                        with self.assertRaisesRegex(ValueError, "/goal restart"):
                            app.command("/goal resume")
                    app.drain()
                    self.assertIsNone(app.turn)
                    self.assertIn("paused", app.controls.cycles.summary())

    def test_edit_after_actions_never_reuses_a_receipt_for_a_new_objective(self):
        app = self.app
        self.start()
        self.complete("partial", "error")
        app.command("/goal edit unrelated objective")
        with self.assertRaisesRegex(ValueError, "restart"):
            app.command("/goal resume")
        app.command("/goal restart")
        app.drain()
        self.assertEqual(app.active_prompt, "unrelated objective")
        self.assertNotIn("synthetic output", str(app.turn.messages))

    def test_plain_retry_can_use_the_receipt_without_resuming_a_paused_cycle(self):
        app = self.app
        turn = self.start()
        self.complete("partial", "error")
        app.command("/retry")
        self.assertIs(app.turn.progress, turn.progress)
        self.assertIsNone(app.controls.active)
        self.complete("done")
        self.assertIn("paused", app.controls.cycles.summary())
        with self.assertRaisesRegex(ValueError, "restart"):
            app.command("/goal resume")

    def test_timeout_reuses_confirmed_results_but_user_stop_releases_them(self):
        app = self.app
        turn = self.start()
        app.cancel(timeout=True)
        app.command("/goal resume")
        app.drain()
        self.assertIs(app.turn.progress, turn.progress)
        app.command("/stop")
        with self.assertRaisesRegex(ValueError, "restart"):
            app.command("/goal resume")

    def test_stopping_a_cli_turn_catches_final_tool_reports(self):
        provider = native.Provider("codex", "Fixture", "codex", "unused", self.projects)
        for stop in ("/stop", "/goal pause"):
            with self.subTest(stop=stop), patch.object(native.Provider, "from_args", return_value=provider):
                app = self.launch("--provider", "codex")
                app.command("/goal work")
                app.drain()
                turn = app.turn
                with patch.object(turn, "stop", side_effect=lambda: setattr(turn, "reported_tool", True)):
                    app.command(stop)
                app.key("F2")
                app.drain()
                self.assertIsNone(app.turn)
                with self.assertRaisesRegex(ValueError, "restart"):
                    app.command("/goal resume")
        self.assertEqual(len(self.sends), 2)

    def test_failed_pause_write_still_stops_the_active_turn(self):
        app = self.app
        app.command("/goal work")
        app.drain()
        turn = app.turn
        with patch.object(app.controls.cycles, "_db", side_effect=OSError("fixture")):
            with self.assertRaisesRegex(ValueError, "paused"):
                app.command("/goal pause")
        self.assertTrue(turn.cancelled.is_set())
        self.assertIsNone(app.turn)
        self.assertIsNone(app.controls.active)
        app.drain()
        self.assertEqual(len(self.sends), 1)

    def test_ordinary_errors_and_user_stop_keep_resume_available(self):
        app = self.app
        app.command("/goal task")
        app.drain()
        self.complete("partial", "error")
        app.command("/goal resume")
        app.drain()
        self.assertEqual(app.active_prompt, "task")
        app.command("/goal pause")
        app.command("/goal resume")
        app.drain()
        self.assertEqual(len(self.sends), 3)

    def test_scheduler_never_repeats_tool_actions_to_obtain_a_missing_wake(self):
        for reply in ("Change applied", "Updated\n<!-- SCHEDULER_WAKE: invalid -->"):
            with self.subTest(reply=reply):
                app = self.app = self.launch()
                self.start(mode="scheduler")
                count = len(self.sends)
                self.complete(reply)
                self.assertIsNone(app.turn)
                self.assertIn("paused", app.controls.cycles.summary())
                self.assertIn("/scheduler restart", str(app.transcript))
                self.clock += 3600
                app.drain()
                self.assertEqual(len(self.sends), count)
                with self.assertRaisesRegex(ValueError, "restart"):
                    app.command("/scheduler wake")
                app.command("/scheduler restart")
                app.drain()
                self.assertEqual(len(self.sends), count + 1)

    def test_scheduler_still_honors_a_valid_next_wake_after_tools(self):
        app = self.app
        self.start(mode="scheduler")
        self.complete("Checked\n<!-- SCHEDULER_WAKE: 1m -->")
        self.clock += 59
        app.drain()
        self.assertIsNone(app.turn)
        self.clock += 1
        app.drain()
        self.assertEqual(len(self.sends), 2)
        self.assertIsNone(app.turn.progress)


if __name__ == "__main__":
    unittest.main()

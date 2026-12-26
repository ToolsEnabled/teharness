"""Synthetic failures and user queue priority with a fake clock and held turns."""
import unittest

import tesolo_native as native
import test_tesolo_controls as controls


class CycleQueue(unittest.TestCase):
    setUp = controls.NativeCommandTests.setUp
    launch = controls.NativeCommandTests.launch
    complete = controls.NativeCommandTests.complete

    def start(self, tools=""):
        app = self.app
        app.command("/scheduler 4t check")
        app.drain()
        if tools:
            row = dict(role="assistant", tool_calls=[dict(id="held")])
            app.turn.messages.append(row)
            if tools == "confirmed":
                app.turn.progress = native.CompletedTools(app.turn)
                app.turn.progress.rows = [row, dict(role="tool", content="fixture result")]
        app.command("/queue first")
        app.command("/queue second")

    def test_error_queue_stays_paused_and_drains_only_after_retry(self):
        for tools in ("", "confirmed", "partial"):
            with self.subTest(tools=tools):
                app = self.app = self.launch()
                self.start(tools)
                count = len(self.sends)
                self.complete("stopped", "error")
                app.command("/queue edit 1 updated")
                app.command("/queue third")
                self.clock += 600
                app.drain()
                self.assertIsNone(app.turn)
                self.assertIn("paused", app.controls.cycles.summary())
                self.assertEqual(app.waiting, ["updated", "second", "third"])
                self.assertEqual(len(self.sends), count)
                if tools == "partial":
                    for command in ("/retry", "/scheduler resume"):
                        with self.assertRaises(ValueError):
                            app.command(command)
                    self.assertEqual(app.waiting, ["updated", "second", "third"])
                    app.command("/retry fresh")
                else:
                    app.command("/retry")
                self.assertEqual(app.active_prompt, "check")
                self.assertEqual(app.turn.progress is not None, tools == "confirmed")
                for expected in ("updated", "second", "third"):
                    self.complete("ok")
                    self.assertEqual(app.active_prompt, expected)
                self.complete("ok")
                self.assertIsNone(app.turn)
                self.assertEqual(len(self.sends), count + 4)
                self.assertIn("paused", app.controls.cycles.summary())

    def test_missing_wake_after_tools_allows_only_queued_human_work(self):
        app = self.app
        self.start("confirmed")
        self.complete("Updated")
        self.assertEqual(app.active_prompt, "first")
        self.complete("one")
        self.assertEqual(app.active_prompt, "second")
        self.complete("two")
        self.clock += 600
        app.drain()
        self.assertIn("paused", app.controls.cycles.summary())
        self.assertIsNone(app.turn)
        self.assertEqual(len(self.sends), 3)

    def test_failed_queue_preparation_holds_drafts_and_pauses_continuations(self):
        for mode in ("goal", "scheduler"):
            with self.subTest(mode=mode):
                app = self.app = self.launch()
                app.command(f"/{mode} 3t task")
                app.drain()
                count = len(self.sends)
                app.command("/queue check [image-aaaaaaaaaa]")
                app.command("/queue next")
                self.complete("step" if mode == "goal" else "step\n<!-- SCHEDULER_WAKE: 10s -->")
                self.clock += 60
                app.drain()
                self.assertEqual(app.held_drafts, ["check [image-aaaaaaaaaa]", "next"])
                self.assertIsNone(app.turn)
                self.assertIn("paused", app.controls.cycles.summary())
                self.assertEqual(len(self.sends), count)

    def test_waiting_queue_does_not_silently_rearm_after_resume_then_retry(self):
        app = self.app
        self.start()
        self.complete("stopped", "error")
        for action in ("resume", "wake", "restart"):
            app.command("/scheduler " + action)
            app.drain()
            self.assertIsNone(app.turn)
            self.assertIn("/queue edit", app.transcript[-1][1])
            self.assertIn("paused", app.controls.cycles.summary())
            self.assertEqual(app.waiting, ["first", "second"])
        app.command("/retry")
        self.complete("retry accepted")
        self.complete("first reply")
        self.complete("second reply")
        self.assertIsNone(app.turn)
        self.assertEqual(len(self.sends), 4)
        app.command("/scheduler resume")
        app.drain()
        self.assertEqual(app.active_prompt, "check")


if __name__ == "__main__":
    unittest.main()

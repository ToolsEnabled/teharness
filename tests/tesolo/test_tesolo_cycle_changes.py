"""Cycle controls with a fake clock. No timers, process launches or real work."""
import unittest

from tesolo_cycles import Cycles
import test_tesolo_controls as controls
from test_tesolo_cycles import FakeClock


class Timers(unittest.TestCase):
    def setUp(self):
        self.clock = FakeClock()
        self.jobs = Cycles(None, "chat", "slot", clock=self.clock)

    def finish(self, reply):
        job = self.jobs.poll("slot")
        self.assertIsNotNone(job)
        return self.jobs.finish(job.id, "done", reply)

    def test_delay_change_reschedules_the_pending_hillclimb(self):
        self.jobs.command("/hillclimb 5t 90d refine")
        self.finish("step")
        self.clock.advance(2)
        self.jobs.command("/hillclimb 5d")
        self.clock.advance(4.9)
        self.assertIsNone(self.jobs.poll("slot"))
        self.clock.advance(.1)
        self.finish("more")
        self.jobs.command("/hillclimb --delay 30s")
        self.clock.advance(5)
        self.assertIsNone(self.jobs.poll("slot"))
        self.jobs.command("/hillclimb 0d")
        self.finish("updated")

    def test_extending_a_scheduler_preserves_the_requested_wake(self):
        self.jobs.command("/scheduler 5m check")
        self.assertIn("outside", self.finish("<!-- SCHEDULER_WAKE: 20m | planned window -->"))
        self.clock.advance(60)
        status = self.jobs.command("/scheduler 30m")
        self.assertNotIn("outside", status)
        self.assertIn("planned window", status)
        self.clock.advance(239)
        self.assertIsNone(self.jobs.poll("slot"))
        self.clock.advance(1)
        self.assertIsNone(self.jobs.poll("slot"))
        self.clock.advance(900)
        self.finish("<!-- SCHEDULER_DONE -->")

    def test_shortening_a_scheduler_does_not_advertise_an_impossible_wake(self):
        self.jobs.command("/scheduler 30m check")
        self.finish("<!-- SCHEDULER_WAKE: 20m -->")
        self.assertNotIn("next ", self.jobs.command("/scheduler 5m"))
        self.assertNotIn("next ", self.jobs.summary())
        self.clock.advance(300)
        self.assertIsNone(self.jobs.poll("slot"))
        self.assertIn("Time limit", self.jobs.command("/scheduler"))

    def test_resume_does_not_bypass_the_next_loop_time(self):
        self.jobs.command("/loop 30s 3t check")
        self.finish("one")
        self.clock.advance(2)
        self.jobs.command("/loop resume")
        self.assertIsNone(self.jobs.poll("slot"))
        self.clock.advance(28)
        self.finish("two")
        self.jobs.command("/loop wake")
        self.finish("three")
        self.assertIsNone(self.jobs.poll("slot"))

    def test_prepare_loop_settings_one_at_a_time(self):
        self.jobs.command("/loop 5m")
        self.jobs.command("/loop 3t")
        self.assertIn("5m", self.jobs.command("/loop status"))
        self.jobs.command("/loop check")
        self.finish("one")
        self.clock.advance(300)
        self.finish("two")
        self.clock.advance(300)
        self.finish("three")
        self.clock.advance(600)
        self.assertIsNone(self.jobs.poll("slot"))


class Running(unittest.TestCase):
    setUp = controls.NativeCommandTests.setUp
    launch = controls.NativeCommandTests.launch
    complete = controls.NativeCommandTests.complete

    def test_repeat_resume_and_wake_never_cancel_or_duplicate_a_live_turn(self):
        for command in ("goal", "loop", "scheduler", "hillclimb"):
            with self.subTest(command=command):
                app = self.launch()
                app.command(f"/{command} 3t current task")
                app.drain()
                old = app.turn
                active = app.controls.active
                self.assertTrue(active)
                app.command("/queue user followup")
                count = len(self.sends)
                for verb in ("resume", "wake", "resume 5t"):
                    app.command(f"/{command} {verb}")
                    app.drain()
                    self.assertIs(app.turn, old)
                    self.assertIs(app.controls.active, active)
                    self.assertTrue(app.controls.cycles.owns(active.id))
                    self.assertEqual(app.waiting, ["user followup"])
                    self.assertEqual(len(self.sends), count)

    def test_explicit_restart_replaces_a_live_turn_and_late_events_are_ignored(self):
        app = self.app
        app.command("/goal 3t old objective")
        app.drain()
        previous = app.token
        app.command("/goal restart")
        app.drain()
        self.assertIsNot(app.token, previous)
        self.assertEqual(len(self.sends), 2)
        app.events.put((previous, "error", "obsolete signal"))
        app.drain()
        self.assertIsNotNone(app.turn)
        self.assertNotIn("obsolete signal", str(app.transcript))

    def test_paused_delay_edit_never_resumes_without_a_user_action(self):
        app = self.app
        app.command("/hillclimb 3t 10d work")
        app.drain()
        self.complete("one")
        app.command("/hillclimb pause")
        app.command("/hillclimb 0d")
        self.clock += 200
        app.drain()
        self.assertIsNone(app.turn)
        app.command("/hillclimb resume")
        app.drain()
        self.assertIsNotNone(app.turn)


if __name__ == "__main__":
    unittest.main()

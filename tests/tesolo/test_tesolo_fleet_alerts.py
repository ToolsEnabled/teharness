"""Fleet completion-alert surfacing checks. No real network, watcher or user data."""
import json
import os
import tempfile
import threading
import time
import unittest
from pathlib import Path
from unittest.mock import patch

import tesolo_native as t


def alert_line(node, status, name=None):
    return json.dumps({"product": "qwen-fleet-v4", "kind": "task-status", "nodeId": node,
                       "name": name, "status": status, "taskRevision": 1,
                       "at": "2026-12-14T16:00:00Z", "completedAt": None, "summary": "done"})


class TestFleetAlerts(unittest.TestCase):
    def app(self):
        a = t.App(t.parser().parse_args(["--ephemeral"]))
        self.addCleanup(lambda: a.lens.close())
        return a

    def state(self):
        a = self.app()
        root = Path(tempfile.mkdtemp())
        self.addCleanup(lambda: __import__("shutil").rmtree(root, ignore_errors=True))
        with patch.object(t, "theme_home", return_value=root):
            yield a, root

    def test_dirs_orders_shared_root_and_sessions(self):
        gen = self.state()
        a, root = next(gen)
        shared = root / "fleet-v4" / "alerts"
        session = root / "fleet-v4-sessions" / "s1" / "alerts"
        shared.mkdir(parents=True)
        session.mkdir(parents=True)
        dirs = a._fleet_alerts_dirs()
        self.assertIn(shared, dirs)
        self.assertIn(session, dirs)

    def test_worker_ids_cannot_cross_between_tesolo_sessions(self):
        gen = self.state()
        a, root = next(gen)
        scope = "1"*32
        a.controls.state.update(fleet=True, fleet_scope=scope)
        for key, status in ((scope, "failed"), ("2"*32, "completed")):
            alerts = root / "fleet-v4-sessions" / ("tesolo-"+key) / "alerts"
            alerts.mkdir(parents=True)
            (alerts / "fleet-alerts.ndjson").write_text(alert_line("qf-2", status)+"\n")
        with patch.object(t, "theme_home", return_value=root):
            self.assertEqual(a._read_fleet_alerts(), ["❌ qf-2 failed"])

    def test_pending_wakes_cannot_cross_a_chat_switch(self):
        a=self.app()
        a._fleet_wake_pending.append("qf-2 failed")
        a.new()
        self.assertEqual(a._fleet_wake_pending,[])

    def test_reads_new_lines_once(self):
        gen = self.state()
        a, root = next(gen)
        alerts = root / "fleet-v4" / "alerts"
        alerts.mkdir(parents=True)
        path = alerts / "fleet-alerts.ndjson"
        path.write_text(alert_line("qf-158", "completed", "theory-weld-gaps") + "\n")
        a._fleet_alerts_booted = True  # past the launch backlog cap
        with patch.object(t, "theme_home", return_value=root):
            first = a._read_fleet_alerts()
            again = a._read_fleet_alerts()
        self.assertEqual(first, ["✅ qf-158 theory-weld-gaps completed"])
        self.assertEqual(again, [])

    def test_failed_and_held_glyphs_and_malformed(self):
        gen = self.state()
        a, root = next(gen)
        alerts = root / "fleet-v4" / "alerts"
        alerts.mkdir(parents=True)
        (alerts / "fleet-alerts.ndjson").write_text(
            alert_line("qf-146", "failed") + "\n" + alert_line("qf-160", "held") + "\nnot-json\n")
        a._fleet_alerts_booted = True
        with patch.object(t, "theme_home", return_value=root):
            fresh = a._read_fleet_alerts()
        self.assertEqual(fresh[0], "❌ qf-146 failed")
        self.assertEqual(fresh[1], "⏸️ qf-160 held")
        self.assertTrue(fresh[2].startswith("• fleet alert: not-json"))

    def test_missing_dirs_are_silent(self):
        gen = self.state()
        a, root = next(gen)
        with patch.object(t, "theme_home", return_value=root):
            self.assertEqual(a._read_fleet_alerts(), [])
            a._fleet_alerts_poll()
            time.sleep(0.5)
        self.assertEqual(a.transcript.count("Fleet"), 0)

    def test_poll_appends_to_transcript_and_throttles(self):
        gen = self.state()
        a, root = next(gen)
        alerts = root / "fleet-v4" / "alerts"
        alerts.mkdir(parents=True)
        (alerts / "fleet-alerts.ndjson").write_text(alert_line("qf-159", "completed") + "\n")
        with patch.object(t, "theme_home", return_value=root):
            a._fleet_alerts_booted = True
            a._fleet_alerts_at = -15.
            a._fleet_alerts_poll()
            for _ in range(100):
                if any(speaker == "Fleet" for speaker, _ in a.transcript):
                    break
                time.sleep(0.02)
            self.assertTrue(any(speaker == "Fleet" and "✅ qf-159 completed" in text
                                for speaker, text in a.transcript))
            # Throttle: an immediate second poll must not start another reader.
            a._fleet_alerts_poll()
            self.assertTrue(a._fleet_alerts_busy or time.monotonic() - a._fleet_alerts_at < 5.)

    def test_seen_set_is_bounded(self):
        gen = self.state()
        a, root = next(gen)
        alerts = root / "fleet-v4" / "alerts"
        alerts.mkdir(parents=True)
        lines = "\n".join(alert_line(f"qf-{i}", "completed") for i in range(5000)) + "\n"
        (alerts / "fleet-alerts.ndjson").write_text(lines)
        with patch.object(t, "theme_home", return_value=root):
            fresh = a._read_fleet_alerts()
        # Boot poll is capped at the 10 newest; nothing is re-announced after.
        self.assertEqual(len(fresh), 10)
        a._fleet_alerts_booted = True
        self.assertEqual(a._read_fleet_alerts(), [])

    def test_seen_set_trims_past_hard_cap(self):
        gen = self.state()
        a, root = next(gen)
        alerts = root / "fleet-v4" / "alerts"
        alerts.mkdir(parents=True)
        lines = "\n".join(alert_line(f"qf-{i}", "completed") for i in range(70000)) + "\n"
        (alerts / "fleet-alerts.ndjson").write_text(lines)
        with patch.object(t, "theme_home", return_value=root):
            a._read_fleet_alerts()
        self.assertLessEqual(len(a._fleet_alerts_seen), 32768)

    def test_boot_poll_caps_backlog_at_ten(self):
        gen = self.state()
        a, root = next(gen)
        alerts = root / "fleet-v4" / "alerts"
        alerts.mkdir(parents=True)
        lines = "\n".join(alert_line(f"qf-{i}", "completed") for i in range(25)) + "\n"
        (alerts / "fleet-alerts.ndjson").write_text(lines)
        with patch.object(t, "theme_home", return_value=root):
            fresh = a._read_fleet_alerts()
        self.assertEqual(len(fresh), 10)
        self.assertIn("qf-24", fresh[-1])

    def test_fleet_wake_triggers_chief_turn_when_idle_and_fleet_active(self):
        with tempfile.TemporaryDirectory() as tmp:
            with patch.object(t, "HOME", Path(tmp)), patch.object(t, "theme_home", return_value=Path(tmp)), \
                    patch.object(t.LiveSession, "start"), patch.object(t, "later"):
                a = t.App(t.parser().parse_args(["--tools", "on"]))
                self.addCleanup(lambda: a.lens and a.lens.close())
                self.addCleanup(a.controls.close)
                self.assertEqual(a.effort, "high")
                self.assertFalse(a.controls.state.get("fleet"))
                a.controls.state["fleet"] = True
                alerts = Path(tmp) / "fleet-v4" / "alerts"
                alerts.mkdir(parents=True)
                (alerts / "fleet-alerts.ndjson").write_text(alert_line("qf-200", "completed", "math-probe") + "\n")
                a._fleet_alerts_booted = True
                a._fleet_alerts_at = -15.
                a._fleet_alerts_poll()
                for _ in range(100):
                    if a._fleet_wake_pending:
                        break
                    time.sleep(0.02)
                self.assertTrue(a._fleet_wake_pending)
                a._fleet_wake_at = time.monotonic() - 3.0
                began = []
                with patch.object(a, "begin", side_effect=lambda p: began.append(p)):
                    a._drain_fleet_wake()
                self.assertEqual(len(began), 1)
                self.assertIn("[TEHarness wake: fleet-alert]", began[0])
                self.assertIn("qf-200 math-probe completed", began[0])

    def test_effort_persistent_sets_autonomous_xhigh_and_header_label(self):
        a = self.app()
        a.command("/effort persistent")
        self.assertTrue(a.persistent_effort)
        self.assertEqual(a.effort, "xhigh")
        self.assertIn("persistent", a.header(120).text)
        a.command("/effort high")
        self.assertFalse(a.persistent_effort)
        self.assertEqual(a.effort, "high")


if __name__ == "__main__":
    unittest.main()

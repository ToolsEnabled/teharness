"""The chat context meter reads the live prompt fill against the slot's context ceiling."""
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

import tesolo_native as t


class ContextMeterTests(unittest.TestCase):
    def app(self):
        with tempfile.TemporaryDirectory() as temp:
            pass
        a = t.App(t.parser().parse_args(["--ephemeral", "--tools", "off"]))
        self.addCleanup(lambda: a.lens and a.lens.close())
        return a

    def test_meter_is_empty_without_usage_or_capacity(self):
        a = self.app()
        a.metrics = {}
        self.assertEqual(a.context_meter(), "")
        a.metrics = {"prompt_tokens": 12000}
        with patch.object(t.runtime, "_slot", return_value={}):
            self.assertEqual(a.context_meter(), "")

    def test_meter_shows_used_over_total_with_percent(self):
        a = self.app()
        a.metrics = {"prompt_tokens": 16384}
        with patch.object(t.runtime, "_slot", return_value={"ctx": 65536, "instance_slots": 1}):
            self.assertEqual(a.context_meter(), "ctx 16K/64K 25%")

    def test_meter_caps_at_one_hundred_percent(self):
        a = self.app()
        a.metrics = {"prompt_tokens": 100000}
        with patch.object(t.runtime, "_slot", return_value={"ctx": 65536, "instance_slots": 1}):
            self.assertIn("100%", a.context_meter())

    def test_meter_reads_the_compactor_event_while_waiting_for_the_model(self):
        a=self.app()
        with patch.object(t,"later"),patch.object(t.runtime,"_slot",return_value={"ctx":65536}):
            a.begin("check context")
            a.metrics={"prompt_tokens":49152}
            a.events.put((a.token,"compacted",dict(estimated_tokens=16384,omitted_batches=3,
                                                   folded_outputs=0,ceiling=57344)))
            a.drain()
            self.assertEqual(a.context_meter(),"ctx 16K/64K 25%")

    def test_activity_bar_includes_the_meter_when_ready(self):
        a = self.app()
        a.metrics = {"prompt_tokens": 16384}
        with patch.object(t.runtime, "_slot", return_value={"ctx": 65536, "instance_slots": 1}):
            row = a.activity(120, a.lens.snapshot())
        self.assertIn("ctx 16K/64K 25%", row.text)

    def test_bottom_strip_renders_visual_rectangle_context_bar_without_session_id(self):
        a = self.app()
        a.metrics = {"prompt_tokens": 16384}
        with patch.object(t.runtime, "_slot", return_value={"ctx": 65536, "instance_slots": 1}):
            bar = a.context_bar()
            hdr = a.header(140).text
            rows = [r.text for r in a.draw(140, 24)]
        self.assertEqual(bar, "[▮▮▯▯▯▯]")
        self.assertTrue(any("[▮▮▯▯▯▯]" in r for r in rows))
        self.assertNotIn(a.book.id, hdr)


if __name__ == "__main__":
    unittest.main()

"""Regressions for TEGPU 2-minute idle price display refresh and line-diff FramePainter."""
import sys as _im_sys
from pathlib import Path as _im_Path
_IM_ROOT = _im_Path(__file__).resolve().parents[2] / 'instance-manager'
for _p in (str(_IM_ROOT), str(_IM_ROOT / 'cli'), str(_im_Path(__file__).resolve().parent)):
    if _p not in _im_sys.path:
        _im_sys.path.insert(0, _p)
import contextlib
import io
import time
import unittest
from unittest.mock import Mock, patch

from cli import tegpu_nebius as cloud
from cli import tegpu_terminal as ui


SAMPLE = cloud.Offer(
    "L40S", "gpu-l40s-a", "1gpu-8vcpu-32gb", 48, 1.82, "eu-north1", 2, "proj-1", disk=0.01,
)


class FramePainterTests(unittest.TestCase):
    def test_first_paint_full_clear_then_line_diff_only(self):
        p = ui.FramePainter()
        f1 = "\033[2J\033[Hline-a\r\nline-b\r\nline-c"
        out1 = p.render_patch(f1, size=(120, 36))
        self.assertIn("\033[2J", out1)
        # Identical frame emits nothing at all.
        self.assertEqual(p.render_patch(f1, size=(120, 36)), "")
        # Single changed line emits only that row, with zero full-screen clear.
        f2 = "\033[2J\033[Hline-a\r\nline-B-new\r\nline-c"
        out2 = p.render_patch(f2, size=(120, 36))
        self.assertNotIn("\033[2J", out2)
        self.assertIn("\033[2;1Hline-B-new", out2)
        self.assertNotIn("line-a", out2)
        self.assertNotIn("line-c", out2)
        # Resize forces a full clear.
        out3 = p.render_patch(f2, size=(100, 30))
        self.assertIn("\033[2J", out3)


class PickerIdleThrottleTests(unittest.TestCase):
    def test_constants_keep_30s_feed_and_120s_display_refresh(self):
        self.assertEqual(cloud.REFRESH_SECONDS, 30)
        self.assertEqual(cloud.DISPLAY_REFRESH_SECONDS, 120)

    def test_idle_picker_waits_120s_and_skips_redraw_when_offers_unchanged(self):
        design = Mock(MOUSE_ON="", MOUSE_OFF="", MOVES=())
        design.FramePainter = ui.FramePainter
        design.size.return_value = (120, 36)
        design.pointer.side_effect = lambda key, _: key
        design.display_changed.return_value = False
        mono = [1000.0]
        wall = [1000.0]
        calls = []
        drawn = []

        def fetch(read):
            calls.append(mono[0])
            rows = cloud.Offers()
            rows.append(SAMPLE)
            rows.checked = f"2026-12-19T23:00:{len(calls):02d}Z"
            rows.observed = wall[0]
            rows.expires = mono[0] + cloud.REFRESH_SECONDS
            return rows

        def frame(d, rows, index, as_of, nav, *args, **kwargs):
            nav["_size"] = (120, 36)
            drawn.append((len(calls), as_of, bool(rows)))
            return f"\033[2J\033[Hheader {as_of}\r\nrow {rows[0].price if rows else 'none'}"

        steps = iter([
            (0.0, None),     # initial load completes
            (45.0, None),    # past 30s REFRESH_SECONDS -> must NOT blank or refresh!
            (95.0, None),    # still under 120s -> must NOT refresh!
            (125.0, None),   # past 120s -> triggers 2nd fetch with identical offer
            (126.0, None),   # 2nd fetch completes -> unchanged offer => NO redraw!
            (127.0, "q"),
        ])

        def read_key(*args):
            try:
                dt, k = next(steps)
            except StopIteration:
                return "q"
            mono[0] = 1000.0 + dt
            wall[0] = 1000.0 + dt
            time.sleep(0.02)
            return k

        design.read_key.side_effect = read_key
        buf = io.StringIO()
        with (
            patch.object(cloud.time, "monotonic", side_effect=lambda: mono[0]),
            patch.object(cloud.time, "time", side_effect=lambda: wall[0]),
            patch.object(cloud, "gpu_frame", side_effect=frame),
            patch.object(cloud.sys, "stdin", Mock()),
            patch("termios.tcgetattr", return_value=[]),
            patch("termios.tcsetattr"),
            patch("tty.setraw"),
            contextlib.redirect_stdout(buf),
        ):
            with self.assertRaises(SystemExit):
                cloud.gpu_picker(design, fetch)

        self.assertEqual(len(calls), 2, f"Expected 2 fetches (t=0, t=125), got {calls}")
        self.assertGreaterEqual(calls[1] - calls[0], 120.0)
        # Only initial frames before offers + 1 frame with offers; identical 2nd fetch drew nothing new.
        populated_frames = [d for d in drawn if d[2]]
        self.assertEqual(len(populated_frames), 1, f"Unchanged 120s refresh must not redraw: {populated_frames}")


if __name__ == "__main__":
    unittest.main()

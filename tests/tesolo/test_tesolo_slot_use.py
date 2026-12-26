"""The Instance Manager's first screen shows how full each GPU is.

Desktop: requests running now out of its slots, anyone waiting, and who holds it. Live Colab slots: windows
attached out of windows allowed. A roomy pane gives each provider a row; a short one keeps a strip of chips,
where open slots that are neighbours share one chip. Every name here is invented.
"""
import re
import unittest

import tesolo_design as design

ANSI = re.compile(r"\x1b\[[0-9;?]*[A-Za-z]")


def card(cid, title, vram, ram, speed, rate, live=False):
    price = {"rate_cu_hr": rate, "source": "local" if cid == "desktop" else "list", "live_now": live, "eligible": True,
             "cost_short": f"{rate:g} CU/h", "cost_wide": f"{rate:g} CU/h", "usd_short": "—"}
    if cid != "desktop":
        price.update(profile="alpha", account_rate=rate if live else None, balance=120.0, checked="12:00:00",
                     assignments=0, reason="measured", active_targets=[], other_burning=[], local_slots=[],
                     external_targets=[], external_count=0)
    return {"id": cid, "title": title, "compact_title": title, "subtitle": f"{vram:g} GB", "cost": f"{rate:g} CU/hr",
            "cost_short": f"{rate:g} CU/hr", "vram_gib": vram, "ram_gib": ram, "bw_gbs": 300.0, "cu_low": rate,
            "cu_high": rate, "lock_quant": None, "lock_engram": None, "default_preset": cid + "-default",
            "defaults": {"quant": "Q4", "engram": "cpu", "ctx": 65536, "kv_type": "f16", "slots": 4, "subagents": 2,
                         "spawn_depth": 1, "depth": "1", "parent_comp": 52000, "child_comp": 18000},
            "speed": speed, "price": price}


CARDS = [card("desktop", "Desktop · Local GPU", 16.0, 32.0, 120, 0), card("t4", "T4 High-RAM", 15.0, 51.0, 38, 1.3, True),
         card("a100", "A100 80 GB", 80.0, 167.0, 176, 9.0)]
ACCOUNT = {"profile": "alpha", "profile_mode": "auto", "authenticated": True, "balance_cu": 120.0, "rate_cu_hr": 1.3}


def empty_slot(n):
    return {"slot": n, "active": False, "healthy": False, "launch_active": None, "target": "", "profile": "",
            "instance_slots": 0, "bound_windows": [], "bound_window_count": 0, "free_instance_slots": 0}


def live_slot(n, used, allowed):
    return {**empty_slot(n), "active": True, "healthy": True, "target": "t4", "profile": "alpha",
            "instance_slots": allowed, "bound_window_count": used, "free_instance_slots": allowed - used}


def desk(**over):
    base = {"slot": 0, "target": "desktop", "active": True, "healthy": True, "instance_slots": 8,
            "bound_windows": [], "bound_window_count": 0, "free_instance_slots": 8}
    return {**base, **over}


def holders(*kinds):
    return [{"window_id": f"{k}:{i}", "window_pid": 0, "owner": f"{k}@host", "kind": k, "label": f"{k} job {i}"}
            for i, k in enumerate(kinds)]


def screen(cols=118, rows=34, slots=None, desktop=None, rentals=()):
    state = {"params": {"target": "desktop"}, "toast": "", "toast_until": 0.0, "status_loaded": True,
             "nebius_picker": True, "status": {"ok": True}, "rentals": list(rentals), "price_loading": False,
             "colab_accounts": [{"key": "alpha", "authenticated": True, "balance_cu": 120.0,
                                 "eligible_gpus": ["T4", "A100"], "running": 0}]}
    view = design.Manager(cols, rows, "dark", state, "hw:desktop")
    out = view.select(CARDS, ACCOUNT, slots or {n: empty_slot(n) for n in range(1, 9)},
                      desk() if desktop is None else desktop, [], [], None)
    text = out if isinstance(out, str) else "\n".join(out)
    return [ANSI.sub("", line) for line in text.replace("\r", "").split("\n")], text


def line_with(lines, needle):
    return next((line for line in lines if needle in line), "")


def provider_row(lines, name):
    """The row of the first screen that starts with this provider's name (roomy panes give each one a row)."""
    return next((line for line in lines if line.strip().startswith(name + "  ")), "")


class SlotUseScreen(unittest.TestCase):
    def test_desktop_row_shows_running_waiting_and_holders(self):
        lines, _ = screen(desktop=desk(busy_slots=7, max_slots=8, queued_requests=1,
                                       bound_windows=holders("batch_worker", "batch_worker", "batch_worker", "review")))
        row = provider_row(lines, "Desktop")
        self.assertIn("███████─", row)
        self.assertIn("7 of 8 slots in use · 1 waiting", row)
        self.assertIn("batch worker ×3", row)
        self.assertIn("review job 3", row)

    def test_nobody_waiting_is_not_mentioned(self):
        lines, _ = screen(desktop=desk(busy_slots=2, max_slots=8, queued_requests=0))
        row = provider_row(lines, "Desktop")
        self.assertIn("2 of 8 slots in use", row)
        self.assertNotIn("waiting", row)

    def test_a_full_desktop_is_drawn_as_a_warning(self):
        lines, raw = screen(desktop=desk(busy_slots=8, max_slots=8, queued_requests=3))
        self.assertIn("8 of 8 slots in use · 3 waiting", provider_row(lines, "Desktop"))
        warn = design.Manager(118, 34, "dark", {"params": {"target": "desktop"}, "toast": "", "toast_until": 0.0}, "").fg["warn"]
        self.assertIn(warn, raw.split("8 of 8 slots in use")[0].split("Desktop")[-1])
        _, raw = screen(cols=92, rows=24, desktop=desk(busy_slots=8, max_slots=8, queued_requests=3))
        self.assertIn(warn, raw.split("8/8 in use")[0].split("Desktop")[-1])

    def test_without_a_scheduler_reading_the_holders_are_counted(self):
        lines, _ = screen(desktop=desk(instance_slots=4, bound_windows=holders("review", "review")))
        self.assertIn("2 of 4 slots in use", provider_row(lines, "Desktop"))
        lines, _ = screen(rows=27, desktop=desk(instance_slots=4, bound_windows=holders("review", "review")))
        self.assertIn("Desktop  Live · 2/4 in use", line_with(lines, "Desktop  Live"))

    def test_no_reading_and_no_holders_shows_no_count(self):
        lines, _ = screen(desktop=desk())
        row = provider_row(lines, "Desktop")
        self.assertIn("Live", row)
        self.assertNotIn("of 8", row)
        lines, _ = screen(rows=27, desktop=desk())
        self.assertNotIn("/8", line_with(lines, "Desktop  Live"))

    def test_a_desktop_that_is_off_shows_no_slot_use(self):
        for rows in (34, 27):
            lines, _ = screen(rows=rows, desktop=desk(healthy=False, active=False, busy_slots=3, max_slots=8))
            row = line_with(lines, "Desktop  ")
            self.assertTrue("On demand" in row or "starts on demand" in row, row)
            self.assertNotIn("in use", row)
            self.assertNotIn("X  Stop", row)

    def test_live_colab_slot_shows_windows_used(self):
        slots = {n: empty_slot(n) for n in range(1, 9)}
        slots[2] = live_slot(2, 1, 2)
        lines, _ = screen(slots=slots)
        row = provider_row(lines, "Colab")
        self.assertIn("Colab 2  T4 live [alpha] · 1/2 in use", row)
        self.assertIn("7 more can start", row)

    def test_on_a_short_pane_open_neighbours_share_a_chip(self):
        slots = {n: empty_slot(n) for n in range(1, 9)}
        slots[2] = live_slot(2, 1, 2)
        lines, _ = screen(rows=27, slots=slots)
        strip = " ".join(line for line in lines if "Colab " in line)
        self.assertIn("Colab 2  T4 live [alpha] · 1/2 in use", strip)
        self.assertIn("Colab 1  Not started", strip)
        self.assertIn("Colab 3–8  Not started", strip)
        self.assertNotIn("Colab 4  Not started", strip)

    def test_all_open_slots_are_counted_and_every_number_is_covered(self):
        lines, _ = screen()
        self.assertIn("No Colab GPU running", provider_row(lines, "Colab"))
        lines, _ = screen(rows=27)
        self.assertIn("Colab 1–8  Not started", line_with(lines, "Colab 1"))

    def test_short_pane_keeps_the_count_on_the_chip_and_drops_the_extra_line(self):
        lines, _ = screen(cols=92, rows=24, desktop=desk(busy_slots=7, max_slots=8, queued_requests=1))
        self.assertIn("Live · 7/8 in use", line_with(lines, "Desktop  Live"))
        self.assertEqual(line_with(lines, "Desktop slots"), "")

    def test_no_line_is_wider_than_the_pane_at_any_size(self):
        full = desk(busy_slots=8, max_slots=8, queued_requests=12,
                    bound_windows=holders(*["a_very_long_kind_name_for_a_worker"] * 5, "review", "other"))
        slots = {n: (live_slot(n, 2, 2) if n in (1, 4, 5) else empty_slot(n)) for n in range(1, 9)}
        for cols in (40, 56, 72, 92, 118, 150, 200):
            for rows in (16, 22, 27, 28, 34, 50):
                lines, _ = screen(cols=cols, rows=rows, slots=slots, desktop=full)
                self.assertLessEqual(len(lines), rows, (cols, rows))
                for line in lines:
                    self.assertLessEqual(design.cells(line), cols, (cols, rows, line))


class SlotUseHelpers(unittest.TestCase):
    def test_slot_use_needs_both_numbers(self):
        self.assertEqual(design.slot_use(3, 8), (3, 8))
        self.assertEqual(design.slot_use("3", "8"), (3, 8))
        self.assertEqual(design.slot_use(11, 8), (8, 8))
        self.assertEqual(design.slot_use(0, 8), (0, 8))
        for used, total in ((None, 8), (3, None), (3, 0), ("x", 8), (3, "")):
            self.assertIsNone(design.slot_use(used, total), (used, total))

    def test_slot_runs_groups_neighbours_of_three_or_more(self):
        self.assertEqual(design.slot_runs([1, 2, 3, 4, 5, 6, 7, 8]), [[1, 2, 3, 4, 5, 6, 7, 8]])
        self.assertEqual(design.slot_runs([1, 3, 4, 5, 8]), [[1], [3, 4, 5], [8]])
        self.assertEqual(design.slot_runs([2, 3, 6, 7]), [[2], [3], [6], [7]])
        self.assertEqual(design.slot_runs([]), [])

    def test_holder_groups_counts_kinds_and_names_single_holders(self):
        got = design.holder_groups(holders("batch_worker", "review", "batch_worker") + [{"window_pid": 4242}])
        self.assertEqual(got, ["batch worker ×2", "review job 1", "TESolo window"])

    def test_holder_list_fits_names_then_counts_the_rest(self):
        names = ["alpha team", "beta team", "gamma team"]
        self.assertEqual(design.holder_list(names, 80), "alpha team · beta team · gamma team")
        self.assertEqual(design.holder_list(names, 22), "alpha team · +2")
        self.assertEqual(design.holder_list(names, 9), "3 holding")
        self.assertEqual(design.holder_list(names, 4), "")
        self.assertEqual(design.holder_list([], 40), "")


def checking_screen():
    """The first screen while the Colab usage reading is still on its way (no rate known yet)."""
    cards = [dict(c, price=dict(c["price"], account_rate=None, checked=None)) for c in CARDS]
    state = {"params": {"target": "desktop"}, "toast": "", "toast_until": 0.0, "status_loaded": True,
             "nebius_picker": True, "status": {"ok": True}, "rentals": [], "price_loading": True,
             "colab_accounts": []}
    view = design.Manager(118, 34, "dark", state, "hw:desktop")
    out = view.select(cards, ACCOUNT, {n: empty_slot(n) for n in range(1, 9)}, desk(), [], [], None)
    text = out if isinstance(out, str) else "\n".join(out)
    return [ANSI.sub("", line) for line in text.replace("\r", "").split("\n")]


class OneWordForSlotUse(unittest.TestCase):
    """Step 8: every row counts slots the same way, and empty Colab places are not called slots."""

    def test_no_row_calls_slots_free_open_busy_or_held(self):
        slots = {n: empty_slot(n) for n in range(1, 9)}
        slots[2] = live_slot(2, 1, 2)
        lines, _ = screen(slots=slots, desktop=desk(busy_slots=3, max_slots=8))
        top = "\n".join(lines[:next(i for i, line in enumerate(lines) if "VRAM" in line)])
        for word in ("slots open", "slots free", "slots busy", "slots held", " used"):
            self.assertNotIn(word, top)
        self.assertIn("3 of 8 slots in use", top)
        self.assertIn("1/2 in use", top)

    def test_checking_is_said_once(self):
        lines = checking_screen()
        self.assertEqual(sum("Checking Colab usage" in line for line in lines), 1, lines)
        self.assertFalse(any("Waiting for Colab" in line for line in lines), lines)

    def test_a_running_desktop_says_what_enter_does(self):
        lines, _ = screen(desktop=desk(busy_slots=7, max_slots=8))
        self.assertTrue(any("Enter shows its settings before you join" in line for line in lines), lines)
        lines, _ = screen(desktop=desk(healthy=False, active=False))
        self.assertFalse(any("before you join" in line for line in lines))

    def test_attach_rows_count_slots_in_use(self):
        state = {"params": {"target": "desktop"}, "toast": "", "toast_until": 0.0, "status_loaded": True,
                 "nebius_picker": True, "status": {"ok": True}, "rentals": [], "price_loading": False,
                 "colab_accounts": []}
        slots = {n: empty_slot(n) for n in range(1, 9)}
        slots[3] = live_slot(3, 1, 4)
        view = design.Manager(118, 34, "dark", state, "hw:desktop")
        out = view.select(CARDS, ACCOUNT, slots, desk(), [dict(slots[3])], [], None)
        text = ANSI.sub("", out if isinstance(out, str) else "\n".join(out))
        self.assertIn("Attach to Colab 3  ·  T4  ·  1 of 4 slots in use", text)
        self.assertNotIn("free", text.split("Attach to Colab 3")[1].split("\n")[0])

    def test_colab_gpus_running_elsewhere_are_counted(self):
        state = {"params": {"target": "desktop"}, "toast": "", "toast_until": 0.0, "status_loaded": True,
                 "nebius_picker": True, "status": {"ok": True}, "rentals": [], "price_loading": False,
                 "colab_accounts": [{"key": "alpha", "authenticated": True, "balance_cu": 120.0, "running": 1},
                                    {"key": "beta", "authenticated": True, "balance_cu": 0.0, "eligible_gpus": ["T4"], "running": 1}]}
        view = design.Manager(118, 34, "dark", state, "hw:desktop")
        out = view.select(CARDS, ACCOUNT, {n: empty_slot(n) for n in range(1, 9)}, desk(), [], [], None)
        lines = [ANSI.sub("", line) for line in (out if isinstance(out, str) else "\n".join(out)).split("\n")]
        self.assertIn("None started here · 2 running elsewhere", provider_row(lines, "Colab"))
        slots = {n: empty_slot(n) for n in range(1, 9)}
        slots[2] = live_slot(2, 1, 2)
        view = design.Manager(118, 34, "dark", state, "hw:desktop")
        out = view.select(CARDS, ACCOUNT, slots, desk(), [], [], None)
        row = provider_row([ANSI.sub("", line) for line in (out if isinstance(out, str) else "\n".join(out)).split("\n")], "Colab")
        self.assertIn("7 more can start", row)
        self.assertNotIn("elsewhere", row)


if __name__ == "__main__":
    unittest.main()

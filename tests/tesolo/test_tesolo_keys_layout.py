"""The Instance Manager's keys and screens explain themselves.

Each key has one meaning. The key list is grouped by purpose and only lists keys that work where the screen is
shown. A roomy first screen gives each provider one row with its keys at the end of the row. The reset screen
numbers the rows it shows, and the key that asked for a stop is the key that confirms it. Every name here is
invented.
"""
import contextlib
import os
import re
import time
import unittest
from unittest import mock

import tesolo_design as design
from test_tesolo_slot_use import ACCOUNT, CARDS, desk, empty_slot, holders, live_slot

ANSI = re.compile(r"\x1b\[[0-9;?]*[A-Za-z]")
HOST_VARS = ("TE_IM_FOR_TEHARNESS", "TE_IM_THEME_FILE", "TEHARNESS_THEME", "TESOLO_TUI_THEME", "TESOLO_TUI_LIGHT")
BUSY = dict(busy_slots=7, max_slots=8, queued_requests=2)
# A Colab runtime on this account that this computer did not start.
ELSEWHERE = [dict(c, price=dict(c["price"], external_count=1, external_targets=["T4"], account_rate=1.32,
                                balance=0.0, live_now=False, reason="unassigned")) if c["id"] != "desktop" else c
             for c in CARDS]


@contextlib.contextmanager
def shown(inside):
    """Render as inside TEHarness, or as the picker in a window of its own."""
    with mock.patch.dict(os.environ):
        for name in HOST_VARS:
            os.environ.pop(name, None)
        if inside:
            os.environ.update(TE_IM_FOR_TEHARNESS="1", TEHARNESS_THEME="dark")
        yield


def new_state(**over):
    state = {"params": {"target": "desktop"}, "toast": "", "toast_until": 0.0, "status_loaded": True,
             "nebius_picker": True, "status": {"ok": True}, "rentals": [], "price_loading": False,
             "colab_accounts": [], "mode": "gpu_select", "prev_mode": "gpu_select"}
    state.update(over)
    return state


def plain(out):
    text = out if isinstance(out, str) else "\n".join(out)
    return [ANSI.sub("", line) for line in text.replace("\r", "").split("\n")]


def first(cols=118, rows=32, focus="hw:desktop", race=(), slots=None, desktop=None, cards=None, **over):
    state = new_state(**over)
    state["params"]["target"] = focus[3:] if focus.startswith("hw:") else "desktop"
    view = design.Manager(cols, rows, "dark", state, focus)
    out = view.select(cards or CARDS, ACCOUNT, slots or {n: empty_slot(n) for n in range(1, 9)},
                      desk() if desktop is None else desktop, [], list(race), None)
    return plain(out), state


def keys_screen(setup, cols=118, rows=34, **over):
    state = new_state(mode="gpu_config" if setup else "gpu_select", **over)
    lines = plain(design.Manager(cols, rows, "dark", state, "hw:desktop").help(setup))
    return lines, state


def key_groups(setup, **over):
    return design.Manager(118, 34, "dark", new_state(**over), "hw:desktop").help_groups(setup)


def listed(setup, **over):
    return [entry for _, rows in key_groups(setup, **over) for entry in rows]


def text(lines):
    return "\n".join(lines)


def row_of(lines, name):
    return next((line for line in lines if line.strip().startswith(name + "  ")), "")


def click(lines, state, label):
    """The key a click on this label sends: "" when it is not a click target, None when it is not on screen."""
    for y, line in enumerate(lines, 1):
        at = line.find(label)
        if at >= 0:
            x = design.cells(line[:at]) + 1
            hits = [action for row, lo, hi, action in state.get("_hits", ()) if row == y and lo <= x < hi]
            return hits[-1] if hits else ""
    return None


def reset_rows(colab=(), desktop_on=True, busy=""):
    """Rows in the shape the manager gives the reset screen."""
    rows = [dict(id="settings", title="Reset this GPU's settings", desc="back to its fitted start", on=True,
                 confirm=False, uses=0, verb=""),
            dict(id="all_settings", title="Reset all settings", desc="Desktop · 1 instance", on=True, confirm=False,
                 uses=0, verb=""),
            dict(id="desktop", title="Stop Desktop", desc="unload now", on=desktop_on, confirm=True, uses=2,
                 verb="stop Desktop", warn=busy)]
    rows += [dict(id=f"colab:{n}", title=f"Stop Colab {n}", desc="T4 · frees the GPU", on=True, confirm=True, uses=1,
                  verb=f"stop Colab {n}") for n in colab]
    if not colab:
        rows.append(dict(id="colab:none", title="Stop Colab", desc="no Colab GPU is running here", on=False,
                         confirm=True, uses=0, verb=""))
    for number, row in enumerate(rows, 1):
        row["key"] = str(number)
    rows.append(dict(id="everything", key="0", title="Stop everything", desc="Desktop + every Colab GPU here", on=True,
                     confirm=True, uses=3, verb="stop every GPU", warn=busy))
    return rows


def reset_screen(rows, cols=118, rows_tall=32, **over):
    state = new_state(**{"mode": "reset", "reset_index": 0, "reset_confirm": "", "reset_via": "", **over})
    return plain(design.Manager(cols, rows_tall, "dark", state, "").dialog(rows, ACCOUNT)), state


class KeyList(unittest.TestCase):
    def test_inside_teharness_only_keys_that_work_there_are_listed(self):
        with shown(True):
            for setup in (False, True):
                keys = [key for key, _ in listed(setup)]
                for absent in ("N", "W", "D"):
                    self.assertNotIn(absent, keys, (setup, absent))
        with shown(False):
            self.assertIn("N", [key for key, _ in listed(False)])
            self.assertIn("D", [key for key, _ in listed(False)])
            self.assertIn("W", [key for key, _ in listed(True)])
            self.assertNotIn("W", [key for key, _ in listed(False)])

    def test_each_key_is_listed_once(self):
        for inside in (True, False):
            with shown(inside):
                for setup in (False, True):
                    keys = [key for key, _ in listed(setup)]
                    self.assertEqual(len(keys), len(set(keys)), (inside, setup, keys))

    def test_a_key_means_one_thing(self):
        with shown(True):
            setup, gpus = dict(listed(True)), dict(listed(False))
        self.assertEqual(setup["C"], "Switch Colab account")
        self.assertEqual(setup["E"], "Jump to the limits")
        self.assertTrue(gpus["C"].startswith("Switch Colab account"))
        for keys in (setup, gpus):
            self.assertIn("asks first", keys["X"])
            self.assertIn("asks first", keys["S"])
            self.assertEqual(keys["R"], "Reset and recovery")

    def test_leaving_is_named_for_where_the_screen_is(self):
        with shown(True):
            self.assertEqual(dict(listed(False))["Esc"], "Close Instance Manager")
            self.assertEqual(dict(listed(True))["Enter"], "Use this GPU in TEHarness")
        with shown(False):
            self.assertEqual(dict(listed(False))["Esc"], "Quit")
        for inside in (True, False):
            with shown(inside):
                self.assertEqual(dict(listed(True))["Esc"], "Return to GPUs")

    def test_the_rentals_key_is_listed_only_when_rentals_are_offered(self):
        with shown(True):
            self.assertEqual(dict(listed(False))["B"], "ToolsEnabled GPU Rentals (Vendors: Nebius, Vast.ai Secure Cloud)")
            self.assertNotIn("B", dict(listed(False, nebius_picker=False)))

    def test_a_wide_pane_names_each_group_beside_its_first_key(self):
        with shown(True):
            lines, state = keys_screen(False)
        row = next(line for line in lines if "Stop and reset" in line)
        self.assertIn("Reset and recovery", row)
        self.assertEqual(sum("Stop and reset" in line for line in lines), 1)
        with shown(True):
            self.assertEqual(state["help_count"], len(listed(False)))
        self.assertIn(f"1 / {state['help_count']}", text(lines))

    def test_a_narrow_pane_gives_each_group_name_its_own_row(self):
        with shown(True):
            lines, _ = keys_screen(False, cols=80, rows=40)
        self.assertIn("Stop and reset", [line.strip() for line in lines])
        self.assertIn("Reset and recovery", text(lines))

    def test_every_key_shows_without_scrolling_in_the_embedded_pane(self):
        with shown(True):
            for setup in (False, True):
                lines, _ = keys_screen(setup, cols=118, rows=32)
                for key, about in listed(setup):
                    self.assertTrue(any(key in line and about in line for line in lines), (setup, key))

    def test_a_scrolled_list_still_names_the_group_of_its_first_row(self):
        with shown(False):
            lines, _ = keys_screen(True, cols=118, rows=14, help_index=13)
        names = [title for title, _ in key_groups(True)]
        rows = [line for line in lines if any(about in line for _, about in listed(True))]
        self.assertTrue(rows)
        self.assertTrue(any(rows[0].strip().startswith(name) for name in names), rows[0])

    def test_the_theme_is_named_only_where_this_screen_owns_it(self):
        with shown(True):
            lines, _ = keys_screen(False)
        self.assertEqual(next(line for line in lines if "Keyboard shortcuts" in line).strip(), "Keyboard shortcuts")
        with shown(False):
            lines, _ = keys_screen(False)
        self.assertIn("Dark", next(line for line in lines if "Keyboard shortcuts" in line))

    def test_clicking_a_key_row_selects_it(self):
        with shown(True):
            lines, state = keys_screen(False)
        self.assertEqual(click(lines, state, "Refresh live Colab usage"), "help:" + str(
            [key for key, _ in listed(False)].index("P")))


class FirstScreen(unittest.TestCase):
    def test_each_provider_has_a_row_that_ends_with_its_key(self):
        with shown(True):
            lines, state = first(desktop=desk(**BUSY, bound_windows=holders("batch_worker", "review")), cards=ELSEWHERE)
        desktop, colab, rentals = (row_of(lines, name) for name in ("Desktop", "Colab", "Rentals"))
        self.assertIn("7 of 8 slots in use · 2 waiting", desktop)
        self.assertTrue(desktop.rstrip().endswith("X  Stop"), desktop)
        self.assertIn("No Colab GPU running", colab)
        self.assertNotIn("open", colab)
        self.assertTrue(rentals.rstrip().endswith("B  GPU Rentals"), rentals)
        self.assertIn("none rented", rentals)
        note = next(line for line in lines if "started elsewhere" in line)
        self.assertIn("1 Colab runtime started elsewhere on alpha (T4)", note)
        self.assertTrue(note.rstrip().endswith("P  Refresh"), note)
        for label, key in (("X  Stop", "x"), ("C  Accounts and runtimes", "c"), ("P  Refresh", "p"),
                           ("B  GPU Rentals", "b"), ("R  Reset and recovery", "r"), ("F  Race fastest three", "f"),
                           ("?  Keys", "?")):
            self.assertEqual(click(lines, state, label), key, label)
        self.assertNotIn("B  GPU Rentals", next(line for line in lines if "Choose a GPU" in line))

    def test_the_two_account_rows_read_differently(self):
        accounts = [{"key": "alpha", "authenticated": True, "balance_cu": 120.0, "eligible_gpus": ["T4", "A100"], "running": 1},
                    {"key": "beta", "authenticated": True, "balance_cu": 0.0, "eligible_gpus": ["T4"], "running": 0}]
        with shown(True):
            lines, _ = first(cards=ELSEWHERE, colab_accounts=accounts)
        self.assertIn("Accounts   alpha 120.0 CU · 1 running   │   beta free T4", text(lines))
        self.assertIn("Using account alpha   1.32 CU/h now  ·  0.0 CU left", text(lines))
        with shown(True):
            lines, _ = first(cols=100, rows=26, colab_accounts=accounts)
        self.assertIn("Colab accounts   alpha 120.0 CU · 1 running   │   beta free T4", text(lines))

    def test_a_stop_key_shows_only_when_there_is_something_to_stop(self):
        with shown(True):
            lines, _ = first(desktop=desk(healthy=False, active=False))
            self.assertNotIn("X  Stop", text(lines))
            self.assertNotIn("S  Stop", text(lines))
            self.assertIn("Off · starts on demand", row_of(lines, "Desktop"))
            slots = {n: empty_slot(n) for n in range(1, 9)}
            slots[5] = live_slot(5, 1, 2)
            lines, state = first(slots=slots)
        colab = row_of(lines, "Colab")
        self.assertIn("Colab 5  T4 live [alpha] · 1/2 in use", colab)
        self.assertIn("7 more can start", colab)
        self.assertTrue(colab.rstrip().endswith("S  Stop"), colab)
        self.assertEqual(click(lines, state, "S  Stop"), "s")

    def test_every_running_colab_gpu_stays_on_screen(self):
        slots = {n: (live_slot(n, 0, 2) if n in (1, 3, 6) else empty_slot(n)) for n in range(1, 9)}
        attach = [{"slot": n, "target": "t4", "free_instance_slots": 2} for n in (1, 3, 6)]
        with shown(True):
            for cols, rows in ((118, 34), (118, 32), (100, 31), (150, 40)):
                state = new_state()
                view = design.Manager(cols, rows, "dark", state, "hw:desktop")
                lines = plain(view.select(CARDS, ACCOUNT, slots, desk(), attach, [], None))
                top = text(lines[:lines.index(next(line for line in lines if "VRAM" in line))])
                for n in (1, 3, 6):
                    self.assertIn(f"Colab {n}  T4 live", top, (cols, rows, n))
                self.assertIn("5 more can start", top, (cols, rows))
                self.assertLessEqual(len(lines), rows)

    def test_the_account_key_says_what_it_opens(self):
        with shown(True):
            lines, state = first()
            self.assertEqual(click(lines, state, "C  Switch account"), "c")
            self.assertNotIn("started elsewhere", text(lines))
            lines, _ = first(cards=ELSEWHERE)
            self.assertIn("C  Accounts and runtimes", text(lines))
            self.assertNotIn("C  Switch account", text(lines))

    def test_rented_gpus_are_listed_on_the_rentals_row(self):
        with shown(True):
            lines, _ = first(rentals=[{"vendor": "Vast", "gpu": "A100", "status": "live", "live": True}])
        self.assertIn("Vast  A100 live", row_of(lines, "Rentals"))
        self.assertNotIn("none rented", text(lines))

    def test_space_names_what_it_will_do_to_the_row_in_focus(self):
        with shown(True):
            self.assertNotIn("Space", text(first()[0]))
            lines, state = first(focus="hw:t4")
            self.assertIn("Space  Add to race", text(lines))
            self.assertEqual(click(lines, state, "Space  Add to race"), " ")
            self.assertIn("Space  Remove from race", text(first(focus="hw:t4", race=("t4", "a100"))[0]))
            self.assertIn("Space  Clear race", text(first(focus="hw:desktop", race=("t4",))[0]))

    def test_leaving_is_named_for_where_the_screen_is(self):
        with shown(True):
            lines, state = first()
        self.assertIn("Esc  Close", lines[-1])
        self.assertEqual(click(lines, state, "Esc  Close"), "ESC")
        self.assertNotIn("New window", text(lines))
        self.assertNotIn("Theme", text(lines))
        with shown(False):
            lines, state = first()
        self.assertIn("Esc  Quit", lines[-1])
        self.assertEqual(click(lines, state, "N  New window"), "n")
        self.assertIn("D  Theme", text(lines))

    def test_the_main_button_says_set_up(self):
        with shown(True):
            for cols, rows in ((118, 32), (100, 26), (72, 22), (44, 16)):
                for focus in ("hw:desktop", "hw:t4"):
                    lines, _ = first(cols=cols, rows=rows, focus=focus)
                    self.assertIn("Set up", lines[-1], (cols, rows, focus))
                    self.assertNotIn("Configure", text(lines))

    def test_a_short_pane_keeps_the_strip_with_the_same_words(self):
        with shown(True):
            lines, state = first(cols=100, rows=26, desktop=desk(**BUSY), cards=ELSEWHERE)
        self.assertEqual(row_of(lines, "Rentals"), "")
        self.assertIn("Desktop  Live · 7/8 in use", text(lines))
        self.assertIn("1 Colab runtime started elsewhere on alpha (T4) · C  Manage", text(lines))
        self.assertEqual(click(lines, state, "C  Manage"), "c")
        self.assertEqual(click(lines, state, "Rentals  none rented"), "b")
        self.assertEqual(click(lines, state, "X  Stop Desktop"), "x")
        self.assertEqual(click(lines, state, "S  Stop Colab"), "s")
        self.assertEqual(click(lines, state, "B  GPU Rentals"), "b")

    def test_old_wording_is_gone_at_every_size(self):
        slots = {n: (live_slot(n, 1, 2) if n == 2 else empty_slot(n)) for n in range(1, 9)}
        for inside in (True, False):
            with shown(inside):
                for cols in (40, 56, 72, 92, 100, 118, 150):
                    for rows in (16, 22, 27, 28, 32, 40):
                        for cards in (CARDS, ELSEWHERE):
                            lines, _ = first(cols=cols, rows=rows, slots=slots, desktop=desk(**BUSY), cards=cards)
                            shown_text = text(lines)
                            for old in ("external", "External", "Open · B", "C manage", "Configure", "Top 3", "Mark"):
                                self.assertNotIn(old, shown_text, (inside, cols, rows, old))

    def test_no_line_is_wider_than_the_pane(self):
        full = desk(busy_slots=8, max_slots=8, queued_requests=12,
                    bound_windows=holders(*["a_very_long_kind_name_for_a_worker"] * 5, "review", "other"))
        slots = {n: (live_slot(n, 2, 2) if n in (1, 4, 5, 8) else empty_slot(n)) for n in range(1, 9)}
        rented = [{"vendor": "Vast", "gpu": "A100 80 GB", "status": "live", "live": True},
                  {"vendor": "Nebius", "gpu": "L40S", "status": "starting", "live": False}]
        for inside in (True, False):
            with shown(inside):
                for cols in (40, 56, 72, 92, 98, 118, 150, 200):
                    for rows in (16, 22, 27, 28, 30, 34, 50):
                        for focus, race in (("hw:desktop", ()), ("hw:t4", ("t4", "a100"))):
                            lines, _ = first(cols=cols, rows=rows, focus=focus, race=race, slots=slots, desktop=full,
                                             cards=ELSEWHERE, rentals=rented)
                            self.assertLessEqual(len(lines), rows, (cols, rows))
                            for line in lines:
                                self.assertLessEqual(design.cells(line), cols, (inside, cols, rows, line))
                        for setup in (False, True):
                            lines, _ = keys_screen(setup, cols=cols, rows=rows)
                            self.assertLessEqual(len(lines), rows, (cols, rows))
                            for line in lines:
                                self.assertLessEqual(design.cells(line), cols, (inside, cols, rows, line))


ESTIMATE = {"ctx_pool": 49152, "effective_pool": 49152, "per_instance_ctx": 49152, "solo_tps": 38, "agg_tps": 60,
            "per_agent_tps": 14, "concurrent_inst_tps": 38, "engram_ram_gib": 11.0, "slots": 4, "active_streams": 4,
            "slots_ok": True, "ctx_ok": True, "quality_pct": 83.9, "vram_pct": 94.9, "max_vram_gib": 14.2,
            "vram_cap_gib": 15.0, "ram_pct": 59.6, "host_ram_gib": 30.0, "ram_cap_gib": 51.0, "core_gib": 12.1,
            "kv_gib": 0.5, "quant_total_gib": 22.8, "engram_vram_gib": 0.0, "offloaded_layers": 0,
            "headline": "Fits (0.76 GiB VRAM free)", "hard_oom": False, "vram_free_gib": 0.76, "steady_vram_gib": 14.2,
            "overhead_gib": 0.7, "deltanet_gib": 0.26, "risk_level": "safe", "risk_tier": "ok",
            "critical_warnings": [], "possible_warnings": []}


def setup_screen(target, cols=120, rows=36, price=None, **over):
    fitted = {"id": target + "-fitted", "target": target, "label": "Fitted start", "ctx": 49152, "per_instance_ctx": 49152,
              "subagents": 2, "output_limit": 8192, "quant": "Q4", "kv_type": "q8_0", "instance_slots": 1,
              "model_family": "qwen4-35b"}
    state = {"params": dict(fitted), "target": target, "status": {"desktop": {"bound_window_count": 0}},
             "winner_esc_confirm": False, "toast": "", "toast_until": 0.0, "mode": "gpu_config"}
    state.update(over)
    view = design.Manager(cols, rows, "dark", state, "step:model")
    out = view.configure([(fitted, ESTIMATE)], fitted["id"], (1, 2), [], ESTIMATE, False, True,
                         price or {"cost_wide": "CU/h unavailable", "cost_short": "—", "profile": "alpha"}, None,
                         model_families=("qwen4-35b",))
    return plain(out), state


class SetupScreen(unittest.TestCase):
    def test_a_cloud_gpu_names_its_account_and_the_key_that_changes_it(self):
        with shown(True):
            lines, state = setup_screen("t4")
        heading = next(line for line in lines if "Selected Colab" in line)
        self.assertTrue(heading.rstrip().endswith("C  Account · alpha"), heading)
        self.assertEqual(click(lines, state, "C  Account · alpha"), "c")

    def test_the_desktop_has_no_account_key(self):
        with shown(True):
            lines, _ = setup_screen("desktop", price={"cost_wide": "Local", "cost_short": "0 CU/h"})
        self.assertNotIn("C  Account", text(lines))
        self.assertNotIn("C  Colab account", text(lines))

    def test_leaving_an_allocated_gpu_names_each_choice_in_plain_words(self):
        for inside, last in ((True, "Stop the GPU and close"), (False, "Stop the GPU and quit")):
            with shown(inside):
                lines, _ = setup_screen("t4", winner_esc_confirm=True, race_winner={"slot": 3})
            shown_text = text(lines)
            self.assertIn("Colab 3 is still allocated", shown_text)
            self.assertIn("Stop the GPU and go back to the GPUs", shown_text)
            self.assertIn(last, shown_text)
            self.assertIn("Stay in setup", shown_text)
            self.assertNotIn("VM", shown_text)

    def test_the_way_back_says_where_it_goes(self):
        for inside in (True, False):
            with shown(inside):
                lines, state = setup_screen("t4")
            self.assertIn("Esc  Back to GPUs", lines[-1], inside)
            self.assertEqual(click(lines, state, "Esc  Back to GPUs"), "ESC")

    def test_no_line_is_wider_than_the_pane(self):
        for inside in (True, False):
            with shown(inside):
                for cols in (40, 56, 72, 92, 120, 150):
                    for rows in (16, 24, 36):
                        lines, _ = setup_screen("t4", cols=cols, rows=rows)
                        self.assertLessEqual(len(lines), rows, (cols, rows))
                        for line in lines:
                            self.assertLessEqual(design.cells(line), cols, (inside, cols, rows, line))


class ResetScreen(unittest.TestCase):
    def test_rows_are_numbered_as_shown_and_zero_stops_everything(self):
        lines, state = reset_screen(reset_rows(colab=(3, 6)))
        shown_text = text(lines)
        for row in ("[1]  Reset this GPU's settings", "[2]  Reset all settings", "[3]  Stop Desktop", "[4]  Stop Colab 3",
                    "[5]  Stop Colab 6", "[0]  Stop everything"):
            self.assertIn(row, shown_text)
        self.assertIn("1–2  Settings    3–5  Stop one GPU    0  Stop everything", shown_text)
        self.assertEqual(click(lines, state, "[5]  Stop Colab 6"), "reset:4")
        self.assertEqual(click(lines, state, "[0]  Stop everything"), "reset:5")

    def test_nothing_running_on_colab_is_said_on_its_row(self):
        lines, _ = reset_screen(reset_rows())
        self.assertIn("no Colab GPU is running here", next(line for line in lines if "[4]  Stop Colab" in line))
        self.assertIn("1–2  Settings    3  Stop one GPU    0  Stop everything", text(lines))
        lines, _ = reset_screen(reset_rows(desktop_on=False))
        self.assertIn("1–2  Settings    0  Stop everything", text(lines))
        self.assertNotIn("Stop one GPU", text(lines))

    def test_the_key_that_asked_is_the_key_that_confirms(self):
        busy = "7 of 8 Desktop slots are busy right now."
        for via, name, key in (("x", "X", "x"), ("3", "3", "3"), ("enter", "Enter", "ENTER")):
            lines, state = reset_screen(reset_rows(busy=busy), reset_index=2, reset_confirm="desktop", reset_via=via)
            shown_text = text(lines)
            self.assertIn(f"2 affected windows. Press {name} again to stop Desktop.", shown_text)
            self.assertIn(busy, shown_text)
            self.assertIn(f"{name}   Confirm", lines[-1])
            self.assertEqual(click(lines, state, f"{name}   Confirm"), key)
            self.assertEqual(click(lines, state, "Esc  Cancel"), "ESC")
        lines, state = reset_screen(reset_rows(colab=(6,)), reset_index=3, reset_confirm="colab:6", reset_via="s")
        self.assertIn("1 affected window. Press S again to stop Colab 6.", text(lines))
        self.assertEqual(click(lines, state, "S   Confirm"), "s")

    def test_nothing_is_armed_until_a_stop_is_asked_for(self):
        lines, _ = reset_screen(reset_rows(colab=(1,)))
        self.assertNotIn("again to", text(lines))
        self.assertIn("Every other row stops a GPU and asks first.", text(lines))
        self.assertIn("Enter   Select", lines[-1])

    def test_rows_from_an_older_manager_still_show_their_confirmation(self):
        rows = [dict(key=str(n), title=title, desc="", on=True, confirm=n > 2, uses=0, verb="stop it")
                for n, title in enumerate(("Reset settings", "Reset everything", "Restart Desktop", "Stop Colab 1"), 1)]
        lines, _ = reset_screen(rows, reset_index=3, reset_confirm="4")
        self.assertIn("Press 4 again to stop it.", text(lines))

    def test_no_line_is_wider_than_the_pane(self):
        rows = reset_rows(colab=(1, 2, 3, 4, 5, 6), busy="8 of 8 Desktop slots are busy right now.")
        for cols in (40, 56, 72, 92, 118, 150):
            for tall in (16, 22, 28, 34):
                for armed, via in (("", ""), ("desktop", "x"), ("colab:4", "7"), ("everything", "enter")):
                    lines, _ = reset_screen(rows, cols=cols, rows_tall=tall, reset_confirm=armed, reset_via=via)
                    self.assertLessEqual(len(lines), tall, (cols, tall))
                    for line in lines:
                        self.assertLessEqual(design.cells(line), cols, (cols, tall, line))


class UsageReading(unittest.TestCase):
    def reading(self, slots):
        now = time.time()
        usage = {"source": "colab_ccu", "fetched_epoch": now, "active_profile": "alpha", "accounts": {"alpha": {
            "sampled_epoch": now, "rate_cu_hr": 1.32, "assignments_count": 1, "balance_cu": 40.0,
            "active_targets": ["t4"], "assignments": [{"endpoint": "vm-five", "target": "t4"}]}}}
        return design.colab_reading(usage, "alpha", "t4", slots=slots, now=now)

    def test_a_gpu_on_any_slot_of_this_computer_is_not_started_elsewhere(self):
        mine = {"active": True, "profile": "alpha", "colab_vm_endpoint": "vm-five", "target": "t4"}
        for slots in ({5: mine}, {"5": mine}, {1: {"active": False}, 8: mine}):
            got = self.reading(slots)
            self.assertEqual(got["external_count"], 0, slots)
            self.assertEqual([gpu for _, gpu in got["local_slots"]], ["T4"], slots)

    def test_a_gpu_this_computer_did_not_start_is_counted(self):
        got = self.reading({5: {"active": True, "profile": "alpha", "colab_vm_endpoint": "another-vm", "target": "t4"}})
        self.assertEqual(got["external_count"], 1)
        self.assertEqual(got["local_slots"], [])


if __name__ == "__main__":
    unittest.main()

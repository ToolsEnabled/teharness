"""Shown inside TEHarness, the Instance Manager takes TEHarness's theme and offers no theme switch of its own."""
import os
import tempfile
import unittest
from pathlib import Path
from unittest import mock

import tesolo_design as design
from test_tesolo_slot_use import screen

KEYS = ("TE_IM_FOR_TEHARNESS", "TE_IM_THEME_FILE", "TEHARNESS_THEME", "TESOLO_TUI_THEME", "TESOLO_TUI_LIGHT", "TESOLO_LIGHT")


def env(**values):
    clean = {k: v for k, v in os.environ.items() if k not in KEYS}
    return mock.patch.dict(os.environ, {**clean, **values}, clear=True)


class HostTheme(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.home = Path(self.tmp.name)
        design.save(self.home, "tokyo-night")
        self.addCleanup(self.tmp.cleanup)

    def test_all_three_teharness_themes_are_followed(self):
        design.save(self.home, "light")
        file = self.home / "host-theme"
        for theme, palette in (("dark", design.DARK), ("tokyo-night", design.TOKYO_NIGHT), ("light", design.LIGHT)):
            file.write_text(theme + "\n")
            with env(TE_IM_FOR_TEHARNESS="1", TESOLO_TUI_THEME="dark", TE_IM_THEME_FILE=str(file)):
                self.assertEqual(design.preference(self.home), theme)
                self.assertIs(design.palette_for(design.preference(self.home)), palette)
            with env(TE_IM_FOR_TEHARNESS="1", TEHARNESS_THEME=theme, TESOLO_TUI_THEME="dark" if theme != "dark" else "light"):
                self.assertEqual(design.preference(self.home), theme, "the TEHarness theme name wins over the older variable")
            with env(TE_IM_FOR_TEHARNESS="1", TESOLO_TUI_THEME=theme):
                self.assertEqual(design.preference(self.home), theme)
        self.assertEqual((self.home / "tesolo-theme").read_text().strip(), "light", "the saved choice is never rewritten")

    def test_tokyo_night_inside_teharness_keeps_its_own_canvas(self):
        state = {"params": {"target": "desktop"}, "toast": "", "toast_until": 0.0}
        with env(TE_IM_FOR_TEHARNESS="1", TEHARNESS_THEME="tokyo-night"):
            view = design.Manager(100, 30, design.preference(self.home), state, "")
            self.assertEqual(view.theme, "tokyo-night")
            self.assertEqual(view.colors["base"], "#1A1B26")
            lines, _ = screen()
            self.assertFalse(any("D  Theme" in line for line in lines))

    def test_on_its_own_the_saved_choice_is_used(self):
        with env():
            self.assertEqual(design.host_theme(), "")
            self.assertEqual(design.preference(self.home), "tokyo-night")
        with env(TESOLO_TUI_THEME="light"):
            self.assertEqual(design.preference(self.home), "tokyo-night")

    def test_inside_teharness_the_launch_theme_wins_over_the_saved_choice(self):
        for theme in ("dark", "light"):
            with env(TE_IM_FOR_TEHARNESS="1", TESOLO_TUI_THEME=theme):
                self.assertEqual(design.preference(self.home), theme)
        self.assertEqual((self.home / "tesolo-theme").read_text().strip(), "tokyo-night")

    def test_the_theme_file_is_followed_as_it_changes(self):
        file = self.home / "host-theme"
        file.write_text("light\n")
        with env(TE_IM_FOR_TEHARNESS="1", TESOLO_TUI_THEME="dark", TE_IM_THEME_FILE=str(file)):
            self.assertEqual(design.preference(self.home), "light")
            file.write_text("dark\n")
            self.assertEqual(design.preference(self.home), "dark")
            file.write_text("something else\n")
            self.assertEqual(design.preference(self.home), "dark")
            file.unlink()
            self.assertEqual(design.preference(self.home), "dark")
        with env(TE_IM_THEME_FILE=str(file)):
            file.write_text("light\n")
            self.assertEqual(design.preference(self.home), "light")

    def test_inside_teharness_without_any_theme_the_saved_choice_is_the_fallback(self):
        design.save(self.home, "light")
        with env(TE_IM_FOR_TEHARNESS="1"):
            self.assertEqual(design.host_theme(), "")
            self.assertEqual(design.preference(self.home), "light")
        with env(TE_IM_FOR_TEHARNESS="1", TESOLO_TUI_THEME="auto", TEHARNESS_THEME="something else"):
            self.assertEqual(design.host_theme(), "")
            self.assertEqual(design.preference(self.home), "light")

    def test_the_followed_theme_selects_the_matching_palette(self):
        with env(TE_IM_FOR_TEHARNESS="1", TESOLO_TUI_THEME="dark"):
            self.assertIs(design.palette_for(design.preference(self.home)), design.DARK)
        with env(TE_IM_FOR_TEHARNESS="1", TESOLO_TUI_THEME="light"):
            self.assertIs(design.palette_for(design.preference(self.home)), design.LIGHT)

    def test_the_first_screen_offers_its_theme_switch_only_on_its_own(self):
        with env():
            lines, _ = screen()
            self.assertTrue(any("D  Theme" in line for line in lines))
        with env(TE_IM_FOR_TEHARNESS="1", TESOLO_TUI_THEME="dark"):
            lines, _ = screen()
            self.assertFalse(any("D  Theme" in line for line in lines))
            self.assertTrue(any("?  Keys" in line for line in lines))
            for cols in (40, 60, 92):
                narrow, _ = screen(cols=cols, rows=30)
                self.assertFalse(any("Theme" in line for line in narrow), cols)

    def test_the_canvas_is_the_host_canvas_in_both_themes(self):
        state = {"params": {"target": "desktop"}, "toast": "", "toast_until": 0.0}
        with env(TE_IM_FOR_TEHARNESS="1", TESOLO_TUI_THEME="light"):
            view = design.Manager(100, 30, design.preference(self.home), state, "")
            self.assertEqual(view.colors["base"], "#F8F9FB")
            self.assertEqual(view.colors["panel"], design.LIGHT["panel"])
        with env(TE_IM_FOR_TEHARNESS="1", TESOLO_TUI_THEME="dark"):
            self.assertEqual(design.Manager(100, 30, design.preference(self.home), state, "").colors["base"], "#070709")
        with env():
            self.assertEqual(design.Manager(100, 30, "light", state, "").colors["base"], design.LIGHT["base"])
        self.assertEqual(design.LIGHT["base"], "#F1F5F9")

    def test_theme_key_hint_is_empty_when_followed(self):
        with env():
            self.assertEqual(design.theme_key("D  Theme"), "D  Theme")
        with env(TE_IM_FOR_TEHARNESS="1", TESOLO_TUI_THEME="light"):
            self.assertEqual(design.theme_key("D  Theme"), "")


if __name__ == "__main__":
    unittest.main()

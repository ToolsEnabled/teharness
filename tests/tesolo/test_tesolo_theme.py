"""Dedicated unit tests for TESolo Tokyo Night theme, /theme picker, aliases, D cycling, and ANSI rendering."""
from __future__ import annotations

import os
import re
import runpy
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

import tesolo_native as native
from tesolo_lens_ui import DARK, LIGHT, TOKYO_NIGHT, ansi_styles, appearance_mode, paint, palette


HEX_RE = re.compile(r"^#[0-9A-Fa-f]{6}$")
import tesolo_design as _td
DESIGN = runpy.run_path(str(Path(_td.__file__).resolve()))


def _luminance(hex_color):
    raw = hex_color.lstrip("#")
    rgb = [int(raw[i:i + 2], 16) / 255.0 for i in (0, 2, 4)]
    lin = [x / 12.92 if x <= 0.04045 else ((x + 0.055) / 1.055) ** 2.4 for x in rgb]
    return 0.2126 * lin[0] + 0.7152 * lin[1] + 0.0722 * lin[2]


def _contrast(a, b):
    lo, hi = sorted((_luminance(a), _luminance(b)))
    return (hi + 0.05) / (lo + 0.05)


class TestTokyoNightTheme(unittest.TestCase):
    def app(self, *extra):
        with patch.object(native.LiveSession, "start"), patch.object(native, "later"):
            a = native.App(native.parser().parse_args(["--ephemeral", "--tools", "off", *extra]))
        self.addCleanup(a.controls.close)
        self.addCleanup(lambda: a.lens and a.lens.close())
        return a

    def test_palette_keys_hex_validity_and_agy_anchors(self):
        tn = DESIGN["TOKYO_NIGHT"]
        self.assertEqual(set(tn.keys()), set(DESIGN["DARK"].keys()))
        self.assertEqual(set(tn.keys()), set(DESIGN["LIGHT"].keys()))
        for key, value in tn.items():
            self.assertRegex(value, HEX_RE, f"invalid hex for {key}: {value}")
        # Anchor hexes extracted from AGY CLI Tokyo Night terminal palette.
        self.assertEqual(tn["base"].upper(), "#1A1B26")
        self.assertEqual(tn["focus"].upper(), "#292E42")
        self.assertEqual(tn["ink"].upper(), "#C0CAF5")
        self.assertEqual(tn["blue"].upper(), "#7AA2F7")
        self.assertEqual(tn["good"].upper(), "#9ECE6A")
        self.assertEqual(tn["warn"].upper(), "#E0AF68")
        self.assertEqual(tn["bad"].upper(), "#F7768E")
        self.assertEqual(tn["purple"].upper(), "#BB9AF7")
        self.assertEqual(tn["teal"].upper(), "#73DACA")
        self.assertEqual(tn["good_bg"].upper(), "#1C2D26")
        self.assertEqual(tn["bad_bg"].upper(), "#3B2229")
        # Distinct layered surfaces so chat, user, card, raised, focus and canvas separate cleanly.
        self.assertEqual(
            len({tn["base"], tn["panel"], tn["raised"], tn["focus"], tn["user_bg"], tn["chat_bg"]}),
            6,
        )

    def test_wcag_aa_contrast_all_surfaces_and_ansi_roles(self):
        tn = DESIGN["TOKYO_NIGHT"]
        for shade in ("base", "panel", "raised", "focus"):
            for ink in ("dim", "body", "ink", "blue", "good", "teal", "purple", "pink", "bad", "warn", "rule"):
                req = 3.0 if ink == "rule" else 4.5
                self.assertGreaterEqual(_contrast(tn[ink], tn[shade]), req, (shade, ink))
        for fg, bg in (
            ("ink", "user_bg"), ("blue", "user_bg"),
            ("ink", "chat_bg"), ("good", "chat_bg"), ("dim", "chat_bg"),
            ("button_ink", "button"),
            ("bad", "bad_bg"), ("warn", "warn_bg"), ("good", "good_bg"),
        ):
            self.assertGreaterEqual(_contrast(tn[fg], tn[bg]), 4.5, (fg, bg))
        styles = ansi_styles(TOKYO_NIGHT)
        for role, seq in styles.items():
            fg, bg = seq.split(";38;2;")[1].rstrip("m").split(";48;2;")
            fg_hex = "#" + "".join(f"{int(x):02X}" for x in fg.split(";"))
            bg_hex = "#" + "".join(f"{int(x):02X}" for x in bg.split(";"))
            self.assertGreaterEqual(_contrast(fg_hex, bg_hex), 4.5, role)
        self.assertNotEqual(styles["user_text"], styles["chat_text"])
        self.assertNotEqual(styles["chat_text"], styles["space"])
        self.assertNotEqual(styles["chat_muted"], styles["chat_text"])

    def test_theme_command_aliases_persistence_and_status(self):
        with tempfile.TemporaryDirectory() as root, patch.dict(os.environ, TESOLO_HOME=root, TESOLO_LIGHT="1"):
            a = self.app()
            for alias in ("tokyo night", "tokyo-night", "tokyonight", "tokyo_night", "tokyo", "  Tokyo   Night  "):
                a.command("/theme " + alias)
                self.assertEqual((Path(root) / "tesolo-theme").read_text().strip(), "tokyo-night")
                self.assertIs(palette(a.appearance), TOKYO_NIGHT)
                self.assertEqual(palette(a.appearance)["bg"], "1A1B26")
                self.assertEqual(palette(a.appearance)["card"], "1F2233")
                self.assertIn("Tokyo Night", a.status)
                self.assertIn("tokyo night", a.status.lower())
            # Empty /theme and /theme status preserve and report Tokyo Night.
            a.command("/theme")
            self.assertIn("Tokyo Night", a.status)
            self.assertEqual(appearance_mode(a.appearance, "status"), "Tokyo Night")
            # /settings Display section reports Tokyo Night.
            before = len(a.transcript)
            a.command("/settings")
            settings_body = "\n".join(body for _, body in a.transcript[before:])
            self.assertIn("/theme  Tokyo Night", settings_body)
            # Switching back to light, dark, and auto works cleanly.
            a.command("/theme light")
            self.assertIs(palette(a.appearance), LIGHT)
            self.assertIn("Light", a.status)
            a.command("/theme dark")
            self.assertIs(palette(a.appearance), DARK)
            self.assertIn("Dark", a.status)
            a.command("/theme auto")
            self.assertIs(palette(a.appearance), LIGHT)
            self.assertIn("Auto · light", a.status)
            # Invalid theme preserves existing setting and lists all valid options.
            a.text = "/theme invalid"
            a.key("ENTER")
            self.assertIn("Use /theme", a.status)
            self.assertIn("tokyo night", a.status)
            self.assertEqual((Path(root) / "tesolo-theme").read_text().strip(), "auto")

    def test_theme_picker_menu_and_command_search(self):
        with tempfile.TemporaryDirectory() as root, patch.dict(os.environ, TESOLO_HOME=root):
            a = self.app()
            a.draw(90, 24)
            a.text = "/theme "
            a.cursor = len(a.text)
            hits = a.menu_items()
            self.assertEqual(hits, ["/theme light", "/theme dark", "/theme tokyo night", "/theme auto"])
            rows = a.draw(90, 24)
            menu_text = "\n".join(r.text for r in rows)
            self.assertIn("/theme light", menu_text)
            self.assertIn("/theme dark", menu_text)
            self.assertIn("/theme tokyo night", menu_text)
            self.assertIn("Tokyo Night", menu_text)
            # Select "/theme tokyo night" from menu (index 2) and run it.
            a.key("DOWN")
            a.key("DOWN")
            a.key("ENTER")
            self.assertEqual(a.text, "/theme tokyo night")
            a.key("ENTER")
            self.assertIs(palette(a.appearance), TOKYO_NIGHT)
            self.assertEqual((Path(root) / "tesolo-theme").read_text().strip(), "tokyo-night")
            # Ctrl+P command search locates "/theme tokyo night".
            a.search = "tokyo"
            self.assertIn("/theme tokyo night", a.matches())

    def test_d_theme_cycle_and_surface_manager_rendering(self):
        modes = DESIGN["MODES"]
        self.assertEqual(modes, ("light", "dark", "tokyo-night", "auto"))
        with tempfile.TemporaryDirectory() as root:
            home = Path(root)
            DESIGN["save"](home, "light")
            visited = [DESIGN["preference"](home)]
            for _ in range(len(modes)):
                nxt = modes[(modes.index(DESIGN["preference"](home)) + 1) % len(modes)]
                DESIGN["save"](home, nxt)
                visited.append(DESIGN["preference"](home))
            self.assertEqual(visited, ["light", "dark", "tokyo-night", "auto", "light"])
            self.assertEqual(DESIGN["next_mode"]("dark"), "tokyo-night")
            self.assertEqual(DESIGN["next_mode"]("tokyo night"), "auto")
            # display_changed catches switching to and from tokyo-night.
            state = {}
            DESIGN["save"](home, "dark")
            DESIGN["display_changed"](state, home)
            self.assertFalse(DESIGN["display_changed"](state, home))
            DESIGN["save"](home, "tokyo-night")
            self.assertTrue(DESIGN["display_changed"](state, home))
            self.assertFalse(DESIGN["display_changed"](state, home))
        self.assertIn("/theme tokyo night", native.COMMANDS)
        self.assertIn("/theme tokyo night", native.PROVIDER_COMMANDS)
        # Surface and Manager render Tokyo Night cleanly with truecolor RGB and proper labels.
        surf = DESIGN["Surface"](80, "tokyo-night")
        self.assertEqual(surf.theme, "tokyo-night")
        self.assertFalse(surf.light)
        self.assertEqual(surf.theme_label(), "Tokyo Night")
        self.assertEqual(surf.colors, DESIGN["TOKYO_NIGHT"])
        skin = surf.legacy_skin()
        self.assertEqual(skin["bg"], "#1A1B26")
        self.assertEqual(skin["surface"], "#1F2233")
        self.assertEqual(skin["sel_bg"], "#292E42")
        self.assertEqual(skin["accent"], "#7AA2F7")
        mgr_state = dict(params=dict(target="desktop", subagents=1), toast_until=0,
                         status_loaded=True, winner_esc_confirm=False)
        mgr = DESIGN["Manager"](100, 26, "tokyo-night", mgr_state, "hw:desktop")
        price = dict(eligible=True, usd_short="$0.43/h", cost_short="12.35 CU/h")
        items = [dict(id=d, speed=120, ram_gib=32, vram_gib=16, price=price, subtitle="desktop")
                 for d in DESIGN["DEVICES"]]
        rendered = mgr.select(items, dict(profile="sim"), {1: {}, 2: {}}, {}, [], [], None)
        self.assertIn("Tokyo Night", rendered)
        self.assertIn("48;2;26;27;38", rendered)    # #1A1B26 base
        self.assertIn("38;2;192;202;245", rendered) # #C0CAF5 ink
        self.assertIn("38;2;122;162;247", rendered) # #7AA2F7 blue
        self.assertIn("48;2;41;46;66", rendered)    # #292E42 focus
        help_screen = DESIGN["Manager"](100, 26, "tokyo-night", mgr_state, "hw:desktop").help(False)
        self.assertIn("Tokyo Night", help_screen)

    def test_truecolor_ansi_render_all_chat_roles(self):
        with tempfile.TemporaryDirectory() as root, patch.dict(os.environ, TESOLO_HOME=root):
            a = self.app()
            a.command("/theme tokyo night")
            a.add("You", "Inspect the Tokyo Night colors")
            a.add("Thinking", "Checking palette tokens")
            a.add("Tool", "read_file tesolo_design.py")
            a.add("Error", "sample error line")
            a.add("TESolo", "Tokyo Night is active.")
            rows = a.draw(84, 24)
            styles = ansi_styles(palette(a.appearance))
            styles["navtext"] = styles["muted"]
            ansi = paint(rows, [], 0, styles)
            # Verify truecolor RGB ANSI escapes for every Tokyo Night UI layer.
            for expected in (
                "48;2;26;27;38",   # base (#1A1B26)
                "48;2;31;34;51",   # panel (#1F2233)
                "48;2;41;46;66",   # focus / composer (#292E42)
                "48;2;34;43;68",   # user_bg (#222B44)
                "48;2;30;33;48",   # chat_bg (#1E2130)
                "38;2;192;202;245",# ink (#C0CAF5)
                "38;2;122;162;247",# blue / user_head (#7AA2F7)
                "38;2;158;206;106",# good / chat_head (#9ECE6A)
                "38;2;224;175;104",# warn / Tool (#E0AF68)
                "38;2;247;118;142",# bad / Error (#F7768E)
                "38;2;187;154;247",# tag / Thinking (#BB9AF7)
            ):
                self.assertIn(expected, ansi)


class TestTesoloUiCraft(unittest.TestCase):
    def app(self, *extra):
        with patch.object(native.LiveSession, "start"), patch.object(native, "later"):
            a = native.App(native.parser().parse_args(["--ephemeral", "--tools", "off", *extra]))
        self.addCleanup(a.controls.close)
        self.addCleanup(lambda: a.lens and a.lens.close())
        return a

    def test_extended_chips_and_keycaps_meet_wcag_aa_all_themes(self):
        for name in ("dark", "light", "tokyo-night"):
            pal = DESIGN["PALETTES"][name]
            ext = DESIGN["theme_ext"](name)
            self.assertGreaterEqual(_contrast(ext["keycap_fg"], ext["keycap_bg"]), 4.5, (name, "keycap"))
            self.assertGreaterEqual(_contrast(ext["match_fg"], ext["match_bg"]), 4.5, (name, "match"))
            for cat, (fg_h, bg_h) in ext["chips"].items():
                self.assertGreaterEqual(_contrast(fg_h, bg_h), 4.5, (name, cat))
            for syn_k in ("syn_type", "syn_attr", "syn_key", "syn_var"):
                self.assertGreaterEqual(_contrast(ext[syn_k], ext["code_bg"]), 4.5, (name, syn_k))
            self.assertGreaterEqual(_contrast(pal["ink"], ext["tbl_head_bg"]), 4.5, (name, "tbl_head"))
            self.assertGreaterEqual(_contrast(pal["body"], ext["tbl_even_bg"]), 4.5, (name, "tbl_even"))
            self.assertGreaterEqual(_contrast(pal["body"], ext["tbl_zebra_bg"]), 4.5, (name, "tbl_zebra"))

    def test_gradient_bar_braille_sparkline_heatmap_and_match_spans(self):
        for theme in ("dark", "light", "tokyo-night"):
            bar, spans = DESIGN["grad_bar_cells"](0.625, 10, theme=theme, tone="cobalt")
            self.assertEqual(len(bar), 10)
            self.assertEqual(len(spans), 10)
            sp, sp_spans = DESIGN["braille_sparkline_cells"]([0.1, 0.4, 0.8, 1.0, 0.6, 0.2], cols=6, theme=theme)
            self.assertEqual(len(sp), 6)
            self.assertTrue(all(0x2800 <= ord(ch) <= 0x28FF for ch in sp))
            self.assertTrue(sp_spans)
            dual = DESIGN["dual_braille_chart_cells"]([0.2, 0.7, 0.9, 0.4], [0.1, 0.5, 0.3, 0.8], cols=8, theme=theme)
            self.assertEqual(len(dual), 2)
            for row_s, row_sp in dual:
                self.assertEqual(len(row_s), 8)
                self.assertTrue(all(0x2800 <= ord(ch) <= 0x28FF for ch in row_s))
                self.assertTrue(row_sp)
            hm = DESIGN["halfblock_heatmap_cells"]([[0.8, -0.5], [-0.2, 0.9], [0.0, 0.4]], theme=theme, signed=True, cell_repeat=2)
            self.assertEqual(len(hm), 2)
            self.assertTrue(all("▀" in plain for plain, _ in hm))
            loc_txt, _ = DESIGN["gpu_efficiency_cells"](0, 0, theme=theme, is_local=True)
            self.assertIn("$0 Local", loc_txt)
            eff_txt, _ = DESIGN["gpu_efficiency_cells"](92.0, 2.34, max_eff=50.0, width=6, theme=theme)
            self.assertIn("/$", eff_txt)
        # Precision match highlighting defaults to contiguous token hits (zero scattered false positives).
        self.assertEqual(DESIGN["highlight_match_spans"]("/scheduler", "sched"), ((1, 6),))
        self.assertEqual(DESIGN["highlight_match_spans"]("/hillclimb", "hc"), ())
        self.assertEqual(DESIGN["highlight_match_spans"]("/hillclimb", "hc", allow_subseq=True), ((1, 2), (5, 6)))

    def test_round2_10lang_syntax_and_boxed_markdown_tables(self):
        samples = [
            ("py", "@dataclass\ndef run(x: Path) -> int: return 42  # ok", {"code_attr", "code_kw", "code_type", "code_num", "code_cmt"}),
            ("ts", "export const cfg: Record<string, number> = { n: 7 }; // ts", {"code_kw", "code_type", "code_num", "code_cmt"}),
            ("rs", "#[inline] fn foo<'a>(v: Vec<u8>) { println!(\"hi\"); }", {"code_attr", "code_kw", "code_type", "code_str"}),
            ("go", "func serve(ctx context.Context) error { return nil }", {"code_kw", "code_type"}),
            ("sh", "echo \"ok\" --json $HOME # run", {"code_kw", "code_str", "code_type", "code_var", "code_cmt"}),
            ("json", '  "model": "qwen3.5", // note', {"code_key", "code_str", "code_cmt"}),
            ("yaml", "tier: preemptible  # live", {"code_key", "code_cmt"}),
            ("css", "color: #7AA2F7; width: 14px; --accent: var(--a);", {"code_key", "code_num", "code_type"}),
            ("sql", "select count(*) from runs where ok = 1 -- filter", {"code_kw", "code_num", "code_cmt"}),
            ("diff", "+added line", {"diff_add"}),
            ("diff", "-removed line", {"diff_del"}),
            ("diff", "@@ -1,2 +1,3 @@", {"code_diff_hunk"}),
        ]
        for lang, line, expected_roles in samples:
            spans = DESIGN["highlight_code_spans"](line, 0, lang)
            self.assertTrue(spans, (lang, line))
            # Exact contiguous non-overlapping partition of [0, len(line))
            cur = 0
            roles = set()
            for a, b, r in spans:
                self.assertEqual(a, cur, (lang, spans))
                self.assertGreater(b, a)
                cur = b
                roles.add(r)
            self.assertEqual(cur, len(line), (lang, spans))
            self.assertTrue(expected_roles.issubset(roles), (lang, expected_roles - roles, roles))

        tbl_lines = [
            "| GPU | VRAM | Rate | Status |",
            "| --- | ---: | ---: | --- |",
            "| **H100** `[Spot]` | 80 GB | $2.34/h | ✓ Live |",
            "| H200 SXM | 141 GB | $5.41/h | ▲ Tight |",
        ]
        for max_w in (42, 74, 120):
            boxed = DESIGN["render_boxed_md_table_rows"](tbl_lines, max_w, offset=1)
            self.assertIsNotNone(boxed, max_w)
            self.assertEqual(len(boxed), 6)
            self.assertTrue(boxed[0][0].startswith("╭") and boxed[0][0].endswith("╮"))
            self.assertTrue(boxed[2][0].startswith("├") and boxed[2][0].endswith("┤"))
            self.assertTrue(boxed[-1][0].startswith("╰") and boxed[-1][0].endswith("╯"))
            widths = {DESIGN["cells"](p) for p, _ in boxed}
            self.assertEqual(len(widths), 1, (max_w, widths))
            self.assertLessEqual(next(iter(widths)), max_w)
            # Verify emerald ✓ and amber ▲ status spans actually trigger inside boxed tables
            row_roles = {r for _, sp in boxed for _, _, r in sp}
            self.assertIn("tbl_good_e", row_roles)
            self.assertIn("tbl_warn_z", row_roles)
        self.assertIsNone(DESIGN["render_boxed_md_table_rows"](tbl_lines, 20, offset=1))

    def test_hero_welcome_card_alignment_and_zero_overflow_all_themes(self):
        with tempfile.TemporaryDirectory() as root, patch.dict(os.environ, TESOLO_HOME=root):
            a = self.app()
            for tm in ("dark", "light", "tokyo-night"):
                a.command("/theme " + tm)
                styles = ansi_styles(palette(a.appearance))
                styles["navtext"] = styles["muted"]
                for w, h in ((80, 24), (120, 36), (140, 40), (160, 45)):
                    rows = a.draw(w, h)
                    self.assertEqual(len(rows), h)
                    self.assertTrue(all(native.cell_len(r.text) <= w for r in rows), (tm, w, h))
                    self.assertFalse(any("\033" in r.text for r in rows))
                    self.assertFalse(any("▂▄▆█" in r.text for r in rows), (tm, w, h, "no decorative top-left bars"))
                    # Verify every bordered card row aligns cleanly to the exact same left & right columns
                    card_lines = [r.text for r in rows if r.text.lstrip().startswith(("╭", "│", "├", "╰"))]
                    self.assertGreaterEqual(len(card_lines), 10, (tm, w, h))
                    left_cols = {len(ln) - len(ln.lstrip()) for ln in card_lines}
                    card_widths = {native.cell_len(ln.strip()) for ln in card_lines}
                    self.assertEqual(len(left_cols), 1, (tm, w, h, left_cols))
                    self.assertEqual(len(card_widths), 1, (tm, w, h, card_widths))
                    ansi = paint(rows, [], 0, styles)
                    self.assertIn("\033[0m", ansi)

    def test_wave3_file_badges_breadcrumbs_runway_and_2col_help_cheatsheet(self):
        from tesolo_command_services import _account_summary
        # 1. File-type badge registry + breadcrumb compaction + runway projections
        self.assertEqual(DESIGN["file_type_badge"]("tesolo_design.py"), ("PY", "MODEL"))
        self.assertEqual(DESIGN["file_type_badge"]("web/elite.css"), ("CSS", "LENS"))
        self.assertEqual(DESIGN["file_type_badge"]("src/lib.rs"), ("RS", "AUTO"))
        self.assertEqual(DESIGN["file_type_badge"]("sub dir", is_dir=True), ("DIR", "GPU"))
        self.assertEqual(DESIGN["format_breadcrumb"]("a/b/c", "Workspace", 40), "▸ Workspace › a › b › c")
        self.assertIn("…", DESIGN["format_breadcrumb"]("very/deep/nested/folder/leaf", "Workspace", 26))
        self.assertEqual(DESIGN["format_runway"](20.0, 2.5), ("~8.0h left", "good"))
        self.assertEqual(DESIGN["format_runway"](5.0, 2.5), ("~2.0h left", "warn"))
        self.assertEqual(DESIGN["format_runway"](1.0, 2.5), ("~24m left", "bad"))
        self.assertEqual(DESIGN["format_runway"](200.0, 2.0), ("~4.2d left", "good"))
        self.assertEqual(DESIGN["format_runway"](50.0, 0.0), ("", ""))

        # 2. Multi-account burn-rate & runway projection in /colab-account summary
        acct_res = _account_summary({
            "mode": "auto", "effective_profile": "primary",
            "accounts": [
                {"key": "primary", "authenticated": True, "balance_cu": 40.0, "rate_cu_hr": 2.5, "active_assignments": 1},
                {"key": "backup", "authenticated": True, "balance_cu": 6.0, "rate_cu_hr": 3.0, "active_assignments": 1},
            ],
        })
        self.assertIn("~16.0h left", acct_res.message)
        self.assertIn("~2.0h left", acct_res.message)
        self.assertIn("Total live burn · 5.50 CU/h across 2 active accounts", acct_res.message)
        self.assertIn("46.0 CU pooled · ~8.4h left", acct_res.message)

        # 3. 2-column grouped keycap /help cheat-sheet + /tools category matrix + Tool file badges across viewports
        with tempfile.TemporaryDirectory() as root, patch.dict(os.environ, TESOLO_HOME=root):
            a = self.app()
            a.stats = "Finished in 2.4s  ·  54.8 tok/s"
            a.metrics = {"prompt_tokens": 16384, "decode_rate": 54.8}
            a.add("Tool", "read_file tesolo_design.py  ·  12ms\nedit_file web/elite.css  ·  9ms")
            a.command("/tools")
            a.command("/help")
            for tm in ("dark", "light", "tokyo-night"):
                a.command("/theme " + tm)
                styles = ansi_styles(palette(a.appearance))
                styles["navtext"] = styles["muted"]
                for w, h in ((80, 24), (120, 36), (140, 40)):
                    with patch.object(native.runtime, "_slot", return_value={"ctx": 65536, "instance_slots": 1}):
                        rows = a.draw(w, h)
                        self.assertEqual(len(rows), h)
                        self.assertTrue(all(native.cell_len(r.text) <= w for r in rows), (tm, w, h))
                        self.assertFalse(any("\033" in r.text for r in rows))
                        self.assertFalse(any("▂▄▆█" in r.text for r in rows))
                        joined = "\n".join(r.text for r in rows)
                        if w >= 120:
                            self.assertIn("│", joined, "2-column help divider on wide screen")
                            self.assertIn("◷ 2.4s", joined, "real turn latency telemetry pill")
                        ansi = paint(rows, [], 0, styles)
                        self.assertIn("\033[0m", ansi)

    def test_responsive_zero_overflow_across_80x24_120x36_and_160x45(self):
        from types import SimpleNamespace
        from tesolo_lens_ui import Menu
        from tesolo_lens_live import Snapshot
        with tempfile.TemporaryDirectory() as root, patch.dict(os.environ, TESOLO_HOME=root):
            a = self.app()
            a.metrics = {"prompt_tokens": 24576, "decode_rate": 48.2}
            a.add("You", "Check markdown, code blocks, and slash menu.")
            a.add("Tool", "read_file tesolo_design.py  ·  12ms\ngrep meter tesolo_native.py  ·  9ms")
            a.add("TESolo", (
                "## Status\n"
                "> [!TIP] Clean-room TUI\n"
                "- [x] `grad_bar`\n\n"
                "| GPU | VRAM | Rate | Status |\n"
                "| --- | ---: | ---: | --- |\n"
                "| H100 `[Spot]` | 80 GB | $2.34/h | ✓ Live |\n"
                "| H200 SXM | 141 GB | $5.41/h | ✓ Live |\n\n"
                "```python\n"
                "@dataclass\n"
                "def compute_ratio(prompt_tokens: int, total_window: int) -> float:\n"
                "    return round(prompt_tokens / max(1, total_window), 4)\n"
                "```"
            ))
            a.command("/tools")
            for tm in ("dark", "light", "tokyo-night"):
                a.command("/theme " + tm)
                styles = ansi_styles(palette(a.appearance))
                styles["navtext"] = styles["muted"]
                for w, h in ((80, 24), (120, 36), (160, 45)):
                    with patch.object(native.runtime, "_slot", return_value={"ctx": 65536, "instance_slots": 1}):
                        a.text, a.cursor = "", 0
                        rows = a.draw(w, h)
                        self.assertEqual(len(rows), h)
                        self.assertTrue(all(native.cell_len(r.text) <= w for r in rows), (tm, w, h))
                        self.assertFalse(any("\033" in r.text for r in rows))
                        ansi = paint(rows, [], 0, styles)
                        self.assertIn("\033[0m", ansi)
                        # Interactive / slash menu with category chips
                        a.text, a.cursor = "/", 1
                        m_rows = a.draw(w, h)
                        self.assertEqual(len(m_rows), h)
                        self.assertTrue(all(native.cell_len(r.text) <= w for r in m_rows), (tm, w, h, "menu"))
                        if w >= 80:
                            self.assertTrue(any("MODEL" in r.text or "TOOLS" in r.text for r in m_rows))
                        # Ctrl+P Command Palette
                        a.search = "model"
                        p_rows = a.draw(w, h)
                        self.assertEqual(len(p_rows), h)
                        self.assertTrue(all(native.cell_len(r.text) <= w for r in p_rows), (tm, w, h, "palette"))
                        a.search = None
            # Verify /jlens depth dual-row half-block heatmap renders cleanly at 80x24 and 120x36
            atoms = [dict(id=1, token=" verify", coefficient=0.9, score=3.2, rank=1, lens_probability=0.4, decoder_probability=0.35)]
            base = dict(state="observed", ok=True, completion="c1", checkpoint="demo", layer=4, n_layer=8,
                        revision=1, position=20, phase="thinking", atoms=atoms, token_id=1, token_text=" verify",
                        candidates=atoms, vectors=[], applied=True, pin_ids=[1], watched=atoms, read_version=1,
                        depth_version=1, n_embd=512, residual_norm=1.5, coverage=512, dictionary_size=1000,
                        fit_energy=0.8, _at=native.time.monotonic())
            depth_snap = dict(ok=True, completion="c1", position=20, revision=1, applied=True, layer=4,
                              captured=8, ids=[1, 2], labels=[" verify", " check"],
                              layers=[dict(layer=i, method="measured", alignment=[0.5 - 0.1 * i, -0.4 + 0.1 * i], scores=[1.0, -0.5]) for i in range(8)])
            m = Menu(a.lens, native.live_operation, "RTX 5060 Ti", "depth")
            m.view.data["source"] = base
            m.view.data["ticket"] = SimpleNamespace(result=depth_snap)
            for w, h in ((80, 24), (120, 36), (140, 40)):
                d_rows = m.draw(Snapshot(base, recent=[base]), w, h)
                self.assertEqual(len(d_rows), h)
                self.assertTrue(all(native.cell_len(r.text) <= w for r in d_rows), (w, h, "depth"))
                self.assertTrue(any("▀" in r.text for r in d_rows), (w, h, "halfblock heatmap"))
                self.assertTrue(any("↑ Pos" in r.text for r in d_rows), (w, h, "dual braille upper"))
                self.assertTrue(any("↓ Neg" in r.text for r in d_rows), (w, h, "dual braille lower"))
                self.assertTrue(any("#1 " in r.text for r in d_rows), (w, h, "top directions card"))


    def test_manager_configure_renders_qwen4_base_button(self):
        import re
        import tesolo_design as design
        ansi_re = re.compile(r"\x1b\[[0-9;?]*[ -/]*[@-~]")
        preset = {
            "id": "desktop-base-fast-1m-8slot",
            "target": "desktop",
            "label": "TESolo v3 · Fast-v7 1M (8x128K)",
            "ctx": 1048576,
            "per_instance_ctx": 131072,
            "subagents": 7,
            "output_limit": 16384,
            "quant": "FAST-ACTIVE",
            "kv_type": "h_q4_0",
            "instance_slots": 1,
            "model_family": "qwen4-35b-base",
        }
        est = {
            "ctx_pool": 1048576,
            "effective_pool": 1048576,
            "per_instance_ctx": 131072,
            "solo_tps": 135,
            "agg_tps": 449,
            "per_agent_tps": 56,
            "concurrent_inst_tps": 135,
            "engram_ram_gib": 11.0,
            "slots": 8,
            "active_streams": 8,
            "slots_ok": True,
            "ctx_ok": True,
            "quality_pct": 92.2,
            "vram_pct": 96.6,
            "max_vram_gib": 14.95,
            "vram_cap_gib": 15.48,
            "ram_pct": 66.0,
            "host_ram_gib": 20.5,
            "ram_cap_gib": 31.0,
            "core_gib": 13.9,
            "kv_gib": 0.09,
            "quant_total_gib": 24.9,
            "engram_vram_gib": 0.0,
            "offloaded_layers": 0,
            "headline": "Fits (0.53 GiB VRAM free)",
            "hard_oom": False,
            "vram_free_gib": 0.53,
            "steady_vram_gib": 14.87,
            "overhead_gib": 0.70,
            "deltanet_gib": 0.26,
            "risk_level": "safe",
            "risk_tier": "ok",
            "critical_warnings": [],
            "possible_warnings": [],
        }
        fams = ("qwen4-35b", "qwen4-35b-fast", "qwen4-35b-base", "qwen3.8-flash-next")
        for cols, rows in ((80, 24), (120, 36)):
            state = {
                "params": dict(preset),
                "target": "desktop",
                "status": {"desktop": {"bound_window_count": 0}},
                "winner_esc_confirm": False,
                "toast": "",
                "toast_until": 0.0,
                "theme": "dark",
            }
            view = design.Manager(cols, rows, "gpu_config", state, "step:model")
            view.nav = {}
            out = view.configure(
                [(preset, est)], preset["id"], (1, 2, 3, 4, 8), [], est,
                False, True, {"cost_wide": "Local", "cost_short": "0 CU/h"}, None,
                model_families=fams,
            )
            plain = ansi_re.sub("", out)
            self.assertIn("Qwen4 Base" if cols >= 100 else "Qwen4", plain)
            self.assertIn("Qwen4 Base", plain)
            self.assertIn("Flash-Next", plain)
            self.assertIn("TEQ1", plain)
            if cols >= 100:
                self.assertIn("Stock GGUF · Vanilla", plain)
            # Active button styling must highlight Qwen4 Base, not Personal 1
            btn_bg = view.bg["button"]
            self.assertIn(btn_bg, out)
            model_row = next(ln for ln in out.splitlines() if "Qwen4 Base" in ansi_re.sub("", ln))
            self.assertIn(btn_bg, model_row.split("Qwen4 Base")[0].split("Personal 1")[-1])
            actions = [h[3] for h in view.hits]
            for expected in ("model:0", "model:1", "model:2", "model:3", "windows:4", "windows:8"):
                self.assertIn(expected, actions, (cols, rows, expected))

if __name__ == "__main__":
    unittest.main()

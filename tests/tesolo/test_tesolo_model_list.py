"""The /model list, its window and its sources. Invented names and servers on this computer only."""
from dataclasses import replace
try:
    import fcntl
except ImportError:
    fcntl = None
import gzip
import hashlib
import hmac
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
import json
import os
from pathlib import Path
import tempfile
import threading
import time
import unittest
from unittest.mock import patch
from urllib.parse import parse_qs, urlsplit

from tesolo_cells import cell_len
from tesolo_lens_ui import Row, ansi_styles, DARK, LIGHT, TOKYO_NIGHT, paint
import tesolo_model_list as ml
import tesolo_model_sources as sources
from tesolo_model_handoff import handoff, speaker
from tesolo_models import Model

LOW = ["low", "medium", "high", "xhigh"]


def model(key, label, short, efforts=LOW, effort="high"):
    return dict(id=key, label=label, short=short, efforts=efforts, defaultEffort=effort)


def hub_state(**more):
    """What a TEHarness hub answers, with invented models."""
    data = dict(
        providerPriority=["antigravity", "grok", "codex"],
        providers=dict(
            antigravity=dict(name="Antigravity", short="AGY", models=[
                model("gemini-9-argon", "Gemini 9 Argon", "Gem 9 Argon"),
                model("gemini-9-xenon", "Gemini 9 Xenon", "Gem 9 Xenon", LOW[:3]),
                model("gemini-9-hydrogen", "Gemini 9 Hydrogen", "Gem 9 Hydro"),
                model("gemini-conductor-argon", "Gemini Conductor Argon", "Gem Cond Argon", []),
                model("gemini-conductor", "Gemini Conductor Xenon", "Gem Cond Xenon", [])]),
            codex=dict(name="OpenAI Codex", short="CDX", models=[
                model("gpt-9.2-lyra", "GPT-9.2 Lyra", "GPT-9.2 Lyra", [*LOW, "max"]),
                model("gpt-9.2-vega", "GPT-9.2 Vega", "GPT-9.2 Vega", [*LOW, "max"]),
                model("gpt-9.1-terra", "GPT-9.1 Terra", "GPT-9.1 Terra", [*LOW, "max"]),
                model("gpt-9-mini", "GPT-9-Mini", "GPT-9-Mini", [*LOW, "max"], "medium")]),
            grok=dict(name="xAI Grok", short="GRK", models=[
                model("grok-9.7", "Grok 9.7", "Grok 9.7"),
                model("grok-9.7-build-fast", "Grok 9.7 Fast", "Grok Fast"),
                model("grok-9.6", "Grok 9.6", "Grok 9.6")]),
            claude=dict(name="Claude Code", short="CLD", models=[
                model("claude-opus-9-5", "Claude Opus 9.5", "Opus 9.5", [*LOW, "max"]),
                model("claude-sonnet-9-5", "Claude Sonnet 9.5", "Sonnet 9.5", [*LOW, "max"]),
                model("claude-haiku-9-5", "Claude Haiku 9.5", "Haiku 9.5", LOW[:3], "medium")]),
            teci=dict(name="Not offered in the window", short="X", models=[model("x", "X", "X")])),
        te=dict(label="TE", choices=[dict(id="instance-manager", label="instance-manager", efforts=["off", *LOW])]),
        customProviders=[
            dict(id="local-one", kind="api-key", label="Local One", preset="local", protocol="openai",
                 baseUrl="http://127.0.0.1:8765/v1", model="local-one", enabled=True, hasApiKey=False),
            dict(id="cloud-api", kind="api-key", label="Cloud API", protocol="openai",
                 baseUrl="https://models.example.com/v1", model="cloud-large-3", enabled=True, hasApiKey=True),
            dict(id="my-cli", kind="custom-cli", label="My CLI", command="mycli", model="mycli-default", enabled=True),
            dict(id="switched-off", kind="api-key", label="Switched Off", protocol="openai",
                 baseUrl="https://off.example.com/v1", model="off", enabled=False)],
        leads=[dict(name="private chat", messages=["private text"])], accounts=[dict(email="private")])
    data.update(more)
    return data


def everything(**changes):
    """All agents ready and every endpoint reachable."""
    hub = sources.hub_list(hub_state())
    ready = {name: ml.Agent(name, True) for name in ("codex", "grok", "claude", "gemini")}
    places = tuple(dict(id=c["id"], url=c["baseUrl"], up=True, has_key=True, hub=True)
                   for c in hub["customProviders"] if c.get("baseUrl"))
    return replace(ml.Seen(hub, ready, True, (), places), **changes)


CODEX = ml.Here("agent", "codex", "gpt-9.2-vega")

# TEHarness's own window for the hub above, 100x40 and 60x24. Two texts differ on purpose: a custom program is
# marked "in TEHarness", and the last line names /model NAME where TEHarness has /use <agent>.
WIDE = """
╭━──────────────────────────────────────────────────────────────────━╮
│                                                                    │
│ ◈ SWITCH LEAD MODEL                                          10/19 │
│ ────────────────────────────────────────────────────────────────── │
│ Lead: Example chat  ● CDX → cross-vendor handoff                   │
│  AGY   GRK   ● CDX   CLD   TE   Local                              │
│ ⌕ Filter  Type to filter models or vendors…                        │
│ ────────────────────────────────────────────────────────────────── │
│    ● AGY  Gemini 9 Argon              Gem 9 Argon                  │
│    ● AGY  Gemini 9 Xenon              Gem 9 Xenon                  │
│    ● AGY  Gemini 9 Hydrogen           Gem 9 Hydro                  │
│    ● AGY  Gemini Conductor Argon      Gem Cond Arg…                │
│    ● AGY  Gemini Conductor Xenon      Gem Cond Xen…                │
│    ● GRK  Grok 9.7                    Grok 9.7                     │
│    ● GRK  Grok 9.7 Fast               Grok Fast                    │
│    ● GRK  Grok 9.6                    Grok 9.6                     │
│    ● CDX  GPT-9.2 Lyra                GPT-9.2 Lyra                 │
│  ▸ ● CDX  GPT-9.2 Vega                GPT-9.2 Vega   ✓ Active      │
│    ● CDX  GPT-9.1 Terra               GPT-9.1 Terra                │
│    ● CDX  GPT-9-Mini                  GPT-9-Mini                   │
│    ● CLD  Claude Opus 9.5             Opus 9.5                     │
│    ● CLD  Claude Sonnet 9.5           Sonnet 9.5                   │
│    ● CLD  Claude Haiku 9.5            Haiku 9.5                    │
│    ● TE   instance-manager · Pick G…  instance-man…                │
│    ◆ Local Local One                   Local One                   │
│    ◆ API  Cloud API · cloud-large-3   Cloud API                    │
│    ▸ CLI  My CLI · mycli-default      My CLI         in TEHarness  │
│ ────────────────────────────────────────────────────────────────── │
│ Switching vendor resets session & hands off context · /model NAME  │
│ ↑↓ choose · Enter switch · Type filter · ←/→ vendor · Esc close    │
│                                                                    │
╰────────────────────────────────────────────────────────────────────╯
"""
NARROW = """
╭━──────────────────────────────────────────────────━╮
│ ◈ SWITCH LEAD MODEL                          10/19 │
│ ────────────────────────────────────────────────── │
│ Lead: Example chat  ● CDX → cross-vendor handoff   │
│  AGY   GRK   ● CDX   CLD   TE   Local              │
│ ⌕ Filter  Type to filter models or vendors…        │
│ ────────────────────────────────────────────────── │
│    ● AGY  Gemini Conductor Argon                   │
│    ● AGY  Gemini Conductor Xenon                   │
│    ● GRK  Grok 9.7                                 │
│    ● GRK  Grok 9.7 Fast                            │
│    ● GRK  Grok 9.6                                 │
│    ● CDX  GPT-9.2 Lyra                             │
│  ▸ ● CDX  GPT-9.2 Vega               ✓ Active      │
│    ● CDX  GPT-9.1 Terra                            │
│    ● CDX  GPT-9-Mini                               │
│    ● CLD  Claude Opus 9.5                          │
│    ● CLD  Claude Sonnet 9.5                        │
│    ● CLD  Claude Haiku 9.5                         │
│    ● TE   instance-manager · Pick G…               │
│ ────────────────────────────────────────────────── │
│ ↑↓ choose · Enter switch · Type filter · Esc close │
╰────────────────────────────────────────────────────╯
"""


def window(seen=None, here=CODEX, name="Example chat"):
    box = [seen or everything(), here]
    win = ml.ModelWindow(lambda: tuple(box), name)
    win.box_of = box
    return win


def screen(win, w, h, theme="dark"):
    return win.draw([Row("chat " + str(y)) for y in range(h)], w, h, theme)


def text_of(win, w, h):
    rows = screen(win, w, h)
    left, top, width, height = win.box
    return "\n".join(ml.cells(row.text, left, width) for row in rows[top:top + height])


class ListTests(unittest.TestCase):
    def test_same_rows_order_and_layout_as_teharness(self):
        for size, picture in (((100, 40), WIDE), ((60, 24), NARROW)):
            with self.subTest(size=size):
                self.assertEqual(text_of(window(), *size).splitlines(), picture.strip("\n").splitlines())

    def test_groups_follow_the_hub_and_leave_out_what_needs_it(self):
        rows, groups = ml.build(everything(), CODEX)
        self.assertEqual([g.short for g in groups], ["AGY", "GRK", "CDX", "CLD", "TE", "Local"])
        self.assertEqual([g.name for g in groups][-2:], ["TE", "Local Models, Custom APIs & CLIs"])
        self.assertEqual([rows[g.start].group for g in groups], list(range(6)))
        self.assertNotIn("teci", {r.vendor for r in rows})
        self.assertEqual([r.label for r in rows if r.current], ["GPT-9.2 Vega"])
        rows, _ = ml.build(everything(), replace(CODEX, vendor="claude", model="claude-haiku-9-5"))
        self.assertEqual([r.key for r in rows if r.current], ["claude::claude-haiku-9-5"])

    def test_without_a_hub_the_agents_own_menus_make_the_list(self):
        def agents(command="agy"):
            return dict(codex=ml.Agent("codex", True, rows=(Model("gpt-9.2-lyra", ("low", "high"), True, "high"),
                                                            Model("gpt-9.1-terra", ("low",)))),
                        gemini=ml.Agent(command, True, "unsure", (Model("gemini-9-argon-low"), Model("gemini-9-argon-high"),
                                                                  Model("gemini-9-xenon", ("low", "high")))),
                        grok=ml.Agent("grok", True, "missing"), claude=ml.Agent("claude", False))
        rows, groups = ml.build(ml.Seen(agents=agents(), reading=("claude",)), ml.Here("agent", "codex"))
        self.assertEqual([g.short for g in groups], ["AGY", "CDX", "GRK", "CLD", "TE"])
        names = [(r.badge, r.label, r.short, r.efforts, r.note) for r in rows]
        self.assertEqual(names[:4], [("AGY", "Gemini 9 Argon", "Gem 9 Argon", ("low", "high"), ""),
                                     ("AGY", "Gemini 9 Xenon", "Gem 9 Xenon", ("low", "high"), ""),
                                     ("CDX", "GPT-9.2 Lyra", "GPT-9.2 Lyra", ("low", "high"), ""),
                                     ("CDX", "GPT-9.1 Terra", "GPT-9.1 Terra", ("low",), "")])
        self.assertEqual([(r.label, r.note, r.again) for r in rows[4:]],
                         [("Grok CLI", "not signed in", True), ("Claude Code", "not installed", False),
                          ("instance-manager · Pick GPU → this chat", "not installed", False)])
        self.assertTrue(rows[2].current)         # no model chosen, so it is the agent's default
        self.assertEqual(ml.build(ml.Seen(agents=agents("gemini")), CODEX)[1][0].short, "GEM")

    def test_a_running_model_nobody_lists_is_still_shown(self):
        rows, _ = ml.build(everything(), replace(CODEX, model="gpt-99-private"))
        self.assertEqual([(r.label, r.model) for r in rows if r.current], [("GPT-99 Private", "gpt-99-private")])

    def test_custom_entries_say_why_they_cannot_be_used(self):
        seen = everything(places=(dict(id="local-one", url="http://127.0.0.1:8765/v1", up=False, has_key=False, hub=True),))
        notes = {r.short: (r.note, r.reason) for r in ml.build(seen, CODEX)[0] if r.vendor == "custom"}
        self.assertEqual(notes["Local One"], ("not running", "Nothing answers at http://127.0.0.1:8765/v1."))
        self.assertEqual(notes["Cloud API"][0], "needs its key")
        self.assertIn("providers.json", notes["Cloud API"][1])
        self.assertEqual(notes["My CLI"][0], "in TEHarness")

    def test_gpus_join_only_while_they_run(self):
        def gpu(slot, **more):
            return dict(dict(slot=slot, active=True, healthy=True, starting=False, model="m", used=1, places=4), **more)
        gpus = (gpu(0, used=8, places=8), gpu(1, used=1, places=1), gpu(2, active=False), gpu(3, starting=True),
                gpu(4, healthy=False), gpu(5))
        seen = everything(gpus=gpus)
        rows, _ = ml.build(seen, CODEX)
        shown = {r.name: (r.note, r.again) for r in rows if r.target[:1] == ("gpu",)}
        self.assertEqual(shown, {"Desktop": ("8/8 in use", True), "Colab 1": ("1/1 in use", False),
                                 "Colab 3": ("starting", False), "Colab 4": ("reconnecting", False), "Colab 5": ("", False)})
        self.assertEqual(ml.gpu_row(2, seen, CODEX).note, "GPU off")
        self.assertEqual(ml.gpu_row(1, seen, replace(CODEX, parked=1)).note, "")   # its own place
        rows, _ = ml.build(seen, ml.Here("gpu", model="m", slot=5))
        self.assertEqual([r.name for r in rows if r.current], ["TE", "Colab 5"])
        off, _ = ml.build(everything(gpus=(), manager=False), CODEX)
        manager = next(r for r in off if r.target == ("manager",))
        self.assertEqual((manager.note, manager.again), ("not installed", False))

    def test_a_gpu_of_the_hub_is_listed_once(self):
        hub = sources.hub_list(hub_state(customProviders=[dict(
            id="big", kind="api-key", label="Big Local", preset="local", protocol="openai",
            baseUrl=f"http://127.0.0.1:{18099+1}/v1", model="big-1", enabled=True)]))
        gpus = (dict(slot=0, active=True, healthy=True, starting=False, model="big-1", used=1, places=8),)
        rows, _ = ml.build(everything(hub=hub, gpus=gpus, places=()), ml.Here("gpu", model="big-1", slot=0))
        own = [r for r in rows if r.vendor == "custom"]
        self.assertEqual([(r.label, r.current, r.target) for r in own], [("Big Local · big-1", True, ("gpu", 0))])

    def test_places_of_this_computer(self):
        places = (dict(id="mine", label="Mine", url="https://api.example.com/v1", model="large", needs_key=True, has_key=False,
                       entry=dict(api_key_env="MINE_KEY")),
                  dict(id="Ollama tiny", label="Ollama", url="http://127.0.0.1:11434/v1", model="tiny", up=True),
                  dict(kind="rental", id="r", label="Rented A9", url="http://127.0.0.1:23456/v1", model="wide"))
        rows, groups = ml.build(ml.Seen(places=places), ml.Here("rental", model="wide", url="http://127.0.0.1:23456/v1"))
        own = [(r.badge, r.label, r.note, r.current) for r in rows if r.vendor == "custom"]
        self.assertEqual(own, [("API", "Mine · large", "key not set", False), ("Local", "Ollama · tiny", "", False),
                               ("Local", "Rented A9 · wide", "", True)])
        self.assertIn(("Set MINE_KEY. Enter again tries without it.", True), [(r.reason, r.again) for r in rows])
        self.assertEqual(groups[-1].short, "Local")

    def test_another_model_on_a_known_server_has_its_own_row(self):
        url = "http://127.0.0.1:8765/v1"
        rows, _ = ml.build(everything(), ml.Here("endpoint", model="local-two", url=url, entry="local-one"))
        own = [(r.label, r.current, r.target[1]["url"]) for r in rows if r.target[:1] == ("endpoint",) and "local" in r.model]
        self.assertEqual(own, [("Local One", False, url), ("Local One · local-two", True, url)])
        rows, _ = ml.build(ml.Seen(), ml.Here("endpoint", model="big", url="https://api.example.com/v1"))
        self.assertEqual([(r.badge, r.label) for r in rows if r.current], [("API", "api.example.com · big")])

    def test_names_find_what_teharness_finds(self):
        rows, _ = ml.build(everything(), CODEX)
        for text, key, effort in (
                ("gpt-9-mini", "codex::gpt-9-mini", ""), ("Opus 9.5", "claude::claude-opus-9-5", ""),
                ("grok", "grok::grok-9.7", ""), ("agy", "antigravity::gemini-9-argon", ""),
                ("claude:haiku", "claude::claude-haiku-9-5", ""), ("codex:", "codex::gpt-9.2-lyra", ""),
                ("gemini-9-argon-high", "antigravity::gemini-9-argon", "high"), ("terra", "codex::gpt-9.1-terra", ""),
                ("custom:cloud-api", "custom::cloud-api", ""), ("cloud-large-3", "custom::cloud-api", ""),
                ("instance-manager", "te::instance-manager", "")):
            with self.subTest(text=text):
                row, level = ml.find(rows, text, CODEX)
                self.assertEqual((row.key, level), (key, effort))
        self.assertEqual(ml.find(rows, "no-such-model", CODEX), (None, ""))
        self.assertEqual([ml.named_slot(t) for t in ("desktop", "colab:8", "slot:0", "colab:9", "codex")],
                         [0, 8, 0, None, None])
        self.assertTrue(ml.named(rows[0], "agy"))
        self.assertFalse(ml.named(rows[0], "argon"))


class WindowTests(unittest.TestCase):
    def test_moving_marks_and_choosing(self):
        win = window()
        self.assertEqual(win.key("ENTER"), ("close",))      # the running model
        for key, label in (("DOWN", "GPT-9.1 Terra"), ("UP", "GPT-9.2 Vega"), ("RIGHT", "Claude Opus 9.5"),
                           ("LEFT", "GPT-9.2 Lyra"), ("TAB", "Claude Opus 9.5"), ("SHIFT_TAB", "GPT-9.2 Lyra"),
                           ("HOME", "Gemini 9 Argon"), ("UP", "My CLI · mycli-default"), ("DOWN", "Gemini 9 Argon"),
                           ("PAGEDOWN", "Grok 9.7 Fast"), ("PAGEUP", "Gemini 9 Argon"), ("END", "My CLI · mycli-default")):
            self.assertIsNone(win.key(key))
            self.assertEqual(win.state()[4][win.index].label, label, key)
        win.key("HOME")
        kind, row = win.key("ENTER")
        self.assertEqual((kind, row.key), ("choose", "antigravity::gemini-9-argon"))
        self.assertEqual(win.key("ALT_M"), ("close",))

    def test_filter_words_and_escape(self):
        win = window()
        for key in "gem xen":
            win.key(key)
        self.assertEqual([r.short for r in win.state()[4]], ["Gem 9 Xenon", "Gem Cond Xenon"])
        self.assertIn("2/19 matched", text_of(win, 100, 40))
        win.key("TAB")
        self.assertEqual(win.index, 1)
        win.key("BACKSPACE")
        self.assertEqual((win.query, win.index), ("gem xe", 0))
        self.assertIsNone(win.key("ESC"))
        self.assertEqual((win.query, win.key("ESC")), ("", ("close",)))
        for key in "zzz":
            win.key(key)
        self.assertIn('No matching models for "zzz" (Esc clears filter)', text_of(win, 100, 40))
        self.assertIsNone(win.key("ENTER"))
        win.key("CTRL_U")
        self.assertEqual(win.query, "")

    def test_an_unusable_row_says_why_and_a_hint_can_be_confirmed(self):
        agents = dict(everything().agents, claude=ml.Agent("claude", False), grok=ml.Agent("grok", True, "missing"))
        win = window(everything(agents=agents))
        for key in "opus":
            win.key(key)
        for _ in range(2):
            self.assertIsNone(win.key("ENTER"))
        self.assertIn("Claude Code is not installed on this computer.", text_of(win, 100, 40))
        self.assertIn("not installed", text_of(win, 60, 24))
        win.key("CTRL_U")
        for key in "9.6":
            win.key(key)
        self.assertIsNone(win.key("ENTER"))
        self.assertIn("Enter again switches anyway", text_of(win, 60, 24))
        self.assertEqual(win.key("ENTER")[1].key, "grok::grok-9.6")

    def test_late_rows_never_move_the_chosen_one(self):
        first = ml.Seen(agents={"codex": ml.Agent("codex", True, rows=(Model("gpt-9.2-vega"), Model("gpt-9.1-terra")))},
                        reading=("TEHarness",))
        win = window(first)
        win.key("DOWN")
        self.assertIn("reading… · ", text_of(win, 100, 40))
        win.box_of[0] = everything()
        self.assertIn("GPT-9.1 Terra", next(r for r in text_of(win, 100, 40).splitlines() if "▸ ●" in r))
        self.assertEqual(win.key("ENTER")[1].model, "gpt-9.1-terra")
        fresh = window(first)                    # nobody moved: the running model stays chosen
        fresh.key("x"), fresh.key("BACKSPACE")
        fresh = window(first)
        text_of(fresh, 100, 40)
        fresh.box_of[0] = everything()
        text_of(fresh, 100, 40)
        self.assertEqual(fresh.state()[4][fresh.index].label, "GPT-9.2 Vega")

    def test_mouse(self):
        win = window()
        screen(win, 100, 40)
        left, top, width, _ = win.box
        y = next(y for y, row in win.hits.items() if row.model == "grok-9.6")
        self.assertEqual(win.pointer(0, left + 5, y + 1)[1].model, "grok-9.6")
        self.assertIsNone(win.pointer(0, left + 5, top + 3))
        self.assertEqual(win.pointer(0, 1, 1), ("close",))
        win.pointer(65, 30, 20)
        self.assertEqual(win.state()[4][win.index].label, "GPT-9.1 Terra")
        for _ in range(40):
            win.pointer(65, 30, 20)
        self.assertEqual(win.index, 18)          # the wheel stops at the end

    def test_every_size_and_theme_fills_the_screen_exactly(self):
        for theme, colors in (("dark", DARK), ("light", LIGHT), ("tokyo-night", TOKYO_NIGHT)):
            style = dict(ansi_styles(colors), backdrop=ml.backdrop_style(theme))
            for w, h in ((60, 24), (80, 24), (100, 40), (140, 45), (34, 14), (33, 10), (20, 5), (12, 3), (4, 2), (1, 1)):
                for query in ("", "gem", "zzz"):
                    with self.subTest(theme=theme, size=(w, h), query=query):
                        win = window()
                        win.message = "One short reason."
                        win.query = query
                        rows = screen(win, w, h, theme)
                        self.assertEqual(len(rows), h)
                        self.assertEqual({cell_len(r.text) for r in rows}, {w})
                        self.assertTrue(paint(rows, [], 0, style))

    def test_no_text_can_break_out_of_its_row(self):
        hub = sources.hub_list(hub_state(customProviders=[dict(
            id="bad", kind="api-key", label="\x1b[31mred\nline", baseUrl="http://127.0.0.1:8765/v1", model="m\x07", enabled=True)]))
        rows = screen(window(everything(hub=hub), name="na\x1b[2Jme"), 100, 40)
        self.assertFalse([r for r in rows if "\x1b" in r.text or "\n" in r.text or "\x07" in r.text])


class Private(unittest.TestCase):
    def setUp(self):
        self.home = Path(self.enterContext(tempfile.TemporaryDirectory()))
        env = dict(HOME=str(self.home), PATH="/usr/bin:/bin", LANG="C.UTF-8", XDG_STATE_HOME=str(self.home / "state"))
        self.enterContext(patch.dict(os.environ, env, clear=True))

    def serve(self, answer):
        """answer(path, headers) returns (status, data, extra headers)."""
        class Page(BaseHTTPRequestHandler):
            def log_message(self, *_):
                pass

            def do_GET(self):
                status, data, more = answer(self.path, self.headers)
                body = json.dumps(data).encode()
                if more.get("Content-Encoding") == "gzip":
                    body = gzip.compress(body)
                self.send_response(status)
                for key, value in dict({"Content-Length": str(len(body))}, **more).items():
                    self.send_header(key, value)
                self.end_headers()
                try:
                    self.wfile.write(body)
                except OSError:
                    pass
        server = ThreadingHTTPServer(("127.0.0.1", 0), Page)
        server.daemon_threads = True
        self.addCleanup(server.server_close)
        self.addCleanup(server.shutdown)
        threading.Thread(target=server.serve_forever, args=(.02,), daemon=True).start()
        return f"http://127.0.0.1:{server.server_port}"

    def private(self, path, text, mode=0o600):
        path.parent.mkdir(parents=True, exist_ok=True, mode=0o700)
        path.write_text(text)
        path.chmod(mode)
        return path

    def rental(self, url="http://127.0.0.1:23456/v1", **more):
        """A rented GPU. It runs while the returned file is locked."""
        name = "tegpu-" + "ab" * 12
        row = dict(id=name, endpoint_url=url, model="wide", gpu_id="A9", tools=True, expires=time.time() + 600, slots=2,
                   instance_slots=1, context=4096, output_limit=512, timeout=0, idle_timeout=15, api_key="private", **more)
        path = self.private(sources._rental_folder() / (name + ".json"), json.dumps(row))
        lock = path.open("r+b")
        self.addCleanup(lock.close)
        return name, lock


class SourceTests(Private):
    def hub(self, *, honest=True, state=None):
        self.token = "thop_" + "a1" * 21 + "b"
        mark = hashlib.sha256(b"teharness-operator:" + self.token.encode()).hexdigest()[:16]
        self.asked = []

        def answer(path, headers):
            self.asked.append((path.partition("?")[0], headers.get("Authorization")))
            where = urlsplit(path)
            if where.path == "/health":
                return 200, dict(service="teharness", operatorAuth=dict(mode="required", fingerprint=mark)), {}
            if where.path == "/health/operator-proof":
                nonce = parse_qs(where.query)["nonce"][0]
                key = self.token if honest else "other"
                proof = hmac.new(key.encode(), b"teharness-operator-proof:v1:" + nonce.encode(), "sha256").hexdigest()
                return 200, dict(proof=proof), {}
            if headers.get("Authorization") != "Bearer " + self.token:
                return 401, {}, {}
            return 200, state or hub_state(), {"Content-Encoding": "gzip"}
        os.environ["TESOLO_TEHARNESS_URL"] = self.serve(answer)
        return self.private(self.home / "state/teharness/operator-token", self.token)

    def test_hub_list_is_read_with_the_saved_sign_in(self):
        self.hub()
        data = sources.read_hub()
        self.assertEqual(data["providerPriority"], ["antigravity", "grok", "codex"])
        self.assertNotIn("private", json.dumps(data))
        self.assertEqual([auth for _, auth in self.asked[:2]], [None, None])

    def test_the_sign_in_never_goes_to_a_server_that_cannot_prove_itself(self):
        self.hub(honest=False)
        with self.assertRaisesRegex(sources.Missing, "could not be confirmed"):
            sources.read_hub()
        self.assertEqual({auth for _, auth in self.asked}, {None})
        self.assertNotIn("/api/state", [path for path, _ in self.asked])

    def test_an_open_token_file_is_not_used(self):
        self.hub().chmod(0o644)
        with self.assertRaisesRegex(sources.Missing, "needs a sign-in"):
            sources.read_hub()

    def test_only_a_hub_on_this_computer_is_asked(self):
        os.environ["TESOLO_TEHARNESS_URL"] = "http://hub.example.com:45280"
        self.assertEqual(sources.hub_addresses(), ["http://127.0.0.1:45280", f"http://127.0.0.1:{45280+1}"])
        os.environ["TESOLO_TEHARNESS_URL"] = "off"
        self.assertEqual(sources.hub_addresses(), [])

    def manager(self, body):
        path = self.private(self.home / "manager.py", body, 0o700)
        os.environ["TESOLO_INSTANCE_MANAGER"] = str(path)
        return path

    def test_gpus_come_from_the_read_only_status(self):
        self.manager("""import json, sys
a = sys.argv
open(__file__ + ".asked", "a").write(json.dumps(a[1:]) + "\\n")
assert a[a.index("--action") + 1] == "join-status"
json.dump(dict(ok=True, desktop=dict(active=True, healthy=True, model="big-1", instance_slots=8, free_instance_slots=5,
                                     bound_window_count=2),
               slots={"3": dict(active=False), "9": dict(active=True), "x": 1}), open(a[a.index("--result-file") + 1], "w"))
""")
        rows = sources.read_gpus()
        self.assertEqual([(r["slot"], r["active"], r["used"], r["places"]) for r in rows], [(0, True, 3, 8), (3, False, 0, None)])
        self.assertNotIn("--tesolo-home", (self.home / "manager.py.asked").read_text())
        self.manager("raise SystemExit(3)")
        with self.assertRaisesRegex(sources.Missing, "does not answer"):
            sources.read_gpus()

    @unittest.skipIf(fcntl is None, "POSIX fcntl.flock required")
    def test_a_rental_counts_while_its_connection_is_held(self):
        name, lock = self.rental()
        self.assertEqual(list(sources.rentals()), [])
        fcntl.flock(lock, fcntl.LOCK_EX)
        row, = sources.rentals()
        self.assertEqual((row["id"], row["url"], len(row["settings"])), (name, "http://127.0.0.1:23456/v1", 6))
        self.assertNotIn("private", json.dumps(row))
        share = sources.RentalHold(name)
        with share.path.open("rb") as other, self.assertRaises(BlockingIOError):
            fcntl.flock(other, fcntl.LOCK_SH | fcntl.LOCK_NB)
        share.close()
        self.assertFalse(share.path.exists())
        fcntl.flock(lock, fcntl.LOCK_UN)
        with self.assertRaisesRegex(ValueError, "has ended"):
            sources.RentalHold(name)
        self.assertEqual(list((sources._rental_folder() / "holders" / name).iterdir()), [])

    def test_private_servers_and_keys(self):
        seen = []

        def answer(path, headers):
            seen.append(headers.get("Authorization"))
            return (200, dict(data=[dict(id="tiny"), dict(id=5), "x"]), {}) if seen[-1] else (401, {}, {})
        url = self.serve(answer) + "/v1"
        self.assertEqual(sources._ask_server(url), (True, True, []))
        self.assertEqual(sources._ask_server(url, {"Authorization": "Bearer k"}), (True, False, ["tiny"]))
        self.assertTrue(sources.answers(url))
        self.assertFalse(sources.answers("http://127.0.0.1:1/v1"))
        self.assertTrue(sources.answers("https://api.example.invalid/v1"))   # found out by the first message
        with patch.object(sources, "SERVERS", ((urlsplit(url).port, "Test server"),)):
            self.assertEqual(sources.read_places(), ())
        plain = self.serve(lambda *_: (200, dict(data=[dict(id="tiny")]), {})) + "/v1"
        with patch.object(sources, "SERVERS", ((urlsplit(plain).port, "Test server"),)):
            self.assertEqual([(p["label"], p["model"], p["url"]) for p in sources.read_places()], [("Test server", "tiny", plain)])
            self.assertEqual(sources.read_places(sources.hub_list(hub_state(customProviders=[]))), ())
        stuck = self.serve(lambda *_: (time.sleep(.5), (200, {}, {}))[1]) + "/v1"
        self.assertEqual(sources._ask_server(stuck, timeout=.05)[0], None)
        self.assertTrue(sources.answers(stuck))

    def test_the_last_list_opens_at_once_and_a_slow_source_fills_in(self):
        gate = threading.Event()
        self.addCleanup(gate.set)
        self.enterContext(patch.object(sources, "SERVERS", ()))
        self.enterContext(patch.object(sources, "agent_here", lambda name, account=None: ml.Agent(name, name == "codex")))
        folder, here = self.home / "state/tesolo", ml.Here("agent", "codex", "gpt-9.2-vega")

        def catalog(read):
            self.enterContext(patch.object(sources, "read_hub", read))
            made = sources.Catalog(folder)
            self.addCleanup(made.close)
            return made

        def finish(made):
            end = time.monotonic() + 5
            while made.jobs and time.monotonic() < end:
                time.sleep(.005)
            self.assertFalse(made.jobs)
            return made.seen(here)
        first = catalog(lambda: sources.hub_list(hub_state()))
        first.refresh(here, self.home)
        self.assertEqual(len(ml.build(finish(first), here)[0]), 19)
        self.assertEqual((folder / "model-list.json").stat().st_mode & 0o777, 0o600)

        def slow():
            gate.wait(5)
            raise sources.Missing("TEHarness hub does not answer", passing=True)
        second = catalog(slow)
        start = time.monotonic()
        second.refresh(here, self.home)
        seen = second.seen(here)
        self.assertLess(time.monotonic() - start, .5)
        self.assertEqual((len(ml.build(seen, here)[0]), seen.reading), (19, ("TEHarness",)))
        gate.set()
        self.assertEqual(finish(second).missing, ("TEHarness hub does not answer · last known list",))
        gone = catalog(lambda: (_ for _ in ()).throw(sources.Missing("TEHarness hub not found")))
        gone.refresh(here, self.home)
        seen = finish(gone)
        self.assertIsNone(seen.hub)
        self.assertEqual(seen.missing, ("TEHarness hub not found · list from this computer",))
        self.assertIn(seen.missing[0], text_of(window(seen), 100, 40))

    def test_a_damaged_cache_is_ignored(self):
        self.private(self.home / "model-list.json", '{"version": 1, "hub": [], "agents": {"codex": [5]}}')
        made = sources.Catalog(self.home)
        made.load()
        self.assertEqual((made.hub, made.agents), (None, {}))


class HandoffTests(unittest.TestCase):
    chat = [dict(role=role, content=text) for role, text in (
        ("user", "Rename the valve."), ("assistant", "Done, it is called V7."), ("user", "And the pump?"),
        ("assistant", "The pump is P2 now."))]

    def test_the_whole_conversation_goes_along_with_its_speakers(self):
        text = handoff(self.chat, "Codex", name="Plant", folder="/work/plant", voices=((0, "Claude"), (2, "Codex")))
        for part in ("Rename the valve.", "V7", "And the pump?", "P2", "Plant", "/work/plant"):
            self.assertIn(part, text)
        self.assertLess(text.index("Rename the valve."), text.index("The pump is P2 now."))
        self.assertEqual([speaker(((0, "Claude"), (2, "Codex")), i) for i in range(4)], ["Claude", "Claude", "Codex", "Codex"])
        self.assertEqual(handoff([], "Codex"), "")

    def test_a_long_chat_is_cut_but_keeps_its_beginning_and_end(self):
        long = [dict(role="user" if i % 2 == 0 else "assistant", content=f"Part {i} " + "word " * 900) for i in range(120)]
        start = time.monotonic()
        text = handoff(long, "Codex", size=20000)
        self.assertLess(time.monotonic() - start, 1)
        self.assertLessEqual(len(text), 20000)
        self.assertIn("Part 119", text)
        self.assertIn("Part 0", text)


if __name__ == "__main__":
    unittest.main()

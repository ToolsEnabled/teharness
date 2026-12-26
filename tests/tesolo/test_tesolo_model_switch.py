"""A chat goes on with another model: fake agents, a fake endpoint and a fake Instance Manager on this computer."""
try:
    import fcntl
except ImportError:
    fcntl = None
import json
import os
import threading
import time
import unittest
from unittest.mock import patch
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

from tesolo_cells import cell_len
from tesolo_lens_controls import read_key
from tesolo_lens_ui import _detect_theme_from_style, ansi_styles, DARK, LIGHT, paint
import tesolo_model_list as ml
import tesolo_model_sources as sources
import tesolo_model_switch as switch
import tesolo_native as native
from test_tesolo_model_list import Private, hub_state
import test_tesolo_providers as fixtures

AGENT = fixtures.FIXTURE.replace("record(cli=cli,", "record(prompt=prompt,cli=cli,").replace(
    'if case == "stalled":', 'while (root/"hold").exists():\n    time.sleep(.01)\nif case == "stalled":', 1)

MANAGER = '''import json, os, signal, sys, time
from pathlib import Path
a = sys.argv[1:]
here = Path(__file__).parent
def v(key, default=""):
    return a[a.index(key) + 1] if key in a else default
action = v("--action")
with (here / "manager.log").open("a") as out:
    out.write(json.dumps(dict(args=a, token=os.environ.get("TESOLO_WINDOW_TOKEN"), home=os.environ.get("TESOLO_HOME"))) + "\\n")
plan = json.loads((here / "manager.json").read_text())
if plan.get("stubborn"):
    signal.signal(signal.SIGTERM, signal.SIG_IGN)
if action == "join-status":
    result = plan["status"]
elif action in ("attach", "popup"):
    while (here / "hold-manager").exists():
        time.sleep(.01)
    slot = int(v("--slot") or plan.get("picked", 2))
    if plan.get(action):
        result = plan[action]
    else:
        home = Path(v("--tesolo-home") or here / "manager-home")
        target = "desktop" if slot == 0 else "g4"
        record = dict(window_pid=os.getppid(), window_token=os.environ["TESOLO_WINDOW_TOKEN"], target=target, slot=slot,
                      session_name="example", session_id=v("--session-id"), allocation_id="lease-" + str(slot),
                      output_limit=3072, model="gpu-model", slots=3, instance_slots=8, ctx=65536, idle_timeout=15)
        path = home / "window-instances" / ("win-" + os.environ["TESOLO_WINDOW_TOKEN"] + ".json")
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_text(json.dumps(record))
        runtime = Path(os.environ["QWEN4_STATE_ROOT"]) / "runtime"
        runtime.mkdir(parents=True, exist_ok=True)
        name = "desktop-slot-0.json" if slot == 0 else f"colab-slot-{slot}.json"
        (runtime / name).write_text(json.dumps(dict(record, active=True)))
        result = dict(ok=True, instance=dict(record, window_path=str(path)))
else:
    raise SystemExit(0)
if v("--result-file"):
    Path(v("--result-file")).write_text(json.dumps(result))
'''


def gpu(slot, **more):
    return dict(dict(active=True, healthy=True, model="gpu-model", instance_slots=8, free_instance_slots=5,
                     bound_window_count=3), **more)


class Chats(Private):
    def setUp(self):
        super().setUp()
        self.work = self.home / "workspace"
        self.work.mkdir()
        for name in ("codex", "claude", "grok", "agy", "gemini"):
            self.private(self.home / name, AGENT, 0o700)
        for name in (".codex/auth.json", ".claude/.credentials.json", ".grok/auth.json"):
            self.private(self.home / name, "{}")     # only looked for, never read
        os.environ.update(PATH=str(self.home), FAKE_DIR=str(self.home), TERM="xterm-256color",
                          QWEN4_STATE_ROOT=str(self.home / "slots"))
        self.posts = []
        self.answer = "endpoint reply"
        self.url = self.endpoint()
        self.hub = hub_state()
        self.hub["customProviders"][0]["baseUrl"] = self.url
        for target, name, value in ((native, "HOME", self.home / "state/tesolo"), (sources, "SERVERS", ()),
                                    (sources, "read_hub", lambda: sources.hub_list(self.hub)),
                                    (native.LiveSession, "start", lambda *a: None),
                                    (native, "request", lambda *a, **k: dict(ok=True, model_alias="gpu-model")),
                                    (native, "lens_request", lambda *a: lambda **k: {})):
            self.enterContext(patch.object(target, name, value))

    def endpoint(self):
        state = self

        class Page(BaseHTTPRequestHandler):
            def log_message(self, *_):
                pass

            def send(self, body, kind="application/json"):
                self.send_response(200)
                self.send_header("Content-Type", kind)
                self.send_header("Content-Length", str(len(body)))
                self.end_headers()
                try:
                    self.wfile.write(body)
                except OSError:
                    pass

            def do_GET(self):
                self.send(json.dumps(dict(data=[dict(id="local-one"), dict(id="local-two")])).encode())

            def do_POST(self):
                if self.path == "/v1/auth/session":
                    self.rfile.read(int(self.headers.get("Content-Length") or 0))
                    self.send_error(404)
                    return
                state.posts.append(json.loads(self.rfile.read(int(self.headers["Content-Length"]))))
                row = dict(choices=[dict(delta=dict(content=state.answer), finish_reason="stop")])
                self.send(b"data: " + json.dumps(row).encode() + b"\n\ndata: [DONE]\n\n", "text/event-stream")
        server = ThreadingHTTPServer(("127.0.0.1", 0), Page)
        server.daemon_threads = True
        self.addCleanup(server.server_close)
        self.addCleanup(server.shutdown)
        threading.Thread(target=server.serve_forever, args=(.02,), daemon=True).start()
        self.server = server
        return f"http://127.0.0.1:{server.server_port}/v1"

    def manager(self, **plan):
        """Desktop is full, Colab 1 is taken, Colab 2 is free and Colab 3 is off."""
        slots = {"1": gpu(1, instance_slots=1, free_instance_slots=0, bound_window_count=1), "2": gpu(2),
                 "3": gpu(3, active=False)}
        full = gpu(0, free_instance_slots=0, bound_window_count=8)
        plan.setdefault("status", dict(ok=True, desktop=full, slots=slots))
        self.private(self.home / "manager.json", json.dumps(plan))
        os.environ["TESOLO_INSTANCE_MANAGER"] = str(self.private(self.home / "manager.py", MANAGER, 0o700))

    def calls(self, action=""):
        path = self.home / "manager.log"
        rows = [json.loads(line) for line in path.read_text().splitlines()] if path.exists() else []
        return [r for r in rows if action in ("", r["args"][r["args"].index("--action") + 1])]

    def app(self, *options, agent="codex"):
        source = ["--provider", agent] if agent else []
        app = native.App(native.parser().parse_args([*source, "--workspace", str(self.work), "--tools", "off", *options]))
        for close in (app.models.close, app.controls.close, lambda: app.close_tools(True), app.cancel,
                      lambda: (self.home / "hold").unlink(missing_ok=True)):
            self.addCleanup(close)
        self.addCleanup(lambda: app.lens and app.lens.close())
        app.enter_busy_mode = "queue"
        return app

    def wait(self, app, done=None, seconds=6):
        end = time.monotonic() + seconds
        while time.monotonic() < end:
            app.drain()
            if done() if done else not (app.turn or app.models.busy or app.waiting):
                return
            time.sleep(.005)
        self.fail(f"Not settled. {app.phase} {app.status} {app.transcript[-3:]}")

    def say(self, app, text):
        app.command(text)
        self.wait(app)

    def prompts(self):
        path = self.home / "log"
        return [json.loads(line) for line in path.read_text().splitlines()] if path.exists() else []

    def hold(self, app, text):
        """Send a message to an agent that answers only after hold is removed."""
        (self.home / "hold").touch()
        count = len(self.prompts())
        app.command(text)
        self.wait(app, lambda: len(self.prompts()) > count and app.turn.thread)

    def go(self):
        (self.home / "hold").unlink(missing_ok=True)

    def press(self, app, *keys):
        for key in keys:
            for part in (key if key.islower() and len(key) > 1 or " " in key else [key]):
                app.key(part)

    def ready(self, app):
        """Wait until every source was read."""
        app.models.open()
        self.wait(app, lambda: not app.models.catalog.jobs)
        app.models.close_window()

    def texts(self, app):
        return [m["content"] for m in app.book.messages]


class AgentTests(Chats):
    def test_two_agents_and_back_keep_the_conversation(self):
        app = self.app()
        self.ready(app)
        self.say(app, "Remember the word copper.")
        first, saved = app.book.path, app.book.path.read_bytes()
        shown = list(app.transcript)
        app.command("/model claude-opus-9-5")
        self.assertEqual((app.provider, app.agent.model, app.route, app.model_label),
                         ("claude", "claude-opus-9-5", "Claude", "claude-opus-9-5"))
        self.assertEqual(app.status, "Switched → Claude Code · Opus 9.5 (context handed off)")
        self.assertEqual(app.transcript[:-1], shown)
        self.assertEqual(self.texts(app), ["Remember the word copper.", "part two"])
        self.say(app, "Which word?")
        row = self.prompts()[-1]
        self.assertEqual((row["cli"], row["resumed"]), ("claude", None))
        self.assertTrue(row["prompt"].endswith("\n\nWhich word?"))
        for part in ("Remember the word copper.", "part two", "OpenAI Codex"):
            self.assertIn(part, row["prompt"])
        self.say(app, "Once more?")
        row = self.prompts()[-1]
        self.assertEqual((row["prompt"], row["resumed"]), ("Once more?", "test-thread-claude"))
        # The old file is untouched, the new one holds everything.
        self.assertEqual(first.read_bytes(), saved)
        again = self.app("--resume", app.book.id, agent="claude")
        self.assertEqual(self.texts(again), self.texts(app))
        self.assertEqual(len(self.texts(again)), 6)
        app.command("/model gpt-9.2-lyra")
        self.say(app, "Back again?")
        row = self.prompts()[-1]
        self.assertEqual((row["cli"], row["resumed"]), ("codex", None))
        for part in ("copper", "Once more?", "Claude Code"):
            self.assertIn(part, row["prompt"])

    def test_the_window_switches_with_keys_and_mouse(self):
        app = self.app()
        self.ready(app)
        self.say(app, "Hello.")
        app.text, app.cursor = "draft", 5
        app.key("ALT_M")
        rows = app.draw(99, 40)
        self.assertEqual({cell_len(r.text) for r in rows}, {100})
        self.assertIn("SWITCH LEAD MODEL", str(rows))
        self.press(app, "sonnet")
        self.assertIn("1/19 matched", str(app.draw(99, 40)))
        app.key("ENTER")
        self.assertEqual((app.provider, app.agent.model, app.text), ("claude", "claude-sonnet-9-5", "draft"))
        self.assertIsNone(app.models.window)
        app.command("/model")
        app.draw(99, 40)
        y = next(y for y, row in app.models.window.hits.items() if row.model == "grok-9.6")
        app.key(f"MOUSE,0,40,{y + 1}")
        self.assertEqual((app.provider, app.agent.model), ("grok", "grok-9.6"))
        app.key("ALT_M")
        app.key("ESC")
        self.assertIsNone(app.models.window)
        self.assertEqual(self.texts(app), ["Hello.", "part two"])

    def test_another_model_of_the_same_agent_keeps_its_session(self):
        app = self.app("--effort", "max")
        self.ready(app)
        self.say(app, "Hello.")
        book = app.book.id
        app.command("/model gpt-9.1-terra")
        self.assertEqual(app.status, "Model → GPT-9.1 Terra (This chat)")
        self.assertEqual((app.agent.model, app.agent.effort, app.book.id), ("gpt-9.1-terra", "max", book))
        self.hub["providers"]["codex"]["models"][0]["efforts"] = ["low"]
        app.models.catalog.hub = sources.hub_list(self.hub)
        app.command("/model gpt-9.2-lyra")
        self.assertIsNone(app.agent.effort)      # it has no max
        self.say(app, "Next.")
        self.assertEqual(self.prompts()[-1]["resumed"], "test-thread-codex")
        # A new ID that no list knows yet still goes to the agent, as before.
        app.command("/model gpt-99-later")
        self.assertEqual((app.provider, app.agent.model), ("codex", "gpt-99-later"))
        app.command("/model auto")
        self.assertIsNone(app.agent.model)
        with self.assertRaises(ValueError):
            app.command("/model --overwrite")

    def test_a_choice_waits_for_the_running_answer(self):
        app = self.app()
        self.ready(app)
        self.hold(app, "Long question.")
        app.command("/model opus")
        self.assertEqual(app.status, "Switched → Claude Code · Opus 9.5 (context will hand off once current turn finishes)")
        self.assertEqual(app.provider, "codex")
        app.models.open()
        self.assertEqual([r.label for r in app.models.window.state()[4] if r.current], ["Claude Opus 9.5"])
        app.models.close_window()
        app.command("Follow-up.")
        self.go()
        self.wait(app)
        self.assertEqual(self.texts(app), ["Long question.", "part two", "Follow-up.", "part two"])
        self.assertEqual([p["cli"] for p in self.prompts()], ["codex", "claude"])
        self.assertIn("Long question.", self.prompts()[-1]["prompt"])
        self.assertEqual(app.provider, "claude")

    def test_changing_ones_mind_while_an_answer_runs(self):
        app = self.app()
        self.ready(app)
        self.hold(app, "Question.")
        app.command("/model opus")
        app.command("/model gpt-9.2-lyra")       # the same agent after all
        self.assertFalse(app.models.busy)
        app.command("/model grok")
        app.command("Second.")
        app.models.choose(next(r for r in app.models._rows()[2] if r.current))
        self.assertIn("Staying on", app.status)
        self.go()
        self.wait(app)
        self.assertEqual([p["cli"] for p in self.prompts()], ["codex", "codex"])
        self.assertEqual(self.prompts()[-1]["resumed"], "test-thread-codex")

    def test_steering_goes_to_the_chosen_model(self):
        app = self.app()
        app.enter_busy_mode = "steer"
        self.ready(app)
        self.hold(app, "Question.")
        app.waiting.append("Later.")
        app.command("/model opus")
        app.command("Rather this.")
        self.go()
        self.wait(app)
        self.assertEqual(app.provider, "claude")
        said = [m["content"] for m in app.book.messages if m["role"] == "user"]
        self.assertEqual(said, ["Question.", "Rather this.", "Later."])
        self.assertIn("Question.", self.prompts()[1]["prompt"])
        self.assertEqual([p["cli"] for p in self.prompts()], ["codex", "claude", "claude"])

    def test_stop_ends_the_answer_and_the_choice_still_applies(self):
        app = self.app()
        self.ready(app)
        self.hold(app, "Question.")
        app.command("/model opus")
        app.key("CTRL_C")
        self.go()
        self.wait(app)
        self.assertEqual((app.provider, self.texts(app)[0]), ("claude", "Question."))
        self.assertFalse(app.closed)

    def test_a_failed_switch_leaves_the_old_model_running(self):
        app = self.app()
        self.ready(app)
        self.say(app, "First.")
        book, options = app.book, app.args
        row = ml.find(app.models._rows()[2], "opus", app.models.here())[0]
        (self.home / "claude").unlink()
        app.models.choose(row)
        self.assertIn("Switch model failed: Claude needs claude on PATH", app.status)
        self.assertIn(app.status, app.transcript[-1][1])
        self.assertEqual((app.provider, app.book, app.args), ("codex", book, options))
        app.command("/model opus")               # now the list knows it
        self.assertEqual(app.models.window.message, "Claude Code is not installed on this computer.")
        app.key("ESC")
        # Also when it fails only after the answer: the queue goes on with the old model.
        self.hold(app, "Second.")
        app.models.next = (row, "")
        app.command("Third.")
        self.go()
        self.wait(app)
        self.assertEqual(self.texts(app)[::2], ["First.", "Second.", "Third."])
        self.assertEqual({p["cli"] for p in self.prompts()}, {"codex"})
        self.assertEqual(self.prompts()[-1]["resumed"], "test-thread-codex")

    def test_a_failed_first_answer_hands_the_conversation_over_again(self):
        app = self.app()
        self.ready(app)
        self.say(app, "Remember copper.")
        app.command("/model opus")
        os.environ["FAKE_CASE"] = "auth"
        self.say(app, "Hello?")
        self.assertEqual(app.transcript[-1][0], "Error")
        del os.environ["FAKE_CASE"]
        self.say(app, "Hello again?")
        self.assertIn("Remember copper.", self.prompts()[-1]["prompt"])

    def test_back_before_a_message_keeps_the_agents_session(self):
        app = self.app()
        self.ready(app)
        self.say(app, "First.")
        book = app.book
        app.command("/model opus")
        app.command("/model grok")
        app.command("/model gpt-9.2-vega")
        self.assertIs(app.book, book)
        self.say(app, "Second.")
        self.assertEqual((self.prompts()[-1]["prompt"], self.prompts()[-1]["resumed"]), ("Second.", "test-thread-codex"))

    def test_a_slow_agent_never_blocks_the_window(self):
        for name in ("codex", "claude", "grok", "agy"):
            self.private(self.home / name, "#!/usr/bin/python3 -EsB\nimport time\ntime.sleep(20)\n", 0o700)
        self.enterContext(patch.object(sources, "read_hub", side_effect=sources.Missing("TEHarness hub not found")))
        app = self.app()
        start = time.monotonic()
        app.key("ALT_M")
        rows = app.draw(99, 40)
        self.assertLess(time.monotonic() - start, 1)
        self.assertIn("reading…", str(rows))
        self.wait(app, lambda: "TEHarness hub not found" in str(app.draw(99, 40)))
        rows = app.models.window.state()[4]
        self.assertEqual([r.note for r in rows if r.model == "" and not r.current], ["reading…"] * 3)
        app.key("ESC")
        app.command("/model claude")             # its list is not known, so it starts with its default
        self.assertEqual((app.provider, app.agent.model, app.status), ("claude", None, "Switched → Claude Code"))

    def test_unknown_names_open_the_list(self):
        app = self.app()
        self.ready(app)
        app.command("/model nothing-like-this")
        self.assertEqual(app.models.window.message, 'No agent/model matching "nothing-like-this" — pick from list')
        self.assertEqual(app.provider, "codex")
        app.key("ESC")
        self.assertIsNone(app.command("/model list"))
        self.assertIsNotNone(app.models.window)

    def test_records_goals_images_and_name_go_along(self):
        app = self.app()
        self.ready(app)
        app.command("/request Always answer in French.")
        app.command("/rename Plant work")
        self.say(app, "First.")
        image = self.work / "dot.png"
        image.write_bytes(bytes.fromhex("89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c4890000000d4944415478"
                                        "9c6360606060000000050001a5f645400000000049454e44ae426082"))
        draft = app.command("/attach dot.png")
        with patch.object(native.App, "begin", lambda *a, **k: None):
            app.command("/loop 2h Check the valve")
        self.assertEqual(app.controls.cycles.running(), ["loop"])
        app.command("/model opus")
        self.assertEqual(app.chat_label, "Plant work")
        self.assertEqual(app.controls.cycles.running(), ["loop"])
        self.say(app, str(draft or "") + " look")
        row = next(p for p in self.prompts() if p["prompt"].endswith(" look"))
        self.assertIn("Always answer in French.", row["prompt"])
        self.assertIn("Plant work", row["prompt"])
        self.assertEqual(len(row["images"]), 1)

    def test_effort_keys_step_through_the_models_levels(self):
        app = self.app()
        self.ready(app)
        app.command("/model gpt-9-mini")
        app.key("ALT_UP")                        # from its default, medium
        self.assertEqual((app.agent.effort, app.status), ("high", "Effort → High"))
        for _ in range(3):                       # below the lowest comes the highest
            app.key("ALT_DOWN")
        self.assertEqual((app.agent.effort, app.status), ("max", "Effort → Max"))
        app.command("/model gemini-conductor")
        app.key("ALT_UP")
        self.assertEqual(app.status, "Gem Cond Xenon uses fixed default effort")

    def test_the_agents_own_menu_stays_in_the_slash_list(self):
        app = self.app()
        app.model_rows = (native.selected.__globals__["Model"]("gpt-9.2-lyra", ("low",), True, "low"),)
        app.text = "/model"
        self.assertEqual(app.menu_items(), ["/model"])
        app.key("ENTER")
        self.assertIsNotNone(app.models.window)
        app.key("ESC")
        app.text = "/model "
        self.assertEqual(app.menu_items(), ["/model gpt-9.2-lyra", "/model auto"])


class EndpointTests(Chats):
    def test_to_a_private_endpoint_and_back(self):
        app = self.app()
        self.ready(app)
        self.say(app, "Remember copper.")
        app.key("ALT_M")
        self.press(app, "local one", "ENTER")
        self.assertEqual(app.status, "Switched → Local One (context handed off)")
        self.assertEqual((app.provider, app.agent, app.direct.base_url, app.route, app.model, app.effort),
                         (None, None, self.url, f"Direct {self.server.server_port}", "local-one", "high"))
        self.say(app, "Which word?")
        sent = [(m["role"], m["content"].rpartition("\n")[2]) for m in self.posts[-1]["messages"] if m["role"] != "system"]
        self.assertEqual(sent, [("user", "Remember copper."), ("assistant", "part two"), ("user", "Which word?")])
        self.assertEqual(self.texts(app)[-1], "endpoint reply")
        self.assertEqual(app.book.path.parent.name, "direct")
        app.command("/model gpt-9.2-vega")
        self.say(app, "Still there?")
        row = self.prompts()[-1]
        for part in ("Remember copper.", "endpoint reply", "Local One", "OpenAI Codex"):
            self.assertIn(part, row["prompt"])

    def test_an_endpoint_that_is_gone_changes_nothing(self):
        app = self.app()
        self.ready(app)
        row = ml.find(app.models._rows()[2], "local-one", app.models.here())[0]
        self.server.shutdown()
        self.server.server_close()
        app.models.choose(row)
        self.assertEqual(app.status, f"Switch model failed: Nothing answers at {self.url}.")
        self.assertEqual(app.provider, "codex")
        self.assertIsNone(app.direct)

    def test_a_started_endpoint_stays_in_the_list_and_takes_other_models(self):
        app = self.app("--direct", self.url, "--model", "local-two", "--context-window", "4096", agent=None)
        self.ready(app)
        self.assertEqual([r.model for r in app.models._rows()[2] if r.current], ["local-two"])
        app.command("/model something-else")
        self.assertEqual((app.direct.model, app.direct.base_url), ("something-else", self.url))
        rows = app.models._rows()[2]
        self.assertEqual([(r.label, r.badge) for r in rows if r.current], [("Local One · something-else", "Local")])
        self.assertTrue({"local-one", "local-two"} <= {r.model for r in rows})
        app.command("/model grok")
        app.command("/model local-two")
        self.assertEqual((app.direct.model, app.direct.context_window), ("local-two", 4096))
        app.models.catalog.started_on = None     # the list has lost the server
        app.models.catalog.places, app.models.catalog.hub = (), None
        app.command("/model another-one")
        self.assertEqual((app.direct.model, app.direct.base_url), ("another-one", self.url))
        app.command("/model auto")
        self.assertIn("No agent/model matching", app.models.window.message)

    def test_effort_keys_and_words_on_an_endpoint(self):
        app = self.app("--direct", self.url, "--model", "local-two", agent=None)
        app.key("ALT_UP")
        self.assertEqual((app.effort, app.status), ("xhigh", "Effort → XHigh"))
        self.assertEqual((app.book.root / (app.book.id + ".effort")).read_text().strip(), "xhigh")
        self.ready(app)
        app.command("/model opus")
        self.assertEqual(app.agent.effort, "xhigh")
        app.command("/effort max")
        app.command("/model local-one")
        self.assertEqual(app.effort, "xhigh")


class GpuTests(Chats):
    def test_joining_a_running_gpu_and_leaving_it(self):
        self.manager()
        app = self.app()
        self.ready(app)
        self.say(app, "Remember copper.")
        app.command("/model colab:2")
        self.assertIn("Joining Colab 2", app.status)
        self.wait(app)
        self.assertEqual((app.provider, app.local_gpu, app.port, app.route, app.model),
                         (None, True, 18111, "G4", "gpu-model"))
        self.assertEqual(app.status, "Switched → Colab 2 · gpu-model (context handed off)")
        self.assertEqual(self.texts(app), ["Remember copper.", "part two"])
        args = self.calls("attach")[0]["args"]
        self.assertEqual(args[args.index("--slot") + 1], "2")
        self.assertNotIn("--tesolo-home", args)
        self.assertNotIn("--replace", args)
        self.assertEqual(app.window.home, self.home / "manager-home")
        self.assertEqual((os.environ["TESOLO_INSTANCE_SLOT"], os.environ["TESOLO_WINDOW_TOKEN"]), ("2", app.window.token))
        self.assertIn("/preset --slots ", app.commands)
        window = app.window
        app.command("/model opus")
        self.assertEqual((app.provider, app.window, app.models.parked), ("claude", None, window))
        self.assertIn("Colab 2 stays attached to this window until you close it.", app.transcript[-1][1])
        self.assertNotIn("TESOLO_INSTANCE_SLOT", os.environ)
        self.assertNotIn("TESOLO_HOME", os.environ)
        self.assertEqual(app.models.held(), window)
        app.command("/model colab:2")            # its place is still there
        self.wait(app)
        self.assertEqual(app.window.token, window.token)
        self.assertIn(str(self.home / "manager-home"), self.calls("attach")[1]["args"])
        self.assertIsNone(app.models.parked)

    def test_gpus_that_cannot_be_joined_are_never_started(self):
        self.manager()
        app = self.app()
        self.ready(app)
        for name, note in (("colab:3", "Colab 3 is off. Use instance-manager to start it."),
                           ("colab:1", "Another window uses Colab 1."),
                           ("desktop", "Desktop is full. Enter again joins anyway.")):
            app.command("/model " + name)
            self.assertEqual(app.models.window.message, note)
            if name != "desktop":
                self.assertIsNone(app.key("ENTER"))
                app.key("ESC")
        self.assertEqual(self.calls("attach"), [])
        app.key("ENTER")
        self.wait(app)
        self.assertIn("--replace", self.calls("attach")[0]["args"])
        self.assertEqual((app.port, app.route), (18100, "DESKTOP"))

    def test_a_refused_join_leaves_the_old_model(self):
        self.manager(attach=dict(ok=False, error="This GPU has just been taken."))
        app = self.app()
        self.ready(app)
        self.say(app, "First.")
        app.command("/model colab:2")
        app.command("Second.")                   # waits for the result
        self.wait(app)
        self.assertIn("Switch model failed: This GPU has just been taken.", str(app.transcript))
        self.assertEqual((app.provider, app.models.parked, app.models.held()), ("codex", None, None))
        self.assertEqual(self.texts(app)[2], "Second.")
        self.assertEqual(self.prompts()[-1]["resumed"], "test-thread-codex")

    def test_a_join_can_be_cancelled(self):
        self.manager()
        app = self.app()
        self.ready(app)
        (self.home / "hold-manager").touch()
        self.addCleanup(lambda: (self.home / "hold-manager").unlink(missing_ok=True))
        app.command("/model colab:2")
        self.wait(app, lambda: self.calls("attach"))
        with self.assertRaisesRegex(ValueError, "The model is changing"):
            app.begin("too early")
        app.command("/stop")
        self.wait(app)
        self.assertEqual((app.provider, app.status), ("codex", "Switch cancelled."))

    def test_a_join_finished_despite_the_cancel_only_keeps_the_place(self):
        self.manager(stubborn=True)
        app = self.app()
        self.ready(app)
        hold = self.home / "hold-manager"
        hold.touch()
        self.addCleanup(lambda: hold.unlink(missing_ok=True))
        app.command("/model colab:2")
        self.wait(app, lambda: self.calls("attach"))
        app.command("/model opus")               # another choice instead
        hold.unlink()
        self.wait(app)
        self.assertEqual((app.provider, app.agent.model, app.window), ("claude", "claude-opus-9-5", None))
        self.assertEqual((app.models.parked.slot, app.models.held()), (2, app.models.parked))
        self.assertIn("Colab 2 stays attached to this window until you close it.", str(app.transcript))

    def test_instance_manager_is_one_entry_and_returns_a_gpu(self):
        self.manager(picked=4)
        app = self.app()
        self.ready(app)
        self.say(app, "First.")
        with patch("sys.stdout"):
            app.command("/model instance-manager")
            self.wait(app)
        self.assertEqual((app.port, app.local_gpu, app.window.slot), (18113, True, 4))
        self.assertEqual(self.texts(app)[0], "First.")
        self.assertEqual(self.calls("attach"), [])
        self.manager(popup=dict(ok=False, cancelled=True))
        with patch("sys.stdout"):
            app.command("/model instance-manager")
            self.wait(app)
        self.assertEqual((app.port, app.status), (18113, "Closed Instance Manager."))

    def test_a_chat_whose_gpu_ended_goes_on_with_another_model(self):
        self.manager()
        app = self.app()
        self.ready(app)
        self.say(app, "Remember copper.")
        app.command("/model colab:2")
        self.wait(app)
        app.stop_gpu("The GPU was stopped.")
        self.assertIn("/model", app.commands)
        self.assertIn("/model goes on with another model.", app.transcript[-1][1])
        with self.assertRaises(ValueError):
            app.command("message")
        app.command("/model opus")
        self.assertEqual((app.provider, app.gpu_error), ("claude", ""))
        self.say(app, "Which word?")
        self.assertIn("Remember copper.", self.prompts()[-1]["prompt"])

    def test_without_a_manager_a_gpu_address_is_used_directly(self):
        os.environ["TESOLO_INSTANCE_MANAGER"] = str(self.home / "missing")
        app = self.app()
        self.ready(app)
        app.command("/model colab:5")
        self.assertIn("Nothing answers at the private address of Colab 5.", app.status)
        self.assertEqual(app.provider, "codex")
        runtime = self.home / "slots/runtime"
        runtime.mkdir(parents=True)
        (runtime / "colab-slot-5.json").write_text(json.dumps(dict(slot=5, model="gpu-model", session_name="s", target="g4",
                                                                   allocation_id="lease")))
        app.command("/model colab:5")
        self.assertEqual((app.port, app.route, app.model, app.window), (18114, "COLAB 5", "gpu-model", None))

    def test_preset_flags_and_the_old_spelling_open_the_settings(self):
        self.manager()
        app = self.app()
        self.ready(app)
        with self.assertRaises(ValueError):      # an installed agent has no GPU settings
            app.command("/model --slots 4")
        app.command("/model colab:2")
        self.wait(app)
        for line, action, flags in (("/model --slots 4 --dry-run", "model-preset-apply", ["--slots", "4", "--dry-run"]),
                                    ("/preset --context 32K", "model-preset-apply", None), ("/preset list", "model-presets-list", [])):
            with patch.object(type(app.window), "configure", autospec=True) as configure:
                self.assertIsNone(app.command(line))
            self.assertEqual(configure.call_args.args[1], action, line)
            if flags is not None:
                self.assertEqual(configure.call_args.args[2], flags)
            app.editor = None
        page = native._design["Menu"](80, 24, "dark", "Memory estimate", "/model").finish()
        self.assertIn("/preset", page)
        self.assertNotIn("/model", page)
        app.command("/model list")
        self.assertIsNotNone(app.models.window)
        app.key("ESC")
        app.command("/model four-slots")
        self.assertEqual(app.models.window.message, 'No agent/model matching "four-slots" — pick here or use /preset')


    @unittest.skipIf(fcntl is None, "POSIX fcntl.flock required")
    def test_a_rented_gpu_stays_on_until_the_window_closes(self):
        name, lock = self.rental(self.endpoint())
        fcntl.flock(lock, fcntl.LOCK_EX)
        shares = lambda: list((sources._rental_folder() / "holders" / name).glob("solo-*.lock"))
        app = self.app()
        self.ready(app)
        with patch.object(app.models, "_options", side_effect=ValueError("no room")):
            app.command("/model rented a9")
        self.assertEqual((app.provider, app.status, shares()), ("codex", "Switch model failed: no room", []))
        app.command("/model rented a9")
        self.assertEqual((app.provider, app.model, len(shares())), (None, "wide", 1))
        self.say(app, "This is the rented one.")
        app.command("/model opus")
        self.assertTrue(app.transcript[-1][1].endswith("until you close this window and is charged until then."))
        kept = shares()
        with kept[0].open("rb") as other, self.assertRaises(BlockingIOError):
            fcntl.flock(other, fcntl.LOCK_SH | fcntl.LOCK_NB)
        app.command("/model rented a9")          # back on the same share
        self.assertEqual((app.model, shares()), ("wide", kept))
        app.command("/model opus")
        app.models.close()
        self.assertEqual(shares(), [])

    def test_a_window_opened_on_a_rental_says_that_it_closes_with_it(self):
        app = self.app("--endpoint", self.url, "--model", "wide", agent=None)
        self.ready(app)
        app.command("/model opus")
        self.assertEqual(app.provider, "claude")
        self.assertTrue(app.transcript[-1][1].endswith("When its time runs out, this window closes too."))

    @unittest.skipIf(fcntl is None, "POSIX fcntl.flock required")
    def test_hotload_hands_a_rented_gpu_on(self):
        self.manager()
        name, lock = self.rental(self.endpoint())
        fcntl.flock(lock, fcntl.LOCK_EX)
        app = self.app()
        self.ready(app)
        app.command("/model rented a9")
        app.command("/model colab:2")
        self.wait(app)
        path = app.models.rentals[name].path
        with patch.object(native, "installed_release", return_value=self.home):
            app.command("/hotload")
        state = json.loads(app.reload_plan[1])
        app.models.close()                       # the end of the old program
        self.assertTrue(os.get_inheritable(state["rentals"][name]))
        fd = os.dup(state["rentals"][name])      # the new one has only a number
        app.models.rentals[name].file.close()
        fresh = self.app("--port", str(app.port), agent=None)
        fresh.allocation = app.allocation
        fresh.restore_hotload(dict(state, sid=fresh.book.id, rentals={name: fd}))
        self.assertFalse(os.get_inheritable(fd))
        with path.open("rb") as other, self.assertRaises(BlockingIOError):
            fcntl.flock(other, fcntl.LOCK_SH | fcntl.LOCK_NB)
        fresh.models.close()
        self.assertFalse(path.exists())


class WholeWindowTests(Chats):
    """A moved chat has to be like one that was opened on the model."""
    # Belongs to the window or the conversation and stays.
    KEPT = set("""appearance show_cot cot cot_size trace_open timeline trace_events viewer enter_busy_mode tools_label
        tools_pending tool_catalog tool_results tool_root sandbox sandbox_identity reload_plan workspace limit_override budget
        events voice turn focus tier status expiry scroll scroll_history scroll_step history history_index history_draft text
        cursor waiting held_drafts editing_queue _inline_queue_idx _inline_queue_draft _steered_prefix _continued_segments
        closed active_prompt answer hop hop_start keepalive_at reason total step metrics pasting lens lens_running _fleet_badge _fleet_badge_at
        _fleet_badge_busy _fleet_alerts_at _fleet_alerts_busy _fleet_alerts_seen _fleet_alerts_booted _fleet_alerts_lock
        _fleet_wake_pending _fleet_wake_at _activity_active _activity_next _screen_rows _selection theme models approvals editor
        rebind_editor redraw search command_row menu_index pick_prefix menu_mouse focus_top saved_draft book chat_label
        transcript paragraphs retry_at retry_tools retry_needs_fresh token start geometry too_small last_view search_top
        _provider_ctx_hash _signal_received""".split())
    # Only in a release with a TEHarness link or other tool settings.
    OTHER = set("""active_toolset toolset_filter _toolset_needs_browser _toolset_needs_knowledge _toolset_needs_fleet
        api_only fra_enabled _knowledge_temp_dir _cli_knowledge_dir teharness_knowledge_config teharness_link
        _active_window_sid _next_dock_poll knowledge_mode knowledge_enabled browser_mode fleet_cli_enabled raw_mode""".split())

    def test_every_attribute_is_either_the_models_or_the_windows(self):
        app = self.app()
        self.say(app, "First.")
        app.draw(80, 24)
        names = set(vars(app))
        self.assertEqual(names - set(switch.TAKEN) - self.KEPT - self.OTHER, set())
        self.assertFalse(set(switch.TAKEN) & self.KEPT)

    def looks(self, app):
        """Everything a user or a turn can notice about the model of this chat."""
        turn = {}
        with (patch.object(native, "Turn", side_effect=lambda *a, **k: turn.update(a=a[2:5], k=sorted(k)) or (_ for _ in ()).throw(ValueError("x"))),
              patch.object(native, "ProviderTurn", side_effect=lambda agent, *a: turn.update(agent=vars(agent)) or (_ for _ in ()).throw(ValueError("x")))):
            app.held_drafts.clear()
            try:
                app.begin("probe")
            except ValueError:
                pass
        header = app.header(120).text
        return dict(turn=turn, header=header.replace(app.book.id, "ID"), commands=app.commands, full=app._full_commands,
                    hints=dict(app.controls.descriptions), local=app.controls.local,
                    options={k: v for k, v in app.controls.options.items()}, menu=app.controls.choices,
                    fleet=app.controls.state.get("fleet"), limit=app.limit, folder=str(app.tool_root),
                    root=str(app.book.root), sandbox=app.sandbox,
                    **{k: getattr(app, k, None) for k in (
                        "provider", "simulation", "rental", "vision_override", "rental_settings", "chat_only", "timeout",
                        "tool_mode", "local_gpu", "allocation", "gpu_error", "persistent_effort", "effort", "persistent",
                        "route", "model", "model_label", "phase")})

    def same(self, moved, *options, agent=None):
        self.maxDiff = None
        self.assertEqual(self.looks(moved), self.looks(self.app(*options, agent=agent)))

    def test_moved_to_an_agent(self):
        app = self.app("--direct", self.url, "--model", "local-two", "--timeout", "77", agent=None)
        self.ready(app)
        app.command("/model opus")
        self.same(app, "--model", "claude-opus-9-5", "--effort", "high", "--timeout", "77", agent="claude")

    def test_moved_to_an_endpoint(self):
        app = self.app("--effort", "low")
        self.ready(app)
        app.command("/model local-one")
        self.same(app, "--direct", self.url, "--model", "local-one", "--effort", "low")

    def test_moved_to_a_rental_and_away(self):
        settings = dict(slots=2, instance_slots=1, context=4096, output_limit=512, timeout=90, idle_timeout=15)
        place = dict(kind="rental", id="rented", label="Rented A9", url=self.url, model="wide", tools=True, settings=settings)
        app = self.app()
        self.ready(app)
        app.models.catalog.places += (place, dict(place, id="simple", model="plain", tools=False, settings={}))
        app.command("/model wide")
        self.assertEqual((app.timeout, app.limit), (90, 512))
        self.same(app, "--endpoint", self.url, "--model", "wide", "--rental-settings", json.dumps(settings))
        app.command("/model plain")
        self.assertEqual((app.chat_only, app.timeout, app.tool_root), (True, 0, self.work))
        app.key("ALT_UP")
        self.assertIn("uses fixed default effort", app.status)
        app.command("/model grok")
        self.assertEqual((app.provider, app.chat_only, app.agent.cwd, app.agent.effort), ("grok", False, self.work, None))

    def test_moved_to_a_gpu(self):
        self.manager()
        app = self.app("--tools", "on")
        self.ready(app)
        app.command("/model colab:2")
        self.wait(app)
        window = app.window
        args = native.parser().parse_args(["--workspace", str(self.work), "--tools", "on"])
        window.bind(args)
        args.effort = None
        fresh = native.App(args)
        for close in (fresh.models.close, fresh.controls.close, fresh.lens.close):
            self.addCleanup(close)
        self.maxDiff = None
        self.assertEqual(self.looks(app), self.looks(fresh))

    def test_sandbox_and_tools_return_with_local_tools(self):
        app = self.app("--direct", self.url, "--model", "local-two", "--tools", "minimal", agent=None)
        self.ready(app)
        app.command("/sandbox full")
        app.connect_tools()
        box = app.workspace
        app.command("/model opus")
        self.assertEqual((app.sandbox, app.workspace, app.tool_mode), ("off", None, "minimal"))
        self.assertIn("Sandbox full applies to TESolo's own tools", app.transcript[-1][1])
        app.command("/model local-one")
        self.assertEqual((app.sandbox, app.workspace, app.tool_mode), ("full", box, "minimal"))
        self.assertFalse(box.closed.is_set())
        self.assertEqual(json.loads((app.book.root / (app.book.id + ".sandbox")).read_text())["mode"], "full")
        app.command("/sandbox off")
        app.command("/model opus")
        app.command("/model local-two")
        self.assertEqual(app.sandbox, "off")

    def test_temporary_chats_leave_nothing_behind(self):
        app = self.app("--ephemeral")
        self.ready(app)
        self.say(app, "First.")
        app.command("/model local-one")
        self.say(app, "Second.")
        self.assertEqual(self.texts(app), ["First.", "part two", "Second.", "endpoint reply"])
        self.assertIsNone(app.models.catalog.path)
        self.assertEqual([p for p in (self.home / "state").rglob("*") if p.is_file()], [])


class ScreenTests(Chats):
    def test_the_window_over_the_chat_in_every_size_and_theme(self):
        app = self.app()
        self.ready(app)
        self.say(app, "Hello.")
        app.command("/model")
        for colors in (DARK, LIGHT):
            style = ansi_styles(colors)
            app.theme = _detect_theme_from_style(style)
            style["backdrop"] = ml.backdrop_style(app.theme)
            for w, h in ((60, 24), (100, 40), (140, 45), (45, 16), (30, 9), (8, 3)):
                rows = app.draw(w - 1, h)
                self.assertEqual((len(rows), {cell_len(r.text) for r in rows}), (h, {w}))
                self.assertTrue(paint(rows, [], 0, style))

    def test_pasting_filters_and_never_chooses(self):
        app = self.app()
        self.ready(app)
        app.command("/model")
        for key in ("PASTE", "o", "p", "u", "s", "ENTER", "PASTE_END"):
            app.key(key)
        self.assertEqual((app.models.window.query, app.provider), ("opus", "codex"))
        with patch.object(native, "_clipboard_read", return_value=" 9.5\n"):
            app.key("CTRL_V")
        self.assertEqual(app.models.window.query, "opus 9.5 ")

    def test_alt_keys_are_read(self):
        for raw, key in ((b"\x1bm", "ALT_M"), (b"\x1b[109;3u", "ALT_M"), (b"\x1b[27;3;109~", "ALT_M"),
                         (b"\x1b[1;3A", "ALT_UP"), (b"\x1b[1;3B", "ALT_DOWN")):
            reader, writer = os.pipe()
            try:
                os.write(writer, raw)
                self.assertEqual(read_key(reader, .1), key)
            finally:
                os.close(reader)
                os.close(writer)

    def test_no_text_calls_model_a_settings_editor(self):
        self.manager()
        app = self.app()
        self.ready(app)
        app.command("/model colab:2")
        self.wait(app)
        self.assertFalse([c for c in app.commands if c.startswith("/model --")])
        app.command("/settings"), app.command("/help"), app.command("/help all")
        shown = "\n".join(text for _, text in app.transcript) + "\n".join(r.text for r in app._hero_welcome_rows(100, 30))
        for words in ("/model --", "/model list shows", "/model opens the preset", "/model opens Instance", "/model Preset"):
            self.assertNotIn(words, shown)
        self.assertIn("Switch agent/model mid-chat (Alt+M)", shown)
        self.assertEqual(native.command_help("/model"), "Switch agent/model mid-chat (Alt+M)")


if __name__ == "__main__":
    unittest.main()

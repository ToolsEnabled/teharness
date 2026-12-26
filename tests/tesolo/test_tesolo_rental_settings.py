"""Rental presets on native and portable TESolo, using a synthetic loopback model."""
from contextlib import redirect_stderr
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from io import StringIO
import json
import os
from pathlib import Path
import tempfile
import threading
import time
import unittest
from unittest.mock import patch

import tesolo_native as ui


PRESET = dict(slots=7, instance_slots=3, context=131072, output_limit=6144, timeout=245, idle_timeout=17)
ENDPOINT = ["--endpoint", "http://127.0.0.1:49152/v1", "--model", "fixture"]
SETTINGS = ["--rental-settings", json.dumps(PRESET)]


class RentalSettings(unittest.TestCase):
    def setUp(self):
        self.temp = Path(self.enterContext(tempfile.TemporaryDirectory()))
        self.enterContext(patch.dict(os.environ, dict(HOME=str(self.temp), LANG="C.UTF-8",
            PATH="/usr/bin:/bin", XDG_STATE_HOME=str(self.temp / "state"),
            XDG_DATA_HOME=str(self.temp / "data")), clear=True))
        self.enterContext(patch.object(ui, "HOME", self.temp / "state"))
        self.enterContext(patch.object(Path, "cwd", return_value=self.temp))

    def app(self, *args, preset=PRESET, endpoint=ENDPOINT):
        settings = [] if preset is None else ["--rental-settings",json.dumps(preset)]
        parsed = ui.parser().parse_args([*endpoint, *settings, "--tools", "off", "--ephemeral", *args])
        return ui.App(parsed)

    def invalid(self, args):
        errors = StringIO()
        with redirect_stderr(errors), self.assertRaises(SystemExit) as error:
            ui.parser().parse_args(args)
        self.assertEqual(error.exception.code, 2)
        self.assertNotIn("DO_NOT_ECHO", errors.getvalue())

    def test_endpoint_and_model_only(self):
        for wrong in ([], ["--model", "fixture"], ["--provider","codex"],
                      ["--endpoint", ENDPOINT[1]], ["--endpoint","http://example.invalid/v1","--model","fixture"],
                      [*ENDPOINT, "--provider","gemini"], [*ENDPOINT, "--list-providers"],
                      [*ENDPOINT, "--tools-list"], [*ENDPOINT, "--tools-mcp"],
                      [*ENDPOINT, "--list"], [*ENDPOINT, *SETTINGS]):
            with self.subTest(options=wrong):
                self.invalid([*wrong,*SETTINGS])

    def test_exact_integer_contract(self):
        invalid = ["null", "[]", "{", "{}", '["DO_NOT_ECHO"]', json.dumps({**PRESET,"extra":"DO_NOT_ECHO"}),
                   '{"slots":2,' + json.dumps(PRESET)[1:]]
        for field in PRESET:
            invalid.append(json.dumps({k:v for k,v in PRESET.items() if k != field}))
            bad = [-1, 2**53, True, False, None, [], {}, "1", 1.0, 0.1, float("nan"), float("inf")]
            if field not in ("timeout", "idle_timeout"):
                bad.append(0)
            invalid.extend(json.dumps({**PRESET,field:value}) for value in bad)
        for raw in invalid:
            self.invalid([*ENDPOINT,"--rental-settings",raw])
        edge = {k:(0 if k in ("timeout","idle_timeout") else 2**53-1) for k in PRESET}
        app = self.app(preset=edge)
        self.assertEqual(app.limit, 2**53-1)
        self.assertEqual(app.timeout, 0)
        app.command("/preset")
        self.assertIn("GPU idle timeout   off", app.transcript[-1][1])
        self.assertIn("Turn timeout   off", app.transcript[-1][1])
        app.command("/timeout 71")
        app.command("/timeout auto")
        self.assertEqual(app.timeout, 0)

    def test_presets_and_explicit_overrides(self):
        app = self.app()
        self.assertEqual((app.limit,app.timeout), (6144,245))
        self.assertIsNone(app.limit_override)
        explicit = self.app("--output-limit","16K","--timeout","0")
        self.assertEqual((explicit.limit,explicit.timeout), (16384,0))
        explicit.command("/preset")
        details = explicit.transcript[-1][1]
        self.assertIn("6,144", details)
        self.assertIn("16,384", details)
        self.assertIn("245s", details)
        self.assertIn("off", details)
        explicit.command("/limit auto")
        explicit.command("/timeout auto")
        self.assertEqual((explicit.limit,explicit.timeout),(6144,245))
        explicit.command("/timeout 700")
        explicit.command("/limit 128K")
        self.assertEqual((explicit.limit,explicit.timeout), (131072,700))
        self.assertEqual(explicit.rental_settings, PRESET)
        explicit.command("/clear")
        self.assertEqual((explicit.limit,explicit.timeout), (131072,700))
        for bad in ("/limit 0","/timeout 4.5"):
            with self.assertRaises(ValueError):
                explicit.command(bad)
        self.assertEqual((explicit.limit,explicit.timeout), (131072,700))

    def test_settings_and_preset_in_small_panes(self):
        app = self.app("--chat-only")
        self.assertTrue({"/preset","/limit auto","/timeout auto","/timeout 0"} <= set(app.commands))
        self.assertNotIn("/preset --slots ", app.commands)
        app.insert("keep draft")
        app.key("F2")
        first = app.transcript[-1]
        self.assertEqual(first[0], "Rental preset")
        self.assertEqual(app.text, "keep draft")
        self.assertIn("Chat only",str(app.transcript))
        self.assertFalse(app.book.messages)
        with patch.object(app, "begin", side_effect=AssertionError("Model request on settings display")):
            for cmd in ("/preset", "/preset list", "/preset --slots 10", "/settings"):
                app.command(cmd)
                self.assertEqual(app.transcript[-1],first)
        for part in ("model slots   7","TEHarness lead capacity   3","131,072","6,144","245s","17 min",
                     "Instance Manager","reload","/limit 16K","/timeout 300","/timeout 0",
                     "/limit auto","/timeout auto"):
            self.assertIn(part,first[1])
        for width,height in [(18,8),(31,13),(49,15),(78,22),(120,28)]:
            screen = app.draw(width,height)
            self.assertEqual(len(screen), height)
            self.assertTrue(all(ui.cell_len(row.text) <= width for row in screen))
        app.text="/pre"
        self.assertEqual(app.menu_items(), ["/preset"])
        app.text="/timeout "
        self.assertEqual(set(app.menu_items()), {"/timeout auto","/timeout 0"})
        app.text="/limit "
        self.assertEqual(app.menu_items(), ["/limit auto"])
        app.command("/help preset")
        self.assertIn("/timeout auto", str(app.transcript[-1]))
        app.command("/preset")
        self.assertEqual(app.rental_settings,PRESET)
        self.assertFalse(app.book.messages)

    def test_unconfigured_paths(self):
        app=self.app(preset=None)
        self.assertEqual((app.limit,app.timeout),(8192,0))
        self.assertNotIn("/preset",app.commands)
        app.command("/limit 9K")
        app.command("/limit auto")
        self.assertEqual(app.limit,8192)
        app.command("/settings")
        self.assertNotIn("Rental preset",str(app.transcript))
        self.assertEqual(self.app("--limit","2222","--timeout","180",preset=None).timeout,180)
        self.assertEqual(ui.parser().parse_args(["--provider","claude"]).timeout,0)
        self.assertEqual(ui.parser().parse_args(["--provider","grok","--timeout","0"]).timeout,0)

    def test_loopback_calls_and_live_timer(self):
        sent=[]
        release=threading.Event()
        handler_waiting=threading.Event()
        class Handler(BaseHTTPRequestHandler):
            def log_message(self,*_): pass
            def send(self,raw):
                self.send_response(200)
                self.send_header("Content-Length",str(len(raw)))
                self.end_headers()
                try:self.wfile.write(raw)
                except OSError:pass
            def do_GET(self):
                self.send(b'{"data":[{"id":"fixture"}]}')
            def do_POST(self):
                if self.path=="/v1/auth/session":
                    self.rfile.read(int(self.headers.get("Content-Length") or 0))
                    self.send_error(404)
                    return
                sent.append(json.loads(self.rfile.read(int(self.headers["Content-Length"]))))
                if len(sent)==4:
                    handler_waiting.set()
                    release.wait(5)
                self.send(b'data: {"choices":[{"delta":{"content":"ok"},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n')
        server=ThreadingHTTPServer(("127.0.0.1",0),Handler)
        self.addCleanup(server.server_close)
        self.addCleanup(server.shutdown)
        self.addCleanup(release.set)
        threading.Thread(target=server.serve_forever, args=(.02,),daemon=True).start()
        endpoint=["--endpoint",f"http://127.0.0.1:{server.server_port}/v1","--model","fixture"]
        app=self.app("--chat-only",endpoint=endpoint)
        for command in (None,"/limit 24K","/limit auto"):
            if command:app.command(command)
            app.command("test")
            end=time.monotonic()+5
            while app.turn and time.monotonic()<end:
                time.sleep(.01)
                app.drain()
            self.assertIsNone(app.turn)
        self.assertEqual([r["max_tokens"] for r in sent],[6144,24576,6144])
        for request in sent:
            self.assertFalse(set(PRESET) & set(request))
            self.assertNotIn("tools", request)
        app.command("/timeout 0")
        app.command("wait")
        self.assertTrue(handler_waiting.wait(3))
        active=app.turn
        app.start-=246
        app.drain()
        self.assertIs(app.turn,active)
        app.command("/timeout auto")
        app.drain()
        self.assertTrue(active.cancelled.is_set())
        self.assertIsNone(app.turn)
        self.assertIn("245 seconds",str(app.transcript))
        self.assertEqual(len(sent),4)


if __name__=="__main__":
    unittest.main()


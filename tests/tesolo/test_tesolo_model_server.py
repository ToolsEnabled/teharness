"""The name of the model comes from the server: one that says Muse-Glimmer, one that says Qwen, one that says nothing."""
import json
import os
import threading
import unittest
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import patch

import tesolo_chat as chat
import tesolo_command_services as services
import tesolo_model_server as reader
import tesolo_native as native

TABLE = {row["id"]: row for row in json.loads(Path(__file__).with_name("test_model_servers.json").read_text())["servers"]}
QUIET = {"/health": {"status": 200, "body": {"ok": True}}}


class Table(unittest.TestCase):
    def test_every_server_reads_as_in_teharness(self):
        for name, row in TABLE.items():
            said = reader.describe(row["answers"])
            said["contextLength"] = said.pop("context")
            for key, value in row["reads"].items():
                self.assertEqual(said[key], value, f"{name}: {key}")
            if row.get("line") is not None:
                self.assertEqual(reader.slots_text(said["slots"], said["busy"], said["waiting"], said["cached"]), row["line"], name)


class Served(unittest.TestCase):
    def setUp(self):
        self.answers, self.posts, test = {}, [], self

        class Handler(BaseHTTPRequestHandler):
            def reply(self, status, body):
                data = json.dumps(body).encode()
                self.send_response(status); self.send_header("Content-Length", str(len(data))); self.end_headers(); self.wfile.write(data)

            def do_GET(self):
                answer = test.answers.get(self.path) or {"status": 404, "body": {}}
                self.reply(answer["status"], answer["body"])

            def do_POST(self):
                if self.path == "/v1/auth/session":
                    self.rfile.read(int(self.headers.get("Content-Length") or 0))
                    self.send_error(404)
                    return
                test.posts.append(json.loads(self.rfile.read(int(self.headers["Content-Length"]))))
                self.reply(400, {"error": {"message": "stand-in"}})

            def log_message(self, *_args): pass

        self.server = ThreadingHTTPServer(("127.0.0.1", 0), Handler)
        self.port = self.server.server_port
        threading.Thread(target=self.server.serve_forever, daemon=True).start()
        self.addCleanup(self.server.server_close); self.addCleanup(self.server.shutdown)
        allowed = patch.object(chat, "PORTS", (*chat.PORTS, self.port)); allowed.start(); self.addCleanup(allowed.stop)

    def says(self, answers, model="", **more):
        self.answers = answers
        app = SimpleNamespace(rental=None, direct=None, window=None, model=model, model_family="", **more)
        native.App.serves(app, chat.served(self.port, chat.request(self.port, "/health")))
        return app.model, app.model_label, app.model_family

    def test_glimmer_is_glimmer_whatever_the_window_was_opened_with(self):
        for before in ("", "qwen-personal-1", "qwen4-35b"):
            self.assertEqual(self.says(TABLE["glimmer"]["answers"], before),
                             ("muse-glimmer-1.5-30b", "Muse-Glimmer-1.5-30B", "muse-glimmer-1.5"))

    def test_qwen_is_qwen(self):
        said = TABLE["qwen"]["reads"]
        self.assertEqual(self.says(TABLE["qwen"]["answers"]), (said["model"], said["name"], said["family"]))

    def test_a_server_that_says_nothing_is_unknown(self):
        self.assertEqual(self.says(QUIET), ("", "Unknown model", ""))
        self.assertEqual(self.says(QUIET, "qwen-personal-1")[1], "Unknown model")

    def test_another_model_later_is_named_too(self):
        app = SimpleNamespace(rental=None, direct=None, window=None, model="", model_family="")
        for name in ("qwen", "glimmer"):
            self.answers = TABLE[name]["answers"]
            native.App.serves(app, chat.served(self.port, chat.request(self.port, "/health")))
            self.assertEqual((app.model, app.model_label), (TABLE[name]["reads"]["model"], TABLE[name]["reads"]["name"]))

    def test_a_rental_keeps_the_model_that_the_person_gave(self):
        app = SimpleNamespace(rental=object(), direct=None, window=None, model="mine", model_label="")
        native.App.serves(app, chat.served(self.port, {"ok": True, "canonical_model": "other"}))
        self.assertEqual((app.model, app.model_label), ("mine", "mine"))

    def test_the_first_message_asks_the_server_which_model_it_runs(self):
        with patch.object(chat, "verify_gpu", lambda *_a, **_k: None), patch.object(chat.runtime, "allocation_key", lambda _port: None):
            for answers, sent in ((TABLE["glimmer"]["answers"], ["muse-glimmer-1.5-30b"]), (QUIET, [])):
                self.answers, self.posts[:] = answers, []
                events = []
                turn = chat.Turn(self.port, "s", "", "low", 512, None, [], "Hello.", lambda *event: events.append(event))
                turn.run()
                self.assertEqual([post["model"] for post in self.posts][:1], sent, events)


class Texts(unittest.TestCase):
    def test_the_list_to_join_names_the_model(self):
        gpu = dict(active=True, healthy=True, instance_slots=8, model_family="muse-glimmer-1.5", model="muse-glimmer-1.5-30b",
                   model_label="Muse-Glimmer-1.5-30B")
        for text in (native.App._join_status_text({"desktop": gpu}), services._join_summary({"desktop": gpu}).message):
            self.assertIn("Muse-Glimmer-1.5-30B", text)

    def test_no_model_is_assumed(self):
        for name in ("tesolo_native.py", "tesolo_instance.py", "tesolo_chat.py"):
            import tesolo_native as _tn
            self.assertNotIn('or "qwen', Path(_tn.__file__).with_name(name).read_text(), name)


if __name__ == "__main__":
    unittest.main()

"""Isolated integration check with a mock provider and real local sockets."""
import sys as _im_sys
from pathlib import Path as _im_Path
_IM_ROOT = _im_Path(__file__).resolve().parents[2] / 'instance-manager'
for _p in (str(_IM_ROOT), str(_IM_ROOT / 'cli'), str(_im_Path(__file__).resolve().parent)):
    if _p not in _im_sys.path:
        _im_sys.path.insert(0, _p)
import re
import socket
from types import SimpleNamespace
import unittest
from unittest.mock import patch

from cli import tegpu_rent as r
import test_rental_idle as f


class Integration(unittest.TestCase):
    def run_serve(self, mode, timeout=1):
        self.clock = f.Clock()
        self.ends = []
        self.published = []
        self.procs = []
        self.polls = 0
        self.closed = []
        self.sleeps = 0
        self.output = []
        self.chat = SimpleNamespace(poll=lambda: None)
        self.listeners = []
        record = dict(name="local", expires=99999, rate=999)
        settings = dict(r.preset_settings("extended"), slots=50, instance_slots=5, idle_timeout=timeout)
        plan = dict(gpu="fixture", settings=settings)

        def listen(port):
            self.listener = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
            self.addCleanup(self.listener.close)
            self.listeners.append(self.listener)
            self.listener.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
            self.listener.settimeout(3)
            self.listener.bind(("127.0.0.1", port))
            self.listener.listen()

        def process(*args):
            this = SimpleNamespace(poll=lambda: None)
            self.procs.append(this)
            return this

        def prepare(folder, record, guard, port, plan, weights, retry=False, open_tunnel=None):
            self.ends.append(port)
            if retry:
                self.listener.close()
                self.clock.advance(2)
            else:
                self.clock.advance(9600)
            listen(port)
            proc = (open_tunnel or process)(None, None, port)
            return proc, "fixture"

        def out(*args, **kwargs):
            self.output.append(args[0])
            if "Ready" in args[0]:
                port = int(re.search(r"127\.0\.0\.1:(\d+)/v1", args[0]).group(1))
                if timeout:
                    self.assertNotEqual(port, self.ends[0])
                else:
                    self.assertEqual(port, self.ends[0])
                self.published.append(port)

        def start(endpoint, model, **kw):
            self.assertEqual(endpoint, f"http://127.0.0.1:{self.published[0]}/v1")
            self.assertEqual(model, "fixture")
            for k in settings:
                self.assertEqual(kw[k], settings[k])
            self.assertEqual(kw["rate"], record["rate"])
            return self.chat

        def pair():
            user = socket.create_connection(("127.0.0.1", self.published[0]), timeout=3)
            self.addCleanup(user.close)
            upstream, _ = self.listener.accept()
            self.addCleanup(upstream.close)
            upstream.settimeout(3)
            return user, upstream

        def send(a, b, payload):
            f.RentalIdle.forward(self, a, b, payload)

        def wait(t):
            self.assertEqual(t, 1)
            self.sleeps += 1
            n = self.sleeps
            if mode == "off":
                self.assertEqual(n, 1)
                self.clock.advance(900)
                self.chat.poll = lambda: 0
                self.chat.returncode = 0
                return
            if mode == "reconnect" and n == 1:
                self.clock.advance(30)
                self.procs[0].poll = lambda: 1
                return
            if mode in ("api", "reconnect"):
                user, model = pair()
                send(user, model, f.HEALTH)
                send(model, user, f.OK)
                user.close()
                model.close()
                self.clock.advance(10)
                self.assertLessEqual(n, 6)
                return
            if n == 1:
                self.user, self.model = pair()
                send(self.user, self.model, f.POST)
                self.clock.advance(10000)
            elif n == 2:
                send(self.model, self.user, f.SSE)
                self.clock.advance(10000)
            elif n == 3:
                send(self.model, self.user, b"0\r\n\r\n")
                self.assertTrue(self.clock.read.wait(2))
                self.clock.advance(59)
            elif n == 4:
                send(self.user, self.model, f.HEALTH)
                send(self.model, self.user, f.OK)
                self.clock.advance(1)
            else:
                self.fail("Idle release did not occur")

        with patch.multiple(r, prepare_endpoint=prepare, still_running=lambda *a: None,
                            remaining=lambda *a: 1, close_tunnel=self.closed.append,
                            time=SimpleNamespace(monotonic=self.clock, sleep=wait)), \
                patch.object(r.provider, "tunnel", process), patch("builtins.print", out):
            r.serve(None, record, None, plan, None, start if mode in ("chat", "off") else None)
        self.assertEqual(len(self.published), 1)
        self.assertEqual(self.sleeps, {"api":6, "reconnect":4, "chat":4, "off":1}[mode])
        self.assertEqual(len(self.ends), 2 if mode == "reconnect" else 1)
        self.assertEqual(set(self.ends), {self.ends[0]})
        if mode in ("chat", "off"):
            self.assertIn(self.chat, self.closed)
        self.assertIn(self.procs[-1], self.closed)
        self.assertEqual(any("Idle timeout reached" in x for x in self.output), bool(timeout))
        if timeout:
            with self.assertRaises(OSError):
                socket.create_connection(("127.0.0.1", self.published[0]), timeout=2).close()

    def test_chat(self):
        self.run_serve("chat")

    def test_api(self):
        self.run_serve("api")

    def test_reconnect(self):
        self.run_serve("reconnect")

    def test_disabled(self):
        self.run_serve("off", 0)


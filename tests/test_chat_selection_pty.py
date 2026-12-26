"""Exercise chat/selector copy (Ctrl+Shift+C + drag), paste (Ctrl+V/Ctrl+Shift+V), interrupt (Ctrl+C/Esc), and exit (/quit + Ctrl+Esc) on a real PTY."""
import base64
import fcntl
import json
import os
from pathlib import Path
import pty
import re
import select
import struct
import subprocess
import tempfile
import termios
import threading
import time
import unittest
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

TUI = Path(__file__).resolve().parents[1] / "tui" / "teharness-tui.mjs"
MESSAGE = "Please review turbine bearings"
STOP = "/api/leads/main/interrupt"


class ChatClipboard(unittest.TestCase):
    def _run_session(self, exit_sequence):
        interrupts = []
        stopped = threading.Event()
        finished = threading.Event()
        state = {"activeLeadId": "main", "sideLeadIds": [], "leads": [{
            "id": "main", "name": "Fixture chat", "provider": "claude", "status": "working",
            "messages": [{"role": "user", "id": "one", "text": MESSAGE}]}]}

        class Fixture(BaseHTTPRequestHandler):
            def log_message(self, *args):
                pass

            def do_GET(self):
                if self.path.startswith("/api/events"):
                    self.send_response(200)
                    self.send_header("Content-Type", "text/event-stream")
                    self.end_headers()
                    self.wfile.write(("event: state\ndata: " + json.dumps(state) + "\n\n").encode())
                    self.wfile.flush()
                    finished.wait(40)
                else:
                    self.send_response(200)
                    self.end_headers()
                    self.wfile.write(json.dumps(state if self.path.startswith("/api/state") else {}).encode())

            def do_POST(self):
                if self.path == STOP:
                    interrupts.append(self.path)
                    stopped.set()
                self.send_response(200)
                self.end_headers()
                self.wfile.write(b'{"interrupted":true}')

        with ThreadingHTTPServer(("127.0.0.1", 0), Fixture) as hub, tempfile.TemporaryDirectory() as work:
            threading.Thread(target=hub.serve_forever, daemon=True).start()
            self.addCleanup(hub.shutdown)
            env = dict(os.environ, WAYLAND_DISPLAY="fixture", PATH=work + ":" + os.environ["PATH"])
            for key in ("SSH_TTY", "SSH_CONNECTION", "TMUX", "DISPLAY"):
                env.pop(key, None)
            for name, command in [("wl-copy", "cat >/dev/null"), ("wl-paste", "printf PasteFixture")]:
                helper = Path(work, name)
                helper.write_text("#!/bin/sh\n" + command + "\n")
                helper.chmod(0o700)
            master, slave = pty.openpty()
            self.addCleanup(os.close, master)
            self.addCleanup(os.close, slave)
            fcntl.ioctl(slave, termios.TIOCSWINSZ, struct.pack("HHHH", 40, 150, 0, 0))
            proc = subprocess.Popen(["node", TUI, "--url", "http://127.0.0.1:%d" % hub.server_port],
                                    stdin=slave, stdout=slave, stderr=slave, env=env, start_new_session=True)
            self.addCleanup(proc.wait)
            self.addCleanup(lambda: proc.kill() if proc.poll() is None else None)
            self.addCleanup(finished.set)
            output = bytearray()

            def wait_for(fn):
                start = time.monotonic()
                while time.monotonic() - start < 7:
                    value = fn()
                    if value:
                        return value
                    if select.select([master], [], [], .05)[0]:
                        output.extend(os.read(master, 65536))
                self.fail("Expected terminal output was absent: " + repr(output[-500:]))

            def screen_rows():
                rows = {}
                for y, line in re.findall(rb"\x1b\[(\d+);1H(.*?)\x1b\[0m(?:\x1b\[K)?(?=\x1b\[\d+;1H|\x1b\]|\x1b\[\?)", output, re.S):
                    rows[int(y)] = re.sub(rb"\x1b\[[0-9;?]*[A-Za-z]", b"", line).decode(errors="replace")
                return rows

            def position(needle, required=None):
                for y, clean in screen_rows().items():
                    if required and required not in clean:
                        continue
                    if needle in clean:
                        return clean.index(needle) + 1, y

            def send(data):
                os.write(master, data)

            def drag(x, y, word):
                end = x + len(word) - 1
                send(("\x1b[<0;%d;%dM\x1b[<32;%d;%dM\x1b[<0;%d;%dm" % (x, y, end, y, end, y)).encode())

            def copied(expected, key_bytes=b"\x1b[99;6u"):
                start = len(output)
                send(key_bytes)
                marker = b"\x1b]52;c;" + base64.b64encode(expected.encode()) + b"\x07"
                wait_for(lambda: marker in output[start:])
                self.assertIsNone(proc.poll())

            # Chat drag selection + Ctrl+Shift+C copy
            x, y = wait_for(lambda: position("turbine"))
            drag(x, y, "turbine")
            copied("turbine", b"\x1b[99;6u")

            # /messages selector: drag substring copy + full message copy via Ctrl+Shift+C
            send(b"/messages\r")
            wait_for(lambda: position("Select a message"))
            x, y = wait_for(lambda: position("bearings", "You"))
            drag(x, y, "bearings")
            copied("bearings", b"\x1b[27;6;67~")
            send(b"\x1b[B")  # clear the partial selection and highlight the sole message
            copied(MESSAGE, b"\x1b[99:67;6u")

            # Esc closes open selector first without interrupting the active turn
            send(b"\x1b")
            wait_for(lambda: not position("Select a message"))
            time.sleep(.16)
            self.assertFalse(stopped.is_set(), "Escape interrupted while closing /messages selector")

            # Ctrl+V and Ctrl+Shift+V paste into composer without submitting
            send(b"\x16")
            wait_for(lambda: position("PasteFixture"))
            send(b"\x15")  # clear draft
            wait_for(lambda: not position("PasteFixture"))
            send(b"\x1b[118;6u")
            wait_for(lambda: position("PasteFixture"))
            send(b"\x15")
            wait_for(lambda: not position("PasteFixture"))

            # Raw Ctrl+C interrupts active turn and stays in chat (never exits)
            send(b"\x03")
            self.assertTrue(stopped.wait(3), "Ctrl+C did not interrupt the active turn")
            self.assertIsNone(proc.poll(), "Ctrl+C exited the TUI instead of staying in chat")

            # Esc also interrupts active turn when no selector/dialog is open
            stopped.clear()
            send(b"\x1b")
            self.assertTrue(stopped.wait(3), "Escape did not interrupt the chat")
            self.assertEqual(len(interrupts), 2)
            self.assertIsNone(proc.poll(), "Escape exited the TUI")

            # Exit via /quit or Ctrl+Esc
            send(exit_sequence)
            self.assertEqual(proc.wait(4), 0)

    def test_controls_exit_via_quit_command(self):
        self._run_session(b"/quit\r")

    def test_controls_exit_via_ctrl_escape(self):
        self._run_session(b"\x1b[27;5u")


if __name__ == "__main__":
    unittest.main()

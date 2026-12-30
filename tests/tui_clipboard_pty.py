#!/usr/bin/env python3
"""Qualify TUI copy, paste, selection, interrupt, and exit on a real PTY.

The HTTP hub, state directory, and clipboard helpers are all private fixtures.
No live hub or desktop clipboard is read or changed.
"""
import base64
import fcntl
import json
import os
from pathlib import Path
import pty
import re
import select
import shutil
import struct
import subprocess
import tempfile
import termios
import threading
import time
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer


ROOT = Path(__file__).resolve().parents[1]
TUI = ROOT / "tui" / "teharness-tui.mjs"
NODE = shutil.which("node") or "node"
MAIN_MESSAGE = "Please review turbine bearings\nMain message second line"
SIDE_MESSAGE = "Side lead must not receive keyboard actions"
CLIPBOARD_TEXT = "Clipboard fixture one\nClipboard fixture two"
BRACKETED_TEXT = "Bracketed fixture one\nBracketed fixture two\tTabbed"
ROW_RE = re.compile(rb"\x1b\[(\d+);1H(.*?)\x1b\[0m(?:\x1b\[K)?(?=\x1b\[\d+;1H|\x1b\]|\x1b\[\?)", re.S)
CSI_RE = re.compile(rb"\x1b\[[0-?]*[ -/]*[@-~]")


def assert_equal(actual, expected, label):
    if actual != expected:
        raise AssertionError(f"{label}: {actual!r} != {expected!r}")


def run_pty_qualification(exit_mode):
    requests = []
    interrupt_seen = threading.Event()
    finish_events = threading.Event()
    state = {
        "activeLeadId": "main",
        "sideLeadIds": ["side"],
        "execMode": "preview",
        "autoManageLeads": False,
        "leads": [
            {
                "id": "main",
                "name": "Main fixture chat",
                "provider": "claude",
                "model": "claude-sonnet-5-5",
                "mode": "ACT",
                "effort": "high",
                "status": "working",
                "messages": [{"role": "user", "id": "main-message", "text": MAIN_MESSAGE}],
            },
            {
                "id": "side",
                "name": "Side fixture chat",
                "provider": "codex",
                "model": "gpt-6.2-sol",
                "mode": "ACT",
                "effort": "high",
                "status": "working",
                "messages": [{"role": "user", "id": "side-message", "text": SIDE_MESSAGE}],
            },
        ],
    }

    class FixtureHub(BaseHTTPRequestHandler):
        protocol_version = "HTTP/1.1"

        def log_message(self, *_args):
            pass

        def send_json(self, value):
            payload = json.dumps(value).encode("utf-8")
            self.send_response(200)
            self.send_header("Content-Type", "application/json")
            self.send_header("Content-Length", str(len(payload)))
            self.end_headers()
            self.wfile.write(payload)

        def do_GET(self):
            if self.path.startswith("/api/events"):
                payload = ("event: state\ndata: " + json.dumps(state) + "\n\n").encode("utf-8")
                self.send_response(200)
                self.send_header("Content-Type", "text/event-stream")
                self.send_header("Cache-Control", "no-cache")
                self.end_headers()
                self.wfile.write(payload)
                self.wfile.flush()
                finish_events.wait(30)
                return
            if self.path == "/api/state":
                self.send_json(state)
            elif self.path == "/api/native-commands":
                self.send_json({"providers": {}})
            else:
                self.send_json({})

        def do_POST(self):
            size = int(self.headers.get("content-length", "0"))
            raw = self.rfile.read(size) if size else b""
            body = json.loads(raw.decode("utf-8")) if raw else None
            requests.append({"path": self.path, "body": body})
            if self.path == "/api/leads/main/interrupt":
                interrupt_seen.set()
                self.send_json({"interrupted": True, "lead": {"id": "main", "status": "ready"}})
            elif self.path.endswith("/message"):
                self.send_json({"ok": True, "delivery": "steered", "forced": False, "leadId": "main"})
            else:
                self.send_json({"ok": True})

    with tempfile.TemporaryDirectory(prefix="teharness-clipboard-pty-") as temp_name:
        temp = Path(temp_name)
        state_dir = temp / "state"
        bin_dir = temp / "bin"
        state_dir.mkdir(mode=0o700)
        bin_dir.mkdir(mode=0o700)
        clipboard_source = temp / "clipboard-source"
        clipboard_sink = temp / "clipboard-sink"
        clipboard_source.write_text(CLIPBOARD_TEXT, encoding="utf-8")
        paste_helper = bin_dir / "wl-paste"
        copy_helper = bin_dir / "wl-copy"
        paste_helper.write_text('#!/bin/sh\nexec cat "$TEHARNESS_TEST_CLIPBOARD_SOURCE"\n', encoding="utf-8")
        copy_helper.write_text('#!/bin/sh\numask 077\nexec cat >"$TEHARNESS_TEST_CLIPBOARD_SINK"\n', encoding="utf-8")
        paste_helper.chmod(0o700)
        copy_helper.chmod(0o700)

        with ThreadingHTTPServer(("127.0.0.1", 0), FixtureHub) as hub:
            hub.daemon_threads = True
            hub_thread = threading.Thread(target=hub.serve_forever, daemon=True)
            hub_thread.start()
            master, slave = pty.openpty()
            fcntl.ioctl(slave, termios.TIOCSWINSZ, struct.pack("HHHH", 42, 150, 0, 0))
            env = dict(
                os.environ,
                TERM="xterm-256color",
                COLORTERM="truecolor",
                WAYLAND_DISPLAY="fixture",
                PATH=str(bin_dir) + os.pathsep + os.environ.get("PATH", ""),
                TEHARNESS_STATE_DIR=str(state_dir),
                TEHARNESS_TEST_CLIPBOARD_SOURCE=str(clipboard_source),
                TEHARNESS_TEST_CLIPBOARD_SINK=str(clipboard_sink),
            )
            for key in ("SSH_TTY", "SSH_CONNECTION", "TMUX", "DISPLAY"):
                env.pop(key, None)
            proc = subprocess.Popen(
                [NODE, str(TUI), "--url", f"http://127.0.0.1:{hub.server_port}"],
                stdin=slave,
                stdout=slave,
                stderr=slave,
                env=env,
                start_new_session=True,
                close_fds=True,
            )
            os.close(slave)
            output = bytearray()

            def drain(seconds=0.05):
                deadline = time.monotonic() + seconds
                while time.monotonic() < deadline:
                    ready, _, _ = select.select([master], [], [], max(0, deadline - time.monotonic()))
                    if not ready:
                        break
                    try:
                        chunk = os.read(master, 65536)
                    except OSError:
                        break
                    if not chunk:
                        break
                    output.extend(chunk)

            def wait_for(check, label, seconds=7):
                deadline = time.monotonic() + seconds
                while time.monotonic() < deadline:
                    value = check()
                    if value:
                        return value
                    drain(0.05)
                raise AssertionError(f"{label}; terminal tail={bytes(output[-500:])!r}")

            def screen_rows():
                rows = {}
                for match in ROW_RE.finditer(bytes(output)):
                    clean = CSI_RE.sub(b"", match.group(2)).decode("utf-8", "replace")
                    rows[int(match.group(1))] = clean
                return rows

            def position(needle, required=None):
                for row, line in screen_rows().items():
                    if required and required not in line:
                        continue
                    index = line.find(needle)
                    if index >= 0:
                        return index + 1, row
                return None

            def screen_has(needle):
                return any(needle in line for line in screen_rows().values())

            def send(data):
                os.write(master, data)

            def drag(x, y, text):
                end = x + len(text) - 1
                send((f"\x1b[<0;{x};{y}M\x1b[<32;{end};{y}M\x1b[<0;{end};{y}m").encode())

            def message_requests():
                return [item for item in requests if item["path"].endswith("/message")]

            def interrupt_requests():
                return [item for item in requests if item["path"].endswith("/interrupt")]

            def copy_and_check(expected, key_bytes):
                if clipboard_sink.exists():
                    clipboard_sink.unlink()
                start = len(output)
                send(key_bytes)
                marker = b"\x1b]52;c;" + base64.b64encode(expected.encode("utf-8")) + b"\x07"
                wait_for(lambda: marker in bytes(output[start:]), f"OSC-52 copy of {expected!r}")
                wait_for(
                    lambda: clipboard_sink.exists() and clipboard_sink.read_text(encoding="utf-8") == expected,
                    f"isolated clipboard copy of {expected!r}",
                )
                assert proc.poll() is None, "Ctrl+Shift+C copied text but also exited the TUI"

            try:
                wait_for(lambda: position("turbine"), "main chat message")
                startup = bytes(output)
                assert b"\x1b[>4;2m" in startup, "modifyOtherKeys level 2 was not enabled"
                assert b"\x1b[>1u" in startup, "CSI-u keyboard reporting was not enabled"

                # Chat-surface drag copies on release (GNOME Terminal compatibility) AND on explicit Ctrl+Shift+C.
                x, y = position("turbine")
                drag(x, y, "turbine")
                wait_for(
                    lambda: clipboard_sink.exists() and clipboard_sink.read_text(encoding="utf-8") == "turbine",
                    "drag-release copy of 'turbine'",
                )
                copy_and_check("turbine", b"\x1b[99;6u")
                assert not message_requests(), "selecting/copying chat text accidentally sent a message"
                assert not interrupt_requests(), "selecting/copying chat text accidentally interrupted"

                # /messages supports drag selection, Ctrl+Shift+C full copy, and Enter copy.
                send(b"/messages\r")
                wait_for(lambda: position("Select a message"), "/messages selector")
                x, y = wait_for(lambda: position("bearings", "You"), "message selector row")
                drag(x, y, "bearings")
                copy_and_check("bearings", b"\x1b[27;6;67~")  # xterm modifyOtherKeys Ctrl+Shift+C
                send(b"\x1b[B")  # clears the drag selection; the sole full message remains selected
                copy_and_check(MAIN_MESSAGE, b"\x1b[99:67;6u")  # Kitty CSI-u Ctrl+Shift+C with shifted key
                assert SIDE_MESSAGE not in clipboard_sink.read_text(encoding="utf-8")
                assert not message_requests(), "/messages copy accidentally sent a message"

                # Escape closes open /messages selector first without interrupting the active turn.
                send(b"\x1b")
                wait_for(lambda: not screen_has("Select a message"), "close /messages selector")
                drain(0.2)
                assert_equal(len(interrupt_requests()), 0, "Escape should not interrupt while closing modal")

                # Kitty Ctrl+V reads the isolated helper and never submits until Enter.
                before = len(message_requests())
                send(b"\x1b[118;5u")
                wait_for(lambda: position("Clipboard fixture two"), "Ctrl+V pasted second line")
                assert_equal(len(message_requests()), before, "Ctrl+V accidental send count")
                assert proc.poll() is None, "Ctrl+V exited the TUI"
                send(b"\r")
                wait_for(lambda: len(message_requests()) == before + 1, "intentional Ctrl+V submission")
                pasted = message_requests()[-1]
                assert_equal(pasted["path"], "/api/leads/main/message", "Ctrl+V target lead")
                assert_equal(pasted["body"]["text"], CLIPBOARD_TEXT, "Ctrl+V exact body")
                send(b"\x15")
                drain(0.3)

                # Ctrl+Shift+V (encoded) also pastes cleanly into the composer without submitting.
                clipboard_source.write_text("Shift-V fixture one\nShift-V fixture two", encoding="utf-8")
                before = len(message_requests())
                send(b"\x1b[27;6;86~")
                wait_for(lambda: position("Shift-V fixture two"), "Ctrl+Shift+V pasted second line")
                assert_equal(len(message_requests()), before, "Ctrl+Shift+V accidental send count")
                send(b"\x15")
                wait_for(lambda: not screen_has("Shift-V fixture two"), "clear Ctrl+Shift+V draft")

                # Bracketed paste (e.g. GNOME Terminal Ctrl+Shift+V) preserves CRLF/newline/tab and never submits.
                before = len(message_requests())
                wire = b"\x1b[200~Bracketed fixture one\r\nBracketed fixture two\tTabbed\x1b[201~"
                send(wire)
                wait_for(lambda: position("Bracketed fixture two"), "bracketed paste second line")
                assert_equal(len(message_requests()), before, "bracketed paste accidental send count")
                assert proc.poll() is None, "bracketed paste exited the TUI"
                send(b"\r")
                wait_for(lambda: len(message_requests()) == before + 1, "intentional bracketed-paste submission")
                bracketed = message_requests()[-1]
                assert_equal(bracketed["path"], "/api/leads/main/message", "bracketed paste target lead")
                assert_equal(bracketed["body"]["text"], BRACKETED_TEXT, "bracketed paste exact body")
                send(b"\x15")
                wait_for(lambda: not screen_has("Bracketed fixture two"), "clear bracketed paste draft")

                # Raw Ctrl+C interrupts the active turn and stays in chat (never exits, never copies).
                before_msgs = len(message_requests())
                interrupt_seen.clear()
                send(b"\x03")
                assert interrupt_seen.wait(3), "Ctrl+C did not interrupt the active turn"
                assert_equal(len(interrupt_requests()), 1, "Ctrl+C interrupt count")
                assert_equal(interrupt_requests()[-1]["path"], "/api/leads/main/interrupt", "Ctrl+C interrupt route")
                assert proc.poll() is None, "Ctrl+C exited the TUI instead of staying in chat"
                assert_equal(len(message_requests()), before_msgs, "Ctrl+C accidental send count")

                # Escape also routes interrupt to the active main lead when no modal is open.
                interrupt_seen.clear()
                send(b"\x1b")
                assert interrupt_seen.wait(3), "Escape did not interrupt the active turn"
                assert_equal(len(interrupt_requests()), 2, "Escape interrupt count")
                assert_equal(interrupt_requests()[-1]["path"], "/api/leads/main/interrupt", "Escape interrupt route")
                assert_equal(interrupt_requests()[-1]["body"], {"reason": "Interrupted from TEHarness TUI"}, "interrupt body")
                assert proc.poll() is None, "Escape interrupted the lead but also exited the TUI"

                # Exit cleanly via /quit or Ctrl+Esc and restore terminal state.
                exit_start = len(output)
                if exit_mode == "quit":
                    send(b"/quit\r")
                else:
                    send(b"\x1b[27;5u")
                wait_for(lambda: proc.poll() is not None, f"{exit_mode} exit")
                drain(0.2)
                assert_equal(proc.returncode, 0, f"{exit_mode} exit code")
                exit_bytes = bytes(output[exit_start:])
                assert b"\x1b[<u" in exit_bytes and b"\x1b[>4;0m" in exit_bytes
                assert b"\x1b[?1049l" in exit_bytes, f"{exit_mode} did not restore the primary screen"
            finally:
                finish_events.set()
                if proc.poll() is None:
                    proc.kill()
                proc.wait()
                os.close(master)
                hub.shutdown()
                hub_thread.join(timeout=2)


def main():
    run_pty_qualification("quit")
    run_pty_qualification("ctrl-escape")
    print(json.dumps({
        "ok": True,
        "pty": "real",
        "hub": "isolated-fixture",
        "clipboard": "isolated-helper",
        "covered": [
            "chat drag selection copy (GNOME Terminal + Ctrl+Shift+C)",
            "/messages drag selection + full-message copy",
            "Escape closes selector first before interrupting",
            "Ctrl+C interrupts active turn and stays in chat",
            "Escape interrupts active turn and stays in chat",
            "Ctrl+V, Ctrl+Shift+V, and bracketed paste",
            "/quit clean exit",
            "Ctrl+Escape clean exit",
            "no accidental send or exit",
        ],
    }, indent=2))


if __name__ == "__main__":
    main()

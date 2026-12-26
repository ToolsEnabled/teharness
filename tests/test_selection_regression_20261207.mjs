import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createRequire } from 'node:module';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';

import {
  jsonRequest,
  previewEnv,
  signedInUrl,
  temporaryState,
  waitFor,
  withPreview,
} from '../scripts/lib/feature-lock-preview.mjs';
import { createTerminalInput } from '../tui/lib/terminal-input.mjs';
import { loadFunctions, loadTui, readSource } from './ui-vm.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');

test('terminal-input preserves SGR mouse move and release events when Shift/Alt/Ctrl modifiers are held', () => {
  const pointerEvents = [];
  const clicks = [];
  const input = createTerminalInput({
    onPointer: (phase, col, row, btn) => {
      pointerEvents.push({ phase, col, row, btn });
      return phase !== 'down' || col >= 30;
    },
    onClick: (col, row) => clicks.push({ col, row }),
  });

  try {
    // Drag starting at col 40, moving with Shift (32|4=36), releasing with Ctrl (16)
    input.write('\x1b[<0;40;12M\x1b[<36;52;12M\x1b[<16;52;12m');
    assert.deepEqual(pointerEvents, [
      { phase: 'down', col: 40, row: 12, btn: 0 },
      { phase: 'move', col: 52, row: 12, btn: 36 },
      { phase: 'up', col: 52, row: 12, btn: 16 },
    ]);
    assert.deepEqual(clicks, []);

    // Plain click in non-selectable sidebar (col 10 < 30) triggers onClick, whereas Ctrl+click (btn=16) does not trigger plain onClick
    pointerEvents.length = 0;
    input.write('\x1b[<0;10;8M\x1b[<0;10;8m');
    assert.deepEqual(clicks, [{ col: 10, row: 8 }]);
    input.write('\x1b[<16;10;9M\x1b[<16;10;9m');
    assert.deepEqual(clicks, [{ col: 10, row: 8 }]);
  } finally {
    input.close();
  }
});

test('TUI PTY multi-line chat selection, sidebar ANSI preservation, gutter stripping, composer drag/cursor, Alt+W & cross-pane wheel preservation', () => {
  const pyScript = `
import base64, fcntl, json, os, pty, re, select, shutil, struct, subprocess, sys, tempfile, termios, threading, time
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path

ROOT = Path(sys.argv[1])
TUI = ROOT / "tui" / "teharness-tui.mjs"
NODE = sys.argv[2]

MAIN_USER = "First line of main prompt\\nSecond wrapped prompt line"
MAIN_REPLY = "Alpha analysis first row\\nBeta diagnostics second row\\nGamma verification third row"
SIDE_REPLY = "Side alpha line one\\nSide beta line two"

ROW_RAW_RE = re.compile(rb"\\x1b\\[(\\d+);1H(.*?)\\x1b\\[0m(?:\\x1b\\[K)?(?=\\x1b\\[\\d+;1H|\\x1b\\]|\\x1b\\[\\?)", re.S)
CSI_RE = re.compile(rb"\\x1b\\[[0-?]*[ -/]*[@-~]")

state = {
    "activeLeadId": "main",
    "sideLeadIds": ["side"],
    "execMode": "preview",
    "autoManageLeads": False,
    "workspaces": [{"id": "ws-1", "name": "SelectionFixtureWS", "path": "/tmp/ws-1"}],
    "leads": [
        {
            "id": "main",
            "name": "MainSidebarAnchor",
            "workspaceId": "ws-1",
            "provider": "claude",
            "model": "claude-sonnet-5-5",
            "mode": "ACT",
            "effort": "high",
            "status": "working",
            "messages": [
                {"role": "user", "id": "m-u1", "text": MAIN_USER},
                {"role": "assistant", "id": "m-a1", "text": MAIN_REPLY, "streaming": True},
            ],
        },
        {
            "id": "side",
            "name": "SideSidebarAnchor",
            "workspaceId": "ws-1",
            "provider": "codex",
            "model": "gpt-6.2-sol",
            "mode": "ACT",
            "effort": "high",
            "status": "ready",
            "messages": [
                {"role": "assistant", "id": "s-a1", "text": SIDE_REPLY, "streaming": False},
            ],
        },
    ],
}

finish_events = threading.Event()

class Hub(BaseHTTPRequestHandler):
    protocol_version = "HTTP/1.1"
    def log_message(self, *_): pass
    def send_json(self, val):
        raw = json.dumps(val).encode("utf-8")
        self.send_response(200)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(raw)))
        self.end_headers()
        self.wfile.write(raw)
    def do_GET(self):
        if self.path.startswith("/api/events"):
            raw = ("event: state\\ndata: " + json.dumps(state) + "\\n\\n").encode("utf-8")
            self.send_response(200)
            self.send_header("Content-Type", "text/event-stream")
            self.send_header("Cache-Control", "no-cache")
            self.end_headers()
            self.wfile.write(raw)
            self.wfile.flush()
            finish_events.wait(30)
            return
        if self.path.startswith("/api/state"):
            self.send_json(state)
        elif self.path.startswith("/api/native-commands"):
            self.send_json({"providers": {}})
        else:
            self.send_json({})
    def do_POST(self):
        size = int(self.headers.get("content-length", "0"))
        if size: self.rfile.read(size)
        self.send_json({"ok": True})
    def do_PATCH(self):
        size = int(self.headers.get("content-length", "0"))
        if size: self.rfile.read(size)
        self.send_json({"ok": True})

with tempfile.TemporaryDirectory(prefix="teharness-sel-reg-") as tmp_str:
    tmp = Path(tmp_str)
    state_dir = tmp / "state"
    bin_dir = tmp / "bin"
    state_dir.mkdir(mode=0o700)
    bin_dir.mkdir(mode=0o700)
    sink = tmp / "clip-sink"
    for clip_bin in ("wl-copy", "pbcopy"):
        copy_sh = bin_dir / clip_bin
        copy_sh.write_text('#!/bin/sh\\numask 077\\nexec cat >"$TEHARNESS_TEST_CLIP_SINK"\\n', encoding="utf-8")
        copy_sh.chmod(0o700)

    with ThreadingHTTPServer(("127.0.0.1", 0), Hub) as hub:
        hub.daemon_threads = True
        t = threading.Thread(target=hub.serve_forever, daemon=True)
        t.start()
        master, slave = pty.openpty()
        W, H = 150, 42
        fcntl.ioctl(slave, termios.TIOCSWINSZ, struct.pack("HHHH", H, W, 0, 0))
        env = dict(
            os.environ,
            TERM="xterm-256color",
            COLORTERM="truecolor",
            WAYLAND_DISPLAY="fixture",
            PATH=str(bin_dir) + os.pathsep + os.environ.get("PATH", ""),
            TEHARNESS_STATE_DIR=str(state_dir),
            TEHARNESS_TEST_CLIP_SINK=str(sink),
        )
        for k in ("SSH_TTY", "SSH_CONNECTION", "TMUX", "DISPLAY"):
            env.pop(k, None)
        proc = subprocess.Popen(
            [NODE, str(TUI), "--url", f"http://127.0.0.1:{hub.server_port}"],
            stdin=slave, stdout=slave, stderr=slave, env=env, start_new_session=True, close_fds=True,
        )
        os.close(slave)
        output = bytearray()

        def drain(sec=0.05):
            end = time.monotonic() + sec
            while time.monotonic() < end:
                r, _, _ = select.select([master], [], [], max(0, end - time.monotonic()))
                if not r: break
                try:
                    chunk = os.read(master, 65536)
                except OSError:
                    break
                if not chunk: break
                output.extend(chunk)

        def raw_rows():
            rows = {}
            for m in ROW_RAW_RE.finditer(bytes(output)):
                rows[int(m.group(1))] = m.group(2)
            return rows

        def clean_rows():
            return {r: CSI_RE.sub(b"", raw).decode("utf-8", "replace") for r, raw in raw_rows().items()}

        def wait_for(fn, label, sec=7.0):
            end = time.monotonic() + sec
            while time.monotonic() < end:
                val = fn()
                if val: return val
                drain(0.05)
            raise AssertionError(f"Timed out: {label}; tail={bytes(output[-400:])!r}")

        def find_pos(needle, min_row=1, min_col=1):
            for r in sorted(clean_rows().keys()):
                if r < min_row:
                    continue
                line = clean_rows()[r]
                idx = line.find(needle, max(0, min_col - 1))
                if idx >= 0:
                    return idx + 1, r
            return None

        def send(b):
            os.write(master, b)

        def read_sink_Wait(expected, label):
            wait_for(lambda: sink.exists() and sink.read_text(encoding="utf-8") == expected, f"{label} (got {sink.read_text(encoding='utf-8') if sink.exists() else None!r})")

        try:
            x1, y1 = wait_for(lambda: find_pos("Alpha analysis first row"), "initial render")
            x3, y3 = wait_for(lambda: find_pos("Gamma verification third row"), "third row render")

            # Record pre-selection Left Rail ANSI prefix (first 26 visible cells contain bgRail 48;2;... escape)
            pre_raw = raw_rows()[y1]
            # Extract first 60 raw bytes of row y1 (inside Left Rail sidebar)
            rail_bg_match = re.search(rb"\\x1b\\[48;2;\\d+;\\d+;\\d+m", pre_raw[:80])
            assert rail_bg_match, f"Expected truecolor bgRail on row {y1}: {pre_raw[:80]!r}"
            rail_bg_seq = rail_bg_match.group(0)

            # 1. Multi-line Main Chat drag from Alpha..Gamma AND dragging leftward past sidebar (col=2) to verify clamping!
            if sink.exists(): sink.unlink()
            end_x = x3 + len("Gamma verification third row") - 1
            # Drag from start of Alpha down to Gamma, even swinging through col=2 mid-drag to prove sidebar cannot be grabbed
            send(f"\\x1b[<0;{x1};{y1}M\\x1b[<32;2;{y1+1}M\\x1b[<32;{end_x};{y3}M\\x1b[<0;{end_x};{y3}m".encode())
            expected_multi = "Alpha analysis first row\\nBeta diagnostics second row\\nGamma verification third row"
            read_sink_Wait(expected_multi, "multi-line chat copy without sidebar or gutter")
            copied = sink.read_text(encoding="utf-8")
            assert "┃" not in copied and "│" not in copied, f"Gutter leaked into multi-line copy: {copied!r}"
            assert "MainSidebarAnchor" not in copied and "SelectionFixtureWS" not in copied, f"Sidebar leaked: {copied!r}"

            # Verify highlighted row STILL preserves truecolor bgRail in Left Rail prefix and inverse \\x1b[7m in chat!
            post_raw = raw_rows()[y1]
            assert rail_bg_seq in post_raw[:120], f"Left Rail bgRail ANSI was stripped during chat highlight! {post_raw[:120]!r}"
            assert b"\\x1b[7m" in post_raw, "Selected chat cells must use inverse video \\x1b[7m"

            # Wait >300ms for a 260ms working-spinner tick and verify Left Rail bgRail + selection stay intact
            drain(0.35)
            after_spin_raw = raw_rows()[y1]
            assert rail_bg_seq in after_spin_raw[:120], "Spinner re-render corrupted Left Rail ANSI during active selection"

            # 2. Alt+W focus switch + wheel-scrolling Left Rail & Side Chat must NOT drop Main Chat selection!
            send(b"\\x1bw")  # Alt+W -> Side Chat composer focus
            drain(0.12)
            send(b"\\x1b[<65;5;10M")    # Wheel scroll over Left Rail sidebar
            send(b"\\x1b[<65;140;10M")  # Wheel scroll over Side Chat
            drain(0.12)
            if sink.exists(): sink.unlink()
            send(b"\\x1b[99;6u")  # Ctrl+Shift+C
            read_sink_Wait(expected_multi, "Main Chat selection preserved across Alt+W and cross-pane wheel scroll")
            send(b"\\x1bw")  # Alt+W back to Main Lead
            drain(0.12)

            # 3. Side Chat multi-line drag clamping at lastSideColStart + 1 (never grabs vertical divider │ or Main Chat)
            sx1, sy1 = wait_for(lambda: find_pos("Side alpha line one"), "side row 1")
            sx2, sy2 = wait_for(lambda: find_pos("Side beta line two"), "side row 2")
            if sink.exists(): sink.unlink()
            s_end = sx2 + len("Side beta line two") - 1
            # Dragging leftward to col=50 (inside Main Chat) while in Side Chat selection must clamp to Side Chat left!
            send(f"\\x1b[<0;{sx1};{sy1}M\\x1b[<32;50;{sy2}M\\x1b[<32;{s_end};{sy2}M\\x1b[<16;{s_end};{sy2}m".encode())
            read_sink_Wait("Side alpha line one\\nSide beta line two", "Side Chat multi-line drag + Ctrl-held mouseup")

            # 4. Non-leads view (Offload view Alt+4) supports SGR drag selection clamped past Left Rail
            send(b"\\x1b4")
            ox, oy = wait_for(
                lambda: find_pos("Quota", min_row=5, min_col=30)
                or find_pos("Routing", min_row=5, min_col=30)
                or find_pos("Offload", min_row=5, min_col=30)
                or find_pos("TECI", min_row=5, min_col=30),
                "offload view body",
            )
            row_txt = clean_rows()[oy]
            word = next(w for w in ("Quota", "Routing", "Offload", "TECI") if w in row_txt[29:])
            wx = ox
            if sink.exists(): sink.unlink()
            w_end = wx + len(word) - 1
            send(f"\\x1b[<0;{wx};{oy}M\\x1b[<32;{w_end};{oy}M\\x1b[<0;{w_end};{oy}m".encode())
            read_sink_Wait(word, "Offload view drag selection")
            send(b"\\x1b1")
            wait_for(lambda: find_pos("Alpha analysis first row"), "back to leads view")

            # 5. Composer selection: multi-line draft with cursor ▏ in the middle, 2-char drag, drag right of ▏, drag across ↵, and click-to-cursor!
            send(b"\\x1b[200~alpha\\nbeta_tail\\x1b[201~")
            wait_for(lambda: find_pos("alpha↵beta_tail"), "pasted multi-line draft in composer")
            # Move cursor Left 10 times (before '\\nbeta_tail', right after 'alpha')
            send(b"\\x1b[D" * 10)
            comp_pos = wait_for(lambda: find_pos("alpha▏↵beta_tail"), "cursor positioned before newline")
            cx, cy = comp_pos
            # Verify right border │ is at column W (150) before and during composer drag
            assert clean_rows()[cy].endswith("│") and len(clean_rows()[cy]) == W, f"Composer row width mismatch: {len(clean_rows()[cy])}"

            # 5a. 2-char drag ('al', |endCol - col| == 1) left of ▏
            if sink.exists(): sink.unlink()
            send(f"\\x1b[<0;{cx};{cy}M\\x1b[<32;{cx+1};{cy}M\\x1b[<0;{cx+1};{cy}m".encode())
            read_sink_Wait("al", "2-char composer drag left of cursor")
            assert clean_rows()[cy].endswith("│") and len(clean_rows()[cy]) == W, "Composer right border shifted during left drag"

            # 5b. Drag right of ▏ ('beta_tail') — zero 1-cell shift!
            # 'alpha' (5) + '▏' (1) + '↵' (1) => 'b' is at cx + 7, 'l' is at cx + 15
            bx = cx + 7
            b_end = bx + len("beta_tail") - 1
            if sink.exists(): sink.unlink()
            send(f"\\x1b[<0;{bx};{cy}M\\x1b[<32;{b_end};{cy}M\\x1b[<0;{b_end};{cy}m".encode())
            read_sink_Wait("beta_tail", "composer drag right of cursor without 1-cell shift")
            assert clean_rows()[cy].endswith("│") and len(clean_rows()[cy]) == W, "Composer right border shifted during right drag"

            # 5c. Drag across ▏ and ↵ ('pha▏↵beta') -> preserves real '\\n' without '↵' or '▏'!
            if sink.exists(): sink.unlink()
            send(f"\\x1b[<0;{cx+2};{cy}M\\x1b[<32;{bx+3};{cy}M\\x1b[<0;{bx+3};{cy}m".encode())
            read_sink_Wait("pha\\nbeta", "composer drag across cursor and newline preserves real LF")

            # 5d. Click-to-move-cursor: click right after 'beta' (col = bx + 3, on 'a' of 'beta', right of ▏) -> puts ▏ right after 'beta'!
            send(f"\\x1b[<0;{bx+3};{cy}M\\x1b[<0;{bx+3};{cy}m".encode())
            wait_for(lambda: find_pos("alpha↵beta▏_tail"), "click-to-move-cursor right of caret")
            # Now click on 'l' of 'alpha' (col = cx + 1, left of ▏) -> puts ▏ before 'l' ('a▏lpha↵beta_tail')!
            send(f"\\x1b[<0;{cx+1};{cy}M\\x1b[<0;{cx+1};{cy}m".encode())
            wait_for(lambda: find_pos("a▏lpha↵beta_tail"), "click-to-move-cursor left of caret")

            send(b"\\x15/quit\\r")
            wait_for(lambda: proc.poll() is not None, "/quit exit")
            assert proc.returncode == 0
            print("PTY_OK")
        finally:
            finish_events.set()
            if proc.poll() is None:
                proc.kill()
            proc.wait()
            os.close(master)
            hub.shutdown()
            t.join(timeout=2)
`;
  const py = process.env.PYTHON || 'python3';
  const res = spawnSync(py, ['-I', '-c', pyScript, ROOT, process.execPath], {
    encoding: 'utf8',
    timeout: 60000,
  });
  assert.equal(res.status, 0, `PTY regression test failed (exit ${res.status}):\nSTDOUT:\n${res.stdout}\nSTDERR:\n${res.stderr}`);
  assert.match(res.stdout, /PTY_OK/);
});

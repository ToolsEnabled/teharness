"""Drive the terminal new-lead form against the disposable server started by test_spawn_workspace_picker."""
import fcntl
import os
from pathlib import Path
import pty
import re
import select
import signal
import struct
import subprocess
import sys
import termios
import time

UP, DOWN, LEFT, RIGHT = "\x1b[A", "\x1b[B", "\x1b[D", "\x1b[C"


class StdlibPty:
    def __init__(self, argv, dimensions=(42, 150), timeout=8.0, env=None):
        self.timeout = timeout
        self.buf = ""
        self.before = ""
        self.after = ""
        self.master_fd, slave_fd = pty.openpty()
        rows, cols = dimensions
        fcntl.ioctl(slave_fd, termios.TIOCSWINSZ, struct.pack("HHHH", rows, cols, 0, 0))
        self.proc = subprocess.Popen(
            argv,
            stdin=slave_fd,
            stdout=slave_fd,
            stderr=slave_fd,
            env=env,
            close_fds=True,
            preexec_fn=os.setsid,
        )
        os.close(slave_fd)

    def _pump(self, wait_s=0.05):
        r, _, _ = select.select([self.master_fd], [], [], wait_s)
        if r:
            try:
                chunk = os.read(self.master_fd, 65536)
                if chunk:
                    self.buf += chunk.decode("utf-8", errors="replace")
            except OSError:
                pass

    def send(self, text):
        time.sleep(0.04)
        os.write(self.master_fd, text.encode("utf-8"))

    def expect_exact(self, needle, timeout=None):
        deadline = time.monotonic() + (self.timeout if timeout is None else timeout)
        while True:
            idx = self.buf.find(needle)
            if idx >= 0:
                self.before = self.buf[:idx]
                self.after = needle
                self.buf = self.buf[idx + len(needle):]
                return 0
            rem = deadline - time.monotonic()
            if rem <= 0:
                raise TimeoutError(f"Timed out waiting for {needle!r}; tail={self.buf[-600:]!r}")
            self._pump(min(0.05, rem))

    def expect(self, pattern, timeout=None):
        rx = re.compile(pattern)
        deadline = time.monotonic() + (self.timeout if timeout is None else timeout)
        while True:
            m = rx.search(self.buf)
            if m:
                self.before = self.buf[:m.start()]
                self.after = m.group(0)
                self.buf = self.buf[m.end():]
                return 0
            rem = deadline - time.monotonic()
            if rem <= 0:
                raise TimeoutError(f"Timed out waiting for /{pattern}/; tail={self.buf[-600:]!r}")
            self._pump(min(0.05, rem))

    def close(self, force=True):
        try:
            os.close(self.master_fd)
        except OSError:
            pass
        if self.proc.poll() is None:
            try:
                os.killpg(os.getpgid(self.proc.pid), signal.SIGTERM)
            except OSError:
                self.proc.terminate()
            try:
                self.proc.wait(timeout=2)
            except subprocess.TimeoutExpired:
                if force:
                    try:
                        os.killpg(os.getpgid(self.proc.pid), signal.SIGKILL)
                    except OSError:
                        self.proc.kill()
                    self.proc.wait(timeout=2)


url = sys.argv[1]
tui = Path(__file__).resolve().parents[1] / "tui" / "teharness-tui.mjs"
child = StdlibPty(
    ["node", str(tui), "--url", url],
    dimensions=(42, 150),
    timeout=8.0,
    env={**os.environ, "TERM": "xterm-256color"},
)
try:
    child.expect_exact("Viewer")          # the rail lists every workspace
    child.send("\x1bn")                    # Alt+N: new lead
    child.expect_exact("SPAWN DIRECT LEAD")
    child.expect_exact("Workspace:")
    child.expect_exact("◇ Personal")      # opens on the default workspace
    child.expect_exact("Name:")
    has_account = "Account:" in (child.before or "")
    for _ in range(6 if has_account else 5):  # Name -> [Account ->] Effort -> Model -> Vendor -> Computer -> Workspace
        child.send(UP)
    child.send(RIGHT)
    child.expect_exact("◇ Work")
    child.expect(r"Computer:[^\r\n]*Connected Laptop")
    assert "Build Box" not in child.after
    assert "Fleet workers" not in (child.before or "") and "Fleet workers" not in (child.after or ""), \
        f"Unexpected 'Fleet workers' label in spawn picker: {child.before!r} {child.after!r}"
    child.expect_exact("Viewer Tablet (Viewer only)")
    child.send(RIGHT)
    child.expect_exact("◇ Remote")
    child.expect_exact("● Automatic")
    child.send(RIGHT)
    child.expect_exact("◇ Viewer")
    child.expect_exact("No direct lead host")
    child.send("\r")                       # refused in place; the form stays open
    child.expect_exact("No computer in this workspace can run a new lead")
    child.send(LEFT)
    child.expect_exact("◇ Remote")
    child.send(LEFT)
    child.expect_exact("◇ Work")
    child.expect_exact("● Automatic")
    child.send(DOWN)                       # Computer
    child.send(RIGHT)
    child.expect_exact("● This computer")
    child.send(RIGHT)
    child.expect_exact("● Connected Laptop")
    for _ in range(4):                     # Vendor -> Model -> Effort -> Name
        child.send(DOWN)
    child.send("\x15Picker lead")
    child.expect_exact("Picker lead")
    child.send("\r")
    child.expect_exact('Spawned "Picker lead"')
finally:
    child.close(force=True)

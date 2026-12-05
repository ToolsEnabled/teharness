#!/usr/bin/env python3
"""Measure the actual TUI in a 150x44 Unix PTY without providing input."""
import errno
import fcntl
import json
import os
import pty
import select
import signal
import struct
import subprocess
import sys
import termios
import time


def read_window(fd, seconds):
    output = bytearray()
    deadline = time.monotonic() + seconds
    while (remaining := deadline - time.monotonic()) > 0:
        ready, _, _ = select.select([fd], [], [], remaining)
        if not ready:
            break
        try:
            chunk = os.read(fd, 65536)
        except OSError as error:
            if error.errno != errno.EIO:
                raise
            chunk = b""
        if not chunk:
            raise RuntimeError("TUI exited before its idle measurement finished")
        output.extend(chunk)
    return output


def stop_probe(signum, _frame):
    raise SystemExit(128 + signum)


def main():
    signal.signal(signal.SIGTERM, stop_probe)
    node, script, url = sys.argv[1:]
    try:
        master, slave = pty.openpty()
    except OSError as error:
        if (error.errno in {errno.ENOENT, errno.ENODEV, errno.ENXIO, errno.ENOSYS, errno.EACCES, errno.EPERM}
                or error.args == ("out of pty devices",)):
            print(json.dumps({"unavailable": "Unix PTY could not be opened"}))
            return
        raise
    child = None
    try:
        fcntl.ioctl(slave, termios.TIOCSWINSZ, struct.pack("HHHH", 44, 150, 0, 0))
        child = subprocess.Popen(
            [node, script, "--url", url], stdin=slave, stdout=slave, stderr=slave,
            env={**os.environ, "TERM": "xterm-256color", "COLORTERM": "truecolor"},
        )
        os.close(slave)
        slave = None
        startup = read_window(master, 2)
        idle = read_window(master, 6)
        if b"\x1b[?2026h" not in startup:
            raise RuntimeError("TUI did not render in the PTY")
        sync_frames = idle.count(b"\x1b[?2026h")
        home_frames = idle.count(b"\x1b[H") + idle.count(b"\x1b[1;1H")
        print(json.dumps({
            "startupBytes": len(startup),
            "bytesPerSecond": len(idle) / 6,
            "framesPerSecond": max(sync_frames, home_frames) / 6,
        }))
    finally:
        if slave is not None:
            os.close(slave)
        if child is not None and child.poll() is None:
            child.terminate()
            try:
                child.wait(timeout=2)
            except subprocess.TimeoutExpired:
                child.kill()
                child.wait()
        os.close(master)


if __name__ == "__main__":
    main()

#!/usr/bin/env python3
"""Minimal POSIX PTY host for embedding an interactive TUI inside a TEHarness tab pane.

Usage:
  python3 -I -B pty-host.py <cols> <rows> -- <exe> [args...]

File descriptors:
  fd 0 (stdin)  : raw input bytes forwarded to the PTY master
  fd 1 (stdout) : raw output bytes read from the PTY master
  fd 2 (stderr) : bridge errors only (never mixed with PTY output)
  fd 3 (ctrl)   : optional newline-delimited control commands from parent:
                    R <cols> <rows>  -> TIOCSWINSZ + SIGWINCH to child process group
                    Q                -> terminate child process group and exit
                  EOF on fd 3 terminates the child process group cleanly (no orphans).
"""
import errno
try:
    import fcntl
except ImportError:
    fcntl = None
import os
try:
    import pty
except ImportError:
    pty = None
import select
import signal
import struct
import sys
try:
    import termios
except ImportError:
    termios = None
import time


def _has_fd(fd: int) -> bool:
    try:
        os.fstat(fd)
        return True
    except OSError:
        return False


def _set_winsize(fd: int, cols: int, rows: int) -> None:
    cols = max(12, min(1000, int(cols)))
    rows = max(4, min(500, int(rows)))
    if fcntl is None or termios is None:
        return
    try:
        fcntl.ioctl(fd, termios.TIOCSWINSZ, struct.pack("HHHH", rows, cols, 0, 0))
    except OSError:
        pass


def _write_all(fd: int, data: bytes) -> bool:
    view = memoryview(data)
    written = 0
    total = len(view)
    while written < total:
        try:
            n = os.write(fd, view[written:])
            if n <= 0:
                return False
            written += n
        except BlockingIOError:
            _, w, _ = select.select([], [fd], [], 0.2)
            if not w:
                continue
        except InterruptedError:
            continue
        except OSError:
            return False
    return True


def _terminate_group(pid: int) -> None:
    try:
        os.killpg(pid, signal.SIGTERM)
    except OSError:
        try:
            os.kill(pid, signal.SIGTERM)
        except OSError:
            return
    deadline = time.monotonic() + 0.5
    while time.monotonic() < deadline:
        try:
            wpid, _ = os.waitpid(pid, os.WNOHANG)
            if wpid == pid:
                return
        except ChildProcessError:
            return
        time.sleep(0.02)
    try:
        os.killpg(pid, signal.SIGKILL)
    except OSError:
        try:
            os.kill(pid, signal.SIGKILL)
        except OSError:
            pass
    try:
        os.waitpid(pid, 0)
    except ChildProcessError:
        pass


def main(argv: list[str]) -> int:
    if fcntl is None or pty is None or termios is None:
        sys.stderr.write("pty-host requires a POSIX platform\n")
        return 1
    if len(argv) < 5 or argv[3] != "--":
        sys.stderr.write("usage: pty-host.py <cols> <rows> -- <exe> [args...]\n")
        return 2
    try:
        cols = max(12, int(argv[1]))
        rows = max(4, int(argv[2]))
    except ValueError:
        sys.stderr.write("invalid cols/rows\n")
        return 2
    cmd = argv[4:]
    if not cmd:
        sys.stderr.write("missing command\n")
        return 2

    ctrl_fd = 3 if _has_fd(3) else None
    master_fd, slave_fd = pty.openpty()
    _set_winsize(slave_fd, cols, rows)

    pid = os.fork()
    if pid == 0:
        try:
            os.setsid()
            try:
                fcntl.ioctl(slave_fd, termios.TIOCSCTTY, 0)
            except OSError:
                pass
            _set_winsize(slave_fd, cols, rows)
            os.dup2(slave_fd, 0)
            os.dup2(slave_fd, 1)
            os.dup2(slave_fd, 2)
            if slave_fd > 2:
                os.close(slave_fd)
            if master_fd > 2:
                os.close(master_fd)
            if ctrl_fd is not None and ctrl_fd > 2:
                try:
                    os.close(ctrl_fd)
                except OSError:
                    pass
            os.environ.setdefault("TERM", "xterm-256color")
            os.environ.setdefault("COLORTERM", "truecolor")
            os.execvp(cmd[0], cmd)
        except BaseException as exc:
            try:
                os.write(2, f"pty-host exec failed: {exc}\n".encode("utf-8", "replace"))
            except OSError:
                pass
            os._exit(127)

    os.close(slave_fd)
    _set_winsize(master_fd, cols, rows)

    stop_requested = False

    def _on_signal(_signum, _frame):
        nonlocal stop_requested
        stop_requested = True

    signal.signal(signal.SIGTERM, _on_signal)
    signal.signal(signal.SIGINT, _on_signal)
    signal.signal(signal.SIGHUP, _on_signal)
    signal.signal(signal.SIGPIPE, signal.SIG_IGN)

    for fd in (master_fd, 0, *([ctrl_fd] if ctrl_fd is not None else [])):
        try:
            os.set_blocking(fd, False)
        except OSError:
            pass

    stdin_open = True
    ctrl_open = ctrl_fd is not None
    to_pty = bytearray()
    ctrl_buf = b""
    child_status = None

    try:
        while not stop_requested:
            rlist = [master_fd]
            if stdin_open:
                rlist.append(0)
            if ctrl_open and ctrl_fd is not None:
                rlist.append(ctrl_fd)
            wlist = [master_fd] if to_pty else []
            try:
                readable, writable, _ = select.select(rlist, wlist, [], 0.1)
            except InterruptedError:
                continue
            except OSError:
                break

            if master_fd in writable and to_pty:
                try:
                    n = os.write(master_fd, to_pty)
                    if n > 0:
                        del to_pty[:n]
                except BlockingIOError:
                    pass
                except OSError:
                    break

            if master_fd in readable:
                try:
                    chunk = os.read(master_fd, 16384)
                except BlockingIOError:
                    chunk = None
                except OSError as exc:
                    if exc.errno == errno.EIO:
                        break
                    break
                if chunk == b"":
                    break
                if chunk:
                    if not _write_all(1, chunk):
                        stop_requested = True
                        break

            if 0 in readable:
                try:
                    data = os.read(0, 4096)
                except BlockingIOError:
                    data = None
                except OSError:
                    data = b""
                if data == b"":
                    stdin_open = False
                    if ctrl_fd is None:
                        stop_requested = True
                        break
                elif data:
                    to_pty.extend(data)

            if ctrl_fd is not None and ctrl_fd in readable:
                try:
                    cdata = os.read(ctrl_fd, 4096)
                except BlockingIOError:
                    cdata = None
                except OSError:
                    cdata = b""
                if cdata == b"":
                    ctrl_open = False
                    stop_requested = True
                    break
                elif cdata:
                    ctrl_buf += cdata
                    while b"\n" in ctrl_buf:
                        line, ctrl_buf = ctrl_buf.split(b"\n", 1)
                        parts = line.decode("ascii", "ignore").strip().split()
                        if not parts:
                            continue
                        if parts[0] == "R" and len(parts) == 3:
                            try:
                                new_c = int(parts[1])
                                new_r = int(parts[2])
                                _set_winsize(master_fd, new_c, new_r)
                                try:
                                    os.killpg(pid, signal.SIGWINCH)
                                except OSError:
                                    pass
                            except ValueError:
                                pass
                        elif parts[0] == "Q":
                            stop_requested = True
                            break

            try:
                wpid, status = os.waitpid(pid, os.WNOHANG)
                if wpid == pid:
                    child_status = status
                    # Drain any remaining bytes buffered in the PTY master before exiting.
                    while True:
                        try:
                            r2, _, _ = select.select([master_fd], [], [], 0.02)
                            if not r2:
                                break
                            tail = os.read(master_fd, 16384)
                            if not tail:
                                break
                            _write_all(1, tail)
                        except OSError:
                            break
                    break
            except ChildProcessError:
                break
    finally:
        try:
            os.close(master_fd)
        except OSError:
            pass
        if child_status is None:
            if stop_requested:
                _terminate_group(pid)
            else:
                try:
                    _, child_status = os.waitpid(pid, 0)
                except ChildProcessError:
                    pass

    if child_status is None:
        return 0
    if os.WIFEXITED(child_status):
        return os.WEXITSTATUS(child_status)
    if os.WIFSIGNALED(child_status):
        return 128 + os.WTERMSIG(child_status)
    return 1


if __name__ == "__main__":
    raise SystemExit(main(sys.argv))

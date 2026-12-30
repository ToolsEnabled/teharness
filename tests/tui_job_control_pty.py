"""Run the terminal inside an interactive shell with real POSIX job control."""
import fcntl
import os
import pty
import select
import shlex
import signal
import struct
import termios
import time


def check_job_control(node, tui, env, url):
    cli = os.path.join(os.path.dirname(tui), "..", "bin", "teharness.mjs")
    for command in ([node, tui, "--url", url], [node, cli, "tui", "--url", url]):
        pid, master = pty.fork()
        if pid == 0:
            os.execve("/bin/sh", ["sh", "-im"], dict(env, PS1="job-shell> ", ENV="", LC_ALL="C"))
        output = bytearray()
        job = None

        def expect(test, label):
            deadline = time.monotonic() + 10
            while not test():
                if time.monotonic() > deadline:
                    raise AssertionError(label)
                if select.select([master], [], [], 0.04)[0]:
                    chunk = os.read(master, 65536)
                    if not chunk:
                        raise AssertionError(f"Shell exited while waiting for {label}")
                    output.extend(chunk)

        def read_until(token):
            expect(lambda: token in output, repr(token))
            output.clear()

        def write(data):
            os.write(master, data)

        try:
            read_until(b"job-shell> ")
            shell_mode = termios.tcgetattr(master)
            write(shlex.join(command).encode() + b"\n")
            expect(lambda: b"\x1b[?1049h" in output and b"Leads" in output and
                   not termios.tcgetattr(master)[3] & termios.ICANON, "terminal input ready")
            output.clear()
            job = os.tcgetpgrp(master)
            assert job > 0 and job != pid
            write(b"sticky draft")
            read_until(b"sticky draft")
            write(b"\x1a")
            expect(lambda: b"\x1b[?1049l" in output and b"job-shell> " in output, "Ctrl-Z must restore the shell")
            assert os.tcgetpgrp(master) == pid and termios.tcgetattr(master) == shell_mode
            output.clear()
            write(b"bg\n")
            read_until(b"job-shell> ")
            # Query until the shell has observed the background job's terminal-read stop.
            for _ in range(30):
                write(b"jobs\n")
                expect(lambda: b"job-shell> " in output, "shell jobs status")
                stopped = b"Stopped" in output or b"Suspended" in output
                assert b"\x1b[?1049h" not in output and termios.tcgetattr(master) == shell_mode
                output.clear()
                if stopped:
                    break
                time.sleep(0.05)
            assert stopped, "bg must leave the shell in control"
            fcntl.ioctl(master, termios.TIOCSWINSZ, struct.pack("HHHH", 25, 83, 0, 0))
            write(b"fg\n")
            expect(lambda: b"\x1b[?1049h" in output and b"sticky draft" in output, "fg must redraw the draft")
            assert os.tcgetpgrp(master) == job and not termios.tcgetattr(master)[3] & termios.ICANON
            write(b" resumed")
            read_until(b"sticky draft resumed")
            write(b"\x1b[27;5u")
            expect(lambda: b"\x1b[?1049l" in output and b"job-shell> " in output, "exit must return to the shell")
            assert os.tcgetpgrp(master) == pid and termios.tcgetattr(master) == shell_mode
        finally:
            # Both groups are children of the private controlling shell created by forkpty.
            if job:
                try:
                    if os.getsid(job) == pid:
                        os.killpg(job, signal.SIGKILL)
                except ProcessLookupError:
                    pass
            os.kill(pid, signal.SIGKILL)
            os.close(master)
            os.waitpid(pid, 0)

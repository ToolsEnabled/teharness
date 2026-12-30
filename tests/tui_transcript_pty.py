"""Exercise both transcript panes on a real PTY with a paged preview conversation."""
import codecs
import fcntl
import os
import pty
import re
import select
import signal
import struct
import subprocess
import termios
import time


def check_transcript_scroll(node, tui, env, url, get, post):
    state = post("/api/settings", {"resetDemo": True, "execMode": "preview"})["state"]
    main, side = [lead["id"] for lead in state["leads"][:2]]
    post("/api/settings", {"activeLeadId": main, "sideLeadIds": [side], "autoManageLeads": False})
    path = f"/api/leads/{side}/message"
    stop_path = f"/api/leads/{side}/interrupt"
    # Each accepted turn must enter history before we admit the next one.
    # A burst of requests now exercises the FIFO and leaves most prompts queued.
    for i in range(25):
        admitted = post(path, {"text": f"SideItem{i:02}", "allowAutoRoute": False})
        assert admitted.get("assistantMsg", {}).get("id"), admitted
        finished = post(stop_path, {"reason": "Transcript fixture"})
        assert finished["lead"]["status"] == "ready"
    assert next(lead for lead in get("/api/state")["leads"] if lead["id"] == side)["messagesOmitted"] > 0

    master, slave = pty.openpty()
    fcntl.ioctl(slave, termios.TIOCSWINSZ, struct.pack("HHHH", 40, 150, 0, 0))
    proc = subprocess.Popen([node, tui, "--url", url], stdin=slave, stdout=slave, stderr=slave,
                            env=env, start_new_session=True)
    rows = {}
    pending = ""
    decoder = codecs.getincrementaldecoder("utf-8")()
    row_pattern = re.compile(r"\x1b\[(\d+);1H(.*?)\x1b\[0m(?:\x1b\[K)?(?=\x1b\[\d+;1H|\x1b\]|\x1b\[\?)", re.S)
    style = re.compile(r"\x1b\[[0-9;?]*[a-zA-Z]")

    def read_screen(matches, action=None):
        nonlocal pending
        deadline = time.monotonic() + 25
        next_action = 0
        while time.monotonic() < deadline:
            if action and time.monotonic() >= next_action:
                os.write(master, action)
                next_action = time.monotonic() + 0.1
            if select.select([master], [], [], 0.1)[0]:
                pending += decoder.decode(os.read(master, 65536))
                end = 0
                for row in row_pattern.finditer(pending):
                    rows[int(row[1])] = style.sub("", row[2])
                    end = row.end()
                pending = pending[end:]
            if matches():
                return
        raise AssertionError("Expected transcript content was absent:\n" + "\n".join(rows.values()))

    def visible(text):
        return any(text in row for row in rows.values())

    try:
        read_screen(lambda: visible("SIDE CHAT"))
        os.write(master, b"\x1bw")
        read_screen(lambda: visible("TARGETED"))
        read_screen(lambda: visible("SideItem00"), b"\x1b[5~" * 6)
        assert not visible("New output"), "Paging older messages was reported as a live arrival"
        anchored = next(i for i, row in rows.items() if "SideItem00" in row)
        post(path, {"text": "SideLiveArrival", "allowAutoRoute": False})
        read_screen(lambda: visible("New output"))
        assert "SideItem00" in rows[anchored], "Live output moved the paused side transcript"
        os.write(master, b"\x1b[F")
        read_screen(lambda: visible("SideLiveArrival") and not visible("New output"))
        os.write(master, b"\x1b[27;5u")
        # Drain until exit even on a slow PTY.
        read_screen(lambda: proc.poll() is not None)
        assert proc.returncode == 0
    finally:
        if proc.poll() is None:
            proc.kill()
        proc.wait()
        os.close(master)
        os.close(slave)
        post(stop_path, {"reason": "Transcript fixture finished"})
        post("/api/settings", {"resetDemo": True, "execMode": "preview"})

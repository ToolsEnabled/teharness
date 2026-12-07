"""Drive the native editor against the disposable server started by test_workspace_ui."""
import json
import os
from pathlib import Path
import sys
import time
from urllib.request import urlopen

import pexpect

url = sys.argv[1]
tui = Path(__file__).resolve().parents[1] / "tui" / "teharness-tui.mjs"
child = pexpect.spawn("node", [str(tui), "--url", url], encoding="utf-8",
                      dimensions=(42, 150), timeout=6, env={**os.environ, "TERM": "xterm-256color"})
try:
    child.expect_exact("Renamed")
    child.send("/workspace\r")
    child.expect_exact("open/edit")
    with urlopen(url + "/api/state", timeout=2) as response:
        rows = json.load(response)["workspaces"]
    index = next(i for i, w in enumerate(rows) if w["id"] == "scope-t")
    for _ in range(index):
        child.send("\x1b[B")
    child.send("\r")
    child.expect_exact("Connected Laptop")
    child.send("\x15Terminal scope")
    child.send("\t\t\t")  # optional folder, then local computer
    child.send("w")       # retain local access
    child.send("\t w")   # attach paired computer, then turn its workers off
    child.send("p\t\t\t")
    child.expect_exact("TEVault: Shared user vault")
    child.send("\x1b[C")
    child.expect_exact("TEVault: Workspace-only vault")
    child.send("\r")
    deadline = time.monotonic() + 5
    while time.monotonic() < deadline:
        with urlopen(url + "/api/state", timeout=2) as response:
            state = json.load(response)
        ws = next((w for w in state["workspaces"] if w["name"] == "Terminal scope"), None)
        if ws:
            break
        time.sleep(0.1)
    assert ws, "Terminal workspace was not saved"
    assert ws["path"] == "" and ws["computerId"] == "pair-test", ws
    assert ws["isolatedVault"] is True and ws["knowledgeMode"] == "isolated", ws
    assert ws["computers"] == [
        {"computerId": "local", "allowWorkers": False},
        {"computerId": "pair-test", "allowWorkers": False},
    ], ws
finally:
    child.close(force=True)

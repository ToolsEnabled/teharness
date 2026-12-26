"""Local MCP transport regressions. Each process and file belongs to the current fixture."""
import os
from pathlib import Path
import sys
import tempfile
import time
import unittest
from unittest.mock import patch

import tesolo_mcp as mcp


PEER = r"""
import json, os, signal, sys, time
from pathlib import Path
mode = sys.argv[1]
def send(reply):
    body = json.dumps(reply).encode()
    if mode in ("lf", "crlf"):
        sep = b"\n" if mode == "lf" else b"\r\n"
        headers = b"Content-Length: %d" % len(body) + sep + b"Content-Type: application/json" + sep + sep
        sys.stdout.buffer.write(headers + body)
    else:
        sys.stdout.buffer.write(body+b"\n")
    sys.stdout.buffer.flush()
if mode in ("worker", "inherited"):
    if not os.fork():
        signal.signal(signal.SIGTERM, signal.SIG_IGN)
        Path("worker").write_text(str(os.getpid()))
        time.sleep(4)
        os._exit(0)
    while not Path("worker").exists() or not Path("worker").read_text():
        time.sleep(.005)
    if mode == "inherited":
        raise SystemExit(1)
for line in sys.stdin:
    q = json.loads(line)
    if "id" not in q:continue
    method = q["method"]
    result = {}
    if method == "tools/list":
        result = dict(tools=[dict(name="echo",inputSchema={"type":"object"})])
        if mode == "nonfinite":
            result["tools"][0]["inputSchema"]["default"] = float("nan")
        if mode == "oversize":
            result["tools"][0]["description"] = "a"*1500
    if method == "tools/call":
        with Path("calls").open("a") as log:
            print(os.getpid(), file=log)
        if mode == "fail-once" and len(Path("calls").read_text().splitlines())==1:
            raise SystemExit(1)
        result = dict(content=[{"type":"text","text":"ready"}])
    reply = dict(jsonrpc="2.0", id=q["id"], result=result)
    if mode == "conflict" and method == "tools/call":
        reply["error"] = {"message":"secret-fixture"}
    send(reply)
"""


class ClientTests(unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.root = Path(temp.name)
        self.peer = self.root/"peer.py"
        self.peer.write_text(PEER)

    def client(self, mode):
        spec = dict(command=sys.executable,args=["-ISB",str(self.peer),mode],startup=1,timeout=1)
        client = mcp.Client("fixture",spec,self.root)
        self.addCleanup(client.close)
        return client

    def test_header_framing_accepts_lf_and_crlf(self):
        for mode in ("lf","crlf"):
            with self.subTest(mode=mode):
                client = self.client(mode)
                self.assertIn("echo",client.list())
                self.assertEqual(client.call("echo",{})["content"][0]["text"],"ready")
                client.close()

    def test_reconnect_does_not_replay_unknown_outcomes(self):
        client = self.client("fail-once")
        with self.assertRaisesRegex(mcp.Unavailable,"Verify"):
            client.call("echo",{})
        self.assertIsNone(client.child)
        self.assertEqual(len((self.root/"calls").read_text().splitlines()),1)
        self.assertEqual(client.call("echo",{})["content"][0]["text"],"ready")
        calls = (self.root/"calls").read_text().splitlines()
        self.assertEqual(len(calls),2)
        self.assertNotEqual(*calls)

    def test_invalid_server_frames_fail_only_their_connector(self):
        with patch.object(mcp,"MAX_FRAME",1024):
            for mode in ("oversize","nonfinite","conflict"):
                with self.subTest(mode=mode):
                    client = self.client(mode)
                    with self.assertRaises(mcp.Unavailable) as exc:
                        client.call("echo",{})
                    self.assertNotIn("secret-fixture",str(exc.exception))
                    self.assertIsNone(client.child)
        self.assertIn("echo",self.client("normal").list())

    def assert_stopped(self):
        pid=int((self.root/"worker").read_text())
        end=time.monotonic()+.4
        while time.monotonic()<end:
            try:state=Path(f"/proc/{pid}/stat").read_text().split()[2]
            except FileNotFoundError:return
            if state in ("X","Z"):return
            time.sleep(.01)
        self.fail("The connector's private worker survived shutdown")

    @unittest.skipUnless(sys.platform.startswith("linux") and hasattr(os,"waitid"),"Linux process status")
    def test_connector_cleanup_includes_workers_after_leader_exits(self):
        client = self.client("worker")
        self.assertIn("echo",client.list())
        client.close()
        self.assert_stopped()
        with self.assertRaises(mcp.Unavailable):
            client.list()

    @unittest.skipUnless(sys.platform.startswith("linux") and hasattr(os,"waitid"),"Linux process status")
    def test_inherited_pipe_does_not_delay_failure_until_timeout(self):
        client = self.client("inherited")
        with self.assertRaisesRegex(mcp.Unavailable,"could not connect"):
            client.list()
        self.assert_stopped()


if __name__ == "__main__":
    unittest.main()

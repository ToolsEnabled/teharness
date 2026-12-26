"""Hermetic simulator vendor — no real GPUs, instant provisioning.

Used by the test suite and for local development so the full business layer can
be exercised without burning compute credits or touching real Colab sessions.
"""

import itertools
import json
import threading
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

from .readiness import verify_chat
import time
import uuid


class SimEndpoint(BaseHTTPRequestHandler):
    def reply(self, status, data):
        body = json.dumps(data).encode()
        self.send_response(status)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def do_GET(self):
        if self.path == "/v1/models":
            return self.reply(200, {"object": "list", "data": [{"id": "tegpu-simulator", "object": "model"}]})
        self.reply(404, {"error": "Unknown route"})

    def do_POST(self):
        if self.path != "/v1/chat/completions":
            return self.reply(404, {"error": "Unknown route"})
        try:
            size = int(self.headers.get("Content-Length", "0"))
            if not 0 < size <= 65536:
                raise ValueError()
            req = json.loads(self.rfile.read(size))
            if req["model"] != "tegpu-simulator" or not req["messages"]:
                raise ValueError()
        except (ValueError, KeyError, TypeError):
            return self.reply(400, {"error": "Expected a simulator model and messages"})
        self.reply(200, {"object": "chat.completion", "model": "tegpu-simulator",
                         "choices": [{"index": 0, "message": {"role": "assistant", "content": "Simulated reply."},
                                      "finish_reason": "stop"}]})

    def log_message(self, fmt, *args):
        pass


class SimVendor:
    name = "sim"

    def __init__(self, cfg: dict):
        self.cfg = cfg
        self._sessions: dict[int, dict] = {}
        self._servers = {}
        self._counter = itertools.count(1)

    # -- catalog/pricing -------------------------------------------------
    def status(self) -> dict:
        return {
            "ok": True,
            "vendor": "sim",
            "sessions": list(self._sessions.values()),
        }

    def pricing(self, refresh: bool = False) -> dict:
        # Static estimates mirroring observed Colab rates; clearly marked as
        # simulated so nothing downstream mistakes them for live quotes.
        est = {
            "t4": 0.22,
            "l4": 0.27,
            "a100-40": 0.96,
            "a100": 1.31,
            "g4": 1.23,
            "h100": 2.94,
        }
        return {
            "ok": True,
            "simulated": True,
            "targets": {
                tid: {
                    "rate_cu_hr": round(usd / 0.0999, 2),
                    "usd_per_hr": usd,
                    "source": "simulated_estimate",
                    "eligible": True,
                }
                for tid, usd in est.items()
            },
        }

    # -- lifecycle ---------------------------------------------------------
    def provision(self, gpu: dict, slot_pref: str = "auto") -> dict:
        time.sleep(0.2)  # simulate allocation latency
        n = next(self._counter)
        server = ThreadingHTTPServer(("127.0.0.1", 0), SimEndpoint)
        port = server.server_port
        self._servers[n] = server
        threading.Thread(target=server.serve_forever, daemon=True).start()
        ref = {
            "slot": n,
            "session_name": f"sim-tegpu-{n}",
            "allocation_id": uuid.uuid4().hex[:12],
            "profile": "sim",
            "account": "sim",
            "target": gpu.get("vendor_target"),
            "endpoint_url": f"http://127.0.0.1:{port}/v1",
            "quant": "simulated",
            "ctx": None,
        }
        self._sessions[n] = {**ref, "active": True, "healthy": True}
        return ref

    def verify_ready(self, ref):
        return verify_chat(ref["endpoint_url"])

    def instance_status(self, ref: dict) -> dict:
        s = self._sessions.get(ref.get("slot"))
        if not s or s.get("allocation_id") != ref.get("allocation_id"):
            return {"active": False, "healthy": False}
        return {"active": bool(s["active"]), "healthy": bool(s["healthy"])}

    def terminate(self, ref: dict) -> dict:
        slot = ref.get("slot")
        if self.instance_status(ref)["active"]:
            server = self._servers.pop(slot)
            server.shutdown()
            server.server_close()
            self._sessions.pop(slot, None)
        return {"ok": True, "slot": slot, "active_after": False}

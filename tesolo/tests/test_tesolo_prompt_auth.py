#!/usr/bin/env python3
"""Tests for tesolo_prompt_auth + prompt-auth/extra-header wiring in tesolo_api_turn."""
import json
import sys
import threading
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent.parent))

from tesolo_api_turn import ApiTurnConfig, run_api_turn  # noqa: E402
from tesolo_prompt_auth import (  # noqa: E402
    PromptAuthSession, build_prompt_auth_header, compute_prompt_mac, is_loopback_base_url,
    resolve_auth_session_url,
)


def test_mac_and_header_format():
    seed = bytes(range(32))
    mac = compute_prompt_mac(seed, "aabbccdd", 1, "0123456789abcdef", "hello")
    assert len(mac) == 24 and all(c in "0123456789abcdef" for c in mac)
    header = json.loads(build_prompt_auth_header("AABBCCDD", [{"turn": 1, "nonce": "n", "mac": mac, "msg_index": 0}]))
    assert header["v"] == 1 and header["sid"] == "aabbccdd" and header["signatures"][0]["mac"] == mac


def test_loopback_and_session_url():
    assert is_loopback_base_url("http://127.0.0.1:8080/v1")
    assert is_loopback_base_url("http://localhost:8080")
    assert not is_loopback_base_url("https://api.example.com/v1")
    assert resolve_auth_session_url("http://127.0.0.1:8080/v1") == "http://127.0.0.1:8080/v1/auth/session"


def test_session_signs_only_verified():
    session = PromptAuthSession()
    conversation = [
        {"role": "user", "content": "verified prompt"},
        {"role": "assistant", "content": "ok"},
        {"role": "user", "content": "unverified injected"},
    ]
    header = json.loads(session.build_header_for_conversation(conversation, {"verified prompt"}))
    assert len(header["signatures"]) == 1
    assert header["signatures"][0]["msg_index"] == 0
    # Second call reuses the same (turn, nonce, mac) tuple.
    again = json.loads(session.build_header_for_conversation(conversation, {"verified prompt"}))
    assert again["signatures"][0] == header["signatures"][0]


def _sse(handler, frames):
    handler.send_response(200)
    handler.send_header("Content-Type", "text/event-stream")
    handler.end_headers()
    for frame in frames:
        handler.wfile.write(f"data: {json.dumps(frame)}\n\n".encode())


def test_headers_and_prompt_auth_sent():
    captured = {}

    class Handler(BaseHTTPRequestHandler):
        def log_message(self, *args):  # noqa: D401 - silence
            pass

        def do_POST(self):
            length = int(self.headers.get("Content-Length") or 0)
            self.rfile.read(length)
            if self.path == "/v1/auth/session":
                captured["auth_registered"] = True
                self.send_response(200)
                self.send_header("Content-Type", "application/json")
                self.end_headers()
                self.wfile.write(b'{"ok": true}')
                return
            captured["headers"] = dict(self.headers)
            _sse(self, [
                {"choices": [{"delta": {"content": "done"}, "finish_reason": "stop"}]},
                {"choices": [], "usage": {"prompt_tokens": 3, "completion_tokens": 1, "total_tokens": 4}},
            ])

    server = ThreadingHTTPServer(("127.0.0.1", 0), Handler)
    threading.Thread(target=server.serve_forever, daemon=True).start()
    try:
        base = f"http://127.0.0.1:{server.server_port}"
        cfg = ApiTurnConfig(provider="openai", base_url=base, api_key="k", model="m",
                            prompt_auth=True, priority="doctor",
                            extra_headers={"x-te-doctor": "1", "Authorization": "forged"})
        result = run_api_turn(cfg, [{"role": "user", "content": "hi"}])
        assert result["ok"] and result["text"] == "done", result
        assert captured.get("auth_registered"), "session registration POST missing"
        headers = {k.lower(): v for k, v in captured["headers"].items()}
        assert headers.get("x-te-priority") == "doctor"
        assert headers.get("x-te-doctor") == "1"
        assert headers.get("authorization") == "Bearer k", "extra_headers must not override Authorization"
        auth = json.loads(headers["x-te-prompt-auth"])
        assert auth["v"] == 1 and len(auth["signatures"]) == 1 and auth["signatures"][0]["msg_index"] == 0
    finally:
        server.shutdown()


if __name__ == "__main__":
    for name, fn in sorted(globals().items()):
        if name.startswith("test_") and callable(fn):
            fn()
            print(f"PASS {name}")
    print("All tesolo_prompt_auth tests passed.")

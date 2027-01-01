#!/usr/bin/env python3
"""Unit tests for tesolo_api_turn (OpenAI + Anthropic API turn loop)."""
import json
import sys
import threading
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent.parent))

from tesolo_api_turn import (  # noqa: E402
    ApiTurnConfig, canonical_tool_signature, detect_sliding_window_loop,
    detect_tool_cycle, run_api_turn, to_anthropic_messages,
)


def _sse(handler, frames):
    handler.send_response(200)
    handler.send_header("Content-Type", "text/event-stream")
    handler.end_headers()
    for frame in frames:
        handler.wfile.write(("data: " + json.dumps(frame) + "\n\n").encode("utf-8"))
    handler.wfile.write(b"data: [DONE]\n\n")


def _make_server(scenario):
    """Serve `scenario` (list of frame-lists, one per request) on a loopback port."""

    class Handler(BaseHTTPRequestHandler):
        def log_message(self, *args):
            pass

        def do_POST(self):
            length = int(self.headers.get("Content-Length") or 0)
            if length:
                self.rfile.read(length)
            frames = scenario.pop(0) if scenario else []
            _sse(self, frames)

    server = ThreadingHTTPServer(("127.0.0.1", 0), Handler)
    thread = threading.Thread(target=server.serve_forever, daemon=True)
    thread.start()
    return server, server.server_address[1]


TOOLS = [{
    "type": "function",
    "function": {
        "name": "read_file",
        "description": "Read a file.",
        "parameters": {"type": "object", "properties": {"path": {"type": "string"}}, "required": ["path"]},
    },
}]


def _openai_tool_call_frame(name, args):
    return {"choices": [{"delta": {"tool_calls": [
        {"index": 0, "id": "call_1", "function": {"name": name, "arguments": json.dumps(args)}}]}}]}


def _openai_text_frame(text):
    return {"choices": [{"delta": {"content": text}, "finish_reason": "stop"}]}


def test_openai_tool_then_answer():
    scenario = [
        [_openai_tool_call_frame("read_file", {"path": "a.txt"}),
         {"choices": [{"delta": {}, "finish_reason": "tool_calls"}],
          "usage": {"prompt_tokens": 100, "completion_tokens": 10}}],
        [_openai_text_frame("Done."), {"usage": {"prompt_tokens": 150, "completion_tokens": 5}}],
    ]
    server, port = _make_server(scenario)
    try:
        seen = []

        def run_tool(name, args):
            seen.append((name, args))
            return "file-contents"

        cfg = ApiTurnConfig(provider="openai", base_url=f"http://127.0.0.1:{port}",
                            api_key="test", model="test-model", tools=TOOLS, run_tool=run_tool)
        result = run_api_turn(cfg, [{"role": "user", "content": "Read a.txt"}])
        assert result["ok"] is True, result
        assert result["text"] == "Done."
        assert result["steps"] == 2
        assert len(result["tool_calls"]) == 1
        assert result["tool_calls"][0] == {"id": "call_1", "name": "read_file"}
        assert seen == [("read_file", {"path": "a.txt"})]
        assert result["usage"]["inputTokens"] == 250
        assert result["usage"]["outputTokens"] == 15
        assert result["conversation"][-1]["content"] == "Done."
    finally:
        server.shutdown()


def test_anthropic_tool_then_answer():
    scenario = [
        [{"type": "message_start", "message": {"usage": {"input_tokens": 80, "cache_read_input_tokens": 20}}},
         {"type": "content_block_start", "index": 0, "content_block": {"type": "tool_use", "id": "toolu_1", "name": "read_file"}},
         {"type": "content_block_delta", "index": 0, "delta": {"type": "input_json_delta", "partial_json": '{"path": "b.txt"}'}},
         {"type": "message_delta", "usage": {"output_tokens": 12}},
         {"type": "message_stop", "stop_reason": "tool_use"}],
        [{"type": "message_start", "message": {"usage": {"input_tokens": 120}}},
         {"type": "content_block_delta", "index": 0, "delta": {"type": "text_delta", "text": "Read it."}},
         {"type": "message_delta", "usage": {"output_tokens": 4}},
         {"type": "message_stop", "stop_reason": "end_turn"}],
    ]
    server, port = _make_server(scenario)
    try:
        def run_tool(name, args):
            assert name == "read_file" and args == {"path": "b.txt"}
            return "b-contents"

        cfg = ApiTurnConfig(provider="anthropic", base_url=f"http://127.0.0.1:{port}",
                            api_key="test", model="claude-test", tools=TOOLS, run_tool=run_tool)
        result = run_api_turn(cfg, [{"role": "user", "content": "Read b.txt"}])
        assert result["ok"] is True, result
        assert result["text"] == "Read it."
        assert result["steps"] == 2
        assert result["usage"]["inputTokens"] == 200
        assert result["usage"]["cachedTokens"] == 20
        assert result["usage"]["outputTokens"] == 16
    finally:
        server.shutdown()


def test_duplicate_read_blocked():
    frames = [_openai_tool_call_frame("read_file", {"path": "x.txt"}),
              {"choices": [{"delta": {}, "finish_reason": "tool_calls"}]}]
    scenario = [frames, frames, frames, frames, [_openai_text_frame("Final.")]]
    server, port = _make_server(scenario)
    try:
        calls = []

        def run_tool(name, args):
            calls.append(name)
            return "same-contents"

        cfg = ApiTurnConfig(provider="openai", base_url=f"http://127.0.0.1:{port}",
                            api_key="test", model="m", tools=TOOLS, run_tool=run_tool)
        result = run_api_turn(cfg, [{"role": "user", "content": "Read x.txt"}])
        assert result["ok"] is True, result
        assert len(calls) == 3, calls
        blocked = [m for m in result["conversation"]
                   if "Duplicate read-only tool call blocked" in str(m.get("content"))
                   or "Duplicate tool loop blocked" in str(m.get("content"))]
        assert len(blocked) == 1, result["conversation"]
    finally:
        server.shutdown()


def test_loop_guard_blocks_cycle():
    frames = [_openai_tool_call_frame("read_file", {"path": "y.txt"}),
              {"choices": [{"delta": {}, "finish_reason": "tool_calls"}]}]
    scenario = [frames, frames, frames, frames, frames, frames, [_openai_text_frame("Stopped.")]]
    server, port = _make_server(scenario)
    try:
        cfg = ApiTurnConfig(provider="openai", base_url=f"http://127.0.0.1:{port}",
                            api_key="test", model="m", tools=TOOLS, run_tool=lambda n, a: "c")
        result = run_api_turn(cfg, [{"role": "user", "content": "Read y.txt"}])
        assert result["ok"] is True, result
        assert any("Duplicate tool loop blocked" in str(m.get("content")) for m in result["conversation"])
    finally:
        server.shutdown()


def test_max_steps_limit():
    frames = [_openai_tool_call_frame("read_file", {"path": "z.txt"}),
              {"choices": [{"delta": {}, "finish_reason": "tool_calls"}]}]
    scenario = [frames] * 10
    server, port = _make_server(scenario)
    try:
        cfg = ApiTurnConfig(provider="openai", base_url=f"http://127.0.0.1:{port}",
                            api_key="test", model="m", tools=TOOLS,
                            run_tool=lambda n, a: "c", max_steps=3)
        result = run_api_turn(cfg, [{"role": "user", "content": "Read z.txt"}])
        assert result["ok"] is False
        assert result.get("max_steps_reached") is True
        assert result["error"] == "max_steps_reached"
    finally:
        server.shutdown()


def test_signature_and_detectors():
    is_read, eff, sig = canonical_tool_signature("read_file", {"path": "a.txt"})
    assert is_read is True and eff == "read_file"
    assert canonical_tool_signature("tesolo_call_tool", {"name": "read_file", "arguments": {"path": "a.txt"}})[2] == sig
    assert detect_tool_cycle(["a", "b", "a", "b", "a", "b"]) is True
    assert detect_tool_cycle(["a", "b", "c"]) is False
    assert detect_sliding_window_loop(["x"] * 3) is True
    assert detect_sliding_window_loop(["x", "y", "z"]) is False


def test_anthropic_message_conversion():
    msgs = [
        {"role": "system", "content": "sys"},
        {"role": "user", "content": "hi"},
        {"role": "assistant", "content": "ok", "tool_calls": [
            {"id": "c1", "type": "function", "function": {"name": "read_file", "arguments": '{"path": "a"}'}}]},
        {"role": "tool", "tool_call_id": "c1", "name": "read_file", "content": "contents"},
    ]
    out = to_anthropic_messages(msgs)
    assert out[0] == {"role": "user", "content": "hi"}
    assert out[1]["role"] == "assistant" and out[1]["content"][1]["type"] == "tool_use"
    assert out[2]["role"] == "user" and out[2]["content"][0]["type"] == "tool_result"


if __name__ == "__main__":
    for name, fn in sorted(globals().items()):
        if name.startswith("test_") and callable(fn):
            fn()
            print(f"PASS {name}")
    print("All tesolo_api_turn tests passed.")

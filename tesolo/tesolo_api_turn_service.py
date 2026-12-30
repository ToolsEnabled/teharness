#!/usr/bin/env python3
"""Stdio JSON-RPC service for the Python API turn loop (tesolo_api_turn).

Protocol: newline-delimited JSON on stdin/stdout.
  Request:  {"id": <int>, "method": "run_turn", "params": {...}}
  Event:    {"event": <kind>, "value": <payload>}   (interleaved on stdout)
  Response: {"id": <int>, "result": <run_api_turn result>}
            {"id": <int>, "error": {"message": <str>}}

Params:
  provider, base_url, api_key, model, system_prompt, messages (list),
  mcp_spec ({"command", "args", "env", "timeout"}), cwd,
  context_window, max_steps, max_tokens, effort, tools_enabled (bool),
  max_empty_reply_retries.

Tools execute through tesolo_mcp.Client against the TESolo MCP server.
API keys never appear in logs or error messages.
"""
from __future__ import annotations

import json
import sys
import threading
import traceback
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))

from tesolo_api_turn import ApiTurnConfig, run_api_turn  # noqa: E402
from tesolo_mcp import Client, Unavailable  # noqa: E402


def _mcp_tool_to_function_schema(tool: dict) -> dict:
    """Convert an MCP tool definition to an OpenAI function schema."""
    return {
        "type": "function",
        "function": {
            "name": tool["name"],
            "description": tool.get("description", ""),
            "parameters": tool.get("inputSchema") or {"type": "object", "properties": {}},
        },
    }


def _mcp_result_to_text(result: dict) -> str:
    """Flatten an MCP tools/call result into tool output text."""
    if not isinstance(result, dict):
        return str(result)
    parts = []
    for item in result.get("content") or []:
        if isinstance(item, dict) and item.get("type") == "text" and isinstance(item.get("text"), str):
            parts.append(item["text"])
    text = "\n".join(parts)
    if result.get("isError"):
        return f"[Tool error] {text or 'Tool call failed.'}"
    return text or "[No output.]"


def run_turn(params: dict, emit) -> dict:
    """Run one API turn with MCP-backed tools. Returns the run_api_turn result."""
    mcp_spec = params.get("mcp_spec") or {}
    tools_enabled = bool(params.get("tools_enabled", True)) and bool(mcp_spec.get("command"))
    client = None
    tools: list[dict] = []
    if tools_enabled:
        client = Client("tesolo", mcp_spec, params.get("cwd") or str(Path.cwd()))
        try:
            tools = [_mcp_tool_to_function_schema(t) for t in client.list().values()]
        except Unavailable:
            client.close()
            client = None
            tools = []

    def run_tool(name: str, args: dict) -> str:
        if client is None:
            return "Tools are off. Answer without calling tools."
        try:
            return _mcp_result_to_text(client.call(name, args))
        except Unavailable as err:
            return f"[Tool error] {err}"

    cfg = ApiTurnConfig(
        provider=params["provider"],
        base_url=params["base_url"],
        api_key=params["api_key"],
        model=params["model"],
        system_prompt=params.get("system_prompt") or "",
        tools=tools,
        run_tool=run_tool if client is not None else None,
        context_window=params.get("context_window"),
        max_steps=int(params.get("max_steps") or 160),
        max_tokens=int(params.get("max_tokens") or 8192),
        effort=params.get("effort") or None,
        emit=emit,
        max_empty_reply_retries=int(params.get("max_empty_reply_retries") or 3),
        extra_headers=params.get("extra_headers") or {},
        priority=params.get("priority") or None,
        prompt_auth=bool(params.get("prompt_auth")),
        step_timeout_ms=params.get("step_timeout_ms") or None,
        step_activity_extends=bool(params.get("step_activity_extends")),
        step_max_ms=params.get("step_max_ms") or None,
        timeout_ms=params.get("timeout_ms") or None,
    )
    result = run_api_turn(cfg, list(params.get("messages") or []))
    if client is not None:
        client.close()
    return result


def _emit(kind: str, value=None):
    sys.stdout.write(json.dumps({"event": kind, "value": value}) + "\n")
    sys.stdout.flush()


def main() -> int:
    for line in sys.stdin:
        line = line.strip()
        if not line:
            continue
        try:
            request = json.loads(line)
        except ValueError:
            continue
        if not isinstance(request, dict) or request.get("method") != "run_turn":
            sys.stdout.write(json.dumps({"id": request.get("id") if isinstance(request, dict) else None,
                                         "error": {"message": "Unknown method."}}) + "\n")
            sys.stdout.flush()
            continue
        try:
            result = run_turn(request.get("params") or {}, _emit)
            sys.stdout.write(json.dumps({"id": request.get("id"), "result": result}) + "\n")
        except Exception:
            sys.stdout.write(json.dumps({"id": request.get("id"),
                                         "error": {"message": "Turn failed."}}) + "\n")
        sys.stdout.flush()
    return 0


if __name__ == "__main__":
    raise SystemExit(main())

#!/usr/bin/env python3
"""Stdio JSON-RPC service for the Python API turn loop (tesolo_api_turn).

Protocol: newline-delimited JSON on stdin/stdout.
  Request:  {"id": <int>, "method": "run_turn", "params": {...}}
  Event:    {"event": <kind>, "value": <payload>}   (interleaved on stdout)
  RPC:      {"id": <int>, "method": "drain_steers"|"tool_hook", "params": {...}}
            -> {"id": <int>, "result": <payload>}  (client answers on stdin)
  Response: {"id": <int>, "result": <run_api_turn result>}
            {"id": <int>, "error": {"message": <str>}}

Params:
  provider, base_url, api_key, model, system_prompt, messages (list),
  mcp_spec (legacy single-server spec), mcp_config_file (path to
  {"mcpServers": {...}}), exclude_mcp_servers, disable_mcp, allowed_tool_ids,
  env (base env for MCP servers), cwd, context_window, max_steps, max_tokens,
  effort, tools_enabled (bool), max_empty_reply_retries, extra_headers,
  priority, prompt_auth, step_timeout_ms, step_activity_extends, step_max_ms,
  timeout_ms.

Tools execute through tesolo_mcp.Client against the configured MCP servers.
API keys never appear in logs or error messages.
"""
from __future__ import annotations

import json
import queue
import sys
import threading
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))

from tesolo_api_turn import ApiTurnConfig, run_api_turn  # noqa: E402
from tesolo_mcp import Client, Unavailable  # noqa: E402


def _mcp_tool_to_function_schema(name: str, tool: dict) -> dict:
    """Convert an MCP tool definition to an OpenAI function schema."""
    return {
        "type": "function",
        "function": {
            "name": name,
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
    # Raw output, even for error results: the original loop returned
    # execRes.output verbatim (e.g. a timed-out command's partial output).
    return "\n".join(parts) or "[No output.]"


class _Rpc:
    """Bidirectional RPC: the turn loop asks the Node client for steering/hooks."""

    def __init__(self, write_lock: threading.Lock, steer_event: threading.Event | None = None):
        self._write_lock = write_lock
        self._next_id = 1000
        self._responses: queue.Queue = queue.Queue()
        self._steer_event = steer_event

    def _reader(self):
        # Raw os.read loop: iterating sys.stdin can delay delivery of a
        # steer_now line while the main thread is busy streaming, so read
        # the fd directly and split on newlines.
        import os as _os
        buf = b""
        while True:
            try:
                chunk = _os.read(0, 65536)
            except OSError:
                return
            if not chunk:
                return
            buf += chunk
            while b"\n" in buf:
                raw, buf = buf.split(b"\n", 1)
                line = raw.decode("utf-8", "ignore").strip()
                if not line:
                    continue
                try:
                    msg = json.loads(line)
                except ValueError:
                    continue
                if isinstance(msg, dict) and msg.get("method") == "steer_now":
                    if self._steer_event is not None:
                        self._steer_event.set()
                    continue
                if isinstance(msg, dict) and "id" in msg and ("result" in msg or "error" in msg):
                    self._responses.put(msg)

    def call(self, method: str, params: dict) -> dict:
        self._next_id += 1
        req_id = self._next_id
        with self._write_lock:
            sys.stdout.write(json.dumps({"id": req_id, "method": method, "params": params}) + "\n")
            sys.stdout.flush()
        while True:
            msg = self._responses.get()
            if msg.get("id") == req_id:
                if "error" in msg:
                    return {}
                return msg.get("result") or {}


def _load_mcp_servers(params: dict) -> dict[str, dict]:
    """Return {server_name: spec} from mcp_config_file or legacy mcp_spec."""
    servers: dict[str, dict] = {}
    base_env = params.get("env") or {}
    config_file = params.get("mcp_config_file")
    if config_file and not params.get("disable_mcp"):
        try:
            doc = json.loads(Path(config_file).read_text(encoding="utf-8"))
            for name, spec in (doc.get("mcpServers") or {}).items():
                if isinstance(spec, dict) and spec.get("command"):
                    merged = dict(spec)
                    merged["env"] = {**base_env, **(spec.get("env") or {})}
                    servers[str(name)] = merged
        except (OSError, ValueError):
            servers = {}
    if not servers and not params.get("disable_mcp"):
        spec = params.get("mcp_spec") or {}
        if spec.get("command"):
            merged = dict(spec)
            merged["env"] = {**base_env, **(spec.get("env") or {})}
            servers["tesolo"] = merged
    excluded = set(params.get("exclude_mcp_servers") or [])
    return {name: spec for name, spec in servers.items() if name not in excluded}


def run_turn(params: dict, emit, rpc: _Rpc | None = None,
             steer_event: threading.Event | None = None) -> dict:
    """Run one API turn with MCP-backed tools. Returns the run_api_turn result."""
    tools_enabled = bool(params.get("tools_enabled", True))
    clients: dict[str, Client] = {}
    route: dict[str, tuple[str, str]] = {}  # exposed name -> (server, bare tool name)
    tools: list[dict] = []
    if tools_enabled and not params.get("disable_mcp"):
        for server_name, spec in _load_mcp_servers(params).items():
            client = Client(server_name, spec, params.get("cwd") or str(Path.cwd()))
            try:
                listed = client.list()
            except Unavailable:
                client.close()
                continue
            clients[server_name] = client
            for bare_name, tool in listed.items():
                exposed = f"{server_name}__{bare_name}"
                route[exposed] = (server_name, bare_name)
                route.setdefault(bare_name, (server_name, bare_name))
                tools.append(_mcp_tool_to_function_schema(exposed, tool))
    allowed = params.get("allowed_tool_ids")
    if allowed is not None:
        allowed_set = set(allowed)
        tools = [t for t in tools
                 if t["function"]["name"] in allowed_set
                 or t["function"]["name"].split("__", 1)[-1] in allowed_set]

    def run_tool(name: str, args: dict) -> str:
        target = route.get(name)
        if target is None:
            return f"[Tool error] Unknown tool: {name}"
        server_name, bare_name = target
        client = clients.get(server_name)
        if client is None:
            return f"[Tool error] MCP server {server_name} unavailable."
        try:
            return _mcp_result_to_text(client.call(bare_name, args))
        except Unavailable as err:
            return f"[Tool error] {err}"

    def drain_steers(boundary: str) -> list[dict]:
        if rpc is None:
            return []
        result = rpc.call("drain_steers", {"boundary": boundary})
        return result.get("messages") or [] if isinstance(result, dict) else []

    def tool_hook(event: str, name: str, args: dict, result: dict | None = None) -> dict | None:
        if rpc is None:
            return None
        res = rpc.call("tool_hook", {"event": event, "name": name, "args": args,
                                     "result": result})
        return res if isinstance(res, dict) else None

    cfg = ApiTurnConfig(
        provider=params["provider"],
        base_url=params["base_url"],
        api_key=params["api_key"],
        model=params["model"],
        system_prompt=params.get("system_prompt") or "",
        tools=tools,
        run_tool=run_tool if clients else None,
        context_window=params.get("context_window"),
        max_steps=int(params.get("max_steps") or 160),
        max_tokens=int(params.get("max_tokens") or 8192),
        effort=params.get("effort") or None,
        emit=emit,
        max_empty_reply_retries=int(params.get("max_empty_reply_retries") or 3),
        extra_headers=params.get("extra_headers") or {},
        priority=params.get("priority") or None,
        prompt_auth=bool(params.get("prompt_auth")),
        prompt_auth_persist=bool(params.get("prompt_auth_persist")),
        prompt_auth_registry_path=params.get("prompt_auth_registry_path") or None,
        step_timeout_ms=params.get("step_timeout_ms") or None,
        step_activity_extends=bool(params.get("step_activity_extends")),
        step_max_ms=params.get("step_max_ms") or None,
        timeout_ms=params.get("timeout_ms") or None,
        transient_retry_delays_ms=tuple(params.get("transient_retry_delays_ms") or []) or None,
        steer_event=steer_event,
        compact_threshold_chars=params.get("compact_threshold_chars") or None,
        drain_steers=drain_steers if rpc is not None else None,
        tool_hook=tool_hook if rpc is not None else None,
        tool_grace_ms=params.get("tool_grace_ms") or None,
    )
    result = run_api_turn(cfg, list(params.get("messages") or []))
    for client in clients.values():
        client.close()
    return result


def main() -> int:
    write_lock = threading.Lock()

    def emit(kind: str, value=None):
        with write_lock:
            sys.stdout.write(json.dumps({"event": kind, "value": value}) + "\n")
            sys.stdout.flush()

    first_line = sys.stdin.readline()
    if not first_line.strip():
        return 0
    try:
        request = json.loads(first_line)
    except ValueError:
        return 0
    if not isinstance(request, dict) or request.get("method") != "run_turn":
        with write_lock:
            sys.stdout.write(json.dumps({"id": request.get("id") if isinstance(request, dict) else None,
                                         "error": {"message": "Unknown method."}}) + "\n")
            sys.stdout.flush()
        return 0
    steer_event = threading.Event()
    rpc = _Rpc(write_lock, steer_event)
    threading.Thread(target=rpc._reader, daemon=True).start()
    try:
        result = run_turn(request.get("params") or {}, emit, rpc, steer_event)
        with write_lock:
            sys.stdout.write(json.dumps({"id": request.get("id"), "result": result}) + "\n")
            sys.stdout.flush()
    except Exception:
        with write_lock:
            sys.stdout.write(json.dumps({"id": request.get("id"),
                                         "error": {"message": "Turn failed."}}) + "\n")
            sys.stdout.flush()
    return 0


if __name__ == "__main__":
    raise SystemExit(main())

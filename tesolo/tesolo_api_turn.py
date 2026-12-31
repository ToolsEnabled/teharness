"""Provider API turn loop for TESolo (OpenAI + Anthropic), pure standard library.

Replaces the Node `runTesoloTurn` loop (server/lib/tesolo-agent.mjs) as the single
turn loop for in-server custom API leads. Speaks OpenAI `/v1/chat/completions` and
Anthropic `/v1/messages` SSE streams, executes tools through an injected callable,
compacts via `tesolo_context.ContextWindowManager`, and enforces the same loop
guards as the Node loop (exact-cycle + sliding-window detection, duplicate
read-only call blocking). No dependency on TEHarness or external agent runtimes.
"""
from __future__ import annotations

import hashlib
import http.client
import json
import re
import threading
import time
import urllib.error
import urllib.request

from tesolo_context import ContextWindowManager
from tesolo_prompt_auth import PromptAuthSession, extract_message_text_content, is_loopback_base_url

# ---------------------------------------------------------------------------
# Constants (ported from server/lib/tesolo-agent.mjs)
# ---------------------------------------------------------------------------

DEFAULT_MAX_STEPS = 160
HARD_MAX_STEPS = 256
DEFAULT_MAX_TOKENS = 8192
TOOL_CYCLE_MAX_PERIOD = 8
TOOL_CYCLE_REPEATS = 3
SLIDING_WINDOW_SIZE = 24
SLIDING_WINDOW_REPEATS = 3
DUPLICATE_READ_BLOCK_AT = 3
MAX_EMPTY_REPLY_RETRIES = 3
MAX_OVERFLOW_RETRIES = 3
MAX_TRANSIENT_RETRIES = 3

READ_LIKE_TOOLS = frozenset({
    "read_file", "workspace_read_file", "list_files", "workspace_list", "list_dir",
    "find_text", "workspace_search", "grep_search", "workspace_glob", "glob_files",
    "workspace_file_info", "git_status", "git_diff", "git_log", "system_status",
    "computer_status", "tesolo_find_tools", "capability_find", "file_excerpt",
    "file_digest", "project_tree", "view_image", "view_file", "find_files",
    "search_files", "file_info", "file_stat", "head_file", "tail_file",
})

CONTEXT_OVERFLOW_CUES = (
    "context length exceeded", "maximum context length", "exceed context size",
    "exceeds the available context", "exceeds the context", "exceeds model context",
    "context window exceeded", "context size exceeded", "context overflow",
    "prompt is too long", "input is too long",
)

DUPLICATE_TOOL_LOOP_BLOCKED_MSG = (
    "[Duplicate tool loop blocked. This exact tool call repeats a cycle in the "
    "conversation. Use the results already in context and proceed with your next "
    "action or final answer.]"
)


class ApiTurnError(ValueError):
    """Raised when an API turn fails irrecoverably."""


class ContextOverflowError(ApiTurnError):
    """Raised when the API rejects a prompt that exceeded its context window."""


class StepTimeoutError(ApiTurnError):
    """Raised when a single provider step exceeds its silence / hard timeout."""


# ---------------------------------------------------------------------------
# Canonical tool signatures (loop guards)
# ---------------------------------------------------------------------------

def canonical_tool_signature(name: str, args: dict) -> tuple[bool, str, str]:
    """Return (is_read, effective_name, canonical_signature) for a tool call."""
    eff_name = str(name or "")
    eff_args = args if isinstance(args, dict) else {}
    if eff_name == "tesolo_call_tool" and isinstance(eff_args.get("name"), str) \
            and isinstance(eff_args.get("arguments"), dict):
        eff_name = eff_args["name"]
        eff_args = eff_args["arguments"]
    is_read = eff_name in READ_LIKE_TOOLS
    norm = {str(k): _canonicalize_value(v, key=str(k), is_read=is_read)
            for k, v in sorted(eff_args.items())}
    return is_read, eff_name, f"{eff_name}:{json.dumps(norm, sort_keys=True, separators=(',', ':'), ensure_ascii=False)}"


def _canonicalize_value(value, *, key: str = "", is_read: bool = False):
    if isinstance(value, dict):
        return {str(k): _canonicalize_value(value[k], key=str(k), is_read=is_read)
                for k in sorted(value)}
    if isinstance(value, list):
        return [_canonicalize_value(item, key=key, is_read=is_read) for item in value]
    if is_read and key in ("path", "file", "file_path", "filepath", "directory", "dir", "cwd") \
            and isinstance(value, str):
        return value.strip() or "."
    return value


def detect_tool_cycle(history: list[str]) -> bool:
    """True when the tail of `history` repeats a period <= 8 three times."""
    for period in range(1, TOOL_CYCLE_MAX_PERIOD + 1):
        need = period * TOOL_CYCLE_REPEATS
        if len(history) < need:
            continue
        tail = history[-need:]
        if all(tail[i] == tail[i % period] for i in range(need)):
            return True
    return False


def detect_sliding_window_loop(history: list[str]) -> bool:
    """True when one signature appears >= 3 times in the last 24 calls."""
    if len(history) < SLIDING_WINDOW_REPEATS:
        return False
    window = history[-SLIDING_WINDOW_SIZE:]
    counts: dict[str, int] = {}
    for sig in window:
        counts[sig] = counts.get(sig, 0) + 1
        if counts[sig] >= SLIDING_WINDOW_REPEATS:
            return True
    return False


# ---------------------------------------------------------------------------
# HTTP helpers
# ---------------------------------------------------------------------------

def _is_overflow_error(status: int, body: bytes) -> bool:
    if status not in (400, 413, 422, 500, 502):
        return False
    text = body[:4096].decode("utf-8", "ignore").lower()
    return any(cue in text for cue in CONTEXT_OVERFLOW_CUES)


def _errno_code(errno):
    return {111: "ECONNREFUSED", 61: "ECONNREFUSED", 110: "ETIMEDOUT", 113: "ENETUNREACH",
            101: "ENETUNREACH", 104: "ECONNRESET", 32: "EPIPE"}.get(errno)


def _post_sse(url: str, payload: dict, headers: dict, timeout: float = 180.0):
    """POST and return the raw response object for SSE streaming."""
    request = urllib.request.Request(
        url, data=json.dumps(payload).encode("utf-8"), method="POST", headers=headers)
    try:
        return urllib.request.urlopen(request, timeout=timeout)
    except urllib.error.HTTPError as err:
        body = err.read() if hasattr(err, "read") else b""
        if _is_overflow_error(err.code, body):
            raise ContextOverflowError(f"HTTP {err.code}: context length exceeded") from err
        raise ApiTurnError(f"HTTP {err.code}: {body[:400].decode('utf-8', 'ignore')}") from err
    except urllib.error.URLError as err:
        if isinstance(getattr(err, "reason", None), TimeoutError) or "timed out" in str(err).lower():
            raise StepTimeoutError("Provider step timed out.") from err
        reason = getattr(err, "reason", err)
        code = _errno_code(getattr(reason, "errno", None))
        if not code and type(reason).__name__ == "RemoteDisconnected":
            code = "ECONNRESET"
        suffix = f" ({code})" if code else ""
        raise ApiTurnError(f"Connection failed: {reason}{suffix}") from err


def _iter_sse_events(response):
    """Yield parsed JSON objects from an SSE byte stream."""
    buffer = ""
    while True:
        try:
            chunk = response.read(65536)
        except (TimeoutError, OSError, http.client.HTTPException) as err:
            if isinstance(err, TimeoutError) or "timed out" in str(err).lower():
                raise StepTimeoutError("Provider step timed out.") from err
            raise ApiTurnError(f"Connection failed: {err} (ECONNRESET)") from err
        if not chunk:
            break
        buffer += chunk.decode("utf-8", "ignore")
        while "\n\n" in buffer:
            event_text, buffer = buffer.split("\n\n", 1)
            data_lines = [line[5:].strip() for line in event_text.splitlines()
                          if line.startswith("data:")]
            if not data_lines:
                continue
            joined = "\n".join(data_lines)
            if joined == "[DONE]":
                return
            try:
                yield json.loads(joined)
            except ValueError:
                continue


# ---------------------------------------------------------------------------
# Provider step readers
# ---------------------------------------------------------------------------

def read_openai_step(response, emit=None) -> dict:
    """Read one OpenAI SSE step. Returns {text, thinking, calls, usage, finish}."""
    text_parts: list[str] = []
    thinking_parts: list[str] = []
    calls_by_index: dict[int, dict] = {}
    usage: dict = {}
    finish = None
    for event in _iter_sse_events(response):
        if isinstance(event.get("usage"), dict):
            usage = event["usage"]
        for choice in event.get("choices") or []:
            delta = choice.get("delta") or {}
            if isinstance(delta.get("content"), str):
                text_parts.append(delta["content"])
                if emit is not None:
                    emit("delta", {"text": delta["content"]})
            for key in ("reasoning_content", "reasoning"):
                if isinstance(delta.get(key), str):
                    thinking_parts.append(delta[key])
                    if emit is not None:
                        emit("thinking", {"text": delta[key]})
            for tc in delta.get("tool_calls") or []:
                idx = int(tc.get("index", 0))
                entry = calls_by_index.setdefault(idx, {"id": "", "name": "", "arguments": ""})
                if tc.get("id"):
                    entry["id"] = tc["id"]
                fn = tc.get("function") or {}
                if fn.get("name"):
                    entry["name"] = fn["name"]
                if isinstance(fn.get("arguments"), str):
                    entry["arguments"] += fn["arguments"]
            if choice.get("finish_reason"):
                finish = choice["finish_reason"]
    calls = []
    for idx in sorted(calls_by_index):
        entry = calls_by_index[idx]
        try:
            args = json.loads(entry["arguments"] or "{}")
        except ValueError:
            args = {"_unparsed": entry["arguments"]}
        calls.append({"id": entry["id"] or f"call_{idx}", "name": entry["name"], "args": args})
    return {
        "text": "".join(text_parts),
        "thinking": "".join(thinking_parts),
        "calls": calls,
        "usage": {
            "inputTokens": usage.get("prompt_tokens"),
            "outputTokens": usage.get("completion_tokens"),
            "cachedTokens": (usage.get("prompt_tokens_details") or {}).get("cached_tokens"),
        },
        "finish": finish or ("tool_calls" if calls else "stop"),
    }


def read_anthropic_step(response, emit=None) -> dict:
    """Read one Anthropic SSE step. Returns {text, thinking, calls, usage, finish}."""
    text_parts: list[str] = []
    thinking_parts: list[str] = []
    calls_by_index: dict[int, dict] = {}
    usage: dict = {}
    finish = None
    for event in _iter_sse_events(response):
        etype = event.get("type")
        if etype == "message_start":
            usage.update(event.get("message", {}).get("usage") or {})
        elif etype == "message_delta":
            usage.update(event.get("usage") or {})
        elif etype == "content_block_start":
            block = event.get("content_block") or {}
            if block.get("type") == "tool_use":
                calls_by_index[int(event.get("index", 0))] = {
                    "id": block.get("id", ""), "name": block.get("name", ""), "arguments": ""}
        elif etype == "content_block_delta":
            delta = event.get("delta") or {}
            idx = int(event.get("index", 0))
            if delta.get("type") == "text_delta" and isinstance(delta.get("text"), str):
                text_parts.append(delta["text"])
                if emit is not None:
                    emit("delta", {"text": delta["text"]})
            elif delta.get("type") == "thinking_delta" and isinstance(delta.get("thinking"), str):
                thinking_parts.append(delta["thinking"])
                if emit is not None:
                    emit("thinking", {"text": delta["thinking"]})
            elif delta.get("type") == "input_json_delta" and idx in calls_by_index \
                    and isinstance(delta.get("partial_json"), str):
                calls_by_index[idx]["arguments"] += delta["partial_json"]
        elif etype == "message_stop":
            finish = event.get("stop_reason") or finish
    calls = []
    for idx in sorted(calls_by_index):
        entry = calls_by_index[idx]
        try:
            args = json.loads(entry["arguments"] or "{}")
        except ValueError:
            args = {"_unparsed": entry["arguments"]}
        calls.append({"id": entry["id"] or f"call_{idx}", "name": entry["name"], "args": args})
    finish_map = {"max_tokens": "length", "refusal": "stop"}
    return {
        "text": "".join(text_parts),
        "thinking": "".join(thinking_parts),
        "calls": calls,
        "usage": {
            "inputTokens": (usage.get("input_tokens") or 0) + (usage.get("cache_creation_input_tokens") or 0),
            "outputTokens": usage.get("output_tokens"),
            "cachedTokens": usage.get("cache_read_input_tokens"),
        },
        "finish": finish_map.get(finish, finish or ("tool_calls" if calls else "stop")),
    }


# ---------------------------------------------------------------------------
# Request shaping
# ---------------------------------------------------------------------------

def build_openai_payload(model: str, messages: list[dict], tools: list[dict] | None,
                         max_tokens: int, effort: str | None) -> dict:
    payload = {
        "model": model, "messages": messages, "max_tokens": max_tokens,
        "stream": True, "stream_options": {"include_usage": True},
    }
    if effort:
        payload["reasoning_effort"] = effort
    if tools:
        payload["tools"] = tools
        payload["tool_choice"] = "auto"
    return payload


def build_anthropic_payload(model: str, messages: list[dict], tools: list[dict] | None,
                            max_tokens: int, effort: str | None, system: str) -> dict:
    system_blocks = []
    if system:
        system_blocks.append({"type": "text", "text": system})
    payload = {
        "model": model, "max_tokens": max_tokens, "stream": True,
        "system": system_blocks, "messages": messages,
    }
    if effort:
        payload["thinking"] = {"type": "adaptive"}
    if tools:
        payload["tools"] = [
            {"name": t["function"]["name"], "description": t["function"].get("description", ""),
             "input_schema": t["function"].get("parameters", {"type": "object", "properties": {}})}
            for t in tools
        ]
    return payload


def to_anthropic_messages(messages: list[dict]) -> list[dict]:
    """Convert OpenAI-style messages to Anthropic format (merging consecutive roles)."""
    out: list[dict] = []
    for msg in messages:
        role = msg.get("role")
        if role == "system":
            continue
        if role == "assistant":
            content = []
            if msg.get("content"):
                content.append({"type": "text", "text": str(msg["content"])})
            for tc in msg.get("tool_calls") or []:
                fn = tc.get("function") or {}
                try:
                    args = json.loads(fn.get("arguments") or "{}")
                except ValueError:
                    args = {"_unparsed": fn.get("arguments")}
                content.append({"type": "tool_use", "id": tc.get("id", ""), "name": fn.get("name", ""), "input": args})
            out.append({"role": "assistant", "content": content})
        elif role == "tool":
            if out and out[-1]["role"] == "user" and isinstance(out[-1]["content"], list):
                out[-1]["content"].append({"type": "tool_result", "tool_use_id": msg.get("tool_call_id", ""),
                                           "content": str(msg.get("content") or "")})
            else:
                out.append({"role": "user", "content": [{"type": "tool_result", "tool_use_id": msg.get("tool_call_id", ""),
                                                         "content": str(msg.get("content") or "")}]})
        elif role == "user":
            if out and out[-1]["role"] == "user":
                out[-1]["content"] = str(out[-1]["content"]) + "\n" + str(msg.get("content") or "")
            else:
                out.append({"role": "user", "content": str(msg.get("content") or "")})
    return out


def _assistant_row(step: dict) -> dict:
    return {
        "role": "assistant",
        "content": step["text"],
        "tool_calls": [
            {"id": c["id"], "type": "function", "function": {"name": c["name"], "arguments": json.dumps(c["args"])}}
            for c in step["calls"]
        ] if step["calls"] else [],
    }


# ---------------------------------------------------------------------------
# Main turn loop
# ---------------------------------------------------------------------------

class ApiTurnConfig:
    """Configuration for one API turn."""

    def __init__(self, *, provider: str, base_url: str, api_key: str, model: str,
                 system_prompt: str = "", tools: list[dict] | None = None,
                 run_tool=None, context_window: int | None = None,
                 max_steps: int = DEFAULT_MAX_STEPS, max_tokens: int = DEFAULT_MAX_TOKENS,
                 effort: str | None = None, emit=None, cancel: threading.Event | None = None,
                 max_empty_reply_retries: int = MAX_EMPTY_REPLY_RETRIES,
                 extra_headers: dict | None = None, priority: str | None = None,
                 prompt_auth: bool = False, step_timeout_ms: int | None = None,
                 step_activity_extends: bool = False, step_max_ms: int | None = None,
                 timeout_ms: int | None = None, drain_steers=None, tool_hook=None,
                 transient_retry_delays_ms: tuple[int, ...] | None = None):
        if provider not in ("openai", "anthropic"):
            raise ValueError("provider must be 'openai' or 'anthropic'.")
        self.provider = provider
        self.base_url = base_url.rstrip("/")
        self.api_key = api_key
        self.model = model
        self.system_prompt = system_prompt
        self.tools = list(tools or [])
        self.run_tool = run_tool
        self.context_window = context_window
        self.max_steps = max(1, min(int(max_steps), HARD_MAX_STEPS))
        self.max_tokens = max(1, int(max_tokens))
        self.effort = effort
        self.emit = emit
        self.cancel = cancel or threading.Event()
        self.max_empty_reply_retries = max(0, int(max_empty_reply_retries))
        self.extra_headers = dict(extra_headers or {})
        self.priority = priority or None
        self.prompt_auth = bool(prompt_auth)
        self.step_timeout_ms = int(step_timeout_ms) if step_timeout_ms else None
        self.step_activity_extends = bool(step_activity_extends)
        self.step_max_ms = int(step_max_ms) if step_max_ms else None
        self.timeout_ms = int(timeout_ms) if timeout_ms else None
        self.transient_retry_delays_ms = tuple(int(d) for d in transient_retry_delays_ms) if transient_retry_delays_ms else None
        self._prompt_auth_session: PromptAuthSession | None = None
        self._prompt_auth_state: str | None = None  # 'registered' | 'unsupported'
        self.verified_texts: set[str] = set()
        self.drain_steers = drain_steers  # callable(boundary: str) -> list[dict]
        self.tool_hook = tool_hook  # callable(event, name, args, result=None) -> dict|None
        self.compactor = None
        if type(context_window) is int and context_window >= 1024:
            reserve = min(self.max_tokens, max(256, context_window // 3))
            self.compactor = ContextWindowManager(context_window, reserve_tokens=reserve, mode="ledger")


def _emit(cfg: ApiTurnConfig, kind: str, value=None):
    if cfg.emit is not None:
        cfg.emit(kind, value)


def _step_timeout_seconds(cfg: ApiTurnConfig) -> float:
    """Per-step socket timeout. With activity extension the socket timeout
    resets on each chunk (urllib applies it per read), bounded by step_max_ms."""
    timeout = 180.0
    if cfg.step_timeout_ms:
        timeout = max(1.0, cfg.step_timeout_ms / 1000.0)
    if cfg.step_max_ms:
        timeout = min(timeout, max(1.0, cfg.step_max_ms / 1000.0))
    if cfg.timeout_ms:
        timeout = min(timeout, max(1.0, cfg.timeout_ms / 1000.0))
    return timeout


def _prompt_auth_header(cfg: ApiTurnConfig, messages: list[dict]) -> str | None:
    """Build the X-TE-Prompt-Auth header for verified user messages (loopback only)."""
    if cfg.provider != "openai" or not cfg.prompt_auth or not is_loopback_base_url(cfg.base_url):
        return None
    if cfg._prompt_auth_session is None:
        cfg._prompt_auth_session = PromptAuthSession()
    if cfg._prompt_auth_state is None:
        reg = cfg._prompt_auth_session.ensure_registered(cfg.base_url)
        cfg._prompt_auth_state = "registered" if reg.get("ok") else (
            "unsupported" if reg.get("unsupported") else None)
    if cfg._prompt_auth_state != "registered":
        return None
    return cfg._prompt_auth_session.build_header_for_conversation(messages, cfg.verified_texts)


def _call_provider_step(cfg: ApiTurnConfig, messages: list[dict]) -> dict:
    """One provider request with transient retry; returns a normalized step dict."""
    if cfg.provider == "openai":
        url = cfg.base_url + "/v1/chat/completions"
        payload = build_openai_payload(cfg.model, messages, cfg.tools, cfg.max_tokens, cfg.effort)
        headers = {"Authorization": f"Bearer {cfg.api_key}", "Content-Type": "application/json"}
        reader = read_openai_step
    else:
        url = cfg.base_url + "/v1/messages"
        payload = build_anthropic_payload(cfg.model, to_anthropic_messages(messages), cfg.tools,
                                         cfg.max_tokens, cfg.effort, cfg.system_prompt)
        headers = {"x-api-key": cfg.api_key, "anthropic-version": "2023-06-01",
                   "Content-Type": "application/json"}
        reader = read_anthropic_step
    if cfg.priority:
        headers["x-te-priority"] = str(cfg.priority)
    if cfg.effort:
        headers["x-te-effort"] = str(cfg.effort)
    for key, value in cfg.extra_headers.items():
        lk = str(key).strip().lower()
        if lk in ("authorization", "x-api-key", "content-type") or not isinstance(value, str) or not value.strip():
            continue
        headers[lk] = value.strip()
    auth_hdr = _prompt_auth_header(cfg, messages)
    if auth_hdr:
        headers["X-TE-Prompt-Auth"] = auth_hdr
    _emit(cfg, "request", {"url": url, "headers": headers, "body": payload})
    delays = cfg.transient_retry_delays_ms
    max_retries = len(delays) if delays else MAX_TRANSIENT_RETRIES
    for attempt in range(max_retries + 1):
        try:
            response = _post_sse(url, payload, headers, timeout=_step_timeout_seconds(cfg))
            return reader(response, emit=(lambda kind, value: _emit(cfg, kind, value)))
        except (ApiTurnError, OSError, http.client.HTTPException) as err:
            if isinstance(err, StepTimeoutError):
                raise
            msg = str(err)
            is_http_transient = any(f"HTTP {code}:" in msg for code in (408, 429, 502, 503, 504))
            is_transport = msg.startswith("Connection failed") or isinstance(err, (OSError, http.client.HTTPException))
            if attempt < max_retries and (is_http_transient or is_transport):
                if is_transport and not is_http_transient:
                    if "ECONN" not in msg and isinstance(err, OSError) and not isinstance(err, ApiTurnError):
                        msg = f"{msg} (ECONNRESET)"
                    _emit(cfg, "status", f"{msg} retrying.")
                else:
                    _emit(cfg, "status", msg.split(": ", 1)[0] + " transient upstream error; retrying.")
                _emit(cfg, "reconnect", None)
                _emit(cfg, "step", {"step": attempt, "usage": {}})
                time.sleep((delays[attempt] / 1000.0) if delays else 0.5 * (2 ** attempt))
                continue
            if is_transport and not is_http_transient:
                code = _errno_code(getattr(getattr(err, "reason", None), "errno", None)) or (
                    "ECONNRESET" if isinstance(err, OSError) else "ECONNREFUSED")
                raise ApiTurnError(f"fetch failed ({code})") from err
            raise
    raise ApiTurnError("Provider step failed after retries.")


def run_api_turn(cfg: ApiTurnConfig, messages: list[dict]) -> dict:
    """Run one API turn. Returns {ok, text, usage, steps, tool_calls, conversation}."""
    conversation = [dict(m) for m in messages]
    cfg.verified_texts = {
        extract_message_text_content(m.get("content"))
        for m in messages if isinstance(m, dict) and m.get("role") == "user"
    }
    if cfg.system_prompt and not any(m.get("role") == "system" for m in conversation):
        conversation.insert(0, {"role": "system", "content": cfg.system_prompt})
    total_usage = {"inputTokens": 0, "outputTokens": 0, "cachedTokens": 0, "totalTokens": 0}
    signature_history: list[str] = []
    read_call_state: dict[str, tuple[str, int]] = {}
    tool_calls: list[dict] = []
    steps = 0
    empty_retries = 0
    cycle_warnings = 0
    tools_stripped = False
    last_text = ""

    def drain(boundary: str) -> None:
        """Pull queued user messages into the conversation at a step boundary."""
        if cfg.drain_steers is None:
            return
        try:
            incoming = cfg.drain_steers(boundary) or []
        except Exception:  # noqa: BLE001 - steering is best-effort
            return
        for msg in incoming:
            if isinstance(msg, dict) and msg.get("role") == "user":
                conversation.append(msg)
                cfg.verified_texts.add(extract_message_text_content(msg.get("content")))

    try:
        drain("start")
        while steps < cfg.max_steps and not cfg.cancel.is_set():
            steps += 1
            if cfg.compactor is not None:
                comp = cfg.compactor.prepare(conversation, cfg.tools)
                if comp.compacted:
                    conversation = comp.messages
                    _emit(cfg, "compacted", {"omitted_batches": comp.omitted_batches})
                    _emit(cfg, "status", "Context compacted.")
            try:
                step = _call_provider_step(cfg, conversation)
            except ContextOverflowError:
                if cfg.compactor is None:
                    raise
                comp = cfg.compactor.prepare(conversation, cfg.tools, force=True)
                if not comp.compacted:
                    raise
                conversation = comp.messages
                steps -= 1
                continue
            if step["finish"] == "length":
                raise ApiTurnError("Model stopped at the per-call token limit before emitting a reply or tool call.")
            if step["usage"].get("inputTokens"):
                total_usage["inputTokens"] += step["usage"]["inputTokens"]
            if step["usage"].get("outputTokens"):
                total_usage["outputTokens"] += step["usage"]["outputTokens"]
            if step["usage"].get("cachedTokens"):
                total_usage["cachedTokens"] += step["usage"]["cachedTokens"]
            total_usage["totalTokens"] = total_usage["inputTokens"] + total_usage["outputTokens"]
            _emit(cfg, "step", {"step": steps, "usage": step["usage"]})
            conversation.append(_assistant_row(step))
            if not step["calls"]:
                if not step["text"].strip() and empty_retries < cfg.max_empty_reply_retries and cfg.tools:
                    empty_retries += 1
                    conversation.append({"role": "user", "content": (
                        "Your previous reply was empty. Continue the task and emit your next tool call or final answer.")})
                    continue
                last_text = step["text"]
                _emit(cfg, "step_answered", {"step": steps})
                break
            # Loop-guard check before executing the batch.
            prospective = signature_history + [
                canonical_tool_signature(c["name"], c["args"])[2] for c in step["calls"]]
            if cycle_warnings >= 1 and (detect_tool_cycle(prospective) or detect_sliding_window_loop(prospective)):
                cycle_warnings += 1
                _emit(cfg, "loop", {"kind": "cycle", "warnings": cycle_warnings})
                if cycle_warnings >= 3 and not tools_stripped:
                    tools_stripped = True
                    cfg.tools = []
                    _emit(cfg, "loop_guard", "tools_stripped")
                    _emit(cfg, "status", "Tool loop detected; tools disabled for the rest of the turn.")
                for c in step["calls"]:
                    conversation.append({"role": "tool", "tool_call_id": c["id"], "name": c["name"],
                                         "content": DUPLICATE_TOOL_LOOP_BLOCKED_MSG})
                    _emit(cfg, "tool_result", {"name": c["name"], "id": c["id"]})
                continue
            if detect_tool_cycle(prospective) or detect_sliding_window_loop(prospective):
                cycle_warnings += 1
            for c in step["calls"]:
                tool_calls.append({"id": c["id"], "name": c["name"]})
                is_read, eff_name, sig = canonical_tool_signature(c["name"], c["args"])
                if is_read and not cfg.cancel.is_set():
                    prev_digest, prev_streak = read_call_state.get(sig, ("", 0))
                    if prev_streak >= DUPLICATE_READ_BLOCK_AT:
                        read_call_state[sig] = (prev_digest, prev_streak + 1)
                        conversation.append({"role": "tool", "tool_call_id": c["id"], "name": c["name"],
                                             "content": (
                                                 f"[Duplicate read-only tool call blocked (repeat #{prev_streak + 1}): "
                                                 f"{eff_name} with equivalent arguments already returned the same output "
                                                 f"{DUPLICATE_READ_BLOCK_AT} times. Use the earlier result already in context.]")})
                        _emit(cfg, "tool_result", {"name": c["name"], "id": c["id"]})
                        continue
                refusal = None
                if cfg.tool_hook is not None:
                    try:
                        hook_res = cfg.tool_hook("before", c["name"], c["args"])
                    except Exception:  # noqa: BLE001 - hooks are best-effort
                        hook_res = None
                    if isinstance(hook_res, dict) and hook_res.get("refusal"):
                        refusal = str(hook_res["refusal"])
                if refusal is not None:
                    output = f"[Tool blocked by hook] {refusal}"
                elif cfg.run_tool is None:
                    output = "Tools are off. Answer without calling tools."
                else:
                    output = cfg.run_tool(c["name"], c["args"])
                    if cfg.tool_hook is not None:
                        try:
                            hook_res = cfg.tool_hook("after", c["name"], c["args"],
                                                     {"ok": True, "output": str(output)})
                        except Exception:  # noqa: BLE001
                            hook_res = None
                        if isinstance(hook_res, dict) and hook_res.get("note"):
                            output = f"{output}\n{hook_res['note']}"
                digest = hashlib.sha256(str(output).encode("utf-8")).hexdigest()
                if is_read:
                    prev_digest, prev_streak = read_call_state.get(sig, ("", 0))
                    read_call_state[sig] = (digest, prev_streak + 1 if digest == prev_digest else 0)
                else:
                    read_call_state.clear()
                signature_history.append(sig)
                conversation.append({"role": "tool", "tool_call_id": c["id"], "name": c["name"],
                                     "content": str(output)})
                _emit(cfg, "tool", {"name": c["name"], "id": c["id"], "length": len(str(output))})
                _emit(cfg, "tool_result", {"name": c["name"], "id": c["id"], "output": str(output)[:4000]})
            drain("step")
        else:
            if steps >= cfg.max_steps:
                raise ApiTurnError(f"Turn reached the {cfg.max_steps}-step limit.")
        return {
            "ok": True, "text": last_text, "usage": total_usage, "steps": steps,
            "tool_calls": tool_calls, "conversation": conversation, "step_timed_out": False,
        }
    except StepTimeoutError as err:
        return {
            "ok": False, "error": "step_timeout", "text": last_text, "usage": total_usage,
            "steps": steps, "tool_calls": tool_calls, "conversation": conversation,
            "step_timed_out": True,
        }
    except ApiTurnError as err:
        return {
            "ok": False, "error": str(err), "text": last_text, "usage": total_usage,
            "steps": steps, "tool_calls": tool_calls, "conversation": conversation,
            "step_timed_out": False,
        }

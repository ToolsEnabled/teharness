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


class _SteerInterrupt(Exception):
    """Raised when a mid-turn steer interrupts the in-flight provider step."""


def _iter_sse_events(response, steer_event=None, timeout: float = 180.0):
    """Yield parsed JSON objects from an SSE byte stream.

    Reads use a short socket timeout so a pending steer can interrupt the
    step promptly; the overall step deadline is enforced here.
    """
    import time as _time
    deadline = _time.monotonic() + max(1.0, timeout)
    _raw = getattr(response.fp, "raw", None)
    _sock = getattr(_raw, "_sock", None) or getattr(response, "sock", None)
    if _sock is not None and hasattr(_sock, "settimeout"):
        try:
            _sock.settimeout(0.25)
        except Exception:  # noqa: BLE001
            pass
    # After the first socket timeout, BufferedReader.read1 is poisoned
    # ("cannot read from timed out object") and never recovers. Switch to
    # raw socket recv, which times out cleanly and stays usable. At the
    # timeout moment no bytes were consumed, so the buffered reader holds
    # nothing that recv would skip.
    use_raw = False
    buffer = ""
    while True:
        try:
            if use_raw and _sock is not None:
                chunk = _sock.recv(65536)
            elif hasattr(response, "read1"):
                chunk = response.read1(65536)
            else:
                chunk = response.read(65536)
        except TimeoutError:
            if _sock is not None:
                use_raw = True
            if steer_event is not None and steer_event.is_set():
                raise _SteerInterrupt()
            if _time.monotonic() >= deadline:
                raise StepTimeoutError("Provider step timed out.")
            continue
        except (OSError, http.client.HTTPException) as err:
            if "timed out" in str(err).lower():
                if _sock is not None:
                    use_raw = True
                if steer_event is not None and steer_event.is_set():
                    raise _SteerInterrupt()
                if _time.monotonic() >= deadline:
                    raise StepTimeoutError("Provider step timed out.")
                continue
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

def _partial_step(text_parts, thinking_parts, calls_by_index, usage, finish, steered):
    calls = []
    for idx in sorted(calls_by_index):
        entry = calls_by_index[idx]
        try:
            args = json.loads(entry["arguments"] or "{}")
        except ValueError:
            args = {"_unparsed": entry["arguments"]}
        calls.append({"id": entry["id"] or f"call_{idx}", "name": entry["name"], "args": args,
                      "raw_arguments": entry["arguments"]})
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
        "steered": steered,
    }


def read_openai_step(response, emit=None, steer_event=None, timeout: float = 180.0) -> dict:
    """Read one OpenAI SSE step. Returns {text, thinking, calls, usage, finish}."""
    text_parts: list[str] = []
    thinking_parts: list[str] = []
    calls_by_index: dict[int, dict] = {}
    usage: dict = {}
    finish = None
    try:
        finish = _read_openai_events(response, text_parts, thinking_parts, calls_by_index, usage, steer_event, timeout, emit)
    except _SteerInterrupt:
        try:
            response.close()
        except Exception:  # noqa: BLE001
            pass
        return _partial_step(text_parts, thinking_parts, calls_by_index, usage, finish, True)
    return _partial_step(text_parts, thinking_parts, calls_by_index, usage, finish, False)


def _read_openai_events(response, text_parts, thinking_parts, calls_by_index, usage, steer_event, timeout, emit=None):
    finish = None
    for event in _iter_sse_events(response, steer_event=steer_event, timeout=timeout):
        if isinstance(event.get("usage"), dict):
            usage.clear()
            usage.update(event["usage"])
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
    return finish


def read_anthropic_step(response, emit=None, steer_event=None, timeout: float = 180.0) -> dict:
    """Read one Anthropic SSE step. Returns {text, thinking, calls, usage, finish}."""
    text_parts: list[str] = []
    thinking_parts: list[str] = []
    calls_by_index: dict[int, dict] = {}
    usage: dict = {}
    finish = None
    try:
        finish = _read_anthropic_events(response, text_parts, thinking_parts, calls_by_index, usage,
                                        steer_event, timeout, emit)
    except _SteerInterrupt:
        try:
            response.close()
        except Exception:  # noqa: BLE001
            pass
        result = _partial_step(text_parts, thinking_parts, calls_by_index, usage, finish, True)
        result["usage"] = {
            "inputTokens": (usage.get("input_tokens") or 0) + (usage.get("cache_creation_input_tokens") or 0),
            "outputTokens": usage.get("output_tokens"),
            "cachedTokens": usage.get("cache_read_input_tokens"),
        }
        result["finish"] = {"max_tokens": "length", "refusal": "stop"}.get(
            finish, finish or ("tool_calls" if result["calls"] else "stop"))
        return result
    finish_map = {"max_tokens": "length", "refusal": "stop"}
    result = _partial_step(text_parts, thinking_parts, calls_by_index, usage, finish, False)
    result["usage"] = {
        "inputTokens": (usage.get("input_tokens") or 0) + (usage.get("cache_creation_input_tokens") or 0),
        "outputTokens": usage.get("output_tokens"),
        "cachedTokens": usage.get("cache_read_input_tokens"),
    }
    result["finish"] = finish_map.get(finish, finish or ("tool_calls" if result["calls"] else "stop"))
    return result


def _read_anthropic_events(response, text_parts, thinking_parts, calls_by_index, usage, steer_event, timeout, emit=None):
    finish = None
    for event in _iter_sse_events(response, steer_event=steer_event, timeout=timeout):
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
    return finish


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
# Mid-turn steer notes (ported from server/lib/mid-turn-notes.mjs)
# ---------------------------------------------------------------------------

NOT_STARTED_TEXT = ("Not run: a message from the user came in before this call started. "
                    "Read the message first. Then make the call again if it is still right.")
_ANSWER_NOTES_MAX_CHARS = 32_000
_ANSWER_NOTES_ROOM_SHARE = 0.15
_CALL_HEAD_CHARS = 300
_LEFT_OUT = "[earlier part left out]"


def _newest(text: str, max_chars: int) -> str:
    return text if len(text) <= max_chars else f"{_LEFT_OUT}\n{text[-max_chars:]}"


def unfinished_answer_notes(partial: dict | None, max_chars: int = _ANSWER_NOTES_MAX_CHARS) -> str | None:
    """The stopped answer as the model's own notes. None when there was nothing yet."""
    if not partial:
        return None
    thinking = str(partial.get("thinking") or "")
    text = str(partial.get("text") or "")
    calls = [c for c in (partial.get("calls") or []) if c.get("name") or c.get("raw_arguments")]
    parts: list[str] = []
    left = max(400, int(max_chars))

    def add(title: str, body, share: float, cut=None):
        nonlocal left
        clean = body.strip() if isinstance(body, str) else body
        if not clean:
            return
        kept = (cut or _newest)(clean, max(200, int(left * share))) if isinstance(clean, str) else clean
        left = max(200, left - len(kept))
        parts.insert(0, f"{title}\n{kept}")

    def call_text(call: dict, max_c: int) -> str:
        args = str(call.get("raw_arguments") or "")
        if len(args) <= max_c:
            return f"{call.get('name') or 'tool'} {args}"
        return f"{call.get('name') or 'tool'} {args[:_CALL_HEAD_CHARS]}\n{_newest(args[_CALL_HEAD_CHARS:], max_c)}"

    for call in reversed(calls[:4]):
        add("Tool call I was writing (it did not run):", call_text(call, max(200, int(left * 0.4))), 0.4)
    add("Reply I was writing:", text, 0.5)
    add("My thinking so far:", thinking, 1)
    if not parts:
        return None
    return "\n\n".join(["[I stopped here to read the message below. These are my own unfinished notes. "
                        "I act on the message first and then go on from here without starting over.]", *parts])


# ---------------------------------------------------------------------------
# Character-threshold conversation compaction (ported from
# server/lib/tesolo-agent.mjs compactConversationIfNeeded)
# ---------------------------------------------------------------------------

COMPACT_MIN_TOOL_CHARS = 1_400
COMPACT_HEAD_CHARS = 700
COMPACT_TAIL_CHARS = 400
COMPACT_KEEP_RECENT_MESSAGES = 4
DEFAULT_COMPACT_THRESHOLD_CHARS = 209_712
_NOTES_MARKER = "[I stopped here to read the message below."


def _estimate_conversation_chars(conversation: list[dict]) -> int:
    total = 0
    for msg in conversation:
        if not isinstance(msg, dict):
            continue
        content = msg.get("content")
        if isinstance(content, str):
            total += len(content)
        elif isinstance(content, list):
            for block in content:
                if not isinstance(block, dict):
                    continue
                if isinstance(block.get("text"), str):
                    total += len(block["text"])
                elif isinstance(block.get("content"), str):
                    total += len(block["content"])
                elif isinstance(block.get("input"), dict):
                    try:
                        total += len(json.dumps(block["input"]))
                    except Exception:  # noqa: BLE001
                        pass
        if isinstance(msg.get("tool_calls"), list):
            for tc in msg["tool_calls"]:
                fn = tc.get("function") or {}
                total += len(str(fn.get("name") or "")) + len(str(fn.get("arguments") or ""))
    return total


def _compact_tool_text(raw_text, label: str = "tool") -> str:
    text = str(raw_text or "")
    if len(text) <= COMPACT_MIN_TOOL_CHARS:
        return text
    head = text[:COMPACT_HEAD_CHARS].rstrip()
    tail = text[-COMPACT_TAIL_CHARS:].lstrip()
    omitted = max(0, len(text) - len(head) - len(tail))
    return (f"{head}\n... [compacted {omitted} chars of earlier {label} output "
            f"to preserve context window] ...\n{tail}")


def compact_conversation_if_needed(conversation: list[dict], *, protocol: str = "openai",
                                   threshold_chars: int | None = None,
                                   keep_recent: int = COMPACT_KEEP_RECENT_MESSAGES) -> dict:
    """Shorten older oversized tool results and steer notes in place when the
    conversation exceeds the character threshold. System, user words, and the
    most recent messages are kept verbatim. Returns a stats dict."""
    if not conversation:
        return {"compacted": False, "compactedCount": 0, "beforeChars": 0, "afterChars": 0}
    threshold = int(threshold_chars) if threshold_chars else DEFAULT_COMPACT_THRESHOLD_CHARS
    before = _estimate_conversation_chars(conversation)
    if threshold <= 0 or before <= threshold:
        return {"compacted": False, "compactedCount": 0, "beforeChars": before, "afterChars": before}
    keep_count = max(2, int(keep_recent) or COMPACT_KEEP_RECENT_MESSAGES)
    stop_idx = max(0, len(conversation) - keep_count)
    compacted_count = 0
    for msg in conversation[:stop_idx]:
        if not isinstance(msg, dict):
            continue
        content = msg.get("content")
        if msg.get("role") == "assistant" and isinstance(content, str) and content.startswith(_NOTES_MARKER):
            if len(content) > COMPACT_MIN_TOOL_CHARS:
                msg["content"] = _compact_tool_text(content, "notes and background")
                compacted_count += 1
        elif protocol == "anthropic" and msg.get("role") == "user" and isinstance(content, list):
            for block in content:
                if (isinstance(block, dict) and block.get("type") == "tool_result"
                        and isinstance(block.get("content"), str)
                        and len(block["content"]) > COMPACT_MIN_TOOL_CHARS):
                    block["content"] = _compact_tool_text(block["content"], "tool_result")
                    compacted_count += 1
        elif msg.get("role") == "tool" and isinstance(content, str) and len(content) > COMPACT_MIN_TOOL_CHARS:
            msg["content"] = _compact_tool_text(content, msg.get("name") or "tool")
            compacted_count += 1
    after = _estimate_conversation_chars(conversation)
    return {"compacted": compacted_count > 0, "compactedCount": compacted_count,
            "beforeChars": before, "afterChars": after}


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
                 transient_retry_delays_ms: tuple[int, ...] | None = None,
                 steer_event: threading.Event | None = None,
                 compact_threshold_chars: int | None = None,
                 tool_grace_ms: int | None = None,
                 prompt_auth_persist: bool = False, prompt_auth_registry_path=None):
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
        self.prompt_auth_persist = bool(prompt_auth_persist)
        self.prompt_auth_registry_path = prompt_auth_registry_path
        self._prompt_auth_session: PromptAuthSession | None = None
        self._prompt_auth_state: str | None = None  # 'registered' | 'unsupported'
        self.verified_texts: set[str] = set()
        self.drain_steers = drain_steers  # callable(boundary: str) -> list[dict]
        self.tool_hook = tool_hook  # callable(event, name, args, result=None) -> dict|None
        self.steer_event = steer_event or threading.Event()
        self.compact_threshold_chars = int(compact_threshold_chars) if compact_threshold_chars else None
        self.tool_grace_ms = int(tool_grace_ms) if tool_grace_ms else 5000
        self.turn_deadline: float | None = None  # monotonic deadline; reset on steer
        self.compactor = None
        if type(context_window) is int and context_window >= 1024:
            reserve = min(self.max_tokens, max(256, context_window // 3))
            self.compactor = ContextWindowManager(context_window, reserve_tokens=reserve, mode="ledger")


def _emit(cfg: ApiTurnConfig, kind: str, value=None):
    if cfg.emit is not None:
        cfg.emit(kind, value)


def _step_timeout_seconds(cfg: ApiTurnConfig) -> float:
    """Per-step socket timeout. With activity extension the socket timeout
    resets on each chunk (urllib applies it per read), bounded by step_max_ms.
    The overall turn deadline (reset on steer) caps the step."""
    timeout = 180.0
    if cfg.step_timeout_ms:
        timeout = max(1.0, cfg.step_timeout_ms / 1000.0)
    if cfg.step_max_ms:
        timeout = min(timeout, max(1.0, cfg.step_max_ms / 1000.0))
    if cfg.turn_deadline is not None:
        timeout = min(timeout, max(1.0, cfg.turn_deadline - time.monotonic()))
    elif cfg.timeout_ms:
        timeout = min(timeout, max(1.0, cfg.timeout_ms / 1000.0))
    return timeout


def _grant_full_turn(cfg: ApiTurnConfig) -> None:
    """A steer grants a fresh turn deadline (the original loop's grantFullTurn)."""
    if cfg.timeout_ms:
        cfg.turn_deadline = time.monotonic() + cfg.timeout_ms / 1000.0


def _prompt_auth_header(cfg: ApiTurnConfig, messages: list[dict]) -> str | None:
    """Build the X-TE-Prompt-Auth header for verified user messages (loopback only)."""
    if cfg.provider != "openai" or not cfg.prompt_auth or not is_loopback_base_url(cfg.base_url):
        return None
    if cfg._prompt_auth_session is None:
        cfg._prompt_auth_session = PromptAuthSession(
            persist_registry=bool(getattr(cfg, "prompt_auth_persist", False)),
            registry_path=getattr(cfg, "prompt_auth_registry_path", None))
    if cfg._prompt_auth_state is None:
        reg = cfg._prompt_auth_session.ensure_registered(cfg.base_url)
        cfg._prompt_auth_state = "registered" if reg.get("ok") else (
            "unsupported" if reg.get("unsupported") else None)
    if cfg._prompt_auth_state != "registered":
        return None
    return cfg._prompt_auth_session.build_header_for_conversation(messages, cfg.verified_texts)


def resolve_api_url(base_url: str, provider: str) -> str:
    """Mirror Node resolveAgentApiUrl: base URLs may already end in /v1 or the
    full endpoint; never produce /v1/v1/..."""
    clean = str(base_url or "").strip().rstrip("/")
    if provider == "anthropic":
        if re.search(r"/messages$", clean, re.IGNORECASE):
            return clean
        if re.search(r"/v\d+(?:alpha|beta)?$", clean, re.IGNORECASE):
            return f"{clean}/messages"
        return f"{clean}/v1/messages"
    if re.search(r"/chat/completions$", clean, re.IGNORECASE):
        return clean
    if re.search(r"/v\d+(?:alpha|beta)?$", clean, re.IGNORECASE):
        return f"{clean}/chat/completions"
    return f"{clean}/v1/chat/completions"


def _call_provider_step(cfg: ApiTurnConfig, messages: list[dict]) -> dict:
    """One provider request with transient retry; returns a normalized step dict."""
    if cfg.provider == "openai":
        url = resolve_api_url(cfg.base_url, "openai")
        payload = build_openai_payload(cfg.model, messages, cfg.tools, cfg.max_tokens, cfg.effort)
        headers = {"Authorization": f"Bearer {cfg.api_key}", "Content-Type": "application/json"}
        reader = read_openai_step
    else:
        url = resolve_api_url(cfg.base_url, "anthropic")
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
            return reader(response, emit=(lambda kind, value: _emit(cfg, kind, value)),
                          steer_event=cfg.steer_event, timeout=_step_timeout_seconds(cfg))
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
    consecutive_length_continuations = 0
    empty_retries = 0
    cycle_warnings = 0
    tools_stripped = False
    original_tools = list(cfg.tools)
    last_text = ""

    def drain(boundary: str) -> list[dict]:
        """Pull queued user messages at a step boundary, without appending.

        Callers append the landed messages in the order the original loop
        used: tool rows first, then the landed messages. Returns the landed
        messages (normalized to {role, content, unsigned?} dicts)."""
        if cfg.drain_steers is None:
            return []
        try:
            incoming = cfg.drain_steers(boundary) or []
        except Exception:  # noqa: BLE001 - steering is best-effort
            return []
        landed = []
        for msg in incoming:
            if isinstance(msg, dict) and msg.get("role") == "user" and isinstance(msg.get("content"), str):
                landed.append({"role": "user", "content": msg["content"],
                               **({"unsigned": True} if msg.get("unsigned") else {})})
            elif isinstance(msg, dict) and isinstance(msg.get("text"), str) and msg["text"].strip():
                landed.append({"role": "user",
                               "content": msg["text"].strip() if msg.get("landed")
                               else f"[Operator mid-turn steer] {msg['text'].strip()}",
                               **({"unsigned": True} if msg.get("result") else {})})
            elif isinstance(msg, str) and msg.strip():
                landed.append({"role": "user", "content": f"[Operator mid-turn steer] {msg.strip()}"})
        return landed

    def append_landed(landed: list[dict]) -> None:
        for msg in landed:
            conversation.append(msg)
            if not msg.get("unsigned"):
                cfg.verified_texts.add(extract_message_text_content(msg.get("content")))

    # Background tool calls: a steer during a tool run releases it after the
    # grace period; its result lands later as an unsigned user message.
    background: list[dict] = []

    def collect_background() -> bool:
        """Append finished background results as unsigned messages. True if any landed."""
        landed_any = False
        for entry in list(background):
            if entry["thread"].is_alive():
                continue
            background.remove(entry)
            output = entry["holder"].get("output", "")
            seconds = max(0, int(time.monotonic() - entry["started"]))
            conversation.append({"role": "user", "unsigned": True, "content": (
                f"[Result of the call that went on in the background, after {seconds} s: "
                f"{entry['label']}]\n{output or '(no output)'}")})
            _grant_full_turn(cfg)
            landed_any = True
        return landed_any

    def run_one_call(c: dict) -> str:
        """Execute one tool call (hooks included); returns its output text."""
        refusal = None
        if cfg.tool_hook is not None:
            try:
                hook_res = cfg.tool_hook("before", c["name"], c["args"])
            except Exception:  # noqa: BLE001 - hooks are best-effort
                hook_res = None
            if isinstance(hook_res, dict) and hook_res.get("refusal"):
                refusal = str(hook_res["refusal"])
        if refusal is not None:
            return f"[Tool blocked by hook] {refusal}"
        if cfg.run_tool is None:
            return "Tools are off. Answer without calling tools."
        output = cfg.run_tool(c["name"], c["args"])
        if cfg.tool_hook is not None:
            try:
                hook_res = cfg.tool_hook("after", c["name"], c["args"],
                                         {"ok": True, "output": str(output)})
            except Exception:  # noqa: BLE001
                hook_res = None
            if isinstance(hook_res, dict) and hook_res.get("note"):
                output = f"{output}\n{hook_res['note']}"
        return str(output)

    def execute_call(c: dict) -> str | None:
        """Run one call, releasing it to the background if a steer arrives
        during the grace period. Returns the output, or None if backgrounded."""
        holder: dict = {}
        thread = threading.Thread(target=lambda: holder.__setitem__("output", run_one_call(c)),
                                  daemon=True)
        started = time.monotonic()
        thread.start()
        grace_deadline = started + cfg.tool_grace_ms / 1000.0
        steered = False
        while thread.is_alive() and not cfg.cancel.is_set():
            if cfg.steer_event.is_set():
                steered = True
                break
            thread.join(0.01)
        if not thread.is_alive():
            return holder.get("output", "")
        if not steered:
            thread.join()
            return holder.get("output", "")
        # Steer arrived: wait out the grace period, then release.
        remaining = grace_deadline - time.monotonic()
        if remaining > 0:
            thread.join(remaining)
        if not thread.is_alive():
            return holder.get("output", "")
        seconds = max(0, int(time.monotonic() - started))
        background.append({"call": c, "thread": thread, "holder": holder,
                           "started": started, "label": f"{c['name']}"})
        conversation.append({"role": "tool", "tool_call_id": c["id"], "name": c["name"],
                             "content": (f"Still running after {seconds} s. A message from the user "
                                         "came in, so this call goes on in the background. Do not start "
                                         "it again: its full result comes to you by itself, as a message. "
                                         "If nothing else is left to do until then, just end your reply.")})
        _emit(cfg, "tool_result", {"name": c["name"], "id": c["id"]})
        cfg.steer_event.clear()
        return None

    try:
        if cfg.timeout_ms:
            cfg.turn_deadline = time.monotonic() + cfg.timeout_ms / 1000.0
        append_landed(drain("start"))
        while steps < cfg.max_steps and not cfg.cancel.is_set():
            steps += 1
            collect_background()
            if cfg.compact_threshold_chars:
                comp = compact_conversation_if_needed(
                    conversation, protocol=cfg.provider,
                    threshold_chars=cfg.compact_threshold_chars)
                if comp["compacted"]:
                    _emit(cfg, "compacted", {"compactedCount": comp["compactedCount"],
                                             "beforeChars": comp["beforeChars"],
                                             "afterChars": comp["afterChars"]})
                    _emit(cfg, "status", "Context compacted.")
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
            if step.get("steered"):
                # Stopped mid-stream for a message: keep the partial answer as notes,
                # grant a fresh step budget, restore tools, and continue.
                cfg.steer_event.clear()
                notes = unfinished_answer_notes(step, min(
                    _ANSWER_NOTES_MAX_CHARS,
                    int((cfg.compact_threshold_chars or 32_000) * _ANSWER_NOTES_ROOM_SHARE)))
                if notes:
                    conversation.append({"role": "assistant", "content": notes})
                landed = drain("steer")
                append_landed(landed)
                if landed:
                    _grant_full_turn(cfg)
                steps = 0
                cycle_warnings = 0
                if tools_stripped:
                    tools_stripped = False
                    cfg.tools = original_tools
                continue
            if step["finish"] == "length":
                # Auto-continue: keep the partial answer, then ask the model to
                # continue seamlessly (ported from tesolo-agent.mjs).
                if consecutive_length_continuations >= 8 or steps >= cfg.max_steps:
                    raise ApiTurnError("Model stopped at the per-call token limit before emitting a reply or tool call.")
                consecutive_length_continuations += 1
                cut_names = [c["name"] for c in step["calls"] if c.get("name")][:4]
                had_cut_tools = bool(step["calls"])
                had_visible_text = bool(step["text"] and step["text"].strip())
                kept_thinking = cfg.provider != "anthropic" and bool(step.get("thinking") and step["thinking"].strip())
                if had_visible_text or kept_thinking:
                    if cfg.provider == "anthropic":
                        conversation.append({"role": "assistant",
                                             "content": [{"type": "text", "text": step["text"]}]})
                    else:
                        row = {"role": "assistant", "content": step["text"] or ""}
                        if kept_thinking:
                            row["reasoning_content"] = step["thinking"]
                        conversation.append(row)
                if had_cut_tools:
                    cont_prompt = (
                        "Your previous response hit the per-call output token limit while streaming tool call "
                        f"arguments{(' (' + ', '.join(cut_names) + ')') if cut_names else ''}, so no tool in that "
                        "incomplete batch ran. Continue immediately: emit the tool call(s) now, and split large "
                        "writes or multi-file batches into smaller calls so each call fits within the token limit.")
                elif had_visible_text:
                    cont_prompt = ("Your previous output hit the per-call output token limit. Continue seamlessly "
                                   "from where you left off without repeating already-written text or stopping early, "
                                   "and execute any remaining tool calls or steps now.")
                elif kept_thinking:
                    cont_prompt = ("Your previous output hit the generation token limit while thinking. Your "
                                   "reasoning so far is kept above. Continue from it without starting over, and emit "
                                   "the next tool call(s) or final answer now.")
                else:
                    cont_prompt = ("Your previous output hit the generation token limit while thinking before "
                                   "emitting a visible reply or tool call. Keep reasoning brief and emit the next "
                                   "tool call(s) or final answer now.")
                conversation.append({"role": "user", "content": cont_prompt})
                continue
            consecutive_length_continuations = 0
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
                # A background call that finished brings its result as a
                # message and the turn goes on; one still running is waited
                # for (or a steer breaks the wait).
                if collect_background():
                    steps = 0
                    cycle_warnings = 0
                    if tools_stripped:
                        tools_stripped = False
                        cfg.tools = original_tools
                    continue
                if background and not cfg.cancel.is_set():
                    collected = False
                    while background and not cfg.cancel.is_set() and not cfg.steer_event.is_set():
                        time.sleep(0.01)
                        if collect_background():
                            collected = True
                            break
                    if background and not cfg.steer_event.is_set():
                        continue
                    if collected:
                        # The result landed while waiting: go on with a fresh
                        # step budget, as when it landed at once.
                        steps = 0
                        cycle_warnings = 0
                        if tools_stripped:
                            tools_stripped = False
                            cfg.tools = original_tools
                        continue
                landed = drain("step")
                cfg.steer_event.clear()
                if landed:
                    # A message arrived with the last complete answer: keep going.
                    append_landed(landed)
                    _grant_full_turn(cfg)
                    steps = 0
                    cycle_warnings = 0
                    if tools_stripped:
                        tools_stripped = False
                        cfg.tools = original_tools
                    continue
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
            _emit(cfg, "step_answered", {"step": steps})
            landed = drain("step")
            cfg.steer_event.clear()
            if landed:
                # A message arrived before the batch started: do not run the
                # calls. Tool rows come first, then the landed messages.
                for c in step["calls"]:
                    conversation.append({"role": "tool", "tool_call_id": c["id"], "name": c["name"],
                                         "content": NOT_STARTED_TEXT})
                    _emit(cfg, "tool_result", {"name": c["name"], "id": c["id"]})
                append_landed(landed)
                _grant_full_turn(cfg)
                steps = 0
                cycle_warnings = 0
                if tools_stripped:
                    tools_stripped = False
                    cfg.tools = original_tools
                continue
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
                output = execute_call(c)
                if output is None:
                    # Released to the background; its row is already appended.
                    signature_history.append(sig)
                    continue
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
            landed = drain("step")
            cfg.steer_event.clear()
            if landed:
                append_landed(landed)
                _grant_full_turn(cfg)
        else:
            if steps >= cfg.max_steps:
                return {
                    "ok": False, "error": "max_steps_reached", "text": last_text,
                    "usage": total_usage, "steps": steps, "tool_calls": tool_calls,
                    "conversation": conversation, "step_timed_out": False,
                    "max_steps_reached": True,
                }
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

"""Standalone context budgeting, KV-cache-friendly block compaction, schema validation,
intra-turn reasoning carry-over, and bounded turn recovery for TESolo.

Pure standard library; zero dependency on TEHarness or external agent runtimes.
"""
from __future__ import annotations

import copy
from dataclasses import dataclass, field
import difflib
import hashlib
import json
import math
import re


# ---------------------------------------------------------------------------
# 0. Unified Onboarding & Compaction Budget (12,500 tokens / 30,000 bytes)
# ---------------------------------------------------------------------------

BYTES_PER_ONBOARDING_TOKEN = 2.4
MAX_ONBOARDING_TOKENS = 12500
MAX_ONBOARDING_BYTES = 30000
MAX_WORKSPACE_AGENTS_BYTES = 12288
MAX_ANCESTOR_AGENTS_BYTES = 65536


def _utf8_clip(text: str, max_bytes: int, *, marker: str = "\n[... truncated to onboarding budget ...]") -> str:
    if not isinstance(text, str) or max_bytes <= 0:
        return ""
    raw = text.encode("utf-8")
    if len(raw) <= max_bytes:
        return text
    marker_bytes = marker.encode("utf-8")
    if max_bytes <= len(marker_bytes) + 32:
        return raw[:max_bytes].decode("utf-8", "ignore").rstrip()
    keep = max_bytes - len(marker_bytes)
    clipped = raw[:keep].decode("utf-8", "ignore").rstrip()
    return (clipped + marker) if clipped else raw[:max_bytes].decode("utf-8", "ignore")


def deduplicate_markdown_sections(text: str, seen_hashes: set[str] | None = None) -> str:
    """Deduplicate top-level or `## ` markdown sections by stripped SHA-256 content digest."""
    if not isinstance(text, str):
        return ""
    cleaned = text.strip()
    if not cleaned:
        return ""
    seen = seen_hashes if seen_hashes is not None else set()
    whole_digest = hashlib.sha256(cleaned.encode("utf-8")).hexdigest()
    if whole_digest in seen:
        return ""
    parts = re.split(r"(?m)(?=^##\s+)", cleaned)
    if len(parts) <= 1:
        seen.add(whole_digest)
        return cleaned
    kept: list[str] = []
    for part in parts:
        chunk = part.strip()
        if not chunk:
            continue
        digest = hashlib.sha256(chunk.encode("utf-8")).hexdigest()
        if digest in seen:
            continue
        seen.add(digest)
        kept.append(part.rstrip())
    if not kept:
        return ""
    joined = "\n\n".join(kept).strip()
    seen.add(hashlib.sha256(joined.encode("utf-8")).hexdigest())
    return joined


def dedup_and_budget_sections(
    sections: list[tuple[str, str]],
    *,
    max_bytes: int = MAX_ONBOARDING_BYTES,
    reserve_bytes: int = 0,
) -> str:
    """Combine labeled onboarding sections with SHA-256 deduplication inside <= max_bytes."""
    avail = max(0, int(max_bytes) - max(0, int(reserve_bytes)))
    if avail <= 0:
        return ""
    seen: set[str] = set()
    deduped: list[tuple[str, str]] = []
    for label, raw_text in sections:
        body = deduplicate_markdown_sections(raw_text or "", seen)
        if not body:
            continue
        if label == "AGENTS.md":
            body = _utf8_clip(body, MAX_WORKSPACE_AGENTS_BYTES)
        entry = f"{label}\n{body}" if label else body
        deduped.append((label, entry))
    if not deduped:
        return ""
    sep_overhead = 2 * (len(deduped) - 1)
    total_bytes = sum(len(entry.encode("utf-8")) for _, entry in deduped) + sep_overhead
    if total_bytes <= avail:
        return "\n\n".join(entry for _, entry in deduped)

    # Fair allocation so large early blocks never starve later global/project rules.
    body_avail = max(0, avail - sep_overhead)
    sizes = [len(entry.encode("utf-8")) for _, entry in deduped]
    caps = list(sizes)
    remaining_budget = body_avail
    unresolved = set(range(len(deduped)))
    while unresolved:
        share = max(1, remaining_budget // len(unresolved))
        under = [idx for idx in unresolved if sizes[idx] <= share]
        if not under:
            for idx in unresolved:
                caps[idx] = share
            break
        for idx in under:
            caps[idx] = sizes[idx]
            remaining_budget = max(0, remaining_budget - sizes[idx])
            unresolved.remove(idx)
    rendered = [_utf8_clip(entry, cap) for (_, entry), cap in zip(deduped, caps) if cap > 0]
    rendered = [r for r in rendered if r]
    joined = "\n\n".join(rendered)
    return _utf8_clip(joined, avail)


# ---------------------------------------------------------------------------
# 1. Per-output observation budgeting
# ---------------------------------------------------------------------------

def output_budget(context_window: int | None, *, reserve_tokens: int = 8192,
                  min_chars: int = 4000, max_chars: int = 24000) -> int:
    """Choose a sensible single-tool character cap scaled to the model's context window."""
    if not context_window or context_window <= 0:
        return 12000
    usable_tokens = max(2048, context_window - reserve_tokens)
    # Keep a single tool result to at most ~10% of usable context (~3.2 chars/tok).
    budget = int(usable_tokens * 0.10 * 3.2)
    return max(min_chars, min(max_chars, budget))


def clip_tool_output(text: str, *, max_chars: int = 12000, head_ratio: float = 0.7) -> str:
    """Bound a single tool output while preserving both its start and end (summaries/exit codes)."""
    if not isinstance(text, str) or max_chars <= 0 or len(text) <= max_chars:
        return text
    if not 0.1 <= head_ratio <= 0.9:
        head_ratio = 0.7
    marker_reserve = 120
    if max_chars <= marker_reserve + 32:
        return text[:max_chars]
    body_budget = max_chars - marker_reserve
    head_len = int(body_budget * head_ratio)
    tail_len = body_budget - head_len
    omitted = len(text) - (head_len + tail_len)
    marker = (
        f"\n[... {omitted:,} characters omitted from tool output to preserve context; "
        f"request a narrower slice if needed ...]\n"
    )
    return text[:head_len] + marker + (text[-tail_len:] if tail_len else "")


# ---------------------------------------------------------------------------
# 2. KV-cache-friendly block compaction (hysteresis watermark + intact tool pairs)
# ---------------------------------------------------------------------------

def _is_tool_image_message(msg: dict) -> bool:
    if not isinstance(msg, dict) or msg.get("role") != "user":
        return False
    content = msg.get("content")
    if not isinstance(content, list) or not content:
        return False
    first = content[0]
    return (isinstance(first, dict) and first.get("type") == "text"
            and isinstance(first.get("text"), str)
            and first["text"].startswith("[Tool image output"))


def group_messages(messages: list[dict]) -> tuple[list[dict], list[list[dict]]]:
    """Split chat messages into (immutable prefix, complete conversational/tool batches).

    - Single-turn tool conversations keep [system, user] in prefix and group each
      assistant(+tool_calls) with its matching tool outputs atomically.
    - Multi-turn conversations keep only leading system messages in prefix and group
      each (user, assistant[+tool outputs]) turn atomically so dropping older turns
      never pairs an old prompt with a different reply or breaks role alternation.
    """
    if not messages:
        return [], []
    first_asst = next((i for i, m in enumerate(messages) if m.get("role") == "assistant"), -1)
    multi_turn = first_asst >= 0 and any(
        m.get("role") == "user" and not _is_tool_image_message(m)
        for m in messages[first_asst + 1:]
    )
    if multi_turn:
        at = 0
        while at < len(messages) and messages[at].get("role") == "system":
            at += 1
        prefix = list(messages[:at])
        batches: list[list[dict]] = []
        while at < len(messages):
            start = at
            if messages[at].get("role") == "user" and not _is_tool_image_message(messages[at]):
                at += 1
                while at < len(messages) and not (
                        messages[at].get("role") == "user" and not _is_tool_image_message(messages[at])):
                    at += 1
            else:
                role = messages[at].get("role")
                has_tc = role == "assistant" and bool(messages[at].get("tool_calls"))
                at += 1
                if has_tc:
                    while at < len(messages) and messages[at].get("role") == "tool":
                        at += 1
                    if at < len(messages) and _is_tool_image_message(messages[at]):
                        at += 1
            batches.append(list(messages[start:at]))
        return prefix, batches

    at = 0
    while at < len(messages) and messages[at].get("role") in ("system", "user"):
        at += 1
    prefix = list(messages[:at])
    batches: list[list[dict]] = []
    while at < len(messages):
        start = at
        msg = messages[at]
        role = msg.get("role")
        at += 1
        if role == "assistant" and msg.get("tool_calls"):
            while at < len(messages) and messages[at].get("role") == "tool":
                at += 1
            if at < len(messages) and _is_tool_image_message(messages[at]):
                at += 1
        batches.append(list(messages[start:at]))
    return prefix, batches


def _message_chars(msg: dict) -> int:
    total = 24  # per-message framing overhead
    content = msg.get("content")
    if isinstance(content, str):
        total += len(content)
    elif isinstance(content, list):
        for block in content:
            if isinstance(block, dict) and block.get("type") == "image_url":
                # Count image blocks by typical vision token cost (~1000 tokens), not base64 bytes.
                total += 3200
            elif isinstance(block, dict) and block.get("type") == "text" and isinstance(block.get("text"), str):
                total += len(block["text"]) + 16
            else:
                total += len(json.dumps(block, ensure_ascii=False, separators=(",", ":")))
    reason = msg.get("reasoning_content")
    if isinstance(reason, str):
        total += len(reason)
    calls = msg.get("tool_calls")
    if isinstance(calls, list):
        for call in calls:
            fn = call.get("function") if isinstance(call, dict) else None
            if isinstance(fn, dict):
                total += len(str(fn.get("name") or "")) + len(str(fn.get("arguments") or "")) + 32
    return total


def _tools_chars(tools: list[dict] | None) -> int:
    if not tools:
        return 0
    return len(json.dumps(tools, ensure_ascii=False, separators=(",", ":")))


def _summarize_omitted_batches(omitted: list[list[dict]], *, max_bytes: int = MAX_ONBOARDING_BYTES) -> dict:
    """Build a concise, strictly factual ledger of dropped batches (zero fabrication)."""
    counts: dict[str, int] = {}
    errors = 0
    user_notes = 0
    user_texts: list[str] = []
    for batch in omitted:
        for msg in batch:
            role = msg.get("role")
            if role == "user":
                user_texts.extend(_verbatim_user_texts(msg))
                user_notes += 1
            elif role == "assistant":
                for call in msg.get("tool_calls") or ():
                    fn = call.get("function") if isinstance(call, dict) else None
                    name = fn.get("name") if isinstance(fn, dict) else None
                    if isinstance(name, str) and name:
                        counts[name] = counts.get(name, 0) + 1
            elif role == "tool":
                raw = msg.get("content")
                body = raw if isinstance(raw, str) else ""
                if body.startswith(("Tool error", "Tool unavailable", '{"ok":false')):
                    errors += 1
    top = sorted(counts.items(), key=lambda kv: (-kv[1], kv[0]))[:12]
    summary_parts = [f"{name} x{n}" for name, n in top]
    if len(counts) > 12:
        summary_parts.append(f"+{len(counts) - 12} more")
    tools_desc = ", ".join(summary_parts) if summary_parts else "none"
    note = (
        f"[Context compacted: omitted {len(omitted)} earlier round(s)"
        f" (tools: {tools_desc}; errors: {errors}"
        + (f"; user messages: {user_notes}" if user_notes else "")
        + "). Continue from the latest observations below without repeating completed work.]"
    )
    if user_texts:
        header = "\n" + USER_VERBATIM_HEADER + "\n"
        budget = max(512, int(max_bytes) - len(note.encode("utf-8")) - len(header.encode("utf-8")))
        formatted = [f"--- user message {i} ---\n{t}" for i, t in enumerate(user_texts, 1)]
        joined_users = "\n".join(formatted)
        if len(joined_users.encode("utf-8")) > budget:
            per_item = max(256, budget // max(1, min(len(formatted), 12)))
            kept_rev: list[str] = []
            used = 0
            for idx in range(len(user_texts), 0, -1):
                clipped_t = _utf8_clip(user_texts[idx - 1], per_item, marker=" [... truncated ...]")
                block = f"--- user message {idx} ---\n{clipped_t}"
                b_len = len(block.encode("utf-8")) + (1 if kept_rev else 0)
                if used + b_len > budget and kept_rev:
                    break
                if used + b_len > budget:
                    block = _utf8_clip(block, budget, marker=" [... truncated ...]")
                    kept_rev.append(block)
                    break
                kept_rev.append(block)
                used += b_len
            joined_users = "\n".join(reversed(kept_rev))
        note = _utf8_clip(note + header + joined_users, max(512, int(max_bytes)))
    return {"role": "user", "content": note}


USER_VERBATIM_HEADER = "[User messages from the omitted rounds, verbatim, in order]"


def _verbatim_user_texts(msg: dict) -> list[str]:
    content = msg.get("content")
    if isinstance(content, str):
        text = content
    elif isinstance(content, list):
        text = "\n".join(b.get("text") for b in content
                         if isinstance(b, dict) and b.get("type") == "text" and isinstance(b.get("text"), str))
    else:
        return []
    if text.startswith("[Context compacted"):
        if USER_VERBATIM_HEADER not in text:
            return []
        body = text.split(USER_VERBATIM_HEADER, 1)[1]
        parts = body.split("\n--- user message ")
        out = []
        for part in parts[1:]:
            out.append(part.split(" ---\n", 1)[1] if " ---\n" in part else part)
        return out
    return [text] if text.strip() else []


@dataclass(frozen=True)
class CompactionResult:
    messages: list[dict]
    compacted: bool
    omitted_batches: int
    folded_outputs: int
    estimated_tokens: int
    ceiling: int


class ContextWindowManager:
    """KV-cache-friendly block compactor using high/low watermark hysteresis.

    Unlike 1-by-1 sliding windows (which mutate the message prefix on every hop
    and destroy llama-server's KV cache), this waits until estimated prompt tokens
    reach `trigger_ratio * ceiling`, then drops a contiguous chunk of oldest
    complete batches down to `target_ratio * ceiling` in a single event.
    """

    def __init__(
        self,
        context_window: int,
        *,
        reserve_tokens: int = 8192,
        safety_margin: int = 512,
        trigger_ratio: float = 0.88,
        target_ratio: float = 0.58,
        keep_recent_batches: int = 2,
        mode: str = "ledger",
        chars_per_token: float = 3.2,
        threshold_tokens: int | None = None,
    ):
        if type(context_window) is not int or context_window < 1024:
            raise ValueError("context_window must be an integer >= 1024.")
        if mode not in ("ledger", "block_drop"):
            raise ValueError("mode must be 'ledger' or 'block_drop'.")
        if not 0.2 <= target_ratio < trigger_ratio <= 1.0:
            raise ValueError("Require 0.2 <= target_ratio < trigger_ratio <= 1.0.")
        self.context_window = context_window
        self.reserve_tokens = reserve_tokens
        self.safety_margin = safety_margin
        self.trigger_ratio = trigger_ratio
        self.target_ratio = target_ratio
        self.threshold_tokens = threshold_tokens if type(threshold_tokens) is int and threshold_tokens >= 0 else None
        self.keep_recent_batches = max(1, int(keep_recent_batches))
        self.mode = mode
        self._chars_per_token = max(1.5, min(6.0, float(chars_per_token)))
        self.compactions = 0
        self.total_omitted_batches = 0

    @property
    def ceiling(self) -> int:
        return max(512, self.context_window - self.reserve_tokens - self.safety_margin)

    @property
    def high_watermark(self) -> int:
        if self.threshold_tokens:
            return min(self.threshold_tokens, self.ceiling)
        return int(self.ceiling * self.trigger_ratio)

    @property
    def low_watermark(self) -> int:
        if self.threshold_tokens:
            return int(self.high_watermark * self.target_ratio / self.trigger_ratio)
        return int(self.ceiling * self.target_ratio)

    def calibrate(self, messages: list[dict], tools: list[dict] | None, actual_prompt_tokens: int):
        """Refine char-to-token ratio using real server usage telemetry."""
        if type(actual_prompt_tokens) is not int or actual_prompt_tokens <= 0:
            return
        chars = sum(_message_chars(m) for m in messages) + _tools_chars(tools)
        if chars <= 0:
            return
        observed = chars / actual_prompt_tokens
        if 1.0 <= observed <= 8.0:
            # Smooth exponential moving average so a single anomalous turn doesn't skew estimation.
            self._chars_per_token = 0.5 * self._chars_per_token + 0.5 * observed

    def estimate_tokens(self, messages: list[dict], tools: list[dict] | None = None,
                        token_counter=None) -> int:
        if callable(token_counter):
            return int(token_counter(messages, tools))
        chars = sum(_message_chars(m) for m in messages) + _tools_chars(tools)
        return max(1, math.ceil(chars / self._chars_per_token))

    def prepare(
        self,
        messages: list[dict],
        tools: list[dict] | None = None,
        *,
        token_counter=None,
        force: bool = False,
    ) -> CompactionResult:
        """Return messages unchanged while below high watermark; block-compact otherwise."""
        ceiling = self.ceiling
        est = self.estimate_tokens(messages, tools, token_counter=token_counter)
        if not force and (self.threshold_tokens == 0 or est <= self.high_watermark):
            return CompactionResult(messages, False, 0, 0, est, ceiling)

        prefix, batches = group_messages(messages)
        if not batches:
            return CompactionResult(messages, False, 0, 0, est, ceiling)

        target = min(self.low_watermark, int(est * 0.65)) if force else self.low_watermark
        earlier = []
        if (batches[-1][0].get("role") == "user" and len(batches[-1]) > 1
                and self.estimate_tokens(prefix + batches[-1], tools, token_counter=token_counter) > self.high_watermark):
            active_prefix, rounds = group_messages(batches[-1])
            if rounds:
                earlier, batches = batches[:-1], rounds
                prefix.extend(active_prefix)
        n = len(batches)
        max_drop = max(0, n - self.keep_recent_batches)

        sys_bytes = sum(
            len(str(m.get("content") or "").encode("utf-8"))
            for m in prefix if isinstance(m, dict) and m.get("role") == "system"
        )
        ledger_budget = max(2048, MAX_ONBOARDING_BYTES - min(sys_bytes, MAX_ONBOARDING_BYTES - 2048))

        def render(drop_count: int, kept_batches: list[list[dict]]) -> list[dict]:
            out = list(prefix)
            if (earlier or drop_count) and self.mode == "ledger":
                out.append(_summarize_omitted_batches(earlier + batches[:drop_count], max_bytes=ledger_budget))
            for batch in kept_batches:
                out.extend(batch)
            return out

        # Step 1: Drop a contiguous chunk of oldest batches down to low_watermark (or ceiling).
        chosen_drop = 0
        best_msgs = render(0, batches) if earlier else messages
        best_est = self.estimate_tokens(best_msgs, tools, token_counter=token_counter) if earlier else est
        for drop in range(1, max_drop + 1):
            candidate = render(drop, batches[drop:])
            c_est = self.estimate_tokens(candidate, tools, token_counter=token_counter)
            chosen_drop, best_msgs, best_est = drop, candidate, c_est
            if c_est <= target:
                break

        # Step 2: If still above ceiling, allow dropping down to the single latest batch.
        if best_est > ceiling and max_drop < n - 1:
            for drop in range(max_drop + 1, n):
                candidate = render(drop, batches[drop:])
                c_est = self.estimate_tokens(candidate, tools, token_counter=token_counter)
                chosen_drop, best_msgs, best_est = drop, candidate, c_est
                if c_est <= ceiling:
                    break

        # Step 3: If even the kept recent batch(es) exceed ceiling, clip oversized tool observations.
        folded = 0
        if best_est > ceiling:
            kept = copy.deepcopy(batches[chosen_drop:])
            for limit in (8000, 4000, 1500, 512):
                trial = copy.deepcopy(kept)
                changed = 0
                for batch in trial:
                    for row in batch:
                        if row.get("role") == "tool" and isinstance(row.get("content"), str) and len(row["content"]) > limit:
                            row["content"] = clip_tool_output(row["content"], max_chars=limit)
                            changed += 1
                candidate = render(chosen_drop, trial)
                c_est = self.estimate_tokens(candidate, tools, token_counter=token_counter)
                best_msgs, best_est, folded = candidate, c_est, changed
                if c_est <= ceiling:
                    break

        chosen_drop += len(earlier)
        compacted = chosen_drop > 0 or folded > 0
        if compacted:
            self.compactions += 1
            self.total_omitted_batches += chosen_drop
        return CompactionResult(best_msgs, compacted, chosen_drop, folded, best_est, ceiling)


# ---------------------------------------------------------------------------
# 3. Pre-dispatch JSON-Schema parameter validator with actionable hints
# ---------------------------------------------------------------------------

def _matches_type(value, expected: str) -> bool:
    if expected == "string":
        return isinstance(value, str)
    if expected == "integer":
        return type(value) is int
    if expected == "number":
        return type(value) in (int, float) and math.isfinite(value)
    if expected == "boolean":
        return type(value) is bool
    if expected == "array":
        return isinstance(value, list)
    if expected == "object":
        return isinstance(value, dict)
    if expected == "null":
        return value is None
    return True


def _json_equal(a, b) -> bool:
    if (type(a) is bool) != (type(b) is bool):
        return False
    if isinstance(a, dict) and isinstance(b, dict):
        return a.keys() == b.keys() and all(_json_equal(a[k], b[k]) for k in a)
    if isinstance(a, list) and isinstance(b, list):
        return len(a) == len(b) and all(_json_equal(x, y) for x, y in zip(a, b))
    return a == b


def _validate_value(value, schema: dict, path: str, errors: list[str], *, depth: int = 0):
    if not isinstance(schema, dict) or depth > 8 or len(errors) >= 6:
        return
    if "anyOf" in schema and isinstance(schema["anyOf"], list):
        branch_errors = []
        for sub in schema["anyOf"]:
            sub_err: list[str] = []
            _validate_value(value, sub, path, sub_err, depth=depth + 1)
            if not sub_err:
                return
            branch_errors.append(sub_err[0])
        errors.append(f"{path}: value does not match any allowed schema ({'; '.join(branch_errors[:2])}).")
        return

    expected = schema.get("type")
    if isinstance(expected, str):
        if not _matches_type(value, expected):
            errors.append(f"{path}: expected {expected}, got {type(value).__name__}.")
            return
    elif isinstance(expected, list):
        if not any(_matches_type(value, t) for t in expected if isinstance(t, str)):
            errors.append(f"{path}: expected one of {expected}, got {type(value).__name__}.")
            return

    if "enum" in schema and isinstance(schema["enum"], list):
        if not any(_json_equal(value, choice) for choice in schema["enum"]):
            choices = schema["enum"]
            shown = ", ".join(repr(x) for x in choices[:12])
            if len(choices) > 12:
                shown += f", ... ({len(choices)} total)"
            errors.append(f"{path}: invalid value {value!r}; allowed: [{shown}].")
            return

    if isinstance(value, str):
        min_len = schema.get("minLength")
        max_len = schema.get("maxLength")
        if type(min_len) is int and len(value) < min_len:
            errors.append(f"{path}: string too short (minLength {min_len}).")
        if type(max_len) is int and len(value) > max_len:
            errors.append(f"{path}: string too long (maxLength {max_len}, got {len(value)}).")
        pattern = schema.get("pattern")
        if isinstance(pattern, str) and len(pattern) <= 256:
            try:
                if not re.search(pattern, value):
                    errors.append(f"{path}: string does not match required pattern.")
            except re.error:
                pass
    elif type(value) in (int, float):
        lo = schema.get("minimum")
        hi = schema.get("maximum")
        if type(lo) in (int, float) and value < lo:
            errors.append(f"{path}: value {value} < minimum {lo}.")
        if type(hi) in (int, float) and value > hi:
            errors.append(f"{path}: value {value} > maximum {hi}.")
    elif isinstance(value, list):
        min_i = schema.get("minItems")
        max_i = schema.get("maxItems")
        if type(min_i) is int and len(value) < min_i:
            errors.append(f"{path}: array needs at least {min_i} item(s), got {len(value)}.")
        if type(max_i) is int and len(value) > max_i:
            errors.append(f"{path}: array allows at most {max_i} item(s), got {len(value)}.")
        item_schema = schema.get("items")
        if isinstance(item_schema, dict):
            for idx, item in enumerate(value[:32]):
                _validate_value(item, item_schema, f"{path}[{idx}]", errors, depth=depth + 1)
                if len(errors) >= 6:
                    break
    elif isinstance(value, dict):
        props = schema.get("properties") if isinstance(schema.get("properties"), dict) else {}
        req = schema.get("required") if isinstance(schema.get("required"), list) else []
        for key in req:
            if key not in value:
                hint = ""
                ps = props.get(key)
                if isinstance(ps, dict) and isinstance(ps.get("enum"), list):
                    shown = ", ".join(repr(x) for x in ps["enum"][:6])
                    hint = f" (allowed: [{shown}{', ...' if len(ps['enum']) > 6 else ''}])"
                errors.append(f"{path}: missing required parameter {key!r}{hint}.")
        if schema.get("additionalProperties") is False:
            unknown = sorted(k for k in value if k not in props)
            if unknown:
                valid = ", ".join(sorted(props)[:12])
                errors.append(
                    f"{path}: unknown parameter(s) {', '.join(repr(k) for k in unknown[:5])}"
                    + (f" (valid: {valid})" if valid else "") + "."
                )
        for key, item in value.items():
            if key in props:
                _validate_value(item, props[key], f"{path}.{key}" if path != "arguments" else key,
                                errors, depth=depth + 1)
                if len(errors) >= 6:
                    break


def index_tool_schemas(functions: list[dict] | None) -> dict[str, dict]:
    """Build {tool_name: parameters_schema} from OpenAI-style function specs or catalog rows."""
    out: dict[str, dict] = {}
    for row in functions or ():
        if not isinstance(row, dict):
            continue
        if "function" in row and isinstance(row["function"], dict):
            fn = row["function"]
            name = fn.get("name")
            params = fn.get("parameters")
        else:
            name = row.get("name")
            params = row.get("inputSchema") or row.get("parameters")
        if isinstance(name, str) and name and isinstance(params, dict):
            out[name] = params
    return out


_NUMBER = re.compile(r"-?(?:0|[1-9][0-9]*)(?:\.[0-9]+)?(?:[eE][+-]?[0-9]+)?")


def _types_of(schema):
    """The types that a schema allows, or None when it does not say."""
    if not isinstance(schema, dict):
        return None
    if "type" in schema:
        kinds = schema["type"]
        return kinds if isinstance(kinds, list) else [kinds]
    ways = schema.get("anyOf") or schema.get("oneOf")
    if not isinstance(ways, list) or not ways:
        return None
    types = [_types_of(way) for way in ways]
    return None if None in types else [kind for group in types for kind in group]


def _no_constant(name):
    raise ValueError(name)


def _from_text(text, types):
    said = text.strip()
    if "boolean" in types and said in ("true", "false"):
        return said == "true"
    if "null" in types and said == "null":
        return None
    if ("integer" in types or "number" in types) and _NUMBER.fullmatch(said):
        number = float(said)
        if number.is_integer() and abs(number) < 2**53:
            return int(number)
        if "number" in types and math.isfinite(number) and not re.fullmatch(r"-?[0-9]+", said):
            return number
    if ("object" in types and said.startswith("{")) or ("array" in types and said.startswith("[")):
        try:
            return json.loads(said, parse_constant=_no_constant)
        except (ValueError, RecursionError):
            pass
    return text


def arguments_by_schema(value, schema, depth=0):
    """Some model servers write every value of a tool call as text: "line":"3" for an integer. A value is put into the
    type that the schema asks for when its text can mean nothing else. A field that may be text stays as it is, and so
    does text that does not fit: the check below then says what is wrong. TEHarness holds the same rules in
    server/lib/tool-arguments.mjs, and both are checked against one table (test_tool_arguments.json)."""
    if not isinstance(schema, dict) or depth > 8:
        return value
    types = _types_of(schema)
    if isinstance(value, str) and types and "string" not in types:
        value = _from_text(value, types)
    if isinstance(value, list) and isinstance(schema.get("items"), dict):
        return [arguments_by_schema(item, schema["items"], depth + 1) for item in value]
    if isinstance(value, dict) and isinstance(schema.get("properties"), dict):
        props = schema["properties"]
        return {key: arguments_by_schema(item, props[key], depth + 1) if key in props else item for key, item in value.items()}
    return value


def validate_tool_call(name: str, args, schemas: dict[str, dict]) -> list[str]:
    """Validate one tool call against known schemas, returning crisp actionable errors."""
    if not isinstance(name, str) or not name:
        return ["Missing tool name."]
    if schemas and name not in schemas:
        close = difflib.get_close_matches(name, list(schemas), n=3, cutoff=0.55)
        hint = f" Did you mean: {', '.join(close)}?" if close else ""
        return [f"Unknown tool {name!r}.{hint}"]
    if not isinstance(args, dict):
        return [f"{name}: arguments must be a JSON object."]
    if not schemas:
        return []
    errors: list[str] = []
    _validate_value(args, schemas[name], "arguments", errors)
    return errors


def format_batch_feedback(call_errors: list[tuple[int, str, list[str]]], *, max_chars: int = 1600) -> str:
    """Format multi-call validation errors while preserving original tool names."""
    lines = ["Tool validation error. No tool ran in this batch. Fix and retry:"]
    for idx, name, errs in call_errors:
        label = name or "(unnamed)"
        lines.append(f"- Call {idx} ({label}): " + " ".join(errs[:3]))
    text = "\n".join(lines)
    if len(text) > max_chars:
        text = text[: max_chars - 3] + "..."
    return text


# ---------------------------------------------------------------------------
# 4. Intra-turn reasoning carry-over & bounded recovery policy
# ---------------------------------------------------------------------------

def attach_turn_reasoning(assistant_msg: dict, reasoning: str, *,
                          preserve: bool = False, max_chars: int = 16000) -> dict:
    """Optionally attach intra-turn reasoning_content for models supporting preserve_reasoning."""
    msg = dict(assistant_msg)
    if preserve and isinstance(reasoning, str) and reasoning.strip():
        msg["reasoning_content"] = (
            reasoning if len(reasoning) <= max_chars else reasoning[:max_chars]
        )
    return msg


def strip_reasoning_for_history(messages: list[dict]) -> list[dict]:
    """Strip transient reasoning_content before persisting across user turns or archives."""
    cleaned: list[dict] = []
    for row in messages:
        if isinstance(row, dict) and "reasoning_content" in row:
            copy_row = dict(row)
            copy_row.pop("reasoning_content", None)
            cleaned.append(copy_row)
        else:
            cleaned.append(row)
    return cleaned


@dataclass
class TurnRecovery:
    """Bounded consecutive recovery budgets so models self-correct without infinite loops."""
    max_tool_corrections: int | None = 3
    max_empty_retries: int = 1
    max_length_retries: int | None = 1
    tool_corrections: int = field(default=0, init=False)
    empty_retries: int = field(default=0, init=False)
    length_retries: int = field(default=0, init=False)

    def record_valid_progress(self):
        self.tool_corrections = 0
        self.empty_retries = 0
        self.length_retries = 0

    def allow_tool_correction(self) -> bool:
        if self.max_tool_corrections is None:
            return True
        if self.tool_corrections >= self.max_tool_corrections:
            return False
        self.tool_corrections += 1
        return True

    def allow_empty_reply_retry(self, *, had_reasoning: bool, allow_silent: bool = False) -> str | None:
        if (not had_reasoning and not allow_silent) or self.empty_retries >= self.max_empty_retries:
            return None
        self.empty_retries += 1
        if had_reasoning:
            return (
                "Your previous response finished reasoning without emitting a visible answer or tool call. "
                "Emit the required tool call(s) or a concise final answer now."
            )
        return (
            "Your previous response contained no visible answer or valid tool call. "
            "Emit a valid tool call matching the tool schema or give a concise final answer now."
        )

    def allow_length_retry(
        self,
        *,
        had_visible_text: bool = False,
        had_truncated_tools: bool = False,
        cut_tool_names: tuple[str, ...] | list[str] = (),
        allow_continuation: bool = False,
    ) -> str | None:
        if not allow_continuation and (had_visible_text or had_truncated_tools):
            return None
        if self.max_length_retries is not None and self.length_retries >= self.max_length_retries:
            return None
        self.length_retries += 1
        if had_truncated_tools:
            named = [str(n).strip() for n in cut_tool_names if str(n).strip()]
            detail = f" ({', '.join(named[:4])})" if named else ""
            return (
                f"Your previous response hit the per-call output token limit while streaming tool call arguments{detail}, "
                "so no tool in that incomplete batch ran. Continue immediately: emit the tool call(s) now, and if writing "
                "large files or many files, split them into smaller calls or incremental patches so each call fits within "
                "the output token limit."
            )
        if had_visible_text:
            return (
                "Your previous output hit the generation token limit. Continue seamlessly from where you left off "
                "without repeating already-written text or stopping early, and execute any remaining tool calls or steps now."
            )
        return (
            "Your previous output hit the generation token limit while thinking before emitting a visible reply or tool call. "
            "Keep your reasoning brief and emit the next tool call(s) or a concise final answer now."
        )


def compact_worker_prompt(messages, tools, threshold, estimate):
    manager = ContextWindowManager(threshold, reserve_tokens=0, safety_margin=0,
                                   threshold_tokens=threshold)
    measured = estimate / manager.estimate_tokens(messages, tools)

    def count(rows, schemas):
        return math.ceil(manager.estimate_tokens(rows, schemas) * measured)

    return manager.prepare(messages, tools, token_counter=count).messages


if __name__ == "__main__":
    import sys
    json.dump(compact_worker_prompt(**json.load(sys.stdin)), sys.stdout,
              ensure_ascii=False, separators=(",", ":"), allow_nan=False)

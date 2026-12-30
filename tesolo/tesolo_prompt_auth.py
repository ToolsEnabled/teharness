"""Cryptographic prompt authentication for loopback OpenAI-compatible proxies.

Wire-compatible port of server/lib/prompt-auth.mjs:
  - Ephemeral 256-bit per-session HMAC-SHA256 key.
  - Canonical MAC (24 lowercase hex chars):
      HMAC_SHA256(seedBytes, f"{sid}|{turn}|{nonce}|{promptText}")[:24]
  - Loopback-only registration (POST /v1/auth/session) with {sid, seed_hex, ttl_s}.
  - Header: JSON {"v": 1, "sid": ..., "signatures": [{turn, nonce, mac, msg_index}]}.
  - Only verified (genuine user) messages are signed; anything else (tool
    results, compaction summaries) is omitted so the proxy quarantines it.
  - The seed never leaves this module's closure state and is never logged.
"""
from __future__ import annotations

import hashlib
import hmac
import json
import re
import secrets
import time
import urllib.error
import urllib.request
from urllib.parse import urlparse

PROMPT_AUTH_HEADER = "X-TE-Prompt-Auth"
DEFAULT_PROMPT_AUTH_TTL_S = 86400
ORIGIN_STATE_TTL_MS = 300_000

_SID_RE = re.compile(r"^[a-f0-9]{8,64}$")
_HEX_SEED_RE = re.compile(r"^[a-f0-9]{64}$")
_NONCE_RE = re.compile(r"^[A-Za-z0-9._-]{6,128}$")


def is_loopback_base_url(raw_url) -> bool:
    if not isinstance(raw_url, str) or not raw_url.strip():
        return False
    try:
        parsed = urlparse(raw_url.strip())
    except ValueError:
        return False
    if parsed.scheme not in ("http", "https"):
        return False
    host = (parsed.hostname or "").lower().strip("[]")
    return host in ("127.0.0.1", "localhost", "::1")


def resolve_auth_session_url(base_url: str) -> str:
    parsed = urlparse(str(base_url or "").strip())
    return f"{parsed.scheme}://{parsed.netloc}/v1/auth/session"


def extract_message_text_content(content) -> str:
    if content is None:
        return ""
    if isinstance(content, str):
        return content
    if isinstance(content, list):
        parts = []
        for item in content:
            if isinstance(item, str):
                parts.append(item)
            elif isinstance(item, dict) and isinstance(item.get("text"), str):
                parts.append(item["text"])
        return "\n".join(parts)
    return str(content)


def compute_prompt_mac(seed_bytes: bytes, sid: str, turn: int, nonce: str, prompt_text: str) -> str:
    payload = f"{sid}|{int(turn)}|{nonce}|{prompt_text or ''}"
    return hmac.new(seed_bytes, payload.encode("utf-8"), hashlib.sha256).hexdigest()[:24]


def build_prompt_auth_header(sid: str, signatures: list[dict]) -> str:
    return json.dumps({"v": 1, "sid": str(sid).strip().lower(), "signatures": list(signatures)})


MAX_REGISTRY_SESSIONS = 64


def persist_session_to_registry(*, registry_path, sid, seed_hex, created_at, expires_at) -> bool:
    """Mirror Node persistSessionToRegistry: atomic 0600 sessions.json, prune expired."""
    try:
        import os
        import tempfile

        reg_file = str(registry_path or "").strip() or os.path.join(
            os.path.expanduser("~"), ".teharness", "prompt-auth", "sessions.json")
        directory = os.path.dirname(reg_file)
        os.makedirs(directory, mode=0o700, exist_ok=True)
        try:
            os.chmod(directory, 0o700)
        except OSError:
            pass
        now = time.time()
        existing = {}
        try:
            with open(reg_file, encoding="utf-8") as fh:
                parsed = json.load(fh)
            if isinstance(parsed, dict) and isinstance(parsed.get("sessions"), dict):
                existing = parsed["sessions"]
        except Exception:
            existing = {}
        pruned = {}
        for key, value in existing.items():
            if (isinstance(value, dict) and _SID_RE.match(str(key))
                    and _HEX_SEED_RE.match(str(value.get("seed_hex") or ""))
                    and float(value.get("expires_at") or 0) > now):
                pruned[key] = value
        pruned[sid] = {"sid": sid, "seed_hex": seed_hex,
                       "created_at": created_at, "expires_at": expires_at}
        if len(pruned) > MAX_REGISTRY_SESSIONS:
            for drop in sorted(pruned, key=lambda k: float(pruned[k].get("created_at") or 0))[
                    : len(pruned) - MAX_REGISTRY_SESSIONS]:
                del pruned[drop]
        fd, tmp = tempfile.mkstemp(dir=directory, prefix=".sessions.", suffix=".tmp")
        try:
            with os.fdopen(fd, "w", encoding="utf-8") as fh:
                fh.write(json.dumps({"v": 1, "updated_at": now, "sessions": pruned}, indent=2) + "\n")
            os.chmod(tmp, 0o600)
            os.replace(tmp, reg_file)
            try:
                os.chmod(reg_file, 0o600)
            except OSError:
                pass
        except Exception:
            try:
                os.unlink(tmp)
            except OSError:
                pass
            return False
        return True
    except Exception:
        return False


class PromptAuthSession:
    """Per-session prompt-auth signer (mirrors createPromptAuthSession)."""

    def __init__(self, *, ttl_s: int = DEFAULT_PROMPT_AUTH_TTL_S,
                 persist_registry: bool = False, registry_path=None):
        self.sid = secrets.token_hex(8)
        self._seed_bytes = secrets.token_bytes(32)
        self.seed_hex = self._seed_bytes.hex()
        self.created_at = time.time()
        self.ttl_s = max(60, min(7 * 86400, int(ttl_s or DEFAULT_PROMPT_AUTH_TTL_S)))
        self.expires_at = self.created_at + self.ttl_s
        self._next_turn = 1
        self._signed_history: list[dict] = []  # ordered {turn, nonce, mac, prompt_text}
        self._origin_state: dict[str, tuple[str, float]] = {}
        self._persist_registry = bool(persist_registry)
        self._registry_path = registry_path
        self._registry_persisted = False

    def is_expired(self) -> bool:
        return time.time() >= self.expires_at - 30

    def ensure_registered(self, base_url: str, *, timeout: float = 4.0) -> dict:
        if not is_loopback_base_url(base_url):
            return {"ok": False, "skipped": True, "reason": "non_loopback"}
        try:
            session_url = resolve_auth_session_url(base_url)
            parsed = urlparse(session_url)
            origin_key = f"{parsed.scheme}://{parsed.netloc}"
        except ValueError:
            return {"ok": False, "skipped": True, "reason": "invalid_url"}
        prev = self._origin_state.get(origin_key)
        if prev and (time.time() * 1000 - prev[1]) < ORIGIN_STATE_TTL_MS:
            if prev[0] == "registered":
                return {"ok": True, "cached": True, "sid": self.sid}
            if prev[0] == "unsupported":
                return {"ok": False, "unsupported": True, "cached": True, "sid": self.sid}
        request = urllib.request.Request(
            session_url,
            data=json.dumps({"sid": self.sid, "seed_hex": self.seed_hex, "ttl_s": self.ttl_s}).encode("utf-8"),
            method="POST", headers={"content-type": "application/json"})
        try:
            with urllib.request.urlopen(request, timeout=max(0.5, timeout)) as resp:
                body = resp.read()
                confirmed = True
                if body:
                    try:
                        payload = json.loads(body.decode("utf-8", "ignore"))
                        if isinstance(payload, dict) and payload.get("ok") is False:
                            confirmed = False
                    except ValueError:
                        confirmed = False
                if confirmed:
                    self._origin_state[origin_key] = ("registered", time.time() * 1000)
                    if self._persist_registry and not self._registry_persisted:
                        self._registry_persisted = persist_session_to_registry(
                            registry_path=self._registry_path, sid=self.sid,
                            seed_hex=self.seed_hex, created_at=self.created_at,
                            expires_at=self.expires_at)
                    return {"ok": True, "registered": True, "sid": self.sid}
                self._origin_state[origin_key] = ("unsupported", time.time() * 1000)
                return {"ok": False, "unsupported": True, "status": resp.status, "sid": self.sid}
        except urllib.error.HTTPError as err:
            if err.code in (404, 405, 501):
                self._origin_state[origin_key] = ("unsupported", time.time() * 1000)
                return {"ok": False, "unsupported": True, "status": err.code, "sid": self.sid}
            return {"ok": False, "status": err.code, "sid": self.sid}
        except Exception as err:  # noqa: BLE001 - registration is best-effort
            return {"ok": False, "error": type(err).__name__, "sid": self.sid}

    def _get_or_sign(self, prompt_text: str, start: int = 0) -> tuple[dict, int]:
        for i in range(start, len(self._signed_history)):
            if self._signed_history[i]["prompt_text"] == prompt_text:
                return self._signed_history[i], i + 1
        turn = self._next_turn
        self._next_turn += 1
        nonce = secrets.token_hex(8)
        rec = {"turn": turn, "nonce": nonce,
               "mac": compute_prompt_mac(self._seed_bytes, self.sid, turn, nonce, prompt_text),
               "prompt_text": prompt_text}
        self._signed_history.append(rec)
        return rec, len(self._signed_history)

    def build_header_for_conversation(self, conversation: list[dict], verified_texts) -> str | None:
        """Sign only user messages whose text is in `verified_texts` (genuine user turns)."""
        if not conversation or not verified_texts:
            return None
        signatures = []
        search_idx = 0
        for msg_idx, msg in enumerate(conversation):
            if not isinstance(msg, dict) or msg.get("role") != "user":
                continue
            text = extract_message_text_content(msg.get("content"))
            if text not in verified_texts:
                continue
            sig, search_idx = self._get_or_sign(text, search_idx)
            signatures.append({"turn": sig["turn"], "nonce": sig["nonce"],
                               "mac": sig["mac"], "msg_index": msg_idx})
        if not signatures:
            return None
        return build_prompt_auth_header(self.sid, signatures)

    def get_public_info(self) -> dict:
        return {"sid": self.sid, "createdAt": self.created_at, "expiresAt": self.expires_at,
                "signedTurns": len(self._signed_history)}

    def __repr__(self) -> str:  # never expose the seed
        return f"PromptAuthSession(sid={self.sid!r}, signedTurns={len(self._signed_history)})"

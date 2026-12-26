"""Confirm a new model endpoint can produce a visible chat reply."""
import json
from urllib.error import URLError
from urllib.request import Request, urlopen

from . import VendorError


def verify_chat(endpoint):
    try:
        with urlopen(f"{endpoint}/models", timeout=10) as response:
            models = json.load(response)["data"]
        model = next(entry["id"] for entry in models if entry.get("id"))
        body = {"model": model, "messages": [{"role": "user", "content": "Reply with OK."}],
                "reasoning_effort": "none", "max_tokens": 64, "stream": False}
        req = Request(f"{endpoint}/chat/completions", data=json.dumps(body).encode(),
                      headers={"Content-Type": "application/json", "X-TE-Effort": "off"})
        with urlopen(req, timeout=120) as response:
            choice = json.load(response)["choices"][0]
        if not (choice["message"].get("content") or "").strip():
            raise VendorError(f"Model returned an empty chat reply (finish reason: {choice.get('finish_reason')})")
        return model
    except (OSError, URLError, ValueError, TypeError, KeyError, IndexError, StopIteration, AttributeError) as exc:
        raise VendorError(f"Model endpoint failed its first chat: {type(exc).__name__}: {exc}") from exc

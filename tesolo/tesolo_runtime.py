"""Private Instance Manager slot settings and runtime outcomes, materialized for standalone TESolo.

No inference, account or chat data is stored here. Each slot has one small receipt.
"""
from __future__ import annotations

import hashlib
import http.client
import json
import math
import os
from pathlib import Path
import subprocess
import tempfile
import time
from urllib.parse import urlsplit


PORTS = {18100: 0, 18110: 1, 18111: 2, 18112: 3, 18113: 4, 18114: 5, 18115: 6, 18116: 7, 18117: 8}
FAULTS = {
    "unreachable": "Could not reach the model server",
    "timeout": "The model server stopped responding",
    "stream": "The reply stream ended early",
    "launch": "The model did not start",
    "busy": "The GPU is busy",
    "backend": "The model server returned an error",
    "empty": "The server returned no visible reply",
    "invalid_stream": "The model server sent an invalid reply",
}


def private_port(url):
    try:
        p = urlsplit(str(url or ""))
        if (p.scheme in ("http", "https") and p.hostname in ("localhost", "127.0.0.1", "::1")
                and p.username is None and p.port in PORTS):
            return p.port
    except ValueError:
        pass
    return None


def runtime_dir():
    """Prefer standalone TESolo state root when configured/present; fall back to legacy path."""
    for key in ("TESOLO_STATE_ROOT", "QWEN4_STATE_ROOT"):
        base = os.environ.get(key, "").strip()
        if base:
            return Path(base) / "runtime"
    xdg = Path(os.environ.get("XDG_STATE_HOME") or "")
    solo = (xdg if xdg.is_absolute() else Path.home() / ".local/state") / "tesolo" / "runtime"
    return solo


def _read_checked(path, *, retries=3, delays=(0.03, 0.05, 0.07), retry_missing=False):
    """Read a JSON object with short retries against concurrent non-atomic rewrites.

    Returns ``(data_dict, False)`` on valid JSON, ``({}, False)`` when a non-retried
    file is genuinely absent, or ``({}, True)`` when reading failed transiently across retries.
    """
    attempts = max(0, int(retries))
    for attempt in range(attempts + 1):
        try:
            raw = path.read_text(encoding="utf-8")
            value = json.loads(raw)
            if isinstance(value, dict):
                return value, False
            return {}, False
        except FileNotFoundError:
            if not retry_missing:
                return {}, False
        except (OSError, ValueError, RecursionError):
            pass
        if attempt < attempts:
            time.sleep(delays[min(attempt, len(delays) - 1)])
    return {}, True


def _read(path, *, retries=3, delays=(0.03, 0.05, 0.07), retry_missing=False):
    data, _ = _read_checked(path, retries=retries, delays=delays, retry_missing=retry_missing)
    return data


def _slot_checked(port, *, retry_missing=False):
    if port not in PORTS:
        return {}, False
    slot = PORTS[port]
    rt = runtime_dir()
    path = rt / (f"colab-slot-{slot}.json" if slot else "desktop-slot-0.json")
    if slot == 0 and not path.exists() and (rt.parent / "desktop-slot-0.json").exists():
        path = rt.parent / "desktop-slot-0.json"
    current, transient = _read_checked(path, retry_missing=retry_missing)
    if transient:
        return {}, True
    if (not current or current.get("allocated_only") or current.get("active") is False
            or current.get("slot", slot) not in (slot, str(slot))
            or current.get("port", port) not in (port, str(port))):
        return {}, False
    return current, False


def _slot(port):
    current, _ = _slot_checked(port)
    return current


def allocated(port):
    current = _slot(port)
    if current.get("slot_released") or current.get("release_requested"):
        return False
    # The desktop manager binds windows to an active local slot. Only
    # managed cloud sessions have a provider session name.
    if port == 18100:
        return current.get("active") is True and current.get("target") == "desktop"
    return bool(current.get("session_name"))


def _unit_status(slot):
    xdg = Path(os.environ.get("XDG_STATE_HOME") or "")
    solo = (xdg if xdg.is_absolute() else Path.home() / ".local/state") / "tesolo" / "runtime"
    if runtime_dir() != solo:
        return ""
    try:
        result = subprocess.run(
            ["systemctl", "--user", "show", "-p", "ActiveState", "-p", "SubState",
             "-p", "ActiveEnterTimestampMonotonic",
             f"tesolo-colab-slot{slot}-tunnel.service"],
            stdin=subprocess.DEVNULL, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL,
            timeout=.75, text=True,
        )
        return result.stdout if result.returncode == 0 else ""
    except (OSError, subprocess.SubprocessError, UnicodeError):
        return ""


def tunnel_state(port):
    slot = PORTS.get(port)
    if not slot:
        return None
    current = _slot(port)
    if (current.get("transport") not in ("ssh_raw", "ssh_resumable_sse")
            or current.get("tunnel_port") != 18200-slot or not current.get("session_name")
            or current.get("slot_released") or current.get("release_requested")):
        return None
    fields = dict(line.split("=",1) for line in _unit_status(slot).splitlines() if "=" in line)
    if fields.get("ActiveState") == "activating" and fields.get("SubState") in (
            "auto-restart", "auto-restart-queued", "start", "start-pre"):
        return "restarting"
    if fields.get("ActiveState") == "active" and fields.get("SubState") == "running":
        try:
            start = int(fields.get("ActiveEnterTimestampMonotonic", 0)) / 1_000_000
            if start > 0 and 0 <= time.monotonic() - start < 20:
                return "starting"
        except ValueError:
            pass
        return "running"
    return None


def endpoint_health(port, timeout=2.0):
    """Differentiate a missing listener, a slow backend and a negative health response."""
    # Proxy health can cache a positive backend result across an SSH drop.
    tunnel = tunnel_state(port)
    if tunnel == "restarting":
        return "unready"
    # The supervisor sees an active process before SSH has opened the
    # forward. Don't accept a still-cached positive result across that gap.
    if tunnel == "starting" and _http_health(18200-PORTS[port], min(1., timeout)) != "up":
        return "unready"
    return _http_health(port, timeout)


def _http_health(port, timeout):
    conn = http.client.HTTPConnection("127.0.0.1", int(port), timeout=timeout)
    try:
        conn.request("GET", "/health")
        response = conn.getresponse()
        if response.status != 200:
            return "unready"
        payload = json.loads(response.read(1024*1024))
        if not isinstance(payload, dict) or payload.get("ok") is False:
            return "unready"
        return "up" if payload.get("ok") is True or payload.get("status") == "ok" else "unready"
    except TimeoutError:
        return "busy"
    except (ValueError, RecursionError):
        return "unready"
    except (http.client.HTTPException, OSError):
        return "down"
    finally:
        conn.close()


def allocation_status(port, *, retry_missing=False):
    """Return ``(allocation_key, transient_read_error)`` for active lease polling."""
    current, transient = _slot_checked(port, retry_missing=retry_missing)
    if transient:
        return None, True
    if not current or current.get("slot_released") or current.get("release_requested"):
        return None, False
    name = current.get("session_name") or current.get("allocation_id")
    if not name and port != 18100:
        return None, False
    return (port, name, current.get("allocation_id"), current.get("started_at"), current.get("target")), False


def allocation_key(port):
    """Identify one allocation across tunnel restarts without keeping credentials."""
    key, _ = allocation_status(port)
    return key


def wait_for_ready(port, *, check=endpoint_health, pause=time.sleep, notify=None):
    """Allow an existing service to reconnect. Only issue GETs, never replay a turn."""
    initial = allocation_key(port)
    delays = (.25, .5, 1, 2)
    if initial is not None:
        delays += (3, 4, 5, 5, 5)
    try:
        recovery = float(os.environ.get("QWEN_STREAM_RESUME_MAX_WAIT_S", "240"))
    except ValueError:
        recovery = 240
    if not math.isfinite(recovery):
        recovery = 240
    start = time.monotonic()
    grace = 30 if initial is not None else 6
    observed = False
    announced = 0
    scheduled = 0
    attempt = 0
    while True:
        elapsed = max(scheduled, time.monotonic()-start)
        if allocation_key(port) != initial:
            return "changed"
        if initial and PORTS.get(port) and (not attempt or observed or elapsed >= 20):
            status = tunnel_state(port)
            if status == "restarting":
                observed = True
                grace = min(max(30, recovery), elapsed + 30)
            elif status is None and observed:
                observed = False
                grace = 30
        if attempt >= len(delays) and not observed:
            break
        remaining = grace - max(scheduled,time.monotonic()-start)
        if remaining <= 0:
            break
        if observed and notify and elapsed >= announced+25:
            announced = elapsed
            notify(round(elapsed))
        delay = min(remaining, delays[attempt] if attempt < len(delays) else 5)
        attempt += 1
        scheduled += delay
        if pause(delay) is True:
            return "cancelled"
        if allocation_key(port) != initial:
            return "changed"
        state = check(port)
        if allocation_key(port) != initial:
            return "changed"
        if state in ("up", "busy"):
            return state
    return "unready"


def binding_problem(port, binding=None, *, current=None):
    """A slot number alone cannot identify the GPU currently serving a chat."""
    if current is None:
        current = _slot(port)
    binding = binding or {}
    if (current.get("allocation_id") and binding.get("allocation_id")
            and current["allocation_id"] != binding["allocation_id"]):
        return "changed"
    if current.get("release_requested") or binding.get("release_requested"):
        return "stopping"
    if current.get("slot_released") or binding.get("slot_released"):
        return "released"
    return None


def resolve_output_limit(port, binding=None):
    """Return the live preset and whether the window lost its allocation."""
    current = _slot(port)
    if binding_problem(port, binding, current=current):
        return None, True
    for record in (current.get("locked_preset_config"), current):
        if isinstance(record, dict):
            value = record.get("output_limit")
            if type(value) is int and 0 < value < 2**31:
                return value, False
    return None, False


def output_limit(port):
    """Resolve the live slot on each call, including new chats after a preset change."""
    return resolve_output_limit(port)[0]


def _path(port):
    return runtime_dir()/f"instance-outcome-{PORTS[port]}.json"


def _fingerprint(key):
    """Match a local slot without copying any provider identities to the receipt."""
    return hashlib.sha256(json.dumps(key, separators=(",", ":")).encode()).hexdigest()[:24] if key else "offline"


def last_failure(port):
    """Only enumerated causes and timestamps can appear in status."""
    if port not in PORTS:
        return None
    data = _read(_path(port))
    code, when = data.get("code"), data.get("at")
    if not isinstance(code, str) or code not in FAULTS or type(when) is not int or not 0 < when <= time.time()+60:
        return None
    if "allocation" in data:
        current = allocation_key(port)
        if current is not None and data["allocation"] != _fingerprint(current):
            return None
    result = {"slot": PORTS[port], "at": when, "code": code, "detail": FAULTS[code]}
    fixed = data.get("recovered_at")
    if type(fixed) is int and when <= fixed <= time.time()+60:
        result["recovered_at"] = fixed
    return result


def outcome(port, cause=None, *, expected=...):
    """Record a failure or a later successful reply. Diagnostics never interrupt a turn."""
    if port not in PORTS or (cause and cause not in FAULTS):
        return
    try:
        import fcntl
        path = _path(port)
        if not cause and not path.exists():
            return
        path.parent.mkdir(mode=0o700, parents=True, exist_ok=True)
        with (path.parent/".instance-outcomes.lock").open("a") as lock:
            fcntl.flock(lock, fcntl.LOCK_EX)
            current = allocation_key(port)
            if expected is not ... and current != expected:
                return
            now = int(time.time())
            if cause:
                data = {"code": cause, "at": now}
            else:
                data = last_failure(port)
                if not data or data.get("recovered_at"):
                    return
                data = {"code": data["code"], "at": data["at"], "recovered_at": now}
            data["allocation"] = _fingerprint(current)
            with tempfile.NamedTemporaryFile(mode="w", dir=path.parent, prefix=".outcome-", delete=False) as tmp:
                json.dump(data, tmp)
            os.replace(tmp.name, path)
    except (ImportError, OSError, ValueError):
        return


def _slot_usage_summary(rec: dict) -> tuple[str, int, int]:
    """Derive ('Ready'|'Busy'|'Sleeping', used_slots, total_slots) non-mutatingly from a slot record."""
    if not rec or rec.get("active") is False or rec.get("slot_released") or rec.get("release_requested"):
        total = max(1, int(rec.get("instance_slots") or rec.get("slots") or 1)) if isinstance(rec, dict) and rec else 1
        return "Sleeping", 0, total
    total = int(rec.get("max_slots") or rec.get("instance_slots") or rec.get("slots") or 1)
    total = max(1, total)
    used_raw = rec.get("busy_slots")
    if type(used_raw) is not int:
        used_raw = rec.get("bound_window_count")
    if type(used_raw) is not int:
        bw = rec.get("bound_windows") or rec.get("attached_windows")
        used_raw = len(bw) if isinstance(bw, list) else 0
    used = max(0, min(total, int(used_raw)))
    if rec.get("allocated_only") or rec.get("launch_active") or rec.get("reconnecting"):
        return "Busy", used, total
    state = "Busy" if used >= total else "Ready"
    return state, used, total


def inspect_available_instances() -> list[dict]:
    """Non-mutating snapshot of Desktop slot 0, Colab slots 1..8, and active TEGPU rental leases."""
    rt = runtime_dir()
    rows: list[dict] = []
    # 1. Desktop slot 0 + Colab slots 1..8
    for port, slot in sorted(PORTS.items(), key=lambda kv: kv[1]):
        fname = "desktop-slot-0.json" if slot == 0 else f"colab-slot-{slot}.json"
        slot_path = rt / fname
        if slot == 0 and not slot_path.exists() and (rt.parent / fname).exists():
            slot_path = rt.parent / fname
        raw = _read(slot_path, retries=1)
        state, used, total = _slot_usage_summary(raw)
        target = str(raw.get("target") or ("desktop" if slot == 0 else f"colab-{slot}")).strip()
        model = str(raw.get("model_id") or raw.get("model") or raw.get("model_family") or raw.get("preset_id") or "").strip()
        rows.append({
            "kind": "desktop" if slot == 0 else "colab",
            "slot": slot,
            "port": port,
            "id": "desktop" if slot == 0 else f"colab:{slot}",
            "label": "Desktop GPU" if slot == 0 else f"Colab slot {slot} ({target.upper()})",
            "model": model or ("Unknown model" if state != "Sleeping" else ""),
            "state": state,
            "used_slots": used,
            "total_slots": total,
            "active": state != "Sleeping",
        })
    # 2. Active TEGPU managed rental leases (non-mutating read)
    rental_dirs = []
    if os.environ.get("TEGPU_STATE_DIR", "").strip():
        rental_dirs.append(Path(os.environ["TEGPU_STATE_DIR"]).expanduser())
    xdg_state = os.environ.get("XDG_STATE_HOME", "").strip()
    st_base = Path(xdg_state).expanduser() if xdg_state.startswith("/") else Path.home() / ".local" / "state"
    rental_dirs.extend([st_base / "tegpu" / "leases", st_base / "tesolo" / "rentals", rt / "rentals"])
    seen_leases: set[str] = set()
    for rdir in rental_dirs:
        try:
            if not rdir.is_dir():
                continue
            files = sorted(rdir.glob("*.json"))
        except OSError:
            continue
        for fpath in files:
            rec = _read(fpath, retries=0)
            items = rec.get("leases") if isinstance(rec.get("leases"), list) else [rec]
            for item in items:
                if not isinstance(item, dict):
                    continue
                lid = str(item.get("lease_id") or item.get("id") or fpath.stem).strip()
                if not lid.startswith("tegpu-") or lid in seen_leases:
                    continue
                if item.get("released") or item.get("status") in ("terminated", "stopped", "released", "expired"):
                    continue
                seen_leases.add(lid)
                state, used, total = _slot_usage_summary(item)
                if item.get("status") in ("sleeping", "paused", "stopped"):
                    state = "Sleeping"
                elif item.get("status") in ("provisioning", "starting", "busy"):
                    state = "Busy"
                elif item.get("active") is not False and state == "Sleeping" and item.get("port"):
                    state = "Busy" if used >= total else "Ready"
                gpu_name = str(item.get("gpu") or item.get("target") or item.get("vendor") or "Rental GPU").strip()
                rows.append({
                    "kind": "rental",
                    "slot": None,
                    "port": item.get("port"),
                    "id": lid,
                    "label": f"{lid} ({gpu_name})",
                    "model": str(item.get("model") or item.get("model_id") or "").strip(),
                    "state": state,
                    "used_slots": used,
                    "total_slots": total,
                    "active": state != "Sleeping",
                })
    return rows

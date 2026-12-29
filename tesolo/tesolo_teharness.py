"""TEHarness bidirectional interop client and active standalone window registry."""
from __future__ import annotations

from datetime import datetime, timezone
import http.client
import json
import os
from pathlib import Path
import tempfile
import time
from urllib.parse import urlsplit

from tesolo_instance import DirectEndpoint, RentalEndpoint
import tesolo_runtime as runtime

DEFAULT_TEHARNESS_PORT = 45281
DEFAULT_TEHARNESS_URL = f"http://127.0.0.1:{DEFAULT_TEHARNESS_PORT}"
_LOOPBACK_HOSTS = frozenset({"127.0.0.1", "localhost", "::1"})


def hub_url() -> tuple[str, int, str]:
    """Return validated loopback (host, port, base_path) for the local TEHarness hub."""
    raw = (
        os.environ.get("TEHARNESS_HUB_URL")
        or os.environ.get("TESOLO_TEHARNESS_URL")
        or DEFAULT_TEHARNESS_URL
    ).strip()
    parts = urlsplit(raw)
    if parts.scheme != "http" or parts.username or parts.password or parts.query or parts.fragment:
        raise ValueError("TEHarness hub URL must be a local http://127.0.0.1:<port> URL.")
    host = (parts.hostname or "").strip().lower()
    if host not in _LOOPBACK_HOSTS:
        raise ValueError("TEHarness hub URL must target loopback (127.0.0.1, localhost, or ::1).")
    try:
        port = parts.port or DEFAULT_TEHARNESS_PORT
    except ValueError as exc:
        raise ValueError("Invalid TEHarness hub port.") from exc
    if not (1 <= int(port) <= 65535):
        raise ValueError("TEHarness hub port out of range.")
    base_path = parts.path.rstrip("/")
    return host, int(port), base_path


def _state_roots() -> list[Path]:
    roots: list[Path] = []
    env_dir = (os.environ.get("TEHARNESS_STATE_DIR") or "").strip()
    if env_dir:
        roots.append(Path(env_dir).expanduser())
    xdg = (os.environ.get("XDG_STATE_HOME") or "").strip()
    state_base = Path(xdg).expanduser() if xdg else (Path.home() / ".local" / "state")
    roots.append(state_base / "teharness")
    return roots


def read_operator_token() -> str:
    """Resolve the local TEHarness operator token without logging or exposing its value."""
    direct = (os.environ.get("TEHARNESS_OPERATOR_TOKEN") or "").strip()
    if direct:
        return direct
    for root in _state_roots():
        for name in ("operator.token", "operator-token"):
            candidate = root / name
            try:
                if candidate.is_file() and not candidate.is_symlink():
                    token = candidate.read_text(encoding="utf-8").strip()
                    if token:
                        return token
            except OSError:
                continue
    return ""


_HUB_RETRY_DELAYS_S = (0.3, 0.8, 1.5, 3.0, 5.0)
_HUB_RETRYABLE_STATUSES = frozenset({502, 503, 504})


def hub_post(path: str, payload: dict, *, timeout: float = 10.0, retry_delays=_HUB_RETRY_DELAYS_S, sleep_fn=time.sleep) -> dict:
    """POST JSON to the local TEHarness hub with Bearer operator token auth and restart-resilient retries."""
    host, port, base_path = hub_url()
    rel = "/" + path.lstrip("/")
    full_path = f"{base_path}{rel}" if base_path else rel
    body = json.dumps(payload, ensure_ascii=False).encode("utf-8")
    delays = tuple(retry_delays) if retry_delays is not None else ()
    raw = b""
    status = 0
    for attempt in range(len(delays) + 1):
        headers = {
            "Content-Type": "application/json",
            "Accept": "application/json",
            "Content-Length": str(len(body)),
        }
        # Re-read token on each attempt in case the hub restarted and refreshed its token.
        token = read_operator_token()
        if token:
            headers["Authorization"] = f"Bearer {token}"
        conn = http.client.HTTPConnection(host, port, timeout=timeout)
        try:
            conn.request("POST", full_path, body=body, headers=headers)
            resp = conn.getresponse()
            raw = resp.read(2 * 1024 * 1024)
            status = resp.status
        except (OSError, http.client.HTTPException) as exc:
            if attempt < len(delays):
                sleep_fn(delays[attempt])
                continue
            raise ValueError(
                f"Could not reach TEHarness on {host}:{port}. Start TEHarness first ({type(exc).__name__})."
            ) from None
        finally:
            try:
                conn.close()
            except Exception:
                pass
        if status in _HUB_RETRYABLE_STATUSES and attempt < len(delays):
            sleep_fn(delays[attempt])
            continue
        break
    parsed = None
    if raw:
        try:
            parsed = json.loads(raw.decode("utf-8", errors="replace"))
        except ValueError:
            parsed = None
    if status in (401, 403):
        raise ValueError("TEHarness rejected operator authentication. Check $TEHARNESS_STATE_DIR/operator.token.")
    if status < 200 or status >= 300:
        detail = ""
        if isinstance(parsed, dict):
            err = parsed.get("error") or parsed.get("message") or ""
            if isinstance(err, dict):
                err = err.get("message") or ""
            if isinstance(err, str) and err.strip():
                detail = f": {err.strip()[:240]}"
        raise ValueError(f"TEHarness {rel} returned HTTP {status}{detail}")
    if not isinstance(parsed, dict):
        raise ValueError(f"TEHarness {rel} returned a non-JSON response.")
    if parsed.get("ok") is False:
        err = parsed.get("error") or parsed.get("message") or "request declined"
        raise ValueError(f"TEHarness {rel}: {str(err)[:240]}")
    return parsed


def active_windows_dir(state_home: Path) -> Path:
    return Path(state_home) / "active-windows"


def extract_knowledge_config(response: dict) -> str | None:
    """Extract shared Knowledge config file path from a `/api/tesolo/join` response."""
    if not isinstance(response, dict):
        return None
    services = response.get("services")
    candidates = []
    if isinstance(services, dict) and "knowledgeConfig" in services:
        candidates.append(services.get("knowledgeConfig"))
    if "knowledgeConfig" in response:
        candidates.append(response.get("knowledgeConfig"))
    for raw in candidates:
        if isinstance(raw, str) and raw.strip():
            return raw.strip()
        if isinstance(raw, dict):
            for key in ("configFile", "configPath", "path", "config"):
                val = raw.get(key)
                if isinstance(val, str) and val.strip():
                    return val.strip()
    return None


def extract_fra_enabled(response: dict) -> bool:
    """Determine whether TEHarness shared services enable FRA on join."""
    if not isinstance(response, dict):
        return True
    services = response.get("services")
    if isinstance(services, dict):
        if "fraEnabled" in services:
            return bool(services["fraEnabled"])
        if "fra" in services:
            val = services["fra"]
            return bool(val.get("enabled", True)) if isinstance(val, dict) else bool(val)
    if "fraEnabled" in response:
        return bool(response["fraEnabled"])
    return True


def window_snapshot(app) -> dict:
    """Build a secret-free metadata snapshot of the active TESolo window."""
    book = getattr(app, "book", None)
    sid = getattr(book, "id", "") or ""
    window = getattr(app, "window", None)
    direct = getattr(app, "direct", None)
    rental = getattr(app, "rental", None)
    provider = getattr(app, "provider", None)
    agent = getattr(app, "agent", None)
    port_val = getattr(app, "port", None)

    if isinstance(port_val, DirectEndpoint):
        numeric_port = port_val.port
        endpoint_url = port_val.base_url
    elif isinstance(port_val, RentalEndpoint):
        numeric_port = port_val.port
        endpoint_url = f"http://127.0.0.1:{port_val.port}/v1"
    elif type(port_val) is int:
        numeric_port = port_val
        endpoint_url = f"http://127.0.0.1:{port_val}/v1"
    else:
        numeric_port = None
        endpoint_url = None

    slot_num = None
    if window is not None:
        slot_num = window.slot
    elif type(numeric_port) is int and not provider and not direct and not rental:
        slot_num = runtime.PORTS.get(numeric_port)

    alloc = getattr(app, "allocation", None)
    if window is not None and getattr(window, "allocation", None):
        alloc_id = window.allocation
    elif isinstance(alloc, tuple) and alloc:
        alloc_id = alloc[0] if isinstance(alloc[0], str) else None
    elif isinstance(alloc, str):
        alloc_id = alloc
    else:
        alloc_id = None

    if getattr(app, "persistent_effort", False):
        effort = "persistent"
    elif provider and agent is not None:
        effort = getattr(agent, "effort", None) or "auto"
    else:
        effort = getattr(app, "effort", "high")

    link = getattr(app, "teharness_link", None)
    lead_id = link.get("leadId") if isinstance(link, dict) else None
    lead_name = link.get("leadName") if isinstance(link, dict) else None
    controls = getattr(app, "controls", None)
    ctrl_state = getattr(controls, "state", {}) if controls is not None else {}

    display_fn = getattr(app, "display_model", None)
    model_label = display_fn() if callable(display_fn) else getattr(app, "model_label", getattr(app, "model", ""))
    book_prov = getattr(book, "provider", None) if book is not None else None
    thread_id = None
    if isinstance(book_prov, dict) and isinstance(book_prov.get("thread"), str) and book_prov["thread"].strip():
        thread_id = book_prov["thread"].strip()
    elif provider and agent is not None:
        agent_thread = getattr(agent, "thread", None)
        if isinstance(agent_thread, str) and agent_thread.strip():
            thread_id = agent_thread.strip()

    window_instance = None
    if window is not None or slot_num is not None:
        win_obj = {
            "slot": slot_num,
            "port": numeric_port,
            "target": getattr(window, "target", None) if window is not None else ("desktop" if slot_num == 0 else None),
            "origin": getattr(window, "origin", None) if window is not None else None,
            "window_token": getattr(window, "token", None) if window is not None else None,
            "allocation_id": alloc_id,
            "endpoint_url": endpoint_url,
            "model": getattr(app, "model", "") or "",
            "model_id": getattr(app, "model", "") or "",
            "output_limit": getattr(window, "output", None) if window is not None else None,
        }
        window_instance = {k: v for k, v in win_obj.items() if v is not None}

    return {
        "sid": sid,
        "pid": os.getpid(),
        "title": getattr(app, "chat_label", "") or "",
        "workspace": str(getattr(app, "tool_root", "") or ""),
        "provider": provider or ("direct" if direct else "rental" if rental else "local"),
        "command": getattr(agent, "command", None) if (provider and agent is not None) else None,
        "account": getattr(agent, "account", None) if (provider and agent is not None) else None,
        "threadId": thread_id,
        "model": getattr(app, "model", "") or "",
        "modelLabel": model_label or "",
        "effort": effort,
        "route": getattr(app, "route", "") or "",
        "port": numeric_port,
        "endpoint": endpoint_url,
        "slot": slot_num,
        "target": getattr(window, "target", None) if window is not None else None,
        "windowToken": getattr(window, "token", None) if window is not None else None,
        "allocationId": alloc_id,
        "hermesHome": str(window.home) if (window is not None and getattr(window, "home", None)) else None,
        "windowInstance": window_instance,
        "chatPath": str(book.path) if (book is not None and getattr(book, "path", None)) else None,
        "messageCount": len(getattr(book, "messages", ()) or ()),
        "toolsMode": getattr(app, "tool_mode", "on"),
        "apiOnly": bool(getattr(app, "api_only", True)),
        "knowledgeMode": getattr(app, "knowledge_mode", "on" if getattr(app, "knowledge_enabled", False) else "off"),
        "fraEnabled": bool(getattr(app, "fra_enabled", False)),
        "fleetEnabled": bool(ctrl_state.get("fleet") or getattr(app, "fleet_cli_enabled", False)),
        "teharnessLinked": bool(link),
        "leadId": lead_id,
        "leadName": lead_name,
        "updatedAt": datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ"),
    }


def write_active_window(app, state_home: Path) -> Path | None:
    """Atomically write `active-windows/<sid>.json` (0600); skipped in `--ephemeral` mode."""
    args = getattr(app, "args", None)
    if getattr(args, "ephemeral", False):
        return None
    book = getattr(app, "book", None)
    sid = getattr(book, "id", "") if book is not None else ""
    if not sid:
        return None
    directory = active_windows_dir(state_home)
    tmp_path: str | None = None
    try:
        directory.mkdir(parents=True, exist_ok=True, mode=0o700)
        try:
            os.chmod(directory, 0o700)
        except OSError:
            pass
        target = directory / f"{sid}.json"
        if target.is_symlink():
            return None
        payload = window_snapshot(app)
        with tempfile.NamedTemporaryFile(
            dir=directory, prefix=f".{sid}-", suffix=".tmp", mode="w", encoding="utf-8", delete=False
        ) as fp:
            tmp_path = fp.name
            os.chmod(tmp_path, 0o600)
            json.dump(payload, fp, indent=2, sort_keys=True)
            fp.write("\n")
        os.replace(tmp_path, target)
        tmp_path = None
        return target
    except OSError:
        return None
    finally:
        if tmp_path:
            try:
                os.unlink(tmp_path)
            except OSError:
                pass


def remove_active_window(sid: str | None, state_home: Path, *, remove_docked: bool = False) -> None:
    """Remove `active-windows/<sid>.json` (and optionally `<sid>.docked.json`)."""
    if not sid:
        return
    directory = active_windows_dir(state_home)
    for suffix in ((".json", ".docked.json") if remove_docked else (".json",)):
        path = directory / f"{sid}{suffix}"
        try:
            path.unlink(missing_ok=True)
        except OSError:
            pass


def poll_docked_marker(app, state_home: Path) -> dict | None:
    """Check `<sid>.docked.json`; if present, preserve GPU lease and consume marker."""
    args = getattr(app, "args", None)
    if getattr(args, "ephemeral", False):
        return None
    book = getattr(app, "book", None)
    sid = getattr(book, "id", "") if book is not None else ""
    if not sid:
        return None
    directory = active_windows_dir(state_home)
    marker = directory / f"{sid}.docked.json"
    try:
        if not marker.is_file() or marker.is_symlink():
            return None
        raw = marker.read_text(encoding="utf-8")
    except OSError:
        return None
    try:
        data = json.loads(raw) if raw.strip() else {}
    except ValueError:
        data = {}
    if not isinstance(data, dict):
        data = {}
    window = getattr(app, "window", None)
    if window is not None:
        window.skip_stop_on_release = True
    remove_active_window(sid, state_home, remove_docked=True)
    return data


def join_teharness(app, state_home: Path) -> dict:
    """POST `/api/tesolo/join` to link this TESolo window to shared TEHarness services."""
    payload = {
        **window_snapshot(app),
        "mode": "linked",
    }
    return hub_post("/api/tesolo/join", payload)


def detach_teharness(app, state_home: Path) -> dict:
    """POST `/api/tesolo/detach` to unlink this TESolo window while keeping it open in SOLO mode."""
    book = getattr(app, "book", None)
    sid = getattr(book, "id", "") if book is not None else ""
    link = getattr(app, "teharness_link", None)
    payload = {
        "sid": sid,
        "pid": os.getpid(),
        "leadId": link.get("leadId") if isinstance(link, dict) else None,
        "workspace": str(getattr(app, "tool_root", "") or ""),
    }
    return hub_post("/api/tesolo/detach", payload)


def dock_teharness(app, state_home: Path) -> dict:
    """POST `/api/tesolo/dock` to hand this session and any GPU lease to TEHarness and exit cleanly."""
    book = getattr(app, "book", None)
    if book is not None and getattr(book, "root", None) and getattr(book, "_pending", None):
        book._flush()
    payload = {
        **window_snapshot(app),
        "mode": "dock",
        "messages": list(getattr(book, "messages", ()) or ()),
        "providerSession": getattr(book, "provider", None) if book is not None else None,
    }
    resp = hub_post("/api/tesolo/dock", payload)
    window = getattr(app, "window", None)
    if window is not None:
        window.skip_stop_on_release = True
    sid = getattr(book, "id", "") if book is not None else ""
    remove_active_window(sid, state_home, remove_docked=True)
    return resp

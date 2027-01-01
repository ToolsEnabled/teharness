#!/usr/bin/python3
"""ToolsEnabled Agent Launcher in-terminal TUI modal, 4-Step Cascade & Shared GPU Instance Controller.

Provides a native TEHarness-themed floating terminal TUI modal (plus clean
non-interactive CLI/JSON modes) implementing the 4-step cascade:
  1. Choose GPU Card (or race multiple Colab GPUs):
       - Local GPU (configured via ~/.config/tegpu/local-gpus.json or detected)
       - Colab T4 High-RAM (15 GB VRAM / 51 GB RAM)
       - Colab L4 (24 GB VRAM / 53 GB RAM)
       - Colab A100 40GB Standard (40 GB VRAM / 83.5 GB RAM)
       - Colab A100 80GB High-RAM (80 GB HBM2e / 167 GB RAM)
       - Colab G4 RTX PRO 6000 Blackwell (96 GB VRAM / 96-176 GB RAM)
       - Colab H100 Hopper (80 GB HBM3 / 176 GB RAM)
  2. Choose Base Model:
       - Qwen4-35B-A3B (Fast · LoRAs · 1M)
       - Qwen3.8-Flash-Next (125B-A6B + 51B PLE · Deep Brain)
  3. Choose Instance Slots (`instance_slots`, distinct from per-instance `subagents`):
       - Number of separate TESolo windows/instances sharing ONE loaded GPU model & locked-in preset
         (e.g., 1, 2, 3, 4, 6, 8 windows — zero extra CU/hr, weights loaded once!).
  4. Pick among Hand-Crafted Presets matching `(GPU, Base Model, Instance Slots)`:
       - Or 1-click Attach this window directly to an active Colab GPU slot with free instance slots,
         inheriting its locked-in shared preset with ZERO restart and ZERO extra CU/hr!
  5. Live GPU VRAM, Host RAM, est. tok/s, quality %, 2-tier crash warnings, in-place `/model`
     live-card switcher (with attached-window shrink protection), and atomic window persistence.
"""
from __future__ import annotations

import argparse
import base64
try:
    import fcntl
except ImportError:
    fcntl = None  # type: ignore[assignment]
import hashlib
import importlib.util
import json
import os
import re
import select
import shutil
import signal
import subprocess
import sys
import tempfile
try:
    import termios
except ImportError:
    termios = None  # type: ignore[assignment]
import textwrap
import threading
import time
try:
    import tty
except ImportError:
    tty = None  # type: ignore[assignment]
import unicodedata
import urllib.request
from pathlib import Path

if hasattr(os, 'umask'):
    os.umask(0o077)


def _resolve_user_home() -> Path:
    return Path.home()


def _load_local_gpu_overlay(home_dir: Path) -> dict:
    import stat as _stat
    candidates = []
    custom = os.environ.get("TEGPU_LOCAL_GPUS_CONFIG", "").strip()
    if custom:
        candidates.append(Path(custom).expanduser())
    candidates.append(home_dir / ".config/tegpu/local-gpus.json")
    for p in candidates:
        try:
            info = p.lstat()
            if _stat.S_ISLNK(info.st_mode) or (hasattr(os, 'getuid') and (info.st_uid != os.getuid() or info.st_mode & 0o077)):
                continue
            data = json.loads(p.read_text(encoding="utf-8"))
            if isinstance(data, dict):
                return data
        except (OSError, ValueError):
            continue
    return {}


HOME = _resolve_user_home()
_LOCAL_OVERLAY = _load_local_gpu_overlay(HOME)
_LOCAL_GPU_ENTRY = (
    _LOCAL_OVERLAY.get("local_gpus")[0]
    if isinstance(_LOCAL_OVERLAY.get("local_gpus"), list) and _LOCAL_OVERLAY.get("local_gpus")
    and isinstance(_LOCAL_OVERLAY.get("local_gpus")[0], dict)
    else {}
)
_LOCAL_CTRL = _LOCAL_GPU_ENTRY.get("controller") if isinstance(_LOCAL_GPU_ENTRY.get("controller"), dict) else {}
LOCAL_GPU_TITLE = str(_LOCAL_GPU_ENTRY.get("label") or _LOCAL_GPU_ENTRY.get("gpu_name") or "Local GPU")
LOCAL_GPU_COMPACT = str(_LOCAL_GPU_ENTRY.get("compact_title") or LOCAL_GPU_TITLE)

IM_STATE_ROOT = Path(os.environ.get("TEGPU_STATE_ROOT") or (HOME / ".local/share/tegpu"))
DEFAULT_STATE_HOME = IM_STATE_ROOT / "state/local-gpu"
SSH_KEY = Path(str(_LOCAL_CTRL.get("ssh_key") or (HOME / ".ssh/id_ed25519")))
KNOWN_HOSTS = Path(str(_LOCAL_CTRL.get("known_hosts") or (HOME / ".ssh/known_hosts")))
DESKTOP_SSH_TARGET = str(_LOCAL_CTRL.get("ssh_target") or "")
DESKTOP_MANAGER = str(_LOCAL_CTRL.get("remote_manager") or "")
_COLAB_MGR_ENV = os.environ.get("TEGPU_COLAB_MANAGER", "").strip()
SURFACE_COLAB_MANAGER = Path(_COLAB_MGR_ENV).expanduser() if _COLAB_MGR_ENV else (IM_STATE_ROOT / "colab" / "colab_manager.py")
# One Colab manager serves every client when a remote controller overlay is configured.
# Setting TESOLO_COLAB_MANAGER=local forces the computer-local manager.
COLAB_MANAGER_MODE = (
    "local"
    if (str(os.environ.get("TESOLO_COLAB_MANAGER") or "").strip().lower() == "local" or not DESKTOP_SSH_TARGET)
    else "desktop"
)
DESKTOP_REMOTE_MANAGER = str(_LOCAL_CTRL.get("remote_wrapper") or "")
DESKTOP_REMOTE_ROOT = str(_LOCAL_CTRL.get("remote_root") or "")
DESKTOP_BACKEND_UNIT = str(_LOCAL_CTRL.get("backend_unit") or "te-local-backend.service")
DESKTOP_PROXY_UNIT = str(_LOCAL_CTRL.get("proxy_unit") or "te-local-proxy.service")
DESKTOP_TUNNEL_UNIT = str(_LOCAL_CTRL.get("tunnel_unit") or "te-local-tunnel.service")


def _use_native_local_runner() -> bool:
    """True when no SSH Desktop controller overlay is configured, so slot 0 uses the native local GPU runner."""
    return not bool(DESKTOP_SSH_TARGET)


def _local_runner_module():
    if __package__:
        from . import tegpu_local_runner as _lr
    else:
        import tegpu_local_runner as _lr
    return _lr


def _native_local_said(timeout: float = 2.0) -> dict | None:
    """Inspect a running native local GPU server (llama-server, Ollama, or OpenAI-compatible on 127.0.0.1)."""
    if is_simulate_mode():
        return None
    lr = _local_runner_module()
    st = lr.load_state()
    probe_port = None
    engine = None
    gpu_obj = None
    ctx_val = 0
    slots_val = 0
    preset_id = ""
    if isinstance(st, dict) and isinstance(st.get("port"), int):
        managed = bool(st.get("managed"))
        pid = st.get("pid")
        alive = (not managed) or (isinstance(pid, int) and lr.pid_alive(pid))
        if alive:
            probe_port = int(st["port"])
            engine = st.get("engine")
            gpu_obj = st.get("gpu") if isinstance(st.get("gpu"), dict) else None
            ctx_val = int(st.get("ctx") or 0)
            slots_val = int(st.get("slots") or 0)
            preset_id = str(st.get("preset_id") or "")
    if probe_port is not None:
        pr = lr.probe_endpoint(probe_port, timeout=timeout)
        if pr.get("ok"):
            models = pr.get("models") or []
            model_id = (models[0] if models else None) or str((st or {}).get("served_model") or (st or {}).get("model") or "")
            if model_id:
                preset = lr.select_local_preset(gpu_obj)
                eff_slots = max(1, slots_val or int(preset["slots"]))
                eff_ctx = ctx_val or int(preset["ctx"])
                return {
                    "model": model_id,
                    "model_family": "local",
                    "model_label": model_id,
                    "port": probe_port,
                    "endpoint_url": pr["endpoint_url"],
                    "engine": engine or "local",
                    "slots": eff_slots,
                    "instance_slots": eff_slots,
                    "ctx": eff_ctx,
                    "per_instance_ctx": eff_ctx // eff_slots,
                    "preset_id": preset_id or preset["id"],
                    "gpu_label": lr.describe_gpu(gpu_obj) if gpu_obj else LOCAL_GPU_COMPACT,
                    "native_local": True,
                }
    running = lr.detect_running_servers(ports=[DESKTOP_PORT, *lr.COMMON_OPENAI_PORTS], timeout=min(timeout, 1.5))
    for srv in running:
        models = srv.get("models") or []
        if not models:
            continue
        gpus = lr.detect_local_gpus()
        primary = lr.select_primary_gpu(gpus)
        preset = lr.select_local_preset(primary)
        eff_slots = max(1, int(preset["slots"]))
        eff_ctx = int(preset["ctx"])
        return {
            "model": models[0],
            "model_family": "local",
            "model_label": models[0],
            "port": int(srv["port"]),
            "endpoint_url": srv["endpoint_url"],
            "engine": srv.get("engine") or "openai-compatible",
            "slots": eff_slots,
            "instance_slots": eff_slots,
            "ctx": eff_ctx,
            "per_instance_ctx": eff_ctx // eff_slots,
            "preset_id": preset["id"],
            "gpu_label": lr.describe_gpu(primary) if primary else LOCAL_GPU_COMPACT,
            "native_local": True,
        }
    return None
# Commands that only read; their mirror refresh may be skipped when a refresh happened moments ago.
_READ_ONLY_MANAGER_COMMANDS = ("status", "pricing", "transport-status")
# Slot records copied from the Desktop manager (paths relative to the Colab state root).
_COLAB_MIRROR_FILES = (
    "runtime/colab-slot-1.json",
    "runtime/colab-slot-2.json",
    "runtime/launch-active-slot-1.json",
    "runtime/launch-active-slot-2.json",
    "runtime/launch-active.json",
    "colab-instances/active_colab_instance.json",
)
_CLI_DIR = str(Path(__file__).resolve().parent)
if _CLI_DIR not in sys.path:
    sys.path.insert(0, _CLI_DIR)
from im_bindings import (
    BindingChanged as _WindowChanged, binding_revision as _binding_revision,
    write_binding_records as _write_binding_records, launch_pid_matches, launch_process_start,
    launch_snapshot, window_records,
)
from im_prefill import (
    G4_VRAM_GIB,
    colab_dynamic_cache_ram_gib,
    estimate_stock_llama_throughput,
    g4_draft_cache_gib,
    g4_draft_fits,
    long_context_workspace_gib,
    qwen4_colab_peak_burst_gib,
    qwen4_colab_steady_overhead_gib,
    qwen4_draft_vram_gib,
    qwen4_kv_kib_per_tok,
    qwen4_qsa_idx_kib_per_tok,
    qwen4_tgt_n_seq,
    stock_llama_kv_type,
)
LIVE_COLAB_STATE_ROOT = IM_STATE_ROOT / "state/colab-direct"

_SIMULATE_MODE: bool = False
_SIMULATE_STATE_ROOT: Path | None = None


def is_simulate_mode() -> bool:
    """True when running in hermetic simulation mode (--test-simulate-race/--test-simulate-reuse/QWEN4_TEST_SIMULATE=1)."""
    if _SIMULATE_MODE:
        return True
    return str(os.environ.get("QWEN4_TEST_SIMULATE", "")).strip().lower() in ("1", "true", "yes", "on")


def enable_simulate_mode(state_home: Path) -> Path:
    """Lock process into 100% hermetic simulation mode with QWEN4_STATE_ROOT bound inside state_home/sim-state."""
    global _SIMULATE_MODE, _SIMULATE_STATE_ROOT
    _SIMULATE_MODE = True
    os.environ["QWEN4_TEST_SIMULATE"] = "1"
    sim_sr = (Path(state_home) / "sim-state").resolve()
    (sim_sr / "runtime").mkdir(parents=True, exist_ok=True)
    _SIMULATE_STATE_ROOT = sim_sr
    os.environ["QWEN4_STATE_ROOT"] = str(sim_sr)
    return sim_sr


def colab_state_root() -> Path:
    """Return active Colab runtime state root; in simulate mode NEVER returns LIVE_COLAB_STATE_ROOT."""
    if is_simulate_mode():
        if _SIMULATE_STATE_ROOT is not None:
            return _SIMULATE_STATE_ROOT
        env_sr = str(os.environ.get("QWEN4_STATE_ROOT") or "").strip()
        if env_sr:
            cand = Path(env_sr).resolve()
            if cand != LIVE_COLAB_STATE_ROOT.resolve():
                (cand / "runtime").mkdir(parents=True, exist_ok=True)
                return cand
        fb = (Path("/tmp") / f"tesolo-sim-state-{os.getpid()}").resolve()
        (fb / "runtime").mkdir(parents=True, exist_ok=True)
        return fb
    return Path(os.environ.get("QWEN4_STATE_ROOT") or str(LIVE_COLAB_STATE_ROOT))


def _simulate_manager_response(
    args: list[str],
    *,
    launch_id: str = "",
    on_progress=None,
    cancel_event: threading.Event | None = None,
) -> dict:
    """100% hermetic in-process Colab/Desktop manager simulator (ZERO subprocess, ZERO systemctl, ZERO live STATE_DIR)."""
    sr = colab_state_root()
    rt = sr / "runtime"
    rt.mkdir(parents=True, exist_ok=True)
    sub = str(args[0]).strip().lower() if args else "status"

    def _opt(flag: str, default: str = "") -> str:
        for i, tok in enumerate(args):
            if tok == flag and i + 1 < len(args):
                return str(args[i + 1])
            if tok.startswith(flag + "="):
                return tok.split("=", 1)[1]
        return default

    def _emit(stage: str, pct: int, msg: str, extra: dict | None = None) -> None:
        if on_progress is None:
            return
        if cancel_event is not None and cancel_event.is_set():
            return
        info = {"stage": stage, "pct": pct, "message": msg}
        if isinstance(extra, dict):
            info.update(extra)
        try:
            on_progress(stage, pct, msg, info)
        except TypeError:
            on_progress(stage, pct, msg)

    def _sleep_cancellable(sec: float) -> bool:
        end = time.monotonic() + sec
        while time.monotonic() < end:
            if cancel_event is not None and cancel_event.is_set():
                return True
            time.sleep(min(0.02, max(0.0, end - time.monotonic())))
        return bool(cancel_event is not None and cancel_event.is_set())

    def _sim_bound_windows(rec: dict) -> list[dict]:
        raw_bw = rec.get("attached_windows")
        if isinstance(raw_bw, list):
            return [w for w in raw_bw if isinstance(w, dict)]
        return []

    def _enrich_sim_slot(d: dict, sn: int) -> dict:
        out_d = dict(d)
        is_act = bool(out_d.get("active") or out_d.get("session_name"))
        is_alloc_only = bool(out_d.get("allocated_only", False)) if is_act else False
        inst_n = max(1, int(out_d.get("instance_slots") or 1))
        bw = _sim_bound_windows(out_d) if is_act else []
        out_d["slot"] = sn
        out_d["port"] = int(out_d.get("port") or COLAB_SLOT_PORTS[sn])
        out_d["allocated_only"] = is_alloc_only
        out_d["instance_slots"] = inst_n if is_act else None
        out_d["bound_windows"] = bw
        out_d["bound_window_count"] = len(bw)
        out_d["free_instance_slots"] = 0 if is_alloc_only else (max(0, inst_n - len(bw)) if is_act else 0)
        out_d["locked_preset_id"] = (out_d.get("locked_preset_id") or out_d.get("preset_id") or None) if is_act else None
        return out_d

    def _read_sim_slots() -> dict[str, dict]:
        out: dict[str, dict] = {}
        for sn in COLAB_SLOT_NUMS:
            sf = rt / f"colab-slot-{sn}.json"
            if sf.is_file():
                try:
                    d = json.loads(sf.read_text(encoding="utf-8"))
                    if isinstance(d, dict):
                        out[str(sn)] = _enrich_sim_slot(d, sn)
                        continue
                except Exception:
                    pass
            out[str(sn)] = {
                "slot": sn,
                "port": COLAB_SLOT_PORTS[sn],
                "active": False,
                "healthy": False,
                "allocated_only": False,
                "target": "",
                "model_family": "",
                "ple_quant": "",
                "model": "",
                "instance_slots": None,
                "bound_windows": [],
                "bound_window_count": 0,
                "free_instance_slots": 0,
                "locked_preset_id": None,
                "locked_preset_config": None,
            }
        return out

    sim_prof_file = rt / "colab-profile.json"
    sim_mode = "te"
    sim_default = None
    if sim_prof_file.is_file():
        try:
            _sp = json.loads(sim_prof_file.read_text(encoding="utf-8"))
            _sd = str((_sp or {}).get("default_mode") or "").strip().lower()
            if _sd in COLAB_ACCOUNT_MODES:
                sim_default = _sd
            _sm = str((_sp or {}).get("mode") or sim_default or "").strip().lower()
            if _sm in COLAB_ACCOUNT_MODES:
                sim_mode = _sm
        except Exception:
            pass
    sim_eff = "te" if sim_mode == "auto" else sim_mode
    sim_specs = {
        "te": ("sim@local", 100.0, ["T4", "L4", "A100", "G4", "H100"]),
        "acct1": ("sim-acct1@local", 2500.5, ["T4", "L4", "A100", "G4", "H100"]),
        "acct2": ("sim-acct2@local", 0.0, ["T4"]),
        "acct3": ("sim-acct3@local", 0.0, ["T4"]),
    }
    sim_email, sim_bal, sim_el = sim_specs.get(sim_eff, sim_specs["te"])
    sim_auth = {
        "authenticated": True,
        "token_exists": True,
        "profile": sim_eff,
        "profile_mode": sim_mode,
        "default_mode": sim_default,
        "account": sim_email,
        "balance_cu": sim_bal,
        "rate_cu_hr": 0.0,
        "active_assignments": 0,
        "free_slots": 2,
        "max_assignments": 2,
    }
    sim_pricing = {
        "ok": True,
        "simulated": True,
        "fetched_at": time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime()),
        "active_profile": sim_eff,
        "active_burn_cu_hr": 0.0,
        "usd_pricing": {
            "source": "simulated",
            "ccu100_price": "$9.99",
            "ccu500_price": "$49.99",
            "pro_price": "$9.99",
            "pro_plus_price": "$49.99",
            "usd_per_cu": 0.0999,
        },
        "eligible_gpus": list(sim_el),
        "accounts": {
            k: {
                "account": em,
                "balance_cu": bal,
                "rate_cu_hr": 0.0,
                "assignments_count": 0,
                "eligible_gpus": list(el),
                "active_targets": [],
            }
            for k, (em, bal, el) in sim_specs.items()
        },
        "targets": {
            "t4": {"rate_cu_hr": 2.17, "usd_per_hr": 0.217, "source": "estimate", "live_now": False, "eligible": True},
            "l4": {"rate_cu_hr": 2.73, "usd_per_hr": 0.273, "source": "observed_log", "live_now": False, "eligible": "L4" in sim_el},
            "a100-40": {"rate_cu_hr": 9.59, "usd_per_hr": 0.958, "source": "observed_log", "live_now": False, "eligible": "A100" in sim_el},
            "a100": {"rate_cu_hr": 13.10, "usd_per_hr": 1.309, "source": "observed_log", "live_now": False, "eligible": "A100" in sim_el},
            "g4": {"rate_cu_hr": 12.35, "usd_per_hr": 1.234, "source": "live_ccu_info", "live_now": True, "eligible": "G4" in sim_el},
            "h100": {"rate_cu_hr": 29.40, "usd_per_hr": 2.937, "source": "observed_log", "live_now": False, "eligible": "H100" in sim_el},
        },
    }

    if sub == "status":
        return {"ok": True, "simulated": True, "colab_auth": sim_auth, "colab_pricing": sim_pricing, "slots": _read_sim_slots()}

    if sub == "pricing":
        return sim_pricing

    if sub == "cancel":
        req_slot = _opt("--slot", "all").strip().lower()
        sns = list(COLAB_SLOT_NUMS) if req_slot not in COLAB_SLOT_STRS else [int(req_slot)]
        expected = _opt("--expected-launch-id")
        if expected and len(sns) != 1:
            return {"ok": False, "error": "Select one slot."}
        for sn in sns:
            path = rt / f"launch-active-slot-{sn}.json"
            if expected and (_read_json_file(path) or {}).get("launch_id") != expected:
                return {"ok": True, "cancelled": False, "launch_changed": path.exists()}
            path.unlink(missing_ok=True)
        return {"ok": True, "simulated": True, "cancelled": True, "slot": req_slot}

    if sub == "stop":
        req_slot = _opt("--slot", "all").strip().lower()
        expected = _opt("--expected-allocation-id", "")
        reservation_only = "--unused-reservation" in args
        snapshot = _opt("--cancelled-snapshot", "")
        if ((expected or snapshot) and req_slot not in COLAB_SLOT_STRS) or (reservation_only and not expected):
            return {"ok":False, "error":"Specify a slot and its allocation ID."}
        sns = list(COLAB_SLOT_NUMS) if req_slot not in COLAB_SLOT_STRS else [int(req_slot)]
        stopped: list[str] = []
        for sn in sns:
            sf = rt / f"colab-slot-{sn}.json"
            if snapshot:
                owner_pid = int(_opt("--cancelled-pid", "0"))
                marker = _live_launch_marker_pid(sn)
                if launch_snapshot(_read_json_file(sf)) != snapshot or (marker and marker != owner_pid):
                    return {"ok": True, "allocation_changed": True}
            if expected:
                current = _read_json_file(sf) or {}
                if current.get("allocation_id") != expected:
                    return {"ok":True, "allocation_changed":True}
                if reservation_only and (not current.get("allocated_only") or current.get("attached_windows")
                                         or (rt / f"launch-active-slot-{sn}.json").exists()):
                    return {"ok":True, "activity_resumed":True}
            if sf.is_file():
                stopped.append(f"sim-slot-{sn}")
            sf.unlink(missing_ok=True)
            (rt / f"launch-active-slot-{sn}.json").unlink(missing_ok=True)
        return {"ok": True, "simulated": True, "slot": req_slot, "stopped_sessions": stopped}

    if sub == "race":
        raw_t = [x.strip().lower() for x in _opt("--targets", "g4,a100,h100").split(",") if x.strip()]
        valid_t = [t for t in raw_t if t in TARGET_BY_ID and t != "desktop"] or ["g4"]
        req_slot = _opt("--slot", "auto").strip().lower()
        if req_slot in COLAB_SLOT_STRS:
            win_slot = int(req_slot)
        else:
            win_slot = 2 if (rt / "colab-slot-1.json").is_file() else 1
        win_t = valid_t[0]
        ts_map = {t: "probing..." for t in valid_t}
        _emit("racing", 20, f"[SIM] Racing {', '.join(valid_t)}...", {"target_status": dict(ts_map), "slot": win_slot})
        if _sleep_cancellable(0.12):
            return {"ok": False, "simulated": True, "cancelled": True, "code": "CANCELLED"}
        ts_map[win_t] = "won · allocated"
        for t in valid_t[1:]:
            ts_map[t] = "tie auto-unassigned"
        _emit("allocated", 65, f"[SIM] {win_t.upper()} won Instance {win_slot}", {"target_status": dict(ts_map), "slot": win_slot})
        if _sleep_cancellable(0.12):
            return {"ok": False, "simulated": True, "cancelled": True, "code": "CANCELLED"}
        ts_map[win_t] = "ssh_bridge ready"
        _emit("ssh_bridge", 90, f"[SIM] Bridge ready on Instance {win_slot}", {"target_status": dict(ts_map), "slot": win_slot})
        if _sleep_cancellable(0.08):
            return {"ok": False, "simulated": True, "cancelled": True, "code": "CANCELLED"}
        rec = {
            "slot": win_slot,
            "allocation_id": os.urandom(8).hex(),
            "launch_id": launch_id,
            "port": COLAB_SLOT_PORTS.get(win_slot, COLAB_PORT),
            "active": True,
            "healthy": False,
            "allocated_only": True,
            "target": win_t,
            "idle_timeout_min": int(_opt("--idle-timeout","15")),
            "gpu": f"{TARGET_BY_ID[win_t]['compact_title']} (Simulated)",
            "session_name": f"sim-{win_t}-s{win_slot}",
            "simulated": True,
        }
        (rt / f"colab-slot-{win_slot}.json").write_text(json.dumps(rec, indent=2) + "\n", encoding="utf-8")
        return {
            "ok": True,
            "simulated": True,
            "target": win_t,
            "slot": win_slot,
            "allocation_id": rec["allocation_id"],
            "gpu_live": rec["gpu"],
            "session_name": rec["session_name"],
            "tie_unassigned": max(0, len(valid_t) - 1),
            "profile": "te",
            "account": "sim@local",
            "colab_auth": sim_auth,
        }

    if sub in ("launch", "hot-swap", "hot-swap-server"):
        req_slot = _opt("--slot", "1").strip().lower()
        raw_tgt = _opt("--target", "").strip().lower()
        sn = 0 if raw_tgt == "desktop" else (2 if req_slot == "2" else 1)
        prior_st: dict = {}
        if sn in COLAB_SLOT_NUMS:
            sf_prev = rt / f"colab-slot-{sn}.json"
            if sf_prev.is_file():
                try:
                    _d = json.loads(sf_prev.read_text(encoding="utf-8"))
                    if isinstance(_d, dict):
                        prior_st = _d
                except Exception:
                    prior_st = {}
        expected = _opt("--expected-allocation-id", "")
        if expected and expected != prior_st.get("allocation_id"):
            return {"ok": False, "code":"WON_VM_GONE", "slot":sn,
                    "error":"The selected GPU changed. Check /join-instance."}
        tgt = raw_tgt if raw_tgt in TARGET_BY_ID else (str(prior_st.get("target") or "a100").strip().lower() or "a100")
        if tgt not in TARGET_BY_ID:
            tgt = "a100"
        if tgt == "desktop":
            sn = 0
        preset_id = _opt("--preset-id", "").strip().lower()
        resolved_pr = resolve_preset(preset_id) if preset_id else None
        raw_mf = _opt("--model-family", "")
        if not raw_mf and resolved_pr is not None:
            raw_mf = str(resolved_pr.get("model_family") or DEFAULT_MODEL_FAMILY)
        if not raw_mf and sub in ("hot-swap", "hot-swap-server") and prior_st.get("model_family"):
            raw_mf = str(prior_st.get("model_family") or DEFAULT_MODEL_FAMILY)
        model_family = normalize_model_family(raw_mf)
        ple_quant = normalize_ple_quant(_opt("--ple-quant", ""), model_family)
        model_id = model_id_for_family(model_family)
        raw_inst_s = _opt("--instance-slots", "").strip()
        prev_inst = max(1, int(prior_st.get("instance_slots") or 1))
        if raw_inst_s.isdigit() and int(raw_inst_s) > 0:
            instance_slots = int(raw_inst_s)
        elif resolved_pr is not None:
            instance_slots = max(1, int(resolved_pr.get("instance_slots") or 1))
        elif sub in ("hot-swap", "hot-swap-server"):
            instance_slots = prev_inst
        else:
            instance_slots = 1
        force_flag = "--force" in args
        prior_bw = _sim_bound_windows(prior_st)
        reused = "--reuse-same-gpu" in args or "--test-simulate-reuse" in args or sub in ("hot-swap", "hot-swap-server")
        if reused and sn in COLAB_SLOT_NUMS and raw_inst_s.isdigit() and 0 < instance_slots < min(prev_inst, len(prior_bw)) and not force_flag:
            return {
                "ok": False,
                "simulated": True,
                "code": "INSTANCE_SLOTS_BELOW_BOUND",
                "slot": sn,
                "preserved_allocation": True,
                "instance_slots": instance_slots,
                "bound_window_count": len(prior_bw),
                "bound_windows": prior_bw,
                "error": (
                    f"Cannot reduce Instance {sn} instance_slots to {instance_slots}: "
                    f"{len(prior_bw)} live windows are currently attached (pass --force to override)."
                ),
            }
        def_pid = default_preset_id_for(tgt, model_family, instance_slots=instance_slots) or default_preset_id_for(tgt, model_family) or TARGET_BY_ID[tgt]["default_preset"]
        def_pr = resolved_pr or resolve_preset(def_pid) or TARGET_BY_ID[tgt]["defaults"]
        quant = _opt("--quant", str(def_pr.get("quant") or TARGET_BY_ID[tgt]["defaults"]["quant"]))
        engram = _opt("--engram", str(def_pr.get("engram") or TARGET_BY_ID[tgt]["defaults"]["engram"]))
        ctx_s = _opt("--ctx", str(def_pr.get("ctx") or TARGET_BY_ID[tgt]["defaults"]["ctx"]))
        slots_s = _opt("--slots", str(def_pr.get("slots") or TARGET_BY_ID[tgt]["defaults"]["slots"]))
        kv_type = _opt("--kv-type", str(def_pr.get("kv_type") or TARGET_BY_ID[tgt]["defaults"]["kv_type"]))
        extra_ot = _opt("--extra-ot", str(def_pr.get("extra_ot") or ""))
        raw_lcfg = _opt("--locked-preset-config", "")
        locked_cfg: dict | None = None
        if raw_lcfg:
            try:
                _parsed_lc = json.loads(raw_lcfg)
                if isinstance(_parsed_lc, dict):
                    locked_cfg = _parsed_lc
            except Exception:
                locked_cfg = None
        if locked_cfg is None:
            if resolved_pr is not None:
                locked_cfg = preset_to_locked_config(resolved_pr, instance_slots_override=instance_slots)
            else:
                locked_cfg = {
                    "preset_id": preset_id or def_pid,
                    "target": tgt,
                    "model_family": model_family,
                    "model": model_id,
                    "quant": quant,
                    "engram": engram,
                    "ple_quant": ple_quant,
                    "extra_ot": extra_ot,
                    "ctx": int(ctx_s) if ctx_s.isdigit() else int(def_pr.get("ctx") or TARGET_BY_ID[tgt]["defaults"]["ctx"]),
                    "per_instance_ctx": (int(ctx_s) if ctx_s.isdigit() else int(def_pr.get("ctx") or 65536)) // max(1, instance_slots),
                    "slots": int(slots_s) if slots_s.isdigit() else int(def_pr.get("slots") or 2),
                    "kv_type": kv_type,
                    "instance_slots": instance_slots,
                    "subagents": int(def_pr.get("subagents", 0)),
                    "spawn_depth": int(def_pr.get("spawn_depth", 0)),
                    "depth": str(def_pr.get("depth", "1")),
                    "parent_comp": int(def_pr.get("parent_comp", 48000)),
                    "child_comp": int(def_pr.get("child_comp", 0)),
                }
        win_id = _opt("--window-id", "").strip()
        win_pid_s = _opt("--window-pid", "0").strip()
        win_pid = int(win_pid_s) if win_pid_s.isdigit() else 0
        now_s = time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime())
        sim_attached = list(prior_bw) if reused else []
        if win_id and not any(str(w.get("window_id") or "") == win_id for w in sim_attached):
            ent: dict = {"window_id": win_id, "attached_at": now_s}
            if win_pid > 1:
                ent["window_pid"] = win_pid
            sim_attached.append(ent)
        _emit("reusing" if reused else "starting_server", 45, f"[SIM] Bootstrapping {tgt} ({model_id} · {quant} · {instance_slots} inst)...")
        try:
            _sim_boot_hold = max(0.01, float(os.environ.get("QWEN4_SIM_BOOTSTRAP_HOLD_S", "0.06") or "0.06"))
        except ValueError:
            _sim_boot_hold = 0.06
        if _sleep_cancellable(_sim_boot_hold):
            return {"ok": False, "simulated": True, "cancelled": True, "code": "CANCELLED"}
        ctx_val = int(ctx_s) if ctx_s.isdigit() else int(def_pr.get("ctx") or TARGET_BY_ID[tgt]["defaults"]["ctx"])
        slots_val = int(slots_s) if slots_s.isdigit() else int(def_pr.get("slots") or TARGET_BY_ID[tgt]["defaults"]["slots"])
        if sn in COLAB_SLOT_NUMS:
            rec = {
                "slot": sn,
                "allocation_id": (prior_st.get("allocation_id") if reused else None) or os.urandom(8).hex(),
                "port": COLAB_SLOT_PORTS.get(sn, COLAB_PORT),
                "active": True,
                "healthy": True,
                "allocated_only": False,
                "target": tgt,
                "quant": quant,
                "engram": engram,
                "ctx": ctx_val,
                "slots": slots_val,
                "idle_timeout_min": int(_opt("--idle-timeout","15")),
                "kv_type": kv_type,
                "extra_ot": extra_ot,
                "model_family": model_family,
                "ple_quant": ple_quant,
                "model": model_id,
                "preset_id": preset_id or def_pid,
                "locked_preset_id": preset_id or def_pid,
                "locked_preset_config": locked_cfg,
                "instance_slots": instance_slots,
                "attached_windows": sim_attached,
                "gpu": f"{TARGET_BY_ID[tgt]['compact_title']} (Simulated)",
                "session_name": f"sim-{tgt}-s{sn}",
                "simulated": True,
            }
            (rt / f"colab-slot-{sn}.json").write_text(json.dumps(rec, indent=2) + "\n", encoding="utf-8")
        return {
            "ok": True,
            "simulated": True,
            "target": tgt,
            "slot": sn,
            "model_family": model_family,
            "ple_quant": ple_quant,
            "model": model_id,
            "preset_id": preset_id or def_pid,
            "locked_preset_id": preset_id or def_pid,
            "locked_preset_config": locked_cfg,
            "instance_slots": instance_slots,
            "bound_windows": sim_attached,
            "bound_window_count": len(sim_attached),
            "free_instance_slots": max(0, instance_slots - len(sim_attached)),
            "quant": quant,
            "engram": engram,
            "extra_ot": extra_ot,
            "ctx": ctx_val,
            "slots": slots_val,
            "idle_timeout_min": int(_opt("--idle-timeout","15")),
            "kv_type": kv_type,
            "reused_allocation": reused,
            "gpu_live": f"{TARGET_BY_ID[tgt]['compact_title']} (Simulated)",
            "session_name": f"sim-{tgt}-s{sn}" if sn else "",
            "allocation_id": rec["allocation_id"] if sn else None,
            "colab_auth": sim_auth,
        }

    if sub == "attach":
        req_slot = _opt("--slot", "1").strip().lower()
        sn = 2 if req_slot == "2" else 1
        win_id = _opt("--window-id", "").strip()
        win_pid_s = _opt("--window-pid", "0").strip()
        win_pid = int(win_pid_s) if win_pid_s.isdigit() else 0
        replace_flag = "--replace" in args
        if not win_id and win_pid <= 1:
            return {"ok": False, "simulated": True, "code": "MISSING_WINDOW_ID", "error": "Either --window-id or --window-pid is required."}
        if not win_id:
            win_id = f"win-{win_pid}"
        sf = rt / f"colab-slot-{sn}.json"
        if not sf.is_file():
            return {"ok": False, "simulated": True, "code": "SLOT_INACTIVE", "slot": sn, "error": f"Colab Instance {sn} has no active allocation to attach to."}
        st = json.loads(sf.read_text(encoding="utf-8"))
        checking = "--check-only" in args
        expected = _opt("--confirm-plan", "")
        plan = hashlib.sha256(json.dumps([sn, win_id, win_pid, replace_flag,
            st.get("attached_windows") if replace_flag else None,
            {k:v for k,v in st.items() if k not in ("updated_at","attached_windows")}],
            sort_keys=True).encode()).hexdigest()
        if expected and expected != plan:
            return {"ok":False, "code":"SLOT_CHANGED", "error":"The GPU changed while joining."}
        if st.get("allocated_only") or not st.get("healthy", True):
            return {"ok": False, "simulated": True, "code": "SLOT_ALLOCATED_ONLY", "slot": sn, "error": f"Colab Instance {sn} is allocated but no healthy model server is running yet."}
        inst_slots = max(1, int(st.get("instance_slots") or 1))
        cur_bw = _sim_bound_windows(st)
        already = any(
            str(w.get("window_id") or "") == win_id or (win_pid > 1 and int(w.get("window_pid") or 0) == win_pid)
            for w in cur_bw
        )
        if not already and len(cur_bw) >= inst_slots and not replace_flag:
            return {
                "ok": False,
                "simulated": True,
                "code": "INSTANCE_SLOTS_FULL",
                "slot": sn,
                "instance_slots": inst_slots,
                "bound_windows": cur_bw,
                "bound_window_count": len(cur_bw),
                "free_instance_slots": 0,
                "error": f"Colab Instance {sn} is at full instance capacity ({len(cur_bw)}/{inst_slots} windows attached).",
            }
        kept = [
            w for w in cur_bw
            if str(w.get("window_id") or "") != win_id and not (win_pid > 1 and int(w.get("window_pid") or 0) == win_pid)
        ]
        ent = {"window_id": win_id, "attached_at": time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime())}
        if replace_flag and not already and len(kept) >= inst_slots:
            displaced = kept.pop(0)
            if expected:
                ent["replaced_window"] = {k: displaced[k] for k in
                    ("window_id", "window_pid", "attached_at", "attachment_id") if k in displaced}
        if win_pid > 1:
            ent["window_pid"] = win_pid
        if not checking and expected and not already:
            ent["attachment_id"] = os.urandom(16).hex()
        kept.append(ent)
        st["attached_windows"] = kept
        if not checking:
            sf.write_text(json.dumps(st, indent=2) + "\n", encoding="utf-8")
        mf = normalize_model_family(st.get("model_family") or st.get("model"))
        port = COLAB_SLOT_PORTS.get(sn, COLAB_PORT)
        return {
            "ok": True,
            "simulated": True,
            "attached": not checking,
            "attach_plan": plan,
            "attachment_id": ent.get("attachment_id"),
            "allocation_id": st.get("allocation_id"),
            "already_attached": already,
            "slot": sn,
            "target": st.get("target"),
            "session_name": st.get("session_name"),
            "endpoint_port": port,
            "endpoint_url": f"http://127.0.0.1:{port}/v1",
            "model_family": mf,
            "model": st.get("model") or model_id_for_family(mf),
            "ple_quant": normalize_ple_quant(st.get("ple_quant"), mf),
            "extra_ot": str(st.get("extra_ot") or ""),
            "quant": st.get("quant"),
            "engram": st.get("engram") or "cpu",
            "ctx": int(st.get("ctx") or 65536),
            "slots": int(st.get("slots") or 2),
            "kv_type": st.get("kv_type") or "f16",
            "preset_id": st.get("locked_preset_id") or st.get("preset_id") or "",
            "locked_preset_id": st.get("locked_preset_id") or st.get("preset_id") or "",
            "locked_preset_config": st.get("locked_preset_config") or {},
            "idle_timeout_min": _idle_minutes(st.get("target"),st,st.get("locked_preset_config")),
            "instance_slots": inst_slots,
            "bound_windows": kept,
            "bound_window_count": len(kept),
            "free_instance_slots": max(0, inst_slots - len(kept)),
        }

    if sub == "detach":
        req_slot = _opt("--slot", "1").strip().lower()
        sn = 2 if req_slot == "2" else 1
        win_id = _opt("--window-id", "").strip()
        win_pid_s = _opt("--window-pid", "0").strip()
        win_pid = int(win_pid_s) if win_pid_s.isdigit() else 0
        stop_if_last = "--stop-if-last" in args
        if not win_id and win_pid <= 1:
            return {"ok": False, "simulated": True, "code": "MISSING_WINDOW_ID", "error": "Either --window-id or --window-pid is required."}
        sf = rt / f"colab-slot-{sn}.json"
        if not sf.is_file():
            return {"ok": True, "simulated": True, "detached": True, "slot": sn, "stopped_slot": False, "bound_windows": [], "bound_window_count": 0, "free_instance_slots": 0}
        st = json.loads(sf.read_text(encoding="utf-8"))
        inst_slots = max(1, int(st.get("instance_slots") or 1))
        cur_bw = _sim_bound_windows(st)
        expected = _opt("--expected-allocation-id","")
        if expected and expected != st.get("allocation_id"):
            return {"ok":True,"stopped_slot":False,"allocation_changed":True}
        cutoff = int(_opt("--before-binding-ns", "0"))
        if cutoff and any(
            ((win_id and w.get("window_id") == win_id) or (win_pid > 1 and w.get("window_pid") == win_pid))
            and isinstance(w.get("attached_at_ns"), int) and w["attached_at_ns"] >= cutoff for w in cur_bw
        ):
            return {"ok":True, "window_rejoined":True, "detached":False, "stopped_slot":False}
        claim = _opt("--withdraw-attachment","")
        if claim:
            removed = next((w for w in cur_bw if w.get("attachment_id")==claim and w.get("window_id")==win_id), None)
            if removed:
                kept = [w for w in cur_bw if w is not removed]
                prev = removed.get("replaced_window")
                if isinstance(prev,dict) and not any(
                    w.get("window_id")==prev.get("window_id") or
                    (prev.get("window_pid") and w.get("window_pid")==prev["window_pid"]) for w in kept):
                    kept.insert(0,prev)
                st["attached_windows"] = kept
                sf.write_text(json.dumps(st, indent=2)+"\n", encoding="utf-8")
            return {"ok":True,"stopped_slot":False,"removed":bool(removed)}
        kept = [
            w for w in cur_bw
            if not ((win_id and str(w.get("window_id") or "") == win_id) or (win_pid > 1 and int(w.get("window_pid") or 0) == win_pid))
        ]
        removed = len(kept) != len(cur_bw)
        stopped_slot = False
        if stop_if_last and not expected and st.get("allocation_id") and not removed:
            return {"ok": False, "slot": sn, "code": "WINDOW_NOT_ATTACHED",
                    "detached": False, "stopped_slot": False,
                    "error": "This window is no longer attached. Refresh Agent Launcher."}
        if stop_if_last and len(kept) == 0:
            sf.unlink(missing_ok=True)
            stopped_slot = True
        else:
            st["attached_windows"] = kept
            sf.write_text(json.dumps(st, indent=2) + "\n", encoding="utf-8")
        return {
            "ok": True,
            "simulated": True,
            "detached": True,
            "removed": removed,
            "slot": sn,
            "instance_slots": inst_slots,
            "bound_windows": kept,
            "bound_window_count": len(kept),
            "free_instance_slots": max(0, inst_slots - len(kept)),
            "stopped_slot": stopped_slot,
        }

    if sub == "account":
        act_sub = str(args[1]).strip().lower() if len(args) >= 2 else "status"
        if act_sub in ("use", "default") and len(args) >= 3:
            req_mode = str(args[2]).strip().lower()
            if req_mode not in COLAB_ACCOUNT_MODES:
                return {"ok": False, "simulated": True, "error": f"Invalid account target {req_mode!r}."}
            sim_mode = req_mode
            if act_sub == "default" or "--default" in args:
                sim_default = req_mode
            sim_prof_file.write_text(json.dumps({"mode": sim_mode, "default_mode": sim_default}) + "\n", encoding="utf-8")
        elif act_sub == "free-slot":
            pk = _opt("--profile", "").strip().lower()
            if pk not in COLAB_ACCOUNT_KEYS:
                return {"ok": False, "simulated": True, "error": f"Invalid profile {pk!r}."}
            return {"ok": True, "simulated": True, "profile": pk, "freed_session": _opt("--session") or "sim-session", "remaining_assignments": 0}
        eff = "te" if sim_mode == "auto" else sim_mode
        em, bal, _el = sim_specs.get(eff, sim_specs["te"])
        out_auth = dict(sim_auth, profile_mode=sim_mode, default_mode=sim_default, profile=eff, account=em, balance_cu=bal)
        acct_rows = [
            {
                "key": k,
                "account": a_em,
                "authenticated": True,
                "token_exists": True,
                "balance_cu": a_bal,
                "rate_cu_hr": 0.0,
                "active_assignments": 0,
                "max_assignments": 2,
                "free_slots": 2,
                "sessions": [],
                "active": (k == eff),
                "is_default": (k == sim_default),
            }
            for k, (a_em, a_bal, _a_el) in sim_specs.items()
        ]
        return {
            "ok": True,
            "simulated": True,
            "mode": sim_mode,
            "profile_mode": sim_mode,
            "default_mode": sim_default,
            "profile": eff,
            "effective_profile": eff,
            "account": em,
            "authenticated": True,
            "balance_cu": bal,
            "free_slots": 2,
            "max_assignments": 2,
            "colab_auth": out_auth,
            "accounts": acct_rows,
        }

    return {"ok": True, "simulated": True, "noop": True, "args": list(args)}

DESKTOP_PORT = int(os.environ.get("TEGPU_LOCAL_PORT") or _LOCAL_GPU_ENTRY.get("port") or 19100)
DESKTOP_BACKEND_PORT = int(os.environ.get("TEGPU_LOCAL_BACKEND_PORT") or (DESKTOP_PORT - 1))


def _desktop_remote_defaults() -> dict:
    return {
        "port": int(DESKTOP_PORT),
        "backend_port": int(DESKTOP_BACKEND_PORT),
        "remote_root": DESKTOP_REMOTE_ROOT,
        "backend_unit": DESKTOP_BACKEND_UNIT,
        "proxy_unit": DESKTOP_PROXY_UNIT,
    }
COLAB_PORT = int(os.environ.get('TEGPU_COLAB_PORT_BASE') or 19110)
# Colab slots (owner, 2026-12-20: more than two, across every account). Slot n is served on
# 127.0.0.1:((COLAB_PORT-1)+n); slots 1 and 2 keep :{COLAB_PORT} and :{COLAB_PORT + 1}. Matches colab_manager.py.
COLAB_SLOT_COUNT = 8
COLAB_SLOT_NUMS: tuple[int, ...] = tuple(range(1, COLAB_SLOT_COUNT + 1))
COLAB_SLOT_STRS: tuple[str, ...] = tuple(str(n) for n in COLAB_SLOT_NUMS)
COLAB_SLOT_PORTS: dict[int, int] = {n: (COLAB_PORT - 1) + n for n in COLAB_SLOT_NUMS}
COLAB_SLOT_SERVICES: dict[int, str] = {
    n: "te-colab-tunnel.service" if n == 1 else f"te-colab-tunnel-{n}.service"
    for n in COLAB_SLOT_NUMS
}
COLAB_SLOT_OPTIONS: list[tuple[str, str]] = [
    ("auto", "Auto (reuse / free)"),
    *((str(n), f"Instance {n} (:{(COLAB_PORT - 1) + n})") for n in COLAB_SLOT_NUMS),
]


def colab_slot_num(value, default: int = 1) -> int:
    """A valid Colab slot number from any slot-like value, else default."""
    v = str(value if value is not None else "").strip()
    return int(v) if v in COLAB_SLOT_STRS else default


_RENTALS_SEEN: dict = {"at": 0.0, "rows": []}


def active_rentals() -> list[dict]:
    """ToolsEnabled GPU Rentals (Vast, Nebius) this computer holds now, from TEGPU receipts. Read-only."""
    now = time.time()
    if now - _RENTALS_SEEN["at"] < 5:
        return _RENTALS_SEEN["rows"]
    root = Path(os.environ.get("TEGPU_RENTALS_DIR") or HOME / ".local/state/tegpu/rentals")
    rows = []
    for lease in sorted(root.glob("tegpu-*/lease.json")):
        try:
            rec = json.loads(lease.read_text())
            left = float(rec.get("expires") or 0) - now
        except (OSError, ValueError, TypeError):
            continue
        state = str(rec.get("state") or "")
        if state not in ("pending", "allocated") or left <= 0:
            continue
        platform = str(rec.get("platform") or "")
        vast = platform == "vast" or rec.get("provider") == "vast"
        gpu = "" if vast else platform.removeprefix("gpu-").split("-")[0].upper()
        rows.append({"vendor": "Vast" if vast else "Nebius", "gpu": gpu or "GPU", "live": state == "allocated",
                     "status": ("rented" if state == "allocated" else "starting") + f" · {int(left // 60)}m left",
                     "name": str(rec.get("name") or "")})
    _RENTALS_SEEN.update(at=now, rows=rows)
    return rows


def colab_pool_accounts(status: dict, snapshot=None) -> list[dict]:
    """Every Colab account for the pool row: balance, eligible GPUs and running GPUs, from the
    per-account pricing reading the picker already refreshes; the account snapshot fills sign-in state."""
    pr = (status or {}).get("colab_pricing") if isinstance((status or {}).get("colab_pricing"), dict) else {}
    accts = pr.get("accounts") if isinstance(pr.get("accounts"), dict) else {}
    signed = {str(a.get("key")): a for a in (snapshot or []) if isinstance(a, dict) and a.get("key")}
    order = [k for k in (pr.get("account_order") or COLAB_ACCOUNT_KEYS) if k in accts or k in signed]
    order += [k for k in [*accts, *signed] if k not in order]
    rows = []
    for k in order:
        rec = accts.get(k) if isinstance(accts.get(k), dict) else {}
        sig = signed.get(k, {})
        bal = rec.get("balance_cu", sig.get("balance_cu"))
        rows.append({"key": k, "authenticated": sig.get("authenticated", True if rec else None),
                     "balance_cu": bal if isinstance(bal, (int, float)) else None,
                     "eligible_gpus": rec.get("eligible_gpus") or sig.get("eligible_gpus") or [],
                     "running": int(rec.get("assignments_count") or 0)})
    return rows


def colab_slot_for_endpoint(ep: str) -> int:
    """The Colab slot whose local proxy serves this /v1 endpoint, or 0."""
    m = re.search(r":(\d+)/v1$", str(ep or "").strip().rstrip("/"))
    port = int(m.group(1)) if m else 0
    return next((n for n, p in COLAB_SLOT_PORTS.items() if p == port), 0)
_raw_colab_profiles = (_LOCAL_OVERLAY.get("colab") or {}).get("profiles") if isinstance(_LOCAL_OVERLAY.get("colab"), dict) else None
COLAB_ACCOUNT_EMAILS: dict[str, str] = {
    str(k): str(v.get("account") or k)
    for k, v in (_raw_colab_profiles or {}).items()
    if isinstance(v, dict)
}
COLAB_ACCOUNT_KEYS: tuple[str, ...] = tuple(COLAB_ACCOUNT_EMAILS.keys()) or ("default",)
COLAB_ACCOUNT_MODES: tuple[str, ...] = ("auto", *COLAB_ACCOUNT_KEYS)
_COLAB_TOKEN_PATHS: tuple[Path, ...] = tuple(
    Path(str(v["token"])) for v in (_raw_colab_profiles or {}).values()
    if isinstance(v, dict) and v.get("token")
) or (HOME / ".config/colab-cli/token.json",)
_DEFAULT_COLAB_EMAIL = next(iter(COLAB_ACCOUNT_EMAILS.values()), "configured Colab account")
_PERSONAL_OVERLAY_DIRS: tuple[Path, ...] = tuple(
    Path(str(d)) for d in (_LOCAL_GPU_ENTRY.get("personal_overlays") or ()) if d
)

DEFAULT_MODEL_FAMILY = "qwen4-35b-base"
DISABLED_LEGACY_MODEL_FAMILY = "__disabled_private_q__"
QWEN4_BASE_MODEL_FAMILY = "qwen4-35b-base"
PRIVATE_MODEL_DISABLED = "__disabled_private_g__"
QWEN4_FAMILIES: tuple[str, ...] = (QWEN4_BASE_MODEL_FAMILY,)
QWEN4_ZERO_LORA_FAMILIES: tuple[str, ...] = (QWEN4_BASE_MODEL_FAMILY,)
FLASH_NEXT_MODEL_FAMILY = "qwen3.8-flash-next"
DEEPSEEK41_MODEL_FAMILY = "deepseek-v4.1-flash"


def _resolve_personal_model_mmdd() -> str:
    for _dir in _PERSONAL_OVERLAY_DIRS:
        _cand = _dir / "personal_router_overlay.json"
        try:
            if _cand.is_file():
                _d = json.loads(_cand.read_text(encoding="utf-8"))
                _mmdd = str(_d.get("trained_mmdd") or "").strip()
                if _mmdd:
                    return _mmdd
                _td = str(_d.get("trained_date") or _d.get("updated_at") or "").strip()
                if len(_td) >= 10 and _td[4] == "-" and _td[7] == "-":
                    return f"{_td[5:7]}.{_td[8:10]}"
        except Exception:
            pass
    for _dir in _PERSONAL_OVERLAY_DIRS:
        _gguf = _dir / "custom_model.gguf"
        try:
            if _gguf.is_file():
                return time.strftime("%m.%d", time.localtime(_gguf.stat().st_mtime))
        except Exception:
            pass
    return ""


PERSONAL_MODEL_MMDD = _resolve_personal_model_mmdd()
PERSONAL_MODEL_SHORT = f"Qwen 4 35B · Custom {PERSONAL_MODEL_MMDD}".strip() if PERSONAL_MODEL_MMDD else "Qwen 4 35B"


def _resolve_flash_next_personal_mmdd() -> str:
    for _dir in _PERSONAL_OVERLAY_DIRS:
        _cand = _dir / "flash_next_personal_overlay.json"
        try:
            if _cand.is_file():
                _d = json.loads(_cand.read_text(encoding="utf-8"))
                _mmdd = str(_d.get("trained_mmdd") or "").strip()
                if _mmdd:
                    return _mmdd
        except Exception:
            pass
    for _dir in _PERSONAL_OVERLAY_DIRS:
        _gguf = _dir / "custom_flash_next.gguf"
        try:
            if _gguf.is_file():
                return time.strftime("%m.%d", time.localtime(_gguf.stat().st_mtime))
        except Exception:
            pass
    return PERSONAL_MODEL_MMDD


FLASH_NEXT_PERSONAL_MMDD = _resolve_flash_next_personal_mmdd()
FLASH_NEXT_PERSONAL_SHORT = "Qwen 3.8 Flash-Next"

MODEL_FAMILIES: dict[str, dict] = {
    QWEN4_BASE_MODEL_FAMILY: {
        "id": QWEN4_BASE_MODEL_FAMILY,
        "model_id": "qwen4-35b-base",
        "title": "Qwen4 Base (Pure Stock Unmodified GGUF Quants · Zero LoRA · 1M)",
        "compact_title": "Qwen4 Base (Stock GGUF)",
        "short": "Qwen4 Base",
        "badge": "Stock GGUF · Zero-LoRA",
        "hf_repo": "unsloth/Qwen4-35B-A3B-GGUF",
        "compatible_targets": ("desktop", "t4", "l4", "a100-40", "a100", "g4", "h100", "hpcc"),
        "default_target": "desktop",
        "best_colab_target": "g4",
        "supports_lora": False,
        "supports_gpu_engram": True,
        "native_ctx": 1048576,
        "max_ctx": 10485760,
        "ple_label": "Engram (20.5B PLE)",
        "kv_kib_per_tok": {"f16": 20.625, "f8_e4m3": 10.3125, "q8_0": 10.3125, "q8_0/q4_0": 8.125, "q4_0": 5.15625},
        "mtp_vram_gib": 0.0,
        "notes": "100% unmodified stock Qwen4-35B-A3B GGUF quants on stock llama.cpp (zero quantized, zero UD-IQ4_XS, zero LoRAs)",
    },
    FLASH_NEXT_MODEL_FAMILY: {
        "id": FLASH_NEXT_MODEL_FAMILY,
        "model_id": "qwen3.8-flash-next",
        "title": f"{FLASH_NEXT_PERSONAL_SHORT} (125B-A6B + 51B PLE · Deep Brain)",
        "compact_title": f"{FLASH_NEXT_PERSONAL_SHORT} (125B-A6B)",
        "short": FLASH_NEXT_PERSONAL_SHORT,
        "badge": "125B-A6B",
        "hf_repo": "unsloth/Qwen3.8-Flash-Next-GGUF",
        "compatible_targets": ("desktop", "t4", "l4", "a100-40", "a100", "g4", "h100"),
        "default_target": "g4",
        "best_colab_target": "g4",
        "supports_lora": True,
        "supports_gpu_engram": False,
        "native_ctx": 262144,
        "max_ctx": 10485760,  # menu ceiling; actual fit is per-target VRAM (estimate_resources)
        "ple_label": "PLE Table (51B CPU)",
        "kv_kib_per_tok": {"f16": 24.0, "f8_e4m3": 12.0, "q8_0": 12.0, "q8_0/q4_0": 9.0, "q4_0": 6.0},
        "mtp_vram_gib": 2.60,
        "notes": "No /jlens · Native 256K (YaRN 384K-512K) · G4 ★ Best Fit (hybrid on <=40G)",
    },
    DEEPSEEK41_MODEL_FAMILY: {
        "id": DEEPSEEK41_MODEL_FAMILY,
        "model_id": "deepseek-v4.1-flash-1214",
        "title": "DeepSeek-V4.1-Flash-1214 (GGUF · Engram SSD · 1M · Upstream llama.cpp)",
        "compact_title": "DeepSeek V4.1 Flash (1M)",
        "short": "DeepSeek V4.1 Flash",
        "badge": "Engram SSD · 1M · Zero-LoRA",
        "hf_repo": "unsloth/DeepSeek-V4.1-Flash-1214-GGUF",
        "compatible_targets": ("a100", "g4", "h100"),
        "default_target": "g4",
        "best_colab_target": "g4",
        "supports_lora": False,
        "supports_gpu_engram": False,
        "native_ctx": 1048576,
        "max_ctx": 10485760,
        "ple_label": "Engram (SSD mmap)",
        "kv_kib_per_tok": {"f16": 36.0, "f8_e4m3": 18.0, "q8_0": 19.125, "q8_0/q4_0": 14.625, "q4_0": 10.125},
        "mtp_vram_gib": 0.0,
        "notes": "SHA-256 pinned GGUF on upstream ggml-org/llama.cpp b13358 (zero Unsloth code/telemetry, zero LoRA) · MoE RAM offload + Engram SSD mmap · Native 1M ctx",
    },
    # Our own server. The Desktop is set up on its computer, so there a window joins it; Colab L4 and G4 start it.
}
# What the menus offer, in this order. DEFAULT_MODEL_FAMILY (Qwen with personal adapters) is retired: old records still
# read, nothing offers or starts it.
MODEL_FAMILY_ORDER: tuple[str, ...] = (QWEN4_BASE_MODEL_FAMILY, FLASH_NEXT_MODEL_FAMILY, DEEPSEEK41_MODEL_FAMILY)

KV_KIB_PER_TOK = {"f16": 20.625, "fp16": 20.625, "f8_e4m3": 10.3125, "q8_0": 10.3125, "q8_0/q4_0": 8.125, "q4_0": 5.15625}
FLASH_NEXT_KV_KIB_PER_TOK = {"f16": 24.0, "f8_e4m3": 12.0, "q8_0": 12.0, "q8_0/q4_0": 9.0, "q4_0": 6.0}
DEEPSEEK41_KV_KIB_PER_TOK = {"f16": 36.0, "f8_e4m3": 18.0, "q8_0": 19.125, "q8_0/q4_0": 14.625, "q4_0": 10.125}

FLASH_NEXT_PLE_QUANTS: dict[str, dict] = {
    "iq4_nl": {
        "label": "IQ4_NL · 26.8G CPU (Bundled PLE shard)",
        "short": "IQ4_NL (26.8G CPU)",
        "ram_gib": 26.82,
        "quality_delta": 0.0,
    },
    "q5_1": {
        "label": "Q5_1 · 35.8G CPU (Standalone PLE)",
        "short": "Q5_1 (35.8G CPU)",
        "ram_gib": 35.76,
        "quality_delta": 0.4,
    },
    "q8_0": {
        "label": "Q8_0 · 50.7G CPU (Standalone PLE · Max Qual)",
        "short": "Q8_0 (50.7G CPU)",
        "ram_gib": 50.66,
        "quality_delta": 0.8,
    },
}
FLASH_NEXT_PLE_ORDER: tuple[str, ...] = ("iq4_nl", "q5_1", "q8_0")

FLASH_NEXT_QUANTS: dict[str, dict] = {
    "UD-IQ1_S": {
        "label": "UD-IQ1_S · ~1.6 bpw (35.0G core + 26.8G PLE · ~78%)",
        "short": "UD-IQ1_S (1.6b·35.0G)",
        "bpw": "~1.6 bpw",
        "core_gib": 35.00,
        "engram_gib": 26.82,
        "shards": 3,
        "active_gb": 1.80,
        "quality_pct": 78.0,
        "quality_tier": "1.6-bit Ultra-Compact 125B (~78%; fits 16 GB Desktop hybrid)",
    },
    "UD-IQ1_M": {
        "label": "UD-IQ1_M · ~1.8 bpw (36.5G core + 26.8G PLE · ~81%)",
        "short": "UD-IQ1_M (1.8b·36.5G)",
        "bpw": "~1.8 bpw",
        "core_gib": 36.51,
        "engram_gib": 26.82,
        "shards": 3,
        "active_gb": 1.95,
        "quality_pct": 81.0,
        "quality_tier": "1.8-bit Compact 125B (~81%; 100% GPU on A100-40G, hybrid T4/L4)",
    },
    "UD-Q2_0": {
        "label": "UD-Q2_0 · ~2.0 bpw (38.9G core + 26.8G PLE · ~83%)",
        "short": "UD-Q2_0 (2.0b·38.9G)",
        "bpw": "~2.0 bpw",
        "core_gib": 38.88,
        "engram_gib": 26.82,
        "shards": 3,
        "active_gb": 2.10,
        "quality_pct": 83.0,
        "quality_tier": "2.0-bit Compact 125B (~83%; hybrid T4/L4/A100-40G)",
    },
    "UD-IQ2_XS": {
        "label": "UD-IQ2_XS · ~2.3 bpw (43.8G core + 26.8G PLE · ~86%)",
        "short": "UD-IQ2_XS (2.3b·43.8G)",
        "bpw": "~2.3 bpw",
        "core_gib": 43.80,
        "engram_gib": 26.82,
        "shards": 3,
        "active_gb": 2.35,
        "quality_pct": 86.0,
        "quality_tier": "2.3-bit Sharp 125B (~86%; strong hybrid T4/L4/A100-40G)",
    },
    "UD-Q2_K_XL": {
        "label": "UD-Q2_K_XL · ~2.6 bpw (47.3G core + 26.8G PLE · ~88.5%)",
        "short": "UD-Q2_K_XL (2.6b·47.3G)",
        "bpw": "~2.6 bpw",
        "core_gib": 47.30,
        "engram_gib": 26.82,
        "shards": 4,
        "active_gb": 2.55,
        "quality_pct": 88.5,
        "quality_tier": "2.6-bit XL 125B (~88.5%; high-precision hybrid L4)",
    },
    "UD-IQ3_XXS": {
        "label": "UD-IQ3_XXS · ~3.0 bpw (51.1G core + 26.8G PLE · ~90.5%)",
        "short": "UD-IQ3_XXS (3.0b·51.1G)",
        "bpw": "~3.0 bpw",
        "core_gib": 51.06,
        "engram_gib": 26.82,
        "shards": 4,
        "active_gb": 2.80,
        "quality_pct": 90.5,
        "quality_tier": "3.0-bit Compact 125B (~90.5%)",
    },
    "UD-Q3_K_XL": {
        "label": "UD-Q3_K_XL · ~3.4 bpw (56.5G core + CPU PLE · ~92.5%)",
        "short": "UD-Q3_K_XL (3.4b·56.5G)",
        "bpw": "~3.4 bpw",
        "core_gib": 56.50,
        "engram_gib": 26.82,
        "shards": 4,
        "active_gb": 3.10,
        "quality_pct": 92.5,
        "quality_tier": "3-bit Dynamic 125B (~92.5% of full; A100/H100 4-agent squad)",
    },
    "UD-IQ4_XS": {
        "label": "UD-IQ4_XS · ~4.2 bpw (60.4G core + CPU PLE · ~95%)",
        "short": "UD-IQ4_XS (4.2b·60.4G)",
        "bpw": "~4.2 bpw",
        "core_gib": 60.42,
        "engram_gib": 26.82,
        "shards": 4,
        "active_gb": 3.55,
        "quality_pct": 95.0,
        "quality_tier": "4-bit Compact 125B (~95% of full; fits 80G & G4 squad)",
    },
    "UD-Q4_K_XL": {
        "label": "UD-Q4_K_XL · ~4.7 bpw (76.9G core + CPU PLE · ~97.5%)",
        "short": "UD-Q4_K_XL (4.7b·76.9G)",
        "bpw": "~4.7 bpw",
        "core_gib": 76.87,
        "engram_gib": 26.82,
        "shards": 4,
        "active_gb": 4.10,
        "quality_pct": 97.5,
        "quality_tier": "4-bit XL Sweet Spot 125B (~97.5% of full; G4 96G flagship)",
    },
}
FLASH_NEXT_QUANT_ORDER: list[str] = list(FLASH_NEXT_QUANTS.keys())

DEEPSEEK41_QUANTS: dict[str, dict] = {
    "UD-IQ1_S": {
        "label": "UD-IQ1_S · ~1.6 bpw (114.0G core + 103.0G SSD Engram = 217G)",
        "short": "UD-IQ1_S (1.6b·217G)",
        "bpw": "~1.6 bpw",
        "core_gib": 113.98,
        "dense_gib": 6.66,
        "moe_gib": 107.31,
        "engram_gib": 103.00,
        "shards": 5,
        "active_gb": 7.60,
        "quality_pct": 91.0,
        "quality_tier": "1.6-bit Compact (~217 GiB total; fits Colab /dev/shm + /content split)",
    },
    "UD-IQ1_M": {
        "label": "UD-IQ1_M · ~1.8 bpw (130.2G core + 103.0G SSD Engram = 233G)",
        "short": "UD-IQ1_M (1.8b·233G)",
        "bpw": "~1.8 bpw",
        "core_gib": 130.21,
        "dense_gib": 7.07,
        "moe_gib": 123.13,
        "engram_gib": 103.00,
        "shards": 5,
        "active_gb": 8.60,
        "quality_pct": 94.0,
        "quality_tier": "1.8-bit Higher-Quality (~233 GiB; needs high-disk Colab VM or Nebius 288G SSD)",
    },
    "UD-IQ2_XXS": {
        "label": "UD-IQ2_XXS · ~2.2 bpw (154.0G core + 125.9G SSD Engram = 280G)",
        "short": "UD-IQ2_XXS (2.2b·280G)",
        "bpw": "~2.2 bpw",
        "core_gib": 153.95,
        "dense_gib": 7.84,
        "moe_gib": 146.11,
        "engram_gib": 125.89,
        "shards": 6,
        "active_gb": 10.20,
        "quality_pct": 96.8,
        "quality_tier": "2.2-bit Dynamic (~280 GiB; exceeds default Colab disk — preflight-guarded, best on Nebius)",
    },
}
DEEPSEEK41_QUANT_ORDER: list[str] = list(DEEPSEEK41_QUANTS.keys())


def _make_fn_ot(start_layer: int, end_layer: int = 47) -> str:
    """Build llama-server -ot regex offloading Flash-Next routed MoE layers [start_layer..end_layer] to CPU."""
    if start_layer > end_layer:
        return ""
    return r"blk\.(" + "|".join(str(i) for i in range(start_layer, end_layer + 1)) + r")\.ffn_.*_exps=CPU"


def normalize_model_family(val: str | None) -> str:
    s = str(val or "").strip().lower()
    if s in ("__disabled_private_q__", "__disabled_private_q1__", "__disabled_private_q4__", "__disabled_private_q2__", "__disabled_private_q3__"):
        return DISABLED_LEGACY_MODEL_FAMILY
    if s in ("qwen4-35b-base", "qwen4-base", "base-qwen4", "qwen4_35b_base", "qwen4-35b-unadapted"):
        return QWEN4_BASE_MODEL_FAMILY
    if s in ("qwen3.8-flash-next", "flash-next", "flash_next", "qwen38-flash-next", "fn", "125b"):
        return FLASH_NEXT_MODEL_FAMILY
    if s in (
        "deepseek-v4.1-flash", "deepseek-v4.1-flash-1214", "deepseek41", "ds41",
        "deepseek-v4.1", "deepseek_v4.1_flash", "unsloth/deepseek-v4.1-flash-1214-gguf",
    ):
        return DEEPSEEK41_MODEL_FAMILY
    if s in (PRIVATE_MODEL_DISABLED, "__disabled_private_g1__", "__disabled_private_g3__", "__disabled_private_g4__", "__disabled_private_g5__",
             "__disabled_private_g6__"):
        return PRIVATE_MODEL_DISABLED
    return DEFAULT_MODEL_FAMILY


def offered_family(target_id: str | None) -> str:
    """The first model the menus offer for a card: what a setup starts with when nothing else was chosen."""
    fams = compatible_families_for_target(str(target_id or "desktop"))
    return fams[0] if fams else QWEN4_BASE_MODEL_FAMILY


def model_id_for_family(model_family: str | None) -> str:
    return MODEL_FAMILIES[normalize_model_family(model_family)]["model_id"]


def normalize_ple_quant(val: str | None, model_family: str | None = DEFAULT_MODEL_FAMILY) -> str:
    mf = normalize_model_family(model_family)
    if mf != FLASH_NEXT_MODEL_FAMILY:
        return ""
    s = str(val or "").strip().lower()
    if s in ("q8_0", "q8"):
        return "q8_0"
    if s in ("q5_1", "q5"):
        return "q5_1"
    return "iq4_nl"


def quants_for_family(model_family: str | None) -> dict[str, dict]:
    mf = normalize_model_family(model_family)
    if mf == PRIVATE_MODEL_DISABLED:
        return getattr(_PRESET_CATALOG_MOD, "PRIVATE_QUANTS_DISABLED", QUANTS)
    if mf == DEEPSEEK41_MODEL_FAMILY:
        return DEEPSEEK41_QUANTS
    if mf == FLASH_NEXT_MODEL_FAMILY:
        return FLASH_NEXT_QUANTS
    return QUANTS


def quant_order_for_family(model_family: str | None) -> list[str]:
    mf = normalize_model_family(model_family)
    if mf == PRIVATE_MODEL_DISABLED:
        return list(quants_for_family(mf))
    if mf == DEEPSEEK41_MODEL_FAMILY:
        return DEEPSEEK41_QUANT_ORDER
    if mf == FLASH_NEXT_MODEL_FAMILY:
        return FLASH_NEXT_QUANT_ORDER
    return QUANT_ORDER


def kv_kib_for_family(model_family: str | None) -> dict[str, float]:
    return MODEL_FAMILIES[normalize_model_family(model_family)]["kv_kib_per_tok"]


def kv_options_for_family(model_family: str | None, inference_engine: str = "gguf") -> list[tuple[str, str]]:
    eng = str(inference_engine or "gguf").strip().lower()
    mf = normalize_model_family(model_family)
    if mf == DEEPSEEK41_MODEL_FAMILY:
        return [
            ("f16", "f16 (36.0 KiB/t)"),
            ("q8_0", "q8_0 (19.1 KiB/t)"),
            ("q8_0/q4_0", "q8_0/q4_0 (14.6 KiB/t · K8/V4)"),
            ("q4_0", "q4_0 (10.1 KiB/t)"),
        ]
    if mf == FLASH_NEXT_MODEL_FAMILY:
        return [
            ("f16", "f16 (24.0 KiB/t)"),
            ("q8_0", "q8_0 (12.0 KiB/t)"),
            ("q4_0", "q4_0 (6.0 KiB/t)"),
        ]
    return KV_OPTIONS


def ctx_options_for_family(model_family: str | None) -> list[tuple[int, str]]:
    """Full ctx ladder for a family, ascending, with the YaRN extrapolation factor spelled out.

    No per-family ceiling is applied here any more: every choice is offered and the estimator
    decides. `estimate_resources` emits "GPU VRAM OVERFLOW ... guaranteed CUDA OOM crash" and the
    Colab launch pre-flight refuses it, so a card that cannot hold a 6M/10M KV pool still shows the
    option and its real reason for failing instead of silently hiding it.
    """
    mf = normalize_model_family(model_family)
    native = int(MODEL_FAMILIES[mf].get("native_ctx") or 262144)
    if mf == PRIVATE_MODEL_DISABLED:  # multi-slot pools above 1M share across slots without YaRN
        return list(CTX_OPTIONS)
    return [
        (v, f"{lbl} (YaRN x{v / native:g})" if v > native else lbl)
        for v, lbl in CTX_OPTIONS
    ]


def target_compatible_with_family(target_id: str, model_family: str | None) -> bool:
    return str(target_id or "").strip().lower() in MODEL_FAMILIES[normalize_model_family(model_family)]["compatible_targets"]


def compatible_targets_for_family(model_family: str | None) -> tuple[str, ...]:
    return MODEL_FAMILIES[normalize_model_family(model_family)]["compatible_targets"]


def incompatible_targets_for_family(model_family: str | None) -> tuple[str, ...]:
    compat = set(compatible_targets_for_family(model_family))
    return tuple(tid for tid in TARGET_ORDER if tid not in compat)


def compatible_families_for_target(target_id: str) -> tuple[str, ...]:
    tid = str(target_id or "").strip().lower()
    return tuple(mf for mf in MODEL_FAMILY_ORDER if tid in MODEL_FAMILIES[mf]["compatible_targets"])

QUANTS: dict[str, dict] = {
    "UD-IQ2_XS": {
        "label": "UD-IQ2_XS · ~2.2 bpw (12.1G+10.7G PLE = 22.8G · ~84%)",
        "short": "UD-IQ2_XS (2.2b·22.8G)",
        "bpw": "~2.2 bpw",
        "core_gib": 12.06,
        "engram_gib": 10.73,
        "active_gb": 1.15,
        "quality_pct": 84,
        "quality_tier": "2-bit Compact (~82-88% of full; softer on AIME/hard code)",
    },
    "UD-IQ2_M": {
        "label": "UD-IQ2_M · ~2.7 bpw (14.1G+10.7G PLE = 24.8G · ~88%)",
        "short": "UD-IQ2_M (2.7b·24.8G)",
        "bpw": "~2.7 bpw",
        "core_gib": 14.06,
        "engram_gib": 10.73,
        "active_gb": 1.35,
        "quality_pct": 88,
        "quality_tier": "2.7-bit Sharp (~87-90% of full; 100% GPU fit on 16 GB)",
    },
    "UD-Q2_K_XL": {
        "label": "UD-Q2_K_XL · ~2.9 bpw (15.1G+10.7G PLE = 25.8G · ~90%)",
        "short": "UD-Q2_K_XL (2.9b·25.8G)",
        "bpw": "~2.9 bpw",
        "core_gib": 15.05,
        "engram_gib": 10.73,
        "active_gb": 1.42,
        "quality_pct": 90,
        "quality_tier": "2.9-bit XL Hybrid (~89-91% of full; 3L RAM offload on 16 GB)",
    },
    "UD-Q3_K_XL": {
        "label": "UD-Q3_K_XL · ~3.4 bpw (18.0G+10.7G PLE = 28.8G · ~92%)",
        "short": "UD-Q3_K_XL (3.4b·28.8G)",
        "bpw": "~3.4 bpw",
        "core_gib": 18.03,
        "engram_gib": 10.73,
        "active_gb": 1.55,
        "quality_pct": 92,
        "quality_tier": "3-bit Dynamic (~91-94% of full; strong L4 headroom)",
    },
    "UD-IQ4_XS": {
        "label": "UD-IQ4_XS · ~4.2 bpw (19.1G+10.7G PLE = 29.8G · ~95%)",
        "short": "UD-IQ4_XS (4.2b·29.8G)",
        "bpw": "~4.2 bpw",
        "core_gib": 19.11,
        "engram_gib": 10.73,
        "active_gb": 1.75,
        "quality_pct": 95,
        "quality_tier": "4-bit Compact (~95-96% of full; best 4-bit fit on L4)",
    },
    "UD-Q4_K_XL": {
        "label": "UD-Q4_K_XL · ~4.7 bpw (23.0G+10.7G PLE = 33.8G · ~97%)",
        "short": "UD-Q4_K_XL (4.7b·33.8G)",
        "bpw": "~4.7 bpw",
        "core_gib": 23.02,
        "engram_gib": 10.73,
        "active_gb": 2.00,
        "quality_pct": 97,
        "quality_tier": "4-bit XL Sweet Spot (~97-98% of full)",
    },
    "UD-Q5_K_XL": {
        "label": "UD-Q5_K_XL · ~5.5 bpw (25.9G+14.3G PLE = 40.2G · ~99%)",
        "short": "UD-Q5_K_XL (5.5b·40.2G)",
        "bpw": "~5.5 bpw",
        "core_gib": 25.93,
        "engram_gib": 14.31,
        "active_gb": 2.30,
        "quality_pct": 99,
        "quality_tier": "5-bit High Precision (~98.5-99% of full)",
    },
    "UD-Q6_K_XL": {
        "label": "UD-Q6_K_XL · ~6.5 bpw (28.4G+20.3G PLE = 48.6G · ~99.5%)",
        "short": "UD-Q6_K_XL (6.5b·48.6G)",
        "bpw": "~6.5 bpw",
        "core_gib": 28.36,
        "engram_gib": 20.27,
        "active_gb": 2.65,
        "quality_pct": 99.5,
        "quality_tier": "6-bit Near-Lossless (~99.5% of full)",
    },
    "Q8_0": {
        "label": "Q8_0 · 8.0 bpw (35.6G+20.3G PLE = 55.9G · ~99.9%)",
        "short": "Q8_0 (8.0b·55.9G)",
        "bpw": "8.0 bpw",
        "core_gib": 35.61,
        "engram_gib": 20.27,
        "active_gb": 3.25,
        "quality_pct": 99.9,
        "quality_tier": "Full 8-bit Near-Lossless (~99.9% of full FP8/BF16)",
    },
    "UD-Q8_K_XL": {
        "label": "UD-Q8_K_XL · ~8.5 bpw (37.8G+20.3G PLE = 58.0G · ~99.95%)",
        "short": "UD-Q8_K_XL (8.5b·58.0G)",
        "bpw": "~8.5 bpw",
        "core_gib": 37.75,
        "engram_gib": 20.27,
        "active_gb": 3.45,
        "quality_pct": 99.95,
        "quality_tier": "Max 8-bit Reference (~99.95% of full BF16)",
    },
    # 2026-12-10 (owner asked for the full-size 100% model): the unquantized BF16 weights. The core needs an
    # 80-96 GB card (G4, H100, A100 80 GB); the 38.15 GiB BF16 engram always stays in CPU RAM.
    "BF16": {
        "label": "BF16 · 16 bpw full model (66.9G+38.2G PLE = 105.1G · 100%)",
        "short": "BF16 (16b·105G·100%)",
        "bpw": "16 bpw",
        "core_gib": 66.91,
        "engram_gib": 38.15,
        "active_gb": 6.50,
        "quality_pct": 100.0,
        "quality_tier": "Full Model (100% — the original unquantized BF16 weights)",
    },
}

QUANT_ORDER = list(QUANTS.keys())

# Exact local 16 GB GGUF layout (shard 1 of each Qwen4-35B-A3B quant),
# read from the GGUF tensor tables on 2026-12-10. GPU weights = total - token_embd (kept on CPU)
# - routed experts of every layer sent to CPU with -ot. Checked against llama-server's CUDA0 model
# buffer: IQ4_XS with layers 28-39 on CPU = 14,229.94 MiB (table: 14,230.0 MiB).
DESKTOP_USABLE_VRAM_MIB: float = 15849.0
DESKTOP_VRAM_CAP_GIB: float = round(DESKTOP_USABLE_VRAM_MIB / 1024.0, 2)  # 15.48 GiB usable CUDA0
DESKTOP_DEFAULT_MTP_KV_TYPE: str = "q4_0"

DESKTOP_QWEN4_GGUF_MIB: dict[str, dict] = {
    "UD-IQ2_M": {"total": 14383.1, "token_embd": 272.8, "blk40": 464.2, "experts": [262.0] * 8 + [306.0] * 32},
    "UD-IQ2_XS": {"total": 12343.5, "token_embd": 272.8, "blk40": 464.2, "experts": [230.0] * 24 + [262.0] * 16},
    "UD-IQ4_XS": {"total": 19555.4, "token_embd": 333.4, "blk40": 566.4, "experts": [416.0] * 40},
    "UD-Q2_K_XL": {"total": 15402.3, "token_embd": 272.8, "blk40": 464.2, "experts": [306.0] * 16 + [332.0] * 8 + [306.0] * 8 + [332.0] * 8},
    "UD-Q3_K_XL": {"total": 18453.3, "token_embd": 272.8, "blk40": 464.2, "experts": [364.0] * 24 + [416.0] * 16},
    "UD-Q4_K_XL": {"total": 23563.5, "token_embd": 272.8, "blk40": 566.4, "experts": [464.0] * 16 + [498.0] * 8 + [562.0] * 16},
    "UD-Q5_K_XL": {"total": 26538.5, "token_embd": 397.9, "blk40": 674.9, "experts": [562.0] * 32 + [630.0] * 8},
}

# Decomposed non-KV Desktop overhead (exact KV + QSA indexer + MTP draft KV accounted explicitly).
DESKTOP_QWEN4_OVERHEAD_BASE_MIB = 340.0
DESKTOP_QWEN4_OVERHEAD_PER_TOK_MIB = 0.00620  # compute/attention scratch at ubatch=512 (QSA idx & MTP KV explicit)
DESKTOP_QWEN4_OVERHEAD_PER_SLOT_MIB = 136.0
DESKTOP_QWEN4_PEAK_BURST_BASE_MIB = 100.0
DESKTOP_QWEN4_PEAK_BURST_PER_SLOT_MIB = 39.0
# Catalog bar for measured Desktop usable CUDA0 (15.48 GiB = 15,849 MiB, driver 462 MiB excluded): >=256 MiB free.
DESKTOP_QWEN4_CATALOG_MIN_FREE_GIB = 0.25


def _desktop_qwen4_measured(preset: dict) -> bool:
    """True when a preset's estimate comes from the measured Desktop Qwen4 tables (exact GGUF weights)."""
    return (
        str(preset.get("target") or "").strip().lower() == "desktop"
        and normalize_model_family(str(preset.get("model_family") or "")) in QWEN4_FAMILIES
        and str(preset.get("quant") or "") in DESKTOP_QWEN4_GGUF_MIB
    )


def _offloaded_moe_layer_set(extra_ot: str = "", *, total_layers: int = 40) -> set[int]:
    """Distinct layers whose routed MoE experts `extra_ot` sends to CPU."""
    s_ot = str(extra_ot or "").strip()
    out: set[int] = set()
    if not s_ot or "=CPU" not in s_ot.upper():
        return out
    for m in re.finditer(r"blk\\?\.\(?([0-9|]+)\)?\\?\.ffn_[^,\s]*=CPU", s_ot, flags=re.IGNORECASE):
        for tok in m.group(1).split("|"):
            if tok.isdigit() and 0 <= int(tok) < total_layers:
                out.add(int(tok))
    return out

# Ladder continues past 1M for small/hybrid models and multi-M KV pools. Fit is decided per
# target by estimate_resources -> risk_level / critical_warnings, not by a hard ctx ceiling: a
# 10M choice reports GPU VRAM OVERFLOW on any card that cannot hold KV + QSA indexer + weights.
# Values are MiB multiples so YaRN factors (ctx / native_ctx) stay round.
CTX_OPTIONS = [
    (32768, "32K"),
    (49152, "48K"),
    (65536, "64K"),
    (81920, "80K"),
    (98304, "96K"),
    (106496, "104K"),
    (131072, "128K"),
    (196608, "192K"),
    (262144, "256K"),
    (393216, "384K"),
    (524288, "512K"),
    (786432, "768K"),
    (1048576, "1M"),
    (1572864, "1.5M"),
    (2097152, "2M"),
    (2621440, "2.5M"),
    (3145728, "3M"),
    (4194304, "4M"),
    (5242880, "5M"),
    (6291456, "6M"),
    (8388608, "8M"),
    (10485760, "10M"),
    (12582912, "12M"),
    (16777216, "16M"),
    (19922944, "19M"),
    (20971520, "20M"),
]

KV_OPTIONS = [
    ("f16", "f16 (20.0 KiB/t)"),
    ("q8_0", "q8_0 (10.6 KiB/t · Q8 idx)"),
    ("q8_0/q4_0", "q8_0/q4_0 (8.1 KiB/t · K8/V4)"),
    ("q4_0", "q4_0 (5.6 KiB/t)"),
]

COMP_OPTIONS = [
    (7000, "7K"),
    (8000, "8K"),
    (10000, "10K"),
    (12000, "12K"),
    (14000, "14K"),
    (16000, "16K"),
    (18000, "18K"),
    (20000, "20K"),
    (22000, "22K"),
    (24000, "24K"),
    (26000, "26K"),
    (28000, "28K"),
    (32000, "32K"),
    (36000, "36K"),
    (39000, "39K"),
    (40000, "40K"),
    (42000, "42K"),
    (48000, "48K"),
    (52000, "52K"),
    (56000, "56K"),
    (64000, "64K"),
    (72000, "72K"),
    (78000, "78K"),
    (96000, "96K"),
    (104000, "104K"),
    (112000, "112K"),
    (120000, "120K"),
    (128000, "128K"),
    (140000, "140K"),
    (156000, "156K"),
    (160000, "160K"),
    (180000, "180K"),
    (192000, "192K"),
    (208000, "208K"),
    (240000, "240K"),
    (256000, "256K"),
    (384000, "384K"),
    (524288, "512K"),
    (786432, "768K"),
    (1048576, "1M"),
    (1572864, "1.5M"),
    (2097152, "2M"),
    (2621440, "2.5M"),
    (3145728, "3M"),
    (4194304, "4M"),
    (5242880, "5M"),
    (6291456, "6M"),
    (8388608, "8M"),
    (10485760, "10M"),
]
CHILD_COMP_OPTIONS = [(0, "Off (Solo)")] + COMP_OPTIONS

DEPTH_OPTIONS = ["auto", "1", "2", "3", "4", "8", "16"]
# Quick choices. The editor also accepts exact whole minutes, including zero.
IDLE_OPTIONS = [(n, f"{n} min" if n else "Off") for n in (15, 1, 5, 10, 20, 30, 45, 60, 90, 120, 180, 240, 0)]


def _idle_minutes(target, *sources):
    for source in sources:
        if isinstance(source, dict):
            for field in ("idle_timeout_min", "idle_timeout"):
                value = source.get(field)
                if type(value) is int and value >= 0:
                    return value
    return 0 if target == "desktop" else 15


def _window_limit(record, pool=None):
    total = int(pool or record["ctx"])
    windows = max(1, int(record.get("instance_slots") or 1))
    return min(total, int(record.get("per_instance_ctx") or total // windows))


def _reply_tokens(*sources):
    """Current preset or configured override. Older slots may predate this field."""
    for source in sources:
        if isinstance(source, dict):
            value = source.get("output_limit")
            if type(value) is int and 0 < value <= 2**31 - 1:
                return value
    return 8192


def _desktop_idle_minutes(record):
    # Legacy window records always wrote 15, even though Desktop had no timer.
    # An explicit setting is persisted with the instance and its locked config.
    return _idle_minutes("desktop", {"idle_timeout_min":record.get("idle_timeout_min")},
                         record.get("locked_preset_config"))


def _effective_pool(target, family, quant, kv, extra_ot, pool):
    # Keep the preview in sync with the no-offload CUDA graph guard in run_backend.sh.
    if (target == "desktop" and family != FLASH_NEXT_MODEL_FAMILY and quant == "UD-IQ2_XS"
            and kv == "f8_e4m3" and not extra_ot):
        return min(pool, 118784)
    return pool

TARGETS: list[dict] = [
    {
        "id": "desktop",
        "title": LOCAL_GPU_TITLE,
        "compact_title": LOCAL_GPU_COMPACT,
        "subtitle": "16 GB · Local GPU",
        "cost": "0 CU/hr · Local",
        "cost_short": "0 CU/hr",
        "vram_gib": DESKTOP_VRAM_CAP_GIB,
        "ram_gib": 31.0,
        "bw_gbs": 448.0,
        "cu_low": 0.0,
        "cu_high": 0.0,
        "lock_quant": None,
        "lock_engram": None,
        "default_preset": "desktop-base-balanced",
        "defaults": {
            "quant": "UD-IQ2_XS",
            "engram": "cpu",
            "ctx": 65536,
            "kv_type": "f16",
            "slots": 4,
            "subagents": 2,
            "spawn_depth": 1,
            "depth": "1",
            "parent_comp": 52000,
            "child_comp": 18000,
        },
    },
    {
        "id": "t4",
        "title": "Colab · NVIDIA T4 (High-RAM)",
        "compact_title": "Colab T4 High-RAM (15G/51G)",
        "subtitle": "15 GB GDDR6 · 51 GB RAM · 320 GB/s",
        "vram_gib": 15.0,
        "ram_gib": 51.0,
        "bw_gbs": 320.0,
        "lock_quant": None,
        "lock_engram": None,
        "default_preset": "t4-base-balanced",
        "defaults": {
            "quant": "UD-IQ2_XS",
            "engram": "cpu",
            "ctx": 49152,
            "kv_type": "q8_0",
            "slots": 3,
            "subagents": 2,
            "spawn_depth": 1,
            "depth": "1",
            "parent_comp": 39000,
            "child_comp": 12000,
            "extra_ot": r"blk\.(38|39)\.ffn_.*_exps=CPU",
        },
    },
    {
        "id": "l4",
        "title": "Colab · NVIDIA L4",
        "compact_title": "Colab L4 Ada (24G/53G)",
        "subtitle": "24 GB GDDR6 · 53 GB RAM · Ada FP8/BF16",
        "vram_gib": 22.5,
        "ram_gib": 53.0,
        "bw_gbs": 300.0,
        "lock_quant": None,
        "lock_engram": None,
        "default_preset": "l4-base-squad-3bit",
        "defaults": {
            "quant": "UD-IQ4_XS",
            "engram": "cpu",
            "ctx": 65536,
            "kv_type": "q8_0",
            "slots": 4,
            "subagents": 2,
            "spawn_depth": 1,
            "depth": "1",
            "parent_comp": 52000,
            "child_comp": 18000,
            "extra_ot": r"blk\.(37|38|39)\.ffn_.*_exps=CPU",
        },
    },
    {
        "id": "a100-40",
        "title": "Colab · NVIDIA A100 40GB (Standard)",
        "compact_title": "Colab A100 40GB Std (40G/83G)",
        "subtitle": "40 GB HBM2e · 83.5 GB RAM · 1.56 TB/s SM80",
        "vram_gib": 40.0,
        "ram_gib": 83.5,
        "bw_gbs": 1555.0,
        "lock_quant": None,
        "lock_engram": None,
        "default_preset": "a100-40-base-balanced",
        "defaults": {
            "quant": "UD-Q6_K_XL",
            "engram": "cpu",
            "ctx": 262144,
            "kv_type": "q8_0",
            "slots": 4,
            "subagents": 2,
            "spawn_depth": 1,
            "depth": "1",
            "parent_comp": 208000,
            "child_comp": 42000,
        },
    },
    {
        "id": "a100",
        "title": "Colab · NVIDIA A100 80GB High-RAM",
        "compact_title": "Colab A100 80GB HR (80G/167G)",
        "subtitle": "80 GB HBM2e · 167 GB RAM · 2.04 TB/s SM80",
        "vram_gib": 80.0,
        "ram_gib": 167.0,
        "bw_gbs": 2039.0,
        "lock_quant": None,
        "lock_engram": None,
        "default_preset": "a100-base-squad-4",
        "defaults": {
            "quant": "UD-Q6_K_XL",
            "engram": "gpu",
            "ctx": 524288,
            "kv_type": "f16",
            "slots": 6,
            "subagents": 4,
            "spawn_depth": 2,
            "depth": "1",
            "parent_comp": 208000,
            "child_comp": 52000,
        },
    },
    {
        "id": "g4",
        "title": "Colab · G4 RTX PRO 6000 Blackwell ★ Best Value",
        "compact_title": "Colab G4 RTX PRO 6000 ★ (96G)",
        "subtitle": "96 GB GDDR7 · 96-176 GB RAM · 1.8 TB/s SM120",
        "vram_gib": G4_VRAM_GIB,
        "ram_gib": 96.0,
        "bw_gbs": 1800.0,
        "lock_quant": None,
        "lock_engram": None,
        "default_preset": "g4-base-squad-4",
        "defaults": {
            "quant": "UD-Q6_K_XL",
            "engram": "gpu",
            "ctx": 524288,
            "kv_type": "f16",
            "slots": 6,
            "subagents": 4,
            "spawn_depth": 2,
            "depth": "1",
            "parent_comp": 208000,
            "child_comp": 64000,
        },
    },
    {
        "id": "h100",
        "title": "Colab · NVIDIA H100 Hopper",
        "compact_title": "Colab H100 Hopper (80G/176G)",
        "subtitle": "80 GB HBM3 · 176 GB RAM · 3.35 TB/s Max Speed",
        "vram_gib": 80.0,
        "ram_gib": 176.0,
        "bw_gbs": 3350.0,
        "lock_quant": None,
        "lock_engram": None,
        "default_preset": "h100-base-squad-4",
        "defaults": {
            "quant": "UD-Q6_K_XL",
            "engram": "gpu",
            "ctx": 524288,
            "kv_type": "f16",
            "slots": 6,
            "subagents": 4,
            "spawn_depth": 2,
            "depth": "1",
            "parent_comp": 208000,
            "child_comp": 52000,
        },
    },
]
TARGET_BY_ID = {t["id"]: t for t in TARGETS}
TARGET_BY_ID["hpcc"] = {
    "id": "hpcc",
    "title": "Cluster GPU (48 GB)",
    "compact_title": "Cluster GPU (48G/140G)",
    "subtitle": "48 GB GDDR6 · 140 GB RAM · 960 GB/s Ada",
    "cost": "0 CU/hr · HPCC",
    "cost_short": "0 CU/hr",
    "vram_gib": 48.0,
    "ram_gib": 140.0,
    "bw_gbs": 960.0,
    "cu_low": 0.0,
    "cu_high": 0.0,
    "lock_quant": None,
    "lock_engram": None,
    "default_preset": "hpcc-base-balanced",
    "defaults": {
        "quant": "UD-Q4_K_XL",
        "engram": "gpu",
        "ctx": 131072,
        "kv_type": "f8_e4m3",
        "slots": 8,
        "subagents": 2,
        "spawn_depth": 1,
        "depth": "1",
        "parent_comp": 104000,
        "child_comp": 32000,
    },
}
TARGET_ORDER: tuple[str, ...] = ("desktop", "t4", "l4", "a100-40", "a100", "g4", "h100")


def format_target_short(tid: str) -> str:
    k = str(tid or "").strip().lower()
    return {
        "desktop": "Desktop",
        "t4": "T4",
        "l4": "L4",
        "a100-40": "A100-40G",
        "a100": "A100-80G",
        "g4": "G4",
        "h100": "H100",
        "hpcc": "HPCC",
    }.get(k, k.upper() or "GPU")


# ---------------------------------------------------------------------------
# Per-GPU Card Presets (46 safe profiles: 39 core + 4 FP8-KV + 3 Desktop higher-quant)
# Desktop=8, T4=4, L4=6, A100-40=5, A100=7, G4=8, H100=8
# ---------------------------------------------------------------------------
CARD_PRESETS: dict[str, list[dict]] = {
    "desktop": [
        {
            "id": "desktop-solo",
            "target": "desktop",
            "label": "Solo Max (128K · Free)",
            "badge": "Solo · Free",
            "default": False,
            "quant": "UD-IQ2_XS",
            "engram": "cpu",
            "ctx": 131072,
            "kv_type": "q8_0",
            "slots": 1,
            "subagents": 0,
            "spawn_depth": 0,
            "depth": "1",
            "parent_comp": 104000,
            "child_comp": 0,
        },
        {
            "id": "desktop-solo-fp8kv",
            "target": "desktop",
            "label": "Solo FP8-KV (128K · f8_e4m3)",
            "badge": "Solo · FP8-KV",
            "default": False,
            "quant": "UD-IQ2_XS",
            "engram": "cpu",
            "ctx": 131072,
            "kv_type": "f8_e4m3",
            "slots": 1,
            "subagents": 0,
            "spawn_depth": 0,
            "depth": "1",
            "parent_comp": 104000,
            "child_comp": 0,
        },
        {
            "id": "desktop-iq2m-solo",
            "target": "desktop",
            "label": "Solo Sharp (IQ2_M · 88% GPU + 5L RAM · 64K FP8-KV)",
            "badge": "Solo · Sharp",
            "default": False,
            "quant": "UD-IQ2_M",
            "engram": "cpu",
            "ctx": 65536,
            "kv_type": "f8_e4m3",
            "slots": 1,
            "subagents": 0,
            "spawn_depth": 0,
            "depth": "1",
            "parent_comp": 52000,
            "child_comp": 0,
            "extra_ot": r"blk\.(35|36|37|38|39)\.ffn_.*_exps=CPU",
        },
        {
            "id": "desktop-q2kxl-solo",
            "target": "desktop",
            "label": "Solo XL Hybrid (Q2_K_XL · 78% GPU + 9L RAM · 64K FP8-KV)",
            "badge": "Solo · 9L Hybrid",
            "default": False,
            "quant": "UD-Q2_K_XL",
            "engram": "cpu",
            "ctx": 65536,
            "kv_type": "f8_e4m3",
            "slots": 1,
            "subagents": 0,
            "spawn_depth": 0,
            "depth": "1",
            "parent_comp": 52000,
            "child_comp": 0,
            "extra_ot": r"blk\.(31|32|33|34|35|36|37|38|39)\.ffn_.*_exps=CPU",
        },
        {
            "id": "desktop-q3kxl-solo",
            "target": "desktop",
            "label": "Solo 3-Bit XL Max (Q3_K_XL · 63% GPU + 15L RAM · 64K FP8-KV)",
            "badge": "Solo · 15L Max",
            "default": False,
            "quant": "UD-Q3_K_XL",
            "engram": "cpu",
            "ctx": 65536,
            "kv_type": "f8_e4m3",
            "slots": 1,
            "subagents": 0,
            "spawn_depth": 0,
            "depth": "1",
            "parent_comp": 52000,
            "child_comp": 0,
            "extra_ot": r"blk\.(25|26|27|28|29|30|31|32|33|34|35|36|37|38|39)\.ffn_.*_exps=CPU",
        },
        {
            "id": "desktop-solo-deep",
            "target": "desktop",
            "label": "Solo Deep (4-Seat · 64K f16)",
            "badge": "Solo · Depth 4",
            "default": False,
            "quant": "UD-IQ2_XS",
            "engram": "cpu",
            "ctx": 65536,
            "kv_type": "f16",
            "slots": 4,
            "subagents": 0,
            "spawn_depth": 0,
            "depth": "4",
            "parent_comp": 52000,
            "child_comp": 0,
        },
        {
            "id": "desktop-balanced",
            "target": "desktop",
            "label": "Daily Balanced (2 Agents · 64K f16)",
            "badge": "Default · Free",
            "default": True,
            "quant": "UD-IQ2_XS",
            "engram": "cpu",
            "ctx": 65536,
            "kv_type": "f16",
            "slots": 4,
            "subagents": 2,
            "spawn_depth": 1,
            "depth": "1",
            "parent_comp": 52000,
            "child_comp": 18000,
        },
        {
            "id": "desktop-squad",
            "target": "desktop",
            "label": "3-Agent Light Team (64K f16)",
            "badge": "Free Team",
            "default": False,
            "quant": "UD-IQ2_XS",
            "engram": "cpu",
            "ctx": 65536,
            "kv_type": "f16",
            "slots": 4,
            "subagents": 3,
            "spawn_depth": 1,
            "depth": "1",
            "parent_comp": 52000,
            "child_comp": 18000,
        },
    ],
    "t4": [
        {
            "id": "t4-solo",
            "target": "t4",
            "label": "Budget Solo Max (64K)",
            "badge": "Solo · Cheap",
            "default": False,
            "quant": "UD-IQ2_XS",
            "engram": "cpu",
            "ctx": 65536,
            "kv_type": "q8_0",
            "slots": 1,
            "subagents": 0,
            "spawn_depth": 0,
            "depth": "1",
            "parent_comp": 52000,
            "child_comp": 0,
        },
        {
            "id": "t4-solo-deep",
            "target": "t4",
            "label": "Budget Solo Deep (3L RAM · 48K)",
            "badge": "Solo · Depth 3",
            "default": False,
            "quant": "UD-IQ2_XS",
            "engram": "cpu",
            "ctx": 49152,
            "kv_type": "q8_0",
            "slots": 4,
            "subagents": 0,
            "spawn_depth": 0,
            "depth": "3",
            "parent_comp": 39000,
            "child_comp": 0,
            "extra_ot": r"blk\.(37|38|39)\.ffn_.*_exps=CPU",
        },
        {
            "id": "t4-balanced",
            "target": "t4",
            "label": "Budget 2-Agent (2L RAM · 48K)",
            "badge": "Default",
            "default": True,
            "quant": "UD-IQ2_XS",
            "engram": "cpu",
            "ctx": 49152,
            "kv_type": "q8_0",
            "slots": 3,
            "subagents": 2,
            "spawn_depth": 1,
            "depth": "1",
            "parent_comp": 39000,
            "child_comp": 12000,
            "extra_ot": r"blk\.(38|39)\.ffn_.*_exps=CPU",
        },
        {
            "id": "t4-squad",
            "target": "t4",
            "label": "Budget 3-Agent (3L RAM · 48K)",
            "badge": "Light Team",
            "default": False,
            "quant": "UD-IQ2_XS",
            "engram": "cpu",
            "ctx": 49152,
            "kv_type": "q8_0",
            "slots": 4,
            "subagents": 3,
            "spawn_depth": 1,
            "depth": "1",
            "parent_comp": 39000,
            "child_comp": 10000,
            "extra_ot": r"blk\.(37|38|39)\.ffn_.*_exps=CPU",
        },
    ],
    "l4": [
        {
            "id": "l4-solo-4bit",
            "target": "l4",
            "label": "Solo Max (4-Bit · 48K q8)",
            "badge": "Solo · 4-Bit",
            "default": False,
            "quant": "UD-IQ4_XS",
            "engram": "cpu",
            "ctx": 49152,
            "kv_type": "q8_0",
            "slots": 1,
            "subagents": 0,
            "spawn_depth": 0,
            "depth": "1",
            "parent_comp": 39000,
            "child_comp": 0,
        },
        {
            "id": "l4-solo-fp8kv",
            "target": "l4",
            "label": "Solo FP8-KV (4-Bit · 32K f8)",
            "badge": "Solo · FP8-KV",
            "default": False,
            "quant": "UD-IQ4_XS",
            "engram": "cpu",
            "ctx": 32768,
            "kv_type": "f8_e4m3",
            "slots": 1,
            "subagents": 0,
            "spawn_depth": 0,
            "depth": "1",
            "parent_comp": 26000,
            "child_comp": 0,
        },
        {
            "id": "l4-solo-deep",
            "target": "l4",
            "label": "Solo Deep (4-Bit 3L RAM · 4-Seat)",
            "badge": "Solo · Depth 4",
            "default": False,
            "quant": "UD-IQ4_XS",
            "engram": "cpu",
            "ctx": 65536,
            "kv_type": "q8_0",
            "slots": 4,
            "subagents": 0,
            "spawn_depth": 0,
            "depth": "4",
            "parent_comp": 52000,
            "child_comp": 0,
            "extra_ot": r"blk\.(37|38|39)\.ffn_.*_exps=CPU",
        },
        {
            "id": "l4-balanced-4bit",
            "target": "l4",
            "label": "Cheapest Strong (2 Agents · 3L RAM q8)",
            "badge": "Cheapest Strong",
            "default": True,
            "quant": "UD-IQ4_XS",
            "engram": "cpu",
            "ctx": 65536,
            "kv_type": "q8_0",
            "slots": 4,
            "subagents": 2,
            "spawn_depth": 1,
            "depth": "1",
            "parent_comp": 52000,
            "child_comp": 18000,
            "extra_ot": r"blk\.(37|38|39)\.ffn_.*_exps=CPU",
        },
        {
            "id": "l4-squad-3bit",
            "target": "l4",
            "label": "4-Agent Squad (3-Bit 3L RAM · 96K)",
            "badge": "4-Agent Squad",
            "default": False,
            "quant": "UD-Q3_K_XL",
            "engram": "cpu",
            "ctx": 98304,
            "kv_type": "q8_0",
            "slots": 6,
            "subagents": 4,
            "spawn_depth": 1,
            "depth": "1",
            "parent_comp": 78000,
            "child_comp": 18000,
            "extra_ot": r"blk\.(37|38|39)\.ffn_.*_exps=CPU",
        },
        {
            "id": "l4-swarm-2bit",
            "target": "l4",
            "label": "6-Agent Swarm (2-Bit · 192K)",
            "badge": "6-Agent Swarm",
            "default": False,
            "quant": "UD-IQ2_XS",
            "engram": "cpu",
            "ctx": 196608,
            "kv_type": "q8_0",
            "slots": 8,
            "subagents": 6,
            "spawn_depth": 1,
            "depth": "1",
            "parent_comp": 140000,
            "child_comp": 18000,
        },
    ],
    "a100-40": [
        {
            "id": "a100-40-turbo-solo",
            "target": "a100-40",
            "label": "Solo Turbo (4-Bit GPU PLE · 96K)",
            "badge": "Solo · Turbo",
            "default": False,
            "quant": "UD-Q4_K_XL",
            "engram": "gpu",
            "ctx": 98304,
            "kv_type": "q8_0",
            "slots": 2,
            "subagents": 0,
            "spawn_depth": 0,
            "depth": "1",
            "parent_comp": 78000,
            "child_comp": 0,
        },
        {
            "id": "a100-40-precision-solo",
            "target": "a100-40",
            "label": "Solo Precision (6-Bit · 256K f16)",
            "badge": "Solo · 6-Bit",
            "default": False,
            "quant": "UD-Q6_K_XL",
            "engram": "cpu",
            "ctx": 262144,
            "kv_type": "f16",
            "slots": 2,
            "subagents": 0,
            "spawn_depth": 0,
            "depth": "1",
            "parent_comp": 208000,
            "child_comp": 0,
        },
        {
            "id": "a100-40-balanced",
            "target": "a100-40",
            "label": "Balanced 2-Agent (6-Bit · 256K)",
            "badge": "2-Agent 6-Bit",
            "default": True,
            "quant": "UD-Q6_K_XL",
            "engram": "cpu",
            "ctx": 262144,
            "kv_type": "q8_0",
            "slots": 4,
            "subagents": 2,
            "spawn_depth": 1,
            "depth": "1",
            "parent_comp": 208000,
            "child_comp": 42000,
        },
        {
            "id": "a100-40-squad-4",
            "target": "a100-40",
            "label": "4-Agent Squad (5-Bit · 256K)",
            "badge": "4-Agent Squad",
            "default": False,
            "quant": "UD-Q5_K_XL",
            "engram": "cpu",
            "ctx": 262144,
            "kv_type": "q8_0",
            "slots": 6,
            "subagents": 4,
            "spawn_depth": 2,
            "depth": "1",
            "parent_comp": 208000,
            "child_comp": 32000,
        },
        {
            "id": "a100-40-team-6",
            "target": "a100-40",
            "label": "6-Agent Team (4-Bit · 384K)",
            "badge": "6-Agent Team",
            "default": False,
            "quant": "UD-Q4_K_XL",
            "engram": "cpu",
            "ctx": 393216,
            "kv_type": "q8_0",
            "slots": 8,
            "subagents": 6,
            "spawn_depth": 2,
            "depth": "1",
            "parent_comp": 208000,
            "child_comp": 28000,
        },
    ],
    "a100": [
        {
            "id": "a100-turbo-solo",
            "target": "a100",
            "label": "Solo Turbo (4-Bit · 512K f16)",
            "badge": "Solo · Turbo",
            "default": False,
            "quant": "UD-Q4_K_XL",
            "engram": "gpu",
            "ctx": 524288,
            "kv_type": "f16",
            "slots": 2,
            "subagents": 0,
            "spawn_depth": 0,
            "depth": "1",
            "parent_comp": 208000,
            "child_comp": 0,
        },
        {
            "id": "a100-precision-solo",
            "target": "a100",
            "label": "Solo Precision (6-Bit · 384K f16)",
            "badge": "Solo · 6-Bit",
            "default": False,
            "quant": "UD-Q6_K_XL",
            "engram": "gpu",
            "ctx": 393216,
            "kv_type": "f16",
            "slots": 2,
            "subagents": 0,
            "spawn_depth": 0,
            "depth": "1",
            "parent_comp": 208000,
            "child_comp": 0,
        },
        {
            "id": "a100-ref-q8-solo",
            "target": "a100",
            "label": "Solo Reference (8-Bit · 256K f16)",
            "badge": "Solo · 8-Bit",
            "default": False,
            "quant": "UD-Q8_K_XL",
            "engram": "gpu",
            "ctx": 262144,
            "kv_type": "f16",
            "slots": 2,
            "subagents": 0,
            "spawn_depth": 0,
            "depth": "1",
            "parent_comp": 208000,
            "child_comp": 0,
        },
        {
            "id": "a100-solo-deep",
            "target": "a100",
            "label": "Solo Deep (4-Seat · 6-Bit f16)",
            "badge": "Solo · Depth 4",
            "default": False,
            "quant": "UD-Q6_K_XL",
            "engram": "gpu",
            "ctx": 393216,
            "kv_type": "f16",
            "slots": 5,
            "subagents": 0,
            "spawn_depth": 0,
            "depth": "4",
            "parent_comp": 208000,
            "child_comp": 0,
        },
        {
            "id": "a100-squad-4",
            "target": "a100",
            "label": "4-Agent Squad (6-Bit · 512K f16)",
            "badge": "4-Agent Squad",
            "default": True,
            "quant": "UD-Q6_K_XL",
            "engram": "gpu",
            "ctx": 524288,
            "kv_type": "f16",
            "slots": 6,
            "subagents": 4,
            "spawn_depth": 2,
            "depth": "1",
            "parent_comp": 208000,
            "child_comp": 52000,
        },
        {
            "id": "a100-team-8",
            "target": "a100",
            "label": "8-Agent Team (6-Bit · 512K)",
            "badge": "8-Agent Team",
            "default": False,
            "quant": "UD-Q6_K_XL",
            "engram": "gpu",
            "ctx": 524288,
            "kv_type": "q8_0",
            "slots": 10,
            "subagents": 8,
            "spawn_depth": 2,
            "depth": "1",
            "parent_comp": 208000,
            "child_comp": 40000,
        },
        {
            "id": "a100-swarm-12",
            "target": "a100",
            "label": "12-Agent Swarm (5-Bit · 512K)",
            "badge": "12-Agent Swarm",
            "default": False,
            "quant": "UD-Q5_K_XL",
            "engram": "gpu",
            "ctx": 524288,
            "kv_type": "q8_0",
            "slots": 14,
            "subagents": 12,
            "spawn_depth": 2,
            "depth": "1",
            "parent_comp": 208000,
            "child_comp": 32000,
        },
    ],
    "g4": [
        {
            "id": "g4-solo-max",
            "target": "g4",
            "label": "Solo Max (8-Bit · 512K f16)",
            "badge": "Solo · Max",
            "default": False,
            "quant": "UD-Q8_K_XL",
            "engram": "gpu",
            "ctx": 524288,
            "kv_type": "f16",
            "slots": 2,
            "subagents": 0,
            "spawn_depth": 0,
            "depth": "1",
            "parent_comp": 208000,
            "child_comp": 0,
        },
        {
            "id": "g4-solo-deep",
            "target": "g4",
            "label": "Solo Deep (8-Bit · 4-Seat f16)",
            "badge": "Solo · Depth 4",
            "default": False,
            "quant": "UD-Q8_K_XL",
            "engram": "gpu",
            "ctx": 393216,
            "kv_type": "f16",
            "slots": 5,
            "subagents": 0,
            "spawn_depth": 0,
            "depth": "4",
            "parent_comp": 208000,
            "child_comp": 0,
        },
        {
            "id": "g4-turbo-solo",
            "target": "g4",
            "label": "Solo Turbo (4-Bit · 512K f16)",
            "badge": "Solo · Turbo",
            "default": False,
            "quant": "UD-Q4_K_XL",
            "engram": "gpu",
            "ctx": 524288,
            "kv_type": "f16",
            "slots": 2,
            "subagents": 0,
            "spawn_depth": 0,
            "depth": "1",
            "parent_comp": 208000,
            "child_comp": 0,
        },
        {
            "id": "g4-turbo-squad-4",
            "target": "g4",
            "label": "4-Agent Turbo Squad (4-Bit · 512K f16)",
            "badge": "4-Agent Turbo",
            "default": False,
            "quant": "UD-Q4_K_XL",
            "engram": "gpu",
            "ctx": 524288,
            "kv_type": "f16",
            "slots": 6,
            "subagents": 4,
            "spawn_depth": 2,
            "depth": "1",
            "parent_comp": 208000,
            "child_comp": 64000,
        },
        {
            "id": "g4-turbo-fp8kv",
            "target": "g4",
            "label": "Solo Turbo FP8-KV (4-Bit · 512K)",
            "badge": "Solo · FP8-KV",
            "default": False,
            "quant": "UD-Q4_K_XL",
            "engram": "gpu",
            "ctx": 524288,
            "kv_type": "f8_e4m3",
            "slots": 2,
            "subagents": 0,
            "spawn_depth": 0,
            "depth": "1",
            "parent_comp": 208000,
            "child_comp": 0,
        },
        {
            "id": "g4-balanced-2",
            "target": "g4",
            "label": "2-Agent Powerhouse (8-Bit · 512K)",
            "badge": "2-Agent 8-Bit",
            "default": False,
            "quant": "UD-Q8_K_XL",
            "engram": "gpu",
            "ctx": 524288,
            "kv_type": "f16",
            "slots": 4,
            "subagents": 2,
            "spawn_depth": 1,
            "depth": "1",
            "parent_comp": 208000,
            "child_comp": 64000,
        },
        {
            "id": "g4-squad-4",
            "target": "g4",
            "label": "4-Agent Squad (6-Bit · 512K f16)",
            "badge": "4-Agent Squad",
            "default": True,
            "quant": "UD-Q6_K_XL",
            "engram": "gpu",
            "ctx": 524288,
            "kv_type": "f16",
            "slots": 6,
            "subagents": 4,
            "spawn_depth": 2,
            "depth": "1",
            "parent_comp": 208000,
            "child_comp": 64000,
        },
        {
            "id": "g4-swarm-8",
            "target": "g4",
            "label": "8-Agent Swarm (6-Bit · 512K)",
            "badge": "8-Agent Swarm",
            "default": False,
            "quant": "UD-Q6_K_XL",
            "engram": "gpu",
            "ctx": 524288,
            "kv_type": "q8_0",
            "slots": 10,
            "subagents": 8,
            "spawn_depth": 2,
            "depth": "1",
            "parent_comp": 208000,
            "child_comp": 48000,
        },
        {
            "id": "g4-big-swarm-16",
            "target": "g4",
            "label": "Big Swarm (16 Agents · 5-Bit 1M)",
            "badge": "16-Agent 1M",
            "default": False,
            "quant": "UD-Q5_K_XL",
            "engram": "gpu",
            "ctx": 1048576,
            "kv_type": "q8_0",
            "slots": 18,
            "subagents": 16,
            "spawn_depth": 2,
            "depth": "1",
            "parent_comp": 208000,
            "child_comp": 42000,
        },
    ],
    "h100": [
        {
            "id": "h100-solo-beast",
            "target": "h100",
            "label": "Solo Max (8-Bit · 384K f16)",
            "badge": "Solo · Max",
            "default": False,
            "quant": "UD-Q8_K_XL",
            "engram": "gpu",
            "ctx": 393216,
            "kv_type": "f16",
            "slots": 2,
            "subagents": 0,
            "spawn_depth": 0,
            "depth": "1",
            "parent_comp": 208000,
            "child_comp": 0,
        },
        {
            "id": "h100-solo-deep",
            "target": "h100",
            "label": "Solo Deep (8-Bit · 4-Seat f16)",
            "badge": "Solo · Depth 4",
            "default": False,
            "quant": "UD-Q8_K_XL",
            "engram": "gpu",
            "ctx": 262144,
            "kv_type": "f16",
            "slots": 5,
            "subagents": 0,
            "spawn_depth": 0,
            "depth": "4",
            "parent_comp": 208000,
            "child_comp": 0,
        },
        {
            "id": "h100-turbo-solo",
            "target": "h100",
            "label": "Solo Turbo (4-Bit · 512K f16)",
            "badge": "Solo · Turbo",
            "default": False,
            "quant": "UD-Q4_K_XL",
            "engram": "gpu",
            "ctx": 524288,
            "kv_type": "f16",
            "slots": 2,
            "subagents": 0,
            "spawn_depth": 0,
            "depth": "1",
            "parent_comp": 208000,
            "child_comp": 0,
        },
        {
            "id": "h100-turbo-fp8kv",
            "target": "h100",
            "label": "Solo Turbo FP8-KV (4-Bit · 512K)",
            "badge": "Solo · FP8-KV",
            "default": False,
            "quant": "UD-Q4_K_XL",
            "engram": "gpu",
            "ctx": 524288,
            "kv_type": "f8_e4m3",
            "slots": 2,
            "subagents": 0,
            "spawn_depth": 0,
            "depth": "1",
            "parent_comp": 208000,
            "child_comp": 0,
        },
        {
            "id": "h100-balanced-2",
            "target": "h100",
            "label": "2-Agent Turbo (8-Bit · 384K)",
            "badge": "2-Agent 8-Bit",
            "default": False,
            "quant": "UD-Q8_K_XL",
            "engram": "gpu",
            "ctx": 393216,
            "kv_type": "q8_0",
            "slots": 4,
            "subagents": 2,
            "spawn_depth": 1,
            "depth": "1",
            "parent_comp": 208000,
            "child_comp": 56000,
        },
        {
            "id": "h100-squad-4",
            "target": "h100",
            "label": "4-Agent Turbo Squad (6-Bit · 512K)",
            "badge": "Turbo Squad",
            "default": True,
            "quant": "UD-Q6_K_XL",
            "engram": "gpu",
            "ctx": 524288,
            "kv_type": "f16",
            "slots": 6,
            "subagents": 4,
            "spawn_depth": 2,
            "depth": "1",
            "parent_comp": 208000,
            "child_comp": 52000,
        },
        {
            "id": "h100-swarm-8",
            "target": "h100",
            "label": "Ultra Swarm (8 Agents · 6-Bit 512K)",
            "badge": "Ultra Swarm",
            "default": False,
            "quant": "UD-Q6_K_XL",
            "engram": "gpu",
            "ctx": 524288,
            "kv_type": "q8_0",
            "slots": 10,
            "subagents": 8,
            "spawn_depth": 2,
            "depth": "1",
            "parent_comp": 208000,
            "child_comp": 40000,
        },
        {
            "id": "h100-big-swarm-12",
            "target": "h100",
            "label": "Hyper Swarm (12 Agents · 5-Bit 512K)",
            "badge": "Hyper Swarm",
            "default": False,
            "quant": "UD-Q5_K_XL",
            "engram": "gpu",
            "ctx": 524288,
            "kv_type": "q8_0",
            "slots": 14,
            "subagents": 12,
            "spawn_depth": 2,
            "depth": "1",
            "parent_comp": 208000,
            "child_comp": 32000,
        },
    ],
}

# ---------------------------------------------------------------------------
# Qwen3.8-Flash-Next (125B-A6B + 51B PLE) Per-GPU Presets (22 safe profiles across ALL 7 cards)
# Desktop=2, T4=2, L4=3, A100-40G=3, A100-80G=4, G4 (★ Best Fit)=4, H100=4
# ---------------------------------------------------------------------------
FLASH_NEXT_CARD_PRESETS: dict[str, list[dict]] = {
    "desktop": [
        {
            "id": "desktop-fn-iq1s-solo",
            "target": "desktop",
            "model_family": FLASH_NEXT_MODEL_FAMILY,
            "ple_quant": "iq4_nl",
            "label": "Solo Hybrid (IQ1_S · 15L GPU + 33L RAM · 32K FP8-KV)",
            "badge": "Hybrid · Free",
            "default": True,
            "quant": "UD-IQ1_S",
            "engram": "cpu",
            "ctx": 32768,
            "kv_type": "f8_e4m3",
            "slots": 1,
            "subagents": 0,
            "spawn_depth": 0,
            "depth": "1",
            "parent_comp": 26000,
            "child_comp": 0,
            "extra_ot": _make_fn_ot(15, 47),
            "mmap_ple": True,
            "use_mtp": False,
        },
        {
            "id": "desktop-fn-iq1s-64k",
            "target": "desktop",
            "model_family": FLASH_NEXT_MODEL_FAMILY,
            "ple_quant": "iq4_nl",
            "label": "Solo Hybrid 64K (IQ1_S · 15L GPU + 33L RAM · FP8-KV)",
            "badge": "Hybrid · 64K",
            "default": False,
            "quant": "UD-IQ1_S",
            "engram": "cpu",
            "ctx": 65536,
            "kv_type": "f8_e4m3",
            "slots": 1,
            "subagents": 0,
            "spawn_depth": 0,
            "depth": "1",
            "parent_comp": 52000,
            "child_comp": 0,
            "extra_ot": _make_fn_ot(15, 47),
            "mmap_ple": True,
            "use_mtp": False,
        },
    ],
    "t4": [
        {
            "id": "t4-fn-iq1m-solo",
            "target": "t4",
            "model_family": FLASH_NEXT_MODEL_FAMILY,
            "ple_quant": "iq4_nl",
            "label": "Budget Hybrid (IQ1_M · 12L GPU + 36L RAM · 64K q8)",
            "badge": "Hybrid · Cheap",
            "default": True,
            "quant": "UD-IQ1_M",
            "engram": "cpu",
            "ctx": 65536,
            "kv_type": "q8_0",
            "slots": 1,
            "subagents": 0,
            "spawn_depth": 0,
            "depth": "1",
            "parent_comp": 52000,
            "child_comp": 0,
            "extra_ot": _make_fn_ot(12, 47),
            "mmap_ple": True,
            "use_mtp": False,
        },
        {
            "id": "t4-fn-iq2xs-solo",
            "target": "t4",
            "model_family": FLASH_NEXT_MODEL_FAMILY,
            "ple_quant": "iq4_nl",
            "label": "Budget 2-Bit (IQ2_XS · 9L GPU + 39L RAM · 48K q8)",
            "badge": "Hybrid · 2-Bit",
            "default": False,
            "quant": "UD-IQ2_XS",
            "engram": "cpu",
            "ctx": 49152,
            "kv_type": "q8_0",
            "slots": 1,
            "subagents": 0,
            "spawn_depth": 0,
            "depth": "1",
            "parent_comp": 39000,
            "child_comp": 0,
            "extra_ot": _make_fn_ot(9, 47),
            "mmap_ple": True,
            "use_mtp": False,
        },
    ],
    "l4": [
        {
            "id": "l4-fn-iq1m-solo",
            "target": "l4",
            "model_family": FLASH_NEXT_MODEL_FAMILY,
            "ple_quant": "iq4_nl",
            "label": "Fast Hybrid (IQ1_M · 22L GPU + 26L RAM · 96K FP8-KV)",
            "badge": "Hybrid · 96K",
            "default": True,
            "quant": "UD-IQ1_M",
            "engram": "cpu",
            "ctx": 98304,
            "kv_type": "f8_e4m3",
            "slots": 1,
            "subagents": 0,
            "spawn_depth": 0,
            "depth": "1",
            "parent_comp": 78000,
            "child_comp": 0,
            "extra_ot": _make_fn_ot(22, 47),
            "mmap_ple": True,
            "use_mtp": False,
        },
        {
            "id": "l4-fn-iq2xs-solo",
            "target": "l4",
            "model_family": FLASH_NEXT_MODEL_FAMILY,
            "ple_quant": "iq4_nl",
            "label": "Sharp Hybrid (IQ2_XS · 18L GPU + 30L RAM · 64K FP8-KV)",
            "badge": "Hybrid · 2.3b",
            "default": False,
            "quant": "UD-IQ2_XS",
            "engram": "cpu",
            "ctx": 65536,
            "kv_type": "f8_e4m3",
            "slots": 1,
            "subagents": 0,
            "spawn_depth": 0,
            "depth": "1",
            "parent_comp": 52000,
            "child_comp": 0,
            "extra_ot": _make_fn_ot(18, 47),
            "mmap_ple": True,
            "use_mtp": False,
        },
        {
            "id": "l4-fn-q2kxl-solo",
            "target": "l4",
            "model_family": FLASH_NEXT_MODEL_FAMILY,
            "ple_quant": "iq4_nl",
            "label": "XL Hybrid (Q2_K_XL · 16L GPU + 32L RAM · 64K FP8-KV)",
            "badge": "Hybrid · 2.6b",
            "default": False,
            "quant": "UD-Q2_K_XL",
            "engram": "cpu",
            "ctx": 65536,
            "kv_type": "f8_e4m3",
            "slots": 1,
            "subagents": 0,
            "spawn_depth": 0,
            "depth": "1",
            "parent_comp": 52000,
            "child_comp": 0,
            "extra_ot": _make_fn_ot(16, 47),
            "mmap_ple": True,
            "use_mtp": False,
        },
    ],
    "a100-40": [
        {
            "id": "a100-40-fn-iq1m-gpu",
            "target": "a100-40",
            "model_family": FLASH_NEXT_MODEL_FAMILY,
            "ple_quant": "iq4_nl",
            "label": "All-GPU Fast (IQ1_M · 100% GPU · 48K q8)",
            "badge": "100% GPU · Fast",
            "default": True,
            "quant": "UD-IQ1_M",
            "engram": "cpu",
            "ctx": 49152,
            "kv_type": "q8_0",
            "slots": 1,
            "subagents": 0,
            "spawn_depth": 0,
            "depth": "1",
            "parent_comp": 39000,
            "child_comp": 0,
            "mmap_ple": False,
            "use_mtp": False,
        },
        {
            "id": "a100-40-fn-iq2xs-hybrid",
            "target": "a100-40",
            "model_family": FLASH_NEXT_MODEL_FAMILY,
            "ple_quant": "iq4_nl",
            "label": "Sharp Hybrid (IQ2_XS · 36L GPU + 12L RAM · 128K q8)",
            "badge": "Hybrid · 128K",
            "default": False,
            "quant": "UD-IQ2_XS",
            "engram": "cpu",
            "ctx": 131072,
            "kv_type": "q8_0",
            "slots": 1,
            "subagents": 0,
            "spawn_depth": 0,
            "depth": "1",
            "parent_comp": 104000,
            "child_comp": 0,
            "extra_ot": _make_fn_ot(36, 47),
            "mmap_ple": False,
            "use_mtp": False,
        },
        {
            "id": "a100-40-fn-iq4xs-hybrid",
            "target": "a100-40",
            "model_family": FLASH_NEXT_MODEL_FAMILY,
            "ple_quant": "iq4_nl",
            "label": "4-Bit Hybrid (IQ4_XS · 24L GPU + 24L RAM · 128K q8)",
            "badge": "Hybrid · 4-Bit",
            "default": False,
            "quant": "UD-IQ4_XS",
            "engram": "cpu",
            "ctx": 131072,
            "kv_type": "q8_0",
            "slots": 1,
            "subagents": 0,
            "spawn_depth": 0,
            "depth": "1",
            "parent_comp": 104000,
            "child_comp": 0,
            "extra_ot": _make_fn_ot(24, 47),
            "mmap_ple": False,
            "use_mtp": False,
        },
    ],
    "a100": [
        {
            "id": "a100-fn-solo-max",
            "target": "a100",
            "model_family": FLASH_NEXT_MODEL_FAMILY,
            "ple_quant": "q8_0",
            "label": "Solo Max (IQ4_XS + Q8 PLE · 256K f16)",
            "badge": "Solo · Q8 PLE",
            "default": True,
            "quant": "UD-IQ4_XS",
            "engram": "cpu",
            "ctx": 262144,
            "kv_type": "f16",
            "slots": 2,
            "subagents": 0,
            "spawn_depth": 0,
            "depth": "1",
            "parent_comp": 208000,
            "child_comp": 0,
        },
        {
            "id": "a100-fn-q4kxl-hybrid",
            "target": "a100",
            "model_family": FLASH_NEXT_MODEL_FAMILY,
            "ple_quant": "q8_0",
            "label": "Solo XL Hybrid (Q4_K_XL · 40L GPU + 8L RAM · Q8 PLE)",
            "badge": "Solo · Q4_K_XL",
            "default": False,
            "quant": "UD-Q4_K_XL",
            "engram": "cpu",
            "ctx": 262144,
            "kv_type": "f16",
            "slots": 2,
            "subagents": 0,
            "spawn_depth": 0,
            "depth": "1",
            "parent_comp": 208000,
            "child_comp": 0,
            "extra_ot": _make_fn_ot(40, 47),
        },
        {
            "id": "a100-fn-solo-long",
            "target": "a100",
            "model_family": FLASH_NEXT_MODEL_FAMILY,
            "ple_quant": "q8_0",
            "label": "Solo Long (IQ4_XS + Q8 PLE · 512K q8)",
            "badge": "Solo · 512K YaRN",
            "default": False,
            "quant": "UD-IQ4_XS",
            "engram": "cpu",
            "ctx": 524288,
            "kv_type": "q8_0",
            "slots": 2,
            "subagents": 0,
            "spawn_depth": 0,
            "depth": "1",
            "parent_comp": 384000,
            "child_comp": 0,
        },
        {
            "id": "a100-fn-squad-4",
            "target": "a100",
            "model_family": FLASH_NEXT_MODEL_FAMILY,
            "ple_quant": "iq4_nl",
            "label": "4-Agent Squad (Q3_K_XL · 384K q8)",
            "badge": "4-Agent Squad",
            "default": False,
            "quant": "UD-Q3_K_XL",
            "engram": "cpu",
            "ctx": 393216,
            "kv_type": "q8_0",
            "slots": 6,
            "subagents": 4,
            "spawn_depth": 2,
            "depth": "1",
            "parent_comp": 208000,
            "child_comp": 64000,
        },
    ],
    "g4": [
        {
            "id": "g4-fn-solo-max",
            "target": "g4",
            "model_family": FLASH_NEXT_MODEL_FAMILY,
            "ple_quant": "q8_0",
            "label": "Solo Max (Q4_K_XL + Q8 PLE · 256K f16)",
            "badge": "Solo · Flagship",
            "default": True,
            "quant": "UD-Q4_K_XL",
            "engram": "cpu",
            "ctx": 262144,
            "kv_type": "f16",
            "slots": 2,
            "subagents": 0,
            "spawn_depth": 0,
            "depth": "1",
            "parent_comp": 208000,
            "child_comp": 0,
        },
        {
            "id": "g4-fn-solo-long",
            "target": "g4",
            "model_family": FLASH_NEXT_MODEL_FAMILY,
            "ple_quant": "iq4_nl",
            "label": "Solo Long (Q4_K_XL · 512K FP8-KV)",
            "badge": "Solo · 512K YaRN",
            "default": False,
            "quant": "UD-Q4_K_XL",
            "engram": "cpu",
            "ctx": 524288,
            "kv_type": "f8_e4m3",
            "slots": 2,
            "subagents": 0,
            "spawn_depth": 0,
            "depth": "1",
            "parent_comp": 384000,
            "child_comp": 0,
        },
        {
            "id": "g4-fn-solo-deep",
            "target": "g4",
            "model_family": FLASH_NEXT_MODEL_FAMILY,
            "ple_quant": "iq4_nl",
            "label": "Solo Deep (IQ4_XS · 4-Seat 256K f16)",
            "badge": "Solo · Depth 4",
            "default": False,
            "quant": "UD-IQ4_XS",
            "engram": "cpu",
            "ctx": 262144,
            "kv_type": "f16",
            "slots": 5,
            "subagents": 0,
            "spawn_depth": 0,
            "depth": "4",
            "parent_comp": 208000,
            "child_comp": 0,
        },
        {
            "id": "g4-fn-squad-4",
            "target": "g4",
            "model_family": FLASH_NEXT_MODEL_FAMILY,
            "ple_quant": "iq4_nl",
            "label": "4-Agent Squad (IQ4_XS · 384K FP8-KV)",
            "badge": "4-Agent Squad",
            "default": False,
            "quant": "UD-IQ4_XS",
            "engram": "cpu",
            "ctx": 393216,
            "kv_type": "f8_e4m3",
            "slots": 6,
            "subagents": 4,
            "spawn_depth": 2,
            "depth": "1",
            "parent_comp": 208000,
            "child_comp": 64000,
        },
    ],
    "h100": [
        {
            "id": "h100-fn-solo-max",
            "target": "h100",
            "model_family": FLASH_NEXT_MODEL_FAMILY,
            "ple_quant": "q8_0",
            "label": "Solo Max (IQ4_XS + Q8 PLE · 256K f16)",
            "badge": "Solo · Q8 PLE",
            "default": True,
            "quant": "UD-IQ4_XS",
            "engram": "cpu",
            "ctx": 262144,
            "kv_type": "f16",
            "slots": 2,
            "subagents": 0,
            "spawn_depth": 0,
            "depth": "1",
            "parent_comp": 208000,
            "child_comp": 0,
        },
        {
            "id": "h100-fn-q4kxl-hybrid",
            "target": "h100",
            "model_family": FLASH_NEXT_MODEL_FAMILY,
            "ple_quant": "q8_0",
            "label": "Solo XL Hybrid (Q4_K_XL · 40L GPU + 8L RAM · Q8 PLE)",
            "badge": "Solo · Q4_K_XL",
            "default": False,
            "quant": "UD-Q4_K_XL",
            "engram": "cpu",
            "ctx": 262144,
            "kv_type": "f16",
            "slots": 2,
            "subagents": 0,
            "spawn_depth": 0,
            "depth": "1",
            "parent_comp": 208000,
            "child_comp": 0,
            "extra_ot": _make_fn_ot(40, 47),
        },
        {
            "id": "h100-fn-solo-long",
            "target": "h100",
            "model_family": FLASH_NEXT_MODEL_FAMILY,
            "ple_quant": "q8_0",
            "label": "Solo Long (IQ4_XS + Q8 PLE · 512K FP8-KV)",
            "badge": "Solo · 512K YaRN",
            "default": False,
            "quant": "UD-IQ4_XS",
            "engram": "cpu",
            "ctx": 524288,
            "kv_type": "f8_e4m3",
            "slots": 2,
            "subagents": 0,
            "spawn_depth": 0,
            "depth": "1",
            "parent_comp": 384000,
            "child_comp": 0,
        },
        {
            "id": "h100-fn-squad-4",
            "target": "h100",
            "model_family": FLASH_NEXT_MODEL_FAMILY,
            "ple_quant": "iq4_nl",
            "label": "4-Agent Squad (Q3_K_XL · 384K FP8-KV)",
            "badge": "4-Agent Squad",
            "default": False,
            "quant": "UD-Q3_K_XL",
            "engram": "cpu",
            "ctx": 393216,
            "kv_type": "f8_e4m3",
            "slots": 6,
            "subagents": 4,
            "spawn_depth": 2,
            "depth": "1",
            "parent_comp": 208000,
            "child_comp": 64000,
        },
    ],
}

PRESETS_BY_FAMILY: dict[str, dict[str, list[dict]]] = {
    FLASH_NEXT_MODEL_FAMILY: FLASH_NEXT_CARD_PRESETS,
    DEEPSEEK41_MODEL_FAMILY: {},
}

ALL_FLASH_NEXT_PRESETS: list[dict] = [
    p for tid in compatible_targets_for_family(FLASH_NEXT_MODEL_FAMILY) for p in FLASH_NEXT_CARD_PRESETS.get(tid, [])
]
ALL_PRESETS: list[dict] = [p for tid in TARGET_ORDER for p in CARD_PRESETS[tid]] + ALL_FLASH_NEXT_PRESETS

# Normalize fallback inline presets with instance_slots metadata (overridden when preset_catalog.py is loaded)
for _inline_p in ALL_PRESETS:
    _inline_p.setdefault("model_family", DEFAULT_MODEL_FAMILY)
    _inline_p.setdefault("instance_slots", 1)
    _inline_p.setdefault("per_instance_ctx", int(_inline_p["ctx"]))
    _inline_p.setdefault("output_limit", 8192)
    _inline_p.setdefault("backend_slots", int(_inline_p["slots"]))
    _inline_p.setdefault("subagents_per_instance", int(_inline_p["subagents"]))
    _inline_p.setdefault("aliases", [])

_PRESET_CATALOG_MOD = None
CATALOG_LOADED: bool = False
CATALOG_PATH: str = ""
VALID_INSTANCE_SLOTS_MAP: dict[tuple[str, str], tuple[int, ...]] = {}
CATALOG_PRESETS_BY_KEY: dict[tuple[str, str, int], list[dict]] = {}
LEGACY_PRESET_ALIASES: dict[str, str] = {}
PRESET_BY_ID: dict[str, dict] = {p["id"]: p for p in ALL_PRESETS}


def _load_preset_catalog() -> None:
    """Load `@preset-designer`'s verified `preset_catalog.py` if present; fall back cleanly to inline presets."""
    global _PRESET_CATALOG_MOD, CATALOG_LOADED, CATALOG_PATH
    global VALID_INSTANCE_SLOTS_MAP, CATALOG_PRESETS_BY_KEY, LEGACY_PRESET_ALIASES, PRESET_BY_ID

    candidates: list[Path] = []
    env_p = str(os.environ.get("TESOLO_PRESET_CATALOG_PATH") or "").strip()
    if env_p:
        candidates.append(Path(env_p))
    here = Path(__file__).resolve().parent
    candidates.append(here / "preset_catalog.py")
    candidates.append(here.parent / "presets" / "preset_catalog.py")

    mod = None
    found_path: Path | None = None
    for cand in candidates:
        try:
            if cand.is_file():
                spec = importlib.util.spec_from_file_location("_im_preset_catalog", str(cand))
                if spec is not None and spec.loader is not None:
                    m = importlib.util.module_from_spec(spec)
                    spec.loader.exec_module(m)
                    if hasattr(m, "PRESETS_BY_KEY") and hasattr(m, "VALID_INSTANCE_SLOTS"):
                        mod = m
                        found_path = cand
                        break
        except Exception:
            continue

    if mod is not None and found_path is not None:
        _PRESET_CATALOG_MOD = mod
        CATALOG_LOADED = True
        CATALOG_PATH = str(found_path)
        if hasattr(mod, "DESKTOP_QWEN4_GGUF_MIB"):
            DESKTOP_QWEN4_GGUF_MIB.clear()
            DESKTOP_QWEN4_GGUF_MIB.update({k: dict(v) for k, v in mod.DESKTOP_QWEN4_GGUF_MIB.items()})
        if hasattr(mod, "DESKTOP_STOCK_W4_CONFIG"):
            _c95 = mod.DESKTOP_STOCK_W4_CONFIG
            _qid = str(_c95.get("quant_id") or "UD-IQ4_XS")
            _core_g = round(float(_c95["total_mib"]) / 1024.0, 2)
            _eng_g = float(_c95["engram_gib"])
            QUANTS[_qid] = {
                "label": f"{_qid} · {_c95['bpw']} ({_core_g:.1f}G+{_eng_g:.1f}G PLE = {_core_g + _eng_g:.1f}G · ~{_c95['quality_pct']:.0f}% All-GPU W4)",
                "short": f"{_qid} ({_c95['bpw'].replace('~', '').replace(' bpw', 'b')}·{_core_g + _eng_g:.1f}G)",
                "bpw": str(_c95["bpw"]),
                "core_gib": _core_g,
                "engram_gib": _eng_g,
                "active_gb": float(_c95["active_gb"]),
                "quality_pct": float(_c95["quality_pct"]),
                "quality_tier": "Custom W4 All-GPU (~95% quality; 100% GPU on 16GB local GPU)",
            }
        VALID_INSTANCE_SLOTS_MAP = {
            (str(k[0]).strip().lower(), normalize_model_family(str(k[1]))): tuple(int(x) for x in v)
            for k, v in dict(getattr(mod, "VALID_INSTANCE_SLOTS", {})).items()
        }
        CATALOG_PRESETS_BY_KEY = {}
        for k, plist in dict(getattr(mod, "PRESETS_BY_KEY", {})).items():
            key_norm = (str(k[0]).strip().lower(), normalize_model_family(str(k[1])), int(k[2]))
            norm_list: list[dict] = []
            for item in plist:
                p = dict(item)
                p["target"] = str(p.get("target") or key_norm[0]).strip().lower()
                p["model_family"] = normalize_model_family(p.get("model_family") or key_norm[1])
                p["instance_slots"] = max(1, int(p.get("instance_slots") or key_norm[2]))
                p.setdefault("per_instance_ctx", int(p["ctx"]) // p["instance_slots"])
                p.setdefault("output_limit", 8192)
                p.setdefault("slots", int(p.get("backend_slots") or 2))
                p.setdefault("backend_slots", int(p["slots"]))
                p.setdefault("subagents", int(p.get("subagents_per_instance") or 0))
                p.setdefault("subagents_per_instance", int(p["subagents"]))
                p.setdefault("aliases", [])
                norm_list.append(p)
            CATALOG_PRESETS_BY_KEY[key_norm] = norm_list
        LEGACY_PRESET_ALIASES = {
            str(k).strip().lower(): str(v).strip().lower()
            for k, v in dict(getattr(mod, "LEGACY_PRESET_ALIASES", {})).items()
        }
        merged: dict[str, dict] = {p["id"]: p for p in ALL_PRESETS}
        for plist in CATALOG_PRESETS_BY_KEY.values():
            for p in plist:
                merged[p["id"]] = p
                for al in (p.get("aliases") or []):
                    al_k = str(al).strip().lower()
                    if al_k and al_k not in merged:
                        merged[al_k] = p
        for alias_k, canon_k in LEGACY_PRESET_ALIASES.items():
            if canon_k in merged and alias_k not in merged:
                merged[alias_k] = merged[canon_k]
        PRESET_BY_ID = merged
    else:
        CATALOG_LOADED = False
        CATALOG_PATH = ""
        VALID_INSTANCE_SLOTS_MAP = {}
        CATALOG_PRESETS_BY_KEY = {}
        for tid in TARGET_ORDER:
            for mf_k in MODEL_FAMILY_ORDER:
                plist = list(PRESETS_BY_FAMILY.get(mf_k, {}).get(tid, []))
                if plist:
                    VALID_INSTANCE_SLOTS_MAP[(tid, mf_k)] = (1,)
                    CATALOG_PRESETS_BY_KEY[(tid, mf_k, 1)] = plist
        PRESET_BY_ID = {p["id"]: p for p in ALL_PRESETS}


_load_preset_catalog()


def valid_instance_slots(target_id: str, model_family: str | None = DEFAULT_MODEL_FAMILY) -> tuple[int, ...]:
    """Return sorted valid `instance_slots` choices (separate TESolo windows sharing 1 GPU) for `(target, model)`."""
    tid = str(target_id or "").strip().lower()
    mf = normalize_model_family(model_family)
    opts = VALID_INSTANCE_SLOTS_MAP.get((tid, mf))
    if opts:
        return tuple(int(x) for x in opts)
    return (1,)


def presets_for(
    target_id: str,
    model_family: str | None = DEFAULT_MODEL_FAMILY,
    instance_slots: int | None = None,
) -> list[dict]:
    """Return hand-crafted presets for `(target, model_family[, instance_slots])`."""
    tid = str(target_id or "").strip().lower()
    mf = normalize_model_family(model_family)
    if instance_slots is not None:
        isl = max(1, int(instance_slots))
        exact = CATALOG_PRESETS_BY_KEY.get((tid, mf, isl))
        if exact is not None:
            return list(exact)
        return []
    out: list[dict] = []
    seen_ids: set[str] = set()
    for isl in valid_instance_slots(tid, mf):
        for p in CATALOG_PRESETS_BY_KEY.get((tid, mf, isl), []):
            if p["id"] not in seen_ids:
                seen_ids.add(p["id"])
                out.append(p)
    if out:
        return out
    return list(PRESETS_BY_FAMILY[mf].get(tid, []))


def default_preset_id_for(
    target_id: str,
    model_family: str | None = DEFAULT_MODEL_FAMILY,
    instance_slots: int | None = None,
) -> str | None:
    tid = str(target_id or "").strip().lower()
    mf = normalize_model_family(model_family)
    if instance_slots is not None:
        plist = presets_for(tid, mf, instance_slots=int(instance_slots))
        for cp in plist:
            if cp.get("default"):
                return cp["id"]
        return plist[0]["id"] if plist else None
    plist = presets_for(tid, mf, instance_slots=1) or presets_for(tid, mf)
    if not plist:
        return None
    for cp in plist:
        if cp.get("default"):
            return cp["id"]
    return plist[0]["id"]


def resolve_preset(pid: str | None) -> dict | None:
    """Resolve a canonical preset ID OR legacy alias to its preset dict."""
    key = str(pid or "").strip().lower()
    if not key:
        return None
    if key in PRESET_BY_ID:
        return PRESET_BY_ID[key]
    canon = LEGACY_PRESET_ALIASES.get(key)
    if canon and canon in PRESET_BY_ID:
        return PRESET_BY_ID[canon]
    if _PRESET_CATALOG_MOD is not None and hasattr(_PRESET_CATALOG_MOD, "resolve_preset"):
        try:
            r = _PRESET_CATALOG_MOD.resolve_preset(key)
            if isinstance(r, dict):
                return dict(r)
        except Exception:
            pass
    return None


_ENGINE_KEYS = ("inference_engine", "device_budget_mib", "cpu_experts")
_PLACEMENTS = (512, 1024, 2048, 4096, 6144, 8192, 10240, 12288, 14336, 16384)


_DEFAULT_ENGINE_CHOICES = {
    "gguf": "Stock llama.cpp",
}


def _engine_choices(p):
    if normalize_model_family((p or {}).get("model_family")) == PRIVATE_MODEL_DISABLED:
        return {"gguf": "llama.cpp"}
    choices = getattr(_PRESET_CATALOG_MOD, "INFERENCE_ENGINES", None) or _DEFAULT_ENGINE_CHOICES
    return dict(choices)


def _engine_fields(p):
    if hasattr(_PRESET_CATALOG_MOD, "engine_fields"):
        return _PRESET_CATALOG_MOD.engine_fields(p)
    eng = str(p.get("inference_engine") or "gguf").strip()
    if eng not in ("gguf", "transformers-packed", "transformers-mixed"):
        raise ValueError("Choose Stock llama.cpp (gguf).")
    return dict(inference_engine=eng)


def _engine_error(p, fields=None):
    try:
        _engine_fields({**p, **{k:v for k,v in (fields or {}).items() if k in _ENGINE_KEYS}})
    except ValueError as exc:
        return {"ok": False, "code": "INVALID_INFERENCE_ENGINE", "error": str(exc)}
    return None


def _independent(p):
    return str(p.get("inference_engine") or "gguf").strip() in ("transformers-packed", "transformers-mixed")


def _engine_environment(p):
    if not _engine_choices(p):
        return {}
    env = os.environ
    selected = env.get("TESOLO_INSTANCE_ENGINE") or str(p.get("inference_engine") or "gguf")
    if selected not in _engine_choices(p):
        return {}
    if selected != "transformers-mixed":
        return dict(inference_engine=selected)
    budget = _read_size("device_budget_mib", env.get("TESOLO_INSTANCE_DEVICE_BUDGET_MIB", "2048"))
    return dict(inference_engine=selected, device_budget_mib=budget or 2048,
                cpu_experts=env.get("TESOLO_INSTANCE_CPU_EXPERTS") == "1")


def preset_to_locked_config(preset: dict, *, instance_slots_override: int | None = None) -> dict:
    """Serialize a preset into the canonical shared `locked_preset_config` dict passed to `colab_manager.py`."""
    mf = normalize_model_family(preset.get("model_family"))
    pq = normalize_ple_quant(preset.get("ple_quant"), mf)
    inst_n = max(1, int(instance_slots_override if instance_slots_override is not None else (preset.get("instance_slots") or 1)))
    ctx_v = int(preset["ctx"])
    per_inst = _window_limit(dict(preset,instance_slots=inst_n))
    engine = _engine_fields(preset)
    if _PRESET_CATALOG_MOD is not None and hasattr(_PRESET_CATALOG_MOD, "preset_to_locked_config") and instance_slots_override is None:
        try:
            lc = _PRESET_CATALOG_MOD.preset_to_locked_config(preset)
            if isinstance(lc, dict):
                lc_out = dict(lc)
                lc_out.setdefault("model_family", mf)
                lc_out.setdefault("model", model_id_for_family(mf))
                lc_out.setdefault("ple_quant", pq)
                lc_out.setdefault("instance_slots", inst_n)
                if engine.get("inference_engine", "gguf") != "transformers-mixed":
                    lc_out.pop("device_budget_mib", None)
                    lc_out.pop("cpu_experts", None)
                lc_out.update(engine)
                lc_out.update(per_instance_ctx=per_inst, output_limit=_reply_tokens(preset), idle_timeout=_idle_minutes(preset["target"],preset))
                return lc_out
        except Exception:
            pass
    return {
        **engine,
        "preset_id": str(preset.get("id") or ""),
        "target": str(preset["target"]).strip().lower(),
        "model_family": mf,
        "model": model_id_for_family(mf),
        "quant": str(preset["quant"]),
        "engram": "cpu" if mf in (FLASH_NEXT_MODEL_FAMILY, DEEPSEEK41_MODEL_FAMILY) else str(preset.get("engram") or "cpu"),
        "ple_quant": pq,
        "extra_ot": str(preset.get("extra_ot") or ""),
        "ctx": ctx_v,
        "per_instance_ctx": per_inst,
        "output_limit": _reply_tokens(preset),
        "idle_timeout": _idle_minutes(preset["target"],preset),
        "slots": int(preset.get("slots") or preset.get("backend_slots") or 2),
        "backend_slots": int(preset.get("slots") or preset.get("backend_slots") or 2),
        "kv_type": str(preset["kv_type"]),
        "instance_slots": inst_n,
        "subagents": int(preset.get("subagents", 0)),
        "subagents_per_instance": int(preset.get("subagents", 0)),
        "spawn_depth": int(preset.get("spawn_depth", 0)),
        "depth": str(preset.get("depth", "1")),
        "parent_comp": int(preset.get("parent_comp", min(ctx_v, 48000))),
        "child_comp": int(preset.get("child_comp", 0)),
        "mmap_ple": preset.get("mmap_ple"),
        "use_mtp": preset.get("use_mtp"),
    }


# ---------------------------------------------------------------------------
# Agent Launcher Theme Palette
# ---------------------------------------------------------------------------
IM_SKINS: dict[str, dict[str, str]] = {
    "teharness": {
        "name": "teharness",
        "glyph": "◈",
        "border": "#3E4150",
        "border_hi": "#6C6E7C",
        "border_lo": "#2C2E3A",
        "title": "#FFFFFF",
        "accent": "#569CFF",
        "local": "#FF6EAA",
        "label": "#C4C8D4",
        "dim": "#525460",
        "text": "#F5F6FA",
        "muted": "#9CA3B2",
        "bg": "#070709",
        "bar_bg": "#0C0C10",
        "surface": "#0F0F14",
        "card_top": "#14141A",
        "sel_bg": "#1B1B23",
        "cta_bg": "#F4F4F8",
        "cta_fg": "#0C0C0E",
        "ok": "#48E09E",
        "warn": "#F59E0B",
        "crit": "#F43F5E",
        "crit_bg": "#38121C",
        "warn_bg": "#38240A",
        "ok_bg": "#0E241A",
        "speed": "#FFFFFF",
    },
    "default": {
        "name": "default",
        "glyph": "☤",
        "border": "#CD7F32",
        "title": "#FFD700",
        "accent": "#FFBF00",
        "label": "#DAA520",
        "dim": "#B8860B",
        "text": "#FFF8DC",
        "muted": "#A9A292",
        "bg": "#141422",
        "surface": "#1a1a2e",
        "sel_bg": "#333355",
        "ok": "#8FBC8F",
        "warn": "#ffa726",
        "crit": "#FF6B6B",
        "crit_bg": "#3a1419",
        "warn_bg": "#32230c",
        "ok_bg": "#13291b",
        "speed": "#4dabf7",
    },
    "ares": {
        "name": "ares",
        "glyph": "⚔",
        "border": "#A93333",
        "title": "#C7A96B",
        "accent": "#DD4A3A",
        "label": "#C7A96B",
        "dim": "#905151",
        "text": "#F1E6CF",
        "muted": "#9E8B7B",
        "bg": "#1A0D0D",
        "surface": "#2A1212",
        "sel_bg": "#5C221D",
        "ok": "#7BC96F",
        "warn": "#ffa726",
        "crit": "#EF5350",
        "crit_bg": "#3f1014",
        "warn_bg": "#35210c",
        "ok_bg": "#162917",
        "speed": "#E8C684",
    },
    "slate": {
        "name": "slate",
        "glyph": "☤",
        "border": "#4169e1",
        "title": "#7eb8f6",
        "accent": "#8EA8FF",
        "label": "#8EA8FF",
        "dim": "#545E6B",
        "text": "#c9d1d9",
        "muted": "#8b949e",
        "bg": "#0F1422",
        "surface": "#151C2F",
        "sel_bg": "#324867",
        "ok": "#63D0A6",
        "warn": "#e6a855",
        "crit": "#FF7A7A",
        "crit_bg": "#3a1419",
        "warn_bg": "#30220e",
        "ok_bg": "#112820",
        "speed": "#7eb8f6",
    },
    "mono": {
        "name": "mono",
        "glyph": "☤",
        "border": "#5E5E5E",
        "title": "#e6edf3",
        "accent": "#cccccc",
        "label": "#aaaaaa",
        "dim": "#777777",
        "text": "#c9d1d9",
        "muted": "#888888",
        "bg": "#141414",
        "surface": "#1F1F1F",
        "sel_bg": "#464646",
        "ok": "#B5B5B5",
        "warn": "#D0D0D0",
        "crit": "#F0F0F0",
        "crit_bg": "#333333",
        "warn_bg": "#2b2b2b",
        "ok_bg": "#222222",
        "speed": "#e6edf3",
    },
}


import functools

_TESOLO_DESIGN_MOD = None

@functools.lru_cache(maxsize=1)
def _tesolo_design():
    global _TESOLO_DESIGN_MOD
    if _TESOLO_DESIGN_MOD is not None:
        return _TESOLO_DESIGN_MOD
    here = Path(__file__).resolve()
    candidates = []
    for env_k in ("TEGPU_TESOLO_DIR", "TESOLO_ROOT"):
        v = os.environ.get(env_k, "").strip()
        if v:
            candidates.append(Path(v).expanduser() / "tesolo_design.py")
    candidates.extend([
        here.parents[2] / "tesolo" / "tesolo_design.py",
        here.parents[3] / "staging-tesolo" / "tesolo" / "tesolo_design.py",
        here.parent.parent / "current" / "tesolo_design.py",
        Path.home() / ".local/share/tesolo/current/tesolo_design.py",
    ])
    design_file = next((c for c in candidates if c.is_file()), None)
    if design_file is None:
        raise FileNotFoundError("Could not locate bundled tesolo_design.py (set TEGPU_TESOLO_DIR).")
    spec = importlib.util.spec_from_file_location("tesolo_design", str(design_file))
    mod = importlib.util.module_from_spec(spec)
    sys.modules["tesolo_design"] = mod
    spec.loader.exec_module(mod)
    _TESOLO_DESIGN_MOD = mod
    return mod


def _call_view_configure(view, *args, model_families=None):
    """Invoke view.configure safely even if an older tesolo_design release is loaded in memory."""
    import inspect
    if "model_families" in inspect.signature(view.configure).parameters:
        out = view.configure(*args, model_families=model_families)
    else:
        out = view.configure(*args)
    if getattr(view, "target", None) == "hpcc" and isinstance(out, str):
        dev = str(getattr(view, "device", "HPCC") or "HPCC")
        out = out.replace("Selected Colab " + dev, "Selected " + dev)
        out = out.replace("Colab " + dev, dev)
        out = out.replace("C  Colab account", "                ")
    return out


def runtime_failures():
    source = Path(__file__).resolve().parent.parent / "current/tesolo_runtime.py"
    if not source.is_file():
        source = Path.home() / ".local/share/tesolo/current/tesolo_runtime.py"
    spec = importlib.util.spec_from_file_location("instance_runtime", source)
    runtime = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(runtime)
    return [event for port in runtime.PORTS if (event := runtime.last_failure(port))]


def load_im_theme(state_home: Path) -> dict[str, str]:
    skin_name = "teharness"
    if os.environ.get("TE_FORCE_TEHARNESS_THEME", "1") != "1":
        cfg_path = state_home / "config.yaml"
        if cfg_path.is_file():
            try:
                txt = cfg_path.read_text(encoding="utf-8", errors="ignore")
                m = re.search(r"(?m)^\s*skin\s*:\s*['\"]?([a-zA-Z0-9_-]+)['\"]?", txt)
                if m and m.group(1).lower() in IM_SKINS:
                    skin_name = m.group(1).lower()
            except Exception:
                pass
    skin = dict(IM_SKINS.get(skin_name, IM_SKINS["teharness"]))
    if skin_name == "teharness":
        design = _tesolo_design()
        skin.update(design.Surface(80, design.preference(state_home)).legacy_skin())
    return skin


# ---------------------------------------------------------------------------
# Resource & Speed Estimator
# ---------------------------------------------------------------------------
def _count_offloaded_moe_layers(extra_ot: str = "", *, total_layers: int = 40) -> int:
    """Count distinct transformer layers (0..total_layers-1) whose routed MoE experts are offloaded to CPU via -ot."""
    s = str(extra_ot or "").strip()
    if not s or "=CPU" not in s.upper():
        return 0
    cap = max(1, int(total_layers or 40))
    layers: set[int] = set()
    for m in re.finditer(r"blk\\?\.\(?([0-9|]+)\)?\\?\.ffn_[^,\s]*=CPU", s, flags=re.IGNORECASE):
        for tok in m.group(1).split("|"):
            if tok.isdigit():
                idx = int(tok)
                if 0 <= idx < cap:
                    layers.add(idx)
    return min(cap, len(layers))


def estimate_resources(
    target_id: str,
    quant: str,
    engram: str,
    ctx: int,
    kv_type: str,
    slots: int,
    subagents: int,
    parent_comp: int,
    child_comp: int,
    depth: str,
    extra_ot: str = "",
    *,
    model_family: str = DEFAULT_MODEL_FAMILY,
    ple_quant: str = "",
    mmap_ple: bool | None = None,
    use_mtp: bool | None = None,
    instance_slots: int = 1,
    per_instance_ctx: int | None = None,
    idx_kv_type: str | None = None,
    mtp_kv_type: str | None = None,
    batch: int | None = None,
    ubatch: int | None = None,
    tight_rs: bool | None = None,
    inference_engine: str = "gguf",
) -> dict:
    """Empirically calibrated VRAM, RAM, tok/s, quality, quant-size, and 2-tier crash-risk estimator."""
    mf = normalize_model_family(model_family)
    is_fn = mf == FLASH_NEXT_MODEL_FAMILY
    is_ds41 = mf == DEEPSEEK41_MODEL_FAMILY
    mf_spec = MODEL_FAMILIES[mf]
    t = TARGET_BY_ID[target_id]
    eng = str(inference_engine or "gguf").strip().lower()
    is_gl = mf == PRIVATE_MODEL_DISABLED  # keeps the whole model on the GPU and uses its own memory figures
    raw_kv_type = str(kv_type or "q8_0").strip().lower()
    kv_type = stock_llama_kv_type(raw_kv_type) if eng == "gguf" else raw_kv_type
    q_tbl = quants_for_family(mf)
    if quant not in q_tbl:
        if is_gl:
            quant = next(iter(q_tbl))
        else:
            quant = "UD-IQ1_S" if is_ds41 else ("UD-Q4_K_XL" if is_fn else TARGET_BY_ID[target_id]["defaults"]["quant"])
    q = q_tbl[quant]
    pq_key = normalize_ple_quant(ple_quant, mf)

    slots = max(1, int(slots))
    subagents = max(0, int(subagents))
    child_comp = 0 if subagents == 0 else max(0, int(child_comp))
    vram_cap = t["vram_gib"]
    ram_cap = t["ram_gib"]
    total_layers = 48 if is_fn else 40
    gl_phys = None
    cache_ram_gib = 0.0
    gpu_hot_kv_gib = 0.0
    cold_kv_ram_gib = 0.0
    spills_to_cpu = False

    if is_gl:
        pq_info = None
        eff_engram = "cpu"
        eff_use_mtp = True if use_mtp is None else bool(use_mtp)
        eff_mmap_ple = False
        gl_phys = _PRESET_CATALOG_MOD.stock_memory_physics(target_id, float(vram_cap), float(ram_cap), ctx, slots)
        core_gib = gl_phys["slab_gib"]
        core_vram_gib = gl_phys["slab_gib"]
        offloaded_layers = 0
        offload_ram_gib = 0.0
        engram_total_gib = gl_phys["ple_ram_gib"]
        quant_total_gib = round(core_gib + engram_total_gib, 2)
        engram_vram = 0.0
        engram_ram = gl_phys["ple_ram_gib"]
        engram_mmap_gib = 0.0
        engram_ram_resident = gl_phys["ple_ram_gib"]
        effective_pool = min(int(ctx), slots * 1048576)
        kv_gib = gl_phys["gpu_hot_kv_gib"]
        gpu_hot_kv_gib = gl_phys["gpu_hot_kv_gib"]
        cold_kv_ram_gib = gl_phys["cold_kv_gib"]
        spills_to_cpu = bool(gl_phys["spills_to_cpu"])
        qsa_indexer_gib = 0.0
        mtp_vram_gib = 0.0
        deltanet_gib = gl_phys["deltanet_gib"]
        overhead_gib = gl_phys["overhead_gib"]
        peak_burst_gib = max(0.0, round(gl_phys["max_vram_gib"] - gl_phys["steady_vram_gib"], 2))
        workspace_gib = 0.0
        steady_vram = gl_phys["steady_vram_gib"]
        max_vram = gl_phys["max_vram_gib"]
        g4_draft_off = False
        host_ram_used = gl_phys["host_ram_gib"]
        _desk_layout = None
    else:
        core_gib = q["core_gib"]
        if is_ds41:
            pq_info = None
            engram_total_gib = q["engram_gib"]
        elif is_fn:
            pq_info = FLASH_NEXT_PLE_QUANTS[pq_key]
            engram_total_gib = pq_info["ram_gib"]
        else:
            pq_info = None
            engram_total_gib = q["engram_gib"]
        quant_total_gib = round(core_gib + engram_total_gib, 2)
        offloaded_layers = _count_offloaded_moe_layers(extra_ot, total_layers=total_layers)
        if is_ds41:
            dense_gib = float(q["dense_gib"])
            moe_gib = float(q["moe_gib"])
            offload_ram_gib = round(moe_gib * (offloaded_layers / 40.0), 2) if offloaded_layers > 0 else 0.0
        elif is_fn:
            # Flash-Next (125B-A6B, 48 layers): ~91% of core GGUF bytes are routed MoE experts (matches manager estimate_vram_gib).
            offload_ram_gib = round(core_gib * (offloaded_layers / 48.0) * 0.91, 2) if offloaded_layers > 0 else 0.0
        else:
            # Tail layers (32..39) in Unsloth Dynamic (UD-*) quants carry ~1.12x average layer weight near lm_head.
            tail_layer_mult = 1.12 if quant.startswith("UD-") else 0.90
            offload_ram_gib = round(core_gib * (offloaded_layers / 40.0) * tail_layer_mult, 2) if offloaded_layers > 0 else 0.0
        _desk_layout = DESKTOP_QWEN4_GGUF_MIB.get(quant) if (target_id == "desktop" and not is_fn and not is_ds41) else None
        if _desk_layout is not None:
            _off_set = _offloaded_moe_layer_set(extra_ot, total_layers=total_layers)
            _off_mib = sum(_desk_layout["experts"][i] for i in _off_set)
            offload_ram_gib = round(_off_mib / 1024.0, 2)
            core_vram_gib = max(0.0, (_desk_layout["total"] - _desk_layout["token_embd"] - _off_mib) / 1024.0)
        elif is_ds41:
            core_vram_gib = round(
                float(q["dense_gib"]) + float(q["moe_gib"]) * (max(0, 40 - offloaded_layers) / 40.0)
                + (2.0 if offloaded_layers > 0 else 0.0),
                2,
            )
        else:
            core_vram_gib = max(0.0, core_gib - offload_ram_gib)
        eff_engram = "cpu" if (is_fn or is_ds41) else engram
        engram_vram = engram_total_gib if eff_engram == "gpu" else 0.0
        engram_ram = engram_total_gib if eff_engram == "cpu" else 0.0

        # Memory-tight cards skip 2.60 GiB MTP head & lazily mmap the 26.82 GiB PLE shard from disk (~3 MB/s).
        eff_use_mtp = (
            False if is_ds41
            else (
                (bool(use_mtp) if use_mtp is not None else (target_id in ("a100", "g4", "h100")))
                if is_fn else (True if use_mtp is None else bool(use_mtp))
            )
        )
        eff_mmap_ple = (
            True if is_ds41
            else (
                (bool(mmap_ple) if mmap_ple is not None else (target_id in ("desktop", "t4", "l4")))
                if is_fn else False
            )
        )

        kv_kib = (
            kv_kib_for_family(mf).get(kv_type, DEEPSEEK41_KV_KIB_PER_TOK["q8_0"]) if is_ds41
            else (kv_kib_for_family(mf)[kv_type] if is_fn else qwen4_kv_kib_per_tok(kv_type))
        )
        effective_pool = _effective_pool(target_id, mf, quant, kv_type, extra_ot, ctx)
        kv_gib = (effective_pool * kv_kib) / (1024.0 * 1024.0)
        if is_ds41:
            mtp_vram_gib = 0.0
            qsa_indexer_gib = 0.0
            deltanet_gib = 0.0
            overhead_gib = 3.2 + 0.35 * max(0, slots - 1)
            peak_burst_gib = 0.0
        elif is_fn:
            # Qwen3.8-Flash-Next (125B-A6B): 12 QSA layers (24/12/6 KiB/tok) + QSA indexer (~0.75 GiB @ 256K)
            # + 36 fixed-state GDN layers (~90 MiB/slot) + optional 2.60 GiB MTP-Q8_0 draft head.
            mtp_vram_gib = float(mf_spec.get("mtp_vram_gib", 2.60)) if eff_use_mtp else 0.0
            qsa_indexer_gib = 0.75 * (ctx / 262144.0)
            deltanet_gib = slots * 0.090
            if target_id == "desktop" and slots == 1 and kv_type == "q8_0":
                overhead_gib = 0.36 + 0.035 * slots
                peak_burst_gib = 0.08
            else:
                overhead_gib = 1.15 + 0.040 * min(slots, 32)
                peak_burst_gib = 0.25 if slots <= 8 else 0.45
        else:
            # Qwen4-35B-A3B: 10 QSA layers + 10 QSA indexer layers + 30 fixed-state Gated DeltaNet layers
            # + QSA k-pool compute workspace + optional blk.40 MTP draft context (KV + QSA k-pool compute).
            qsa_indexer_gib = (effective_pool * qwen4_qsa_idx_kib_per_tok(kv_type)) / (1024.0 * 1024.0)
            n_seq_tgt = qwen4_tgt_n_seq(target_id, slots, include_mtp=eff_use_mtp)
            deltanet_gib = n_seq_tgt * 0.060
            overhead_gib = qwen4_colab_steady_overhead_gib(slots)
            peak_burst_gib = qwen4_colab_peak_burst_gib(slots)
            mtp_vram_gib = qwen4_draft_vram_gib(effective_pool, slots) if eff_use_mtp else 0.0

        if _desk_layout is not None:
            _eff_mtp_kv = str(mtp_kv_type or DESKTOP_DEFAULT_MTP_KV_TYPE)
            _eff_b = int(batch or 2048)
            _eff_ub = int(ubatch or 512)
            _eff_tight = bool(tight_rs) if tight_rs is not None else False
            if _PRESET_CATALOG_MOD is not None and hasattr(_PRESET_CATALOG_MOD, "estimate_desktop_qwen4_vram"):
                _db = _PRESET_CATALOG_MOD.estimate_desktop_qwen4_vram(
                    quant,
                    eff_engram,
                    ctx,
                    slots,
                    kv_type,
                    extra_ot=extra_ot,
                    idx_kv_type=idx_kv_type,
                    mtp_kv_type=_eff_mtp_kv,
                    batch=_eff_b,
                    ubatch=_eff_ub,
                    tight_rs=_eff_tight,
                    include_mtp=eff_use_mtp,
                    effective_pool_override=effective_pool,
                )
                core_vram_gib = _db["core_vram_gib"]
                offload_ram_gib = _db["offload_ram_gib"]
                kv_gib = _db["kv_gib"]
                qsa_indexer_gib = _db["qsa_indexer_gib"]
                mtp_vram_gib = _db["mtp_vram_gib"]
                deltanet_gib = _db["deltanet_gib"]
                overhead_gib = _db["overhead_gib"]
                peak_burst_gib = _db["peak_burst_gib"]
            else:
                _mtp_kib = 0.703125 if _eff_mtp_kv == "q4_0" else (1.328125 if _eff_mtp_kv == "q8_0" else 2.5)
                mtp_vram_gib = (effective_pool * _mtp_kib) / (1024.0 * 1024.0) if eff_use_mtp else 0.0
                _c_ptok = DESKTOP_QWEN4_OVERHEAD_PER_TOK_MIB * (0.74 if _eff_ub <= 256 else 1.0)
                _save = (140.0 if (_eff_tight and slots <= 2) else 0.0) + (60.0 if _eff_ub <= 256 else 0.0)
                _non_kv = max(256.0, DESKTOP_QWEN4_OVERHEAD_BASE_MIB + _c_ptok * effective_pool + DESKTOP_QWEN4_OVERHEAD_PER_SLOT_MIB * slots - _save)
                overhead_gib = max(0.25, _non_kv / 1024.0 - deltanet_gib)
                peak_burst_gib = (DESKTOP_QWEN4_PEAK_BURST_BASE_MIB + DESKTOP_QWEN4_PEAK_BURST_PER_SLOT_MIB * slots) / 1024.0
        if target_id != "desktop" and not is_fn and not is_ds41:
            # Match colab_manager's exact 0.88 expert fraction uniformly across all Colab Qwen4 launches.
            offload_ram_gib = core_gib * 0.88 * offloaded_layers / total_layers
            core_vram_gib = core_gib - offload_ram_gib
        workspace_gib = (
            0.0 if is_ds41
            else long_context_workspace_gib(
                target_id, ctx, slots, include_mtp=eff_use_mtp, is_flash_next=is_fn
            )
        )
        steady_vram = core_vram_gib + engram_vram + mtp_vram_gib + kv_gib + qsa_indexer_gib + deltanet_gib + overhead_gib + workspace_gib
        g4_draft_off = bool(target_id == "g4" and not is_fn and not is_ds41 and not eff_use_mtp)
        max_vram = steady_vram + peak_burst_gib

        engram_mmap_gib = engram_ram if eff_mmap_ple else 0.0
        engram_ram_resident = 16.0 if is_ds41 else (0.50 if eff_mmap_ple else engram_ram)
        base_host_ram = 2.8 + engram_ram_resident + offload_ram_gib + ((0.12 if is_ds41 else (0.10 if is_fn else 0.08)) * slots)
        cache_ram_gib = (
            0.0 if is_ds41
            else colab_dynamic_cache_ram_gib(
                target_id, ram_cap, slots, is_flash_next=is_fn, ple_quant=pq_key, base_ram_gib=base_host_ram,
            )
        )
        host_ram_used = base_host_ram + cache_ram_gib

    vram_pct = (max_vram / vram_cap) * 100.0 if vram_cap > 0 else 999.0
    vram_free = vram_cap - max_vram
    ram_pct = (host_ram_used / ram_cap) * 100.0 if ram_cap > 0 else 999.0

    inst_n = max(1, int(instance_slots or 1))
    eff_per_inst_ctx = min(effective_pool, int(per_instance_ctx or ctx // inst_n))
    # Memory estimate bounds active prompt occupancy by the window limit (raising parent_comp/child_comp
    # via _set_size already grows per_instance_ctx & ctx to match, so parent_comp is never locked).
    parent_comp = min(max(0, int(parent_comp)), eff_per_inst_ctx)
    child_comp = 0 if subagents == 0 else min(max(0, int(child_comp)), eff_per_inst_ctx)
    depth_mult = int(depth) if depth.isdigit() else 1
    # --kv-unified dynamically shares the KV pool across active slots; parent can use up to 80% of single-seq window
    # while concurrent subagents / multi-instance windows share idle pool dynamically (~45% simultaneous peak occupancy).
    if inst_n == 1:
        worst_ctx_tokens = (
            parent_comp
            if subagents == 0
            else max(parent_comp, int((parent_comp + (subagents * child_comp)) * 0.45))
        )
        active_streams = 1 if subagents == 0 else (1 + subagents)
    else:
        per_win_demand = parent_comp + (subagents * child_comp)
        worst_ctx_tokens = max(parent_comp, int((inst_n * per_win_demand) * (0.60 if subagents == 0 else 0.45)))
        active_streams = inst_n * (1 + subagents)
    ctx_ok = worst_ctx_tokens <= effective_pool
    slots_ok = slots >= active_streams

    if is_gl and gl_phys is not None:
        tp = _PRESET_CATALOG_MOD.estimate_stock_throughput(
            target_id,
            float(t["bw_gbs"]),
            active_streams=active_streams,
            inst_slots=inst_n,
            hot_ratio=float(gl_phys["hot_ratio"]),
            ctx=effective_pool,
            slots=slots,
        )
    else:
        tp = estimate_stock_llama_throughput(
            target_id,
            float(t["bw_gbs"]),
            float(q["active_gb"]),
            engram=eff_engram,
            offloaded_layers=offloaded_layers,
            use_mtp=eff_use_mtp,
            active_streams=active_streams,
            inst_slots=inst_n,
            is_flash_next=is_fn,
            is_deepseek41=is_ds41,
        )
    solo_tps = tp["solo_tps"]
    agg_tps = tp["agg_tps"]
    per_agent_tps = tp["per_agent_tps"]
    concurrent_inst_tps = tp["concurrent_inst_tps"]
    agg_drops_from_peak = bool(tp.get("agg_drops_from_peak", False))

    kv_qual_delta = (
        -2.5 if (kv_type == "q4_0" and quant == "UD-IQ2_XS")
        else (
            -0.8 if kv_type == "q4_0"
            else (-0.15 if kv_type == "q8_0/q4_0" else (-0.1 if kv_type == "q8_0" else (-0.05 if kv_type == "f8_e4m3" else 0.0)))
        )
    )
    ple_qual_delta = float(pq_info["quality_delta"]) if pq_info is not None else 0.0
    effective_quality_pct = round(max(65.0, min(99.95, q["quality_pct"] + ple_qual_delta + kv_qual_delta)), 2)

    possible_warnings: list[str] = []
    critical_warnings: list[str] = []

    if is_gl and int(ctx) > effective_pool:
        possible_warnings.append(f"Native context is 1M per slot, so {slots} slots use {effective_pool:,} of this pool. Add slots to use the rest.")
    if is_gl:
        if gl_phys is not None and gl_phys["spills_to_cpu"] and target_id != "desktop":
            hot_pct = int(round(gl_phys["hot_ratio"] * 100.0))
            possible_warnings.append(
                f"Paged 1M KV ({gl_phys['gpu_hot_kv_mib']} MiB GPU hot KV / {gl_phys['total_kv_gib']:.2f} GiB total, {hot_pct}% hot) — cold KV streams from Host RAM (~{solo_tps} solo / ~{agg_tps} agg tok/s)."
            )
    elif agg_drops_from_peak:
        possible_warnings.append(
            f"AGGREGATE FLATTENS/DROPS on Stock llama.cpp at {active_streams} concurrent streams (~{agg_tps} agg, ~{per_agent_tps}/agent). Use fewer slots."
        )

    if not target_compatible_with_family(target_id, mf):
        critical_warnings.append(
            f"{format_target_short(target_id)} ({vram_cap:.0f} GiB VRAM) is incompatible with {mf_spec['short']}."
        )
    if is_ds41 and quant == "UD-IQ2_XXS":
        possible_warnings.append(
            "COLAB DISK RISK: UD-IQ2_XXS needs 280 GiB (/content + /dev/shm). Bootstrap fails fast if VM disk is smaller — prefer UD-IQ1_S on Colab or Nebius 352 GiB SSD."
        )
    elif is_ds41 and quant == "UD-IQ1_M":
        possible_warnings.append(
            "LARGE COLAB DOWNLOAD: UD-IQ1_M needs 233 GiB split across /dev/shm (>=76 GiB) + /content (>=165 GiB). Bootstrap checks free space before downloading."
        )

    if max_vram > vram_cap:
        critical_warnings.append(
            f"VRAM OVERFLOW (+{max_vram - vram_cap:.2f} GiB OVER {vram_cap:.0f} GiB cap) — WILL CRASH ON LOAD (CUDA OOM)! Reduce pool, slots, or precision."
        )
    elif _desk_layout is not None:
        # Desktop cap (15.48 GiB = 15,849 MiB) already excludes the 462 MiB NVIDIA driver reserve;
        # hardware CUDA Graph OOM floor is 112 MiB (0.11 GiB) free.
        if vram_free < 0.15:
            critical_warnings.append(f"CRITICAL OOM RISK: Only {vram_free:.2f} GiB usable VRAM free (< 154 MiB CUDA Graph floor). Reduce pool or slots.")
        elif vram_free < DESKTOP_QWEN4_CATALOG_MIN_FREE_GIB:
            possible_warnings.append(f"TIGHT VRAM ({vram_free:.2f} GiB free). Large parallel prompts may OOM.")
    elif is_gl:
        # It fits, or the line above says so. The Desktop runs with 0.16 GiB left; a Colab card is started new.
        if target_id != "desktop" and 0 <= vram_free < 0.45:
            possible_warnings.append(f"TIGHT VRAM ({vram_free:.2f} GiB free). Reduce slots or KV pool.")
    elif vram_pct >= 98.0 and vram_free < 0.35:
        critical_warnings.append(f"CRITICAL OOM RISK: Only {vram_free:.2f} GiB VRAM free ({vram_pct:.0f}% full). Reduce pool or slots.")
    elif vram_pct >= 97.0 or vram_free < 0.45:
        possible_warnings.append(f"TIGHT VRAM ({vram_free:.2f} GiB free). Large parallel prompts may OOM.")

    ram_warn_pct = 87.0 if (target_id == "desktop" and is_fn and eff_mmap_ple) else 82.0
    if host_ram_used > ram_cap:
        critical_warnings.append(f"HOST RAM OVERFLOW (+{host_ram_used-ram_cap:.1f} GiB OVER {ram_cap:.0f} GiB cap) — OOM-KILLER WILL KILL MODEL! Use smaller weights.")
    elif ram_pct >= 92.0:
        critical_warnings.append(f"CRITICAL HOST RAM ({ram_pct:.0f}% full) — OOM-kill risk! Try a smaller model or lower precision.")
    elif ram_pct >= ram_warn_pct:
        possible_warnings.append(f"High RAM use ({ram_pct:.0f}%). Paging may slow replies.")

    if not ctx_ok:
        possible_warnings.append(
            f"Est. {worst_ctx_tokens:,} tokens · Pool {effective_pool:,} · Chats may compact early"
        )

    if not slots_ok:
        possible_warnings.append(
            f"{slots} concurrent {'slot' if slots==1 else 'slots'} for {active_streams} possible requests. Extra requests wait."
        )

    if target_id == "t4" and depth_mult >= 8:
        possible_warnings.append(
            f"T4 at depth {depth_mult} · Parallel requests may time out"
        )

    if kv_type == "q4_0" and quant == "UD-IQ2_XS":
        possible_warnings.append(
            "UD-IQ2_XS with q4_0 KV may cause loops or invalid tool calls"
        )

    if target_id == "desktop" and subagents >= 4 and not is_gl:
        possible_warnings.append(
            f"Desktop with {subagents} concurrent workers · About {per_agent_tps} tok/s per agent"
        )

    if critical_warnings:
        risk_level = "very_likely_crash"
        severity = "oom" if (max_vram > vram_cap or host_ram_used > ram_cap or (is_fn and not target_compatible_with_family(target_id, mf))) else "tight"
        headline = "CRITICAL OOM — WILL CRASH ON LOAD" if severity == "oom" else "HIGH RISK — CHECK WARNINGS (PRESS [f] TO TRY ANYWAY)"
        status_note = f"{headline}\n• " + "\n• ".join(critical_warnings + possible_warnings)
    elif possible_warnings:
        risk_level = "possible_crash"
        severity = "warn"
        headline = "CAUTION — TIGHT MEMORY / LIMITS"
        status_note = f"{headline}\n• " + "\n• ".join(possible_warnings)
    else:
        risk_level = "safe"
        severity = "ok"
        headline = f"✓ Fits ({vram_free:.2f} GiB VRAM free)"
        status_note = headline

    return {
        "inference_engine": eng,
        "kv_type": kv_type,
        "model_family": mf,
        "ple_quant": pq_key,
        "instance_slots": inst_n,
        "per_instance_ctx": eff_per_inst_ctx,
        "mmap_ple": eff_mmap_ple,
        "use_mtp": eff_use_mtp,
        "total_layers": total_layers,
        "core_gib": round(core_gib, 2),
        "core_vram_gib": round(core_vram_gib, 2),
        "offloaded_layers": offloaded_layers,
        "offload_ram_gib": round(offload_ram_gib, 2),
        "extra_ot": str(extra_ot or ""),
        "engram_total_gib": round(engram_total_gib, 2),
        "quant_total_gib": quant_total_gib,
        "quant_bpw": q["bpw"],
        "quality_pct": effective_quality_pct,
        "quality_tier": q["quality_tier"],
        "engram_vram_gib": round(engram_vram, 2),
        "engram_ram_gib": round(engram_ram_resident, 2),
        "engram_mmap_gib": round(engram_mmap_gib, 2),
        "mtp_vram_gib": round(mtp_vram_gib, 2),
        "qsa_indexer_gib": round(qsa_indexer_gib, 2),
        "kv_gib": round(kv_gib, 2),
        "gpu_hot_kv_gib": round(gpu_hot_kv_gib, 2),
        "cold_kv_ram_gib": round(cold_kv_ram_gib, 2),
        "cache_ram_gib": round(cache_ram_gib, 1),
        "spills_to_cpu": spills_to_cpu,
        "agg_drops_from_peak": agg_drops_from_peak,
        "deltanet_gib": round(deltanet_gib, 2),
        "overhead_gib": round(overhead_gib + peak_burst_gib, 2),
        "steady_vram_gib": round(steady_vram, 2),
        "max_vram_gib": round(max_vram, 2),
        "vram_cap_gib": vram_cap,
        "g4_draft_off": g4_draft_off,
        "vram_pct": round(vram_pct, 1),
        "vram_free_gib": round(vram_free, 2),
        "host_ram_gib": round(host_ram_used, 1),
        "ram_cap_gib": ram_cap,
        "ram_pct": round(ram_pct, 1),
        "worst_ctx_tokens": worst_ctx_tokens,
        "ctx_pool": ctx,
        "effective_pool": effective_pool,
        "active_streams": active_streams,
        "slots": slots,
        "ctx_ok": ctx_ok,
        "slots_ok": slots_ok,
        "solo_tps": solo_tps,
        "agg_tps": agg_tps,
        "per_agent_tps": per_agent_tps,
        "concurrent_inst_tps": concurrent_inst_tps,
        "risk_level": risk_level,
        "risk_tier": severity,
        "severity": severity,
        "headline": headline,
        "possible_warnings": possible_warnings,
        "critical_warnings": critical_warnings,
        "status_note": status_note,
        "hard_oom": max_vram > vram_cap * (1.03 if target_id == "desktop" else 1.0) or host_ram_used > ram_cap * 1.03 or (is_fn and not target_compatible_with_family(target_id, mf)) or (is_gl and gl_phys is not None and not gl_phys["arch_supported"]),
    }


def evaluate_preset(preset: dict) -> dict:
    """Evaluate a single per-GPU preset and return enriched telemetry."""
    mf = normalize_model_family(preset.get("model_family"))
    pq = normalize_ple_quant(preset.get("ple_quant"), mf)
    inst_n = max(1, int(preset.get("instance_slots") or 1))
    per_ictx = int(preset.get("per_instance_ctx") or (int(preset["ctx"]) // inst_n))
    eng = str(preset.get("inference_engine") or "gguf").strip().lower()
    est = _PRESET_CATALOG_MOD.estimate_preset_resources(preset) if _independent(preset) else estimate_resources(
        preset["target"],
        preset["quant"],
        preset["engram"],
        int(preset["ctx"]),
        preset["kv_type"],
        int(preset["slots"]),
        int(preset["subagents"]),
        int(preset["parent_comp"]),
        int(preset["child_comp"]),
        str(preset["depth"]),
        extra_ot=str(preset.get("extra_ot") or ""),
        model_family=mf,
        ple_quant=pq,
        mmap_ple=preset.get("mmap_ple"),
        use_mtp=preset.get("use_mtp"),
        instance_slots=inst_n,
        per_instance_ctx=per_ictx,
        idx_kv_type=preset.get("idx_kv_type"),
        mtp_kv_type=preset.get("mtp_kv_type"),
        batch=preset.get("batch"),
        ubatch=preset.get("ubatch"),
        tight_rs=preset.get("tight_rs"),
        inference_engine=eng,
    )
    return {
        **preset,
        "model_family": mf,
        "ple_quant": pq,
        "instance_slots": inst_n,
        "per_instance_ctx": per_ictx,
        "output_limit": _reply_tokens(preset),
        "backend_slots": int(preset.get("backend_slots") or preset["slots"]),
        "subagents_per_instance": int(preset.get("subagents_per_instance", preset["subagents"])),
        "estimate": est,
    }


def format_card_speed(
    target_id: str,
    params: dict | None = None,
    *,
    model_family: str | None = None,
) -> tuple[str, dict]:
    """Compute the hardware menu card speed badge (~XXX tok/s) using live or preset settings."""
    mf = normalize_model_family(
        model_family
        if model_family is not None
        else (params.get("model_family") if isinstance(params, dict) and params.get("model_family") else DEFAULT_MODEL_FAMILY)
    )
    t = TARGET_BY_ID[target_id]
    if params and params.get("target") == target_id and _independent(params):
        return "Speed unmeasured", evaluate_preset(params)["estimate"]
    if mf in (FLASH_NEXT_MODEL_FAMILY, DEEPSEEK41_MODEL_FAMILY):
        def_pid = default_preset_id_for(target_id, mf)
        if def_pid and def_pid in PRESET_BY_ID:
            d = dict(PRESET_BY_ID[def_pid])
        else:
            fallback_pid = "g4-ds41-balanced" if mf == DEEPSEEK41_MODEL_FAMILY else "g4-fn-solo-max"
            d = dict(PRESET_BY_ID.get(fallback_pid) or PRESET_BY_ID["g4-fn-solo-max"])
            d["target"] = target_id
    elif target_id == "desktop" or mf in (PRIVATE_MODEL_DISABLED, DISABLED_LEGACY_MODEL_FAMILY):
        def_pid = default_preset_id_for(target_id, mf)
        if def_pid and def_pid in PRESET_BY_ID:
            d = dict(PRESET_BY_ID[def_pid])
        else:
            d = dict(t["defaults"])
            d["ple_quant"] = ""
    else:
        d = dict(t["defaults"])
        d["ple_quant"] = ""
    if params is not None and params.get("target") == target_id and normalize_model_family(params.get("model_family")) == mf:
        for key in ("inference_engine", "quant", "engram", "ctx", "kv_type", "slots", "subagents", "parent_comp", "child_comp", "depth", "extra_ot", "ple_quant", "mmap_ple", "use_mtp"):
            if key in params and params[key] is not None:
                d[key] = params[key]
    est = estimate_resources(
        target_id,
        str(d["quant"]),
        str(d["engram"]),
        int(d["ctx"]),
        str(d["kv_type"]),
        int(d["slots"]),
        int(d["subagents"]),
        int(d["parent_comp"]),
        int(d["child_comp"]),
        str(d["depth"]),
        extra_ot=str(d.get("extra_ot") or ""),
        model_family=mf,
        ple_quant=str(d.get("ple_quant") or ""),
        mmap_ple=d.get("mmap_ple"),
        use_mtp=d.get("use_mtp"),
        inference_engine=str(d.get("inference_engine") or "gguf"),
    )
    if not target_compatible_with_family(target_id, mf):
        return "Too small", est
    subagents = int(d["subagents"])
    if subagents > 0:
        label = f"~{est['solo_tps']} tok/s (~{est['agg_tps']}agg)"
    elif is_hybrid := (mf in (FLASH_NEXT_MODEL_FAMILY, DEEPSEEK41_MODEL_FAMILY) and est["offloaded_layers"] > 0):
        label = f"~{est['solo_tps']} tok/s hybrid"
    else:
        label = f"~{est['solo_tps']} tok/s solo"
    return label, est


def preset_params_dict(preset: dict, *, idle_timeout: int | None = None, colab_slot: str = "auto") -> dict:
    mf = normalize_model_family(preset.get("model_family"))
    pq = normalize_ple_quant(preset.get("ple_quant"), mf)
    inst_n = max(1, int(preset.get("instance_slots") or 1))
    ctx_v = int(preset["ctx"])
    ef = _engine_fields(preset)
    eng = str(ef.get("inference_engine") or "gguf").strip().lower()
    raw_kv = str(preset["kv_type"])
    eff_kv = stock_llama_kv_type(raw_kv) if eng == "gguf" else raw_kv
    out = {
        **ef,
        "target": preset["target"],
        "model_family": mf,
        "model": model_id_for_family(mf),
        "ple_quant": pq,
        "preset_id": preset["id"],
        "instance_slots": inst_n,
        "per_instance_ctx": int(preset.get("per_instance_ctx") or (ctx_v // inst_n)),
        "output_limit": _reply_tokens(preset),
        "quant": preset["quant"],
        "engram": preset["engram"],
        "ctx": ctx_v,
        "kv_type": eff_kv,
        "slots": int(preset["slots"]),
        "subagents": int(preset["subagents"]),
        "spawn_depth": int(preset["spawn_depth"]),
        "depth": str(preset["depth"]),
        "parent_comp": int(preset["parent_comp"]),
        "child_comp": int(preset["child_comp"]),
        "extra_ot": str(preset.get("extra_ot") or ""),
        "mmap_ple": preset.get("mmap_ple"),
        "use_mtp": preset.get("use_mtp"),
        "idle_timeout": _idle_minutes(preset["target"], {"idle_timeout": idle_timeout}, preset),
        "colab_slot": str(colab_slot or "auto"),
        "stop_colab": False,
        "apply_desktop_backend": False,
    }
    for _opt in (
        "idx_kv_type", "mtp_kv_type", "batch", "ubatch", "mtp_ubatch", "tight_rs", "llama_dir",
    ):
        if preset.get(_opt) is not None:
            out[_opt] = preset[_opt]
    return out


def match_preset_id(params: dict) -> str | None:
    tid = params.get("target")
    mf = normalize_model_family(params.get("model_family"))
    pq = normalize_ple_quant(params.get("ple_quant"), mf)
    want_inst = int(params.get("instance_slots") or 0)
    cand_list = presets_for(str(tid or ""), mf, instance_slots=(want_inst if want_inst > 0 else None))
    if not cand_list:
        cand_list = presets_for(str(tid or ""), mf)
    for p in cand_list:
        if (
            params.get("inference_engine","gguf") == p.get("inference_engine","gguf")
            and (params.get("inference_engine") != "transformers-mixed" or
                 all(params.get(k) == p.get(k) for k in _ENGINE_KEYS[1:]))
            and params.get("quant") == p["quant"]
            and params.get("engram") == p["engram"]
            and int(params.get("ctx", 0)) == int(p["ctx"])
            and int(params.get("per_instance_ctx") or p["per_instance_ctx"]) == int(p["per_instance_ctx"])
            and _reply_tokens(params, p) == _reply_tokens(p)
            and params.get("kv_type") == p["kv_type"]
            and int(params.get("slots", 0)) == int(p["slots"])
            and int(params.get("subagents", -1)) == int(p["subagents"])
            and int(params.get("spawn_depth", 0)) == int(p["spawn_depth"])
            and str(params.get("depth", "")) == str(p["depth"])
            and int(params.get("parent_comp", 0)) == int(p["parent_comp"])
            and int(params.get("child_comp", 0)) == int(p["child_comp"])
            and str(params.get("extra_ot") or "") == str(p.get("extra_ot") or "")
            and pq == normalize_ple_quant(p.get("ple_quant"), mf)
            and (want_inst <= 0 or want_inst == max(1, int(p.get("instance_slots") or 1)))
        ):
            return p["id"]
    return None


# ---------------------------------------------------------------------------
# Desktop SSH Bridge, Surface Tunnels & TESolo Config Persistence
# ---------------------------------------------------------------------------
def _auto_rebalance_extra_ot(target_id: str, params: dict) -> str:
    """Auto-adjust MoE CPU layer offload (`extra_ot`) when quant/ctx/kv/slots/engram changes in TUI edit mode.

    1. If all non-`extra_ot` fields match a canonical catalog preset on `target_id`, adopt its exact `extra_ot`.
    2. Otherwise, pick the smallest tail MoE layer offload `0..total_layers` that fits VRAM (`>= 0.50 GiB` margin)
       without triggering `hard_oom`. If no offload fits (e.g. Q8_0 on 16G+31G Desktop), keep best-effort offload
       so the TUI honestly displays `hard_oom` and blocks launch cleanly.
    """
    if _independent(params):
        return str(params.get("extra_ot") or "")
    eng = str(params.get("inference_engine") or "gguf").strip().lower()
    mf = normalize_model_family(params.get("model_family"))
    is_fn = (mf == FLASH_NEXT_MODEL_FAMILY)
    total_layers = 48 if is_fn else 40
    pq = normalize_ple_quant(params.get("ple_quant"), mf)
    want_inst = int(params.get("instance_slots") or 0)
    cand_list = presets_for(str(target_id or ""), mf, instance_slots=(want_inst if want_inst > 0 else None)) or presets_for(str(target_id or ""), mf)
    for cp in cand_list:
        if (
            _effective_pool(target_id, mf, cp["quant"], cp["kv_type"], cp.get("extra_ot"), cp["ctx"]) == cp["ctx"]
            and params.get("quant") == cp["quant"]
            and params.get("engram") == cp["engram"]
            and int(params.get("ctx", 0)) == int(cp["ctx"])
            and params.get("kv_type") == cp["kv_type"]
            and int(params.get("slots", 0)) == int(cp["slots"])
            and int(params.get("subagents", -1)) == int(cp["subagents"])
            and int(params.get("spawn_depth", 0)) == int(cp["spawn_depth"])
            and str(params.get("depth", "")) == str(cp["depth"])
            and int(params.get("parent_comp", 0)) == int(cp["parent_comp"])
            and int(params.get("child_comp", 0)) == int(cp["child_comp"])
            and pq == normalize_ple_quant(cp.get("ple_quant"), mf)
            and (want_inst <= 0 or want_inst == max(1, int(cp.get("instance_slots") or 1)))
        ):
            return str(cp.get("extra_ot") or "")

    best_non_oom = None
    best_min_over = None
    for n_off in range(0, total_layers + 1):
        ot = "" if n_off == 0 else _make_fn_ot(total_layers - n_off, total_layers - 1)
        # For a custom long context prefer moving weights to RAM over silently truncating the pool.
        if _effective_pool(target_id, mf, params["quant"], params["kv_type"], ot, params["ctx"]) < params["ctx"]:
            continue
        est = estimate_resources(
            target_id,
            str(params["quant"]),
            str(params["engram"]),
            int(params["ctx"]),
            str(params["kv_type"]),
            int(params["slots"]),
            int(params["subagents"]),
            int(params["parent_comp"]),
            int(params["child_comp"]),
            str(params["depth"]),
            extra_ot=ot,
            model_family=mf,
            ple_quant=str(params.get("ple_quant") or ""),
            mmap_ple=params.get("mmap_ple"),
            use_mtp=params.get("use_mtp"),
            instance_slots=max(1, int(params.get("instance_slots") or 1)),
            per_instance_ctx=params.get("per_instance_ctx"),
            idx_kv_type=params.get("idx_kv_type"),
            mtp_kv_type=params.get("mtp_kv_type"),
            batch=params.get("batch"),
            ubatch=params.get("ubatch"),
            tight_rs=params.get("tight_rs"),
            inference_engine=eng,
        )
        margin = est["vram_cap_gib"] * 0.05 if target_id != "desktop" and int(params["ctx"]) > 1048576 else 0.50
        vram_ok = est["max_vram_gib"] <= est["vram_cap_gib"] - margin
        if not est["hard_oom"] and vram_ok:
            return ot
        if not est["hard_oom"] and best_non_oom is None:
            best_non_oom = ot
        over_score = max(0.0, est["vram_pct"] - 97.0) + max(0.0, est["ram_pct"] - 100.0)
        if best_min_over is None or over_score < best_min_over[0]:
            best_min_over = (over_score, ot)
    if best_non_oom is not None:
        return best_non_oom
    return best_min_over[1] if best_min_over is not None else str(params.get("extra_ot") or "")


def _desktop_ssh_base(*, close_stdin: bool = True) -> list[str]:
    cmd = ["ssh", "-F", "/dev/null"]
    if close_stdin:
        cmd.append("-n")
    cmd.extend([
        "-o",
        "BatchMode=yes",
        "-o",
        "StrictHostKeyChecking=yes",
        "-o",
        "ConnectTimeout=10",
        "-o",
        "ServerAliveInterval=20",
        "-o",
        "ServerAliveCountMax=3",
        "-o",
        "IdentitiesOnly=yes",
        "-i",
        str(SSH_KEY),
        "-o",
        f"UserKnownHostsFile={KNOWN_HOSTS}",
        DESKTOP_SSH_TARGET,
    ])
    return cmd


_STAGE_DEFAULT_PCT: dict[str, int] = {
    "assigning": 12,
    "racing": 25,
    "retry_503": 15,
    "ssh_bridge": 70,
    "allocated": 100,
    "downloading_weights": 45,
    "downloading": 45,
    "starting_server": 75,
    "starting": 75,
    "tunnel_ready": 92,
    "tunnel": 92,
    "surface_tunnel": 95,
    "done": 100,
    "cancelled": 0,
}


def parse_progress_line(line: str) -> dict | None:
    """Parse either a stderr `PROGRESS: {...}` JSON line or stdout `{\"event\":\"progress\",...}` line."""
    s = (line or "").strip()
    if not s:
        return None
    if s.startswith("PROGRESS:"):
        raw = s[len("PROGRESS:"):].strip()
        try:
            obj = json.loads(raw)
        except Exception:
            return None
        if not isinstance(obj, dict):
            return None
        stage = str(obj.get("stage") or "").strip()
        pct = obj.get("pct")
        if pct is None:
            pct = _STAGE_DEFAULT_PCT.get(stage, 15)
        try:
            pct_i = max(0, min(100, int(pct)))
        except Exception:
            pct_i = _STAGE_DEFAULT_PCT.get(stage, 15)
        msg = str(obj.get("message") or "").strip()
        if not msg and stage == "retry_503":
            att = obj.get("attempt", 1)
            wait_s = obj.get("wait_sec", 20)
            tgt = str(obj.get("target") or "Colab").upper()
            msg = f"Colab {tgt} pool busy (503) — attempt {att}, retrying in {wait_s}s..."
        return {
            "stage": stage,
            "pct": pct_i,
            "message": msg,
            "attempt": obj.get("attempt"),
            "wait_sec": obj.get("wait_sec"),
            "target": obj.get("target"),
            "targets": obj.get("targets"),
            "target_status": obj.get("target_status"),
            "status": obj.get("status"),
            "slot": obj.get("slot"),
            "raw": obj,
        }
    if s.startswith("{"):
        try:
            obj = json.loads(s)
        except Exception:
            return None
        if isinstance(obj, dict) and obj.get("event") == "progress":
            stage = str(obj.get("stage") or "").strip()
            pct = obj.get("pct", _STAGE_DEFAULT_PCT.get(stage, 15))
            try:
                pct_i = max(0, min(100, int(pct)))
            except Exception:
                pct_i = 15
            return {
                "stage": stage,
                "pct": pct_i,
                "message": str(obj.get("message") or "").strip(),
                "attempt": obj.get("attempt"),
                "wait_sec": obj.get("wait_sec"),
                "target": obj.get("target"),
                "targets": obj.get("targets"),
                "target_status": obj.get("target_status"),
                "status": obj.get("status"),
                "slot": obj.get("slot"),
                "raw": obj,
            }
    return None


# How long a cancelled Colab launcher gets to finish its own verified GPU release after SIGTERM before it is
# killed. Its cancel handler stops the VM it holds on every signed-in account and verifies the stop (or hands
# off to `release-launch-vm`); a kill 1.5 s after SIGTERM cut that short and left the GPU to the watchdog.
LAUNCH_CANCEL_GRACE_S = 120.0
# Bound for the helper's own `stop --slot N` after a cancelled launcher could not report its release.
CANCEL_VERIFY_STOP_TIMEOUT_S = 240


def _launch_cancel_grace_s() -> float:
    raw = str(os.environ.get("TESOLO_LAUNCH_CANCEL_GRACE_S") or "").strip()
    if raw:
        try:
            val = float(raw)
            if val >= 0.1:
                return val
        except ValueError:
            pass
    return LAUNCH_CANCEL_GRACE_S


def _terminate_proc(proc: subprocess.Popen | None, *, grace: float = 1.5) -> None:
    if proc is None:
        return
    try:
        if proc.poll() is None:
            proc.terminate()
            try:
                proc.wait(timeout=grace)
            except subprocess.TimeoutExpired:
                proc.kill()
                try:
                    proc.wait(timeout=2.0)
                except Exception:
                    pass
    except Exception:
        pass


def _cancel_launcher_proc(proc: subprocess.Popen | None) -> None:
    """Cancel a Colab launcher: SIGTERM, then a bounded wait for its verified release, then SIGKILL."""
    _terminate_proc(proc, grace=_launch_cancel_grace_s())


def cancel_desktop_launch(timeout: int = 12, *, slot: str | int | None = None) -> dict:
    """Invoke Surface-direct `colab_manager.py cancel` to stop any active 503 retry loop (zero Desktop hop)."""
    args = ["cancel"]
    if slot is not None and str(slot).strip().lower() in (*COLAB_SLOT_STRS, "all"):
        args.extend(["--slot", str(slot).strip().lower()])
    try:
        return call_local_colab_manager(args, timeout=timeout)
    except Exception as exc:
        return {"ok": False, "error": str(exc)[:300]}


def fire_desktop_cancel_nonblocking(*, slot: str | int | None = None) -> None:
    """Fire a detached non-blocking local Surface call to `colab_manager.py cancel`."""
    args = ["cancel"]
    if slot is not None and str(slot).strip().lower() in (*COLAB_SLOT_STRS, "all"):
        args.extend(["--slot", str(slot).strip().lower()])
    if is_simulate_mode():
        _simulate_manager_response(args)
        return
    cmd = ["/usr/bin/python3", str(SURFACE_COLAB_MANAGER), *args]
    if COLAB_MANAGER_MODE == "desktop":
        import shlex
        cmd = _desktop_ssh_base() + [shlex.join(["python3", DESKTOP_REMOTE_MANAGER, "--", *args])]
    try:
        subprocess.Popen(
            cmd,
            stdin=subprocess.DEVNULL,
            stdout=subprocess.DEVNULL,
            stderr=subprocess.DEVNULL,
            start_new_session=True,
        )
    except Exception:
        pass


def _run_manager_cmd(
    cmd: list[str],
    *,
    label: str,
    launch_id: str = "",
    stdin_text: str | None = None,
    timeout: int | None = 45,
    on_progress=None,
    on_proc=None,
    cancel_event: threading.Event | None = None,
    popen_cls=subprocess.Popen,
    control_stdin: bool = False,
) -> dict:
    if is_simulate_mode():
        raise RuntimeError(f"Blocked real subprocess call in simulate mode: {cmd!r}")
    if on_progress is None and on_proc is None and cancel_event is None and timeout is not None:
        run_kwargs = {"input": stdin_text} if stdin_text is not None else {"stdin": subprocess.DEVNULL}
        proc = subprocess.run(cmd, capture_output=True, text=True, timeout=timeout, **run_kwargs)
        last_obj = None
        for line in proc.stdout.splitlines():
            line = line.strip()
            if not line:
                continue
            try:
                obj = json.loads(line)
                if obj.get("event") != "progress":
                    last_obj = obj
            except Exception:
                pass
        if last_obj is None:
            raw_out = (proc.stdout or "").strip()
            if raw_out.startswith("{"):
                try:
                    parsed_whole = json.loads(raw_out)
                    if isinstance(parsed_whole, dict):
                        last_obj = parsed_whole
                except Exception:
                    pass
        if last_obj is not None:
            return last_obj
        return {"ok": False, "error": (proc.stderr or proc.stdout or f"{label} rc={proc.returncode}").strip()[:400]}

    manager_launch_id = ((launch_id or os.urandom(16).hex())
                         if label in ("Surface Colab manager", "Desktop Colab manager") else "")
    proc = popen_cls(
        cmd,
        env={**os.environ, "QWEN4_MANAGER_LAUNCH_ID": manager_launch_id} if manager_launch_id else None,
        stdin=subprocess.PIPE if (stdin_text is not None or control_stdin) else subprocess.DEVNULL,
        stdout=subprocess.PIPE,
        stderr=subprocess.PIPE,
        text=True,
        bufsize=1,
    )
    if on_proc is not None:
        try:
            on_proc(proc)
        except Exception:
            pass
    if cancel_event is not None and cancel_event.is_set():
        _cancel_launcher_proc(proc)
        if on_proc is not None:
            try:
                on_proc(None)
            except Exception:
                pass
        return {"ok": False, "cancelled": True, "code": "CANCELLED", "error": "Cancelled by user", "manager_pid": proc.pid,
                "manager_launch_id": manager_launch_id}

    if stdin_text is not None and proc.stdin is not None:
        try:
            proc.stdin.write(stdin_text)
            if control_stdin:
                proc.stdin.flush()  # the connection stays open for a cancel request
            else:
                proc.stdin.close()
        except Exception:
            pass

    io_lock = threading.RLock()
    last_obj_holder: list[dict | None] = [None]
    stderr_tail: list[str] = []

    def _emit_prog(info: dict) -> None:
        if on_progress is None:
            return
        if cancel_event is not None and cancel_event.is_set():
            return
        try:
            on_progress(info["stage"], info["pct"], info["message"], info)
        except TypeError:
            on_progress(info["stage"], info["pct"], info["message"])

    def _read_stdout() -> None:
        assert proc.stdout is not None
        try:
            for line in proc.stdout:
                s = line.strip()
                if not s:
                    continue
                prog = parse_progress_line(s)
                if prog is not None:
                    _emit_prog(prog)
                    continue
                try:
                    obj = json.loads(s)
                    if isinstance(obj, dict):
                        with io_lock:
                            last_obj_holder[0] = obj
                except Exception:
                    pass
        except Exception:
            pass

    def _read_stderr() -> None:
        assert proc.stderr is not None
        try:
            for line in proc.stderr:
                s = line.strip()
                if not s:
                    continue
                prog = parse_progress_line(s)
                if prog is not None:
                    _emit_prog(prog)
                    continue
                with io_lock:
                    stderr_tail.append(s)
                    if len(stderr_tail) > 40:
                        del stderr_tail[:-40]
        except Exception:
            pass

    t_out = threading.Thread(target=_read_stdout, daemon=True)
    t_err = threading.Thread(target=_read_stderr, daemon=True)
    t_out.start()
    t_err.start()

    try:
        try:
            proc.wait(timeout=timeout)
        except subprocess.TimeoutExpired:
            if any(tok in cmd for tok in ("launch", "race", "hot-swap", "hot-swap-server")):
                _cancel_launcher_proc(proc)
            else:
                _terminate_proc(proc)
            t_out.join(timeout=2.0)
            t_err.join(timeout=2.0)
            return {"ok": False, "error": f"{label} timed out after {timeout}s"}
        t_out.join(timeout=3.0)
        t_err.join(timeout=3.0)
    finally:
        if on_proc is not None:
            try:
                on_proc(None)
            except Exception:
                pass

    if cancel_event is not None and cancel_event.is_set():
        # The launcher's own last result says whether its cancel handler released and verified the VM.
        with io_lock:
            mres = last_obj_holder[0]
        return {
            "ok": False,
            "cancelled": True,
            "code": "CANCELLED",
            "error": "Cancelled by user",
            "manager_result": mres if isinstance(mres, dict) else None,
            "manager_pid": proc.pid,
            "manager_launch_id": manager_launch_id,
            "manager_rc": proc.returncode,
        }

    with io_lock:
        last_obj = last_obj_holder[0]
        err_txt = "\n".join(stderr_tail).strip()

    if last_obj is not None:
        if manager_launch_id and cancel_event is not None:
            last_obj.update(manager_launch_id=manager_launch_id, manager_pid=proc.pid)
        return last_obj
    return {"ok": False, "error": (err_txt or f"{label} exited rc={proc.returncode}").strip()[:400]}


def call_local_colab_manager(
    args: list[str],
    *,
    launch_id: str = "",
    stdin_text: str | None = None,
    timeout: int | None = 45,
    on_progress=None,
    on_proc=None,
    cancel_event: threading.Event | None = None,
) -> dict:
    """Run a Colab manager command: on the single Desktop manager, or locally for this computer's own bindings."""
    if is_simulate_mode():
        return _simulate_manager_response(args, on_progress=on_progress, cancel_event=cancel_event, launch_id=launch_id)
    if COLAB_MANAGER_MODE == "desktop" and args[:1] != ["release-bindings"]:
        return call_desktop_colab_manager(args, launch_id=launch_id, stdin_text=stdin_text, timeout=timeout,
                                          on_progress=on_progress, on_proc=on_proc, cancel_event=cancel_event)
    if not SURFACE_COLAB_MANAGER.is_file():
        return {"ok": False, "error": f"Missing Surface Colab manager: {SURFACE_COLAB_MANAGER}"}
    _venv_py = SURFACE_COLAB_MANAGER.parent.parent / ".venv/bin/python"
    _py_bin = str(_venv_py) if _venv_py.is_file() else "/usr/bin/python3"
    cmd = [_py_bin, str(SURFACE_COLAB_MANAGER), *args]
    return _run_manager_cmd(
        cmd,
        label="Surface Colab manager",
        launch_id=launch_id,
        stdin_text=stdin_text,
        timeout=timeout,
        on_progress=on_progress,
        on_proc=on_proc,
        cancel_event=cancel_event,
    )


class _RemoteManagerProc(subprocess.Popen):
    """SSH connection running one Desktop manager command.

    terminate() asks the Desktop manager to cancel and keeps the connection open, so the result of its
    verified GPU release still arrives. kill() drops the connection; the Desktop helper then cancels the
    manager itself.
    """

    def terminate(self):
        try:
            if self.poll() is None and self.stdin is not None and not self.stdin.closed:
                self.stdin.write("TERM\n")
                self.stdin.flush()
                return
        except (OSError, ValueError):
            pass
        super().terminate()

    def send_signal(self, sig):
        if sig == signal.SIGTERM:
            self.terminate()
            return
        super().send_signal(sig)


def _remote_manager_args(args: list[str]) -> list[str]:
    """Window process IDs belong to this computer; the Desktop manager tracks these windows by window id."""
    out: list[str] = []
    window_id, window_pid = "", ""
    i = 0
    while i < len(args):
        a = str(args[i])
        if a == "--window-pid" and i + 1 < len(args):
            window_pid = str(args[i + 1])
            i += 2
            continue
        if a.startswith("--window-pid="):
            window_pid = a.split("=", 1)[1]
            i += 1
            continue
        if a == "--window-id" and i + 1 < len(args):
            window_id = str(args[i + 1])
        out.append(a)
        i += 1
    if window_pid.isdigit() and int(window_pid) > 1 and not window_id:
        out.extend(["--window-id", f"win-{window_pid}"])
    return out


_RECENT_STOP_REQUESTS: dict[int, float] = {}


def _note_stop_request(args: list[str]) -> None:
    """Remember an owner stop so the local binding note says the owner stopped it, not the idle timer."""
    if not args or args[0] not in ("stop", "detach"):
        return
    if args[0] == "detach" and "--stop-if-last" not in args:
        return
    slots = COLAB_SLOT_NUMS
    if "--slot" in args:
        val = str(args[args.index("--slot") + 1] if args.index("--slot") + 1 < len(args) else "").strip()
        slots = (int(val),) if val in COLAB_SLOT_STRS else slots
    now = time.monotonic()
    for sn in slots:
        _RECENT_STOP_REQUESTS[sn] = now


def call_desktop_colab_manager(
    args: list[str],
    *,
    launch_id: str = "",
    stdin_text: str | None = None,
    timeout: int | None = 45,
    on_progress=None,
    on_proc=None,
    cancel_event: threading.Event | None = None,
) -> dict:
    """Run one command on the single Desktop Colab manager through its remote helper."""
    import shlex
    margs = _remote_manager_args(list(args))
    _note_stop_request(margs)
    streaming = not (on_progress is None and on_proc is None and cancel_event is None and timeout is not None)
    opts: list[str] = []
    if stdin_text is not None:
        opts.extend(["--stdin-lines", str(max(1, stdin_text.count("\n") + (0 if stdin_text.endswith("\n") else 1)))])
        if not stdin_text.endswith("\n"):
            stdin_text += "\n"
    lid = ""
    if streaming:
        lid = launch_id or os.urandom(16).hex()
        opts.extend(["--launch-id", lid, "--cancel-on-eof"])
    remote = shlex.join(["python3", DESKTOP_REMOTE_MANAGER, *opts, "--", *margs])
    cmd = _desktop_ssh_base(close_stdin=(stdin_text is None and not streaming)) + [remote]
    try:
        result = _run_manager_cmd(
            cmd,
            label="Desktop Colab manager",
            launch_id=lid,
            stdin_text=stdin_text,
            timeout=timeout,
            on_progress=on_progress,
            on_proc=on_proc,
            cancel_event=cancel_event,
            popen_cls=_RemoteManagerProc if streaming else subprocess.Popen,
            control_stdin=streaming,
        )
    finally:
        _refresh_colab_mirror(force=(margs[:1] and margs[0] not in _READ_ONLY_MANAGER_COMMANDS))
    return result


_COLAB_MIRROR_LOCK = threading.Lock()
_COLAB_MIRROR_LAST = [0.0]


def _mirror_allocation(rec) -> str:
    if not isinstance(rec, dict):
        return ""
    return str(rec.get("allocation_id") or "").strip()


def _refresh_colab_mirror(*, force: bool = False, min_interval_s: float = 2.0) -> bool:
    """Copy the Desktop manager's slot records into this computer's Colab state root.

    The copy is read-only for TESolo: it lets the existing local checks (which slot is busy, which
    allocation a window joined, what a close detaches) see the Desktop manager's state. When a slot's
    allocation ends, this computer's chat bindings to it are marked here, exactly as the manager marks
    windows on its own computer. A malformed or partial answer changes nothing.
    """
    if COLAB_MANAGER_MODE != "desktop" or is_simulate_mode():
        return False
    import shlex
    now = time.monotonic()
    with _COLAB_MIRROR_LOCK:
        if not force and now - _COLAB_MIRROR_LAST[0] < min_interval_s:
            return True
        _COLAB_MIRROR_LAST[0] = now
        try:
            proc = subprocess.run(
                _desktop_ssh_base() + [shlex.join(["python3", DESKTOP_REMOTE_MANAGER, "--mirror"])],
                capture_output=True, text=True, timeout=20,
            )
            lines = [ln for ln in (proc.stdout or "").splitlines() if ln.strip()]
            data = json.loads(lines[-1]) if lines else None
        except (OSError, ValueError, subprocess.SubprocessError):
            return False
        files = data.get("files") if isinstance(data, dict) and data.get("ok") is True else None
        if not isinstance(files, dict) or set(files) != set(_COLAB_MIRROR_FILES):
            return False
        parsed: dict[str, dict | None] = {}
        for rel, text in files.items():
            if text is None:
                parsed[rel] = None
                continue
            if not isinstance(text, str):
                return False
            try:
                obj = json.loads(text)
            except ValueError:
                return False
            if not isinstance(obj, dict):
                return False
            parsed[rel] = obj
        root = colab_state_root()
        ended: list[tuple[int, str]] = []
        for rel in _COLAB_MIRROR_FILES:
            path = root / rel
            new = parsed[rel]
            old = _read_json_file(path) if rel.startswith("runtime/colab-slot-") else None
            try:
                if new is None:
                    path.unlink(missing_ok=True)
                else:
                    text = files[rel]
                    try:
                        same = path.read_text(encoding="utf-8") == text
                    except OSError:
                        same = False
                    if not same:
                        path.parent.mkdir(mode=0o700, parents=True, exist_ok=True)
                        tmp = path.with_name(f".{path.name}.mirror-{os.getpid()}")
                        tmp.write_text(text, encoding="utf-8")
                        os.chmod(tmp, 0o600)
                        os.replace(tmp, path)
            except OSError:
                continue
            if rel.startswith("runtime/colab-slot-"):
                sn = int(rel.rsplit("-", 1)[1].split(".", 1)[0])
                old_alloc = _mirror_allocation(old)
                if old_alloc and (new is None or _mirror_allocation(new) != old_alloc or new.get("slot_released")):
                    ended.append((sn, old_alloc))
    for sn, alloc in ended:
        manual = (time.monotonic() - _RECENT_STOP_REQUESTS.get(sn, -1e9)) < 600
        try:
            call_local_colab_manager(["release-bindings", "--slot", str(sn), "--allocation-id", alloc]
                                     + (["--manual"] if manual else []), timeout=30)
        except Exception:
            pass
    return True


def call_desktop_manager(
    args: list[str],
    *,
    stdin_text: str | None = None,
    timeout: int | None = 45,
    on_progress=None,
    on_proc=None,
    cancel_event: threading.Event | None = None,
) -> dict:
    """SSH to local desktop manager ONLY for explicit local GPU backend reconfiguration."""
    if is_simulate_mode():
        return _simulate_manager_response(args, on_progress=on_progress, cancel_event=cancel_event)
    # ssh passes its command through a shell. Keep JSON and tensor names intact.
    import shlex
    cmd = _desktop_ssh_base(close_stdin=(stdin_text is None)) + [shlex.join(["python3", DESKTOP_MANAGER, *args])]
    return _run_manager_cmd(
        cmd,
        label="Desktop manager",
        stdin_text=stdin_text,
        timeout=timeout,
        on_progress=on_progress,
        on_proc=on_proc,
        cancel_event=cancel_event,
    )


_DESKTOP_EXTRA_OT_RE = re.compile(r"^[A-Za-z0-9_.\\|()*=,-]{0,256}$")

# The relay in front of the Desktop's engine can be set to one model. It writes the prompts in that model's way, so
# another model behind it would only answer nonsense.
_DESKTOP_RELAY_PY = r"""
def _relay_model(proxy_unit="te-local-proxy.service"):
    import os, shlex, subprocess
    env = dict(os.environ, XDG_RUNTIME_DIR=os.environ.get("XDG_RUNTIME_DIR", f"/run/user/{os.getuid()}" if hasattr(os, "getuid") else ""))
    said = subprocess.run(["systemctl", "--user", "show", "-p", "Environment", "--value", str(proxy_unit or "te-local-proxy.service")],
                          env=env, capture_output=True, text=True, timeout=10).stdout
    for word in shlex.split(said):
        if word.startswith("QWEN_OWNER_MODEL_FAMILY="):
            return word.partition("=")[2].strip().lower()
    return ""

def _same_kind(a, b):
    kind = lambda name: "qwen4" if name.startswith("qwen4") else name
    return kind(a) == kind(b)
"""
_DESKTOP_SWITCH_REMOTE_PY = _DESKTOP_RELAY_PY + r"""
import json, os, shutil, subprocess, sys, time, urllib.request
from pathlib import Path

req = json.loads(sys.stdin.read())
DESKTOP_PORT = int(req.get("port") or os.environ.get("TEGPU_LOCAL_PORT") or 19100)
BACKEND_PORT = int(req.get("backend_port") or os.environ.get("TEGPU_LOCAL_BACKEND_PORT") or (DESKTOP_PORT - 1))
BACKEND_UNIT = str(req.get("backend_unit") or "te-local-backend.service")
PROXY_UNIT = str(req.get("proxy_unit") or "te-local-proxy.service")
model_family = str(req.get("model_family") or "").strip().lower()
def _invalid_engine(detail, code="INVALID_INFERENCE_ENGINE"):
    print(json.dumps({"ok": False, "code": code, "restarted": False, "error": detail}))
    raise SystemExit(0)

if not model_family:
    _invalid_engine("No model was named, so the Desktop keeps the one it has.", "DESKTOP_MODEL_KEPT")
inference_engine = str(req.get("inference_engine") or "gguf").strip()

def _keep_present_model():
    # The Desktop's settings name the model everybody on it works with. Another one is written only when the
    # person chose that change; a join, a reload or a default never does it.
    present = {}
    try:
        lines = (Path(str(req.get("remote_root") or (Path.home() / ".local/share/te-instance-manager/local-server"))) / "service/backend.env").read_text(encoding="utf-8").splitlines()
    except FileNotFoundError:
        return
    for line in lines:
        name, sep, value = line.strip().partition("=")
        if sep and not name.startswith("#"):
            present[name.strip()] = value.strip().strip("'\"")
    has_family = present.get("QWEN4_MODEL_FAMILY", "").lower()
    has_engine = present.get("QWEN4_ENGINE") or "gguf"
    if (has_family, has_engine) != (model_family, inference_engine) and req.get("person_chose_model") is not True:
        names = {"__disabled_private_g2__": "Custom-Model", "qwen4-35b": "Qwen4", "__disabled_private_q__": "Qwen4 quantized",
                 "qwen4-35b-base": "Qwen4 Base", "qwen3.8-flash-next": "Qwen3.8 Flash-Next"}
        has = names.get(has_family, has_family or "another model")
        wants = names.get(model_family, model_family)
        what = (f"The Desktop is set to {has}, not to {wants}." if has_family != model_family
                else f"The Desktop runs {has} with another engine.")
        _invalid_engine(what + " Nothing was changed. To use the running model, attach to the Desktop.", "DESKTOP_MODEL_KEPT")

_keep_present_model()
try:
    _relay = _relay_model(PROXY_UNIT)
except Exception:
    _invalid_engine("Could not read which model the Desktop's relay is set to. Nothing was changed.", "DESKTOP_MODEL_KEPT")
if _relay and not _same_kind(_relay, model_family):
    _invalid_engine(f"The Desktop's relay is set to {_relay}, so another model cannot run behind it. Nothing was changed.", "DESKTOP_MODEL_KEPT")
packed = inference_engine in ("transformers-packed", "transformers-mixed")
mixed = inference_engine == "transformers-mixed"
device_budget_mib = req.get("device_budget_mib", 2048) if mixed else 2048
cpu_experts = req.get("cpu_experts", False) if mixed else False
if isinstance(device_budget_mib, str) and device_budget_mib.strip().isdecimal():
    device_budget_mib = int(device_budget_mib.strip())
if inference_engine != "gguf" and not packed:
    _invalid_engine("Unknown Desktop inference engine.")
if packed and model_family not in ("qwen4-35b", "__disabled_private_q__", "qwen4-35b-base"):
    _invalid_engine("This engine supports Qwen4-35B only.")
if type(device_budget_mib) is not int or device_budget_mib <= 0:
    _invalid_engine("Enter a positive GPU placement budget in MiB.")
if type(cpu_experts) is not bool:
    _invalid_engine("Choose whether to keep routed experts on CPU.")
engine_options = {"inference_engine": inference_engine}
if mixed:
    engine_options.update(device_budget_mib=device_budget_mib, cpu_experts=cpu_experts)
quant = str(req["quant"])
engram = "gpu" if req.get("engram") == "gpu" and model_family in ("qwen4-35b", "__disabled_private_q__", "qwen4-35b-base") else "cpu"
kv_type = str(req["kv_type"])
if inference_engine == "gguf":
    _kvl = kv_type.strip().lower()
    if _kvl in ("f8_e4m3", "fp8", "fp8_e4m3"):
        kv_type = "q8_0"
    elif _kvl == "fp16":
        kv_type = "f16"
ctx = int(req["ctx"])
slots = int(req["slots"])
extra_ot = str(req.get("extra_ot") or "")
idx_kv_type = str(req.get("idx_kv_type") or "").strip()
mtp_kv_type = str(req.get("mtp_kv_type") or "").strip()
req_batch = str(req.get("batch") or "").strip()
req_ubatch = str(req.get("ubatch") or "").strip()
req_mtp_ubatch = str(req.get("mtp_ubatch") or "").strip()
req_llama_dir = str(req.get("llama_dir") or "").strip()
_remote_home = Path.home()
_remote_root = Path(str(req.get("remote_root") or (_remote_home / ".local/share/te-instance-manager/local-server")))
if inference_engine == "gguf" and not req_llama_dir:
    req_llama_dir = str(_remote_root / "runtime/b13358")
strict_kv = bool(req.get("strict_kv", True))
shard_count = int(req.get("shard_count") or (3 if model_family == "qwen3.8-flash-next" else 2))

# Preserve >=200 MiB free VRAM headroom above the 112 MiB CUDA Graph guard on 16 GB local GPUs
# when 100%-GPU UD-IQ2_XS loads all 7 F16 LoRAs (keeps full 104K parent_comp threshold intact).
eff_ctx = (
    118784
    if (not packed and model_family != "qwen3.8-flash-next" and quant == "UD-IQ2_XS" and not extra_ot and kv_type == "f8_e4m3" and ctx > 118784)
    else ctx
)

model_dir = _remote_root / "models"
env_path = _remote_root / "service/backend.env"
if model_family == "qwen3.8-flash-next":
    prefix = f"Qwen3.8-Flash-Next-{quant}"
    shards = [model_dir / f"{prefix}-{i:05d}-of-{shard_count:05d}.gguf" for i in range(1, shard_count + 1)]
    target_model = shards[0]
    target_shard2 = shards[-1]
    part_file = model_dir / f"{prefix}-00001-of-{shard_count:05d}.gguf.part"
else:
    target_model = model_dir / f"Qwen4-35B-A3B-{quant}-00001-of-00002.gguf"
    target_shard2 = model_dir / f"Qwen4-35B-A3B-{quant}-00002-of-00002.gguf"
    if not target_model.is_file() and (model_dir / quant / target_model.name).is_file():
        target_model = model_dir / quant / target_model.name
        target_shard2 = model_dir / quant / target_shard2.name
    shards = [target_model, target_shard2]
    part_file = target_model.with_name(f"Qwen4-35B-A3B-{quant}-00001-of-00002.gguf.part")

def _unquote(v: str) -> str:
    s = v.strip()
    if len(s) >= 2 and s[0] == s[-1] and s[0] in ("'", '"'):
        return s[1:-1]
    return s

def _parse_env(p: Path) -> tuple[list[str], dict[str, str]]:
    if not p.is_file():
        return [], {}
    lines = p.read_text(encoding="utf-8").splitlines()
    vals: dict[str, str] = {}
    for ln in lines:
        s = ln.strip()
        if not s or s.startswith("#") or "=" not in s:
            continue
        k, v = s.split("=", 1)
        vals[k.strip()] = _unquote(v)
    return lines, vals

senv = os.environ.copy()
if hasattr(os, "getuid"):
    senv.setdefault("XDG_RUNTIME_DIR", f"/run/user/{os.getuid()}")
    senv.setdefault("DBUS_SESSION_BUS_ADDRESS", f"unix:path=/run/user/{os.getuid()}/bus")

def _health_ok(selected=False) -> bool:
    try:
        with urllib.request.urlopen(f"http://127.0.0.1:{BACKEND_PORT}/health", timeout=2.0) as r:
            if not selected or r.status != 200:
                return r.status == 200
            runtime = json.loads(r.read(4096)).get("runtime", "")
            if packed:
                return runtime == ("transformers-packed-mixed" if mixed else "transformers-packed-cpu")
            return not runtime.startswith("transformers")
    except Exception:
        return False

def _proxy_health_ok() -> bool:
    try:
        with urllib.request.urlopen(f"http://127.0.0.1:{DESKTOP_PORT}/health", timeout=2.0) as r:
            return r.status == 200
    except Exception:
        return False

def _ensure_proxy_up() -> bool:
    if _proxy_health_ok():
        return True
    subprocess.run(
        ["systemctl", "--user", "start", PROXY_UNIT],
        env=senv, timeout=20, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL,
    )
    for _ in range(20):
        if _proxy_health_ok():
            return True
        time.sleep(0.35)
    return _proxy_health_ok()

orig_lines, cur = _parse_env(env_path)
cur_model = cur.get("QWEN4_MODEL", "")
cur_mf = cur.get("QWEN4_MODEL_FAMILY", "")
cur_kv = cur.get("QWEN4_KV_TYPE", "")
cur_ot = cur.get("QWEN4_EXTRA_OT", "")
cur_ctx = int(cur.get("QWEN4_CTX") or 0)
cur_slots = int(cur.get("QWEN4_SLOTS") or 0)

import re as _re
TOTAL_LAYERS = 48 if model_family == "qwen3.8-flash-next" else 40
_OT_RE = _re.compile(r"blk\\?\.\(?([0-9|]+)\)?\\?\.ffn_[^,\s]*=CPU", _re.IGNORECASE)

def _ot_layers(ot: str):
    # Layer set of a plain `blk.(a|b|..).ffn_.*_exps=CPU` pattern; None if the pattern has other parts.
    ot = str(ot or "").strip()
    if not ot:
        return set()
    if _OT_RE.sub("", ot).strip(", "):
        return None
    out = set()
    for m in _OT_RE.finditer(ot):
        out.update(int(t) for t in m.group(1).split("|") if t.isdigit() and int(t) < TOTAL_LAYERS)
    return out

def _ot_from_layers(layers) -> str:
    if not layers:
        return ""
    return "blk\\.(" + "|".join(str(i) for i in sorted(layers)) + ")\\.ffn_.*_exps=CPU"

backend_live = _health_ok()
engine_diff = inference_engine != (cur.get("QWEN4_ENGINE") or "gguf")
if packed:
    engine_diff |= cur.get("QWEN4_PACKED_PROFILE") != "1"
if mixed:
    engine_diff |= cur.get("QWEN4_DEVICE_BUDGET_MIB") != str(device_budget_mib)
    engine_diff |= cur.get("QWEN4_CPU_EXPERTS") != str(int(cpu_experts))
if backend_live and not engine_diff:
    engine_diff = not _health_ok(selected=True)
cache_label = "native CPU cache" if packed else kv_type
model_diff = cur_model != str(target_model) or cur_mf != model_family
_req_set, _cur_set = _ot_layers(extra_ot), _ot_layers(cur_ot)
# A live backend that already offloads every requested layer (an earlier auto-fit) is reused as is.
ot_diff = (cur_ot != extra_ot) and not (
    backend_live and _req_set is not None and _cur_set is not None and _req_set <= _cur_set
)
kv_diff = cur_kv != kv_type
if not packed:
    if cur.get("QWEN4_IDX_KV_TYPE", "") != idx_kv_type:
        kv_diff = True
    if mtp_kv_type and cur.get("QWEN4_MTP_KV_TYPE", "") != mtp_kv_type:
        kv_diff = True
    _eff_b = req_batch or "2048"
    _eff_ub = req_ubatch or "512"
    _eff_mub = req_mtp_ubatch or "32"
    if cur.get("QWEN4_BATCH", "2048") != _eff_b:
        kv_diff = True
    if cur.get("QWEN4_UBATCH", "512") != _eff_ub:
        kv_diff = True
    if cur.get("QWEN4_MTP_UBATCH", "32") != _eff_mub:
        kv_diff = True
    if req_llama_dir and cur.get("QWEN4_LLAMA_DIR", "") != req_llama_dir:
        kv_diff = True
ctx_diff = cur_ctx != eff_ctx
slots_diff = cur_slots != slots
engram_diff = cur.get("QWEN4_ENGRAM", "cpu") != engram
needs_switch = (req.get("reload") or not backend_live or model_diff or engine_diff
                or (packed and (ctx_diff or slots_diff))
                or (not packed and (ot_diff or engram_diff or (strict_kv and (kv_diff or ctx_diff or slots_diff)))))

if not needs_switch:
    _ensure_proxy_up()
    print(json.dumps({
        "ok": True,
        "restarted": False,
        **engine_options,
        "quant": quant,
        "kv_type": cur_kv or kv_type,
        "engram": engram,
        "extra_ot": cur_ot,
        "requested_extra_ot": extra_ot,
        "ctx": int(cur.get("QWEN4_CTX") or eff_ctx),
        "slots": int(cur.get("QWEN4_SLOTS") or slots),
        "message": f"Desktop :{BACKEND_PORT} already loaded with {quant} ({cache_label if packed else cur_kv or kv_type}).",
    }))
    raise SystemExit(0)

if backend_live and not req.get("reload") and req.get("person_chose_model") is not True:
    # Never restart an already-live Desktop backend out from under active leads/leases
    # or in-flight scheduler work when another lead/window attaches or opens.
    _busy_reason = None
    try:
        with urllib.request.urlopen(f"http://127.0.0.1:{DESKTOP_PORT}/internal/leases", timeout=2.0) as _lr:
            _reg = json.loads(_lr.read().decode("utf-8", "replace"))
        if isinstance(_reg, dict):
            _leases = [x for x in (_reg.get("leases") or []) if isinstance(x, dict)]
            _sch = _reg.get("scheduler") if isinstance(_reg.get("scheduler"), dict) else {}
            _sch_busy = 0
            for _k in ("active_count", "queued_interactive", "queued_bulk"):
                try:
                    _sch_busy += max(0, int(_sch.get(_k) or 0))
                except (TypeError, ValueError):
                    pass
            _recent_sess = 0
            for _s in (_reg.get("sessions") or []):
                if not isinstance(_s, dict):
                    continue
                try:
                    _idle = float(_s.get("idle_s"))
                except (TypeError, ValueError):
                    _idle = None
                if _s.get("busy") or _s.get("active") or _s.get("in_flight") or (_idle is not None and _idle < 180.0):
                    _recent_sess += 1
            if _leases or _sch_busy > 0 or _recent_sess > 0:
                _busy_reason = f"leases={len(_leases)}, scheduler_busy={_sch_busy}, recent_sessions={_recent_sess}"
    except Exception:
        if _proxy_health_ok():
            _busy_reason = "registry_unavailable_while_live"
    if _busy_reason:
        _ensure_proxy_up()
        print(json.dumps({
            "ok": True,
            "restarted": False,
            "kept_running_for_active_leases": True,
            "busy_reason": _busy_reason,
            **engine_options,
            "quant": cur.get("QWEN4_QUANT") or quant,
            "kv_type": cur_kv or kv_type,
            "engram": cur.get("QWEN4_ENGRAM") or engram,
            "extra_ot": cur_ot,
            "requested_extra_ot": extra_ot,
            "ctx": int(cur.get("QWEN4_CTX") or eff_ctx),
            "slots": int(cur.get("QWEN4_SLOTS") or slots),
            "message": f"Desktop :{BACKEND_PORT} kept running for active leads/leases ({_busy_reason}).",
        }))
        raise SystemExit(0)

if not packed and "/" in kv_type:
    _rb = env_path.with_name("run_backend.sh")
    try:
        _rb_txt = _rb.read_text(encoding="utf-8") if _rb.is_file() else ""
    except OSError:
        _rb_txt = ""
    if "KV_TYPE_K" not in _rb_txt:
        print(json.dumps({
            "ok": False,
            "code": "DESKTOP_RUNTIME_OUTDATED",
            "restarted": False,
            "error": f"Desktop run_backend.sh does not yet support asymmetric KV ({kv_type}) — keeping current Desktop :{BACKEND_PORT} state.",
        }))
        raise SystemExit(0)

if not packed and req_llama_dir and not (Path(req_llama_dir) / "llama-server").is_file():
    print(json.dumps({
        "ok": False,
        "code": "DESKTOP_RUNTIME_MISSING",
        "restarted": False,
        "error": f"Desktop runtime binary not found at {req_llama_dir}/llama-server — keeping current Desktop :{BACKEND_PORT} state.",
    }))
    raise SystemExit(0)

if model_family == "qwen3.8-flash-next":
    for idx_s, spath in enumerate(shards, start=1):
        p_part = Path(str(spath) + ".part")
        min_bytes = 1_000_000 if idx_s == 1 else 500_000_000
        if p_part.is_file() or not spath.is_file() or spath.stat().st_size < min_bytes:
            if p_part.is_file():
                gb = p_part.stat().st_size / (1024 ** 3)
                msg = f"Desktop Qwen3.8-Flash-Next {quant} Shard {idx_s} is still downloading ({gb:.2f} GiB) — keeping current Desktop :{BACKEND_PORT} state."
                code = "DESKTOP_MODEL_DOWNLOADING"
            else:
                msg = f"Desktop Qwen3.8-Flash-Next {quant} is not downloaded yet ({spath.name}) — keeping current Desktop :{BACKEND_PORT} state. Download from unsloth/Qwen3.8-Flash-Next-GGUF or use Colab."
                code = "DESKTOP_MODEL_MISSING"
            print(json.dumps({"ok": False, "code": code, "restarted": False, "error": msg}))
            raise SystemExit(0)
else:
    if part_file.is_file() or not target_model.is_file() or target_model.stat().st_size < 1_000_000_000:
        if part_file.is_file():
            gb = part_file.stat().st_size / (1024 ** 3)
            msg = f"Desktop model {quant} Shard 1 is still downloading ({gb:.2f} GiB so far) — keeping current Desktop :{BACKEND_PORT} state. Retry once download finishes."
            code = "DESKTOP_MODEL_DOWNLOADING"
        else:
            msg = f"Desktop model {quant} Shard 1 is not present yet ({target_model}) — keeping current Desktop :{BACKEND_PORT} state."
            code = "DESKTOP_MODEL_MISSING"
        print(json.dumps({"ok": False, "code": code, "restarted": False, "error": msg}))
        raise SystemExit(0)

    if not target_shard2.is_file() or target_shard2.stat().st_size < 1_000_000_000:
        print(json.dumps({
            "ok": False,
            "code": "DESKTOP_SHARD2_MISSING",
            "restarted": False,
            "error": f"Desktop model {quant} Shard 2 (PLE) is missing ({target_shard2}) — keeping current Desktop :{BACKEND_PORT} state.",
        }))
        raise SystemExit(0)

ts = time.strftime("%Y%m%d-%H%M%S", time.gmtime())
if packed:
    # Preserve the existing backend if the optional components, family or shard
    # headers do not match. Only inspect local metadata before any service change.
    import hashlib
    selector = env_path.with_name("transformers_branch.sh")
    runtime_root = Path.home() / ".local/share/te-instance-manager"
    python = runtime_root / "releases/0.2.0a1-45f6432f98f1/venv/bin/python"
    runner = runtime_root / "accelerators/0.2.0a1-triton-91d64ade88f3/device"
    if (not selector.is_file() or hashlib.sha256(selector.read_bytes()).hexdigest() != "244d1d7e2c82deb9c91bacfbda10b7f05c30a90f1806167e7a9d9a250e09b2ab"
            or not os.access(python, os.X_OK) or (mixed and not os.access(runner, os.X_OK))):
        _invalid_engine("The selected independent runtime is missing or has changed.", "DESKTOP_RUNTIME_MISSING")
    if cur.get("QWEN4_PLE_FILE") or cur.get("QWEN4_DRAFT_MODEL"):
        _invalid_engine("Choose internal PLE and remove the separate draft model for this preset.")
    if not env_path.is_file():
        _invalid_engine("The existing backend settings are unavailable.", "DESKTOP_CONFIG_MISSING")
    try:
        check = subprocess.run([str(python), "-I", "-B", "-m", "tesolo_inference",
                                "--check", "--packed-gguf", "--device", "cpu",
                                "--model", "qwen-personal-1", "--family", model_family,
                                "--checkpoint", str(target_model), "--port", str(BACKEND_PORT),
                                "--context", str(eff_ctx), "--slots", str(slots)],
                               capture_output=True, text=True, timeout=30, env=dict(senv, CUDA_VISIBLE_DEVICES=""))
        if check.returncode or json.loads(check.stdout).get("status") != "files-present":
            _invalid_engine("The independent runtime cannot read this GGUF or context length.", "DESKTOP_RUNTIME_INCOMPATIBLE")
        if mixed:
            check = subprocess.run([str(runner), "status", "--budget-mib", str(device_budget_mib)],
                                   capture_output=True, text=True, timeout=20, env=senv)
            gpu = json.loads(check.stdout).get("selected_device") if not check.returncode else None
            if not gpu:
                _invalid_engine("The GPU or its driver is unavailable.", "DESKTOP_GPU_UNAVAILABLE")
            # The active backend may still occupy VRAM. Actual placement and a
            # numerical hardware check run inline after the old backend stops.
            if device_budget_mib > gpu["total_mib"]:
                _invalid_engine(f"The GPU has {gpu['total_mib']} MiB total. Choose a smaller placement.", "DESKTOP_GPU_BUDGET")
    except (OSError, ValueError, TypeError, KeyError, AttributeError, subprocess.SubprocessError):
        _invalid_engine("Unable to verify the selected runtime and its checkpoint.", "DESKTOP_RUNTIME_CHECK_FAILED")

backup = env_path.with_name(f"backend.env.bak-{ts}-{time.time_ns()}")
if env_path.is_file():
    shutil.copy2(env_path, backup)

def _write_env(ot_value: str) -> None:
    # Single-quote QWEN4_EXTRA_OT when non-empty so systemd EnvironmentFile= preserves backslashes literally.
    ot_fmt = f"'{ot_value}'" if ot_value else ""
    updates = {
        "QWEN4_MODEL": str(target_model),
        "QWEN4_MODEL_FAMILY": model_family,
        "QWEN4_KV_TYPE": kv_type,
        "QWEN4_ENGRAM": engram,
        "QWEN4_CTX": str(eff_ctx),
        "QWEN4_SLOTS": str(slots),
        "QWEN4_EXTRA_OT": ot_fmt,
    }
    if not packed:
        if idx_kv_type or cur.get("QWEN4_IDX_KV_TYPE"):
            updates["QWEN4_IDX_KV_TYPE"] = idx_kv_type
        if mtp_kv_type:
            updates["QWEN4_MTP_KV_TYPE"] = mtp_kv_type
        updates["QWEN4_BATCH"] = req_batch or "2048"
        updates["QWEN4_UBATCH"] = req_ubatch or "512"
        updates["QWEN4_MTP_UBATCH"] = req_mtp_ubatch or "32"
        updates["QWEN4_LLAMA_DIR"] = req_llama_dir or str(_remote_root / "runtime/b13358")
    updates["QWEN4_ENGINE"] = inference_engine
    if packed or "QWEN4_PACKED_PROFILE" in cur:
        updates["QWEN4_PACKED_PROFILE"] = str(int(packed))
    if packed:
        for key in ("QWEN4_EXTRA_OT", "QWEN4_KV_TYPE", "QWEN4_ENGRAM"):
            updates.pop(key)
    if mixed:
        updates["QWEN4_DEVICE_BUDGET_MIB"] = str(device_budget_mib)
        updates["QWEN4_CPU_EXPERTS"] = str(int(cpu_experts))
    seen: set[str] = set()
    new_lines: list[str] = []
    for ln in orig_lines:
        s = ln.strip()
        if s and not s.startswith("#") and "=" in s:
            k = s.split("=", 1)[0].strip()
            if k in updates:
                new_lines.append(f"{k}={updates[k]}")
                seen.add(k)
                continue
        new_lines.append(ln)
    for k, v in updates.items():
        if k not in seen:
            new_lines.append(f"{k}={v}")
    tmp = env_path.with_name(f".backend.env.{os.getpid()}.tmp")
    tmp.write_text("\n".join(new_lines) + "\n", encoding="utf-8")
    if env_path.is_file():
        os.chmod(tmp, env_path.stat().st_mode & 0o777)
    os.replace(tmp, env_path)

_write_env(extra_ot)

def _gpu_vram_str() -> str:
    try:
        out = subprocess.check_output(
            ["nvidia-smi", "--query-gpu=memory.used,memory.total", "--format=csv,noheader"],
            timeout=2.0, text=True, stderr=subprocess.DEVNULL,
        ).strip()
        return out
    except Exception:
        return ""

verb = "Restarting" if backend_live else "Starting"
sys.stderr.write("PROGRESS: " + json.dumps({"stage": "starting_server", "pct": 35, "message": f"{verb} Desktop :{BACKEND_PORT} with {quant} ({cache_label}, {eff_ctx:,} tokens, {slots} slots)..."}) + "\n")
sys.stderr.flush()
def _recover():
    restored = backup.is_file() and (backend_live or packed or cur.get("QWEN4_ENGINE","gguf") != "gguf")
    if restored:
        shutil.copy2(backup, env_path)
    try:
        action = "restart" if restored and backend_live else "stop"
        result = subprocess.run(["systemctl", "--user", action, BACKEND_UNIT],
                                env=senv, timeout=35, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
        return restored and result.returncode == 0
    except (OSError, subprocess.SubprocessError):
        return False

try:
    # Stop first so strictly 1 set of weights is ever resident in Desktop VRAM/RAM at a time.
    subprocess.run(
        ["systemctl", "--user", "stop", BACKEND_UNIT],
        env=senv, check=True, timeout=25, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL,
    )
    subprocess.run(
        ["systemctl", "--user", "start", BACKEND_UNIT],
        env=senv, check=True, timeout=45, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL,
    )
    subprocess.run(
        ["systemctl", "--user", "start", PROXY_UNIT],
        env=senv, check=True, timeout=25, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL,
    )
except (OSError, subprocess.SubprocessError):
    print(json.dumps({"ok": False, "code": "DESKTOP_SERVICE_FAILED", "rolled_back": _recover(),
                      "error": "The Desktop service could not switch to the selected engine."}))
    raise SystemExit(0)

def _journal_since(ts: float) -> str:
    try:
        return subprocess.run(
            ["journalctl", "--user", "-u", BACKEND_UNIT, "--since", f"@{int(ts)}", "--no-pager", "-o", "cat"],
            env=senv, capture_output=True, text=True, timeout=10,
        ).stdout or ""
    except Exception:
        return ""

def _n_restarts() -> int:
    try:
        out = subprocess.run(
            ["systemctl", "--user", "show", "-p", "NRestarts", "--value", BACKEND_UNIT],
            env=senv, capture_output=True, text=True, timeout=10,
        ).stdout.strip()
        return int(out or 0)
    except Exception:
        return 0

_OOM_MARKS = ("cudaMalloc failed: out of memory", "failed to allocate", "CUDA error: out of memory")
applied_ot = extra_ot
auto_fit_steps = 0
fail_code = ""
fail_detail = ""
t_start = time.monotonic()
attempt_wall = time.time() - 1
attempt_restarts = _n_restarts()
last_scan = 0.0
deadline = t_start + (580.0 if mixed else 240.0)
last_prog = 0.0
healthy = False
while time.monotonic() < deadline:
    if _health_ok(selected=True) and _proxy_health_ok():
        # The relay can outlive llama-server. Refresh its KV pool and slot
        # count immediately, including when only parallelism changed.
        try:
            with urllib.request.urlopen(f"http://127.0.0.1:{DESKTOP_PORT}/v1/admin/refresh-adapters",
                                        data=b"{}", timeout=5) as response:
                response.read()
        except OSError:
            pass  # The proxy also refreshes on demand.
        healthy = True
        break
    if time.monotonic() - last_scan >= 2.0:
        last_scan = time.monotonic()
        jtxt = _journal_since(attempt_wall)
        if packed:
            for line in reversed(jtxt.splitlines()):
                try:
                    record = json.loads(line)
                except ValueError:
                    continue
                if isinstance(record, dict) and (record.get("serving") is False or record.get("state") == "startup_failed"):
                    fail_code = "DESKTOP_INDEPENDENT_STARTUP"
                    fail_detail = str(record.get("error") or "Independent inference failed during startup")[:240]
                    break
            if fail_code:
                break
        if not packed and any(mk in jtxt for mk in _OOM_MARKS):
            cur_set = _ot_layers(applied_ot)
            if cur_set is None or len(cur_set) >= TOTAL_LAYERS:
                fail_code = "DESKTOP_VRAM_OOM"
                fail_detail = (
                    f"{quant} with {eff_ctx:,} tokens and {slots} slots exceeds the 16 GB local GPU"
                    + (" even with every expert layer on CPU" if cur_set is not None else " with the custom -ot pattern")
                    + "; choose a smaller context or quant."
                )
                break
            add = [i for i in range(TOTAL_LAYERS - 1, -1, -1) if i not in cur_set][:2]
            new_set = set(cur_set) | set(add)
            applied_ot = _ot_from_layers(new_set)
            auto_fit_steps += 1
            sys.stderr.write("PROGRESS: " + json.dumps({"stage": "starting_server", "pct": min(90, 40 + 6 * auto_fit_steps), "message": f"{quant} ran out of GPU memory with {len(cur_set)} expert layers on CPU; retrying with {len(new_set)}..."}) + "\n")
            sys.stderr.flush()
            subprocess.run(["systemctl", "--user", "stop", BACKEND_UNIT], env=senv, timeout=25, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
            _write_env(applied_ot)
            attempt_wall = time.time() - 1
            subprocess.run(["systemctl", "--user", "reset-failed", BACKEND_UNIT], env=senv, timeout=15, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
            subprocess.run(["systemctl", "--user", "start", BACKEND_UNIT], env=senv, timeout=45, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
            attempt_restarts = _n_restarts()
            deadline = max(deadline, time.monotonic() + 90.0)
            continue
        if _n_restarts() - attempt_restarts >= 3:
            err_lines = [ln.strip() for ln in jtxt.splitlines() if " E " in ln or "error" in ln.lower()]
            fail_code = "DESKTOP_BACKEND_CRASHLOOP"
            fail_detail = ("The selected engine keeps exiting during load" if packed or not err_lines else err_lines[-1][:240])
            break
    now = time.monotonic()
    if now - last_prog >= 3.0:
        elapsed = int(now - t_start)
        vram = _gpu_vram_str()
        pct = min(94, 40 + int(elapsed * 0.45))
        vinfo = f" · VRAM {vram}" if vram else ""
        sys.stderr.write("PROGRESS: " + json.dumps({"stage": "starting_server", "pct": pct, "message": f"Loading {quant} on Desktop using {inference_engine} ({elapsed}s{vinfo})..."}) + "\n")
        sys.stderr.flush()
        last_prog = now
    time.sleep(0.8)

if not healthy:
    print(json.dumps({
        "ok": False,
        "code": fail_code or "DESKTOP_RESTART_FAILED",
        "rolled_back": _recover(),
        "auto_fit_steps": auto_fit_steps,
        "error": (
            f"Desktop could not load {quant}: {fail_detail}" if fail_detail
            else f"Desktop :{BACKEND_PORT} did not become healthy on {quant}; cleaned up backend state."
        ),
    }))
    raise SystemExit(0)

print(json.dumps({
    "ok": True,
    "restarted": True,
    **engine_options,
    "was_stopped": not backend_live,
    "backup": str(backup),
    "quant": quant,
    "kv_type": kv_type,
    "ctx": eff_ctx,
    "engram": engram,
    "slots": slots,
    "extra_ot": applied_ot,
    "requested_extra_ot": extra_ot,
    "auto_fit_steps": auto_fit_steps,
    "message": (
        f"Desktop :{BACKEND_PORT} loaded {quant} ({cache_label}, {eff_ctx:,} tokens, {slots} slots)."
        + (f" Needed {len(_ot_layers(applied_ot) or ())} expert layers on CPU to fit (asked for {len(_req_set or ())})." if auto_fit_steps else "")
    ),
}))
"""

_DESKTOP_STOP_REMOTE_PY = r"""
import base64, json, os, socket, subprocess, time, urllib.request
from pathlib import Path

_cfg = {}
try:
    _raw_cfg = globals().get("_STOP_CFG_B64") or ""
    if _raw_cfg:
        _cfg = json.loads(base64.b64decode(_raw_cfg).decode("utf-8"))
except Exception:
    _cfg = {}
respect_leases = bool(_cfg.get("respect_leases", False))
exclude_owner = str(_cfg.get("exclude_owner") or "").strip()
DESKTOP_PORT = int(_cfg.get("port") or os.environ.get("TEGPU_LOCAL_PORT") or 19100)
BACKEND_PORT = int(_cfg.get("backend_port") or os.environ.get("TEGPU_LOCAL_BACKEND_PORT") or (DESKTOP_PORT - 1))
BACKEND_UNIT = str(_cfg.get("backend_unit") or "te-local-backend.service")
PROXY_UNIT = str(_cfg.get("proxy_unit") or "te-local-proxy.service")

senv = os.environ.copy()
if hasattr(os, "getuid"):
    senv.setdefault("XDG_RUNTIME_DIR", f"/run/user/{os.getuid()}")
    senv.setdefault("DBUS_SESSION_BUS_ADDRESS", f"unix:path=/run/user/{os.getuid()}/bus")

def _tcp_open(port: int, timeout: float = 1.0) -> bool:
    try:
        with socket.create_connection(("127.0.0.1", port), timeout=timeout):
            return True
    except OSError:
        return False

def _health_ok(port: int) -> bool:
    try:
        with urllib.request.urlopen(f"http://127.0.0.1:{port}/health", timeout=1.5) as r:
            return r.status == 200
    except Exception:
        return False

was_running = _health_ok(BACKEND_PORT) or _health_ok(DESKTOP_PORT) or _tcp_open(DESKTOP_PORT) or _tcp_open(BACKEND_PORT)
if respect_leases and was_running:
    _reg = None
    try:
        with urllib.request.urlopen(f"http://127.0.0.1:{DESKTOP_PORT}/internal/leases", timeout=2.5) as _lr:
            _parsed = json.loads(_lr.read().decode("utf-8", "replace"))
            if isinstance(_parsed, dict):
                _reg = _parsed
    except Exception:
        _reg = None
    if _reg is None:
        print(json.dumps({
            "ok": True,
            "stopped": False,
            "kept_shared": True,
            "was_running": True,
            "registry_unavailable": True,
            "message": "Desktop kept running because /internal/leases was unreadable while Desktop is alive.",
        }))
        raise SystemExit(0)
    _foreign = [
        x for x in (_reg.get("leases") or [])
        if isinstance(x, dict) and (not exclude_owner or str(x.get("owner") or "") != exclude_owner)
    ]
    _sch = _reg.get("scheduler") if isinstance(_reg.get("scheduler"), dict) else {}
    _sch_busy = 0
    for _k in ("active_count", "queued_interactive", "queued_bulk"):
        try:
            _sch_busy += max(0, int(_sch.get(_k) or 0))
        except (TypeError, ValueError):
            pass
    _recent_sessions = []
    for _s in (_reg.get("sessions") or []):
        if not isinstance(_s, dict):
            continue
        try:
            _idle = float(_s.get("idle_s"))
        except (TypeError, ValueError):
            _idle = None
        if _s.get("busy") or _s.get("active") or _s.get("in_flight") or (_idle is not None and _idle < 180.0):
            _recent_sessions.append(_s)
    if _foreign or _sch_busy > 0 or _recent_sessions:
        print(json.dumps({
            "ok": True,
            "stopped": False,
            "kept_shared": True,
            "was_running": True,
            "held_by": sorted({str(x.get("owner") or "") for x in _foreign if x.get("owner")}),
            "foreign_lease_count": len(_foreign),
            "scheduler_busy": _sch_busy,
            "active_session_count": len(_recent_sessions),
            "message": "Desktop kept running for active leads/leases or recent inference activity.",
        }))
        raise SystemExit(0)

subprocess.run(
    ["systemctl", "--user", "stop", PROXY_UNIT, BACKEND_UNIT],
    env=senv, timeout=30, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL,
)
for _ in range(25):
    if not _health_ok(BACKEND_PORT) and not _health_ok(DESKTOP_PORT):
        break
    time.sleep(0.2)

if _health_ok(BACKEND_PORT):
    subprocess.run(["pkill", "-f", f"(llama-server|te-local-server).*--port {BACKEND_PORT}"], timeout=5, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
    time.sleep(0.4)

# Keep the active model's clean file pages in reclaimable Linux page cache (MemAvailable) so warm re-open
# wakes in ~3s instead of 76s SATA reads, while evicting all OTHER inactive .gguf quantizations (strictly 1 weight set).
keep_inodes = set()
_stop_root = Path(str(_cfg.get("remote_root") or (Path.home() / ".local/share/te-instance-manager/local-server")))
benv = _stop_root / "service/backend.env"
if benv.is_file():
    for ln in benv.read_text(encoding="utf-8", errors="ignore").splitlines():
        if ln.startswith(("QWEN4_MODEL=", "QWEN4_PLE_FILE=")):
            val = ln.split("=", 1)[1].strip().strip("'\"")
            for cand in (val, val.replace("-00001-of-", "-00002-of-"), val.replace("-00001-of-00003.gguf", "-00003-of-00003.gguf")):
                if cand and os.path.isfile(cand):
                    try:
                        st_c = os.stat(cand)
                        keep_inodes.add((st_c.st_dev, st_c.st_ino))
                    except OSError:
                        pass
mdir = _stop_root / "models"
evicted = 0
if mdir.is_dir():
    for g in mdir.rglob("*.gguf"):
        try:
            st_g = g.stat()
            if (st_g.st_dev, st_g.st_ino) in keep_inodes:
                continue
            fd = os.open(str(g), os.O_RDONLY)
            try:
                os.posix_fadvise(fd, 0, 0, os.POSIX_FADV_DONTNEED)
                evicted += 1
            finally:
                os.close(fd)
        except OSError:
            pass

backend_down = not _health_ok(BACKEND_PORT)
proxy_down = not _health_ok(DESKTOP_PORT)
def _inactive(unit):
    p = subprocess.run(["systemctl","--user","show",unit,"-p","ActiveState","--value"],
                       env=senv, timeout=5, capture_output=True, text=True)
    return p.returncode == 0 and p.stdout.strip() in ("inactive","failed")
backend_down = backend_down and _inactive(BACKEND_UNIT)
proxy_down = proxy_down and _inactive(PROXY_UNIT)
print(json.dumps({
    "ok": backend_down and proxy_down,
    "stopped": backend_down and proxy_down,
    "was_running": was_running,
    "backend_stopped": backend_down,
    "proxy_stopped": proxy_down,
    "evicted_gguf_files": evicted,
    "message": "Desktop stopped and model weights unloaded." if backend_down and proxy_down else "Desktop stop unconfirmed.",
}))
"""


def desktop_relay_model() -> str | None:
    """The only model the Desktop's relay is set to, "" when it takes any, None when that could not be read."""
    if is_simulate_mode() or _use_native_local_runner():
        return ""
    script = _DESKTOP_RELAY_PY + f"\nprint('relay:' + _relay_model({json.dumps(DESKTOP_PROXY_UNIT)}))\n"
    remote = f"python3 -c 'import base64; exec(base64.b64decode(\"{base64.b64encode(script.encode()).decode()}\").decode())'"
    try:
        said = subprocess.run(_desktop_ssh_base() + [remote], stdin=subprocess.DEVNULL, capture_output=True, text=True, timeout=25).stdout
    except (OSError, subprocess.SubprocessError):
        return None
    return next((line[6:].strip() for line in said.splitlines() if line.startswith("relay:")), None)


def apply_desktop_backend_preset(
    params: dict,
    *,
    strict_kv: bool = True,
    on_progress=None,
    on_proc=None,
    cancel_event: threading.Event | None = None,
) -> dict:
    """Atomically switch local GPU `backend.env` (`QWEN4_MODEL`/`QWEN4_KV_TYPE`/`QWEN4_EXTRA_OT`)
    if differing from current loaded Desktop model, verifying target GGUF exists first and preserving
    all Wave 3 custom CUDA flags + R3 backup. When no SSH overlay is configured, launches or attaches
    to the native local GPU runner (`tegpu_local_runner.py`). 100% no-op in simulate mode (#444)."""
    mf = normalize_model_family(params.get("model_family"))
    if _use_native_local_runner() and not is_simulate_mode():
        lr = _local_runner_module()
        req_port = int(params["local_port"]) if params.get("local_port") else None
        if req_port is None and DESKTOP_PORT != lr.default_local_port():
            req_port = int(DESKTOP_PORT)
        res = lr.start_local_server(
            engine=str(params.get("local_engine") or "auto"),
            model=params.get("local_model") or params.get("model_path"),
            port=req_port,
            ctx=int(params["local_ctx"]) if params.get("local_ctx") else None,
            slots=int(params["local_slots"]) if params.get("local_slots") else None,
            kv_type=params.get("local_kv_type"),
            on_progress=on_progress,
            cancel_event=cancel_event,
        )
        if not res.get("ok"):
            return res
        preset_obj = res.get("preset") if isinstance(res.get("preset"), dict) else {}
        gpu_obj = res.get("gpu") if isinstance(res.get("gpu"), dict) else None
        return {
            "ok": True,
            "native_local": True,
            "restarted": not bool(res.get("reused")),
            "reused_allocation": bool(res.get("reused")),
            "engine": str(res.get("engine") or "local"),
            "port": int(res.get("port") or DESKTOP_PORT),
            "endpoint_url": str(res.get("endpoint_url") or f"http://127.0.0.1:{DESKTOP_PORT}/v1"),
            "model_family": mf,
            "model": str(res.get("served_model") or res.get("model") or model_id_for_family(mf)),
            "served_model": str(res.get("served_model") or res.get("model") or ""),
            "quant": str(preset_obj.get("quant") or params.get("quant") or "Q4_K_M"),
            "kv_type": str(res.get("kv_type") or preset_obj.get("kv_type") or "f16"),
            "ctx": int(res.get("ctx") or preset_obj.get("ctx") or 32768),
            "slots": int(res.get("slots") or preset_obj.get("slots") or 2),
            "engram": "none",
            "extra_ot": "",
            "gpu": gpu_obj,
            "gpu_live": lr.describe_gpu(gpu_obj) if gpu_obj else LOCAL_GPU_COMPACT,
            "preset": preset_obj,
            "message": str(res.get("message") or f"Local GPU server ready at {res.get('endpoint_url')}"),
        }
    inference_engine = str(params.get("inference_engine") or "gguf").strip()
    if mf == PRIVATE_MODEL_DISABLED:
        return {"ok": False, "code": "DESKTOP_MODEL_KEPT", "restarted": False,
                "error": f"{MODEL_FAMILIES[PRIVATE_MODEL_DISABLED]['short']} is set up on the Desktop itself. "
                         "Nothing was changed. To use it, attach to the Desktop."}
    packed = inference_engine in ("transformers-packed", "transformers-mixed")
    mixed = inference_engine == "transformers-mixed"
    device_budget_mib = params.get("device_budget_mib", 2048) if mixed else 2048
    cpu_experts = params.get("cpu_experts", False) if mixed else False
    if isinstance(device_budget_mib, str) and device_budget_mib.strip().isdecimal():
        device_budget_mib = int(device_budget_mib.strip())
    if inference_engine != "gguf" and not packed:
        return {"ok": False, "code": "INVALID_INFERENCE_ENGINE", "error": "Unknown Desktop inference engine."}
    if packed and mf not in QWEN4_FAMILIES:
        return {"ok": False, "code": "INVALID_INFERENCE_ENGINE", "error": "This engine supports Qwen4-35B only."}
    if type(device_budget_mib) is not int or device_budget_mib <= 0:
        return {"ok": False, "code": "INVALID_INFERENCE_ENGINE", "error": "Enter a positive GPU placement budget in MiB."}
    if type(cpu_experts) is not bool:
        return {"ok": False, "code": "INVALID_INFERENCE_ENGINE", "error": "Choose whether to keep routed experts on CPU."}
    engine_options = {"inference_engine": inference_engine}
    if mixed:
        engine_options.update(device_budget_mib=device_budget_mib, cpu_experts=cpu_experts)
    q_tbl = quants_for_family(mf)
    quant = str(params.get("quant") or ("UD-IQ1_S" if mf == FLASH_NEXT_MODEL_FAMILY else "UD-IQ2_XS")).strip()
    raw_kv = str(params.get("kv_type") or "q8_0").strip()
    kv_type = stock_llama_kv_type(raw_kv) if inference_engine == "gguf" else raw_kv
    ctx = int(params.get("ctx") or (32768 if mf == FLASH_NEXT_MODEL_FAMILY else 65536))
    slots = max(1, int(params.get("slots") or 1))
    engram = "gpu" if params.get("engram") == "gpu" and mf != FLASH_NEXT_MODEL_FAMILY else "cpu"
    extra_ot = str(params.get("extra_ot") or "").strip()
    if quant not in q_tbl:
        return {"ok": False, "code": "INVALID_QUANT", "error": f"Unknown Desktop quant for {mf}: {quant!r}"}
    if kv_type not in KV_KIB_PER_TOK:
        return {"ok": False, "code": "INVALID_KV_TYPE", "error": f"Unknown KV type: {kv_type!r}"}
    if not _DESKTOP_EXTRA_OT_RE.fullmatch(extra_ot):
        return {"ok": False, "code": "INVALID_EXTRA_OT", "error": f"Invalid QWEN4_EXTRA_OT pattern: {extra_ot!r}"}
    if is_simulate_mode():
        return {
            "ok": True,
            "simulated": True,
            **engine_options,
            "restarted": False,
            "model_family": mf,
            "model": model_id_for_family(mf),
            "quant": quant,
            "kv_type": kv_type,
            "ctx": ctx if packed else _effective_pool("desktop", mf, quant, kv_type, extra_ot, ctx),
            "engram": engram,
            "slots": slots,
            "extra_ot": extra_ot,
            "message": f"[SIM] Desktop backend switch to {model_id_for_family(mf)} {quant} ({kv_type}) simulated.",
        }
    if on_progress:
        try:
            on_progress("starting_server", 25, f"Checking Desktop {quant} GGUF & updating backend.env...", {"stage": "starting_server", "pct": 25})
        except TypeError:
            on_progress("starting_server", 25, f"Checking Desktop {quant} GGUF...")
    shard_count = int(q_tbl[quant].get("shards", 2))
    payload_dict = {
        **engine_options,
        "model_family": mf,
        "quant": quant,
        "kv_type": kv_type,
        "ctx": ctx,
        "slots": slots,
        "extra_ot": extra_ot,
        "shard_count": shard_count,
        "engram": engram,
        "strict_kv": bool(strict_kv),
        "reload": bool(params.get("apply_desktop_backend")),
        "person_chose_model": params.get("person_chose_model") is True,
        **_desktop_remote_defaults(),
    }
    for _opt in (
        "idx_kv_type", "mtp_kv_type", "batch", "ubatch", "mtp_ubatch", "llama_dir",
    ):
        if params.get(_opt) is not None:
            payload_dict[_opt] = params[_opt]
    payload = json.dumps(payload_dict)
    _b64_script = base64.b64encode(_DESKTOP_SWITCH_REMOTE_PY.encode("utf-8")).decode("ascii")
    _remote_cmd = f"python3 -c 'import base64; exec(base64.b64decode(\"{_b64_script}\").decode(\"utf-8\"))'"
    cmd = _desktop_ssh_base(close_stdin=False) + [_remote_cmd]
    return _run_manager_cmd(
        cmd,
        label="Desktop backend switch",
        stdin_text=payload,
        timeout=735 if mixed else (345 if packed else 270),
        on_progress=on_progress,
        on_proc=on_proc,
        cancel_event=cancel_event,
    )


def _systemctl_env() -> dict[str, str]:
    env = os.environ.copy()
    env["HOME"] = str(HOME)
    if hasattr(os, "getuid"):
        env.setdefault("XDG_RUNTIME_DIR", f"/run/user/{os.getuid()}")
    if hasattr(os, "getuid"):
        env.setdefault("DBUS_SESSION_BUS_ADDRESS", f"unix:path=/run/user/{os.getuid()}/bus")
    return env


def _http_ok(url: str, timeout: float = 2.0) -> bool:
    try:
        with urllib.request.urlopen(url, timeout=timeout) as r:
            return r.status == 200
    except Exception:
        return False


_DESKTOP_WAKE_REMOTE_PY = r"""
import json, os, subprocess, sys, time, urllib.request
from pathlib import Path

# Waits until the Desktop's model server answers. A stopped service is started with the settings it already has.
# This script writes no file, and it never stops, restarts or reconfigures anything.
req = json.loads(sys.stdin.read() or "{}")
limit = float(req.get("wait_s") or 300)
grace = float(req.get("grace_s") or 12)
pause = float(req.get("poll_s") or 2)
root = Path(str(req.get("remote_root") or (Path.home() / ".local/share/te-instance-manager/local-server")))
DESKTOP_PORT = int(req.get("port") or os.environ.get("TEGPU_LOCAL_PORT") or 19100)
BACKEND_PORT = int(req.get("backend_port") or os.environ.get("TEGPU_LOCAL_BACKEND_PORT") or (DESKTOP_PORT - 1))
BACKEND = str(req.get("backend_unit") or "te-local-backend.service")
PROXY = str(req.get("proxy_unit") or "te-local-proxy.service")
env = dict(os.environ)
env.setdefault("XDG_RUNTIME_DIR", f"/run/user/{os.getuid()}")
env.setdefault("DBUS_SESSION_BUS_ADDRESS", f"unix:path=/run/user/{os.getuid()}/bus")
began = time.monotonic()

present = {}
try:
    for line in (root / "service/backend.env").read_text(encoding="utf-8").splitlines():
        name, sep, value = line.strip().partition("=")
        if sep and name in ("QWEN4_MODEL_FAMILY", "QWEN4_ENGINE", "LOCAL_MODEL_ID"):
            present[name] = value.strip().strip("'\"")
except OSError:
    pass
family = present.get("QWEN4_MODEL_FAMILY", "").lower()
names = {"__disabled_private_g2__": "Custom-Model", "qwen4-35b": "Qwen4", "__disabled_private_q__": "Qwen4 quantized",
         "qwen4-35b-base": "Qwen4 Base", "qwen3.8-flash-next": "Qwen3.8 Flash-Next"}
model = names.get(family, family or "The model")
started = False

def finish(ok, code="", error=""):
    out = {"ok": ok, "started": started, "model_family": family, "inference_engine": present.get("QWEN4_ENGINE", ""),
           "seconds": round(time.monotonic() - began, 1), "restarted": False}
    if not ok:
        out.update(code=code, error=error)
    print(json.dumps(out), flush=True)
    raise SystemExit(0)

def progress(message, pct):
    print("PROGRESS: " + json.dumps({"stage": "starting_server", "pct": pct, "message": message}), file=sys.stderr, flush=True)

def answers(port, patience):
    try:
        with urllib.request.urlopen(f"http://127.0.0.1:{port}/health", timeout=patience) as r:
            if r.status != 200:
                return False
            try:
                body = json.loads(r.read(262144))
            except ValueError:
                return True
            if not isinstance(body, dict):
                return True
            return body.get("ok") is not False and str(body.get("status") or "").lower() not in ("loading", "starting")
    except Exception:
        return False

def state(unit):
    try:
        got = subprocess.run(["systemctl", "--user", "is-active", unit], env=env, timeout=15, text=True,
                             stdin=subprocess.DEVNULL, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL).stdout.strip()
        return got.splitlines()[0].strip() if got else "unknown"
    except (OSError, subprocess.SubprocessError):
        return "unknown"

def start(*units):
    try:
        return subprocess.run(["systemctl", "--user", "start", "--no-block", *units], env=env, timeout=30,
                              stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL).returncode == 0
    except (OSError, subprocess.SubprocessError):
        return False

down_since = None
started_at = None
proxy_asked = False
while True:
    if answers(DESKTOP_PORT, 10) and answers(BACKEND_PORT, 10):
        finish(True)
    spent = time.monotonic() - began
    if spent > limit:
        finish(False, "DESKTOP_NOT_READY", f"{model} on the Desktop did not answer within {int(limit // 60) or 1} minutes. Nothing was changed.")
    now = state(BACKEND)
    if now in ("inactive", "failed"):
        down_since = down_since or time.monotonic()
        down = time.monotonic() - down_since
        if started_at is None:
            # Seen twice in a row, so a restart that is just happening is left to finish by itself.
            if down >= min(3.0, grace):
                if not start(BACKEND, PROXY):
                    finish(False, "DESKTOP_START_FAILED", "The Desktop's model server is stopped and could not be started. Its settings were not changed.")
                started, started_at, down_since, proxy_asked = True, time.monotonic(), None, True
        elif time.monotonic() - started_at > grace and down > grace:
            finish(False, "DESKTOP_START_FAILED", f"{model} on the Desktop stopped again while it was starting. Its settings were not changed.")
    else:
        down_since = None
        if not proxy_asked and state(PROXY) in ("inactive", "failed"):
            proxy_asked = True
            start(PROXY)
    progress(f"{model} is loading ({int(spent)} s)…", min(90, 20 + int(70 * spent / max(limit, 1))))
    time.sleep(pause)
"""

DESKTOP_LOAD_WAIT_S = 300


def wait_for_desktop_server(*, on_progress=None, on_proc=None, cancel_event: threading.Event | None = None) -> dict:
    """Wait for the Desktop's model server; start its service when it is stopped, with the settings it has."""
    if _use_native_local_runner() and not is_simulate_mode():
        lr = _local_runner_module()
        req_port = int(DESKTOP_PORT) if DESKTOP_PORT != lr.default_local_port() else None
        res = lr.start_local_server(port=req_port, on_progress=on_progress, cancel_event=cancel_event)
        if not res.get("ok"):
            return res
        return {
            "ok": True,
            "native_local": True,
            "started": not bool(res.get("reused")),
            "restarted": False,
            "port": int(res.get("port") or DESKTOP_PORT),
            "endpoint_url": res.get("endpoint_url"),
            "model": res.get("served_model") or res.get("model"),
            "model_family": "local",
            "engine": res.get("engine"),
            "gpu": res.get("gpu"),
        }
    script = base64.b64encode(_DESKTOP_WAKE_REMOTE_PY.encode("utf-8")).decode("ascii")
    result = _run_manager_cmd(
        _desktop_ssh_base(close_stdin=False) + [f"python3 -c 'import base64; exec(base64.b64decode(\"{script}\").decode(\"utf-8\"))'"],
        label="Desktop wait",
        stdin_text=json.dumps({**_desktop_remote_defaults(), "wait_s": DESKTOP_LOAD_WAIT_S}),
        timeout=DESKTOP_LOAD_WAIT_S + 45,
        on_progress=on_progress,
        on_proc=on_proc,
        cancel_event=cancel_event,
    )
    if result.get("ok") or result.get("cancelled") or str(result.get("code") or "").startswith("DESKTOP_"):
        return result
    return {"ok": False, "code": "DESKTOP_UNREACHABLE", "detail": str(result.get("error") or "")[:400],
            "error": "The Desktop cannot be reached right now. Nothing was changed."}


def _desktop_json(route: str, timeout: float) -> dict | None:
    try:
        with urllib.request.urlopen(f"http://127.0.0.1:{DESKTOP_PORT}{route}", timeout=timeout) as r:
            data = json.loads(r.read(1024 * 1024).decode("utf-8", "replace")) if r.status == 200 else None
        return data if isinstance(data, dict) else None
    except Exception:
        return None


def desktop_server_model(health: dict | None, *, patience: float = 6.0) -> dict:
    """The model the Desktop's server runs, in its own words: family, id and name. Empty when it does not say."""
    if not isinstance(health, dict) or health.get("ok") is False:
        return {}
    text = lambda v: " ".join("".join(c if c.isprintable() else " " for c in v).split()) if isinstance(v, str) else ""
    model, family = text(health.get("canonical_model")), text(health.get("model_family")).lower()
    known = next((MODEL_FAMILIES[f] for f in MODEL_FAMILIES if f == family), None)
    label = known["short"] if known and known["model_id"] == model else ""
    if not (model and label):
        rows = (_desktop_json("/v1/models", patience if model else 20.0) or {}).get("data")
        rows = [r for r in rows if isinstance(r, dict) and text(r.get("id"))] if isinstance(rows, list) else []
        row = next((r for r in rows if r["id"] == model), None if model else (rows[0] if rows else None)) or {}
        model = model or text(row.get("id"))
        family = family or text(row.get("model_family")).lower()
        label = text(row.get("display_name")) or label
    return {"model": model, "model_family": family, "model_label": label or model} if model else {}


def desktop_server_says(timeout: float = 12.0) -> dict | None:
    """What the Desktop's server serves right now: model, slots and context. None while it does not answer."""
    if _use_native_local_runner():
        return _native_local_said(timeout=min(timeout, 4.0))
    health = _desktop_json("/health", timeout)
    if health is None or health.get("ok") is False:
        return None
    setup = desktop_served_setup(health) or desktop_served_setup(fetch_desktop_registry(timeout=6.0))
    return {**desktop_server_model(health), **setup}


def _served_desktop_config(said: dict, *saved) -> dict:
    """The Desktop's setup as its server describes it. A saved setup only fills in what the server does not say,
    and only when it was made for the same model."""
    family = said["model_family"]
    same = next((r for r in saved if isinstance(r, dict) and r.get("quant")
                 and str(r.get("model_family") or "").strip().lower() == family), None)
    if same is None and family in MODEL_FAMILY_ORDER:
        same = preset_to_locked_config(resolve_preset(default_preset_id_for("desktop", family, instance_slots=int(said.get("instance_slots") or 1)))
                                       or resolve_preset(default_preset_id_for("desktop", family))
                                       or PRESET_BY_ID[TARGET_BY_ID["desktop"]["default_preset"]])
    slots = int(said.get("slots") or (same or {}).get("slots") or 1)
    ctx = int(said.get("ctx") or (same or {}).get("ctx") or 0)
    windows = int(said.get("instance_slots") or (same or {}).get("instance_slots") or 1)
    per_window = int(said.get("per_instance_ctx") or (same or {}).get("per_instance_ctx") or (ctx // max(1, windows)))
    stock = family == PRIVATE_MODEL_DISABLED
    # How many workers a window may start is the person's setting, not a fact about the model: it stays.
    habits = next((r for r in saved if isinstance(r, dict) and type(r.get("subagents")) is int), {})
    workers = habits.get("subagents", max(1, min(4, slots - 1)))
    out = {
        "preset_id": (("desktop-stock-1m-8slot" if windows == 8 else f"desktop-stock-i{windows}") if stock else "desktop-as-served"),
        "target": "desktop", "inference_engine": "gguf", "ple_quant": "", "extra_ot": "",
        "quant": "as served", "engram": "none", "kv_type": "as served",
        "output_limit": 16384 if per_window >= 65536 else 8192, "idle_timeout": 0, "subagents": workers,
        "subagents_per_instance": workers, "spawn_depth": habits.get("spawn_depth", 1 if workers else 0),
        "depth": str(habits.get("depth") or "1"), "child_comp": int(habits.get("child_comp") or 0), "mmap_ple": False, "use_mtp": True,
        "parent_comp": int(per_window * 0.82),
        **({"preset_id": same["id"]} if same and same.get("id") else {}),
        **{k: v for k, v in (same or {}).items() if v is not None},
    }
    out.update(target="desktop", model_family=family, model=said["model"], slots=slots, backend_slots=slots, ctx=ctx,
               per_instance_ctx=per_window, instance_slots=windows, custom_modified=False)
    return out


def desktop_served_setup(registry: dict | None) -> dict:
    """The setup the Desktop GPU is serving, from its own scheduler reading (empty without one).

    Concurrent slots are its interactive slots; the context pool is its shared KV budget; each window gets the
    context length, so the window count is the pool divided by that, never more than the slots. These are the
    same numbers the Desktop's own manager reports."""
    sch = registry.get("scheduler") if isinstance(registry, dict) else None
    if not isinstance(sch, dict):
        return {}
    try:
        slots = int(sch.get("max_interactive_slots") or 0)
        pool = int(sch.get("unified_kv_budget") or 0)
        per_window = int(sch.get("context_length") or 0)
    except (TypeError, ValueError):
        return {}
    if slots <= 0:
        return {}
    out = {"slots": slots}
    if pool > 0 and per_window > 0:
        out["instance_slots"] = max(1, min(slots, pool // per_window)) if pool > per_window else slots
        out["ctx"] = pool
        out["per_instance_ctx"] = min(pool, per_window)
    else:
        out["instance_slots"] = slots
    return out


_DESKTOP_HEALTH: dict = {}


def _desktop_health(url: str, timeout: float) -> bool:
    """_http_ok, and what the server said about itself is kept for the status row."""
    _DESKTOP_HEALTH.pop("answer", None)
    try:
        with urllib.request.urlopen(url, timeout=timeout) as r:
            ok = r.status == 200
            try:
                body = json.loads(r.read(1024 * 1024).decode("utf-8", "replace"))
            except (ValueError, OSError):
                body = None
        if ok and isinstance(body, dict):
            _DESKTOP_HEALTH["answer"] = body
        return ok
    except Exception:
        return False


def desktop_health_ok(first_timeout: float = 1.5, slow_timeout: float = 6.0) -> bool:
    """Whether the Desktop GPU answers /health. A busy server can answer late: when the short check misses but
    its port takes connections, ask once more with a longer wait instead of calling it off."""
    if _use_native_local_runner():
        if is_simulate_mode():
            return False
        return _native_local_said(timeout=first_timeout) is not None
    url = f"http://127.0.0.1:{DESKTOP_PORT}/health"
    if _desktop_health(url, first_timeout):
        return True
    import socket as _socket
    try:
        with _socket.create_connection(("127.0.0.1", int(DESKTOP_PORT)), timeout=1.0):
            pass
    except OSError:
        return False
    return _desktop_health(url, slow_timeout)


def _desktop_lease_owner() -> str:
    try:
        import socket as _socket
        return "tesolo@" + (_socket.gethostname().split(".")[0] or "local")
    except Exception:
        return "tesolo@local"


def fetch_desktop_registry(timeout: float = 1.5) -> dict | None:
    """The Desktop GPU's lease registry together with its scheduler reading (None when it cannot be read)."""
    if is_simulate_mode():
        return {"leases": []}
    try:
        with urllib.request.urlopen(f"http://127.0.0.1:{DESKTOP_PORT}/internal/leases", timeout=timeout) as r:
            data = json.loads(r.read().decode("utf-8", "replace"))
        return data if isinstance(data, dict) else None
    except Exception:
        return None


def fetch_desktop_leases(timeout: float = 1.5) -> list[dict] | None:
    """Every system's leases on the Desktop GPU (None when the registry cannot be read)."""
    data = fetch_desktop_registry(timeout)
    rows = data.get("leases") if isinstance(data, dict) else None
    return [x for x in rows if isinstance(x, dict)] if isinstance(rows, list) else None


def desktop_slot_use(registry: dict | None) -> dict:
    """Requests the Desktop GPU is running and holding in line right now, from its scheduler.

    Empty when the scheduler gives no reading, so a screen never shows a count nobody measured."""
    sch = registry.get("scheduler") if isinstance(registry, dict) else None
    if not isinstance(sch, dict):
        return {}
    try:
        total = int(sch.get("max_interactive_slots") or 0)
        busy = int(sch.get("active_count") or 0)
        waiting = int(sch.get("queued_interactive") or 0) + int(sch.get("queued_bulk") or 0)
    except (TypeError, ValueError):
        return {}
    if total <= 0:
        return {}
    return {"busy_slots": max(0, min(busy, total)), "max_slots": total, "queued_requests": max(0, waiting)}


def _desktop_port_open(timeout: float = 1.0) -> bool:
    import socket as _socket
    try:
        with _socket.create_connection(("127.0.0.1", int(DESKTOP_PORT)), timeout=timeout):
            return True
    except OSError:
        return False


def _registry_live_work(registry: dict | None, own_owner: str, session_grace_s: float = 180.0) -> dict:
    """Inspect Desktop /internal/leases snapshot for foreign leases, live scheduler work, or recent sessions."""
    if not isinstance(registry, dict):
        return {
            "readable": False,
            "busy": False,
            "foreign_leases": [],
            "held_by": [],
            "scheduler_busy": 0,
            "active_sessions": 0,
        }
    foreign = [
        x for x in (registry.get("leases") or [])
        if isinstance(x, dict) and str(x.get("owner") or "") != own_owner
    ]
    sch = registry.get("scheduler") if isinstance(registry.get("scheduler"), dict) else {}
    sch_busy = 0
    for k in ("active_count", "queued_interactive", "queued_bulk"):
        try:
            sch_busy += max(0, int(sch.get(k) or 0))
        except (TypeError, ValueError):
            pass
    active_sessions = 0
    for s in (registry.get("sessions") or []):
        if not isinstance(s, dict):
            continue
        try:
            idle_s = float(s.get("idle_s"))
        except (TypeError, ValueError):
            idle_s = None
        if s.get("busy") or s.get("active") or s.get("in_flight") or (idle_s is not None and idle_s < session_grace_s):
            active_sessions += 1
    held_by = sorted({str(x.get("owner") or "") for x in foreign if x.get("owner")})
    return {
        "readable": True,
        "busy": bool(foreign or sch_busy > 0 or active_sessions > 0),
        "foreign_leases": foreign,
        "held_by": held_by,
        "scheduler_busy": sch_busy,
        "active_sessions": active_sessions,
    }


def foreign_desktop_leases(timeout: float = 1.5) -> list[dict]:
    """Leases held on the Desktop GPU by systems other than this TESolo instance-manager."""
    own = _desktop_lease_owner()
    return [x for x in (fetch_desktop_leases(timeout) or []) if str(x.get("owner") or "") != own]


def publish_desktop_leases(windows: list[dict], ttl_s: float = 45.0) -> bool:
    """Publish this host's live TESolo windows on the Desktop GPU (an empty list withdraws them)."""
    if is_simulate_mode():
        return True
    leases = []
    for w in windows or []:
        lid = str(w.get("window_token") or w.get("window_id") or (f"win-{w.get('window_pid')}" if w.get("window_pid") else "")).strip()
        if lid:
            leases.append({"id": lid, "kind": "tesolo", "pid": str(w.get("window_pid") or ""),
                           "preset_id": w.get("preset_id"), "label": "TESolo window"})
    body = json.dumps({"owner": _desktop_lease_owner(), "leases": leases, "ttl_s": ttl_s}).encode()
    try:
        req = urllib.request.Request(f"http://127.0.0.1:{DESKTOP_PORT}/internal/leases", data=body,
                                     headers={"Content-Type": "application/json"}, method="POST")
        with urllib.request.urlopen(req, timeout=2.0) as r:
            return r.status == 200
    except Exception:
        return False


def _foreign_lease_windows(leases: list[dict]) -> list[dict]:
    return [{
        "window_id": f"{x.get('owner')}:{x.get('id')}",
        "window_pid": 0,
        "window_token": "",
        "preset_id": x.get("preset_id"),
        "owner": x.get("owner"),
        "kind": x.get("kind"),
        "label": x.get("label"),
        "status": x.get("status"),
    } for x in leases]


def sanitize_session_id(session_id: str | None) -> str:
    raw = str(session_id or "").strip()
    if not raw:
        return ""
    cleaned = re.sub(r"[^A-Za-z0-9._-]", "_", raw)[:80]
    return cleaned.strip(".") or ""


def normalize_colab_slots(st: dict | None) -> dict[int, dict]:
    """Normalize Desktop/Surface status `slots` (1 & 2) including `instance_slots`, occupancy & locked preset."""
    st = st if isinstance(st, dict) else {}
    raw_slots = st.get("slots") if isinstance(st.get("slots"), dict) else {}
    out: dict[int, dict] = {}
    for sn in COLAB_SLOT_NUMS:
        entry = raw_slots.get(str(sn)) or raw_slots.get(sn)
        if isinstance(entry, dict):
            is_act = bool(entry.get("active") or entry.get("session_name"))
            raw_pid = str(entry.get("locked_preset_id") or entry.get("preset_id") or "").strip().lower()
            resolved_p = resolve_preset(raw_pid) if raw_pid else None
            raw_mf = str(entry.get("model_family") or "").strip().lower()
            if not raw_mf and resolved_p is not None:
                raw_mf = str(resolved_p.get("model_family") or "")
            if not raw_mf and str(entry.get("model") or entry.get("model_id") or "").strip():
                raw_mf = str(entry.get("model") or entry.get("model_id") or "")
            mf = normalize_model_family(raw_mf) if is_act else ""
            pq = normalize_ple_quant(entry.get("ple_quant"), mf) if mf else ""
            raw_bw = entry.get("bound_windows")
            if not isinstance(raw_bw, list):
                raw_bw = entry.get("attached_windows") if isinstance(entry.get("attached_windows"), list) else []
            bw_list = [w for w in raw_bw if isinstance(w, dict)]
            raw_inst = entry.get("instance_slots")
            try:
                inst_n = max(1, int(raw_inst)) if raw_inst not in (None, "") else (
                    max(1, int(resolved_p.get("instance_slots") or 1)) if resolved_p else 1
                )
            except (TypeError, ValueError):
                inst_n = 1
            raw_bc = entry.get("bound_window_count")
            if raw_bc is None:
                raw_bc = entry.get("bound_windows_count")
            if raw_bc is not None:
                try:
                    bw_count = max(0, int(raw_bc))
                except (TypeError, ValueError):
                    bw_count = len(bw_list)
            else:
                bw_count = len(bw_list) if bw_list else (1 if is_act else 0)
            is_alloc_only = bool(entry.get("allocated_only", False)) if is_act else False
            reconnecting = is_act and not is_alloc_only and bool(entry.get("reconnecting"))
            free_n = 0 if is_alloc_only else (max(0, inst_n - bw_count) if is_act else 0)
            locked_cfg = entry.get("locked_preset_config") if isinstance(entry.get("locked_preset_config"), dict) else None
            server_slots = (entry.get("slots") or entry.get("n_slots") or (locked_cfg or {}).get("slots")
                            or (locked_cfg or {}).get("backend_slots"))
            out[sn] = {
                "slot": sn,
                "port": int(entry.get("port") or COLAB_SLOT_PORTS[sn]),
                "allocation_id": entry.get("allocation_id") if is_act else None,
                "active": is_act,
                "healthy": bool(entry.get("healthy")) and not (is_alloc_only or reconnecting),
                "reconnecting": reconnecting,
                "allocated_only": is_alloc_only,
                "target": str(entry.get("target") or "").strip().lower(),
                "gpu": str(entry.get("gpu") or entry.get("gpu_live") or "").strip(),
                "quant": str(entry.get("quant") or "").strip(),
                "engram": str(entry.get("engram") or "").strip(),
                "ctx": int(entry.get("ctx") or 0) if str(entry.get("ctx") or "").isdigit() else 0,
                "slots": int(server_slots) if str(server_slots).isdigit() else 0,
                "kv_type": str(entry.get("kv_type") or "").strip(),
                "extra_ot": str(entry.get("extra_ot") or "").strip(),
                "preset_id": raw_pid,
                "locked_preset_id": raw_pid if is_act else "",
                "locked_preset_config": locked_cfg if is_act else None,
                "idle_timeout_min": _idle_minutes(entry.get("target"),entry,locked_cfg) if is_act else None,
                "output_limit": entry.get("output_limit") or (locked_cfg or {}).get("output_limit"),
                "per_instance_ctx": entry.get("per_instance_ctx") or (locked_cfg or {}).get("per_instance_ctx"),
                "instance_slots": inst_n if is_act else 0,
                "bound_windows": bw_list if is_act else [],
                "bound_window_count": bw_count if is_act else 0,
                "free_instance_slots": free_n,
                "model_family": mf,
                "ple_quant": pq,
                "model": str(entry.get("model") or entry.get("model_id") or (model_id_for_family(mf) if mf else "")).strip(),
                "profile": str(entry.get("profile") or "").strip().lower() if is_act else "",
                "account": str(entry.get("account") or "").strip() if is_act else "",
                "session_name": str(entry.get("session_name") or "").strip(),
                "colab_vm_endpoint": str(entry.get("colab_vm_endpoint") or "").strip() if is_act else "",
                "launch_active": entry.get("launch_active") if isinstance(entry.get("launch_active"), dict) else None,
            }
        else:
            out[sn] = {
                "slot": sn,
                "port": COLAB_SLOT_PORTS[sn],
                "active": False,
                "healthy": False,
                "allocated_only": False,
                "reconnecting": False,
                "target": "",
                "gpu": "",
                "quant": "",
                "engram": "",
                "ctx": 0,
                "slots": 0,
                "kv_type": "",
                "extra_ot": "",
                "preset_id": "",
                "locked_preset_id": "",
                "locked_preset_config": None,
                "instance_slots": 0,
                "bound_windows": [],
                "bound_window_count": 0,
                "free_instance_slots": 0,
                "model_family": "",
                "ple_quant": "",
                "model": "",
                "session_name": "",
                "launch_active": None,
            }
    # Legacy fallback when Desktop status returns only active_colab
    ac = st.get("active_colab")
    if isinstance(ac, dict) and ac.get("session_name") and not any(out[n]["active"] for n in COLAB_SLOT_NUMS):
        sn = colab_slot_num(ac.get("slot"))
        ac_mf = normalize_model_family(ac.get("model_family") or ac.get("model"))
        out[sn].update({
            "active": True,
            "healthy": bool(ac.get("healthy")) and not ac.get("reconnecting"),
            "reconnecting": bool(ac.get("reconnecting")),
            "target": str(ac.get("target") or "").strip().lower(),
            "gpu": str(ac.get("gpu_live") or ac.get("gpu") or "").strip(),
            "quant": str(ac.get("quant") or "").strip(),
            "instance_slots": max(1, int(ac.get("instance_slots") or 1)),
            "bound_window_count": 1,
            "free_instance_slots": max(0, max(1, int(ac.get("instance_slots") or 1)) - 1),
            "model_family": ac_mf,
            "ple_quant": normalize_ple_quant(ac.get("ple_quant"), ac_mf),
            "model": str(ac.get("model") or ac.get("model_id") or model_id_for_family(ac_mf)).strip(),
            "session_name": str(ac.get("session_name") or "").strip(),
        })
    return out


def _picker_routes(state_home: Path) -> dict:
    """Read only local route and tuning state. The provider rate has its own refresh."""
    desk = {}

    def desktop():
        try:
            desk.update(get_desktop_slot_status(state_home))
        except (OSError, TypeError, ValueError, subprocess.SubprocessError):
            desk["status_unavailable"] = True

    worker = threading.Thread(target=desktop, daemon=True)
    worker.start()
    try:
        routes = call_local_colab_manager(["status", "--picker"], timeout=8)
    except (OSError, ValueError, subprocess.SubprocessError):
        routes = None
    if not isinstance(routes, dict) or not isinstance(routes.get("slots"), dict):
        routes = {"ok": False}
    worker.join(timeout=2)
    return {**routes, "desktop": dict(desk) if desk else {"status_unavailable": True}}


def _status_summary(state_home: Path) -> dict:
    """The terminal status card needs local routes, fresh usage and runtime outcomes."""
    from concurrent.futures import ThreadPoolExecutor

    with ThreadPoolExecutor(max_workers=1) as pool:
        job = pool.submit(call_local_colab_manager, ["pricing", "--refresh"], timeout=25)
        st = _picker_routes(state_home)
        try:
            data = job.result()
        except (OSError, ValueError, subprocess.SubprocessError):
            data = None
    st["colab_pricing"] = data if isinstance(data, dict) else {}
    st["runtime_failures"] = runtime_failures()
    return st


def _picker_allocation(st: dict | None, target_id: str, chosen_slot: str) -> tuple[int, dict] | None:
    """Resolve the actual allocation even if Enter beat the first route check.

    A matching local reservation can be configured while the server loads.
    It only becomes joinable after the health check succeeds.
    """
    slots = normalize_colab_slots(st)
    for sn in ([int(chosen_slot)] if chosen_slot in COLAB_SLOT_STRS else list(COLAB_SLOT_NUMS)):
        route = slots[sn]
        current = _read_json_file(colab_state_root() / "runtime" / f"colab-slot-{sn}.json")
        if current:
            if (current.get("slot", sn) not in (sn, str(sn)) or current.get("active") is False
                    or current.get("slot_released") or current.get("release_requested")
                    or str(current.get("target") or "").lower() != target_id):
                continue
            if current.get("session_name") or current.get("allocated_only"):
                saved = dict(current, active=True, healthy=False)
                return sn, normalize_colab_slots({"slots": {sn: saved}})[sn]
        if route["active"] and route["target"] == target_id:
            return sn, route
    return None


def find_matching_live_slot(st: dict | None, target_id: str, chosen_slot: str = "auto") -> int | None:
    """Return live slot number (1 or 2) if `target_id` can reuse an already-allocated same-GPU VM in-place."""
    if target_id == "desktop":
        return None
    slots = normalize_colab_slots(st)
    cs = str(chosen_slot or "auto").strip().lower()
    check_order = [int(cs)] if cs in COLAB_SLOT_STRS else list(COLAB_SLOT_NUMS)
    for sn in check_order:
        s = slots[sn]
        if s["active"] and s["target"] == target_id:
            return sn
    return None


def stop_surface_desktop_tunnel() -> None:
    """Stop Surface's loopback SSH tunnel to Desktop :{DESKTOP_PORT} when no TESolo window holds Desktop."""
    if is_simulate_mode() or _use_native_local_runner():
        return
    env = _systemctl_env()
    try:
        subprocess.run(
            ["systemctl", "--user", "stop", DESKTOP_TUNNEL_UNIT],
            env=env,
            stdin=subprocess.DEVNULL,
            stdout=subprocess.DEVNULL,
            stderr=subprocess.DEVNULL,
            timeout=10,
        )
    except Exception:
        pass


def stop_desktop_backend(
    state_home: Path | None = None,
    *,
    respect_leases: bool = False,
    exclude_owner: str | None = None,
) -> dict:
    """Stop Desktop :(DESKTOP_PORT - 1)/:{DESKTOP_PORT} and unload model weights when no TESolo window holds Desktop."""
    if is_simulate_mode():
        clear_desktop_slot_state()
        return {
            "ok": True,
            "simulated": True,
            "stopped": True,
            "backend_stopped": True,
            "proxy_stopped": True,
            "message": "[SIM] Desktop :(DESKTOP_PORT - 1)/:{DESKTOP_PORT} stopped and model weights unloaded.",
        }
    if _use_native_local_runner():
        res = _local_runner_module().stop_local_server()
        ok = bool(res.get("ok"))
        stopped = bool(res.get("stopped"))
        if ok:
            clear_desktop_slot_state()
        out = {
            "ok": ok,
            "native_local": True,
            "backend_stopped": stopped,
            "proxy_stopped": stopped,
            "already_stopped": bool(res.get("already_stopped")),
            "detached": bool(res.get("detached")),
            "managed": bool(res.get("managed")),
            "engine": res.get("engine"),
            "port": res.get("port"),
            "message": str(res.get("message") or res.get("error") or ""),
        }
        if stopped:
            out["stopped"] = True
        elif not ok:
            out["stopped"] = False
            out["error"] = str(res.get("error") or "Local GPU server stop failed.")
        return out
    _b64_script = base64.b64encode(_DESKTOP_STOP_REMOTE_PY.encode("utf-8")).decode("ascii")
    _b64_cfg = base64.b64encode(json.dumps({
        **_desktop_remote_defaults(),
        "respect_leases": bool(respect_leases),
        "exclude_owner": str(exclude_owner or ""),
    }).encode("utf-8")).decode("ascii")
    _remote_cmd = (
        f"python3 -c 'import base64; "
        f"exec(base64.b64decode(\"{_b64_script}\").decode(\"utf-8\"), "
        f"{{\"__name__\": \"__main__\", \"_STOP_CFG_B64\": \"{_b64_cfg}\"}})'"
    )
    cmd = _desktop_ssh_base(close_stdin=True) + [_remote_cmd]
    try:
        res = _run_manager_cmd(cmd, label="Desktop backend stop", timeout=45)
    except (OSError,ValueError,subprocess.SubprocessError):
        res = {}
    if isinstance(res, dict) and res.get("kept_shared"):
        return dict(res, ok=True, stopped=False, kept_shared=True)
    if stop_confirmed(res):
        clear_desktop_slot_state()
        stop_surface_desktop_tunnel()
    else:
        res = dict(res or {},ok=False,stopped=False,error="Desktop stop was not confirmed. Check the connection and retry.")
    return res


def desktop_slot_state_path() -> Path:
    return colab_state_root() / "runtime" / "desktop-slot-0.json"


def desktop_launch_active_path() -> Path:
    return colab_state_root() / "runtime" / "desktop-launch-active.json"


def load_desktop_slot_state() -> dict | None:
    p = desktop_slot_state_path()
    if not p.is_file():
        return None
    try:
        d = json.loads(p.read_text(encoding="utf-8"))
        return d if isinstance(d, dict) and d.get("active") else None
    except Exception:
        return None


def _save_desktop_json(p: Path, payload: dict) -> None:
    p.parent.mkdir(parents=True, exist_ok=True)
    try:
        os.chmod(p.parent, 0o700)
    except OSError:
        pass
    tmp = p.with_name(f".{p.name}.{os.getpid()}.tmp")
    tmp.write_text(json.dumps(payload, indent=2) + "\n", encoding="utf-8")
    os.chmod(tmp, 0o600)
    tmp.replace(p)


def save_desktop_slot_state(payload: dict) -> None:
    _save_desktop_json(desktop_slot_state_path(), payload)


def _desktop_preference_path(state_home: Path) -> Path:
    return state_home / "desktop-last-preset.json"


def _desktop_join_preferences(state_home: Path, saved: dict) -> dict:
    """Use the same on-demand setup for the join preview and the actual wake."""
    if saved.get("target") == "desktop" and saved.get("preset_id"):
        return saved
    remembered = _read_json_file(_desktop_preference_path(state_home)) or {}
    return remembered if remembered.get("target") == "desktop" else {}


def clear_desktop_slot_state() -> None:
    try:
        desktop_slot_state_path().unlink(missing_ok=True)
    except OSError:
        pass


def stop_confirmed(result: dict | None) -> bool:
    """A completed command can still report an unverified or replaced allocation."""
    return (isinstance(result,dict) and result.get("ok") is True
            and not result.get("still_assigned") and not result.get("allocation_changed")
            and not result.get("activity_resumed") and result.get("stopped") is not False)


def request_colab_stop(slot: str | int, *, allocation_id: str="", remote: bool=False, snapshot: str="") -> dict:
    """Keep the route and retry information until the manager verifies release."""
    name = str(slot)
    if (name not in (*COLAB_SLOT_STRS,"all") or (allocation_id and (name=="all" or remote))
            or (snapshot and not allocation_id and (snapshot != "empty" or remote or name == "all"))):
        return {"ok":False,"error":"Invalid GPU slot for this stop."}
    args = ["stop", "--slot", name]
    if allocation_id:
        args.extend(["--expected-allocation-id", allocation_id])
    if snapshot:
        args.extend(["--cancelled-snapshot", snapshot])
    manager = call_desktop_manager if remote else call_local_colab_manager
    try:
        result = manager(args, timeout=90 if name=="all" else 60)
    except (OSError,ValueError,subprocess.SubprocessError):
        result = None
    if stop_confirmed(result):
        stop_surface_colab_tunnel(name)
        if result.get("binding_errors"):
            result["message"] = "GPU released. Some chat connections could not be updated. Rejoin with /join-instance."
        return result
    result = dict(result) if isinstance(result,dict) else {}
    if result.get("allocation_changed"):
        message = "This slot has changed. The replacement GPU was left running."
        if result.get("still_assigned"):
            message += " Another release is unconfirmed. Usage may continue. Retry Stop for that instance."
    else:
        message = "Colab release unconfirmed. Usage may continue. Retry Stop to verify."
    return dict(result,ok=False,error=message)


def stop_surface_colab_tunnel(slot: str | int = "all") -> None:
    """Stop only the targeted Surface Colab tunnel service (1, 2, or all) without disturbing other slots."""
    if is_simulate_mode():
        return
    env = _systemctl_env()
    s = str(slot or "all").strip().lower()
    targets = list(COLAB_SLOT_NUMS) if s == "all" else ([int(s)] if s in COLAB_SLOT_STRS else [])
    root = colab_state_root()
    folder = root / "colab-instances"
    runtime = root / "runtime"
    for sn in targets:
        try:
            # Another launch can claim the slot after the stop receipt. Hold the
            # manager's lock through systemctl so a new tunnel is never torn down.
            folder.mkdir(parents=True, exist_ok=True)
            with (folder / f".stop-slot-{sn}.lock").open("a") as guard:
                (fcntl.flock if fcntl else (lambda *a, **k: None))(guard, getattr(fcntl, 'LOCK_EX', 2) | getattr(fcntl, 'LOCK_NB', 4))
                records = [runtime / f"colab-slot-{sn}.json", runtime / f"launch-active-slot-{sn}.json"]
                if sn == 1:
                    records.extend((folder / "active_colab_instance.json", runtime / "launch-active.json"))
                if any(path.exists() for path in records):
                    continue
                subprocess.run(
                    ["systemctl", "--user", "stop", COLAB_SLOT_SERVICES[sn]],
                    env=env,
                    stdin=subprocess.DEVNULL,
                    stdout=subprocess.DEVNULL,
                    stderr=subprocess.DEVNULL,
                    timeout=10,
                )
        except (OSError, subprocess.SubprocessError):
            continue


def ensure_surface_tunnel(target_id: str, *, slot: int = 1) -> tuple[bool, int, str]:
    """Ensure Desktop :{DESKTOP_PORT} tunnel (for desktop target) or local Surface-direct Colab proxy (:{COLAB_PORT}/:{COLAB_PORT + 1}) is healthy."""
    if is_simulate_mode():
        port = DESKTOP_PORT if target_id == "desktop" else COLAB_SLOT_PORTS.get(colab_slot_num(slot), COLAB_PORT)
        return True, port, ""
    env = _systemctl_env()
    if target_id == "desktop":
        if _use_native_local_runner():
            said = _native_local_said(timeout=4.0)
            if said is not None:
                return True, int(said.get("port") or DESKTOP_PORT), ""
            lr = _local_runner_module()
            active_port = lr.active_endpoint_port(DESKTOP_PORT)
            pr = lr.probe_endpoint(active_port, timeout=3.0)
            if pr.get("ok"):
                return True, active_port, ""
            return False, active_port, (
                f"{LOCAL_GPU_TITLE} (:{active_port}) is not running. "
                "Start it with `instance-manager local start`, or use Colab / ToolsEnabled GPU Rentals."
            )
        ok = _http_ok(f"http://127.0.0.1:{DESKTOP_PORT}/health")
        if not ok:
            # A route that takes connections carries the running answers of every window here: a slow server is
            # given time, and only a route that is closed is started.
            if not _desktop_port_open():
                try:
                    subprocess.run(
                        ["systemctl", "--user", "start", DESKTOP_TUNNEL_UNIT],
                        env=env,
                        stdin=subprocess.DEVNULL,
                        stdout=subprocess.DEVNULL,
                        stderr=subprocess.DEVNULL,
                        timeout=12,
                    )
                except (OSError, subprocess.SubprocessError):
                    pass
                for _ in range(15):
                    if _desktop_port_open():
                        break
                    time.sleep(0.4)
            ok = _desktop_port_open() and _http_ok(f"http://127.0.0.1:{DESKTOP_PORT}/health", timeout=12.0)
        return ok, DESKTOP_PORT, "" if ok else f"{LOCAL_GPU_TITLE} (:{DESKTOP_PORT}) is offline or unreachable; Colab cards and ToolsEnabled GPU Rentals still work."

    # Colab targets terminate DIRECTLY on Surface (:{COLAB_PORT} Instance 1, :{COLAB_PORT + 1} Instance 2) — zero Desktop tunnel!
    slot_num = colab_slot_num(slot)
    port = COLAB_SLOT_PORTS[slot_num]
    for _ in range(15):
        if _http_ok(f"http://127.0.0.1:{port}/health", timeout=2.0):
            return True, port, ""
        time.sleep(0.35)
    return False, port, f"Surface-direct Colab Instance {slot_num} local proxy :{port} did not become healthy."


def colab_account_cache_path(state_home: Path) -> Path:
    return state_home / "colab-account-cache.json"


def extract_colab_account_summary(payload: dict | None) -> dict | None:
    """Normalize active Colab account fields from either `status` (`colab_auth`) or `account status|use` JSON."""
    if not isinstance(payload, dict):
        return None
    ca = payload.get("colab_auth") if isinstance(payload.get("colab_auth"), dict) else None
    accts = payload.get("accounts") if isinstance(payload.get("accounts"), list) else (
        ca.get("accounts") if isinstance(ca, dict) and isinstance(ca.get("accounts"), list) else []
    )
    src = ca if isinstance(ca, dict) else payload
    mode = str(src.get("profile_mode") or src.get("mode") or payload.get("mode") or "").strip().lower()
    eff = str(src.get("profile") or src.get("effective_profile") or payload.get("effective_profile") or "").strip().lower()
    active_rec = None
    if accts:
        for a in accts:
            if isinstance(a, dict) and str(a.get("key") or "").strip().lower() == (eff or mode):
                active_rec = a
                break
        if active_rec is None and isinstance(accts[0], dict):
            active_rec = accts[0]
    if not eff and isinstance(active_rec, dict):
        eff = str(active_rec.get("key") or "").strip().lower()
    if not eff and mode in COLAB_ACCOUNT_KEYS:
        eff = mode
    email = str(
        (active_rec.get("account") if isinstance(active_rec, dict) else None)
        or src.get("account")
        or ""
    ).strip()
    if not eff and not email and src.get("balance_cu") is None:
        return None
    if not eff:
        low_em = email.lower()
        eff = next((k for k, v in COLAB_ACCOUNT_EMAILS.items() if v == low_em), "")
        if not eff:
            eff = next((k for k in COLAB_ACCOUNT_KEYS if k in low_em), (COLAB_ACCOUNT_KEYS[0] if COLAB_ACCOUNT_KEYS else "default"))
    if not mode:
        mode = eff
    auth = (
        active_rec.get("authenticated")
        if isinstance(active_rec, dict) and "authenticated" in active_rec
        else src.get("authenticated")
    )
    bal = (
        active_rec.get("balance_cu")
        if isinstance(active_rec, dict) and active_rec.get("balance_cu") is not None
        else src.get("balance_cu")
    )
    raw_max_a = (
        active_rec.get("max_assignments")
        if isinstance(active_rec, dict) and "max_assignments" in active_rec
        else src.get("max_assignments")
    )
    max_a = int(raw_max_a) if isinstance(raw_max_a, (int, float)) and raw_max_a > 0 else None
    act_a = (
        active_rec.get("active_assignments")
        if isinstance(active_rec, dict) and active_rec.get("active_assignments") is not None
        else src.get("active_assignments")
    )
    free_s = (
        active_rec.get("free_slots")
        if isinstance(active_rec, dict) and "free_slots" in active_rec
        else src.get("free_slots")
    )
    if free_s is None and max_a is not None and act_a is not None:
        try:
            free_s = max(0, max_a - int(act_a))
        except (TypeError, ValueError):
            free_s = None
    rate_hr = (
        active_rec.get("rate_cu_hr")
        if isinstance(active_rec, dict) and active_rec.get("rate_cu_hr") is not None
        else src.get("rate_cu_hr")
    )
    def_mode = str(src.get("default_mode") or payload.get("default_mode") or "").strip().lower()
    if def_mode not in COLAB_ACCOUNT_MODES:
        def_mode = None
    return {
        "profile_mode": mode,
        "default_mode": def_mode,
        "profile": eff,
        "account": email or COLAB_ACCOUNT_EMAILS.get(eff, _DEFAULT_COLAB_EMAIL),
        "authenticated": bool(auth) if auth is not None else True,
        "balance_cu": float(bal) if isinstance(bal, (int, float)) else None,
        "rate_cu_hr": float(rate_hr) if isinstance(rate_hr, (int, float)) else None,
        "active_assignments": int(act_a) if isinstance(act_a, (int, float)) else None,
        "max_assignments": max_a,
        "free_slots": int(free_s) if isinstance(free_s, (int, float)) else None,
        "updated_at": time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime()),
    }


def _live_target_pricing(
    tid: str,
    status_obj: dict | None = None,
    pricing_cache: dict | None = None,
    *,
    profile_override: str | None = None,
) -> dict:
    """Read a live price from this account's latest response only."""
    if tid == "desktop":
        return dict(rate_cu_hr=0, source="local", live_now=False, eligible=True,
                    cost_short="0 CU/h", cost_wide="Local · 0 CU/h", usd_short="—")
    if tid == "hpcc":
        return dict(rate_cu_hr=0, source="local", live_now=False, eligible=True, checked=True,
                    cost_short="0 CU/h", cost_wide="HPCC · 0 CU/h", usd_short="—")
    status = status_obj or {}
    auth = status.get("colab_auth") or {}
    pr_obj = status.get("colab_pricing") or pricing_cache
    pr_accts = pr_obj.get("accounts") if isinstance(pr_obj, dict) and isinstance(pr_obj.get("accounts"), dict) else {}
    override = str(profile_override or "").strip().lower()
    active = override if (override and (override in COLAB_ACCOUNT_KEYS or override in pr_accts)) else (auth.get("profile") if isinstance(auth,dict) else None)
    data = _tesolo_design().colab_reading(pr_obj, active, tid, slots=status.get("slots"))
    rate = data["rate_cu_hr"]
    total = data["account_rate"]
    short = f"{rate:.2f} CU/h" if rate is not None else "No quote"
    wide = short + " · Live" if rate is not None else "CU/h unavailable"
    if rate is None and total is not None:
        wide = f"Account {total:.2f} CU/h · No GPU quote"
    # Colab reports a GPU's CU/h only while it is assigned; between assignments show the last
    # rate measured on that GPU, marked "~" and dated. It never counts as a live rate.
    lm = pr_obj.get("last_measured") if isinstance(pr_obj, dict) and isinstance(pr_obj.get("last_measured"), dict) else {}
    m = lm.get(tid) if isinstance(lm.get(tid), dict) else {}
    m_rate = m.get("rate_cu_hr")
    if rate is None and type(m_rate) in (int, float) and 0 < m_rate < 1000:
        short = f"~{m_rate:.2f} CU/h"
        wide = f"~{m_rate:.2f} CU/h · measured {str(m.get('measured_at') or '')[5:10]}"
        data["last_measured_cu_hr"] = m_rate
    data.update(source="live_ccu_info" if rate is not None else "unavailable",
                measured=data["live_now"], observed_at=data["checked"] if rate is not None else None,
                cost_short=short, cost_wide=wide, usd_short="—")
    return data


def load_colab_account_cache(state_home: Path) -> dict | None:
    cp = colab_account_cache_path(state_home)
    if not cp.is_file():
        return None
    try:
        d = json.loads(cp.read_text(encoding="utf-8"))
        return d if isinstance(d, dict) else None
    except Exception:
        return None


def save_colab_account_cache(state_home: Path, summary: dict | None) -> None:
    if not isinstance(summary, dict) or not summary.get("profile"):
        return
    try:
        state_home.mkdir(parents=True, exist_ok=True)
        cp = colab_account_cache_path(state_home)
        tmp = cp.with_name(f".{cp.name}.{os.getpid()}.tmp")
        tmp.write_text(json.dumps(summary, indent=2) + "\n", encoding="utf-8")
        os.chmod(tmp, 0o600)
        tmp.replace(cp)
    except Exception:
        pass


def _resolve_window_pid_and_token(cfg_payload: dict | None = None) -> tuple[int | None, str]:
    raw_pid = (cfg_payload or {}).get("window_pid") if isinstance(cfg_payload, dict) else None
    if raw_pid is None or str(raw_pid).strip() == "":
        raw_pid = os.environ.get("TESOLO_WINDOW_PID", "").strip()
    wpid: int | None = None
    try:
        v = int(raw_pid) if raw_pid not in (None, "") else 0
        if v > 1:
            wpid = v
    except Exception:
        wpid = None
    wtok = str(
        ((cfg_payload or {}).get("window_token") if isinstance(cfg_payload, dict) else "")
        or os.environ.get("TESOLO_WINDOW_TOKEN", "")
    ).strip()
    return wpid, wtok


def _live_window_identity_for_session(win_dir: Path, sid: str) -> tuple[int | None, str]:
    """Window pid/token of the live TESolo window whose current session is `sid` (newest record wins)."""
    best: tuple[str, int, int, str] | None = None
    if not sid or not win_dir.is_dir():
        return None, ""
    for wf in win_dir.glob("*.json"):
        try:
            rec = json.loads(wf.read_text(encoding="utf-8"))
        except Exception:
            continue
        if not isinstance(rec, dict):
            continue
        rec_sid = str(rec.get("session_id") or ("" if wf.name.startswith("win-") else wf.stem)).strip()
        if sanitize_session_id(rec_sid) != sid:
            continue
        raw_pid = str(rec.get("window_pid") or "").strip()
        if not raw_pid.isdigit() or not _is_live_tesolo_pid(int(raw_pid), {os.getpid()}):
            continue
        try:
            mtime = wf.stat().st_mtime_ns
        except OSError:
            mtime = 0
        key = (str(rec.get("updated_at") or ""), mtime, int(raw_pid), str(rec.get("window_token") or "").strip())
        if best is None or key[:2] > best[:2]:
            best = key
    if best is None:
        return None, ""
    return best[2], best[3]


_PRESET_IDENTITY_KEYS = ("quant", "ctx", "engram")
_PROPAGATE_FIELDS = (
    *_ENGINE_KEYS,
    "idle_timeout", "idle_timeout_min", "custom_modified", "extra_ot", "output_limit",
    "preset_id", "locked_preset_id", "quant", "kv_type", "ctx", "per_instance_ctx",
    "slots", "subagents", "engram", "spawn_depth", "depth", "parent_comp", "child_comp",
    "instance_slots", "model_family", "ple_quant", "model", "provider_label",
    "base_url", "port", "gpu_live", "session_name",
)


def _reconcile_preset_identity(record: dict) -> None:
    """Repair a record whose preset_id no longer describes its own params.

    The Colab manager can hold internally inconsistent locked state (locked_preset_id stale
    while locked_preset_config carries newer in-place-reload params). Instead of propagating
    that contradiction into every window/session record, re-identify the preset by
    fingerprint when exactly one catalog entry matches the running params.
    """
    pid = str(record.get("preset_id") or "").strip().lower()
    if not pid or not all(k in record for k in _PRESET_IDENTITY_KEYS):
        return
    defn = resolve_preset(pid)
    if not isinstance(defn, dict):
        return
    try:
        consistent = (
            str(defn.get("quant") or "") == str(record.get("quant"))
            and int(defn.get("ctx") or 0) == int(record.get("ctx") or 0)
            and str(defn.get("engram") or "") == str(record.get("engram") or "")
        )
    except (TypeError, ValueError):
        return
    if consistent:
        return
    tgt = str(record.get("target") or defn.get("target") or "")
    matches: list[str] = []
    for cand in PRESET_BY_ID.values():
        try:
            if (str(cand.get("target") or "") == tgt
                    and str(cand.get("quant") or "") == str(record.get("quant"))
                    and int(cand.get("ctx") or 0) == int(record.get("ctx") or 0)
                    and str(cand.get("engram") or "") == str(record.get("engram") or "")
                    and int(cand.get("subagents") or 0) == int(record.get("subagents") or 0)):
                matches.append(str(cand.get("id") or ""))
        except (TypeError, ValueError, AttributeError):
            continue
    if len(matches) == 1 and matches[0]:
        record["preset_id_reconciled_from"] = pid
        record["preset_id"] = matches[0]
        record["locked_preset_id"] = matches[0]
    else:
        record["preset_id_reconciled_from"] = pid
        record["preset_id_stale"] = True


def _propagate_slot_truth(state_home: Path, written_sid: str, record: dict) -> None:
    """Update sibling window records after a slot reload."""
    try:
        slot = int(record.get("slot"))
    except (TypeError, ValueError):
        return
    target = str(record.get("target") or "")
    win_dir = state_home / "window-instances"
    if not win_dir.is_dir():
        return
    now_s = time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime())
    edits = {}
    for path, original, historical in window_records(win_dir, keep_aliases=True):
        if historical:
            continue
        try:
            sib = dict(original)
            if not isinstance(sib, dict) or str(sib.get("session_id") or "") == written_sid:
                continue
            if int(sib.get("slot")) != slot or str(sib.get("target") or "") != target:
                continue
            if sib.get("slot_released") or (record.get("allocation_id") and sib.get("allocation_id")
                                            and record["allocation_id"] != sib["allocation_id"]):
                continue
            for k in _PROPAGATE_FIELDS:
                if k in record:
                    sib[k] = record[k]
            sib["updated_at"] = now_s
            edits[path] = (original, sib)
        except (ValueError, TypeError, KeyError):
            continue
    try:
        _edit_unchanged_bindings(win_dir, edits)
    except (OSError, _WindowChanged):
        pass


def _window_changed_result() -> dict:
    return {"ok": False, "code": "WINDOW_CHANGED",
            "error": "This terminal changed connections during setup. Kept the current connection. Check /join-instance."}


def _binding_paths(folder: Path, sid: str, token: str) -> list[Path]:
    paths = [folder / f"{sid}.json"]
    clean = sanitize_session_id(token) if token else ""
    if clean:
        paths.append(folder / f"win-{clean}.json")
    return paths


def _window_start(state_home: Path, session_id: str | None):
    folder = state_home / "window-instances"
    sid = sanitize_session_id(session_id) or f"pid-{os.getpid()}"
    pid, token = _resolve_window_pid_and_token()
    if pid is None and not token:
        pid, token = _live_window_identity_for_session(folder, sid)
    return pid, token, _binding_revision(_binding_paths(folder, sid, token))


def _write_window_bindings(folder: Path, paths: list[Path], record: dict, *, expected=None) -> None:
    """Prepare both aliases before publishing either. Restore the pair on a failed save."""
    _write_binding_records(folder, dict.fromkeys(paths, record), expected)


def save_window_instance(state_home: Path, session_id: str | None, cfg_payload: dict, *,
                         sync_slot: bool = False, expected_binding=None) -> dict:
    """Persist per-window GPU binding to BOTH `<sid>.json` AND `win-<window_token>.json` (0600).

    Writing `win-<window_token>.json` makes the window's GPU binding authoritative across `/resume`,
    `/new`, `/clear`, and `/branch` inside the same TESolo window (#454), while never mutating
    shared `config.yaml` or `te-depth`.
    """
    sid = sanitize_session_id(session_id) or f"pid-{os.getpid()}"
    win_dir = state_home / "window-instances"
    win_dir.mkdir(parents=True, exist_ok=True)
    os.chmod(win_dir, 0o700)
    win_path = win_dir / f"{sid}.json"
    record = {**cfg_payload, "session_id": sid, "binding_scope": "per-window"}
    if record.get("idle_timeout") is not None:
        record["idle_timeout_min"] = record["idle_timeout"]
    record.setdefault("updated_at", time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime()))
    _reconcile_preset_identity(record)
    wpid, wtok = _resolve_window_pid_and_token(record)
    if wpid is None and not wtok:
        # Run from the shared gateway daemon (no TESOLO_WINDOW_* env): bind to the live window that has
        # this session open. Without it the window's own win-<token>.json kept Desktop, the next session
        # reattach copied Desktop back over this Colab binding, and closing the window never released
        # the VM because no record owned it.
        wpid, wtok = _live_window_identity_for_session(win_dir, sid)
    if wpid is not None:
        record["window_pid"] = wpid
    if wtok:
        record["window_token"] = wtok
    if not record.get("launching_slot") and str(record.get("slot")) in ("0", *COLAB_SLOT_STRS):
        record["binding_committed_ns"] = time.time_ns()
    paths = _binding_paths(win_dir, sid, wtok)
    out = {"ok": True, "window_path": str(win_path), "session_id": sid,
           "binding_committed_ns": record.get("binding_committed_ns")}
    if len(paths) > 1:
        out["window_token_path"] = str(paths[1])
    try:
        _write_window_bindings(win_dir, paths, record, expected=expected_binding)
    except _WindowChanged:
        return _window_changed_result()
    except OSError:
        return {"ok":False, "code":"WINDOW_SAVE_FAILED",
                "error":"Could not save this window's GPU binding. Check disk space and permissions, then retry."}
    if sync_slot:
        _propagate_slot_truth(state_home, sid, record)
    return out




def load_saved_instance(state_home: Path, session_id: str | None = None) -> dict:
    """Load THIS window's saved GPU binding (`win-<window_token>.json` -> `<sid>.json` -> env -> Desktop default)."""
    win_dir = state_home / "window-instances"

    def _read_rec(p: Path) -> tuple[dict, tuple[str, int]] | None:
        if not p.is_file():
            return None
        try:
            st = p.stat()
            data = json.loads(p.read_text(encoding="utf-8"))
            if isinstance(data, dict) and data.get("target") in TARGET_BY_ID:
                return data, (str(data.get("updated_at") or ""), int(st.st_mtime_ns))
        except Exception:
            pass
        return None

    wpid_env, wtok_env = _resolve_window_pid_and_token(None)
    wt_clean = sanitize_session_id(wtok_env) if wtok_env else ""
    win_hit = _read_rec(win_dir / f"win-{wt_clean}.json") if wt_clean else None
    if win_hit is None and wpid_env is not None and win_dir.is_dir():
        best_h: tuple[dict, tuple[str, int]] | None = None
        for wf, original, historical in window_records(win_dir):
            if historical or str(original.get("window_pid") or "") != str(wpid_env):
                continue
            h = _read_rec(wf)
            if h is None:
                continue
            try:
                if int(h[0].get("window_pid") or 0) != int(wpid_env):
                    continue
            except (TypeError, ValueError):
                continue
            if best_h is None or h[1] > best_h[1]:
                best_h = h
        win_hit = best_h

    sid = sanitize_session_id(session_id)
    sess_hit = _read_rec(win_dir / f"{sid}.json") if sid else None

    def _enrich_saved(rec: dict) -> dict:
        out = dict(rec)
        if out.get("target") == "desktop":
            out["idle_timeout"] = _desktop_idle_minutes(out)
        raw_pid = str(out.get("preset_id") or "").strip().lower()
        if raw_pid.startswith(("desktop-stock-", "desktop-as-served")) and out.get("model") and out.get("model_family"):
            return out  # written by a join: family and model are what the server said, not a setup from the menu
        resolved_p = resolve_preset(raw_pid) if raw_pid else None
        raw_mf = str(out.get("model_family") or "").strip().lower()
        raw_model = str(out.get("model") or "").strip().lower()
        # Defensive guard for idle-watchdog Desktop fallback records (`released_from_slot` set with
        # `target="desktop"`, `preset_id="desktop-balanced"`, `model="qwen-personal-1"`, even if an older
        # writer preserved stale `model_family="qwen3.8-flash-next"`).
        if out.get("released_from_slot") and str(out.get("target") or "").strip().lower() == "desktop":
            if raw_model == "qwen-personal-1" or (
                resolved_p is not None and normalize_model_family(resolved_p.get("model_family")) == DEFAULT_MODEL_FAMILY
            ):
                raw_mf = DEFAULT_MODEL_FAMILY
        elif (
            resolved_p is not None
            and resolved_p.get("target") == str(out.get("target") or "").strip().lower()
            and raw_model
            and raw_model == model_id_for_family(resolved_p.get("model_family"))
            and raw_mf != normalize_model_family(resolved_p.get("model_family"))
        ):
            raw_mf = normalize_model_family(resolved_p.get("model_family"))
        if not raw_mf and resolved_p is not None:
            raw_mf = str(resolved_p.get("model_family") or "")
        if not raw_mf and raw_model:
            raw_mf = raw_model
        mf = normalize_model_family(raw_mf)
        if not target_compatible_with_family(str(out.get("target") or "desktop"), mf):
            mf = offered_family(str(out.get("target") or "desktop"))
        out["model_family"] = mf
        out["model"] = model_id_for_family(mf)
        out["ple_quant"] = normalize_ple_quant(
            out.get("ple_quant") or (resolved_p.get("ple_quant") if resolved_p is not None else ""),
            mf,
        )
        return out

    if win_hit is not None and sess_hit is not None:
        s_tok = sanitize_session_id(sess_hit[0].get("window_token"))
        try:
            s_pid = int(sess_hit[0].get("window_pid") or 0)
        except (TypeError, ValueError):
            s_pid = 0
        same_win = (bool(wt_clean) and s_tok == wt_clean) or (wpid_env is not None and s_pid == wpid_env)
        current_sid = str(win_hit[0].get("session_id") or "")
        if same_win and (not current_sid or current_sid == sid) and sess_hit[1] > win_hit[1]:
            return _enrich_saved(sess_hit[0])
        return _enrich_saved(win_hit[0])
    if win_hit is not None:
        return _enrich_saved(win_hit[0])
    if sess_hit is not None:
        linked_tok = sanitize_session_id(sess_hit[0].get("window_token"))
        if linked_tok:
            linked_hit = _read_rec(win_dir / f"win-{linked_tok}.json")
            if linked_hit is not None and (linked_hit[1] > sess_hit[1] or (
                    linked_hit[0].get("window_pid") and linked_hit[0].get("window_pid") == sess_hit[0].get("window_pid")
                    and linked_hit[0].get("session_id") not in (None, "", sid))):
                return _enrich_saved(linked_hit[0])
        return _enrich_saved(sess_hit[0])
    env_target = os.environ.get("TESOLO_INSTANCE_TARGET", "").strip().lower()
    env_ep = os.environ.get("TESOLO_INSTANCE_ENDPOINT", "").strip()
    env_slot_raw = os.environ.get("TESOLO_INSTANCE_SLOT", "").strip()
    env_preset = os.environ.get("TESOLO_INSTANCE_PRESET", "").strip().lower()
    env_mf = os.environ.get("TESOLO_INSTANCE_MODEL_FAMILY", "").strip().lower()
    if env_target in TARGET_BY_ID:
        if env_preset in PRESET_BY_ID:
            pr = PRESET_BY_ID[env_preset]
        else:
            mf_cand = normalize_model_family(env_mf) if env_mf else DEFAULT_MODEL_FAMILY
            if not target_compatible_with_family(env_target, mf_cand):
                mf_cand = offered_family(env_target)
            def_p = default_preset_id_for(env_target, mf_cand) or TARGET_BY_ID[env_target]["default_preset"]
            pr = PRESET_BY_ID[def_p]
        pr_mf = normalize_model_family(pr.get("model_family") or env_mf)
        slot_num = int(env_slot_raw) if env_slot_raw.isdigit() else (0 if env_target == "desktop" else 1)
        port = DESKTOP_PORT if env_target == "desktop" else COLAB_SLOT_PORTS.get(slot_num, COLAB_PORT)
        return {
            **_engine_environment(pr),
            "target": env_target,
            "slot": slot_num,
            "preset_id": pr["id"],
            "model_family": pr_mf,
            "ple_quant": normalize_ple_quant(pr.get("ple_quant"), pr_mf),
            "model": model_id_for_family(pr_mf),
            "quant": pr["quant"],
            "engram": pr["engram"],
            "ctx": int(os.environ.get("TESOLO_INSTANCE_POOL") or pr["ctx"]),
            "output_limit": int(os.environ.get("TESOLO_INSTANCE_OUTPUT_LIMIT") or _reply_tokens(pr)),
            "per_instance_ctx": int(os.environ.get("TESOLO_INSTANCE_CTX") or pr.get("per_instance_ctx") or pr["ctx"]),
            "instance_slots": int(os.environ.get("TESOLO_INSTANCE_WINDOWS") or pr.get("instance_slots") or 1),
            "kv_type": pr["kv_type"],
            "slots": int(os.environ.get("TESOLO_INSTANCE_SLOTS") or pr["slots"]),
            "subagents": int(os.environ.get("TESOLO_MAX_CONCURRENT_CHILDREN") or pr["subagents"]),
            "spawn_depth": int(os.environ.get("TESOLO_MAX_SPAWN_DEPTH") or pr["spawn_depth"]),
            "depth": os.environ.get("TESOLO_TE_DEPTH") or str(pr["depth"]),
            "parent_comp": int(pr["parent_comp"]),
            "child_comp": int(pr["child_comp"]),
            "idle_timeout": int(os.environ.get("TESOLO_INSTANCE_IDLE_TIMEOUT") or _idle_minutes(env_target)),
            "port": port,
            "base_url": env_ep or f"http://127.0.0.1:{port}/v1",
        }
    remembered = _read_json_file(_desktop_preference_path(state_home))
    if remembered and remembered.get("target") == "desktop" and remembered.get("ctx"):
        return {**remembered, "slot": 0, "port": DESKTOP_PORT, "base_url": f"http://127.0.0.1:{DESKTOP_PORT}/v1"}
    d_pr = PRESET_BY_ID[TARGET_BY_ID["desktop"]["default_preset"]]
    return {
        "target": "desktop",
        "slot": 0,
        "preset_id": d_pr["id"],
        "model_family": normalize_model_family(d_pr.get("model_family")),
        "ple_quant": "",
        "model": model_id_for_family(d_pr.get("model_family")),
        "instance_slots": int(d_pr["instance_slots"]),
        "per_instance_ctx": int(d_pr["per_instance_ctx"]),
        "quant": d_pr["quant"],
        "engram": d_pr["engram"],
        "ctx": int(d_pr["ctx"]),
        "kv_type": d_pr["kv_type"],
        "slots": int(d_pr["slots"]),
        "subagents": int(d_pr["subagents"]),
        "spawn_depth": int(d_pr["spawn_depth"]),
        "depth": str(d_pr["depth"]),
        "parent_comp": int(d_pr["parent_comp"]),
        "child_comp": int(d_pr["child_comp"]),
        "idle_timeout": 0,
        "port": DESKTOP_PORT,
        "base_url": f"http://127.0.0.1:{DESKTOP_PORT}/v1",
    }


_NON_CHAT_CMD_BASENAMES = frozenset({
    "fleetv6.js", "tesolo-fleet-v6", "tesolo-fleet-v4",
    "tesolo-instance-manager", "tesolo-run-instance",
    "cua-driver", "owner_launch.py", "process_supervisor.sh",
    "tegpu_server.py", "colab_manager.py", "personal_teci_proxy.py",
    "colab-study", "colab-study-te", "colab-study-21", "colab-study-96",
})
_CHAT_CMD_BASENAMES = frozenset({
    "surface-tesolo", "tesolo-qwen4", "tesolo_native.py",
    "tesolo", "tesolo", "tesolo_native.py", "tesolo",
})


def _gpu_chat_command(cmd: str) -> bool:
    """Recognize only actual interactive TESolo/TESolo chat window processes (never fleet daemons/helpers)."""
    parts = [p for p in cmd.split("\x00") if p]
    if not parts:
        return False
    head_bases = [p.rsplit("/", 1)[-1] for p in parts[:6]]
    if any(b in _NON_CHAT_CMD_BASENAMES for b in head_bases):
        return False
    if "gateway" in parts and "run" in parts:
        return False
    if any(b in _CHAT_CMD_BASENAMES for b in head_bases):
        return True
    return "tesolo_native.main" in parts[:6] and "gateway" not in parts


def _is_live_tesolo_pid(pid: int, exclude_pids: set[int]) -> bool:
    """Recognize the window before and after Agent Launcher opens chat."""
    if not isinstance(pid, int) or pid <= 1 or pid in exclude_pids:
        return False
    try:
        os.kill(pid, 0)
    except Exception:
        return False
    try:
        st_txt = Path(f"/proc/{pid}/status").read_text(encoding="utf-8", errors="replace")
        for ln in st_txt.splitlines():
            if ln.startswith("State:") and ("Z" in ln or "X" in ln):
                return False
    except Exception:
        return False
    try:
        cmdline = Path(f"/proc/{pid}/cmdline").read_bytes().decode("utf-8", errors="replace").lower()
        parts = [p for p in cmdline.split("\x00") if p]
        head_bases = [p.rsplit("/", 1)[-1] for p in parts[:6]]
        if _gpu_chat_command(cmdline) or "instance-manager" in head_bases:
            return True
    except Exception:
        return False
    try:
        env_raw = Path(f"/proc/{pid}/environ").read_bytes().decode("utf-8", errors="replace")
        if f"TESOLO_WINDOW_PID={pid}\x00" in env_raw or env_raw.endswith(f"TESOLO_WINDOW_PID={pid}"):
            return True
    except Exception:
        pass
    return False


def _scan_other_proc_colab_slots(
    state_home: Path,
    exclude_pids: set[int],
    *,
    exclude_tokens: set[str] | None = None,
    slot_allocations: dict[int, str | None] | None = None,
) -> set[int]:
    """Scan live `/proc/*/environ` for unbound sibling chat windows sharing this `state_home` on Colab Instance 1/2.

    Never matches background daemons/helpers (e.g. fleetV6.js, gateway, cua-driver, desktop-watchdog),
    processes without a live TESOLO_WINDOW_PID, windows already tracked by window-instances/*.json,
    or processes bound to an older allocation_id.
    """
    if is_simulate_mode():
        return set()
    slots: set[int] = set()
    want_hh = str(state_home.resolve())
    want_hh_raw = str(state_home).rstrip("/")
    ex_toks = {str(t).strip() for t in (exclude_tokens or set()) if t}
    ex_toks |= {sanitize_session_id(t) for t in ex_toks if t}
    my_uid = os.getuid()
    try:
        proc_root = Path("/proc")
        for entry in proc_root.iterdir():
            if not entry.name.isdigit():
                continue
            p = int(entry.name)
            if p <= 1 or p in exclude_pids:
                continue
            try:
                if entry.stat().st_uid != my_uid:
                    continue
                st_txt = (entry / "status").read_text(encoding="utf-8", errors="replace")
                if any(ln.startswith("State:") and ("Z" in ln or "X" in ln) for ln in st_txt.splitlines()):
                    continue
                cmd = (entry / "cmdline").read_bytes().decode("utf-8", errors="replace").lower()
                if not _gpu_chat_command(cmd):
                    continue
                if "release-window-pid" in cmd or "desktop-watchdog" in cmd:
                    continue
                env_items = (entry / "environ").read_bytes().decode("utf-8", errors="replace").split("\x00")
                emap: dict[str, str] = {}
                for kv in env_items:
                    if "=" in kv:
                        k, v = kv.split("=", 1)
                        if k in (
                            "TESOLO_STATE_HOME", "TESOLO_INSTANCE_SLOT", "TESOLO_INSTANCE_ENDPOINT",
                            "OPENAI_BASE_URL", "TESOLO_WINDOW_PID", "TESOLO_WINDOW_TOKEN",
                            "TESOLO_ALLOCATION_ID",
                        ):
                            emap[k] = v
                hh = emap.get("TESOLO_STATE_HOME", "").rstrip("/")
                if hh not in (want_hh, want_hh_raw):
                    continue
                wp_s = emap.get("TESOLO_WINDOW_PID", "").strip()
                if not wp_s.isdigit():
                    continue
                wp_i = int(wp_s)
                if wp_i in exclude_pids or not _is_live_tesolo_pid(wp_i, exclude_pids):
                    continue
                wt_s = emap.get("TESOLO_WINDOW_TOKEN", "").strip()
                wt_clean = sanitize_session_id(wt_s) if wt_s else ""
                if (wt_s and wt_s in ex_toks) or (wt_clean and wt_clean in ex_toks):
                    continue
                slot_s = emap.get("TESOLO_INSTANCE_SLOT", "").strip()
                ep = (emap.get("TESOLO_INSTANCE_ENDPOINT") or emap.get("OPENAI_BASE_URL") or "").strip().rstrip("/")
                cand_slot = colab_slot_num(slot_s, 0) or colab_slot_for_endpoint(ep)
                if cand_slot in COLAB_SLOT_NUMS:
                    env_alloc = emap.get("TESOLO_ALLOCATION_ID", "").strip()
                    cur_alloc = (slot_allocations or {}).get(cand_slot)
                    if env_alloc and cur_alloc and env_alloc != cur_alloc:
                        continue
                    slots.add(cand_slot)
            except Exception:
                continue
    except Exception:
        pass
    return slots


def _record_effective_slot(rec: dict) -> int:
    r_slot = int(rec["slot"]) if str(rec.get("slot") or "").isdigit() else 0
    if r_slot == 0:
        ep = str(rec.get("base_url") or "").strip().rstrip("/")
        r_slot = colab_slot_for_endpoint(ep)
    return r_slot


def scan_live_desktop_windows(
    state_home: Path,
    exclude_pids: set[int] | None = None,
    exclude_tokens: set[str] | None = None,
) -> list[dict]:
    """Return all live TESolo windows sharing `state_home` that currently hold Desktop (`slot == 0` / `:{DESKTOP_PORT}`)."""
    ex_pids = set(exclude_pids or set()) | {os.getpid()}
    ex_toks = {sanitize_session_id(t) for t in (exclude_tokens or set()) if t} | {str(t).strip() for t in (exclude_tokens or set()) if t}
    win_dir = state_home / "window-instances"
    token_to_slot: dict[str, tuple[int, dict]] = {}
    found: dict[str, dict] = {}

    if win_dir.is_dir():
        current = [(p, r) for p, r, past in window_records(win_dir) if not past]
        for wf, rec in current:
            if not wf.name.startswith("win-"):
                continue
            r_tok = str(rec.get("window_token") or wf.stem[4:]).strip()
            r_tok_clean = sanitize_session_id(r_tok) if r_tok else ""
            sl = -1 if rec.get("slot_released") else _record_effective_slot(rec)
            if r_tok:
                token_to_slot[r_tok] = (sl, rec)
            if r_tok_clean:
                token_to_slot[r_tok_clean] = (sl, rec)

        for wf, rec in current:
            r_wpid = int(rec["window_pid"]) if str(rec.get("window_pid") or "").isdigit() else 0
            r_tok = str(rec.get("window_token") or (wf.stem[4:] if wf.stem.startswith("win-") else "")).strip()
            r_tok_clean = sanitize_session_id(r_tok) if r_tok else ""
            if (r_wpid > 1 and r_wpid in ex_pids) or (r_tok and r_tok in ex_toks) or (r_tok_clean and r_tok_clean in ex_toks):
                continue
            if r_tok and r_tok in token_to_slot:
                eff_slot = token_to_slot[r_tok][0]
            elif r_tok_clean and r_tok_clean in token_to_slot:
                eff_slot = token_to_slot[r_tok_clean][0]
            else:
                eff_slot = -1 if rec.get("slot_released") else _record_effective_slot(rec)
            if eff_slot != 0:
                continue
            if is_simulate_mode():
                if wf.stem.startswith("win-") or bool(r_tok):
                    key = r_tok_clean or wf.stem
                    found[key] = {
                        "window_id": r_tok or wf.stem,
                        "window_pid": r_wpid,
                        "window_token": r_tok,
                        "preset_id": str(rec.get("preset_id") or ""),
                    }
            else:
                if r_wpid > 1 and _is_live_tesolo_pid(r_wpid, ex_pids):
                    key = r_tok_clean or f"pid-{r_wpid}"
                    found[key] = {
                        "window_id": r_tok or f"win-{r_wpid}",
                        "window_pid": r_wpid,
                        "window_token": r_tok,
                        "preset_id": str(rec.get("preset_id") or ""),
                    }

    if not is_simulate_mode():
        want_hh = str(state_home.resolve())
        want_hh_raw = str(state_home).rstrip("/")
        my_uid = os.getuid()
        try:
            for entry in Path("/proc").iterdir():
                if not entry.name.isdigit():
                    continue
                p = int(entry.name)
                if p <= 1 or p in ex_pids:
                    continue
                try:
                    if entry.stat().st_uid != my_uid:
                        continue
                    st_txt = (entry / "status").read_text(encoding="utf-8", errors="replace")
                    if any(ln.startswith("State:") and ("Z" in ln or "X" in ln) for ln in st_txt.splitlines()):
                        continue
                    cmd = (entry / "cmdline").read_bytes().decode("utf-8", errors="replace").lower()
                    if not _gpu_chat_command(cmd) or "release-window-pid" in cmd or "desktop-watchdog" in cmd or "gateway\x00run" in cmd or "gateway run" in cmd:
                        continue
                    env_items = (entry / "environ").read_bytes().decode("utf-8", errors="replace").split("\x00")
                    emap: dict[str, str] = {}
                    for kv in env_items:
                        if "=" in kv:
                            k, v = kv.split("=", 1)
                            if k in ("TESOLO_STATE_HOME", "TESOLO_INSTANCE_SLOT", "TESOLO_INSTANCE_ENDPOINT", "OPENAI_BASE_URL", "TESOLO_WINDOW_PID", "TESOLO_WINDOW_TOKEN"):
                                emap[k] = v
                    hh = emap.get("TESOLO_STATE_HOME", "").rstrip("/")
                    if hh not in (want_hh, want_hh_raw):
                        continue
                    wp_s = emap.get("TESOLO_WINDOW_PID", "").strip()
                    wt_s = emap.get("TESOLO_WINDOW_TOKEN", "").strip()
                    if not wp_s.isdigit():
                        continue
                    wp_i = int(wp_s)
                    if wp_i in ex_pids or not _is_live_tesolo_pid(wp_i, ex_pids):
                        continue
                    wt_clean = sanitize_session_id(wt_s) if wt_s else ""
                    if (wt_s and wt_s in ex_toks) or (wt_clean and wt_clean in ex_toks):
                        continue
                    if wt_s and wt_s in token_to_slot:
                        eff_slot = token_to_slot[wt_s][0]
                    elif wt_clean and wt_clean in token_to_slot:
                        eff_slot = token_to_slot[wt_clean][0]
                    else:
                        slot_s = emap.get("TESOLO_INSTANCE_SLOT", "").strip()
                        ep = (emap.get("TESOLO_INSTANCE_ENDPOINT") or emap.get("OPENAI_BASE_URL") or "").strip().rstrip("/")
                        if colab_slot_num(slot_s, 0) or colab_slot_for_endpoint(ep):
                            eff_slot = colab_slot_num(slot_s, 0) or colab_slot_for_endpoint(ep)
                        elif slot_s == "0" or ep.endswith(":{DESKTOP_PORT}/v1"):
                            eff_slot = 0
                        else:
                            continue
                    if eff_slot == 0:
                        key = wt_clean or f"pid-{wp_i}"
                        found.setdefault(key, {
                            "window_id": wt_s or f"win-{wp_i}",
                            "window_pid": wp_i,
                            "window_token": wt_s,
                        })
                except Exception:
                    continue
        except Exception:
            pass
    return list(found.values())


def record_desktop_slot_from_instance(state_home: Path, instance: dict, locked_cfg: dict | None = None) -> dict:
    """Persist Desktop (`slot 0`) single-weight locked state & live bound window list (Colab-style parity)."""
    prev = load_desktop_slot_state() or {}
    pid = str(instance.get("locked_preset_id") or instance.get("preset_id")
              or default_preset_id_for("desktop", normalize_model_family(instance.get("model_family")),
                                       instance_slots=instance.get("instance_slots"))
              or prev.get("locked_preset_id") or TARGET_BY_ID["desktop"]["default_preset"]).strip().lower()
    rp = resolve_preset(pid) if pid else None
    mf = normalize_model_family(instance.get("model_family") or (rp.get("model_family") if rp else DEFAULT_MODEL_FAMILY))
    pq = normalize_ple_quant(instance.get("ple_quant") or (rp.get("ple_quant") if rp else ""), mf)
    inst_slots = max(1, int(instance.get("instance_slots") or (rp.get("instance_slots") if rp else 1) or 1))
    locked_cfg = dict(locked_cfg or (preset_to_locked_config(rp) if rp is not None else {}))
    for key in (
        *_ENGINE_KEYS,
        "quant", "engram", "ple_quant", "extra_ot", "ctx", "per_instance_ctx", "output_limit", "kv_type",
        "slots", "subagents", "spawn_depth", "depth", "parent_comp", "child_comp", "instance_slots", "idle_timeout",
    ):
        if instance.get(key) is not None:
            locked_cfg[key] = instance[key]
    locked_cfg["preset_id"] = pid
    locked_cfg["backend_slots"] = locked_cfg["slots"]
    served_family = str(instance.get("model_family") or "").strip().lower()
    locked_cfg["custom_modified"] = served_family in MODEL_FAMILY_ORDER and served_family != PRIVATE_MODEL_DISABLED and not match_preset_id(locked_cfg)
    live_wins = scan_live_desktop_windows(state_home)
    wpid, wtok = _resolve_window_pid_and_token(instance)
    if (wpid or wtok) and not any(
        (wtok and str(w.get("window_token") or "") == wtok) or (wpid and int(w.get("window_pid") or 0) == int(wpid))
        for w in live_wins
    ):
        live_wins.append({
            "window_id": wtok or f"win-{wpid}",
            "window_pid": int(wpid or 0),
            "window_token": str(wtok or ""),
            "preset_id": pid,
        })
    bound_n = len(live_wins)
    state_obj = {
        "slot": 0,
        "target": "desktop",
        "port": DESKTOP_PORT,
        "active": True,
        "healthy": True,
        "model_family": served_family or mf,
        "ple_quant": pq,
        "model": str(instance.get("model") or "") or model_id_for_family(mf),
        "quant": str(instance.get("quant") or locked_cfg.get("quant") or (rp["quant"] if rp else "UD-IQ2_XS")),
        "engram": str(instance.get("engram") or locked_cfg.get("engram") or "cpu"),
        "ctx": int(instance.get("ctx") or locked_cfg.get("ctx") or (rp["ctx"] if rp else 98304)),
        "slots": int(instance.get("slots") or locked_cfg.get("slots") or (rp["slots"] if rp else 4)),
        "kv_type": str(instance.get("kv_type") or locked_cfg.get("kv_type") or "f8_e4m3"),
        "extra_ot": str(instance.get("extra_ot") or locked_cfg.get("extra_ot") or ""),
        "preset_id": pid,
        "locked_preset_id": pid,
        "locked_preset_config": locked_cfg,
        "per_instance_ctx": locked_cfg.get("per_instance_ctx"),
        "output_limit": _reply_tokens(locked_cfg, rp),
        **_engine_fields(locked_cfg),
        "idle_timeout_min": _idle_minutes("desktop",locked_cfg),
        "idle_since": time.time(),
        "instance_slots": inst_slots,
        "attached_windows": live_wins,
        "bound_windows": live_wins,
        "bound_window_count": bound_n,
        "free_instance_slots": max(0, inst_slots - bound_n),
        "updated_at": time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime()),
    }
    save_desktop_slot_state(state_obj)
    _save_desktop_json(_desktop_preference_path(state_home), locked_cfg)
    ensure_desktop_watchdog(state_home)
    return state_obj


def get_desktop_slot_status(state_home: Path) -> dict:
    """Return live Colab-parity status dict for Desktop (`slot 0`), refreshing live bound window leases."""
    st = load_desktop_slot_state()
    live_wins = scan_live_desktop_windows(state_home)
    if _use_native_local_runner() and not is_simulate_mode():
        lr = _local_runner_module()
        nst = lr.local_runner_status(include_engines=True)
        n_port = int(nst.get("port") or DESKTOP_PORT)
        n_ep = str(nst.get("endpoint_url") or f"http://127.0.0.1:{n_port}/v1")
        n_active = bool(nst.get("running") and nst.get("healthy"))
        if not n_active:
            return {
                "slot": 0,
                "target": "desktop",
                "port": n_port,
                "endpoint_url": n_ep,
                "active": False,
                "healthy": False,
                "native_local": True,
                "engine": nst.get("engine"),
                "managed": bool(nst.get("managed")),
                "detected_gpus": nst.get("gpus") or [],
                "recommended_preset": nst.get("recommended_preset"),
                "install_guidance": nst.get("install_guidance"),
                "model_family": "",
                "ple_quant": "",
                "model": "",
                "quant": "",
                "engram": "",
                "ctx": 0,
                "slots": 0,
                "kv_type": "",
                "extra_ot": "",
                "preset_id": "",
                "locked_preset_id": "",
                "locked_preset_config": None,
                "instance_slots": 0,
                "bound_windows": [],
                "bound_window_count": 0,
                "free_instance_slots": 0,
            }
        n_slots = max(1, int(nst.get("slots") or 2))
        n_ctx = int(nst.get("ctx") or 32768)
        n_model = str(nst.get("model") or "")
        n_pid = str(nst.get("preset_id") or "local-16gb")
        n_kv = str(nst.get("kv_type") or "f16")
        n_rec = nst.get("recommended_preset") if isinstance(nst.get("recommended_preset"), dict) else {}
        n_locked = {
            "preset_id": n_pid,
            "target": "desktop",
            "model_family": "local",
            "model": n_model,
            "quant": str(n_rec.get("quant") or "Q4_K_M"),
            "engram": "none",
            "ctx": n_ctx,
            "slots": n_slots,
            "instance_slots": n_slots,
            "per_instance_ctx": n_ctx // n_slots,
            "kv_type": n_kv,
            "extra_ot": "",
        }
        bound_n = len(live_wins)
        return {
            "slot": 0,
            "target": "desktop",
            "port": n_port,
            "endpoint_url": n_ep,
            "active": True,
            "healthy": True,
            "native_local": True,
            "engine": nst.get("engine"),
            "managed": bool(nst.get("managed")),
            "pid": nst.get("pid"),
            "detected_gpus": nst.get("gpus") or [],
            "gpu": nst.get("gpu"),
            "tesolo_window_count": bound_n,
            "other_system_count": 0,
            "model_family": "local",
            "ple_quant": "",
            "model": n_model,
            "model_label": n_model or str(n_rec.get("model_label") or "Local Model"),
            "quant": str(n_rec.get("quant") or "Q4_K_M"),
            "engram": "none",
            "ctx": n_ctx,
            "slots": n_slots,
            "kv_type": n_kv,
            "extra_ot": "",
            "preset_id": n_pid,
            "locked_preset_id": n_pid,
            "locked_preset_config": n_locked,
            "per_instance_ctx": n_ctx // n_slots,
            "output_limit": 8192,
            "idle_timeout_min": 0,
            "custom_modified": False,
            "instance_slots": n_slots,
            "bound_windows": live_wins,
            "bound_window_count": bound_n,
            "free_instance_slots": max(0, n_slots - bound_n),
        }
    if is_simulate_mode():
        healthy = bool(st and st.get("active"))
    else:
        healthy = desktop_health_ok()
    active = bool(healthy or (st and st.get("active") and is_simulate_mode()))
    if not active:
        return {
            "slot": 0,
            "target": "desktop",
            "port": DESKTOP_PORT,
            "endpoint_url": f"http://127.0.0.1:{DESKTOP_PORT}/v1",
            "active": False,
            "healthy": False,
            "model_family": "",
            "ple_quant": "",
            "model": "",
            "quant": "",
            "engram": "",
            "ctx": 0,
            "slots": 0,
            "kv_type": "",
            "extra_ot": "",
            "preset_id": "",
            "locked_preset_id": "",
            "locked_preset_config": None,
            "instance_slots": 0,
            "bound_windows": [],
            "bound_window_count": 0,
            "free_instance_slots": 0,
        }
    src = dict(st or {})
    if not src and live_wins:
        win_dir = state_home / "window-instances"
        for w in live_wins:
            wt = sanitize_session_id(w.get("window_token"))
            if wt and (win_dir / f"win-{wt}.json").is_file():
                rec = _read_json_file(win_dir / f"win-{wt}.json")
                if isinstance(rec, dict) and _record_effective_slot(rec) == 0:
                    src = dict(rec)
                    break
    _desk_def = TARGET_BY_ID["desktop"]["default_preset"]
    pid = str(src.get("locked_preset_id") or src.get("preset_id") or _desk_def).strip().lower()
    rp = resolve_preset(pid) if pid else resolve_preset(_desk_def)
    mf = normalize_model_family(src.get("model_family") or (rp.get("model_family") if rp else DEFAULT_MODEL_FAMILY))
    pq = normalize_ple_quant(src.get("ple_quant") or (rp.get("ple_quant") if rp else ""), mf)
    inst_slots = max(1, int(src.get("instance_slots") or (rp.get("instance_slots") if rp else 1) or 1))
    locked_cfg = src.get("locked_preset_config") if isinstance(src.get("locked_preset_config"), dict) else (
        preset_to_locked_config(rp) if rp is not None else None
    )
    publish_desktop_leases(live_wins)
    registry = fetch_desktop_registry()
    own_owner = _desktop_lease_owner()
    foreign = _foreign_lease_windows([x for x in ((registry or {}).get("leases") or [])
                                      if isinstance(x, dict) and str(x.get("owner") or "") != own_owner])
    live_wins = list(live_wins) + foreign
    bound_n = len(live_wins)
    served = desktop_served_setup(registry)
    if served.get("instance_slots"):
        inst_slots = int(served["instance_slots"])
    said = {} if is_simulate_mode() else desktop_server_model(_DESKTOP_HEALTH.get("answer"), patience=2.0)
    if said and said["model_family"] and said["model_family"] != str(src.get("model_family") or "").strip().lower():
        # The saved record is of another model than the one that runs now.
        locked_cfg = _served_desktop_config({**said, **served}, _read_json_file(_desktop_preference_path(state_home)), src)
        src, rp = dict(locked_cfg), None
        pid, mf, pq = locked_cfg["preset_id"], normalize_model_family(said["model_family"]), ""
        inst_slots = int(locked_cfg["instance_slots"])
    return {
        **desktop_slot_use(registry),
        "slot": 0,
        "target": "desktop",
        "port": DESKTOP_PORT,
        "endpoint_url": f"http://127.0.0.1:{DESKTOP_PORT}/v1",
        "active": True,
        "healthy": healthy,
        "tesolo_window_count": bound_n - len(foreign),
        "other_system_count": len(foreign),
        "model_family": said.get("model_family") or mf,
        "ple_quant": pq,
        "model": said.get("model") or str(src.get("model") or "") or model_id_for_family(mf),
        "model_label": said.get("model_label") or MODEL_FAMILIES[mf]["short"],
        "quant": str(src.get("quant") or (rp["quant"] if rp else "UD-IQ2_XS")),
        "engram": str(src.get("engram") or (rp["engram"] if rp else "cpu")),
        "ctx": int(src.get("ctx") or (rp["ctx"] if rp else 98304)),
        "slots": int(src.get("slots") or (rp["slots"] if rp else 4)),
        "kv_type": str(src.get("kv_type") or (rp["kv_type"] if rp else "f8_e4m3")),
        "extra_ot": str(src.get("extra_ot") or (rp.get("extra_ot") if rp else "") or ""),
        "preset_id": pid,
        "locked_preset_id": pid,
        "locked_preset_config": locked_cfg,
        "per_instance_ctx": (locked_cfg or {}).get("per_instance_ctx"),
        **{k: served[k] for k in ("slots", "ctx", "per_instance_ctx") if k in served},
        "output_limit": _reply_tokens(locked_cfg, src),
        **_engine_fields({**src, **(locked_cfg or {})}),
        "idle_timeout_min": _desktop_idle_minutes(src),
        "custom_modified": bool((locked_cfg or {}).get("custom_modified")),
        "instance_slots": inst_slots,
        "bound_windows": live_wins,
        "bound_window_count": bound_n,
        "free_instance_slots": max(0, inst_slots - bound_n),
    }


def maybe_stop_desktop_if_unheld(
    state_home: Path,
    *,
    exclude_pids: set[int] | None = None,
    exclude_tokens: set[str] | None = None,
    verify_stop: bool = False,
) -> dict:
    """Stop Desktop instance if no remaining live TESolo window holds Desktop (`slot == 0`)."""
    if not is_simulate_mode():
        la_p = desktop_launch_active_path()
        if la_p.is_file():
            try:
                if (time.time() - la_p.stat().st_mtime) < 300.0:
                    return {"desktop_stopped": False, "desktop_kept_shared": True, "remaining_windows": 1, "launching": True}
            except OSError:
                pass
    rem = scan_live_desktop_windows(state_home, exclude_pids=exclude_pids, exclude_tokens=exclude_tokens)
    st = load_desktop_slot_state()
    if rem:
        if isinstance(st, dict):
            inst_slots = max(1, int(st.get("instance_slots") or 1))
            st["attached_windows"] = rem
            st["bound_windows"] = rem
            st["bound_window_count"] = len(rem)
            st["free_instance_slots"] = max(0, inst_slots - len(rem))
            save_desktop_slot_state(st)
        publish_desktop_leases(rem)
        return {"desktop_stopped": False, "desktop_kept_shared": True, "remaining_windows": len(rem)}
    own_owner = _desktop_lease_owner()
    if _use_native_local_runner() and not is_simulate_mode():
        desk_was_up = verify_stop or bool(st and st.get("active")) or bool(_local_runner_module().load_state()) or desktop_health_ok()
    else:
        publish_desktop_leases([])
        if not is_simulate_mode():
            registry = fetch_desktop_registry(timeout=2.5)
            if registry is not None:
                live = _registry_live_work(registry, own_owner)
                if live["busy"]:
                    return {
                        "desktop_stopped": False,
                        "desktop_kept_shared": True,
                        "remaining_windows": max(1, len(live["foreign_leases"]) + live["scheduler_busy"] + live["active_sessions"]),
                        "held_by": live["held_by"],
                        "scheduler_busy": live["scheduler_busy"],
                        "active_sessions": live["active_sessions"],
                    }
            else:
                # Fail-CLOSED: if Desktop :{DESKTOP_PORT} is reachable/busy and /internal/leases cannot be read,
                # never stop Desktop under active leads!
                if _desktop_port_open(timeout=1.0) or desktop_health_ok(first_timeout=1.5, slow_timeout=4.0):
                    return {
                        "desktop_stopped": False,
                        "desktop_kept_shared": True,
                        "remaining_windows": 1,
                        "registry_unavailable": True,
                    }
        desk_was_up = verify_stop or bool(st and st.get("active")) or (
            (not is_simulate_mode()) and _http_ok(f"http://127.0.0.1:{DESKTOP_PORT}/health", timeout=1.2)
        )
    if not desk_was_up:
        clear_desktop_slot_state()
        return {"desktop_stopped": False, "desktop_kept_shared": False, "remaining_windows": 0}
    stop_res = stop_desktop_backend(state_home, respect_leases=True, exclude_owner=own_owner)
    if isinstance(stop_res, dict) and stop_res.get("kept_shared"):
        return {
            "desktop_stopped": False,
            "desktop_kept_shared": True,
            "remaining_windows": max(
                1,
                int(stop_res.get("foreign_lease_count") or 0)
                + int(stop_res.get("scheduler_busy") or 0)
                + int(stop_res.get("active_session_count") or 0),
            ),
            "held_by": stop_res.get("held_by") or [],
            "registry_unavailable": bool(stop_res.get("registry_unavailable")),
            "stop_result": stop_res,
        }
    return {
        "desktop_stopped": stop_confirmed(stop_res),
        "desktop_kept_shared": False,
        "remaining_windows": 0,
        "stop_result": stop_res,
    }




def ensure_desktop_watchdog(state_home: Path) -> None:
    """Ensure a single lightweight Desktop slot-0 watchdog is running while Desktop holds weights."""
    if is_simulate_mode() or _use_native_local_runner():
        return
    pid_file = colab_state_root() / "runtime" / "desktop-watchdog.pid"
    if pid_file.is_file():
        try:
            wp = int(pid_file.read_text(encoding="utf-8").strip())
            if wp > 1:
                os.kill(wp, 0)
                cmd = Path(f"/proc/{wp}/cmdline").read_bytes().decode("utf-8", errors="replace")
                if "desktop-watchdog" in cmd:
                    return
        except Exception:
            pass
    try:
        pid_file.parent.mkdir(parents=True, exist_ok=True)
        proc = subprocess.Popen(
            [sys.executable, str(Path(__file__).resolve()), "--tesolo-home", str(state_home), "--action", "desktop-watchdog"],
            stdin=subprocess.DEVNULL,
            stdout=subprocess.DEVNULL,
            stderr=subprocess.DEVNULL,
            start_new_session=True,
            close_fds=True,
        )
        pid_file.write_text(f"{proc.pid}\n", encoding="utf-8")
        os.chmod(pid_file, 0o600)
    except Exception:
        pass


def _desktop_idle_due(state: dict, health: dict, now: float) -> bool:
    """An explicit idle timeout can put a held Desktop to sleep between requests."""
    minutes = _desktop_idle_minutes(state)
    scheduler = health.get("scheduler")
    metrics = health.get("metrics")
    if not minutes or not health.get("ok") or not isinstance(scheduler, dict) or not isinstance(metrics, dict):
        return False
    if any(scheduler.get(k, 1) for k in ("active_count", "queued_interactive", "queued_bulk")):
        return False
    try:
        since = float(state["idle_since"])
        activity = float(metrics["last_inference_ts"])
    except (TypeError, ValueError, KeyError):
        return False
    return since > 0 and now - max(since, activity) >= minutes * 60


def _desktop_idle_check(state: dict) -> bool:
    if not _desktop_idle_minutes(state):
        return False
    try:
        with urllib.request.urlopen(f"http://127.0.0.1:{DESKTOP_PORT}/health", timeout=2) as response:
            health = json.load(response)
        return isinstance(health, dict) and _desktop_idle_due(state, health, time.time())
    except (OSError, ValueError):
        return False


def run_desktop_watchdog_loop(state_home: Path, grace_seconds: float = 30.0) -> dict:
    """Release unused Desktop weights after a crash or an opt-in idle period."""
    if is_simulate_mode():
        return {"ok": True, "simulated": True}
    pid_file = colab_state_root() / "runtime" / "desktop-watchdog.pid"
    try:
        pid_file.parent.mkdir(parents=True, exist_ok=True)
        pid_file.write_text(f"{os.getpid()}\n", encoding="utf-8")
        os.chmod(pid_file, 0o600)
    except Exception:
        pass
    empty_since: float | None = None
    try:
        while True:
            time.sleep(12.0)
            if desktop_launch_active_path().is_file():
                empty_since = None
                continue
            live_wins = scan_live_desktop_windows(state_home)
            publish_desktop_leases(live_wins)
            if live_wins:
                empty_since = None
                state = load_desktop_slot_state() or {}
                if (_desktop_idle_check(state) and state == load_desktop_slot_state()
                        and not desktop_launch_active_path().is_file()):
                    reg = fetch_desktop_registry(timeout=2.5)
                    own_owner = _desktop_lease_owner()
                    if reg is not None and not _registry_live_work(reg, own_owner)["busy"]:
                        # Keep the saved setup. The next turn wakes the same model via preflight.
                        result = stop_desktop_backend(state_home, respect_leases=True, exclude_owner=own_owner)
                        if (result.get("ok") or result.get("stopped")) and not result.get("kept_shared"):
                            return {"ok": True, "action": "desktop-watchdog-stopped", "reason": "idle"}
                continue
            desk_up = bool(load_desktop_slot_state()) or desktop_health_ok()
            if not desk_up:
                clear_desktop_slot_state()
                return {"ok": True, "action": "desktop-watchdog-exit", "reason": "already_stopped"}
            now = time.monotonic()
            if empty_since is None:
                empty_since = now
            elif (now - empty_since) >= grace_seconds:
                res = maybe_stop_desktop_if_unheld(state_home)
                if res.get("desktop_kept_shared"):
                    empty_since = None
                elif res.get("desktop_stopped") or not res.get("desktop_kept_shared"):
                    return {"ok": True, "action": "desktop-watchdog-stopped", **res}
    finally:
        try:
            if pid_file.is_file() and pid_file.read_text(encoding="utf-8").strip() == str(os.getpid()):
                pid_file.unlink(missing_ok=True)
        except Exception:
            pass


def _edit_unchanged_bindings(folder: Path, edits: dict) -> set[Path]:
    """Change aliases together only where the observed record is still current."""
    for _ in range(3):
        versions = _binding_revision(edits)
        changes = {path: new for path, (before, new) in edits.items()
                   if versions.get(path) and before is not None and _read_json_file(path) == before}
        if not changes:
            return set()
        try:
            _write_binding_records(folder, changes, {path: versions[path] for path in changes})
            return set(changes)
        except _WindowChanged:
            continue
    raise _WindowChanged()


def _signal_pending_window(path: Path, rec: dict) -> bool:
    """Only signal the same popup process still associated with this saved launch."""
    descriptor = None
    folder = None
    try:
        pid = int(rec.get("launcher_pid") or 0)
        start = rec.get("launcher_pid_start")
        if pid <= 1 or pid == os.getpid() or not start or not rec.get("launcher_id"):
            return False
        descriptor = os.pidfd_open(pid)
        if launch_process_start(pid) != start:
            return False
        args = Path(f"/proc/{pid}/cmdline").read_bytes().split(b"\0")
        if not any(arg.rsplit(b"/", 1)[-1] in (b"im_picker.py", b"tesolo-instance-manager")
                   for arg in args[:5]):
            return False
        folder = os.open(path.parent, os.O_RDONLY | getattr(os, 'O_DIRECTORY', 0)) if hasattr(os, 'O_DIRECTORY') else None
        (fcntl.flock if fcntl else (lambda *a, **k: None))(folder, getattr(fcntl, 'LOCK_SH', 1))
        if _read_json_file(path) != rec:
            return False
        signal.pidfd_send_signal(descriptor, signal.SIGTERM)
        return True
    except (AttributeError, OSError, ValueError, TypeError):
        return False
    finally:
        if descriptor is not None:
            os.close(descriptor)
        if folder is not None:
            os.close(folder)


def release_window_pid(state_home: Path, **options) -> dict:
    """Serialize window closes so simultaneous detachments identify the last owner."""
    options.setdefault("cutoff_ns", time.time_ns())
    if options.get("dry_run"):
        return _release_window(state_home, **options)
    root = colab_state_root()
    root.mkdir(mode=0o700, parents=True, exist_ok=True)
    with (root/".release-window.lock").open("a") as lock:
        (fcntl.flock if fcntl else (lambda *a, **k: None))(lock, getattr(fcntl, 'LOCK_EX', 2))
        return _release_window(state_home, **options)


def _release_window(
    state_home: Path,
    *,
    pid: int = 0,
    child_pid: int = 0,
    window_token: str = "",
    fallback_slot: int = 0,
    fallback_origin: str = "",
    dry_run: bool = False,
    ending_session: str | None = None,
    cutoff_ns: int = 0,
) -> dict:
    """Release GPU instance(s) owned by a closing TESolo window immediately (Colab AND Desktop).

    Shared-instance safe:
    2. Stops any Colab slot (1/2) or Desktop instance (slot 0) held by this window when NO other live TESolo
       window holds that instance.
    """
    exclude: set[int] = {os.getpid()}
    if pid > 1:
        exclude.add(int(pid))
    if child_pid > 1:
        exclude.add(int(child_pid))
    tok = str(window_token or "").strip()
    tok_clean = sanitize_session_id(tok) if tok else ""
    ex_toks: set[str] = {t for t in (tok, tok_clean) if t}

    win_dir = state_home / "window-instances"
    owned_files: list[tuple[Path, dict]] = []
    owned_sids: set[str] = set()
    owned_desktop = False
    other_live_slots: set[int] = set()
    stale_files: list[tuple[Path, dict]] = []
    cutoff_ns = cutoff_ns or time.time_ns()
    committed_slots: set[int] = set()
    committed_ids: dict[int, str] = {}
    rejoined: set[int] = set()
    candidate_slots: set[int] = set()
    released_slots: set[int] = set()
    bound_pids: set[int] = set()
    known_tokens: set[str] = set(ex_toks)
    _refresh_colab_mirror(force=True)
    runtime = colab_state_root() / "runtime"
    observed = {s: _read_json_file(runtime / f"colab-slot-{s}.json") or {} for s in COLAB_SLOT_NUMS}
    allocations = {s: observed[s].get("allocation_id") for s in COLAB_SLOT_NUMS}
    ending = ending_session is not None
    end_sid = sanitize_session_id(ending_session) if ending_session else ""
    slot_origins: dict[int, str] = {}
    pending_ids: dict[int, set[str]] = {1: set(), 2: set()}

    if win_dir.is_dir():
        for wf, rec, historical in window_records(win_dir):
            r_wpid = int(rec["window_pid"]) if str(rec.get("window_pid") or "").isdigit() else 0
            r_tok = str(rec.get("window_token") or "").strip()
            r_tok_clean = sanitize_session_id(r_tok) if r_tok else ""
            if r_wpid > 1:
                bound_pids.add(r_wpid)
            if r_tok:
                known_tokens.add(r_tok)
            if r_tok_clean:
                known_tokens.add(r_tok_clean)
            is_owned = (
                (pid > 1 and r_wpid == pid)
                or (child_pid > 1 and r_wpid == child_pid)
                or (bool(tok) and (r_tok == tok or (bool(tok_clean) and (r_tok_clean == tok_clean or wf.stem == f"win-{tok_clean}"))))
                or (end_sid and (wf.stem == end_sid or rec.get("session_id") == end_sid)
                    and (not (pid or tok) or not (r_wpid or r_tok)))
            )
            # Keep the alias and any pending launch for cleanup, but never
            # release a GPU just because an older chat once used it.
            if tok_clean and r_tok_clean and tok_clean != r_tok_clean:
                is_owned = False
            if pid > 1 and r_wpid > 1 and r_wpid not in (pid, child_pid):
                is_owned = False
            r_slot = -1 if historical else _record_effective_slot(rec)
            r_lslot = int(rec["launching_slot"]) if str(rec.get("launching_slot") or "").isdigit() else 0
            if (r_slot == 0 and rec.get("slot_released")) or (r_slot in COLAB_SLOT_NUMS and (rec.get("slot_released") or
                    (rec.get("allocation_id") and allocations[r_slot]
                     and rec["allocation_id"] != allocations[r_slot]))):
                if is_owned:
                    released_slots.add(r_slot)
                r_slot = -1
            if is_owned:
                owned_files.append((wf, rec))
                rec_sid = str(rec.get("session_id") or ("" if wf.stem.startswith("win-") else wf.stem)).strip()
                if rec_sid:
                    owned_sids.add(rec_sid)
                if r_slot == 0:
                    owned_desktop = True
                if r_slot in COLAB_SLOT_NUMS:
                    candidate_slots.add(r_slot)
                    committed_slots.add(r_slot)
                    if rec.get("allocation_id"):
                        committed_ids[r_slot] = str(rec["allocation_id"])
                    if rec.get("origin"):
                        slot_origins[r_slot] = str(rec["origin"]).strip().lower()
                if r_lslot in COLAB_SLOT_NUMS:
                    candidate_slots.add(r_lslot)
                    if rec.get("launcher_id"):
                        pending_ids[r_lslot].add(str(rec["launcher_id"]))
            else:
                if r_wpid > 1:
                    if is_simulate_mode() or _is_live_tesolo_pid(r_wpid, exclude):
                        if r_slot in COLAB_SLOT_NUMS:
                            other_live_slots.add(r_slot)
                        if r_lslot in COLAB_SLOT_NUMS:
                            other_live_slots.add(r_lslot)
                    else:
                        stale_files.append((wf, rec))
                elif is_simulate_mode() and (wf.stem.startswith("win-") or bool(r_tok)):
                    if r_slot in COLAB_SLOT_NUMS:
                        other_live_slots.add(r_slot)
                    if r_lslot in COLAB_SLOT_NUMS:
                        other_live_slots.add(r_lslot)

    # The launch environment is a fallback, never a claim on a different
    # GPU after a rebind or a verified idle release.
    if any(isinstance(rec.get("binding_committed_ns"), int) and rec["binding_committed_ns"] >= cutoff_ns
           for _, rec in owned_files):
        return {**_window_changed_result(), "rejoined_slots": sorted(candidate_slots),
                "candidate_slots": sorted(candidate_slots), "stopped_slots": [],
                "kept_shared_slots": [], "removed_window_files": [], "unverified_slots": []}
    if fallback_slot in COLAB_SLOT_NUMS and not owned_files:
        candidate_slots.add(int(fallback_slot))
        if fallback_origin and int(fallback_slot) not in slot_origins:
            slot_origins[int(fallback_slot)] = str(fallback_origin).strip().lower()
    elif fallback_slot == 0 and not candidate_slots and not released_slots and (not ending or not owned_files):
        owned_desktop = True

    other_live_slots.update(
        _scan_other_proc_colab_slots(
            state_home,
            exclude | bound_pids,
            exclude_tokens=known_tokens,
            slot_allocations=allocations,
        )
    )

    interrupted_sessions: list[str] = []

    cancelled_launchers: list[int] = []
    if not dry_run and not is_simulate_mode():
        for path, rec in owned_files:
            lpid = rec.get("launcher_pid")
            if (isinstance(lpid, int) and lpid > 1 and lpid not in exclude
                    and lpid not in cancelled_launchers and _signal_pending_window(path, rec)):
                cancelled_launchers.append(lpid)

    removed_files: list[str] = []
    kept_shared: list[int] = []
    detached_shared: list[int] = []
    stopped_slots: list[int] = []
    stop_details: dict[str, dict] = {}
    det_wid = tok or end_sid or (f"win-{pid}" if pid > 1 else "")
    for s in sorted(candidate_slots):
        if s not in COLAB_SLOT_NUMS:
            continue
        if dry_run:
            (kept_shared if s in other_live_slots else stopped_slots).append(s)
            continue
        initial = observed[s]
        marker = _read_json_file(runtime / f"launch-active-slot-{s}.json") or {}
        origin = slot_origins.get(s, "")
        remote = origin == "desktop-slot1" and s == 1 and not initial and not marker
        origin = "desktop-slot1" if remote else "surface-direct"
        manager = call_desktop_manager if remote else call_local_colab_manager
        wanted = pending_ids[s]
        launch_id = str(marker.get("launch_id") or "")
        if launch_id and launch_id in wanted:
            try:
                cancel = manager(["cancel", "--slot", str(s), "--expected-launch-id", launch_id], timeout=15)
            except (OSError, ValueError, subprocess.SubprocessError):
                cancel = None
            if not isinstance(cancel, dict) or not cancel.get("ok"):
                stop_details[str(s)] = {"origin": origin, "result": {"ok": False,
                                        "error": "Launch cancellation unconfirmed. Retry closing this window."}}
                continue
        shared = s in other_live_slots
        current = _read_json_file(runtime / f"colab-slot-{s}.json") or {}
        own_launch = bool(wanted and current.get("launch_id") in wanted)
        attachment = any(isinstance(w, dict) and (
            (det_wid and w.get("window_id") == det_wid)
            or (pid > 1 and w.get("window_pid") == pid and (not tok or w.get("window_id") in (None, "", tok)))
        ) for w in initial.get("attached_windows") or [])
        # A pending slot is a prediction, not an allocation. The launcher may
        # have claimed a different slot or another window may have won it.
        if not remote and s not in committed_slots and not own_launch and not attachment:
            released_slots.add(s)
            continue
        expected = committed_ids.get(s) or ""
        if own_launch:
            expected = str(current.get("allocation_id") or expected)
        elif attachment and not expected:
            expected = str(allocations[s] or "")
        if not remote and not current:
            if shared:
                kept_shared.append(s)
                continue
            # Missing local state does not prove the provider stopped billing.
            # Recheck the empty slot under the manager lock before remote cleanup.
            result = request_colab_stop(s, snapshot="empty")
            if result.get("allocation_changed"):
                released_slots.add(s)
                continue
            stop_details[str(s)] = {"origin": origin, "result": result}
            if stop_confirmed(result):
                stopped_slots.append(s)
            continue
        if not det_wid and pid <= 1:
            stop_details[str(s)] = {"origin": origin, "result": {"ok": False,
                                    "error": "Could not identify this window. Check Agent Launcher."}}
            continue
        det_args = ["detach", "--slot", str(s), "--before-binding-ns", str(cutoff_ns)]
        if det_wid:
            det_args.extend(["--window-id", det_wid])
        if pid > 1:
            det_args.extend(["--window-pid", str(pid)])
        if expected:
            det_args.extend(["--expected-allocation-id", expected])
        if not shared:
            det_args.append("--stop-if-last")
        try:
            result = manager(det_args, timeout=15 if shared else 75)
        except (OSError, ValueError, subprocess.SubprocessError):
            result = None
        if isinstance(result, dict) and result.get("ok") and not result.get("still_assigned"):
            if result.get("window_rejoined"):
                rejoined.add(s)
                continue
            if result.get("allocation_changed") or result.get("inactive"):
                released_slots.add(s)
                continue
            if shared or result.get("kept_shared") or result.get("bound_window_count"):
                kept_shared.append(s)
                detached_shared.append(s)
                continue
            if result.get("stopped_slot") and stop_confirmed(result.get("stop_result") or result):
                stopped_slots.append(s)
                stop_details[str(s)] = {"origin": origin, "result": result}
                continue
        stop_details[str(s)] = {"origin": origin, "result": {"ok": False,
                                "error": "Window release unconfirmed. Retry closing this window."}}

    desktop_stopped = False
    desktop_kept_shared = False
    if owned_desktop or (not ending and not is_simulate_mode() and not released_slots):
        if dry_run:
            rem_d = scan_live_desktop_windows(state_home, exclude_pids=exclude, exclude_tokens=ex_toks)
            desktop_kept_shared = len(rem_d) > 0
            desktop_stopped = not desktop_kept_shared and owned_desktop
        else:
            d_res = maybe_stop_desktop_if_unheld(state_home, exclude_pids=exclude, exclude_tokens=ex_toks)
            desktop_stopped = bool(d_res.get("desktop_stopped"))
            desktop_kept_shared = bool(d_res.get("desktop_kept_shared"))
            if desktop_stopped or d_res.get("stop_result"):
                stop_details["0"] = {"origin": "desktop", "result": d_res.get("stop_result") or {"ok": True}}

    unverified = [int(k) for k,v in stop_details.items() if not stop_confirmed(v["result"])]
    changed = False
    if not dry_run and not rejoined:
        edits = {}
        if not ending and not unverified:
            edits = {path: (rec, None) for path, rec in owned_files + stale_files}
        elif ending:
            complete = (set(stopped_slots) | set(kept_shared) | released_slots) - set(unverified)
            complete_labels = {str(i) for i in complete}
            for wf, rec in owned_files:
                slot = _record_effective_slot(rec)
                launching = rec.get("launching_slot")
                if slot not in complete and str(launching) not in complete_labels:
                    continue
                update = dict(rec)
                if slot in complete:
                    update.update(slot_released=True, released_from_slot=slot, released_reason="window detached")
                if str(launching) in complete_labels:
                    for key in _STAMP_KEYS:
                        update.pop(key, None)
                edits[wf] = (rec, update)
        try:
            processed = _edit_unchanged_bindings(win_dir, edits)
            if not ending:
                removed_files = sorted(p.name for p in processed)
            for path, _ in owned_files:
                if path in edits and path not in processed and path.exists():
                    changed = True
        except (OSError, _WindowChanged):
            changed = True
    return {
        "ok": not unverified and not changed and not (ending and rejoined),
        "rejoined_slots": sorted(rejoined),
        "window_changed": changed or bool(rejoined),
        "unverified_slots": unverified,
        "action": "release-window-pid",
        "dry_run": dry_run,
        "pid": int(pid),
        "child_pid": int(child_pid),
        "removed_window_files": removed_files,
        "interrupted_sessions": interrupted_sessions,
        "candidate_slots": sorted(candidate_slots),
        "already_released_slots": sorted(released_slots - set(stopped_slots) - set(kept_shared)),
        "kept_shared_slots": kept_shared,
        "detached_shared_slots": detached_shared,
        "stopped_slots": stopped_slots,
        "stop_details": stop_details,
        "cancelled_launchers": cancelled_launchers,
        "desktop_stopped": desktop_stopped,
        "desktop_kept_shared": desktop_kept_shared,
        "desktop_untouched": not (desktop_stopped or desktop_kept_shared),
    }


def detect_active_card_and_origin(
    state_home: Path,
    session_id: str | None = None,
    *,
    status_obj: dict | None = None,
    target_override: str | None = None,
    slot_override: int | None = None,
    origin_override: str | None = None,
    model_family_override: str | None = None,
) -> dict:
    """Detect this window's active GPU card, slot (0/1/2), base model family, active preset, and manager origin."""
    saved = load_saved_instance(state_home, session_id=session_id)
    st = status_obj if isinstance(status_obj, dict) else {}
    target = str(target_override or saved.get("target") or "desktop").strip().lower()
    if target not in TARGET_BY_ID:
        target = "desktop"
    slot = int(slot_override) if slot_override is not None else int(saved.get("slot") or (0 if target == "desktop" else 1))
    ep = str(saved.get("base_url") or "").strip().rstrip("/")
    if slot == 0 and colab_slot_for_endpoint(ep):
        slot = colab_slot_for_endpoint(ep)

    live_mf = ""
    live_pq = ""
    live_inst_slots = 0
    live_bound_count = 0
    live_bound_windows: list[dict] = []
    live_locked_pid = ""
    live_locked_cfg: dict | None = None
    live_info = {}
    origin = str(origin_override or saved.get("origin") or os.environ.get("TESOLO_INSTANCE_ORIGIN", "")).strip().lower()
    if slot == 0:
        target = "desktop"
        origin = "desktop"
        d_st = get_desktop_slot_status(state_home)
        if d_st.get("active"):
            live_info = d_st
            live_mf = str(d_st.get("model_family") or saved.get("model_family") or DEFAULT_MODEL_FAMILY)
            live_pq = str(d_st.get("ple_quant") or saved.get("ple_quant") or "")
            live_inst_slots = max(1, int(d_st.get("instance_slots") or saved.get("instance_slots") or 1))
            live_bound_count = max(0, int(d_st.get("bound_window_count") or 0))
            live_bound_windows = list(d_st.get("bound_windows") or [])
            live_locked_pid = str(d_st.get("locked_preset_id") or d_st.get("preset_id") or "").strip().lower()
            if isinstance(d_st.get("locked_preset_config"), dict):
                live_locked_cfg = d_st["locked_preset_config"]
        else:
            live_mf = str(saved.get("model_family") or DEFAULT_MODEL_FAMILY)
            live_inst_slots = max(1, int(saved.get("instance_slots") or 1))
    else:
        slots_m = normalize_colab_slots(st) if st else {}
        s_info = slots_m.get(slot) or {}
        if s_info.get("active"):
            live_info = s_info
            if s_info.get("target") in TARGET_BY_ID and not target_override:
                target = str(s_info["target"]).lower()
            if s_info.get("model_family"):
                live_mf = str(s_info["model_family"])
            if s_info.get("ple_quant"):
                live_pq = str(s_info["ple_quant"])
            live_inst_slots = max(1, int(s_info.get("instance_slots") or 1))
            live_bound_count = max(0, int(s_info.get("bound_window_count") or 0))
            live_bound_windows = list(s_info.get("bound_windows") or [])
            live_locked_pid = str(s_info.get("locked_preset_id") or s_info.get("preset_id") or "").strip().lower()
            if isinstance(s_info.get("locked_preset_config"), dict):
                live_locked_cfg = s_info["locked_preset_config"]
            origin = origin or "surface-direct"
        else:
            sr = colab_state_root()
            sf = sr / "runtime" / f"colab-slot-{slot}.json"
            if sf.is_file():
                try:
                    sd = json.loads(sf.read_text(encoding="utf-8"))
                    if isinstance(sd, dict):
                        live_info = sd
                        if sd.get("target") in TARGET_BY_ID and not target_override:
                            target = str(sd["target"]).lower()
                        if sd.get("model_family"):
                            live_mf = str(sd["model_family"])
                        elif sd.get("model"):
                            live_mf = str(sd["model"])
                        if sd.get("ple_quant"):
                            live_pq = str(sd["ple_quant"])
                        if sd.get("instance_slots"):
                            live_inst_slots = max(1, int(sd["instance_slots"]))
                        raw_aw = sd.get("attached_windows") or sd.get("bound_windows") or []
                        if isinstance(raw_aw, list):
                            live_bound_windows = [w for w in raw_aw if isinstance(w, dict)]
                            live_bound_count = len(live_bound_windows)
                        live_locked_pid = str(sd.get("locked_preset_id") or sd.get("preset_id") or "").strip().lower()
                        if isinstance(sd.get("locked_preset_config"), dict):
                            live_locked_cfg = sd["locked_preset_config"]
                    origin = origin or "surface-direct"
                except Exception:
                    pass
            origin = "surface-direct"

    raw_mf = model_family_override or live_mf or saved.get("model_family") or saved.get("model") or DEFAULT_MODEL_FAMILY
    active_mf = normalize_model_family(raw_mf)
    if not target_compatible_with_family(target, active_mf):
        active_mf = offered_family(target)
    active_pq = normalize_ple_quant(live_pq or saved.get("ple_quant"), active_mf)

    raw_pid = live_locked_pid or str(saved.get("preset_id") or "").strip().lower()
    resolved_act = resolve_preset(raw_pid) if raw_pid else None
    active_pid = resolved_act["id"] if (
        resolved_act is not None
        and resolved_act["target"] == target
        and normalize_model_family(resolved_act.get("model_family")) == active_mf
    ) else ""
    if not active_pid:
        active_pid = (
            match_preset_id({**saved, "target": target, "model_family": active_mf, "ple_quant": active_pq})
            or default_preset_id_for(target, active_mf, instance_slots=(live_inst_slots or None))
            or default_preset_id_for(target, active_mf)
            or TARGET_BY_ID[target]["default_preset"]
        )
    active_pr = resolve_preset(active_pid)
    active_inst_slots = live_inst_slots or max(1, int(
        (saved.get("instance_slots") if saved.get("target")==target else None)
        or (active_pr or {}).get("instance_slots") or 1))
    free_inst_slots = max(0, active_inst_slots - live_bound_count)

    compat_fams = compatible_families_for_target(target)
    presets_by_family = {
        mf_k: [evaluate_preset(cp) for cp in presets_for(target, mf_k)]
        for mf_k in compat_fams
    }
    return {
        "target": target,
        "slot": slot,
        "origin": origin,
        "model_family": active_mf,
        "allocation_id": live_info.get("allocation_id") if slot else None,
        "model": model_id_for_family(active_mf),
        "ple_quant": active_pq,
        "instance_slots": active_inst_slots,
        "bound_windows": live_bound_windows,
        "bound_window_count": live_bound_count,
        "free_instance_slots": free_inst_slots,
        "locked_preset_id": active_pid,
        "locked_preset_config": live_locked_cfg,
        "idle_timeout": _idle_minutes(target,live_info,live_locked_cfg,saved if saved.get("target")==target else None),
        "live_settings": {k:live_info[k] for k in (*_ENGINE_KEYS,"ctx","slots","kv_type","per_instance_ctx","output_limit","extra_ot","engram","quant")
                          if live_info.get(k) or (k=="extra_ot" and live_info.get(k)=="") or (k=="cpu_experts" and live_info.get(k) is False)},
        "valid_instance_slots": list(valid_instance_slots(target, active_mf)),
        "compatible_model_families": list(compat_fams),
        "active_preset_id": active_pid,
        "gpu_live": str(saved.get("gpu_live") or TARGET_BY_ID[target]["compact_title"]),
        "saved": saved,
        "presets": presets_by_family.get(active_mf, []),
        "presets_by_model_family": presets_by_family,
    }


def _current_model_settings(info: dict) -> dict:
    """Use live settings first. A saved preset alone cannot describe customized limits."""
    target = info["target"]
    base = resolve_preset(info["active_preset_id"])
    current = preset_params_dict(base, idle_timeout=_idle_minutes(target,info,info.get("locked_preset_config"),info.get("saved")))
    for record in (info.get("saved"), info.get("locked_preset_config"), info.get("live_settings")):
        if not record or record.get("target",target) != target:
            continue
        if record.get("model_family") and normalize_model_family(record["model_family"]) != info["model_family"]:
            continue
        for key in (*_ENGINE_KEYS,"quant","engram","ple_quant","extra_ot","ctx","per_instance_ctx","output_limit","kv_type",
                    "slots","subagents","spawn_depth","depth","parent_comp","child_comp","mmap_ple","use_mtp"):
            if record.get(key) is not None:
                current[key] = record[key]
    current["instance_slots"] = max(1,int(info.get("instance_slots") or 1))
    current["per_instance_ctx"] = _window_limit(current)
    current["custom_modified"] = not match_preset_id(current)
    return current


def execute_in_place_preset_reload(
    state_home: Path,
    preset_id: str,
    *,
    session_id: str | None = None,
    custom_params: dict | None = None,
    on_progress=None,
    on_proc=None,
    cancel_event: threading.Event | None = None,
    target_override: str | None = None,
    slot_override: int | None = None,
    origin_override: str | None = None,
    dry_run: bool = False,
    force: bool = False,
    force_vram: bool = False,
    current_info: dict | None = None,
) -> dict:
    """Apply a Pareto preset IN-PLACE on the currently running GPU card — strictly ZERO new GPU allocation."""
    try:
        _, _, starting_binding = _window_start(state_home, session_id)
    except OSError:
        return {"ok":False, "code":"WINDOW_READ_FAILED", "error":"Could not read this terminal's current connection."}
    raw_pid = str(preset_id or "").strip().lower()
    cp = resolve_preset(raw_pid)
    if cp is None:
        return {
            "ok": False,
            "code": "UNKNOWN_PRESET",
            "error": f"Unknown preset {raw_pid!r}. Available: {', '.join(list(PRESET_BY_ID.keys())[:24])}...",
        }
    pid = str(cp["id"])
    mf = normalize_model_family(cp.get("model_family"))
    pq = normalize_ple_quant(cp.get("ple_quant"), mf)
    model_id = model_id_for_family(mf)
    mf_spec = MODEL_FAMILIES[mf]
    new_inst_slots = max(1, int((custom_params or {}).get("instance_slots") or cp.get("instance_slots") or 1))
    ctx_info = current_info or detect_active_card_and_origin(
        state_home,
        session_id=session_id,
        target_override=target_override,
        slot_override=slot_override,
        origin_override=origin_override,
    )
    active_target = ctx_info["target"]
    active_slot = int(ctx_info["slot"])
    origin = ctx_info["origin"]
    prior = ctx_info.get("saved") or {}
    expected = ctx_info.get("allocation_id")
    if active_slot and _record_effective_slot(prior) == active_slot:
        expected = prior.get("allocation_id") or expected
    live_bound_count = int(ctx_info.get("bound_window_count") or 0)
    if cp["target"] != active_target:
        return {
            "ok": False,
            "code": "CARD_MISMATCH",
            "active_target": active_target,
            "preset_target": cp["target"],
            "zero_new_allocation": True,
            "error": (
                f"Preset '{pid}' is for {TARGET_BY_ID[cp['target']]['compact_title']}, "
                f"not active card {TARGET_BY_ID[active_target]['compact_title']}. "
                "Run instance-manager in a terminal to switch GPUs."
            ),
        }
    if not target_compatible_with_family(active_target, mf) and not force_vram:
        return {
            "ok": False,
            "code": "INCOMPATIBLE_TARGET",
            "active_target": active_target,
            "model_family": mf,
            "zero_new_allocation": True,
            "error": (
                f"{mf_spec['short']} is incompatible with {TARGET_BY_ID[active_target]['compact_title']}."
            ),
        }
    # Older sessions may already have more windows than their saved limit.
    # Editing the timer or request concurrency must not evict them or count as a shrink.
    old_inst_slots = int(ctx_info.get("instance_slots") or live_bound_count)
    if live_bound_count > new_inst_slots and (not custom_params or new_inst_slots < old_inst_slots) and not force:
        return {
            "ok": False,
            "code": "INSTANCE_SLOTS_BELOW_BOUND",
            "preserved_allocation": True,
            "zero_new_allocation": True,
            "slot": active_slot,
            "target": active_target,
            "preset_id": pid,
            "instance_slots": new_inst_slots,
            "bound_window_count": live_bound_count,
            "bound_windows": ctx_info.get("bound_windows") or [],
            "error": (
                f"{live_bound_count} windows are attached. Set the window count to at least "
                f"{live_bound_count} with F5 or --windows, or close extra windows."
            ),
        }

    params = preset_params_dict(cp, idle_timeout=_idle_minutes(active_target,ctx_info),
                                colab_slot=("auto" if active_slot == 0 else str(active_slot)))
    locked_cfg = preset_to_locked_config(cp)
    custom_modified = False
    if isinstance(custom_params, dict) and custom_params:
        if failure := _engine_error(params, custom_params):
            return failure
        for _k in (
            *_ENGINE_KEYS,
            "quant", "engram", "ple_quant", "extra_ot", "ctx", "per_instance_ctx", "output_limit",
            "kv_type", "slots", "subagents", "spawn_depth", "depth",
            "parent_comp", "child_comp", "mmap_ple", "use_mtp", "instance_slots", "idle_timeout",
        ):
            if custom_params.get(_k) is not None and (custom_params.get(_k) != "" or _k=="extra_ot"):
                params[_k] = custom_params[_k]
        params["instance_slots"] = new_inst_slots
        params["ctx"] = int(params["ctx"])
        params["slots"] = int(params["slots"])
        params["subagents"] = int(params["subagents"])
        params["spawn_depth"] = int(params["spawn_depth"])
        params["parent_comp"] = int(params["parent_comp"])
        params["child_comp"] = int(params["child_comp"])
        params["per_instance_ctx"] = _window_limit(params)
        pq = normalize_ple_quant(params.get("ple_quant"), mf)
        params["ple_quant"] = pq
        matched_pid = match_preset_id(params)
        if matched_pid:
            pid = matched_pid
        else:
            custom_modified = True
        locked_cfg = dict(locked_cfg)
        locked_cfg["preset_id"] = pid
        locked_cfg["custom_modified"] = custom_modified
        for _k in (
            *_ENGINE_KEYS,
            "quant", "engram", "ple_quant", "extra_ot", "ctx", "per_instance_ctx", "output_limit",
            "kv_type", "slots", "subagents", "spawn_depth", "depth",
            "parent_comp", "child_comp", "instance_slots",
        ):
            if _k in params and params[_k] is not None:
                locked_cfg[_k] = params[_k]
    locked_cfg.update(idle_timeout=params["idle_timeout"], backend_slots=params["slots"],
                      subagents_per_instance=params["subagents"])
    t_spec = TARGET_BY_ID[active_target]
    port = DESKTOP_PORT if active_slot == 0 else COLAB_SLOT_PORTS.get(active_slot, COLAB_PORT)
    base_url = f"http://127.0.0.1:{port}/v1"
    slot_tag = f" · Instance {active_slot}" if active_slot > 0 else ""
    custom_lbl_sfx = " · Custom Modified" if custom_modified else ""
    label = f"{mf_spec['short']} ({t_spec['title'].replace(' ★ Best Value', '')}{slot_tag} · {params['quant']} · {cp['label']}{custom_lbl_sfx})"

    mgr_args: list[str] = []
    if active_slot in COLAB_SLOT_NUMS:
        _wpid_now, _wtok_now = _resolve_window_pid_and_token()
        _wid_arg = _wtok_now or (sanitize_session_id(session_id) if session_id else "") or (f"win-{_wpid_now}" if _wpid_now else "")
        _eff_eng_swap = str(params.get("inference_engine") or "gguf").strip().lower()
        mgr_args = [
            "launch",
            "--target", active_target,
            "--model-family", mf,
            "--inference-engine", _eff_eng_swap,
            "--binary-channel", "stock",
            "--quant", params["quant"],
            "--engram", params["engram"],
            "--ctx", str(int(params["ctx"])),
            "--slots", str(int(params["slots"])),
            "--kv-type", params["kv_type"],
            "--idle-timeout", str(int(params.get("idle_timeout", 15))),
            "--preset-id", pid,
            "--instance-slots", str(new_inst_slots),
            "--locked-preset-config", json.dumps(locked_cfg, separators=(",", ":")),
            "--reuse-same-gpu",
            "--require-reuse",
            "--slot", str(active_slot),
            "--no-retry-on-503",
        ]
        if expected:
            mgr_args.extend(["--expected-allocation-id", str(expected)])
        if _wid_arg:
            mgr_args.extend(["--window-id", _wid_arg])
        if _wpid_now and _wpid_now > 1:
            mgr_args.extend(["--window-pid", str(_wpid_now)])
        if mf == FLASH_NEXT_MODEL_FAMILY and pq:
            mgr_args.extend(["--ple-quant", pq])
        if str(params.get("extra_ot") or "").strip():
            mgr_args.extend(["--extra-ot", str(params["extra_ot"]).strip()])
        if params.get("use_mtp") is False:
            mgr_args.append("--no-mtp")
        if force:
            mgr_args.append("--force")
        if force_vram:
            mgr_args.append("--skip-vram-preflight")

    saved_payload = {
        **_engine_fields(params),
        "target": active_target,
        "slot": active_slot,
        "origin": origin,
        "reused_allocation": True,
        "zero_new_allocation": True,
        "preset_id": pid,
        "locked_preset_id": pid,
        "custom_modified": custom_modified,
        "instance_slots": new_inst_slots,
        "per_instance_ctx": int(params.get("per_instance_ctx") or (int(params["ctx"]) // new_inst_slots)),
        "model_family": mf,
        "ple_quant": pq,
        "model": model_id,
        "supports_lora": bool(mf_spec["supports_lora"]),
        "provider_label": label,
        "base_url": base_url,
        "port": port,
        "quant": params["quant"],
        "engram": params["engram"],
        "ctx": int(params["ctx"]),
        "kv_type": params["kv_type"],
        "slots": int(params["slots"]),
        "subagents": int(params["subagents"]),
        "spawn_depth": int(params["spawn_depth"]),
        "depth": str(params["depth"]),
        "parent_comp": int(params["parent_comp"]),
        "child_comp": int(params["child_comp"]),
        "extra_ot": str(params.get("extra_ot") or ""),
        "idle_timeout": int(params.get("idle_timeout", 15)),
        "output_limit": _reply_tokens(params),
        "gpu_live": ctx_info["gpu_live"],
        "updated_at": time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime()),
    }

    estimate = evaluate_preset(params)["estimate"]
    warnings = {"critical":estimate["critical_warnings"], "possible":list(estimate["possible_warnings"])}
    if active_slot and not saved_payload["idle_timeout"]:
        warnings["possible"].append("Idle stop is off. Colab keeps billing until the last window closes.")
    if dry_run:
        saved_payload.update(ctx=estimate["effective_pool"],per_instance_ctx=estimate["per_instance_ctx"])
        return {
            "ok": True,
            "dry_run": True,
            "message": "Settings preview · no changes applied",
            "allocation_warnings": warnings,
            "action": "reloaded_in_place",
            "reused_allocation": True,
            "zero_new_allocation": True,
            "origin": origin,
            "slot": active_slot,
            "target": active_target,
            "model_family": mf,
            "ple_quant": pq,
            "model": model_id,
            "preset_id": pid,
            "instance_slots": new_inst_slots,
            "extra_ot": str(params.get("extra_ot") or ""),
            "desktop_backend_switch": active_slot == 0,
            "mgr_args": mgr_args,
            "instance": saved_payload,
        }

    backend_res: dict = {"ok": True, "reused_allocation": True}
    if active_slot == 0:
        # Local GPU slot 0: switch backend.env (QWEN4_MODEL / QWEN4_KV_TYPE / QWEN4_EXTRA_OT)
        # if differing from loaded Desktop config, verifying GGUF exists first (no-op in simulate mode).
        backend_res = apply_desktop_backend_preset(
            params,
            strict_kv=True,
            on_progress=on_progress,
            on_proc=on_proc,
            cancel_event=cancel_event,
        )
        if cancel_event is not None and cancel_event.is_set():
            return {"ok": False, "cancelled": True, "code": "CANCELLED"}
        if not backend_res.get("ok"):
            return backend_res
        if backend_res.get("ctx"):
            saved_payload["ctx"] = int(backend_res["ctx"])
        if backend_res.get("slots"):
            saved_payload["slots"] = int(backend_res["slots"])
        if backend_res.get("extra_ot") is not None and not backend_res.get("simulated"):
            saved_payload["extra_ot"] = str(backend_res["extra_ot"])
            if isinstance(locked_cfg, dict):
                locked_cfg = dict(locked_cfg, extra_ot=str(backend_res["extra_ot"]))
    elif active_slot in COLAB_SLOT_NUMS:
        reload_timeout = 900 if mf == DEEPSEEK41_MODEL_FAMILY else (600 if mf == FLASH_NEXT_MODEL_FAMILY else 360)
        if on_progress:
            swap_note = " (base-model hot-swap; ~2-4m first pull)" if mf != ctx_info.get("model_family") else " (ZERO new allocation)"
            try:
                on_progress("reusing", 12, f"Reloading {mf_spec['short']} · {cp['label']} on live Instance {active_slot} {t_spec['compact_title']}{swap_note}...", {"stage": "reusing", "pct": 12})
            except TypeError:
                on_progress("reusing", 12, f"Reloading {cp['label']} in-place on live Instance {active_slot}...")
        if origin == "desktop-slot1" and active_slot == 1:
            backend_res = call_desktop_manager(
                mgr_args,
                timeout=reload_timeout,
                on_progress=on_progress,
                on_proc=on_proc,
                cancel_event=cancel_event,
            )
        else:
            backend_res = call_local_colab_manager(
                mgr_args,
                timeout=reload_timeout,
                on_progress=on_progress,
                on_proc=on_proc,
                cancel_event=cancel_event,
            )
        if cancel_event is not None and cancel_event.is_set():
            return {"ok": False, "cancelled": True, "code": "CANCELLED"}
        if not backend_res.get("ok"):
            return backend_res
        saved_payload["gpu_live"] = backend_res.get("gpu_live") or saved_payload["gpu_live"]
        saved_payload["allocation_id"] = backend_res.get("allocation_id") or expected
        saved_payload["ctx"] = int(backend_res.get("ctx", saved_payload["ctx"]))
        saved_payload["slots"] = int(backend_res.get("slots", saved_payload["slots"]))
        _ca_sum = extract_colab_account_summary(backend_res) or load_colab_account_cache(state_home)
        if isinstance(_ca_sum, dict):
            save_colab_account_cache(state_home, _ca_sum)
            for _k in ("profile_mode", "profile", "account", "balance_cu", "free_slots", "max_assignments"):
                if _ca_sum.get(_k) is not None:
                    saved_payload[_k] = _ca_sum[_k]

    saved_payload["per_instance_ctx"] = _window_limit(saved_payload)
    w_res = save_window_instance(state_home, session_id, saved_payload, sync_slot=True,
                                 expected_binding=starting_binding)
    if not w_res.get("ok"):
        return w_res
    saved_payload["window_path"] = w_res["window_path"]
    saved_payload["session_id"] = w_res["session_id"]
    if active_slot == 0:
        record_desktop_slot_from_instance(state_home, saved_payload, locked_cfg)
    if on_progress:
        try:
            on_progress("done", 100, f"Reloaded in-place: {mf_spec['short']} · {cp['label']} on {t_spec['compact_title']}", {"stage": "done", "pct": 100})
        except TypeError:
            on_progress("done", 100, f"Reloaded in-place: {cp['label']}")
    return {
        "ok": True,
        "action": "reloaded_in_place",
        "reused_allocation": True,
        "zero_new_allocation": True,
        "origin": origin,
        "slot": active_slot,
        "target": active_target,
        "model_family": mf,
        "ple_quant": pq,
        "model": model_id,
        "preset_id": pid,
        "custom_modified": custom_modified,
        "instance_slots": new_inst_slots,
        "instance": saved_payload,
        "allocation_warnings": warnings,
        "message": "Settings updated without reloading the model." if backend_res.get("settings_only") else "Settings applied.",
        "backend": backend_res,
    }


def execute_attach_flow(
    state_home: Path,
    *,
    slot: int | str | None = None,
    session_id: str | None = None,
    replace: bool = False,
    previous_detached: bool = False,
    expected_binding=None,
    on_progress=None,
    on_proc=None,
    cancel_event: threading.Event | None = None,
) -> dict:
    """Attach this TESolo window to a live shared Colab GPU slot (1|2|auto) or Desktop (:{DESKTOP_PORT}, slot 0),
    inheriting its locked-in preset (ZERO GPU restart / 0 extra CU)."""
    try:
        wpid, wtok, binding = _window_start(state_home, session_id)
        if expected_binding is not None and binding != expected_binding:
            return _window_changed_result()
    except OSError:
        return {"ok": False, "code": "WINDOW_READ_FAILED", "error": "Could not read the current window binding."}
    wid = wtok or (sanitize_session_id(session_id) if session_id else "") or (f"win-{wpid}" if wpid else f"win-{os.getpid()}")

    prior = load_saved_instance(state_home, session_id=session_id) or {}

    def detach_previous(new_slot, receipt, instance):
        # Keep the old window attached until the new binding is on disk.
        # Releasing a different allocation that inherited its port is unsafe.
        previous = str(prior.get("slot") or "")
        if previous_detached or previous not in COLAB_SLOT_STRS or previous == str(new_slot) or prior.get("slot_released"):
            return
        detach = ["detach", "--slot", previous, "--window-id", wid]
        if wpid and wpid > 1:
            detach.extend(["--window-pid", str(wpid)])
        if prior.get("allocation_id"):
            detach.extend(["--expected-allocation-id", str(prior["allocation_id"])])
        cutoff = receipt.get("binding_committed_ns")
        if cutoff:
            detach.extend(["--before-binding-ns", str(cutoff)])
        # An acknowledgement can be lost. Retrying must never detach the
        # terminal if it has since rejoined the previous allocation.
        for _ in range(2 if cutoff and prior.get("allocation_id") else 1):
            try:
                result = call_local_colab_manager(detach, timeout=8)
            except (OSError, subprocess.SubprocessError):
                result = None
            if isinstance(result, dict) and result.get("ok"):
                return
        instance["detach_warning"] = (
            f"Agent Launcher could not confirm detaching from Colab {previous}. "
            "The new connection is saved. Check instance-manager status."
        )

    req_slot_s = str(slot if slot is not None else "").strip().lower()
    if req_slot_s in ("0", "desktop"):
        if on_progress:
            try:
                on_progress("attaching", 35, f"Joining {LOCAL_GPU_TITLE} (:{DESKTOP_PORT})...", {"stage": "attaching", "pct": 35})
            except TypeError:
                on_progress("attaching", 35, f"Joining Desktop (:{DESKTOP_PORT})...")
        def cancelled():
            return cancel_event is not None and cancel_event.is_set()

        # Joining never changes the Desktop: no settings are written, nothing is restarted and no model is chosen
        # here. Model, slots and context come from the server; a server that is loading is waited for, and a
        # stopped service is started with the settings it has.
        said, woke = None, {}
        if not is_simulate_mode():
            said = desktop_server_says()
            if said is None and not cancelled():
                ensure_surface_tunnel("desktop")
                said = desktop_server_says()
            if said is None and not cancelled():
                la_p = desktop_launch_active_path()

                def waiting(stage, pct, message, info=None):
                    try:  # keeps this computer's idle check from stopping the Desktop while it loads for us
                        la_p.parent.mkdir(parents=True, exist_ok=True)
                        la_p.write_text(json.dumps({"pid": os.getpid(), "preset_id": "", "ts": time.time()}), encoding="utf-8")
                    except OSError:
                        pass
                    if on_progress:
                        try:
                            on_progress(stage, pct, message, info or {"stage": stage, "pct": pct})
                        except TypeError:
                            on_progress(stage, pct, message)

                waiting("starting_server", 20, "The Desktop does not answer yet. Checking its model server…")
                try:
                    woke = wait_for_desktop_server(on_progress=waiting, on_proc=on_proc, cancel_event=cancel_event)
                finally:
                    try:
                        la_p.unlink(missing_ok=True)
                    except OSError:
                        pass
                if cancelled():
                    return {"ok": False, "cancelled": True, "code": "CANCELLED"}
                if not woke.get("ok"):
                    return woke
                tun_ok, port, tun_err = ensure_surface_tunnel("desktop")
                said = desktop_server_says(timeout=20.0)
                if said is None:
                    return {"ok": False, "code": "DESKTOP_UNREACHABLE",
                            "error": tun_err or "The Desktop runs, but its answer does not reach this computer. Nothing was changed."}
            if cancelled():
                return {"ok": False, "cancelled": True, "code": "CANCELLED"}
            if not said.get("model"):
                return {"ok": False, "code": "DESKTOP_MODEL_UNKNOWN",
                        "error": "The Desktop answers but does not say which model it runs. Nothing was changed."}
        d_st = get_desktop_slot_status(state_home)
        already_d = any(
            (wid and str(w.get("window_id") or w.get("window_token") or "") == wid)
            or (wpid and wpid > 1 and int(w.get("window_pid") or 0) == wpid)
            for w in (d_st.get("bound_windows") or [])
        )
        desktop_live = bool(d_st.get("active") and d_st.get("healthy"))
        if said is not None:
            if desktop_live and int(d_st.get("free_instance_slots") or 0) <= 0 and not already_d and not replace:
                return {
                    "ok": False,
                    "code": "INSTANCE_SLOTS_FULL",
                    "error": (
                        f"{LOCAL_GPU_TITLE} is at full instance capacity "
                        f"({d_st['bound_window_count']}/{d_st['instance_slots']} windows attached). "
                        "Pass --replace to join anyway, or use a Colab slot."
                    ),
                }
            locked_cfg = _served_desktop_config(said, d_st.get("locked_preset_config"),
                                                _desktop_join_preferences(state_home, prior))
            locked_pid, dp = str(locked_cfg["preset_id"]).strip().lower(), locked_cfg
        elif desktop_live:
            if int(d_st.get("free_instance_slots") or 0) <= 0 and not already_d and not replace:
                return {
                    "ok": False,
                    "code": "INSTANCE_SLOTS_FULL",
                    "error": (
                        f"{LOCAL_GPU_TITLE} is at full instance capacity "
                        f"({d_st['bound_window_count']}/{d_st['instance_slots']} windows attached to '{d_st['locked_preset_id']}'). "
                        "Pass --replace, switch Desktop to a 2-3 instance preset, or launch a Colab slot."
                    ),
                }
            _desk_def = TARGET_BY_ID["desktop"]["default_preset"]
            locked_pid = str(d_st.get("locked_preset_id") or d_st.get("preset_id") or _desk_def).strip().lower()
            locked_cfg = d_st.get("locked_preset_config") if isinstance(d_st.get("locked_preset_config"), dict) else {}
            dp = resolve_preset(locked_pid) or PRESET_BY_ID[_desk_def]
            saved_pref = {**locked_cfg, **{k: d_st[k] for k in ("ctx", "quant", "kv_type", "slots", "extra_ot") if d_st.get(k) is not None}}
        else:
            saved_pref = _desktop_join_preferences(state_home, load_saved_instance(state_home, session_id=session_id))
            pref_pid = str(saved_pref.get("preset_id") or "").strip().lower() if saved_pref.get("target") == "desktop" else ""
            dp = resolve_preset(pref_pid) or PRESET_BY_ID[TARGET_BY_ID["desktop"]["default_preset"]]
            locked_pid = dp["id"]
            if not pref_pid:
                saved_pref = {}
        port = int((said or {}).get("port") or (woke or {}).get("port") or DESKTOP_PORT)
        if said is not None:
            reused_d = not woke.get("started")
        else:  # the picker's own simulation: nothing real to ask, the saved setup stands for the server
            effective = {**dp, **{k: saved_pref[k] for k in preset_to_locked_config(dp) if saved_pref.get(k) is not None}}
            effective["backend_slots"] = effective["slots"]
            effective["per_instance_ctx"] = _window_limit(effective)
            locked_cfg = preset_to_locked_config(effective, instance_slots_override=effective["instance_slots"])
            reused_d = desktop_live

        mf = (said or {}).get("model_family") or normalize_model_family(locked_cfg.get("model_family") or dp.get("model_family"))
        pq = normalize_ple_quant(locked_cfg.get("ple_quant") or dp.get("ple_quant"), mf)
        mf_spec = MODEL_FAMILIES.get(mf) or {"short": (said or {}).get("model_label") or mf, "supports_lora": False}
        model_id = (said or {}).get("model") or model_id_for_family(mf)
        t_spec = TARGET_BY_ID["desktop"]
        inst_slots_d = max(1, int(locked_cfg.get("instance_slots") or dp.get("instance_slots") or 1))
        ctx_d = int(locked_cfg.get("ctx") or dp["ctx"])
        per_inst_ctx_d = int(locked_cfg.get("per_instance_ctx") or dp.get("per_instance_ctx") or (ctx_d // inst_slots_d))
        quant_d = str(locked_cfg.get("quant") or dp["quant"])
        label = f"{(said or {}).get('model_label') or mf_spec['short']} ({t_spec['compact_title']} · " + (
            "" if quant_d == "as served" else f"{quant_d} · ") + f"{per_inst_ctx_d:,} tokens/window)"
        saved_payload = {
            **_engine_fields(locked_cfg),
            "target": "desktop",
            "slot": 0,
            "origin": "desktop",
            "attached": True,
            "reused_allocation": reused_d,
            "zero_new_allocation": reused_d,
            "preset_id": locked_pid,
            "locked_preset_id": locked_pid,
            "instance_slots": inst_slots_d,
            "per_instance_ctx": per_inst_ctx_d,
            "output_limit": _reply_tokens(locked_cfg, dp),
            "custom_modified": mf in MODEL_FAMILY_ORDER and mf != PRIVATE_MODEL_DISABLED and not match_preset_id(locked_cfg),
            "model_family": mf,
            "ple_quant": pq,
            "model": model_id,
            "model_label": (said or {}).get("model_label") or mf_spec["short"],
            "supports_lora": bool(mf_spec["supports_lora"]),
            "provider_label": label,
            "base_url": f"http://127.0.0.1:{port}/v1",
            "port": port,
            "quant": quant_d,
            "engram": str(locked_cfg.get("engram") or dp["engram"]),
            "ctx": ctx_d,
            "kv_type": str(locked_cfg.get("kv_type") or dp["kv_type"]),
            "slots": int(locked_cfg.get("slots") or dp["slots"]),
            "subagents": int(locked_cfg.get("subagents") if locked_cfg.get("subagents") is not None else dp["subagents"]),
            "spawn_depth": int(locked_cfg.get("spawn_depth") if locked_cfg.get("spawn_depth") is not None else dp["spawn_depth"]),
            "depth": str(locked_cfg.get("depth") or dp["depth"]),
            "parent_comp": int(locked_cfg.get("parent_comp") or dp["parent_comp"]),
            "child_comp": int(locked_cfg.get("child_comp") if locked_cfg.get("child_comp") is not None else dp["child_comp"]),
            "extra_ot": str(locked_cfg.get("extra_ot") or dp.get("extra_ot") or ""),
            "idle_timeout": _idle_minutes("desktop",locked_cfg),
            "gpu_live": str((said or {}).get("gpu_label") or t_spec["compact_title"]),
            "session_name": "",
            "updated_at": time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime()),
        }
        if cancel_event is not None and cancel_event.is_set():
            return {"ok": False, "cancelled": True, "code": "CANCELLED"}
        w_res = save_window_instance(state_home, session_id, saved_payload, sync_slot=not reused_d,
                                     expected_binding=binding)
        if not w_res.get("ok"):
            return w_res
        saved_payload["window_path"] = w_res["window_path"]
        saved_payload["session_id"] = w_res["session_id"]
        d_rec = record_desktop_slot_from_instance(state_home, saved_payload, locked_cfg)
        detach_previous(0, w_res, saved_payload)
        saved_payload["bound_window_count"] = d_rec["bound_window_count"]
        saved_payload["free_instance_slots"] = d_rec["free_instance_slots"]
        if on_progress:
            try:
                on_progress("done", 100, f"Joined {label} (:{port})", {"stage": "done", "pct": 100})
            except TypeError:
                on_progress("done", 100, f"Joined Desktop (:{port})")
        return {
            "ok": True,
            "action": "attached" if reused_d else "launched",
            "attached": True,
            "zero_new_allocation": reused_d,
            "reused_allocation": reused_d,
            "slot": 0,
            "target": "desktop",
            "origin": "desktop",
            "model_family": mf,
            "ple_quant": pq,
            "model": model_id,
            "preset_id": locked_pid,
            "locked_preset_id": locked_pid,
            "locked_preset_config": locked_cfg,
            "instance_slots": inst_slots_d,
            "bound_window_count": d_rec["bound_window_count"],
            "free_instance_slots": d_rec["free_instance_slots"],
            "instance": saved_payload,
        }

    chosen_slot: int | None = None
    if req_slot_s in COLAB_SLOT_STRS:
        chosen_slot = int(req_slot_s)
    else:
        st = _join_status()
        slots_m = normalize_colab_slots(st)
        active_slots = [sn for sn in COLAB_SLOT_NUMS if slots_m[sn]["active"]]
        if not active_slots:
            return {
                "ok": False,
                "code": "SLOT_INACTIVE",
                "error": "No active Colab GPU slot is currently running to attach to.",
            }
        ready_slots = [sn for sn in active_slots if slots_m[sn]["healthy"]
                       and not slots_m[sn].get("allocated_only") and not slots_m[sn].get("launch_active")]
        if not ready_slots:
            if any(slots_m[sn].get("reconnecting") for sn in active_slots):
                return {"ok": False, "code": "SLOT_RECONNECTING",
                        "error": "Colab is reconnecting. Refresh /join-instance when the connection is ready."}
            return {
                "ok": False,
                "code": "SLOT_ALLOCATED_ONLY",
                "error": "No Colab model is ready to join yet. Check instance-manager for the current status.",
            }
        for sn in ready_slots:
            s_i = slots_m[sn]
            already = any(
                str(w.get("window_id") or "") == wid or (wpid and int(w.get("window_pid") or 0) == wpid)
                for w in (s_i.get("bound_windows") or [])
            )
            if already or int(s_i.get("free_instance_slots") or 0) > 0:
                chosen_slot = sn
                break
        if chosen_slot is None:
            if replace:
                chosen_slot = ready_slots[0]
            else:
                summary = ", ".join(
                    f"Instance {sn} ({slots_m[sn]['target']}: {slots_m[sn]['bound_window_count']}/{slots_m[sn]['instance_slots']} used)"
                    for sn in ready_slots
                )
                return {
                    "ok": False,
                    "code": "INSTANCE_SLOTS_FULL",
                    "error": f"All active Colab slots are at full instance capacity ({summary}). Pass --replace or launch another slot.",
                }

    if on_progress:
        try:
            on_progress("attaching", 30, f"Attaching window to live Instance {chosen_slot} (inheriting locked-in preset)...", {"stage": "attaching", "pct": 30})
        except TypeError:
            on_progress("attaching", 30, f"Attaching to Instance {chosen_slot}...")

    mgr_args = ["attach", "--slot", str(chosen_slot), "--window-id", wid]
    if wpid and wpid > 1:
        mgr_args.extend(["--window-pid", str(wpid)])
    if replace:
        mgr_args.append("--replace")
    res = call_local_colab_manager(
        [*mgr_args, "--check-only"],
        timeout=30,
        on_progress=on_progress,
        on_proc=on_proc,
        cancel_event=cancel_event,
    )
    if cancel_event is not None and cancel_event.is_set():
        return {"ok": False, "cancelled": True, "code": "CANCELLED"}
    if not isinstance(res, dict) or not res.get("ok"):
        return res if isinstance(res, dict) else {"ok": False, "error": "Attach failed."}

    plan = res.get("attach_plan")
    if not plan or res.get("attached"):
        return {"ok": False, "code": "SLOT_CHANGED", "error": "Could not verify this join. Refresh /join-instance."}

    # The manager can resolve a missing slot to the only other live GPU.
    # Use the resulting slot for the health check, window binding and receipt.
    resolved_slot = str(res.get("slot", chosen_slot))
    if resolved_slot not in COLAB_SLOT_STRS:
        return {"ok": False, "code": "SLOT_CHANGED", "error": "Refresh /join-instance to check the active GPU."}
    chosen_slot = int(resolved_slot)
    target = str(res.get("target") or "g4").strip().lower()
    if target not in TARGET_BY_ID:
        target = "g4"
    tun_ok, port, tun_err = ensure_surface_tunnel(target, slot=chosen_slot)
    if cancel_event is not None and cancel_event.is_set():
        return {"ok": False, "cancelled": True, "code": "CANCELLED"}
    if not tun_ok:
        return {"ok": False, "error": tun_err}

    locked_cfg = res.get("locked_preset_config") if isinstance(res.get("locked_preset_config"), dict) else {}
    locked_pid = str(res.get("locked_preset_id") or res.get("preset_id") or locked_cfg.get("preset_id") or "").strip().lower()
    resolved_p = resolve_preset(locked_pid) if locked_pid else None
    mf = normalize_model_family(res.get("model_family") or locked_cfg.get("model_family") or (resolved_p.get("model_family") if resolved_p else None))
    pq = normalize_ple_quant(res.get("ple_quant") or locked_cfg.get("ple_quant") or (resolved_p.get("ple_quant") if resolved_p else None), mf)
    model_id = str(res.get("model") or locked_cfg.get("model") or model_id_for_family(mf))
    mf_spec = MODEL_FAMILIES[mf]
    t_spec = TARGET_BY_ID[target]
    inst_slots = max(1, int(res.get("instance_slots") or locked_cfg.get("instance_slots") or (resolved_p.get("instance_slots") if resolved_p else 1) or 1))
    ctx_v = int(res.get("ctx") or locked_cfg.get("ctx") or (resolved_p["ctx"] if resolved_p else t_spec["defaults"]["ctx"]))
    per_inst_ctx = _window_limit({**(resolved_p or {}), **locked_cfg, "instance_slots":inst_slots},ctx_v)
    slots_v = int(res.get("slots") or locked_cfg.get("slots") or (resolved_p["slots"] if resolved_p else t_spec["defaults"]["slots"]))
    subagents_v = int(locked_cfg.get("subagents") if locked_cfg.get("subagents") is not None else (resolved_p["subagents"] if resolved_p else 0))
    spawn_depth_v = int(locked_cfg.get("spawn_depth") if locked_cfg.get("spawn_depth") is not None else (resolved_p["spawn_depth"] if resolved_p else (2 if subagents_v > 0 else 0)))
    depth_v = str(locked_cfg.get("depth") or (resolved_p["depth"] if resolved_p else "1"))
    parent_comp_v = int(locked_cfg.get("parent_comp") or (resolved_p["parent_comp"] if resolved_p else min(per_inst_ctx, int(ctx_v * 0.8))))
    child_comp_v = int(locked_cfg.get("child_comp") if locked_cfg.get("child_comp") is not None else (resolved_p["child_comp"] if resolved_p else 0))
    quant_v = str(locked_cfg.get("quant") or res.get("quant") or (resolved_p["quant"] if resolved_p else t_spec["defaults"]["quant"]))
    engram_v = str(locked_cfg.get("engram") or res.get("engram") or (resolved_p["engram"] if resolved_p else "cpu"))
    kv_v = str(locked_cfg.get("kv_type") or res.get("kv_type") or (resolved_p["kv_type"] if resolved_p else "f16"))
    extra_ot_v = str(locked_cfg.get("extra_ot") or res.get("extra_ot") or (resolved_p.get("extra_ot") if resolved_p else "") or "")

    p_tag = f" · {resolved_p['label']}" if resolved_p else (f" · {locked_pid}" if locked_pid else "")
    label = f"{mf_spec['short']} ({t_spec['title'].replace(' ★ Best Value', '')} · Instance {chosen_slot} · {quant_v}{p_tag} · {inst_slots} inst)"
    saved_payload = {
        "target": target,
        "slot": chosen_slot,
        "origin": "surface-direct",
        "attached": True,
        "reused_allocation": True,
        "zero_new_allocation": True,
        "preset_id": locked_pid,
        "locked_preset_id": locked_pid,
        "instance_slots": inst_slots,
        "per_instance_ctx": per_inst_ctx,
        "output_limit": _reply_tokens(locked_cfg, res, resolved_p),
        "bound_window_count": int(res.get("bound_window_count") or 1),
        "free_instance_slots": int(res.get("free_instance_slots") or 0),
        "model_family": mf,
        "ple_quant": pq,
        "model": model_id,
        "supports_lora": bool(mf_spec["supports_lora"]),
        "provider_label": label,
        "base_url": f"http://127.0.0.1:{port}/v1",
        "port": port,
        "quant": quant_v,
        "engram": engram_v,
        "ctx": ctx_v,
        "kv_type": kv_v,
        "slots": slots_v,
        "subagents": subagents_v,
        "spawn_depth": spawn_depth_v,
        "depth": depth_v,
        "parent_comp": parent_comp_v,
        "child_comp": child_comp_v,
        "extra_ot": extra_ot_v,
        "idle_timeout": _idle_minutes(target, res, locked_cfg),
        "custom_modified": bool(locked_cfg.get("custom_modified")),
        "gpu_live": str(res.get("gpu_live") or t_spec["compact_title"]),
        "session_name": str(res.get("session_name") or ""),
        "allocation_id": res.get("allocation_id"),
        "updated_at": time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime()),
    }
    if cancel_event is not None and cancel_event.is_set():
        return {"ok": False, "cancelled": True, "code": "CANCELLED"}
    # Only now reserve capacity. Recheck this exact slot under its writer
    # lock, including other joins that finished while the tunnel was opening.
    try:
        if _binding_revision(binding) != binding:
            return _window_changed_result()
    except OSError:
        return {"ok": False, "code": "WINDOW_READ_FAILED", "error": "Could not recheck the current window binding."}
    mgr_args[mgr_args.index("--slot")+1] = str(chosen_slot)
    res = call_local_colab_manager([*mgr_args, "--confirm-plan", plan], timeout=15)
    if not isinstance(res, dict) or not res.get("ok"):
        return res if isinstance(res, dict) else {"ok": False, "error": "Attach failed."}
    saved_payload.update(bound_window_count=res.get("bound_window_count",1),
                         free_instance_slots=res.get("free_instance_slots",0))
    saved = False
    try:
        if cancel_event is not None and cancel_event.is_set():
            return {"ok": False, "cancelled": True, "code": "CANCELLED"}
        w_res = save_window_instance(state_home, session_id, saved_payload, expected_binding=binding)
        saved = bool(w_res.get("ok"))
    finally:
        if not saved and res.get("attachment_id"):
            undo = ["detach", "--slot", str(chosen_slot), "--window-id", wid,
                    "--withdraw-attachment", res["attachment_id"]]
            if res.get("allocation_id"):
                undo.extend(["--expected-allocation-id", str(res["allocation_id"])])
            call_local_colab_manager(undo, timeout=15)
    if not w_res.get("ok"):
        return w_res
    saved_payload["window_path"] = w_res["window_path"]
    saved_payload["session_id"] = w_res["session_id"]
    detach_previous(chosen_slot, w_res, saved_payload)
    if chosen_slot in COLAB_SLOT_NUMS:
        maybe_stop_desktop_if_unheld(state_home)
    if on_progress:
        try:
            on_progress("done", 100, f"Attached to Instance {chosen_slot} ({saved_payload['bound_window_count']}/{inst_slots} used) · {label}", {"stage": "done", "pct": 100})
        except TypeError:
            on_progress("done", 100, f"Attached to Instance {chosen_slot}")
    # Allocation-size warnings for in-window consumers (/preset, /model <preset>): the standalone
    # TUI shows these live via the same estimate; the apply path previously returned them nowhere.
    alloc_warn: dict = {"critical": [], "possible": []}
    try:
        _est = estimate_resources(
            target, quant_v, engram_v, int(ctx_v), kv_v, int(slots_v), int(subagents_v),
            int(parent_comp_v), int(child_comp_v), str(depth_v),
            extra_ot=str(extra_ot_v or ""),
            model_family=mf, ple_quant=pq,
            instance_slots=inst_slots, per_instance_ctx=per_inst_ctx,
        )
        alloc_warn = {
            "critical": [str(w) for w in (_est.get("critical_warnings") or [])],
            "possible": [str(w) for w in (_est.get("possible_warnings") or [])],
            "risk_level": str(_est.get("risk_level") or ""),
            "quality_pct": _est.get("effective_quality_pct"),
        }
    except Exception:
        pass
    return {
        "ok": True,
        "action": "attached",
        "attached": True,
        "zero_new_allocation": True,
        "reused_allocation": True,
        "slot": chosen_slot,
        "target": target,
        "model_family": mf,
        "ple_quant": pq,
        "model": model_id,
        "preset_id": locked_pid,
        "locked_preset_id": locked_pid,
        "locked_preset_config": locked_cfg,
        "instance_slots": inst_slots,
        "bound_window_count": int(res.get("bound_window_count") or 1),
        "free_instance_slots": int(res.get("free_instance_slots") or 0),
        "instance": saved_payload,
        "backend": res,
        "allocation_warnings": alloc_warn,
    }


def execute_stop_flow(state_home: Path, slot: str, *, session_id: str | None = None, force: bool = False) -> dict:
    """A stop can take a minute. Never replace a connection selected while it was running."""
    if slot != "0":
        target = slot if slot in COLAB_SLOT_STRS else "all"
        saved = load_saved_instance(state_home, session_id=session_id)
        expected = ""
        if target != "all":
            if _record_effective_slot(saved) == int(target) and not saved.get("slot_released"):
                expected = str(saved.get("allocation_id") or "")
            if not expected:
                state = _read_json_file(colab_state_root() / "runtime" / f"colab-slot-{target}.json")
                expected = str((state or {}).get("allocation_id") or "")
        result = request_colab_stop(target, allocation_id=expected)
        confirmed = stop_confirmed(result)
        # The provider manager marks the corresponding bindings on verified release,
        # including other profiles. Never invent a Desktop binding in this terminal.
        return {"ok": confirmed, "action": "stopped" if confirmed else "unverified",
                "slot": target, "stop_result": result,
                "instance": load_saved_instance(state_home, session_id=session_id),
                **({"message":result["message"]} if result.get("message") else {}),
                **({} if confirmed else {"error": result["error"]}),
                "still_assigned": result.get("still_assigned") or []}

    folder = state_home / "window-instances"
    pid, token, _ = _window_start(state_home, session_id)
    sid = sanitize_session_id(session_id) if session_id else ""
    clean = sanitize_session_id(token) if token else ""
    records = {}
    for path, record, historical in window_records(folder, keep_aliases=True):
        if (historical or _record_effective_slot(record) != 0 or record.get("slot_released")
                or record.get("launcher_id") or record.get("launching_slot")):
            continue
        rp = str(record.get("window_pid") or "")
        rt = str(record.get("window_token") or (path.stem[4:] if path.stem.startswith("win-") else ""))
        rt = sanitize_session_id(rt) if rt else ""
        if not force:
            if (pid and rp and rp != str(pid)) or (clean and rt and rt != clean):
                continue
            if not ((pid and rp == str(pid)) or (clean and rt == clean) or (sid and path.stem == sid)):
                continue
        records[path] = record
    versions = _binding_revision(records)
    if force:
        result = stop_desktop_backend(state_home)
        release = {"desktop_stopped": stop_confirmed(result), "stop_result": result}
    else:
        release = maybe_stop_desktop_if_unheld(
            state_home, exclude_pids={pid} if pid else set(), exclude_tokens={token} if token else set(),
            verify_stop=True)
    kept = bool(release.get("desktop_kept_shared"))
    stopped = bool(release.get("desktop_stopped"))
    confirmed = "stop_result" not in release or stop_confirmed(release["stop_result"])
    remaining = int(release.get("remaining_windows") or 0)
    message = ("Desktop instance stopped and weights unloaded." if stopped
               else "Desktop instance was already stopped.")
    if kept:
        message = ("Desktop is starting. Kept the new launch running." if release.get("launching")
                   else f"Desktop is still running for {remaining} other window{'s' if remaining != 1 else ''}.")
    response = {"ok": confirmed, "action": "stopped" if confirmed else "unverified",
                "slot": "0", "desktop_stopped": stopped, "kept_shared": kept, "remaining_windows": remaining,
                "stop_result": release.get("stop_result") or {"ok": True}, "still_assigned": [],
                "message": message if confirmed else "Desktop stop unconfirmed. Retry Stop."}
    if confirmed and records and not release.get("launching"):
        try:
            if any(not versions[path] or _read_json_file(path) != rec for path, rec in records.items()):
                raise _WindowChanged()
            updates = {path: dict(rec, slot_released=True, released_from_slot=0, attached=False,
                                   released_reason="Desktop detached" if kept else "Desktop stopped",
                                   updated_at=time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime()))
                       for path, rec in records.items()}
            _write_binding_records(folder, updates, versions)
            if kept:
                response["message"] = "Desktop detached from this window. " + message
        except _WindowChanged:
            response.update(window_changed=True, message=message + " Kept the newer connection.")
        except OSError:
            response.update(ok=False, action="save_failed", message=message + " Could not save the detached state.")
    return response


def execute_detach_flow(
    state_home: Path,
    *,
    slot: int | str | None = None,
    session_id: str | None = None,
    stop_if_last: bool = False,
) -> dict:
    """Detach this TESolo window from a Colab GPU slot (optionally stopping the GPU if last window) and fall back to Desktop."""
    try:
        wpid, wtok, binding = _window_start(state_home, session_id)
    except OSError:
        return {"ok":False, "code":"WINDOW_READ_FAILED", "error":"Could not read this window's current connection."}
    saved = load_saved_instance(state_home, session_id=session_id)
    bound = _record_effective_slot(saved)
    chosen_slot = int(str(slot).strip()) if str(slot or "").strip() in COLAB_SLOT_STRS else bound
    if chosen_slot != bound:
        return {"ok": False, "slot": chosen_slot, "code": "WINDOW_NOT_ATTACHED",
                "error": f"This window is not attached to Colab instance {chosen_slot}."}
    if chosen_slot not in COLAB_SLOT_NUMS:
        return {"ok": True, "action": "detached", "slot": 0, "message": "Window is already on Desktop (no Colab slot attached)."}
    wid = wtok or (sanitize_session_id(session_id) if session_id else "") or (f"win-{wpid}" if wpid else f"win-{os.getpid()}")
    mgr_args = ["detach", "--slot", str(chosen_slot), "--window-id", wid]
    if wpid and wpid > 1:
        mgr_args.extend(["--window-pid", str(wpid)])
    if saved.get("allocation_id"):
        mgr_args.extend(["--expected-allocation-id", str(saved["allocation_id"])])
    if stop_if_last:
        mgr_args.append("--stop-if-last")
    if saved.get("slot_released"):
        res = {"ok": True, "already_released": True, "stopped_slot": False}
    else:
        res = call_local_colab_manager(mgr_args, timeout=75 if stop_if_last else 15)
    if not isinstance(res, dict) or not res.get("ok"):
        return res if isinstance(res, dict) else {"ok": False, "error": "Detach failed."}
    if res.get("window_rejoined"):
        return {**res, "detached": False,
                "message": "The window rejoined this instance. Kept the current connection."}
    if res.get("stopped_slot") and not res.get("allocation_changed"):
        stop_surface_colab_tunnel(str(chosen_slot))
    result = {
        "detached": True,
        "action": "detached",
        "slot": chosen_slot,
        "allocation_changed": bool(res.get("allocation_changed")),
        "stopped_slot": bool(res.get("stopped_slot")),
        "bound_window_count": int(res.get("bound_window_count") or 0),
        "free_instance_slots": int(res.get("free_instance_slots") or 0),
        "backend": res,
    }
    def moved():
        current = load_saved_instance(state_home, session_id=session_id)
        return (_binding_revision(binding) != binding or _record_effective_slot(current) != chosen_slot
                or current.get("allocation_id") != saved.get("allocation_id"))

    if moved():
        return {**result, "ok": True, "window_changed": True,
                "message": "Detached. The window already switched instances."}
    d_att = execute_attach_flow(state_home, slot="0", session_id=session_id, replace=True,
                                 previous_detached=True, expected_binding=binding)
    if d_att.get("ok") and isinstance(d_att.get("instance"), dict):
        return {**result, "ok": True, "instance": d_att["instance"]}
    # A failed Desktop wake must not leave a live binding to the previous
    # slot, or make that slot's custom settings appear to belong to Desktop.
    message = "Detached. " + (d_att.get("error") or "Desktop is unavailable.")
    if moved():
        return {**result, "ok": True, "window_changed": True,
                "message": "Detached. Kept the newer connection."}
    else:
        released = dict(saved, slot_released=True, released_from_slot=chosen_slot, attached=False,
                        released_reason="Window detached", updated_at=time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime()))
        written = save_window_instance(state_home, session_id, released, sync_slot=False, expected_binding=binding)
        if not written.get("ok"):
            message += " " + (written.get("error") or "Could not save the detached state.")
    return {**result, "ok": False, "code": "DESKTOP_UNAVAILABLE", "error": message}


def open_user_browser(url: str) -> None:
    """Open URL in the user's default system browser across macOS, Windows, and Linux."""
    if is_simulate_mode():
        return
    try:
        if sys.platform == "darwin":
            subprocess.Popen(["open", url], stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, start_new_session=True)
        elif sys.platform == "win32":
            os.startfile(url)  # type: ignore[attr-defined]
        else:
            env = _systemctl_env()
            env.setdefault("DISPLAY", ":0")
            env.setdefault("WAYLAND_DISPLAY", "wayland-0")
            subprocess.Popen(["xdg-open", url], env=env, stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, start_new_session=True)
    except Exception:
        pass


_STAMP_KEYS = ("launching_slot", "launcher_pid", "launcher_id", "launcher_pid_start")


def _read_json_file(path: Path) -> dict | None:
    try:
        data = json.loads(path.read_text(encoding="utf-8"))
        return data if isinstance(data, dict) else None
    except Exception:
        return None


class _LaunchStamp:
    """This window's pending-launch stamp for one direct launch or race.

    The stamp routes the slot to this window while its launch runs: closing the window then stops the
    launch and releases the VM. After a cancelled or failed launch it is removed again across BOTH
    `<sid>.json` and `win-<token>.json` only if they still belong to this launch. Preserve the
    committed route throughout, including its origin. Replacing a pending stamp permanently
    supersedes it so cancellation cannot revive that earlier launch.
    """

    def __init__(self) -> None:
        self.active = False
        self.slot = 0
        self._home: Path | None = None
        self._sid: str | None = None
        self._paths: list[Path] = []
        self._prior: dict = {}
        self._committed_ns: int | None = None
        self._lock = threading.Lock()
        self.launch_id = os.urandom(12).hex()

    def begin(self, state_home: Path, session_id: str | None, slot: int) -> dict:
        with self._lock:
            try:
                _, _, revision = _window_start(state_home, session_id)
                previous = {}
                for path, version in revision.items():
                    before = _read_json_file(path)
                    if before is None and version is not None:
                        raise OSError("Could not read the current window settings")
                    if before:
                        for key in _STAMP_KEYS:
                            before.pop(key, None)
                    previous[path] = before
                cur = load_saved_instance(state_home, session_id=session_id)
                cur["launching_slot"] = int(slot)
                cur["launcher_pid"] = os.getpid()
                cur["launcher_pid_start"] = launch_process_start(os.getpid())
                cur["launcher_id"] = self.launch_id
                out = save_window_instance(state_home, session_id, cur, expected_binding=revision)
                if not out.get("ok"):
                    return out
                self._paths = [Path(x) for x in (out.get("window_path"), out.get("window_token_path")) if x]
                self._prior = previous
                self._home, self._sid, self.slot, self.active = state_home, session_id, int(slot), True
                return out
            except (OSError, ValueError):
                self.active = False
                return {"ok": False, "code": "WINDOW_SAVE_FAILED",
                        "error": "Agent Launcher could not record the pending launch. Check disk space and permissions."}

    def _ours(self, rec: dict | None) -> bool:
        if not isinstance(rec, dict):
            return False
        try:
            return (rec.get("launcher_id") == self.launch_id and int(rec.get("launcher_pid") or 0) == os.getpid()
                    and int(rec.get("launching_slot") or 0) == self.slot)
        except (TypeError, ValueError):
            return False

    def _rewrite(self, update) -> None:
        # A newer join may have replaced just the window alias. Retry from a
        # fresh snapshot so an old chat can still lose its own pending mark.
        for _ in range(3):
            versions = _binding_revision(self._paths)
            writes = {}
            for path in versions:
                rec = _read_json_file(path)
                if self._ours(rec):
                    update(rec)
                    writes[path] = rec
            if not writes:
                return
            try:
                _write_binding_records(self._paths[0].parent, writes, {p: versions[p] for p in writes})
                return
            except _WindowChanged:
                continue
        raise _WindowChanged()

    def finish(self, home, sid, record, *, sync_slot=False, expected=None) -> dict:
        """Commit only if this terminal still owns the launch being completed."""
        with self._lock:
            try:
                if self._paths and not self.active:
                    return _window_changed_result()
                if self.active:
                    expected = _binding_revision(self._paths)
                    if not all(self._ours(_read_json_file(p)) for p in expected):
                        return _window_changed_result()
                result = save_window_instance(home, sid, record, sync_slot=sync_slot, expected_binding=expected)
            except OSError:
                return {"ok": False, "code": "WINDOW_SAVE_FAILED",
                        "error": "Agent Launcher could not save the GPU connection."}
            if result.get("ok"):
                self._committed_ns = result.get("binding_committed_ns")
                self.active = False
            return result

    def restore_reservation(self, slot: int, allocation_id: str) -> None:
        """Restore only aliases still owned by the provisional save in this dialog."""
        if not self._committed_ns or not self._prior or not allocation_id:
            return
        for _ in range(3):
            versions = _binding_revision(self._prior)
            restore = {}
            for path, before in self._prior.items():
                rec = _read_json_file(path)
                if (rec and rec.get("binding_committed_ns") == self._committed_ns
                        and rec.get("slot") == slot and rec.get("allocation_id") == allocation_id
                        and rec.get("allocated_only") and not rec.get("launching_slot")):
                    restore[path] = before
            if not restore:
                return
            try:
                _write_binding_records(self._paths[0].parent, restore, {p: versions[p] for p in restore})
                return
            except _WindowChanged:
                continue
        raise _WindowChanged()

    def follow(self, slot: int, *, cancelled: bool = False) -> None:
        """Move the stamp to the slot the launcher actually uses (an auto launch/race can land on Instance 2)."""
        with self._lock:
            if not self.active or cancelled or int(slot) == self.slot or int(slot) not in COLAB_SLOT_NUMS:
                return
            try:
                self._rewrite(lambda rec: rec.__setitem__("launching_slot", int(slot)))
                self.slot = int(slot)
            except Exception:
                pass

    def clear(self) -> None:
        with self._lock:
            if not self.active:
                return

            def _remove_pending(rec: dict) -> None:
                for k in _STAMP_KEYS:
                    rec.pop(k, None)

            try:
                self._rewrite(_remove_pending)
            except Exception:
                pass
            self.active = False


def _live_launch_marker_pid(slot: int) -> int:
    """PID of a live launcher holding Colab `slot`'s launch marker, or 0."""
    la = _read_json_file(colab_state_root() / "runtime" / f"launch-active-slot-{int(slot)}.json")
    try:
        lpid = int((la or {}).get("pid") or 0)
    except (TypeError, ValueError):
        lpid = 0
    return lpid if launch_pid_matches(la) else 0


def verify_cancelled_launch_release(
    cancel_res: dict | None,
    *,
    slot: int,
    target: str | list[str],
) -> dict:
    """After a cancelled Colab launch/race, confirm that any VM it may hold on `slot` is released.

    Compatible with BOTH v5 (`manager_result["release"]` synchronous verified stop) AND v6 (`_handoff_release`
    detached `release-launch-vm`):
    - Uses the launcher's own `release` report when confirmed.
    - Otherwise inspects `colab-slot-<N>.json` (never touching another live launcher's slot or a ready/reused
      VM owned by another window): if `rec` is our unfinished guard record (or `release_requested` by our
      `mgr_pid`) or absent when the launcher could not report, runs `stop --slot N` to verify release.
    - If `rec` belongs to an existing ready/other VM, leaves it untouched and reports `confirmed=True, kept_vm=...`.
    """
    out: dict = {"slot": int(slot or 0), "confirmed": False, "source": "none", "detail": ""}
    mres = (cancel_res or {}).get("manager_result") if isinstance(cancel_res, dict) else None
    rel = mres.get("release") if isinstance(mres, dict) else None
    reported = isinstance(rel, dict)
    if reported:
        out.update(
            source="launcher",
            confirmed=bool(rel.get("confirmed")),
            held_vm=bool(rel.get("held_vm")),
            session_name=str(rel.get("session_name") or ""),
            kept_vm=str(rel.get("kept_vm") or ""),
            still_assigned=list(rel.get("still_assigned") or []),
        )
        if out["confirmed"]:
            return out
    s = int(slot or 0)
    if s not in COLAB_SLOT_NUMS:
        out["detail"] = "the launch had not reported its slot"
        return out
    mgr_pid = int((cancel_res or {}).get("manager_pid") or 0) if isinstance(cancel_res, dict) else 0
    launch_id = str((cancel_res or {}).get("manager_launch_id") or "") if isinstance(cancel_res, dict) else ""
    other = _live_launch_marker_pid(s)
    if other and other != mgr_pid:
        out["source"] = "changed"
        out["detail"] = f"another live launcher (pid {other}) holds Instance {s}"
        return out
    targets_norm = (
        [str(t).strip().lower() for t in target if str(t).strip()]
        if isinstance(target, (list, tuple, set))
        else ([str(target).strip().lower()] if str(target or "").strip() else [])
    )
    own_names = {f"tesolo-qwen4-s{s}-{t}" for t in targets_norm}
    rec = _read_json_file(colab_state_root() / "runtime" / f"colab-slot-{s}.json")
    if rec is None:
        own = not reported
    else:
        rr = rec.get("release_requested") if isinstance(rec.get("release_requested"), dict) else None
        try:
            rr_pid = int((rr or {}).get("pid") or 0)
        except (TypeError, ValueError):
            rr_pid = 0
        rec_name = str(rec.get("session_name") or "")
        guard_shaped = (
            bool(rec.get("allocated_only"))
            and not rec.get("attached_windows")
            and (launch_id or not str(rec.get("gpu_live") or ""))
            and (rec_name in own_names if own_names else rec_name.startswith(f"tesolo-qwen4-s{s}-"))
        )
        same_launch = str(rec.get("launch_id") or "") == launch_id
        own = (guard_shaped and same_launch) or (rr is not None and mgr_pid > 1 and rr_pid == mgr_pid)
        if guard_shaped and not same_launch and not own:
            out.update(source="changed", detail="Another launch owns this reservation.")
            return out
    if not own:
        if rec is not None:
            kept_name = str(rec.get("session_name") or rec.get("target") or "existing")
            out.update(
                source="kept",
                confirmed=True,
                kept_vm=kept_name,
                detail=f"Instance {s} keeps a VM this launch did not start ({kept_name}); left as it is",
            )
        else:
            out.update(confirmed=True, detail="the slot record was cleared by a confirmed stop")
        return out
    args = ["stop", "--slot", str(s), "--cancelled-snapshot", launch_snapshot(rec),
            "--cancelled-pid", str(mgr_pid)]
    if rec and rec.get("allocation_id"):
        args.extend(["--expected-allocation-id", str(rec["allocation_id"])])
    st_res = call_local_colab_manager(args, timeout=CANCEL_VERIFY_STOP_TIMEOUT_S)
    if isinstance(st_res, dict) and (st_res.get("allocation_changed") or st_res.get("activity_resumed")):
        out.update(source="changed", detail="Slot changed before cleanup.")
        return out
    ok_res = isinstance(st_res, dict) and not st_res.get("error") and st_res.get("ok", True) is not False
    still = list(st_res.get("still_assigned") or []) if isinstance(st_res, dict) else []
    out.update(
        source="helper-stop",
        confirmed=bool(ok_res and not still),
        stopped_sessions=list(st_res.get("stopped_sessions") or []) if isinstance(st_res, dict) else [],
        still_assigned=still,
        detail="" if ok_res else str((st_res or {}).get("error") or "stop returned no result")[:200],
    )
    return out


# How long a race waits after Google refuses one more GPU for the account; grows to twice this.
LIMIT_RETRY_SECONDS = 30


def cancelled_launch_toast(res: dict | None) -> str:
    """Honest toast for a cancelled launch/race: claims 0 Colab sessions left only when a stop confirmed it."""
    rel = (res or {}).get("release") if isinstance(res, dict) else None
    if not isinstance(rel, dict):
        return "Cancelled."
    s = rel.get("slot") or "?"
    if rel.get("source") == "preset":
        if rel.get("confirmed"):
            return f"Cancelled. Released the unused reservation on Instance {s}."
        return "Cancelled. " + str(rel.get("detail") or "Check Agent Launcher before retrying.")
    if rel.get("source") == "changed":
        return f"Cancelled. Instance {s} changed during cleanup. Its current allocation was left alone."
    if rel.get("confirmed"):
        if rel.get("kept_vm"):
            return f"Cancelled — the Instance {s} VM that was already running is kept."
        if rel.get("held_vm") or rel.get("source") == "helper-stop" or rel.get("stopped_sessions"):
            return f"Cancelled. GPU release verified for Instance {s}."
        return "Cancelled — this launch had not started a Colab VM."
    still = ", ".join(str(x) for x in (rel.get("still_assigned") or [])[:2])
    detail = still or str(rel.get("detail") or "")
    return (
        f"Cancelled — GPU release on Instance {s} NOT confirmed yet ({detail[:80]}); "
        "its watchdog keeps retrying the stop every 30 s."
    )


def _reservation_save_failure(failure: dict, provisional: dict) -> dict:
    """Undo only a fresh reservation that remained unused after a failed save."""
    slot = provisional["slot"]
    allocation = str(provisional.get("allocation_id") or "")
    release = {}
    if allocation and slot in COLAB_SLOT_NUMS:
        try:
            release = call_local_colab_manager(
                ["stop", "--slot", str(slot), "--expected-allocation-id", allocation, "--unused-reservation"],
                timeout=CANCEL_VERIFY_STOP_TIMEOUT_S,
            ) or {}
        except (OSError, subprocess.SubprocessError):
            release = {}
    confirmed = stop_confirmed(release)
    if confirmed:
        note = f"Unused reservation on Colab {slot} released."
    elif release.get("allocation_changed") or release.get("activity_resumed"):
        note = f"Colab {slot} changed during setup. The current allocation was left alone."
    else:
        note = f"Could not confirm release of Colab {slot}. Check instance-manager status. Usage may continue."
    return {**failure, "ok": False, "slot": slot, "allocated_only": True, "release_confirmed": confirmed,
            "error": (failure.get("error") or "Could not save the reservation.") + " " + note}


def _release_preset_reservation(win_slot: int, allocation_id: str, reservation: _LaunchStamp | None) -> dict:
    """Discard a still-unused reservation and restore this window's prior settings."""
    if not allocation_id or win_slot not in COLAB_SLOT_NUMS:
        return {"ok": False, "error": "Cannot verify this reservation. Refresh Agent Launcher to check the slot."}
    current = _read_json_file(colab_state_root() / "runtime" / f"colab-slot-{win_slot}.json")
    if (not current or current.get("allocation_id") != allocation_id
            or not current.get("allocated_only") or current.get("attached_windows")):
        return {"ok": False, "allocation_changed": True,
                "error": "The reservation has changed. Kept the current instance."}
    stopped = request_colab_stop(win_slot, allocation_id=allocation_id, snapshot=launch_snapshot(current))
    if not stop_confirmed(stopped):
        return stopped
    if reservation is not None:
        try:
            reservation.restore_reservation(win_slot, allocation_id)
        except (_WindowChanged, OSError):
            return {"ok": False, "released": True,
                    "error": "GPU released. Could not restore this window's prior settings. Reconnect in Agent Launcher."}
    return stopped


def _cancel_race_winner(winner: dict, reservation: _LaunchStamp | None = None) -> dict:
    """The manager may have finished just before the cancellation reached it."""
    slot = int(winner.get("slot") or 0)
    stop = _release_preset_reservation(slot, str(winner.get("allocation_id") or ""), reservation)
    release = {"slot": slot, "confirmed": stop_confirmed(stop),
               "source": "changed" if stop.get("allocation_changed") else "preset",
               "detail": stop.get("error") or ""}
    return {"ok": False, "cancelled": True, "code": "CANCELLED", "slot": slot, "release": release}


def execute_race_flow(
    state_home: Path,
    targets: list[str],
    *,
    colab_slot: str = "auto",
    idle_timeout: int = 15,
    on_progress=None,
    on_proc=None,
    cancel_event: threading.Event | None = None,
    session_id: str | None = None,
    simulate_race: bool = False,
    model_family: str = DEFAULT_MODEL_FAMILY,
    reservation: _LaunchStamp | None = None,
    account: str = "",
) -> dict:
    """Race one or more Colab GPU targets via `colab_manager.py race` (first winner locks,
    ties auto-unassigned). Stamps pending ownership into `window-instances/<sid>.json` so closing
    the TESolo window mid-race immediately stops the racer and unassigns any VM (#307)."""
    if simulate_race or is_simulate_mode():
        enable_simulate_mode(state_home)
        simulate_race = True
    mf = normalize_model_family(model_family)
    colab_only = [t["id"] for t in TARGETS if t["id"] != "desktop"]
    ordered = [tid for tid in colab_only if tid in {str(x).strip().lower() for x in targets}]
    if mf != DEFAULT_MODEL_FAMILY:
        ordered = [tid for tid in ordered if target_compatible_with_family(tid, mf)]
    if not ordered:
        return {
            "ok": False,
            "error": "Select at least one Colab GPU target to race.",
        }
    req_slot = str(colab_slot or "auto").strip().lower()
    if req_slot not in ("auto", *COLAB_SLOT_STRS):
        req_slot = "auto"

    if req_slot in COLAB_SLOT_STRS:
        _pend_slot = int(req_slot)
    else:
        _sr_check = colab_state_root()
        _s1_busy = (
            (_sr_check / "runtime" / "colab-slot-1.json").is_file()
            or _live_launch_marker_pid(1)
        )
        _pend_slot = 2 if _s1_busy else 1
    _wpid_now, _wtok_now = _resolve_window_pid_and_token()
    _stamp = reservation or _LaunchStamp()
    if reservation is not None or _wpid_now or _wtok_now or session_id:
        pending = _stamp.begin(state_home, session_id, _pend_slot)
        if not pending["ok"]:
            return pending
    if on_progress is not None or _stamp.active:
        _user_race_prog = on_progress

        def on_progress(stage, pct, msg, info=None, _user_race_prog=_user_race_prog):  # noqa: F811
            if isinstance(info, dict):
                _sl = info.get("slot") or (info.get("raw") or {}).get("slot") if isinstance(info.get("raw"), dict) else info.get("slot")
                if str(_sl) in COLAB_SLOT_STRS:
                    _stamp.follow(int(_sl), cancelled=bool(cancel_event is not None and cancel_event.is_set()))
            if _user_race_prog is None:
                return
            if info is None:
                _user_race_prog(stage, pct, msg)
            else:
                try:
                    _user_race_prog(stage, pct, msg, info)
                except TypeError:
                    _user_race_prog(stage, pct, msg)

    mgr_args = [
        "race",
        "--targets", ",".join(ordered),
        "--slot", req_slot,
        "--idle-timeout", str(int(idle_timeout)),
    ]
    if account:
        mgr_args.extend(["--profile", account])
    if simulate_race:
        mgr_args.append("--test-simulate-race")

    res = call_local_colab_manager(
        mgr_args,
        launch_id=_stamp.launch_id,
        timeout=None,
        on_progress=on_progress,
        on_proc=on_proc,
        cancel_event=cancel_event,
    )
    if cancel_event is not None and cancel_event.is_set():
        rel_slot = _stamp.slot or (int(req_slot) if req_slot in COLAB_SLOT_STRS else 0)
        mres = res.get("manager_result") if isinstance(res, dict) else None
        winner = mres if isinstance(mres,dict) else res
        if isinstance(winner,dict) and winner.get("ok") and winner.get("allocation_id"):
            _stamp.clear()
            return _cancel_race_winner(winner)
        if isinstance(mres, dict) and str(mres.get("slot") or "") in COLAB_SLOT_STRS:
            rel_slot = int(mres["slot"])
        release = verify_cancelled_launch_release(res if isinstance(res, dict) else None, slot=rel_slot, target=ordered)
        _stamp.clear()
        return {"ok": False, "cancelled": True, "code": "CANCELLED", "slot": rel_slot, "release": release}
    if not isinstance(res, dict) or not res.get("ok"):
        _stamp.clear()
        return res if isinstance(res, dict) else {"ok": False, "error": "GPU race failed."}

    win_slot = int(res.get("slot") or _pend_slot)
    win_target = str(res.get("target") or ordered[0]).strip().lower()
    win_port = COLAB_SLOT_PORTS.get(win_slot, COLAB_PORT)
    win_mf = mf if mf in compatible_families_for_target(win_target) else offered_family(win_target)
    win_def_pid = default_preset_id_for(win_target, win_mf) or TARGET_BY_ID.get(win_target, {}).get("default_preset", "")
    provisional = {
        "target": win_target,
        "allocation_id": res.get("allocation_id") or "",
        "slot": win_slot,
        "origin": "surface-direct",
        "allocated_only": True,
        "reused_allocation": False,
        "preset_id": win_def_pid,
        "model_family": win_mf,
        "ple_quant": normalize_ple_quant(PRESET_BY_ID[win_def_pid].get("ple_quant") if win_def_pid in PRESET_BY_ID else "", win_mf),
        "model": model_id_for_family(win_mf),
        "base_url": f"http://127.0.0.1:{win_port}/v1",
        "port": win_port,
        "gpu_live": res.get("gpu_live") or TARGET_BY_ID.get(win_target, {}).get("compact_title", win_target),
        "session_name": res.get("session_name") or "",
        "profile": res.get("profile") or "",
        "account": res.get("account") or "",
        "updated_at": time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime()),
    }
    saved = _stamp.finish(state_home, session_id, provisional)
    if not saved.get("ok"):
        _stamp.clear()
        return _reservation_save_failure(saved, provisional)
    if cancel_event is not None and cancel_event.is_set():
        return _cancel_race_winner(provisional, _stamp)
    res["model_family"] = win_mf
    res["model"] = model_id_for_family(win_mf)
    return res


def execute_winner_bootstrap(
    state_home: Path,
    winner: dict,
    preset_id: str,
    *,
    idle_timeout: int = 15,
    params_override: dict | None = None,
    on_progress=None,
    on_proc=None,
    cancel_event: threading.Event | None = None,
    session_id: str | None = None,
    simulate_reuse: bool = False,
    force_vram: bool = False,
) -> dict:
    """Bootstrap the selected model/setup onto the already-allocated winning Colab VM using
    `launch --reuse-same-gpu --slot <N>` (strictly ZERO new GPU allocation)."""
    if simulate_reuse or is_simulate_mode():
        enable_simulate_mode(state_home)
        simulate_reuse = True
    try:
        _, _, starting_binding = _window_start(state_home, session_id)
    except OSError:
        return {"ok":False, "code":"WINDOW_READ_FAILED", "error":"Could not read this terminal's current connection."}
    raw_pid = str(preset_id or "").strip().lower()
    win_target = str(winner.get("target") or "").strip().lower()
    win_slot = int(winner.get("slot") or 1)
    ov_ok = (
        isinstance(params_override, dict)
        and str(params_override.get("target") or win_target).strip().lower() == win_target
    )
    ov_mf = (
        normalize_model_family(params_override.get("model_family"))
        if (ov_ok and params_override.get("model_family"))
        else None
    )
    ov_inst = (
        max(1, int(params_override.get("instance_slots") or 1))
        if (ov_ok and params_override.get("instance_slots"))
        else None
    )
    cp = resolve_preset(raw_pid) if raw_pid else None
    if cp is None and ov_ok:
        fb_mf = ov_mf if ov_mf in compatible_families_for_target(win_target) else offered_family(win_target)
        fb_pid = (
            default_preset_id_for(win_target, fb_mf, instance_slots=ov_inst)
            or default_preset_id_for(win_target, fb_mf)
            or TARGET_BY_ID.get(win_target, {}).get("default_preset", "")
        )
        cp = resolve_preset(fb_pid)
    if cp is None:
        return {"ok": False, "error": f"Unknown preset: {raw_pid!r}"}
    pid = str(cp["id"])
    mf = normalize_model_family(ov_mf or cp.get("model_family"))
    if mf not in compatible_families_for_target(win_target):
        mf = offered_family(win_target)
    pq = normalize_ple_quant(
        (params_override.get("ple_quant") if (ov_ok and params_override.get("ple_quant")) else cp.get("ple_quant")),
        mf,
    )
    model_id = model_id_for_family(mf)
    mf_spec = MODEL_FAMILIES[mf]
    inst_slots = max(1, int(ov_inst or cp.get("instance_slots") or 1))
    if cp["target"] != win_target:
        return {
            "ok": False,
            "code": "CARD_MISMATCH",
            "error": f"Preset {pid!r} is for {cp['target']}, not winning card {win_target}.",
        }
    eff_idle = _idle_minutes(win_target, params_override if ov_ok else None, {"idle_timeout":idle_timeout})
    params = preset_params_dict(cp, idle_timeout=eff_idle, colab_slot=str(win_slot))
    params["model_family"] = mf
    params["instance_slots"] = inst_slots
    locked_cfg = preset_to_locked_config(cp, instance_slots_override=inst_slots)
    if ov_ok and normalize_model_family(cp.get("model_family")) == mf:
        for _k in (
            *_ENGINE_KEYS,
            "quant", "engram", "ple_quant", "extra_ot", "ctx", "per_instance_ctx", "output_limit",
            "kv_type", "slots", "subagents", "spawn_depth", "depth",
            "parent_comp", "child_comp", "mmap_ple", "use_mtp",
        ):
            if params_override.get(_k) is not None and params_override.get(_k) != "":
                params[_k] = params_override[_k]
        if mf == FLASH_NEXT_MODEL_FAMILY:
            params["engram"] = "cpu"
        params["per_instance_ctx"] = _window_limit(params)
        pq = normalize_ple_quant(params.get("ple_quant"), mf)
        params["ple_quant"] = pq
        matched_pid = match_preset_id(params)
        if matched_pid:
            pid = matched_pid
        locked_cfg = dict(locked_cfg)
        locked_cfg["preset_id"] = pid
        locked_cfg["model_family"] = mf
        locked_cfg["model"] = model_id
        locked_cfg["instance_slots"] = inst_slots
        for _k in (
            *_ENGINE_KEYS,
            "quant", "engram", "ple_quant", "extra_ot", "ctx", "per_instance_ctx", "output_limit",
            "kv_type", "slots", "subagents", "spawn_depth", "depth",
            "parent_comp", "child_comp",
        ):
            if _k in params and params[_k] is not None:
                locked_cfg[_k] = params[_k]
    locked_cfg.update(idle_timeout=eff_idle, backend_slots=params["slots"],
                      subagents_per_instance=params["subagents"],custom_modified=not match_preset_id(params))
    _wpid_now, _wtok_now = _resolve_window_pid_and_token()
    _wid_arg = _wtok_now or (sanitize_session_id(session_id) if session_id else "") or (f"win-{_wpid_now}" if _wpid_now else "")
    _eff_eng_win = str(params.get("inference_engine") or "gguf").strip().lower()
    mgr_args = [
        "launch",
        "--target", win_target,
        "--model-family", mf,
        "--inference-engine", _eff_eng_win,
        "--binary-channel", "stock",
        "--quant", params["quant"],
        "--engram", params["engram"],
        "--ctx", str(int(params["ctx"])),
        "--slots", str(int(params["slots"])),
        "--kv-type", params["kv_type"],
        "--idle-timeout", str(int(params.get("idle_timeout", 15))),
        "--preset-id", pid,
        "--instance-slots", str(inst_slots),
        "--locked-preset-config", json.dumps(locked_cfg, separators=(",", ":")),
        "--reuse-same-gpu",
        "--require-reuse",
        "--slot", str(win_slot),
        "--no-retry-on-503",
    ]
    if (params_override or {}).get("te_orch"):
        mgr_args.append("--te-orch")
    if winner.get("allocation_id"):
        mgr_args.extend(["--expected-allocation-id", str(winner["allocation_id"])])
    if _wid_arg:
        mgr_args.extend(["--window-id", _wid_arg])
    if _wpid_now and _wpid_now > 1:
        mgr_args.extend(["--window-pid", str(_wpid_now)])
    if mf == FLASH_NEXT_MODEL_FAMILY and pq:
        mgr_args.extend(["--ple-quant", pq])
    if str(params.get("extra_ot") or "").strip():
        mgr_args.extend(["--extra-ot", str(params["extra_ot"]).strip()])
    if params.get("use_mtp") is False:
        mgr_args.append("--no-mtp")
    if simulate_reuse:
        mgr_args.append("--test-simulate-reuse")
    if force_vram:
        mgr_args.append("--skip-vram-preflight")

    res = call_local_colab_manager(
        mgr_args,
        timeout=None,
        on_progress=on_progress,
        on_proc=on_proc,
        cancel_event=cancel_event,
    )
    if cancel_event is not None and cancel_event.is_set():
        return {"ok": False, "cancelled": True, "code": "CANCELLED"}
    if not isinstance(res, dict) or not res.get("ok"):
        return res if isinstance(res, dict) else {"ok": False, "error": "Winner bootstrap failed."}

    port = COLAB_SLOT_PORTS.get(win_slot, COLAB_PORT)
    if not simulate_reuse:
        if on_progress:
            try:
                on_progress("surface_tunnel", 95, f"Verifying Surface-direct Instance {win_slot} proxy & binding window...", {"stage": "surface_tunnel", "pct": 95})
            except TypeError:
                on_progress("surface_tunnel", 95, f"Verifying Instance {win_slot} proxy...")
        tun_ok, port, tun_err = ensure_surface_tunnel(win_target, slot=win_slot)
        if cancel_event is not None and cancel_event.is_set():
            return {"ok": False, "cancelled": True, "code": "CANCELLED"}
        if not tun_ok:
            return {"ok": False, "error": tun_err}

    t_spec = TARGET_BY_ID[win_target]
    base_url = f"http://127.0.0.1:{port}/v1"
    label = f"{mf_spec['short']} ({t_spec['title'].replace(' ★ Best Value', '')} · Instance {win_slot} · {params['quant']} · {cp['label']})"
    actual_ctx = int(res.get("ctx", params["ctx"]))
    actual_parent_comp = int(params["parent_comp"])
    saved_payload = {
        "target": win_target,
        "slot": win_slot,
        "allocation_id": res.get("allocation_id") or winner.get("allocation_id"),
        "origin": "surface-direct",
        "reused_allocation": True,
        "zero_new_allocation": True,
        "raced": True,
        "preset_id": pid,
        "locked_preset_id": pid,
        "instance_slots": inst_slots,
        "per_instance_ctx": _window_limit(params,actual_ctx),
        "custom_modified": not match_preset_id(params),
        "model_family": mf,
        "ple_quant": pq,
        "model": model_id,
        "supports_lora": bool(mf_spec["supports_lora"]),
        "provider_label": label,
        "base_url": base_url,
        "port": port,
        "quant": res.get("quant", params["quant"]),
        "engram": res.get("engram", params["engram"]),
        "ctx": actual_ctx,
        "kv_type": res.get("kv_type", params["kv_type"]),
        "slots": int(res.get("slots", params["slots"])),
        "subagents": int(params["subagents"]),
        "spawn_depth": int(params["spawn_depth"]),
        "depth": str(params["depth"]),
        "parent_comp": actual_parent_comp,
        "child_comp": int(params["child_comp"]),
        "idle_timeout": int(params.get("idle_timeout", 15)),
        "output_limit": _reply_tokens(params),
        "gpu_live": res.get("gpu_live") or winner.get("gpu_live") or t_spec["title"],
        "session_name": res.get("session_name") or winner.get("session_name") or "",
        "updated_at": time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime()),
    }
    _ca_sum = extract_colab_account_summary(res) or load_colab_account_cache(state_home)
    if isinstance(_ca_sum, dict):
        save_colab_account_cache(state_home, _ca_sum)
        for _k in ("profile_mode", "profile", "account", "balance_cu", "free_slots", "max_assignments"):
            if _ca_sum.get(_k) is not None:
                saved_payload[_k] = _ca_sum[_k]
    w_res = save_window_instance(state_home, session_id, saved_payload, sync_slot=True,
                                 expected_binding=starting_binding)
    if not w_res.get("ok"):
        return w_res
    saved_payload["window_path"] = w_res["window_path"]
    saved_payload["session_id"] = w_res["session_id"]
    if win_slot in COLAB_SLOT_NUMS:
        maybe_stop_desktop_if_unheld(state_home)
    if on_progress:
        try:
            on_progress("done", 100, f"Ready on {saved_payload['gpu_live']} [Instance {win_slot}] · {mf_spec['short']} · {cp['label']}", {"stage": "done", "pct": 100})
        except TypeError:
            on_progress("done", 100, f"Ready on Instance {win_slot} · {cp['label']}")
    return {
        "ok": True,
        "action": "launched",
        "raced": True,
        "reused_allocation": True,
        "zero_new_allocation": True,
        "slot": win_slot,
        "instance_slots": inst_slots,
        "model_family": mf,
        "ple_quant": pq,
        "model": model_id,
        "instance": saved_payload,
        "race_winner": winner,
        "backend": res,
    }


def _after_colab_stop(starting: dict, records: dict) -> dict | None:
    """Allow only the manager's release annotation on the original aliases during a switch."""
    current = _binding_revision(starting)
    metadata = {"slot_released", "attached", "released_from_slot", "released_reason", "rebind_hint",
                "released_from_model", "released_from_ctx", "updated_at"}
    for path, revision in starting.items():
        if current[path] == revision:
            continue
        before = records[path]
        after = _read_json_file(path)
        if (not before or not after or not after.get("slot_released")
                or after.get("released_reason") != "Colab instance stopped"
                or after.get("released_from_slot") != _record_effective_slot(before)
                or any(before.get(key) != after.get(key) for key in (before.keys() | after.keys()) - metadata)):
            return None
    return current


def execute_launch_flow(
    state_home: Path,
    params: dict,
    on_progress=None,
    *,
    on_proc=None,
    cancel_event: threading.Event | None = None,
    session_id: str | None = None,
    force_vram: bool = False,
    person_chose_model: bool = False,
) -> dict:
    target = params["target"]
    if failure := _engine_error(params):
        return failure
    if str(params.get("model_family") or params.get("model") or "").strip().lower() == "qwen4-35b" and not is_simulate_mode():
        return {"ok": False, "code": "MODEL_RETIRED", "error": "This Qwen setup is retired and no longer starts. Choose a model from the list."}
    if target == "desktop" and normalize_model_family(params.get("model_family")) == PRIVATE_MODEL_DISABLED and not is_simulate_mode():
        said = desktop_server_says()
        if said is None or normalize_model_family(said.get("model_family") or said.get("model")) == PRIVATE_MODEL_DISABLED:
            return execute_attach_flow(state_home, slot=0, session_id=session_id, on_progress=on_progress, on_proc=on_proc,
                                       cancel_event=cancel_event)
    _stamp = _LaunchStamp()
    try:
        _, _, starting_binding = _window_start(state_home, session_id)
    except OSError:
        return {"ok":False, "code":"WINDOW_READ_FAILED", "error":"Could not read this terminal's current connection."}
    mf = normalize_model_family(params.get("model_family") or params.get("model"))
    pq = normalize_ple_quant(params.get("ple_quant"), mf)
    model_id = model_id_for_family(mf)
    mf_spec = MODEL_FAMILIES[mf]
    if not target_compatible_with_family(target, mf) and not force_vram:
        return {
            "ok": False,
            "code": "INCOMPATIBLE_TARGET",
            "target": target,
            "model_family": mf,
            "error": (
                f"{mf_spec['short']} does not run on {TARGET_BY_ID[target]['compact_title']}."
            ),
        }
    req_slot = str(params.get("colab_slot") or "auto").strip().lower()
    if req_slot not in ("auto", *COLAB_SLOT_STRS):
        req_slot = "auto"
    inst_slots = max(1, int(params.get("instance_slots") or 1))
    _pid_arg = params.get("preset_id") or match_preset_id(params) or ""
    # Use the edited settings for the shared slot. The named preset supplies defaults.
    effective = {**(resolve_preset(str(_pid_arg)) or {}), **params, "id": _pid_arg}
    locked_cfg = preset_to_locked_config(effective, instance_slots_override=inst_slots)
    locked_cfg["custom_modified"] = not match_preset_id(params)

    _eff_eng_launch = str(params.get("inference_engine") or "gguf").strip().lower()
    mgr_args = [
        "launch",
        "--target",
        target,
        "--model-family",
        mf,
        "--inference-engine",
        _eff_eng_launch,
        "--binary-channel",
        "stock",
        "--quant",
        params["quant"],
        "--engram",
        "cpu" if mf in (FLASH_NEXT_MODEL_FAMILY, DEEPSEEK41_MODEL_FAMILY) else params["engram"],
        "--ctx",
        str(params["ctx"]),
        "--slots",
        str(params["slots"]),
        "--kv-type",
        params["kv_type"],
        "--idle-timeout",
        str(params.get("idle_timeout", 15)),
        "--instance-slots",
        str(inst_slots),
        "--locked-preset-config",
        json.dumps(locked_cfg, separators=(",", ":")),
    ]
    if mf == FLASH_NEXT_MODEL_FAMILY and pq:
        mgr_args.extend(["--ple-quant", pq])
    if str(params.get("extra_ot") or "").strip():
        mgr_args.extend(["--extra-ot", str(params["extra_ot"]).strip()])
    if params.get("use_mtp") is False:
        mgr_args.append("--no-mtp")
    if params.get("te_orch") and target != "desktop":
        mgr_args.append("--te-orch")
    if params.get("launch_account") and target != "desktop":
        # The account named for this one launch. Without it the shared account selection decides.
        mgr_args.extend(["--profile", str(params["launch_account"])])
    if target == "desktop":
        if params.get("stop_colab", False):
            records = {path:_read_json_file(path) for path in starting_binding}
            if _binding_revision(starting_binding) != starting_binding:
                return _window_changed_result()
            stop = request_colab_stop("all")
            if not stop_confirmed(stop):
                return {"ok": False, "code": "STOP_UNCONFIRMED", "stop_result": stop, "error": stop["error"]}
            starting_binding = _after_colab_stop(starting_binding, records)
            if starting_binding is None:
                return _window_changed_result()
        la_p = desktop_launch_active_path()
        if not is_simulate_mode():
            try:
                la_p.parent.mkdir(parents=True, exist_ok=True)
                la_p.write_text(json.dumps({"pid": os.getpid(), "preset_id": str(_pid_arg or ""), "ts": time.time()}), encoding="utf-8")
            except Exception:
                pass
        try:
            res = apply_desktop_backend_preset(
                {**params, "person_chose_model": person_chose_model is True},
                strict_kv=True,
                on_progress=on_progress,
                on_proc=on_proc,
                cancel_event=cancel_event,
            )
        finally:
            if not is_simulate_mode():
                try:
                    la_p.unlink(missing_ok=True)
                except Exception:
                    pass
        if res.get("ok"):
            res = {
                "target": "desktop",
                "slot": 0,
                "model_family": mf,
                "ple_quant": pq,
                "model": model_id,
                "engram": params["engram"],
                **res,
                "ctx": int(res.get("ctx") or params["ctx"]),
                "slots": int(res.get("slots") or params["slots"]),
                "quant": str(res.get("quant") or params["quant"]),
                "kv_type": str(res.get("kv_type") or params["kv_type"]),
            }
    else:
        # Record pending launch ownership BEFORE calling manager so SIGHUP mid-503-retry cancels cleanly!
        # For an auto slot the first guess matches the manager's choice where it can (as the race does), and
        # the stamp follows the slot the launcher reports. A cancelled or failed launch removes its stamp across
        # BOTH `<sid>.json` and `win-<token>.json`, so the slot's 300 s unbound stop applies again.
        if req_slot in COLAB_SLOT_STRS:
            _pend_slot = int(req_slot)
        else:
            _sr_check = colab_state_root()
            _s1_busy = (
                (_sr_check / "runtime" / "colab-slot-1.json").is_file()
                or _live_launch_marker_pid(1)
            )
            _pend_slot = 2 if _s1_busy else 1
        _wpid_now, _wtok_now = _resolve_window_pid_and_token()
        if _wpid_now or _wtok_now or session_id:
            pending = _stamp.begin(state_home, session_id, _pend_slot)
            if not pending["ok"]:
                return pending
        if on_progress is not None or _stamp.active:
            _user_prog = on_progress

            def on_progress(stage, pct, msg, info=None, _user_prog=_user_prog):  # noqa: F811
                if isinstance(info, dict):
                    _sl = info.get("slot")
                    if str(_sl) in COLAB_SLOT_STRS:
                        _stamp.follow(int(_sl), cancelled=bool(cancel_event is not None and cancel_event.is_set()))
                if _user_prog is None:
                    return
                if info is None:
                    _user_prog(stage, pct, msg)
                else:
                    try:
                        _user_prog(stage, pct, msg, info)
                    except TypeError:
                        _user_prog(stage, pct, msg)
        mgr_args.extend(["--slot", req_slot, "--retry-on-503"])
        if params.get("expected_allocation_id"):
            mgr_args.extend(["--reuse-same-gpu", "--require-reuse",
                             "--expected-allocation-id", str(params["expected_allocation_id"])])
        _wid_arg = _wtok_now or (sanitize_session_id(session_id) if session_id else "") or (f"win-{_wpid_now}" if _wpid_now else "")
        if _wid_arg:
            mgr_args.extend(["--window-id", _wid_arg])
        if _wpid_now and _wpid_now > 1:
            mgr_args.extend(["--window-pid", str(_wpid_now)])
        if _pid_arg:
            mgr_args.extend(["--preset-id", str(_pid_arg)])
        if params.get("replace_slot", False):
            mgr_args.append("--replace")
        if force_vram:
            mgr_args.append("--skip-vram-preflight")
        res = call_local_colab_manager(
            mgr_args,
            launch_id=_stamp.launch_id,
            timeout=None,
            on_progress=on_progress,
            on_proc=on_proc,
            cancel_event=cancel_event,
        )
    if cancel_event is not None and cancel_event.is_set():
        if target == "desktop":
            return {"ok": False, "cancelled": True, "code": "CANCELLED"}
        rel_slot = _stamp.slot or (int(req_slot) if req_slot in COLAB_SLOT_STRS else 0)
        mres = res.get("manager_result") if isinstance(res, dict) else None
        if isinstance(mres, dict) and str(mres.get("slot") or "") in COLAB_SLOT_STRS:
            rel_slot = int(mres["slot"])
        release = verify_cancelled_launch_release(res if isinstance(res, dict) else None, slot=rel_slot, target=target)
        _stamp.clear()
        return {"ok": False, "cancelled": True, "code": "CANCELLED", "slot": rel_slot, "release": release}
    if not res.get("ok"):
        _stamp.clear()
        return res

    assigned_slot = 0 if target == "desktop" else int(res.get("slot") or (2 if req_slot == "2" else 1))
    reused_alloc = bool(res.get("reused_allocation"))
    if on_progress:
        tun_msg = (
            f"Verifying Surface-direct Instance {assigned_slot} proxy & binding this TESolo window..."
            if assigned_slot > 0 else (
                "Verifying native local GPU server & binding this TESolo window..."
                if _use_native_local_runner() else
                f"Connecting Surface -> Desktop :{DESKTOP_PORT} tunnel & binding this TESolo window..."
            )
        )
        try:
            on_progress("surface_tunnel", 95, tun_msg, {"stage": "surface_tunnel", "pct": 95})
        except TypeError:
            on_progress("surface_tunnel", 95, tun_msg)
    tun_ok, port, tun_err = ensure_surface_tunnel(target, slot=(assigned_slot or 1))
    if cancel_event is not None and cancel_event.is_set():
        # The launch finished; this window is not bound to its VM, so the slot's 300 s unbound stop applies.
        _stamp.clear()
        return {
            "ok": False,
            "cancelled": True,
            "code": "CANCELLED",
            "slot": assigned_slot,
            "release": {
                "slot": assigned_slot,
                "confirmed": False,
                "source": "none",
                "detail": "the VM was ready; it stops 300 s after no window uses it",
            },
        }
    if not tun_ok:
        _stamp.clear()
        return {"ok": False, "error": tun_err}

    t_spec = TARGET_BY_ID[target]
    base_url = f"http://127.0.0.1:{port}/v1"
    preset_id = params.get("preset_id") or match_preset_id(params)
    p_tag = f" · {PRESET_BY_ID[preset_id]['label']}" if preset_id in PRESET_BY_ID else ""
    slot_tag = f" · Instance {assigned_slot}" if assigned_slot > 0 else ""
    if res.get("native_local"):
        _loc_gpu = str(res.get("gpu_live") or LOCAL_GPU_TITLE)
        _loc_model = str((res.get("preset") or {}).get("model_label") or res.get("served_model") or res.get("model") or mf_spec["short"])
        label = f"{_loc_model} ({_loc_gpu} · {res.get('engine', 'local')})"
    else:
        label = f"{mf_spec['short']} ({t_spec['title'].replace(' ★ Best Value', '')}{slot_tag} · {params['quant']}{p_tag})"
    actual_ctx = int(res.get("ctx", params["ctx"]))
    actual_parent_comp = int(params["parent_comp"])
    saved_payload = {
        **_engine_fields(params),
        "target": target,
        "slot": assigned_slot,
        "allocation_id": res.get("allocation_id") if assigned_slot in COLAB_SLOT_NUMS else None,
        "origin": "desktop" if assigned_slot == 0 else "surface-direct",
        "reused_allocation": reused_alloc,
        "preset_id": preset_id,
        "locked_preset_id": preset_id,
        "instance_slots": inst_slots,
        "per_instance_ctx": _window_limit(params,actual_ctx),
        "custom_modified": not match_preset_id(params),
        "bound_window_count": int(res.get("bound_window_count") or 1),
        "free_instance_slots": int(res.get("free_instance_slots") or max(0, inst_slots - 1)),
        "extra_ot": res.get("extra_ot", params.get("extra_ot", "")),
        "model_family": mf,
        "ple_quant": pq,
        "model": str(res.get("served_model") or res.get("model") or model_id) if res.get("native_local") else model_id,
        "supports_lora": bool(mf_spec["supports_lora"]),
        "provider_label": label,
        "base_url": base_url,
        "port": port,
        "quant": res.get("quant", params["quant"]),
        "engram": res.get("engram", "cpu" if mf in (FLASH_NEXT_MODEL_FAMILY, DEEPSEEK41_MODEL_FAMILY) else params["engram"]),
        "ctx": actual_ctx,
        "kv_type": res.get("kv_type", params["kv_type"]),
        "slots": int(res.get("slots", params["slots"])),
        "subagents": int(params["subagents"]),
        "spawn_depth": int(params["spawn_depth"]),
        "depth": str(params["depth"]),
        "parent_comp": actual_parent_comp,
        "child_comp": int(params["child_comp"]),
        "idle_timeout": _idle_minutes(target, res, params),
        "output_limit": _reply_tokens(params),
        "gpu_live": res.get("gpu_live") or (res.get("desktop_gpu") or {}).get("name") or t_spec["title"],
        "updated_at": time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime()),
    }
    _ca_sum = extract_colab_account_summary(res) or load_colab_account_cache(state_home)
    if isinstance(_ca_sum, dict):
        save_colab_account_cache(state_home, _ca_sum)
        for _k in ("profile_mode", "profile", "account", "balance_cu", "free_slots", "max_assignments"):
            if _ca_sum.get(_k) is not None:
                saved_payload[_k] = _ca_sum[_k]
    w_res = _stamp.finish(state_home, session_id, saved_payload, sync_slot=True, expected=starting_binding)
    if not w_res.get("ok"):
        _stamp.clear()
        return w_res
    saved_payload["window_path"] = w_res["window_path"]
    saved_payload["session_id"] = w_res["session_id"]
    if assigned_slot == 0:
        d_rec = record_desktop_slot_from_instance(state_home, saved_payload, locked_cfg)
        saved_payload["bound_window_count"] = d_rec["bound_window_count"]
        saved_payload["free_instance_slots"] = d_rec["free_instance_slots"]
    elif assigned_slot in COLAB_SLOT_NUMS:
        maybe_stop_desktop_if_unheld(state_home)
    if on_progress:
        reuse_note = " (⚡ reused live VM)" if reused_alloc else ""
        on_progress("done", 100, f"Bound this window: {label}{reuse_note}")
    return {
        "ok": True,
        "action": "launched",
        "model_family": mf,
        "ple_quant": pq,
        "model": model_id,
        "instance": saved_payload,
        "backend": res,
        "reused_allocation": reused_alloc,
        "slot": assigned_slot,
        "instance_slots": inst_slots,
    }


# ---------------------------------------------------------------------------
# Truecolor ANSI & Unicode Cell-Width TUI Primitives (TESolo-Themed)
# ---------------------------------------------------------------------------
_ANSI_RE = re.compile(r"\x1b\[[0-9;?]*[ -/]*[@-~]")
_RST = "\x1b[0m"


def _fg(hex_color: str, bold: bool = False) -> str:
    h = hex_color.lstrip("#")
    r, g, b = int(h[0:2], 16), int(h[2:4], 16), int(h[4:6], 16)
    return f"\x1b[{'1;' if bold else ''}38;2;{r};{g};{b}m"


def _bg(hex_color: str) -> str:
    h = hex_color.lstrip("#")
    r, g, b = int(h[0:2], 16), int(h[2:4], 16), int(h[4:6], 16)
    return f"\x1b[48;2;{r};{g};{b}m"


def _char_width(ch: str) -> int:
    if not ch or ord(ch) < 32 or unicodedata.combining(ch):
        return 0
    if ch in ("⛔",):
        return 2
    if unicodedata.east_asian_width(ch) in ("W", "F"):
        return 2
    return 1


def vis_width(text: str) -> int:
    return sum(_char_width(ch) for ch in _ANSI_RE.sub("", text))


def trunc_plain(text: str, max_w: int) -> str:
    if max_w <= 0:
        return ""
    if vis_width(text) <= max_w:
        return text
    if max_w == 1:
        return "…"
    out: list[str] = []
    used = 0
    for ch in text:
        cw = _char_width(ch)
        if used + cw + 1 > max_w:
            break
        out.append(ch)
        used += cw
    return "".join(out) + "…"


def pad_ansi(text: str, width: int, bg_seq: str = "") -> str:
    w = vis_width(text)
    if w < width:
        return text + bg_seq + (" " * (width - w))
    if w == width:
        return text
    plain = trunc_plain(_ANSI_RE.sub("", text), width)
    return bg_seq + plain + (" " * max(0, width - vis_width(plain)))


def make_bar(pct: float, bar_w: int, fill_hex: str, track_hex: str, bg_seq: str) -> str:
    clamped = max(0.0, min(100.0, pct))
    filled = int(round((clamped / 100.0) * bar_w))
    empty = max(0, bar_w - filled)
    return f"{bg_seq}{_fg(fill_hex)}{'█' * filled}{_fg(track_hex)}{'░' * empty}"


def read_key(fd: int, timeout_s: float = 0.12) -> str | None:
    return _tesolo_design().read_key(fd,timeout_s)


# ---------------------------------------------------------------------------
# TESolo-Themed In-Terminal TUI Modal (2-Step GPU-First Flow: 1. Select GPU -> 2. Presets/Instances/Model/Tuning)
# ---------------------------------------------------------------------------
def _set_size(p, name, value):
    """Keep the shared pool, window ceiling, and parent/worker budgets unlocked and consistent."""
    value = int(value)
    if name == "per_instance_ctx":
        solo = int(p.get("instance_slots", 1)) == 1 and p.get("per_instance_ctx") == p["ctx"]
        p["ctx"] = value if solo else max(p["ctx"], value)
        p["per_instance_ctx"] = value
    elif name == "ctx":
        # With 1 window, changing KV pool unlocks the window ceiling to match the pool
        # instead of staying trapped at an earlier preset's 262K ceiling.
        previous = _window_limit(p)
        if int(p.get("instance_slots", 1)) == 1:
            p["per_instance_ctx"] = value
        else:
            p["per_instance_ctx"] = min(previous, value)
        p["ctx"] = value
    elif name == "parent_comp":
        p["parent_comp"] = value
        if value > int(p.get("per_instance_ctx") or 0):
            p["per_instance_ctx"] = value
        if value > int(p.get("ctx") or 0):
            p["ctx"] = value
    elif name == "child_comp":
        p["child_comp"] = value
        if value > int(p.get("per_instance_ctx") or 0):
            p["per_instance_ctx"] = value
        if value > int(p.get("ctx") or 0):
            p["ctx"] = value
    else:
        p[name] = value


def _engine_rows(p):
    if len(_engine_choices(p)) < 2:
        return []
    rows = [("ctrl:inference_engine", "Engine")]
    if p.get("inference_engine") == "transformers-mixed":
        rows.extend([("ctrl:device_budget_mib", "GPU weights"), ("ctrl:cpu_experts", "Experts")])
    return rows


def _engine_display(p, key):
    if key == "ctrl:inference_engine":
        eng = str(p.get("inference_engine") or "gguf").strip()
        return _engine_choices(p).get(eng, eng)
    if key == "ctrl:device_budget_mib":
        return f"{p.get('device_budget_mib', 2048):,} MiB"
    if key == "ctrl:cpu_experts":
        return "CPU only" if p.get("cpu_experts") else "Auto"
    return None


def _step_control(p: dict, key: str, delta):
    """The setup screen, live editor and value preview use identical setting dependencies."""
    if key in ("ctrl:child_comp","ctrl:spawn_depth") and not p.get("subagents"):
        return "Enable subagents first."
    old_pool = p["ctx"]
    mf = normalize_model_family(p.get("model_family"))
    is_fn = mf == FLASH_NEXT_MODEL_FAMILY
    t = TARGET_BY_ID[p["target"]]
    if key[5:] in _ENGINE_KEYS and key not in dict(_engine_rows(p)):
        return "Choose a compatible Desktop engine first."
    if key == "ctrl:subagents":
        prev = int(p["subagents"])
        nxt = max(0, min(2147483647, int(delta[0]) if isinstance(delta, tuple) else prev + delta))
        p["subagents"] = nxt
        if nxt == 0:
            p["spawn_depth"] = 0
            p["child_comp"] = 0
            if int(p.get("instance_slots", 1)) == 1:
                p["per_instance_ctx"] = int(p["ctx"])
        elif prev == 0:
            if int(p["spawn_depth"]) <= 0:
                p["spawn_depth"] = 1
            if int(p["child_comp"]) <= 0:
                p["child_comp"] = 16000
    elif isinstance(delta,tuple):
        _set_size(p, key[5:], delta[0])
    elif key == "ctrl:inference_engine":
        engines = list(_engine_choices(p))
        cur_eng = str(p.get("inference_engine") or "gguf").strip()
        index = engines.index(cur_eng) if cur_eng in engines else 0
        nxt_eng = engines[(index + delta) % len(engines)]
        p["inference_engine"] = nxt_eng
        p["kv_type"] = stock_llama_kv_type(p.get("kv_type", "q8_0"))
        if p["inference_engine"] != "transformers-mixed":
            p.pop("device_budget_mib", None)
            p.pop("cpu_experts", None)
        p.update(_engine_fields(p))
    elif key == "ctrl:device_budget_mib":
        cur_b = p.get("device_budget_mib", 2048)
        values = sorted({*_PLACEMENTS, cur_b})
        index = values.index(cur_b)
        p["device_budget_mib"] = values[max(0, min(len(values)-1, index + delta))]
    elif key == "ctrl:cpu_experts":
        if delta % 2:
            p["cpu_experts"] = not p.get("cpu_experts", False)
    elif key == "ctrl:quant":
        if mf in QWEN4_FAMILIES and t["lock_quant"]:
            return f"{t['id'].upper()} locks quant to {t['lock_quant']}"
        q_ord = quant_order_for_family(mf)
        idx = q_ord.index(p["quant"]) if p["quant"] in q_ord else 0
        p["quant"] = q_ord[(idx + delta) % len(q_ord)]
    elif key == "ctrl:engram":
        if mf == DEEPSEEK41_MODEL_FAMILY:
            return "DeepSeek V4.1 streams Engram lazily via SSD mmap."
        if is_fn:
            cur_pq = normalize_ple_quant(p.get("ple_quant"), mf)
            idx = FLASH_NEXT_PLE_ORDER.index(cur_pq) if cur_pq in FLASH_NEXT_PLE_ORDER else 0
            p["ple_quant"] = FLASH_NEXT_PLE_ORDER[(idx + delta) % len(FLASH_NEXT_PLE_ORDER)]
            p["engram"] = "cpu"
        else:
            if t["lock_engram"]:
                return f"{t['id'].upper()} locks Engram to {t['lock_engram'].upper()} RAM"
            p["engram"] = "gpu" if p["engram"] == "cpu" else "cpu"
    elif key == "ctrl:output_limit":
        vals = sorted({*REPLY_OPTIONS, p["output_limit"]})
        idx = vals.index(p["output_limit"])
        p["output_limit"] = vals[max(0, min(len(vals)-1, idx + delta))]
    elif key in ("ctrl:ctx", "ctrl:per_instance_ctx", "ctrl:idle_timeout"):
        name = key[5:]
        steps = IDLE_OPTIONS if name == "idle_timeout" else ctx_options_for_family(mf)
        vals = sorted({v for v,_ in steps} | {p[name]})
        idx = vals.index(p[name])
        _set_size(p, name, vals[max(0, min(len(vals) - 1, idx + delta))])
    elif key == "ctrl:kv_type":
        vals = [v for v, _ in kv_options_for_family(mf, p.get("inference_engine", "gguf"))]
        idx = vals.index(p["kv_type"]) if p["kv_type"] in vals else 0
        p["kv_type"] = vals[(idx + delta) % len(vals)]
    elif key in ("ctrl:slots","ctrl:instance_slots"):
        name = key[5:]
        p[name] = max(1, min(2147483647, int(p[name]) + delta))
    elif key == "ctrl:depth":
        idx = DEPTH_OPTIONS.index(p["depth"]) if p["depth"] in DEPTH_OPTIONS else 0
        p["depth"] = DEPTH_OPTIONS[(idx + delta) % len(DEPTH_OPTIONS)]
    elif key == "ctrl:spawn_depth":
        if int(p["subagents"]) == 0:
            p["spawn_depth"] = 0
        else:
            p["spawn_depth"] = max(1, min(16, int(p["spawn_depth"]) + delta))
    elif key == "ctrl:parent_comp":
        vals = sorted({v for v, _ in COMP_OPTIONS} | {int(p["parent_comp"])})
        idx = vals.index(int(p["parent_comp"]))
        _set_size(p, "parent_comp", vals[max(0, min(len(vals) - 1, idx + delta))])
    elif key == "ctrl:child_comp":
        if int(p["subagents"]) == 0:
            p["child_comp"] = 0
        else:
            vals = sorted({v for v, _ in CHILD_COMP_OPTIONS} | {int(p["child_comp"])})
            idx = vals.index(int(p["child_comp"]))
            _set_size(p, "child_comp", vals[max(0, min(len(vals) - 1, idx + delta))])
    elif key == "ctrl:colab_slot":
        vals = [v for v, _ in COLAB_SLOT_OPTIONS]
        cur_s = str(p.get("colab_slot") or "auto")
        idx = vals.index(cur_s) if cur_s in vals else 0
        p["colab_slot"] = vals[(idx + delta) % len(vals)]
    elif key == "ctrl:stop_colab":
        p["stop_colab"] = not bool(p["stop_colab"])
    elif key == "ctrl:apply_desktop_backend":
        p["apply_desktop_backend"] = not bool(p["apply_desktop_backend"])
    if old_pool != p["ctx"] or key in ("ctrl:inference_engine", "ctrl:quant", "ctrl:engram", "ctrl:kv_type", "ctrl:slots", "ctrl:subagents"):
        p["extra_ot"] = _auto_rebalance_extra_ot(p["target"], p)
    p["preset_id"] = match_preset_id(p)


def _change_tuning(state,params,key,delta):
    note = _step_control(params,key,delta)
    state.update(dirty=True,toast=note or "",toast_until=time.monotonic()+2.5 if note else 0)


def _review_memory(state, params):
    """Inform loudly on memory/arch/model limits — never dead-end; [f] tries anyway ."""
    estimate = evaluate_preset(params)["estimate"]
    if not estimate["hard_oom"] and not estimate.get("critical_warnings"):
        return False
    state.update(memory_review=dict(estimate, target=params["target"]), dirty=True)
    return True


def _memory_decision(state, key):
    """Only an explicit try action can apply the draft from the warning."""
    if key in ("ENTER", "ESC", "CTRL_C", "q", "Q", "EOF", "f", "F"):
        state.pop("memory_review", None)
        state["dirty"] = True
    return key in ("f", "F")


def _choice_estimate(state):
    choice = state["chooser"]
    draft = dict(choice["base"])
    delta = choice["options"][choice["index"]][1]
    if delta:
        _step_control(draft,choice["field"],0 if delta=="default" else delta)
    estimate = evaluate_preset(draft)["estimate"]
    return dict(estimate, idle_timeout=draft.get("idle_timeout"), output_limit=_reply_tokens(draft), target=draft["target"])


REPLY_OPTIONS = (256, 512, 1024, 2048, 4096, 6144, 8192, 12288, 16384, 24576, 32768, 65536, 131072)


def _size_label(design, name, value):
    if name == "device_budget_mib":
        return f"{value:,} MiB"
    if name in ("ctx","per_instance_ctx","output_limit","parent_comp","child_comp"):
        if name == "child_comp" and value == 0:
            return "Off (Solo)"
        short = design.tokens(value)
        return f"{short}   ·   {value:,} tokens" if short.endswith(("K","M")) else f"{value:,} tokens"
    if name == "idle_timeout":
        return design.idle_label(value) if value else "Off   ·   Until the last window closes"
    if name == "slots":
        return "1 request at once" if value == 1 else f"{value} requests at once"
    if name == "subagents":
        return "0   ·   Solo" if value == 0 else ("1 worker" if value == 1 else f"{value} workers")
    if name == "instance_slots":
        return "1 window" if value == 1 else f"{value} windows"
    return str(value)


def _read_size(name, raw):
    """Typed tokens use binary K / M. Timeout uses whole minutes. Zero explicitly disables idle stop."""
    raw = raw.strip().lower()
    if not raw.isascii() or len(raw) > 32:
        return None
    if name == "output_limit":
        return _tesolo_design().parse_reply_tokens(raw)
    if name in ("idle_timeout", "child_comp") and raw == "off":
        return 0
    if name == "child_comp" and raw == "0":
        return 0
    if name in ("ctx","per_instance_ctx","parent_comp","child_comp"):
        match = re.fullmatch(r"(\d{1,3}(?:,\d{3})+|\d+)(?:\.(\d+))?([km]?)",raw)
        if not match or (match[2] and not match[3]):
            return None
        scale = {"k":1024, "m":1048576, "":1}[match[3]]
        fraction = match[2] or ""
        value, remainder = divmod(int(match[1].replace(",", "")+fraction)*scale, 10**len(fraction))
        if not remainder and 1024 <= value <= 2147483647:
            return value
        return None
    if raw.isascii() and raw.isdigit():
        value = int(raw)
        if (name in ("idle_timeout","subagents") and value <= 2147483647) or (name in ("slots","instance_slots","device_budget_mib") and 1 <= value <= 2147483647):
            return value
    return None


def _apply_limits(params, limits):
    """Apply all explicit limits together before choosing a memory layout."""
    if not limits:
        return
    if "ctx" in limits and "per_instance_ctx" in limits:
        params.update(ctx=limits["ctx"], per_instance_ctx=limits["per_instance_ctx"])
    else:
        for name in ("ctx", "per_instance_ctx"):
            if name in limits:
                _set_size(params, name, limits[name])
    for name in ("slots", "idle_timeout", "output_limit"):
        if name in limits:
            params[name] = limits[name]
    # A switch to a different GPU in the interactive menu leaves local settings behind.
    if _engine_choices(params):
        params.update({k:limits[k] for k in _ENGINE_KEYS if k in limits})
        if params.get("inference_engine", "gguf") != "transformers-mixed":
            params.pop("device_budget_mib", None)
            params.pop("cpu_experts", None)
    if limits.keys() & {"ctx", "per_instance_ctx", "slots", "inference_engine"}:
        params["extra_ot"] = _auto_rebalance_extra_ot(params["target"], params)
    if limits.keys() & {"ctx", "per_instance_ctx", "slots", "output_limit", *_ENGINE_KEYS}:
        params["preset_id"] = match_preset_id(params)


def _open_values(design, state, field, params, display):
    """Expose the same domains used by the incremental editors. Commit through their setters."""
    name = field[5:]
    family = normalize_model_family(params.get("model_family"))
    flash = family == FLASH_NEXT_MODEL_FAMILY
    card = TARGET_BY_ID[params["target"]]
    title = "Slot context" if name == "ctx" and _independent(params) else design.CONTROLS[name]
    note = design.control_note(field,params)
    current = params.get(name)
    values = []
    if name in ("ctx", "per_instance_ctx", "slots", "idle_timeout", "instance_slots", "output_limit", "device_budget_mib", "parent_comp", "subagents") or (name == "child_comp" and params.get("subagents")):
        if name == "device_budget_mib":
            steps = set(_PLACEMENTS)
        elif name == "output_limit":
            steps = set(REPLY_OPTIONS)
        elif name == "slots":
            steps = set(range(1,65)) | {80, 96, 128, 160, 192, 256}
            title = "Concurrent slots"
        elif name == "subagents":
            steps = set(range(0, 17)) | {19, 23, 31, 47, 63, 95, 127, 159, 255}
        elif name == "instance_slots":
            steps = set(range(1,17)) | {24, 32, 48, 64}
        elif name == "idle_timeout":
            steps = {v for v,_ in IDLE_OPTIONS}
        elif name == "parent_comp":
            steps = {v for v,_ in COMP_OPTIONS}
        elif name == "child_comp":
            steps = {v for v,_ in CHILD_COMP_OPTIONS}
        else:
            steps = {v for v,_ in ctx_options_for_family(family)}
            steps.update((8192, 16384, 24576, 118784))
        steps.add(current)
        numbers = sorted(steps)
        options = [(_size_label(design,name,n), 0 if n==current else (n,)) for n in numbers]
        state.update(chooser=dict(title=title,field=field,note=note,index=numbers.index(current),
                                   options=options,base=dict(params),numbers=numbers),dirty=True)
        return
    if name == "inference_engine":
        values = list(_engine_choices(params).items())
    elif name == "cpu_experts":
        values = [(False,"Auto · use GPU space when available"), (True,"CPU only")]
    elif name == "quant" and (family in (FLASH_NEXT_MODEL_FAMILY, DEEPSEEK41_MODEL_FAMILY) or not card["lock_quant"]):
        table = quants_for_family(family)
        values = [(k,table[k]["short"]) for k in quant_order_for_family(family)]
    elif name == "engram":
        if family == DEEPSEEK41_MODEL_FAMILY:
            values = [("cpu", "SSD mmap [locked]")]
        elif flash:
            title = "PLE precision"
            current = normalize_ple_quant(params.get("ple_quant"),family)
            values = [(k,FLASH_NEXT_PLE_QUANTS[k]["short"]) for k in FLASH_NEXT_PLE_ORDER]
        elif not card["lock_engram"]:
            values = [("cpu","CPU RAM"),("gpu","GPU VRAM")]
    elif name == "depth":
        values = [(n,str(n)) for n in DEPTH_OPTIONS]
    elif name in ("stop_colab","apply_desktop_backend"):
        current = bool(current)
        values = [(False,"No   ·   Keep running"),(True,"Yes   ·   "+("Stop all Colab slots" if name=="stop_colab" else "Restart Desktop backend"))]
    elif name in ("spawn_depth","child_comp") and not params.get("subagents"):
        pass
    else:
        values = {"spawn_depth":[(n, "1 level" if n == 1 else f"{n} levels") for n in range(1, 17)],
                  "kv_type":kv_options_for_family(family, params.get("inference_engine", "gguf")),"parent_comp":COMP_OPTIONS,
                  "child_comp":CHILD_COMP_OPTIONS,"colab_slot":COLAB_SLOT_OPTIONS}.get(name,[])
    # Custom presets can have a context or compression limit between the standard steps.
    index = next((i for i,(v,_) in enumerate(values) if str(v)==str(current)),None)
    if index is None and len(values)>1:
        fallback = {"ctx":2,"parent_comp":6,"child_comp":5}.get(name,0)
        index = min(len(values)-1,fallback)
        # Set the exact chosen value through the editor, including a zero delta at its fallback.
    options = [(str(label), i-index) for i,(_,label) in enumerate(values)] if index is not None else []
    if options and str(values[index][0]) != str(current):
        options[index] = (options[index][0],"default")
        options.insert(0,(str(display(field)),0))
        index = 0
    if len(options)<2:
        options = [(str(display(field)),0)]
        index = 0
        note = note if "first" in note else "Fixed for this GPU or configuration"
    state.update(chooser=dict(title=title,field=field,note=note,index=index,options=options,base=dict(params)),dirty=True)


def _value_key(design, state, key, setter):
    choice = state.get("chooser")
    if not choice or key=="EOF":
        return False
    state["dirty"] = True
    query = choice.get("query", "")
    if key == "CTRL_U":
        if "numbers" in choice:
            del choice["options"][len(choice["numbers"]):]
            choice["index"] = choice["numbers"].index(choice["base"][choice["field"][5:]])
        choice.update(query="", miss=False)
        return True
    if (key in design.MOVES and not (query and key in ("j","k"))) or key.startswith("pick:"):
        choice.update(query="", miss=False)
    elif (key == "BACKSPACE" and query) or (
        len(choice["options"]) > 1 and len(key) == 1 and (key not in ("q","Q") or (query and "numbers" not in choice))
        and (key.isalnum() or key in "._-" or (key == "," and choice["field"] in ("ctrl:output_limit","ctrl:ctx","ctrl:per_instance_ctx","ctrl:parent_comp","ctrl:child_comp")))
    ):
        query = query[:-1] if key == "BACKSPACE" else (query + key)[:32]
        if not query:
            return _value_key(design, state, "CTRL_U", setter)
        # Prefer a prefix, so 12 finds 128K ahead of 512K.
        labels = [label.casefold() for label,_ in choice["options"]]
        term = query.casefold()
        match = next((i for i,label in enumerate(labels) if label.startswith(term)),None)
        if match is None:
            match = next((i for i,label in enumerate(labels) if term in label),None)
        if "numbers" in choice:
            name = choice["field"][5:]
            value = _read_size(name,term)
            numbers = choice["numbers"]
            if len(choice["options"]) > len(numbers):
                choice["options"].pop()
                choice["index"] = min(choice["index"], len(numbers)-1)
            if value is not None:
                if value in numbers:
                    match = numbers.index(value)
                else:
                    match = len(numbers)
                    choice["options"].append((_size_label(design,name,value)+"   ·   Custom",(value,)))
            else:
                # Never commit a prefix match as a different numeric value.
                match = None
        choice.update(query=query, miss=match is None)
        if match is not None:
            choice["index"] = match
        return True
    if key in ("ESC","CTRL_C","q","Q","BACKSPACE"):
        state.pop("chooser")
        if "return_focus" in choice:
            state["focus"] = choice["return_focus"]
        if choice.get("from_main"):
            state["mode"] = "main"
    elif key in design.MOVES:
        choice["index"] = design.move(choice["index"],len(choice["options"]),key,choice.get("page",5))
    elif key.startswith("pick:"):
        choice["index"] = int(key.split(":")[1])
    elif key in ("ENTER"," ") and not choice.get("miss"):
        label,delta = choice["options"][choice["index"]]
        state.pop("chooser")
        if choice.get("from_preset"):
            state["explicit_limits"] = {}
            state.update(params=choice["base"],last_base_preset_id=choice["from_preset"])
        if delta:
            setter(choice["field"],0 if delta=="default" else delta)
            state.update(toast=choice["title"]+"   ·   "+label,toast_until=time.monotonic()+1.5)
    return True


def _paint_menu(design, state, lock, render):
    """Draw and hit-test one viewport. Resize events can arrive mid-render."""
    with lock:
        # Clear before drawing so a resize signal during the draw survives.
        state["dirty"] = False
        state["_hits"] = []
        viewport = state["_display"][0]
        frame = render(*viewport)
        if tuple(design.size()) != viewport:
            state.update(dirty=True, _size=(), _hits=[])
            return False
    sys.stdout.write("\033[?2026h" + frame + "\033[?2026l")
    sys.stdout.flush()
    return True


def _desktop_cache_label(pool):
    agents = (pool or {}).get("cachedSessionCount")
    if type(agents) is int and agents >= 0:
        return f"{agents} cached"
    return ""


def _pool_text(value):
    return " ".join("".join(c if c.isprintable() else " " for c in str(value or "")).split())


def _read_local_hpcc_slots():
    """Fallback generic HPCC slot descriptors from private 0600 ~/.config/tegpu/hpcc.json."""
    cfg_env = os.environ.get("TEGPU_HPCC_CONFIG", "").strip()
    cfg_path = Path(os.path.expanduser(cfg_env)) if cfg_env else (Path.home() / ".config" / "tegpu" / "hpcc.json")
    try:
        st = cfg_path.stat()
        if not cfg_path.is_file() or (st.st_mode & 0o077):
            return []
        raw = json.loads(cfg_path.read_text(encoding="utf-8"))
        if not isinstance(raw, dict):
            return []
        max_gpus = max(0, min(8, int(raw.get("max_gpus") or 0)))
        if not max_gpus:
            return []
        models = []
        for k, m in (raw.get("models") or {}).items():
            if isinstance(m, dict):
                models.append(dict(
                    key=_pool_text(k),
                    modelId=_pool_text(m.get("model_id") or k),
                    engine=_pool_text(m.get("engine") or "gguf"),
                    slots=int(m.get("slots") or 16),
                    ctx=int(m.get("ctx") or 110000),
                ))
        def_model = _pool_text(raw.get("default_model") or (models[0]["key"] if models else "__disabled_private_g2__"))
        def_m = next((m for m in models if m["key"] == def_model), models[0] if models else {"slots": 48, "ctx": 110000, "engine": "gguf"})
        gpu_label = _pool_text(raw.get("gpu_label") or "HPCC GPU")
        vram_gb = int(raw.get("gpu_vram_gb") or 48)
        ram_gb = int(raw.get("mem_gb") or 140)
        return [
            dict(
                slot=i + 1, key=f"hpcc:{i + 1}", label=f"HPCC {i + 1}", gpu=gpu_label,
                vramGb=vram_gb, ramGb=ram_gb, active=False, ready=False, status="off",
                managedId=None, model=def_model, defaultModel=def_model, engine=def_m["engine"],
                nSlots=int(def_m["slots"]), ctx=int(def_m["ctx"]), instanceSlots=1, windowCap=1,
                boundCount=0, holderCount=0, freeInstanceSlots=1, teOrch=False, full=False,
                launchable=True, models=models, holders=[],
            )
            for i in range(max_gpus)
        ]
    except (OSError, ValueError, TypeError):
        return []


def _format_rental_status(live, used, cap, te_orch, raw_status):
    if te_orch:
        u = int(used or 0)
        return "TE Orch   ·   1/1 window (full)" if u >= 1 else "TE Orch   ·   0/1 window"
    if live and cap and used is not None:
        free = max(0, int(cap) - int(used))
        return f"{int(used)} attached · {free} more can attach" if free else f"{int(used)} attached · Attachment limit reached"
    return _pool_text(raw_status or "Starting")


def _pool_snapshot(raw):
    """Read the same pool fields as TEHarness's V view, without counting windows twice."""
    if not isinstance(raw, dict) or raw.get("ok") is not True:
        return None
    runner = (raw.get("runner") or {}).get("status") or {}
    if runner.get("ok") is False:
        return None
    rows = {}
    for n in (0, *COLAB_SLOT_NUMS):
        item = raw.get("desktop") if not n else (raw.get("slots") or {}).get(str(n))
        if not isinstance(item, dict):
            continue
        row = {k:item.get(k) for k in ("active","healthy","allocatedOnly","launchActive","target",
            "instanceSlots","windowCap","nSlots","boundCount","freeInstanceSlots","teOrch","full",
            "modelLabel","gpuLive","gpu","cachedSessionCount","busySlots","waitingCount",
            "jobStatus","jobState")}
        if row.get("teOrch"):
            used_n = int(row.get("boundCount") or 0)
            row["windowCap"] = 1
            row["instanceSlots"] = 1
            row["freeInstanceSlots"] = max(0, 1 - used_n)
            row["full"] = used_n >= 1
        row["holders"] = [
            (_pool_text(x.get("name") or x.get("label") or default), _pool_text(x.get("status")))
            for field,default in (("boundLeads","Lead"),("extWindows","External window"))
            for x in item.get(field) or [] if isinstance(x, dict)]
        rows[n] = row
    if 0 not in rows:
        return None
    rentals = []
    for group in ("active","pending"):
        for r in (raw.get("rentals") or {}).get(group) or []:
            if not isinstance(r, dict):
                continue
            v_raw = str(r.get("vendor") or r.get("provider") or "").lower()
            g_raw = str(r.get("gpu") or "").lower()
            vendor = "HPCC" if ("hpcc" in v_raw or "hpcc" in g_raw) else ("Vast" if ("vast" in v_raw or "vast" in g_raw) else "Nebius")
            used = r.get("holderCount") if r.get("holderCount") is not None else r.get("boundCount")
            te_orch = bool(r.get("teOrch"))
            cap = 1 if te_orch else r.get("instanceSlots")
            live = bool(r.get("ready"))
            free = max(0, (int(cap) - int(used or 0))) if (live and cap is not None) else 0
            holders = [
                (_pool_text(x.get("name") or x.get("label") or "Lead"), _pool_text(x.get("status")))
                for x in (r.get("boundLeads") or []) if isinstance(x, dict)]
            rentals.append(dict(
                id=_pool_text(r.get("id") or ""),
                vendor=vendor,
                gpu=_pool_text(r.get("gpu") or "GPU"),
                model=_pool_text(r.get("model") or ""),
                live=live,
                teOrch=te_orch,
                used=int(used or 0) if used is not None else 0,
                cap=int(cap or 1),
                nSlots=int(r.get("nSlots") or r.get("instanceSlots") or 1),
                busySlots=int(r.get("busySlots") or 0),
                free=free,
                full=bool(te_orch and int(used or 0) >= 1),
                holders=holders,
                jobStatus=_pool_text(r.get("jobStatus") or ""),
                jobState=_pool_text(r.get("jobState") or ""),
                status=_format_rental_status(live, used, cap, te_orch, r.get("status")),
            ))
    hpcc_slots = []
    for s in (raw.get("rentals") or {}).get("hpccSlots") or []:
        if not isinstance(s, dict):
            continue
        te_orch = bool(s.get("teOrch"))
        used_n = int(s.get("holderCount") if s.get("holderCount") is not None else (s.get("boundCount") or 0))
        cap_n = 1 if te_orch else int(s.get("windowCap") or s.get("instanceSlots") or 1)
        ready = bool(s.get("ready"))
        free_n = max(0, cap_n - used_n) if ready else (0 if s.get("active") else cap_n)
        holders = [
            (_pool_text(x.get("name") or x.get("label") or "Lead"), _pool_text(x.get("status")))
            for x in (s.get("boundLeads") or []) if isinstance(x, dict)]
        models = []
        for m in (s.get("models") or []):
            if isinstance(m, dict) and m.get("key"):
                models.append(dict(
                    key=_pool_text(m.get("key")),
                    modelId=_pool_text(m.get("modelId") or m.get("key")),
                    engine=_pool_text(m.get("engine") or "gguf"),
                    slots=int(m.get("slots") or 16),
                    ctx=int(m.get("ctx") or 110000),
                ))
        slot_num = int(s.get("slot") or (len(hpcc_slots) + 1))
        hpcc_slots.append(dict(
            slot=slot_num,
            key=f"hpcc:{slot_num}",
            label=_pool_text(s.get("label") or f"HPCC {slot_num}"),
            gpu=_pool_text(s.get("gpu") or "HPCC GPU"),
            vramGb=int(s.get("vramGb") or 48),
            ramGb=int(s.get("ramGb") or 140),
            active=bool(s.get("active")),
            ready=ready,
            external=bool(s.get("external")),
            status=_pool_text(s.get("status") or ("running" if ready else "off")),
            managedId=_pool_text(s.get("managedId") or "") or None,
            slurmJobId=_pool_text(s.get("slurmJobId") or "") or None,
            slurmName=_pool_text(s.get("slurmName") or "") or None,
            slurmState=_pool_text(s.get("slurmState") or "") or None,
            slurmElapsed=_pool_text(s.get("slurmElapsed") or "") or None,
            slurmNode=_pool_text(s.get("slurmNode") or "") or None,
            model=_pool_text(s.get("model") or s.get("defaultModel") or "__disabled_private_g2__"),
            defaultModel=_pool_text(s.get("defaultModel") or s.get("model") or "__disabled_private_g2__"),
            engine=_pool_text(s.get("engine") or "gguf"),
            nSlots=int(s.get("nSlots") or 48),
            busySlots=int(s.get("busySlots") or 0),
            waitingCount=int(s.get("waitingCount") or 0),
            ctx=int(s.get("ctx") or 110000),
            instanceSlots=cap_n,
            windowCap=cap_n,
            boundCount=used_n,
            holderCount=used_n,
            freeInstanceSlots=free_n,
            teOrch=te_orch,
            full=bool((te_orch and used_n >= 1) or s.get("external")),
            jobStatus=_pool_text(s.get("jobStatus") or ""),
            jobState=_pool_text(s.get("jobState") or ""),
            launchable=bool(s.get("launchable", not s.get("external"))),
            models=models,
            holders=holders,
        ))
    return rows, rentals, hpcc_slots


def _pool_slot(native, pool):
    if pool is None:
        return native
    row = dict(native)
    for src,dst in (("active","active"),("healthy","healthy"),("target","target"),
                    ("launchActive","launch_active"),("allocatedOnly","allocated_only"),
                    ("instanceSlots","instance_slots"),("windowCap","window_cap"),("nSlots","n_slots"),
                    ("freeInstanceSlots","free_instance_slots"),("boundCount","bound_window_count"),
                    ("busySlots","busy_slots"),("waitingCount","queued_requests"),
                    ("teOrch","te_orch"),("full","full"),
                    ("jobStatus","job_status"),("jobState","job_state")):
        if pool.get(src) is not None:
            row[dst] = pool[src]
    if row.get("te_orch"):
        used_n = int(row.get("bound_window_count") or 0)
        row["window_cap"] = 1
        row["instance_slots"] = 1
        row["free_instance_slots"] = max(0, 1 - used_n)
        row["full"] = used_n >= 1
    if pool.get("healthy"):
        row.update(reconnecting=False, status_unavailable=False)
    return row


def _setup_warning(n, row):
    count = int(row.get("bound_window_count") or 0)
    device = f"Colab {n}" if n else "Desktop"
    if count:
        return f"{device} · {count} attached. Changing presets could disconnect them."
    if any(row.get(k) for k in ("active","healthy","busy_slots","launch_active","reconnecting","queued_requests")):
        return f"{device} is in use. Changing presets could interrupt running work."
    return ""


def _pool_display_path(cli):
    # Only display data, shared by this user's open views of the same TEHarness hub.
    root = Path(os.environ.get("XDG_RUNTIME_DIR") or (Path.home()/".cache"))
    directory = root / "te-instance-manager-ui"
    directory.mkdir(mode=0o700, parents=True, exist_ok=True)
    info = directory.lstat()
    if directory.is_symlink() or info.st_uid != os.getuid() or info.st_mode & 0o077:
        raise OSError("Private display directory unavailable")
    identity = [str(Path(cli).resolve())] + [os.environ.get("TEHARNESS_"+k,"") for k in
        ("URL","HOST","PORT")]
    return directory / (hashlib.sha256(json.dumps(identity).encode()).hexdigest()[:20]+".json")


def _read_pool_display(path):
    try:
        data = json.loads(path.read_text())
        if not 0 <= time.time()-data["at"] < 120 or not isinstance(data["rows"],dict):
            return None
        data["rows"] = {int(k):v for k,v in data["rows"].items()}
        return data
    except (ValueError, TypeError, KeyError, OSError):
        return None


def _query_pool_display(cli):
    result = subprocess.run([cli,"im","status","--json"],stdin=subprocess.DEVNULL,
                            stdout=subprocess.PIPE,stderr=subprocess.DEVNULL,timeout=48)
    if result.returncode:
        return None
    snapshot = _pool_snapshot(json.loads(result.stdout))
    if snapshot:
        return dict(at=time.time(),rows=snapshot[0],rentals=snapshot[1],hpcc_slots=snapshot[2])


def _update_pool_display(path,cli,force):
    with path.with_suffix(".lock").open("a") as writer:
        try:
            (fcntl.flock if fcntl else (lambda *a, **k: None))(writer,getattr(fcntl, 'LOCK_EX', 2) | getattr(fcntl, 'LOCK_NB', 4))
        except BlockingIOError:
            return
        last = _read_pool_display(path)
        if last and not force and time.time()-last["at"] < 10:
            return
        data = _query_pool_display(cli)
        if data is None:
            raise ValueError("No pool reading")
        with tempfile.NamedTemporaryFile(mode="w",dir=path.parent,delete=False) as tmp:
            json.dump(data,tmp)
        os.replace(tmp.name,path)


def run_tui_popup(
    state_home: Path,
    initial_status: dict | None = None,
    *,
    auto_close_ms: int = 0,
    session_id: str | None = None,
    simulate_race: bool = False,
    initial_target: str | None = None,
    initial_targets: list[str] | None = None,
    initial_model_family: str | None = None,
    initial_instance_slots: int | None = None,
    acquire_on_start: bool = False,
    initial_step: str = "gpu_select",
    setup_values: str = "",
    initial_limits: dict | None = None,
) -> dict:
    if not (sys.stdin.isatty() and sys.stdout.isatty()):
        return {
            "ok": False,
            "error": "Run instance-manager in an interactive terminal, or use instance-manager --help.",
        }

    if simulate_race or is_simulate_mode():
        enable_simulate_mode(state_home)
        simulate_race = True

    design = _tesolo_design()
    theme = load_im_theme(state_home)
    saved = load_saved_instance(state_home, session_id=session_id)

    init_mf = normalize_model_family(initial_model_family or saved.get("model_family") or saved.get("model"))
    init_target = str(initial_target or saved.get("target") or "desktop").strip().lower()
    if init_target not in TARGET_BY_ID:
        init_target = MODEL_FAMILIES[init_mf]["default_target"]
    if (
        not initial_target
        and initial_model_family
        and normalize_model_family(initial_model_family) in (FLASH_NEXT_MODEL_FAMILY, DEEPSEEK41_MODEL_FAMILY)
        and saved.get("model_family") != normalize_model_family(initial_model_family)
    ):
        if init_target not in ("g4", "a100", "h100"):
            init_target = "g4"
    if init_mf not in compatible_families_for_target(init_target):
        init_mf = offered_family(init_target)
    init_colab_slot = str(saved.get("slot") or "auto")
    if init_colab_slot not in COLAB_SLOT_STRS:
        init_colab_slot = "auto"

    def _clamp_instance_slots(tid: str, mf: str, want: int | None) -> int:
        opts = valid_instance_slots(tid, mf)
        if not opts:
            return 1
        if want is None or int(want) <= 0:
            return opts[0]
        return int(want)

    def _defaults_for(
        tid: str,
        use_saved: bool = False,
        model_family: str | None = None,
        instance_slots: int | None = None,
    ) -> dict:
        mf = normalize_model_family(model_family or (state["params"].get("model_family") if "state" in locals() else init_mf))
        if mf not in compatible_families_for_target(tid):
            mf = offered_family(tid)
        want_inst = (
            instance_slots
            if instance_slots is not None
            else (
                int(saved.get("instance_slots") or 1)
                if use_saved
                else int(state["params"].get("instance_slots") or 1) if "state" in locals() else 1
            )
        )
        eff_inst = _clamp_instance_slots(tid, mf, want_inst)
        t = TARGET_BY_ID[tid]
        def_pid = (
            default_preset_id_for(tid, mf, instance_slots=eff_inst)
            or default_preset_id_for(tid, mf)
            or t["default_preset"]
        )
        def_preset = resolve_preset(def_pid) or PRESET_BY_ID[t["default_preset"]]
        d = preset_params_dict(
            def_preset,
            idle_timeout=_idle_minutes(tid, saved if saved.get("target")==tid else None),
            colab_slot=init_colab_slot if use_saved else "auto",
        )
        if d["instance_slots"] != eff_inst:
            d["instance_slots"] = eff_inst
            d["preset_id"] = None
        if (
            use_saved
            and saved.get("target") == tid
            and normalize_model_family(saved.get("model_family")) == mf
            and int(saved.get("instance_slots") or 1) == eff_inst
        ):
            q_tbl = quants_for_family(mf)
            for k in (*_ENGINE_KEYS, "quant", "engram", "ctx", "per_instance_ctx", "output_limit", "kv_type", "slots", "subagents", "spawn_depth", "depth", "parent_comp", "child_comp", "extra_ot", "ple_quant"):
                if k in saved and saved[k] is not None:
                    if k == "quant" and saved[k] not in q_tbl:
                        continue
                    d[k] = saved[k]
            if mf == FLASH_NEXT_MODEL_FAMILY:
                d["engram"] = "cpu"
                d["ple_quant"] = normalize_ple_quant(d.get("ple_quant"), mf)
            elif mf == DEEPSEEK41_MODEL_FAMILY:
                d["engram"] = "cpu"
                d["ple_quant"] = ""
            else:
                if t["lock_quant"]:
                    d["quant"] = t["lock_quant"]
                if t["lock_engram"]:
                    d["engram"] = t["lock_engram"]
            if not saved.get("per_instance_ctx"):
                d["per_instance_ctx"] = _window_limit(dict(d,per_instance_ctx=None))
            d["preset_id"] = match_preset_id(d)
        return d

    lock = threading.RLock()
    init_inst = initial_instance_slots if (initial_instance_slots and initial_instance_slots > 0) else (
        int(saved.get("instance_slots") or 1) if saved.get("target") == init_target else 1
    )
    init_params = _defaults_for(init_target, use_saved=(initial_instance_slots is None), model_family=init_mf, instance_slots=init_inst)
    if setup_values:
        # Reopen editable controls, never a launch instruction or a lease from the parent.
        try:
            draft = json.loads(setup_values)
            if not isinstance(draft,dict) or initial_step!="gpu_config" or not initial_target:
                raise ValueError
            allowed = set(design.CONTROLS) | {"ple_quant"}
            if not set(draft).issubset(allowed) or any(type(v) not in (str,int,bool) for v in draft.values()):
                raise ValueError
            updated = dict(init_params,**draft)
            _engine_fields(updated)
            if str(updated["colab_slot"]) not in ("1","2","auto"):
                raise ValueError
            if updated["quant"] not in quants_for_family(init_mf) or updated["engram"] not in ("cpu","gpu"):
                raise ValueError
            if updated["kv_type"] not in dict(kv_options_for_family(init_mf)) or updated["depth"] not in DEPTH_OPTIONS:
                raise ValueError
            if any(type(updated[k]) is not int or updated[k]<0 for k in ("ctx","per_instance_ctx","instance_slots","slots","output_limit","idle_timeout","subagents","spawn_depth","parent_comp","child_comp")):
                raise ValueError
            if not (1<=updated["output_limit"]<=2147483647 and 1<=updated["slots"]<=2147483647 and 1<=updated["instance_slots"]<=2147483647 and 0<=updated["subagents"]<=2147483647 and updated["ctx"]>0):
                raise ValueError
            if any(type(updated[k]) is not bool for k in ("stop_colab","apply_desktop_backend")):
                raise ValueError
            updated["per_instance_ctx"] = _window_limit(updated)
            updated["extra_ot"] = _auto_rebalance_extra_ot(init_target,updated)
            updated["preset_id"] = match_preset_id(updated)
            init_params = updated
        except (ValueError,TypeError,KeyError):
            return {"ok":False, "error":"Could not restore these tuning values. Keep using the original window."}
    _apply_limits(init_params, initial_limits)
    init_hw_idx = next((i for i, t in enumerate(TARGETS) if t["id"] == init_target), 0)
    BIG_GPU_RACE_SET = {"g4", "a100", "h100"}
    COLAB_TARGET_IDS = [t["id"] for t in TARGETS if t["id"] != "desktop"]
    init_race_set = {
        str(x).strip().lower()
        for x in (initial_targets or [])
        if str(x).strip().lower() in COLAB_TARGET_IDS
    }
    start_mode = "gpu_config" if initial_step == "gpu_config" else "gpu_select"
    state: dict = {
        "params": init_params,
        "explicit_limits": dict(initial_limits or {}),
        "status": dict(initial_status) if initial_status else {},
        "status_loaded": bool(initial_status),
        "price_loading": False,
        "cu_syncing": False,
        "winner_allocated_mono": 0.0,
        "price_generation": 0,
        "next_price": 0.0,
        "status_generation": 0,
        "status_loading": False,
        "next_status": 0.0 if not initial_status else time.monotonic() + 10,
        "focus": init_hw_idx,
        "finetune_expanded": True,  # Always expanded by default on Step 2; [T] optionally folds manually
        "mode": start_mode,  # "gpu_select" | "gpu_config" | "account" | "oauth" | "busy" | "racing" | "reset" | "error"
        "prev_mode": start_mode,
        "account_index": 0,
        "account_loading": False,
        "account_switch_gen": 0,
        "colab_accounts_snapshot": list((initial_status or {}).get("accounts") or ((initial_status or {}).get("colab_auth") or {}).get("accounts") or []),
        "oauth_url": "",
        "oauth_msg": "",
        "oauth_code": "",
        "oauth_busy": False,
        "busy_pct": 0,
        "busy_msg": "",
        "busy_detail": "",
        "busy_stage": "",
        "busy_attempt": 0,
        "busy_target": "",
        "busy_kind": "",
        "busy_started": 0.0,
        "launch_gen": 0,
        "active_proc": None,
        "cancel_event": None,
        "error_msg": "",
        "toast": "",
        "toast_until": 0.0,
        "race_selected": set(init_race_set),
        "race_targets": [],
        "race_status": {},
        "race_winner": None,
        "newly_allocated_winner": False,
        "reuse_live_slot": None,
        "last_base_preset_id": str(init_params.get("preset_id") or TARGET_BY_ID[init_target]["default_preset"]),
        "winner_model_family": init_mf,
        "winner_instance_slots": init_params["instance_slots"],
        "winner_preset_idx": 0,
        "winner_esc_confirm": False,
        "preconfig": None,
        "preconfig_editing": False,
        "race_setup": None,
        "result": {"ok": False, "cancelled": True},
        "done": False,
        "dirty": True,
    }

    def _attachable_live_slots() -> list[dict]:
        slots_m = normalize_colab_slots(state.get("status"))
        pool_rows = state.get("pool_rows") or {}
        out: list[dict] = []
        for sn in COLAB_SLOT_NUMS:
            s = _pool_slot(slots_m[sn], pool_rows.get(sn))
            if (s.get("active") and s.get("healthy") and not s.get("allocated_only")
                    and not s.get("launch_active") and not s.get("te_orch") and not s.get("full")
                    and int(s.get("free_instance_slots") or 0) > 0):
                out.append(s)
        return out

    def _hpcc_rows() -> list[dict]:
        rows = state.get("pool_hpcc")
        if isinstance(rows, list) and rows:
            return rows
        cached = state.get("_local_hpcc_slots")
        if cached is None:
            cached = _read_local_hpcc_slots()
            state["_local_hpcc_slots"] = cached
        return cached

    def _non_hpcc_rentals() -> list[dict]:
        rentals = state.get("pool_rentals", state.get("rentals") or [])
        out = []
        for idx, r in enumerate(rentals):
            if not isinstance(r, dict):
                continue
            if str(r.get("vendor") or "").lower() == "hpcc":
                continue
            rid = str(r.get("id") or f"r{idx + 1}")
            out.append(dict(r, id=rid))
        return out

    def _is_finetune_expanded(term_rows: int) -> bool:
        return bool(state.get("finetune_expanded", True))

    def _visible_local_slots() -> list[tuple[str, str, dict | None]]:
        """Local (Custom) slots: Local 1 = Desktop, Local 2.. = HPCC / custom GPUs, min 4 slots (+1 when all full)."""
        entries: list[tuple[str, str, dict | None]] = [("local", "Local 1", None)]
        for s in _hpcc_rows():
            idx = len(entries) + 1
            entries.append((f"hpcc:{s['slot']}", f"Local {idx}", s))
        configured = len(entries)
        desk = _slot_row(0)
        in_use = (1 if (desk.get("active") or desk.get("healthy")) else 0) + sum(1 for s in _hpcc_rows() if s.get("active") or s.get("ready") or s.get("external"))
        target_n = max(4, configured + (1 if configured >= 4 and in_use >= configured else 0))
        while len(entries) < target_n:
            idx = len(entries) + 1
            entries.append((f"local_empty:{idx}", f"Local {idx}", None))
        return entries

    def _visible_colab_slots() -> list[int]:
        """Colab slots: 4 standard slots (Colab 1..4), expanding dynamically to 5..8 when 4 are full or higher slots are active."""
        active_nums = []
        for sn in COLAB_SLOT_NUMS:
            x = _slot_row(sn)
            if x.get("active") or x.get("healthy") or x.get("launch_active") or x.get("allocated_only") or int(x.get("bound_window_count") or 0) > 0:
                active_nums.append(sn)
        highest = max(active_nums) if active_nums else 0
        count = max(4, highest, len(active_nums) + 1 if len(active_nums) >= 4 else 4)
        return list(COLAB_SLOT_NUMS[:min(len(COLAB_SLOT_NUMS), count)])

    def _visible_rental_slots() -> list[tuple[str, str, dict | None]]:
        """TEGPU Rentals: 4 standard slots (Rental 1..4), expanding dynamically to 5+ when all 4 are active."""
        active_r = _non_hpcc_rentals()
        target_n = max(4, len(active_r) + (1 if len(active_r) >= 4 else 0))
        out: list[tuple[str, str, dict | None]] = []
        for idx in range(target_n):
            num = idx + 1
            if idx < len(active_r):
                r = active_r[idx]
                out.append((f"rental:{r['id']}", f"Rental {num}", r))
            else:
                out.append((f"rent_empty:{num}", f"Rental {num}", None))
        return out

    def _control_rows(term_rows: int | None = None, *, for_mode: str | None = None) -> list[tuple[str, str]]:
        if term_rows is None:
            _, term_rows = design.size()
        eff_mode = for_mode or (state["mode"] if state["mode"] in ("gpu_select", "gpu_config") else state.get("prev_mode", "gpu_select"))
        rows: list[tuple[str, str]] = []
        if eff_mode == "gpu_select" and not state.get("slot_picker"):
            local_entries = [(k, lbl) for k, lbl, _ in _visible_local_slots()]
            colab_entries = [(f"slot:{n}", f"Colab {n}") for n in _visible_colab_slots()]
            rental_entries = [(k, lbl) for k, lbl, _ in _visible_rental_slots()]
            return (
                local_entries
                + colab_entries
                + rental_entries
                + ([("app:solo", "TESolo"), ("app:harness", "TEHarness")] if os.environ.get("TE_IM_APPS") == "1" else [])
            )
        if eff_mode == "gpu_select":
            for a_slot in _attachable_live_slots():
                rows.append((f"attach:{a_slot['slot']}", f"Attach Instance {a_slot['slot']}"))
            rows.extend((f"hw:{t['id']}", format_target_short(t["id"])) for t in TARGETS)
            rows.append(("btn:select_gpu", "Select GPU"))
            return rows

        tid = state["params"]["target"]
        mf = normalize_model_family(state["params"].get("model_family"))
        inst_n = max(1, int(state["params"].get("instance_slots") or 1))
        if state.get("te_orch") and _te_orch_on():
            # TE Orch has no options: the card decides everything (owner, 2026-12-26).
            return [("step:instance_slots", "Instance Slots"), ("btn:launch", "Launch")]
        rows.append(("step:model", "Base Model"))
        rows.append(("step:instance_slots", "Instance Slots"))
        rows.extend((key,design.CONTROLS[key[5:]]) for key in design.LIMIT_KEYS.values())
        # Presets are back (owner, 2026-12-24): pick one, then change any setting; U resets to a fitted start.
        for cp in presets_for(tid, mf, instance_slots=inst_n):
            rows.append((f"preset:{cp['id']}", cp["label"]))
        if _is_finetune_expanded(term_rows):
            packed = _independent(state["params"])
            rows.extend([
                ("ctrl:quant", "Quantization"),
                *_engine_rows(state["params"]),
                *([] if packed or mf == PRIVATE_MODEL_DISABLED else [("ctrl:engram", MODEL_FAMILIES[mf]["ple_label"])]),
                ("ctrl:ctx", "KV Cache Pool (-c)"),
                *([] if packed else [("ctrl:kv_type", "KV Precision")]),
                ("ctrl:subagents", "Subagents / Inst"),
                ("ctrl:depth", "Collective Depth"),
                ("ctrl:spawn_depth", "Max Spawn Depth"),
                ("ctrl:parent_comp", "Parent Compress"),
                ("ctrl:child_comp", "Subagent Compress"),
            ])
            if tid == "desktop":
                rows.append(("ctrl:stop_colab", "Stop Colab on Switch"))
                rows.append(("ctrl:apply_desktop_backend", "Apply Desktop Backend"))
            elif tid != "hpcc":
                if not state.get("race_winner"):
                    rows.append(("ctrl:colab_slot", "Colab Instance"))
        else:
            rows.append(("toggle:finetune", "Fine-Tune"))
        rows.append(("btn:launch", "Launch"))
        return rows

    def _focus_row(key: str, *, for_mode: str | None = None) -> None:
        c_rows = _control_rows(for_mode=for_mode)
        for i, (rk, _) in enumerate(c_rows):
            if rk == key:
                state["focus"] = i
                return

    def _enter_gpu_config(
        tid: str,
        *,
        winner_obj: dict | None = None,
        newly_allocated: bool = False,
        reuse_slot: int | None = None,
        allocation: dict | None = None,
    ) -> None:
        cur_mf = normalize_model_family(state["params"].get("model_family") or init_mf)
        if cur_mf not in compatible_families_for_target(tid):
            cur_mf = offered_family(tid)
        cur_inst = _clamp_instance_slots(tid, cur_mf, int(state["params"].get("instance_slots") or 1))
        prev_slot = str(state["params"].get("colab_slot") or "auto")
        use_sv = bool(saved.get("target") == tid and initial_instance_slots is None)
        new_p = _defaults_for(tid, use_saved=use_sv, model_family=cur_mf, instance_slots=cur_inst)
        if tid == state["params"]["target"]:
            new_p["idle_timeout"] = state["params"]["idle_timeout"]
        # Reopening a running GPU starts from what the backend is serving.
        # A preset ID alone cannot describe the window limit or custom tuning.
        if (tid == "desktop" or reuse_slot in COLAB_SLOT_NUMS) and not newly_allocated and not setup_values:
            if tid == "desktop":
                live = (state.get("status") or {}).get("desktop") or {}
                if "instance_slots" not in live:
                    current = load_desktop_slot_state() or {}
                    live = dict(current, healthy=bool(current.get("active")),
                                idle_timeout_min=_desktop_idle_minutes(current))
            else:
                live = allocation or normalize_colab_slots(state.get("status") or {})[reuse_slot]
            configured = live.get("healthy") or (allocation and live.get("active") and live.get("locked_preset_config"))
            runs = str(live.get("model_family") or DEFAULT_MODEL_FAMILY).strip().lower()
            if configured and live.get("target") == tid and runs in compatible_families_for_target(tid):
                locked = live.get("locked_preset_config") or {}
                active_family = normalize_model_family(live.get("model_family") or locked.get("model_family") or cur_mf)
                cur_mf = cur_mf if initial_model_family else active_family
                live_count = int(live.get("instance_slots") or 1)
                cur_inst = initial_instance_slots or live_count
                new_p = _defaults_for(tid, model_family=cur_mf, instance_slots=cur_inst)
                if new_p["instance_slots"] == live_count and cur_mf == active_family:
                    for key in (*_ENGINE_KEYS, "quant", "engram", "ple_quant", "extra_ot", "ctx", "per_instance_ctx", "output_limit",
                                "kv_type", "slots", "subagents", "spawn_depth", "depth", "parent_comp", "child_comp"):
                        value = live.get(key) if live.get(key) is not None else locked.get(key)
                        if value is not None and (value or key not in ("slots", "ctx", "quant", "engram", "kv_type", "per_instance_ctx")):
                            new_p[key] = value
                    new_p["per_instance_ctx"] = _window_limit(new_p)
                    new_p["preset_id"] = match_preset_id(new_p)
                new_p["idle_timeout"] = _idle_minutes(tid, live, locked)
        if isinstance(winner_obj, dict) and winner_obj.get("slot"):
            new_p["colab_slot"] = str(int(winner_obj["slot"]))
        elif reuse_slot in COLAB_SLOT_NUMS:
            new_p["colab_slot"] = str(int(reuse_slot))
        elif tid != "desktop":
            new_p["colab_slot"] = prev_slot
        _apply_limits(new_p, initial_limits)
        state["params"] = new_p
        state["last_base_preset_id"] = str(
            new_p.get("preset_id")
            or default_preset_id_for(tid, cur_mf, instance_slots=new_p["instance_slots"])
            or TARGET_BY_ID[tid]["default_preset"]
        )
        state["race_winner"] = dict(winner_obj) if isinstance(winner_obj, dict) else None
        state["newly_allocated_winner"] = bool(newly_allocated and isinstance(winner_obj, dict))
        if newly_allocated and tid != "desktop":
            state["winner_allocated_mono"] = time.monotonic()
            state["cu_syncing"] = True
        else:
            state["cu_syncing"] = False
        state["reuse_live_slot"] = reuse_slot
        state["reuse_allocation_id"] = (allocation or {}).get("allocation_id")
        state["winner_model_family"] = cur_mf
        state["winner_instance_slots"] = new_p["instance_slots"]
        state["winner_esc_confirm"] = False
        state["mode"] = "gpu_config"
        state["prev_mode"] = "gpu_config"
        act_pid = new_p.get("preset_id") or match_preset_id(new_p)
        _focus_row("step:model", for_mode="gpu_config")
        if act_pid:
            _focus_row(f"preset:{act_pid}", for_mode="gpu_config")
        state["dirty"] = True

    def _open_race_setup(order: list[str], at: int = 0, chosen: dict | None = None) -> None:
        """A race sets up each of its GPUs first (preset, model, limits). Nothing is requested until the last one is confirmed."""
        chosen = dict(chosen or {})
        tid = order[at]
        state["explicit_limits"] = {}
        _enter_gpu_config(tid, winner_obj=None, newly_allocated=False, reuse_slot=None)
        if tid in chosen:
            state["params"] = dict(chosen[tid])
            pid = state["params"].get("preset_id") or match_preset_id(state["params"])
            if pid:
                _focus_row(f"preset:{pid}", for_mode="gpu_config")
        state["race_setup"] = {"order": list(order), "at": at, "chosen": chosen}
        state["preconfig_editing"] = True
        more = f"Enter goes on to {format_target_short(order[at+1])}." if at + 1 < len(order) else "Enter starts the race."
        state["toast"] = f"Race setup {at+1} of {len(order)} · {format_target_short(tid)} · no GPU requested yet · {more}"
        state["toast_until"] = time.monotonic() + 6.0
        state["dirty"] = True

    def _refused_text(res: dict, fallback: str, waiting: bool = False) -> str:
        """Google's refusal of one more GPU (HTTP 412), in plain words, naming what already runs on the account."""
        raw = str(res.get("error") or fallback)
        if res.get("code") != "COLAB_TOO_MANY_ASSIGNMENTS" and "precondition failed" not in raw.lower():
            return raw
        acct = str(res.get("profile") or "").strip().lower()
        running = []
        for n, s in normalize_colab_slots(state.get("status") or {}).items():
            if not (s.get("active") or s.get("launch_active")) or str(n) == str(res.get("slot")):
                continue
            prof = str(s.get("profile") or "").strip().lower()
            if not acct or not prof or prof == acct:
                running.append(f"{format_target_short(s.get('target'))} in Colab {n}" if s.get("target") in TARGET_BY_ID else f"Colab {n}")
        who = f"the {acct} account" if acct else "this Colab account"
        if waiting:
            return (f"Google is not giving {who} another GPU yet" + (f" (running: {', '.join(running)})" if running else "")
                    + ". Trying again until one is free. Esc stops.")
        if running:
            return (f"Google refused another GPU on {who}. Already running: {', '.join(running)}. "
                    "Join that GPU, or stop it, then start again. Your setup is kept.")
        return (f"Google refused another GPU on {who}. This usually means it already runs as many GPUs as Google allows right now; "
                "it can also be a short usage or capacity limit. Your setup is kept: try again later or choose another account with C.")

    def _reset_fitted_start() -> None:
        """U: back to the fitted starting point for this GPU, model and window count."""
        cur = state["params"]
        tid = cur["target"]
        mf = normalize_model_family(cur.get("model_family"))
        fresh = _defaults_for(tid, use_saved=False, model_family=mf,
                              instance_slots=max(1, int(cur.get("instance_slots") or 1)))
        fresh["idle_timeout"] = cur.get("idle_timeout", fresh.get("idle_timeout"))
        if tid != "desktop":
            fresh["colab_slot"] = str(cur.get("colab_slot") or "auto")
        state["params"] = fresh
        state["toast"] = "Reset to the fitted start for this GPU and model."
        state["toast_until"] = time.monotonic() + 2.5
        state["dirty"] = True

    def _select_model_family(mf_new: str, *, keep_focus_on_step: bool = False) -> None:
        mf_norm = normalize_model_family(mf_new)
        cur_tid = state["params"]["target"]
        if not target_compatible_with_family(cur_tid, mf_norm):
            state["toast"] = f"{MODEL_FAMILIES[mf_norm]['short']} does not run on {format_target_short(cur_tid)}."
            state["toast_until"] = time.monotonic() + 3.5
            state["dirty"] = True
            return
        prev_slot = str(state["params"].get("colab_slot") or "auto")
        prev_inst = max(1, int(state["params"].get("instance_slots") or 1))
        valid_insts = tuple(valid_instance_slots(cur_tid, mf_norm))
        eff_req_inst = prev_inst if prev_inst in valid_insts else (1 if 1 in valid_insts else (valid_insts[0] if valid_insts else 1))
        state["params"] = dict(_defaults_for(cur_tid, use_saved=False, model_family=mf_norm, instance_slots=eff_req_inst),
                               idle_timeout=state["params"]["idle_timeout"])
        _apply_limits(state["params"], state["explicit_limits"])
        if cur_tid != "desktop":
            state["params"]["colab_slot"] = prev_slot
        state["last_base_preset_id"] = str(state["params"].get("preset_id") or TARGET_BY_ID[cur_tid]["default_preset"])
        state["winner_model_family"] = mf_norm
        state["winner_instance_slots"] = state["params"]["instance_slots"]
        if keep_focus_on_step:
            _focus_row("step:model")
        elif state["mode"] == "gpu_config":
            _focus_row("step:model")
        eff_inst = state["params"]["instance_slots"]
        if mf_norm == DEEPSEEK41_MODEL_FAMILY:
            state["toast"] = f"Model -> DeepSeek-V4.1-Flash-1214 ({format_target_short(cur_tid)} · {eff_inst} inst)"
        elif mf_norm == FLASH_NEXT_MODEL_FAMILY:
            state["toast"] = f"Model -> Qwen3.8-Flash-Next (125B · {format_target_short(cur_tid)} · {eff_inst} inst)"
        elif mf_norm == DISABLED_LEGACY_MODEL_FAMILY:
            state["toast"] = f"Model -> Qwen4 quantized ({format_target_short(cur_tid)} · {eff_inst} inst)"
        elif mf_norm == QWEN4_BASE_MODEL_FAMILY:
            state["toast"] = f"Model -> Qwen4 Base · Stock GGUF ({format_target_short(cur_tid)} · {eff_inst} inst)"
        else:
            state["toast"] = f"Model -> {MODEL_FAMILIES[mf_norm]['short']} ({format_target_short(cur_tid)} · {eff_inst} inst)"
        state["toast_until"] = time.monotonic() + 3.0
        state["dirty"] = True

    def _select_target(tid: str) -> None:
        prev_slot = str(state["params"].get("colab_slot") or "auto")
        mf = normalize_model_family(state["params"].get("model_family"))
        if mf not in compatible_families_for_target(tid):
            mf = offered_family(tid)
        prev_inst = max(1, int(state["params"].get("instance_slots") or 1))
        state["params"] = _defaults_for(tid, use_saved=False, model_family=mf, instance_slots=prev_inst)
        if tid != "desktop":
            state["params"]["colab_slot"] = prev_slot
        state["last_base_preset_id"] = str(state["params"].get("preset_id") or TARGET_BY_ID[tid]["default_preset"])
        state["dirty"] = True

    def _select_instance_slots(inst_new: int, *, keep_focus_on_step: bool = False) -> None:
        tid = state["params"]["target"]
        mf = normalize_model_family(state["params"].get("model_family"))
        prev_slot = str(state["params"].get("colab_slot") or "auto")
        eff_inst = _clamp_instance_slots(tid, mf, inst_new)
        state["params"] = dict(_defaults_for(tid, use_saved=False, model_family=mf, instance_slots=eff_inst),
                               idle_timeout=state["params"]["idle_timeout"], **_engine_fields(state["params"]))
        _apply_limits(state["params"], state["explicit_limits"])
        if _independent(state["params"]):
            state["params"]["preset_id"] = match_preset_id(state["params"])
        if tid != "desktop":
            state["params"]["colab_slot"] = prev_slot
        state["last_base_preset_id"] = state["params"].get("preset_id")
        if keep_focus_on_step:
            _focus_row("step:instance_slots")
        elif state["params"].get("preset_id"):
            _focus_row("preset:"+state["params"]["preset_id"])
        n_match = len(presets_for(tid, mf, instance_slots=eff_inst))
        state["toast"] = f"{eff_inst} window{'s' if eff_inst != 1 else ''} · {n_match} presets · shared GPU"
        state["toast_until"] = time.monotonic() + 3.0
        state["dirty"] = True

    def _te_orch_offered() -> bool:
        return os.environ.get("TE_IM_FOR_TEHARNESS") == "1"

    def _te_orch_on() -> bool:
        return bool(state.get("te_orch")) and _te_orch_offered() and int(state["params"].get("instance_slots") or 1) == 1

    def _select_te_orch(*, keep_focus_on_step: bool = False) -> None:
        """TE Orch: one window with the whole GPU. TEHarness makes that window a TE Orch lead."""
        if int(state["params"].get("instance_slots") or 1) != 1:
            _select_instance_slots(1, keep_focus_on_step=keep_focus_on_step)
        state["te_orch"] = True
        state["toast"] = "TE Orch · one window with the whole GPU"
        state["toast_until"] = time.monotonic() + 3.0
        state["dirty"] = True
        _focus_row("step:instance_slots")

    def _te_orch_result(res: dict) -> dict:
        if (res.get("ok") and _te_orch_offered() and state.get("te_orch")
                and int(state["params"].get("instance_slots") or 1) == 1):
            return dict(res, teOrch=True)
        return res

    def _cycle_instance_slots(delta: int = 1, *, keep_focus_on_step: bool = False) -> None:
        tid = state["params"]["target"]
        mf = normalize_model_family(state["params"].get("model_family"))
        opts = list(valid_instance_slots(tid, mf)) + (["orch"] if _te_orch_offered() else [])
        cur_inst = max(1, int(state["params"].get("instance_slots") or 1))
        cur = "orch" if (state.get("te_orch") and cur_inst == 1 and "orch" in opts) else cur_inst
        idx = opts.index(cur) if cur in opts else (-1 if delta>0 else 0)
        nxt = opts[(idx + delta) % len(opts)]
        if nxt == "orch":
            _select_te_orch(keep_focus_on_step=keep_focus_on_step)
            return
        state["te_orch"] = False
        _select_instance_slots(nxt, keep_focus_on_step=keep_focus_on_step)

    def _preset_values(pr):
        old = state["params"]
        values = preset_params_dict(pr, idle_timeout=old.get("idle_timeout",15),
                                    colab_slot=old.get("colab_slot","auto"))
        for key in ("stop_colab","apply_desktop_backend"):
            values[key] = old.get(key,False)
        return values

    def _apply_preset(pid: str) -> None:
        pr = resolve_preset(pid)
        if pr is None:
            return
        state["params"] = _preset_values(pr)
        state["explicit_limits"] = {}
        state["last_base_preset_id"] = str(pr["id"])
        state["toast"] = "Selected " + pr["label"].split(" (")[0] + " · edit any setting"
        state["toast_until"] = time.monotonic() + 2.5
        state["dirty"] = True

    def _cycle_card_preset(delta: int = 1) -> None:
        tid = state["params"]["target"]
        mf = normalize_model_family(state["params"].get("model_family"))
        inst_n = max(1, int(state["params"].get("instance_slots") or 1))
        plist = presets_for(tid, mf, instance_slots=inst_n)
        if not plist:
            return
        keys = _control_rows()
        focused = keys[min(state["focus"],len(keys)-1)][0]
        cur_pid = focused[7:] if focused.startswith("preset:") else state["params"].get("preset_id") or match_preset_id(state["params"])
        cur_idx = next((i for i, p in enumerate(plist) if p["id"] == cur_pid), -1)
        nxt = plist[(cur_idx + delta) % len(plist)]
        _apply_preset(nxt["id"])
        _focus_row("preset:" + nxt["id"], for_mode="gpu_config")

    def _adjust_control(key: str, delta: int) -> None:
        _change_tuning(state,state["params"],key,delta)
        if key[5:] in _ENGINE_KEYS:
            if state["params"].get("inference_engine", "gguf") != "transformers-mixed":
                state["explicit_limits"].pop("device_budget_mib", None)
                state["explicit_limits"].pop("cpu_experts", None)
            state["explicit_limits"].update(_engine_fields(state["params"]))
        if key in ("ctrl:ctx", "ctrl:per_instance_ctx", "ctrl:slots", "ctrl:output_limit", "ctrl:parent_comp", "ctrl:child_comp"):
            # Carry typed values across a window-count or family change.
            # An explicit preset selection intentionally replaces tuning.
            explicit = state["explicit_limits"]
            if key in ("ctrl:ctx", "ctrl:per_instance_ctx", "ctrl:slots", "ctrl:output_limit"):
                explicit[key[5:]] = state["params"][key[5:]]
            for name in ("ctx", "per_instance_ctx"):
                if name in explicit or key in ("ctrl:parent_comp", "ctrl:child_comp"):
                    explicit[name] = state["params"][name]

    def _control_display(key: str, params=None) -> str:
        p = params if params is not None else state["params"]
        if key[5:] in _ENGINE_KEYS:
            return _engine_display(p,key)
        if key in design.LIMIT_KEYS.values():
            return _size_label(design,key[5:],p[key[5:]])
        mf = normalize_model_family(p.get("model_family"))
        is_fn = mf == FLASH_NEXT_MODEL_FAMILY
        t = TARGET_BY_ID[p["target"]]
        if key == "ctrl:quant":
            q_tbl = quants_for_family(mf)
            s = q_tbl.get(p["quant"], next(iter(q_tbl.values())))["short"]
            return f"{s} [locked]" if (mf in QWEN4_FAMILIES and t["lock_quant"]) else s
        if key == "ctrl:engram":
            if mf == DEEPSEEK41_MODEL_FAMILY:
                return "SSD mmap [locked]"
            if is_fn:
                pq = normalize_ple_quant(p.get("ple_quant"), mf)
                pq_lbl = FLASH_NEXT_PLE_QUANTS[pq]["short"]
                if p.get("mmap_ple") or (p.get("mmap_ple") is None and p["target"] in ("desktop", "t4", "l4")):
                    return pq_lbl.replace("CPU)", "mmap)")
                return pq_lbl
            s = "GPU VRAM" if p["engram"] == "gpu" else "CPU RAM"
            return f"{s} [locked]" if t["lock_engram"] else s
        if key == "ctrl:ctx":
            return design.tokens(p["ctx"])
        if key == "ctrl:kv_type":
            return dict(kv_options_for_family(mf, p.get("inference_engine", "gguf"))).get(p["kv_type"], p["kv_type"])
        if key == "ctrl:subagents":
            return "0 (Solo · no subagents)" if int(p["subagents"]) == 0 else f"{p['subagents']} concurrent"
        if key == "ctrl:depth":
            return "auto (/reasoning)" if p["depth"] == "auto" else f"Depth {p['depth']}"
        if key == "ctrl:spawn_depth":
            return "0 (Solo · off)" if int(p["spawn_depth"]) == 0 or int(p["subagents"]) == 0 else f"Depth {p['spawn_depth']}"
        if key == "ctrl:parent_comp":
            return f"{p['parent_comp']:,}"
        if key == "ctrl:child_comp":
            if int(p["subagents"]) == 0 or int(p["child_comp"]) == 0:
                return "Off (Solo)"
            return f"{p['child_comp']:,}"
        if key == "ctrl:colab_slot":
            cs = str(p.get("colab_slot") or "auto")
            m_slot = find_matching_live_slot(state.get("status"), p["target"], cs)
            base_lbl = dict(COLAB_SLOT_OPTIONS).get(cs, cs)
            return f"{base_lbl} ⚡S{m_slot}" if m_slot else base_lbl
        if key == "ctrl:stop_colab":
            return "Yes (stops all Colab)" if p["stop_colab"] else "No (keep other windows)"
        if key == "ctrl:apply_desktop_backend":
            return "Always reload" if p["apply_desktop_backend"] else "As needed"
        return ""

    def _has_local_colab_token() -> bool:
        """True if any configured Colab token.json is present on disk (never auto-prompt OAuth when signed in)."""
        for _tp in _COLAB_TOKEN_PATHS:
            try:
                if _tp.is_file() and _tp.stat().st_size > 50:
                    return True
            except OSError:
                pass
        return False

    def _bg_fetch_status() -> None:
        with lock:
            if state["done"]:
                return
            state["status_generation"] += 1
            state["status_loading"] = True
            generation = state["status_generation"]
        try:
            st = _picker_routes(state_home)
        except (OSError,TypeError,ValueError,subprocess.SubprocessError):
            st = {"ok":False}
        with lock:
            if generation != state["status_generation"] or state["done"]:
                return
            state["status_loading"] = False
            interval = 5.0 if state["mode"] == "gpu_select" else 120.0
            state["next_status"] = time.monotonic() + (interval if st.get("ok") else 15.0)
            prev_rows = _control_rows()
            prev_fkey = prev_rows[min(state["focus"], len(prev_rows) - 1)][0] if prev_rows else None
            previous = state.get("status") or {}
            st["colab_pricing"] = previous.get("colab_pricing",{})
            if not st.get("colab_auth") and previous.get("colab_auth"):
                st["colab_auth"] = previous["colab_auth"]
            elif isinstance(st.get("colab_auth"), dict) and isinstance(previous.get("colab_auth"), dict):
                prev_ca = previous["colab_auth"]
                cur_ca = st["colab_auth"]
                if (
                    str(cur_ca.get("profile_mode") or "").lower() == str(prev_ca.get("profile_mode") or "").lower()
                    and not cur_ca.get("profile")
                    and prev_ca.get("profile")
                ):
                    merged_ca = dict(prev_ca)
                    merged_ca.update({k: v for k, v in cur_ca.items() if v is not None})
                    st["colab_auth"] = merged_ca
            state["status"] = st
            state["status_loaded"] = bool(st.get("ok"))
            if prev_fkey:
                _focus_row(prev_fkey)
                if prev_fkey.startswith("attach:") and prev_fkey not in dict(_control_rows()):
                    _focus_row("hw:" + state["params"]["target"])
            state["dirty"] = True

    harness_cli = shutil.which("teharness") if not is_simulate_mode() and os.getenv("TE_IM_FOR_TEHARNESS")=="1" else None

    try:
        display_path = _pool_display_path(harness_cli) if harness_cli else None
    except OSError:
        display_path = None
    ui_file = Path(__file__).resolve()
    ui_version = ui_file.stat().st_mtime_ns

    def _refresh_pool(force=False):
        if not harness_cli or state["done"]:
            return
        now = time.monotonic()
        if not force and now < state.get("pool_check",0):
            return
        state["pool_check"] = now + 0.5
        saved = _read_pool_display(display_path) if display_path else None
        if saved and saved["at"] > state.get("pool_at",0):
            state.update(pool_rows=saved["rows"],pool_rentals=saved["rentals"],
                         pool_hpcc=saved.get("hpcc_slots",[]),pool_at=saved["at"],
                         pool_failed=False,dirty=True)
        if state.get("pool_loading") or (not force and (now < state.get("next_pool",0) or
            time.time()-state.get("pool_at",0)<10)):
            return
        state["pool_loading"] = True
        def read_pool():
            failed = False
            try:
                if display_path:
                    _update_pool_display(display_path,harness_cli,force)
                else:
                    saved = _query_pool_display(harness_cli)
                    if not saved: raise ValueError("No reading")
                    with lock:
                        state.update(pool_rows=saved["rows"],pool_rentals=saved["rentals"],
                                     pool_hpcc=saved.get("hpcc_slots",[]),pool_at=saved["at"])
            except (OSError,ValueError,TypeError,AttributeError,subprocess.SubprocessError):
                failed = True
            finally:
                with lock:
                    state.update(pool_failed=failed,pool_loading=False,dirty=True,
                                 next_pool=time.monotonic() + (5 if failed else 1))
        threading.Thread(target=read_pool,daemon=True).start()

    def _slot_row(n):
        st = state.get("status") or {}
        native = (st.get("desktop") or {}) if not n else normalize_colab_slots(st).get(n,{})
        return _pool_slot(native,state.get("pool_rows",{}).get(n))

    def _request_routes() -> None:
        with lock:
            if state["done"] or state["status_loading"]:
                return
            state["status_loading"] = True
            threading.Thread(target=_bg_fetch_status, daemon=True).start()

    def _colab_ccu_lagging(pr_data: dict) -> bool:
        """True right after GPU allocation while Google's /tun/m/ccu-info still lags behind /tun/m/assign."""
        if not isinstance(pr_data, dict) or not pr_data.get("ok"):
            return False
        now_m = time.monotonic()
        alloc_age = now_m - float(state.get("winner_allocated_mono") or 0.0)
        winner = state.get("race_winner") if isinstance(state.get("race_winner"), dict) else {}
        win_t = str(winner.get("target") or "").strip().lower()
        win_prof = str(winner.get("profile") or "").strip().lower()
        auth_prof = str(((state.get("status") or {}).get("colab_auth") or {}).get("profile") or pr_data.get("active_profile") or "").strip().lower()
        eff_prof = win_prof if win_prof in COLAB_ACCOUNT_KEYS else auth_prof
        if win_t and win_t != "desktop" and 0 <= alloc_age < 22.0 and eff_prof:
            rd = design.colab_reading(pr_data, eff_prof, win_t, slots=(state.get("status") or {}).get("slots"))
            if not rd.get("live_now") and (rd.get("assignments") or 0) <= 1:
                return True
        slots_now = normalize_colab_slots(state.get("status"))
        accts_map = pr_data.get("accounts") if isinstance(pr_data.get("accounts"), dict) else {}
        for sn in COLAB_SLOT_NUMS:
            s_info = slots_now.get(sn) or {}
            if not (s_info.get("active") or s_info.get("allocated_only")):
                continue
            sp = str(s_info.get("profile") or eff_prof or "").strip().lower()
            a_rec = accts_map.get(sp) if isinstance(accts_map.get(sp), dict) else None
            if a_rec is not None and (int(a_rec.get("assignments_count") or 0) == 0 or float(a_rec.get("rate_cu_hr") or 0.0) <= 0.0):
                if 0 <= alloc_age < 25.0:
                    return True
        return False

    def _refresh_prices(generation: int) -> None:
        try:
            data = call_local_colab_manager(["pricing","--refresh"], timeout=25)
        except (OSError,ValueError,subprocess.SubprocessError):
            data = {}
        with lock:
            if generation != state["price_generation"] or state["done"]:
                return
            state["status"]["colab_pricing"] = data if isinstance(data,dict) else {}
            state["price_loading"] = False
            lagging = _colab_ccu_lagging(data) if isinstance(data, dict) else False
            state["cu_syncing"] = lagging
            if lagging:
                state["next_price"] = time.monotonic() + 2.0
            else:
                # policy: throttle idle pricing refresh to 120s (manual P refresh stays instant).
                state["next_price"] = time.monotonic() + (120.0 if isinstance(data,dict) and data.get("ok") else 15.0)
            state["dirty"] = True

    def _request_prices(*, changed=False) -> None:
        if is_simulate_mode() or auto_close_ms > 0:
            return
        with lock:
            if state["done"] or (state["price_loading"] and not changed):
                return
            if changed:
                state["status"].pop("colab_pricing",None)
            state["price_generation"] += 1
            state["price_loading"] = state["dirty"] = True
            threading.Thread(target=_refresh_prices,args=(state["price_generation"],),daemon=True).start()

    def _account_menu_items() -> list[dict]:
        st_a = state.get("status") or {}
        ca_now = extract_colab_account_summary(st_a) or st_a.get("colab_auth") or load_colab_account_cache(state_home) or {}
        pr_now = st_a.get("colab_pricing") if isinstance(st_a.get("colab_pricing"), dict) else {}
        pr_accts = pr_now.get("accounts") if isinstance(pr_now.get("accounts"), dict) else {}
        cur_mode = str(ca_now.get("profile_mode") or ca_now.get("mode") or ca_now.get("profile") or "auto").strip().lower()
        def_mode = str(ca_now.get("default_mode") or st_a.get("default_mode") or "").strip().lower()
        if def_mode not in COLAB_ACCOUNT_MODES:
            def_mode = ""
        eff_prof = str(ca_now.get("profile") or pr_now.get("active_profile") or "").strip().lower()
        snap_by_key = {
            str(a.get("key") or a.get("profile") or "").strip().lower(): a
            for a in (state.get("colab_accounts_snapshot") or [])
            if isinstance(a, dict)
        }
        local_slots_map = normalize_colab_slots(st_a)
        items: list[dict] = []
        for idx, k in enumerate(COLAB_ACCOUNT_KEYS, 1):
            snap = snap_by_key.get(k) or {}
            pr_info = pr_accts.get(k) if isinstance(pr_accts.get(k), dict) else {}
            email = str(snap.get("account") or pr_info.get("account") or COLAB_ACCOUNT_EMAILS.get(k, "")).strip()
            bal = pr_info.get("balance_cu") if isinstance(pr_info.get("balance_cu"), (int, float)) else snap.get("balance_cu")
            act_a = pr_info.get("assignments_count") if isinstance(pr_info.get("assignments_count"), int) else snap.get("active_assignments")
            rate_v = pr_info.get("rate_cu_hr") if isinstance(pr_info.get("rate_cu_hr"), (int, float)) else snap.get("rate_cu_hr")
            auth_ok = snap.get("authenticated") if "authenticated" in snap else (True if pr_info else None)
            el_gpus = pr_info.get("eligible_gpus") if isinstance(pr_info.get("eligible_gpus"), list) else None
            loc_sns = [sn for sn in COLAB_SLOT_NUMS if local_slots_map[sn].get("active") and local_slots_map[sn].get("profile") == k]
            if not loc_sns and isinstance(snap.get("local_slots"), list):
                loc_sns = [int(x) for x in snap["local_slots"] if x in COLAB_SLOT_NUMS]
            if auth_ok is False:
                desc, short_desc, tone = "Sign-in needed", "Sign-in", "bad"
            elif isinstance(bal, (int, float)):
                cu_str = f"{bal:,.1f} CU"
                short_desc = cu_str
                act_n = int(act_a) if isinstance(act_a, int) else None
                ext_n = max(0, act_n - len(loc_sns)) if act_n is not None else 0
                rate_s = f"{float(rate_v):.2f} CU/h" if isinstance(rate_v, (int, float)) and rate_v > 0 else ""
                if act_n and act_n > 0:
                    if loc_sns and ext_n > 0:
                        usage_tag = f"{len(loc_sns)} here + {ext_n} elsewhere"
                    elif ext_n > 0:
                        usage_tag = f"{ext_n} started elsewhere"
                    elif len(loc_sns) == 1:
                        usage_tag = f"Colab {loc_sns[0]}"
                    else:
                        usage_tag = f"{act_n} active"
                    desc = f"{cu_str} · {rate_s} · {usage_tag}" if rate_s else f"{cu_str} · {usage_tag}"
                    short_desc = f"{cu_str} · {act_n} act"
                    tone = "warn" if ext_n > 0 or bal < 10.0 else "teal"
                elif el_gpus is not None and len(el_gpus) == 1 and el_gpus[0] == "T4" and bal < 10.0:
                    desc = f"{cu_str} · T4 only"
                    tone = "warn"
                elif act_n == 0:
                    desc = f"{cu_str} · Idle"
                    tone = "good" if bal >= 10.0 else "warn"
                else:
                    desc = cu_str
                    tone = "good" if bal >= 10.0 else "warn"
            elif state.get("account_loading") or state.get("price_loading"):
                desc, short_desc, tone = "Checking…", "…", "dim"
            else:
                desc, short_desc, tone = "Unknown", "—", "dim"
            items.append({
                "key": str(idx),
                "mode": k,
                "title": k,
                "email": email,
                "desc": desc,
                "short_desc": short_desc,
                "tone": tone,
                "selected": (cur_mode == k),
                "effective": (cur_mode == "auto" and eff_prof == k),
                "is_default": (def_mode == k or bool(snap.get("is_default"))),
            })
        auto_email = f"Active: {eff_prof}" if (cur_mode == "auto" and eff_prof) else "Auto-pick best CU + lowest load"
        items.append({
            "key": str(len(COLAB_ACCOUNT_KEYS) + 1),
            "mode": "auto",
            "title": "auto",
            "email": auto_email,
            "desc": "Best account per GPU · free T4 too",
            "short_desc": "Auto",
            "tone": "teal",
            "selected": (cur_mode == "auto"),
            "effective": False,
            "is_default": (def_mode == "auto"),
        })
        return items

    def _selected_account_runtimes() -> tuple[str, list[dict]]:
        st_a = state.get("status") or {}
        ca_now = extract_colab_account_summary(st_a) or st_a.get("colab_auth") or load_colab_account_cache(state_home) or {}
        pr_now = st_a.get("colab_pricing") if isinstance(st_a.get("colab_pricing"), dict) else {}
        pr_accts = pr_now.get("accounts") if isinstance(pr_now.get("accounts"), dict) else {}
        eff_prof = str(ca_now.get("profile") or pr_now.get("active_profile") or "te").strip().lower()
        items = _account_menu_items()
        cur_i = state.get("account_index", 0) % max(1, len(items)) if items else 0
        picked_mode = items[cur_i]["mode"] if items else eff_prof
        prof = eff_prof if picked_mode == "auto" else picked_mode
        if prof not in COLAB_ACCOUNT_KEYS:
            prof = "te"
        snap_by_key = {
            str(a.get("key") or a.get("profile") or "").strip().lower(): a
            for a in (state.get("colab_accounts_snapshot") or [])
            if isinstance(a, dict)
        }
        snap = snap_by_key.get(prof) or {}
        pr_info = pr_accts.get(prof) if isinstance(pr_accts.get(prof), dict) else {}
        local_slots_map = normalize_colab_slots(st_a)

        def _match_local_slot(ep: str, sname: str, tgt: str, claimed: set[int]) -> tuple[int | None, dict | None]:
            for sn in COLAB_SLOT_NUMS:
                if sn in claimed:
                    continue
                sl = local_slots_map[sn]
                if not (sl.get("active") or sl.get("allocated_only")):
                    continue
                if sl.get("profile") and sl["profile"] != prof:
                    continue
                sl_ep = str(sl.get("colab_vm_endpoint") or "").strip()
                sl_nm = str(sl.get("session_name") or "").strip()
                if (ep and sl_ep and ep == sl_ep) or (sname and sl_nm and sname == sl_nm):
                    claimed.add(sn)
                    return sn, sl
            for sn in COLAB_SLOT_NUMS:
                if sn in claimed:
                    continue
                sl = local_slots_map[sn]
                if not (sl.get("active") or sl.get("allocated_only")):
                    continue
                if sl.get("profile") == prof and not sl.get("colab_vm_endpoint") and tgt and sl.get("target") == tgt:
                    claimed.add(sn)
                    return sn, sl
            return None, None

        runtimes: list[dict] = []
        seen_eps: set[str] = set()
        claimed_slots: set[int] = set()
        for det in (snap.get("session_details") or []):
            if not isinstance(det, dict):
                continue
            ep = str(det.get("endpoint") or "").strip()
            sname = str(det.get("name") or ep or "").strip()
            cli_nm = str(det.get("cli_name") or (sname if sname != ep and sname != "?" else "")).strip()
            if sname == "?" and ep:
                sname = ep
            if not sname:
                continue
            dedup = ep or sname
            if dedup in seen_eps:
                continue
            seen_eps.add(dedup)
            tgt = str(det.get("target") or "").strip().lower()
            loc_sn = det.get("local_slot") if det.get("local_slot") in COLAB_SLOT_NUMS else None
            loc_sl = local_slots_map.get(loc_sn) if loc_sn else None
            if loc_sn is None:
                loc_sn, loc_sl = _match_local_slot(ep, cli_nm or sname, tgt, claimed_slots)
            else:
                claimed_slots.add(loc_sn)
            hw = str(det.get("hardware") or "GPU").strip()
            shape = str(det.get("shape") or "").strip()
            hw_lbl = f"{hw} High-RAM" if "high" in shape.lower() and "high" not in hw.lower() else hw
            short_id = cli_nm or (ep[:22] + "…" if len(ep) > 23 else ep) or sname
            runtimes.append({
                "profile": prof,
                "session": sname,
                "endpoint": ep,
                "named": bool(cli_nm),
                "hw": hw_lbl,
                "short_id": short_id,
                "local_slot": loc_sn,
                "port": (loc_sl or {}).get("port") or COLAB_SLOT_PORTS.get(loc_sn),
                "bound_windows": (loc_sl or {}).get("bound_window_count", 0),
            })

        # Supplement with live /tun/m/assignments endpoints if account-status snapshot hasn't arrived yet
        for a_rec in (pr_info.get("assignments") or []):
            if not isinstance(a_rec, dict):
                continue
            ep = str(a_rec.get("endpoint") or "").strip()
            if not ep or ep in seen_eps:
                continue
            seen_eps.add(ep)
            tgt = str(a_rec.get("target") or "").strip().lower()
            loc_sn, loc_sl = _match_local_slot(ep, "", tgt, claimed_slots)
            acc_hw = str(a_rec.get("accelerator") or tgt or "GPU").upper()
            sh_raw = str(a_rec.get("machine_shape") or "").lower()
            hw_lbl = f"{acc_hw} High-RAM" if sh_raw in ("1", "high_ram", "high-ram", "hm") else acc_hw
            sess_id = (loc_sl.get("session_name") if loc_sl and loc_sl.get("session_name") else ep)
            short_id = (loc_sl.get("session_name") if loc_sl and loc_sl.get("session_name")
                        else (ep[:22] + "…" if len(ep) > 23 else ep))
            runtimes.append({
                "profile": prof,
                "session": sess_id,
                "endpoint": ep,
                "named": bool(loc_sl and loc_sl.get("session_name")),
                "hw": hw_lbl,
                "short_id": short_id,
                "local_slot": loc_sn,
                "port": (loc_sl or {}).get("port") or COLAB_SLOT_PORTS.get(loc_sn),
                "bound_windows": (loc_sl or {}).get("bound_window_count", 0),
            })
        return prof, runtimes

    def _refresh_account_status() -> None:
        with lock:
            if state["done"] or state.get("account_loading"):
                return
            state["account_loading"] = True
            state["dirty"] = True

        def _worker():
            res = call_local_colab_manager(["account", "status"], timeout=35)
            _ca_s = extract_colab_account_summary(res)
            if _ca_s:
                save_colab_account_cache(state_home, _ca_s)
            with lock:
                state["account_loading"] = False
                if isinstance(res, dict) and res.get("ok"):
                    if isinstance(res.get("accounts"), list):
                        state["colab_accounts_snapshot"] = list(res["accounts"])
                    if _ca_s:
                        st_cur = dict(state.get("status") or {})
                        st_cur["colab_auth"] = _ca_s
                        state["status"] = st_cur
                        state["status_loaded"] = True
                state["dirty"] = True

        threading.Thread(target=_worker, daemon=True).start()

    def _switch_colab_account(nxt: str, *, set_default: bool = False) -> None:
        nxt = str(nxt or "").strip().lower()
        if nxt not in COLAB_ACCOUNT_MODES:
            return
        with lock:
            gen = int(state.get("account_switch_gen") or 0) + 1
            state["account_switch_gen"] = gen
            if state.get("mode") == "account":
                state["mode"] = state.get("prev_mode", "gpu_select")
            st_cur = dict(state.get("status") or {})
            pr_accts = (st_cur.get("colab_pricing") or {}).get("accounts") if isinstance(st_cur.get("colab_pricing"), dict) else {}
            prev_def = (st_cur.get("colab_auth") or {}).get("default_mode")
            if nxt in COLAB_ACCOUNT_KEYS:
                pr_k = pr_accts.get(nxt) if isinstance(pr_accts, dict) and isinstance(pr_accts.get(nxt), dict) else {}
                opt_ca = {
                    "profile_mode": nxt,
                    "default_mode": nxt if set_default else prev_def,
                    "profile": nxt,
                    "account": str(pr_k.get("account") or COLAB_ACCOUNT_EMAILS.get(nxt, "")),
                    "authenticated": True,
                    "balance_cu": pr_k.get("balance_cu"),
                    "rate_cu_hr": pr_k.get("rate_cu_hr"),
                    "active_assignments": pr_k.get("assignments_count"),
                    "max_assignments": None,
                }
                st_cur["colab_auth"] = opt_ca
                state["status"] = st_cur
            elif set_default:
                opt_ca = dict(st_cur.get("colab_auth") or {})
                opt_ca["profile_mode"] = nxt
                opt_ca["default_mode"] = nxt
                st_cur["colab_auth"] = opt_ca
                state["status"] = st_cur
            state["toast"] = (f"Setting default Colab account -> {nxt}..." if set_default else f"Switching Colab account -> {nxt}...")
            state["toast_until"] = time.monotonic() + 8.0
            state["dirty"] = True

        def _worker():
            mgr_cmd = ["account", "default", nxt] if set_default else ["account", "use", nxt]
            res = call_local_colab_manager(mgr_cmd, timeout=35)
            _ca_s = extract_colab_account_summary(res)
            if _ca_s:
                save_colab_account_cache(state_home, _ca_s)
                # Keep current window binding metadata fresh too
                try:
                    cur_win = load_saved_instance(state_home, session_id=session_id)
                    if isinstance(cur_win, dict) and cur_win.get("base_url"):
                        for _k in ("profile_mode", "default_mode", "profile", "account", "balance_cu", "free_slots", "max_assignments"):
                            if _ca_s.get(_k) is not None:
                                cur_win[_k] = _ca_s[_k]
                        save_window_instance(state_home, session_id, cur_win)
                except Exception:
                    pass
            with lock:
                if gen != state.get("account_switch_gen") or state["done"]:
                    return
                if isinstance(res, dict) and res.get("ok") and _ca_s:
                    if isinstance(res.get("accounts"), list):
                        state["colab_accounts_snapshot"] = list(res["accounts"])
                    state["status_generation"] += 1
                    st_now = dict(state.get("status") or {})
                    st_now["colab_auth"] = _ca_s
                    state["status"] = st_now
                    state["status_loaded"] = True
                    _request_prices(changed=True)
                    used_n = _ca_s.get("active_assignments")
                    cu = _ca_s.get("balance_cu")
                    cu_t = f"{cu:,.1f} CU" if isinstance(cu, (int, float)) else ""
                    sl_t = f" · {used_n} active" if isinstance(used_n, int) else ""
                    acct_em = _ca_s.get("account") or _ca_s["profile"]
                    pfx = "Default account -> " if set_default else "Account -> "
                    state["toast"] = f"{pfx}{nxt} ({acct_em} · {cu_t}{sl_t})"
                else:
                    err = (res or {}).get("error", "switch failed") if isinstance(res, dict) else "switch failed"
                    state["toast"] = f"Account switch failed: {str(err)[:60]}"
                state["toast_until"] = time.monotonic() + 4.5
                state["dirty"] = True
            threading.Thread(target=_bg_fetch_status, daemon=True).start()

        threading.Thread(target=_worker, daemon=True).start()

    def _open_colab_account_picker() -> None:
        with lock:
            if state["mode"] in ("gpu_select", "gpu_config"):
                state["prev_mode"] = state["mode"]
            items = _account_menu_items()
            sel_idx = next((i for i, it in enumerate(items) if it.get("selected")), 0)
            state["account_index"] = sel_idx
            state["account_runtime_index"] = 0
            state["account_stop_confirm"] = None
            state["mode"] = "account"
            state["toast"] = ""
            state["dirty"] = True
        _refresh_account_status()
        _request_prices(changed=False)

    def _stop_account_runtime(prof: str, rt: dict) -> None:
        loc_sn = rt.get("local_slot")
        if loc_sn in COLAB_SLOT_NUMS:
            state["prev_mode"] = "account"
            state["account_stop_confirm"] = None
            _start_stop_colab(str(loc_sn))
            return
        sess_id = str(rt.get("session") or rt.get("endpoint") or "").strip()
        hw_lbl = str(rt.get("hw") or "Colab GPU")
        with lock:
            state["account_stop_confirm"] = None
            state["mode"] = "busy"
            state["busy_kind"] = "stop_account_runtime"
            state["busy_pct"] = 30
            state["busy_started"] = time.monotonic()
            state["busy_stage"] = "stopping"
            state["busy_attempt"] = 0
            state["busy_detail"] = f"Stopping {hw_lbl} ({rt.get('short_id') or sess_id}) on Colab {prof}..."
            state["busy_msg"] = state["busy_detail"]
            state["dirty"] = True

        def _worker():
            res = call_local_colab_manager(["account", "free-slot", "--profile", prof, "--session", sess_id], timeout=75)
            _request_prices(changed=True)
            _refresh_account_status()
            with lock:
                if state.get("busy_kind") != "stop_account_runtime":
                    return
                state["busy_kind"] = ""
                if not (isinstance(res, dict) and res.get("ok")):
                    err_m = (res or {}).get("error") if isinstance(res, dict) else "Colab runtime release unconfirmed."
                    state.update(mode="error", error_msg=str(err_m or "Colab runtime release unconfirmed."), dirty=True)
                    return
                rem_n = res.get("remaining_assignments")
                rem_s = f" · {rem_n} active remaining" if isinstance(rem_n, int) else ""
                state["mode"] = "account"
                state["account_runtime_index"] = 0
                state["toast"] = f"Stopped {hw_lbl} on Colab {prof}{rem_s}."
                state["toast_until"] = time.monotonic() + 5.0
                state["dirty"] = True
            _bg_fetch_status()

        _verify_in_background(_worker)

    def _handle_account_key(key: str) -> None:
        if key == "EOF":
            state["result"] = {"ok": False, "cancelled": True}
            state["done"] = True
            return
        if key in ("ESC", "CTRL_C", "q", "Q", "BACKSPACE"):
            if state.get("account_stop_confirm") and key in ("ESC", "BACKSPACE"):
                state["account_stop_confirm"] = None
                state["toast"] = "Cancelled stop."
                state["toast_until"] = time.monotonic() + 2.5
                state["dirty"] = True
                return
            state["account_stop_confirm"] = None
            state["mode"] = state.get("prev_mode", "gpu_select")
            state["dirty"] = True
            return
        items = _account_menu_items()
        if not items:
            state["mode"] = state.get("prev_mode", "gpu_select")
            state["dirty"] = True
            return
        prof_rt, rts = _selected_account_runtimes()
        if key in ("TAB", "LEFT", "RIGHT"):
            state["account_stop_confirm"] = None
            if rts:
                step = -1 if key == "LEFT" else 1
                state["account_runtime_index"] = (int(state.get("account_runtime_index") or 0) + step) % len(rts)
            state["dirty"] = True
            return
        if key in ("x", "X"):
            if not rts:
                state["account_stop_confirm"] = None
                state["toast"] = f"No active Colab runtimes on {prof_rt}."
                state["toast_until"] = time.monotonic() + 3.0
                state["dirty"] = True
                return
            r_idx = int(state.get("account_runtime_index") or 0) % len(rts)
            target_rt = rts[r_idx]
            pending = state.get("account_stop_confirm")
            if (isinstance(pending, dict)
                    and pending.get("profile") == prof_rt
                    and pending.get("session") == target_rt["session"]):
                _stop_account_runtime(prof_rt, target_rt)
            else:
                state["account_stop_confirm"] = {
                    "profile": prof_rt,
                    "session": target_rt["session"],
                }
                state["toast"] = ""
                state["dirty"] = True
            return
        state["account_stop_confirm"] = None
        if key in ("p", "P", "r", "R"):
            _refresh_account_status()
            _request_prices(changed=False)
            state["toast"] = "Refreshing Colab account balances & runtimes..."
            state["toast_until"] = time.monotonic() + 3.0
            state["dirty"] = True
            return
        if key in ("c", "C"):
            state["account_index"] = (state.get("account_index", 0) + 1) % len(items)
            state["account_runtime_index"] = 0
            state["dirty"] = True
            return
        if key in ("d", "D"):
            picked = items[state.get("account_index", 0) % len(items)]
            _switch_colab_account(picked["mode"], set_default=True)
            return
        if key in ("ENTER", " "):
            picked = items[state.get("account_index", 0) % len(items)]
            _switch_colab_account(picked["mode"])
            return
        by_key = {it["key"]: it for it in items}
        if key in by_key:
            state["account_index"] = int(key) - 1
            state["account_runtime_index"] = 0
            _switch_colab_account(by_key[key]["mode"])
            return

    def _cycle_colab_account() -> None:
        with lock:
            cur_ca = (state.get("status") or {}).get("colab_auth") or {}
            cur_mode = str(cur_ca.get("profile_mode") or cur_ca.get("mode") or cur_ca.get("profile") or "auto").strip().lower()
            order = (*COLAB_ACCOUNT_KEYS, "auto")
            nxt = order[(order.index(cur_mode) + 1) % len(order)] if cur_mode in order else "te"
        _switch_colab_account(nxt)

    def _active_colab_profile() -> str:
        ca_sum = extract_colab_account_summary(state.get("status")) or (state.get("status") or {}).get("colab_auth") or load_colab_account_cache(state_home) or {}
        prof = str(ca_sum.get("profile") or ca_sum.get("profile_mode") or "").strip().lower()
        return prof if prof in COLAB_ACCOUNT_KEYS else "te"

    def _active_colab_email() -> str:
        ca_sum = extract_colab_account_summary(state.get("status")) or (state.get("status") or {}).get("colab_auth") or load_colab_account_cache(state_home) or {}
        em = str(ca_sum.get("account") or "").strip()
        if em:
            return em
        return COLAB_ACCOUNT_EMAILS.get(_active_colab_profile(), _DEFAULT_COLAB_EMAIL)

    def _start_oauth(*, force: bool = False) -> None:
        oauth_em = _active_colab_email()
        with lock:
            ca_now = (state.get("status") or {}).get("colab_auth") or {}
            if not force and (ca_now.get("authenticated") or ca_now.get("token_exists") or _has_local_colab_token()):
                state["toast"] = f"Colab already signed in ({oauth_em}) — refreshing status (no OAuth needed)."
                state["toast_until"] = time.monotonic() + 4.5
                state["dirty"] = True
                threading.Thread(target=_bg_fetch_status, daemon=True).start()
                return
            state["mode"] = "oauth"
            state["oauth_code"] = ""
            state["oauth_msg"] = f"Generating Google OAuth link for {oauth_em}..."
            state["oauth_busy"] = True
            state["dirty"] = True

        def _worker():
            res = call_local_colab_manager(["oauth-start", "--account", _active_colab_profile()], timeout=30)
            with lock:
                state["oauth_busy"] = False
                if res.get("ok") and res.get("auth_url"):
                    state["oauth_url"] = res["auth_url"]
                    state["oauth_msg"] = f"Press [O] to open in browser, approve {oauth_em}, paste code below & Enter."
                elif res.get("status") == "ALREADY_EXISTS":
                    state["oauth_msg"] = "Colab token already exists — refreshing balance..."
                    threading.Thread(target=_bg_fetch_status, daemon=True).start()
                else:
                    state["oauth_msg"] = f"OAuth start error: {res.get('error', 'unknown')}"
                state["dirty"] = True

        threading.Thread(target=_worker, daemon=True).start()

    def _submit_oauth_code() -> None:
        oauth_em = _active_colab_email()
        with lock:
            code = state["oauth_code"].strip()
            if not code:
                state["oauth_msg"] = "Paste the Google authorization code first, then press Enter."
                state["dirty"] = True
                return
            state["oauth_busy"] = True
            state["oauth_msg"] = "Verifying code & saving mode-0600 token on Desktop..."
            state["dirty"] = True

        def _worker():
            res = call_local_colab_manager(["oauth-finish", "--account", _active_colab_profile(), "--code-stdin"], stdin_text=code + "\n", timeout=45)
            with lock:
                state["oauth_busy"] = False
                if res.get("ok"):
                    state["oauth_code"] = ""
                    state["mode"] = state.get("prev_mode", "gpu_select")
                    state["toast"] = f"Connected {oauth_em} Colab!"
                    state["toast_until"] = time.monotonic() + 4.0
                    _request_prices(changed=True)
                    threading.Thread(target=_bg_fetch_status, daemon=True).start()
                else:
                    state["oauth_msg"] = f"Auth failed: {res.get('error', 'unknown')}"
                state["dirty"] = True

        threading.Thread(target=_worker, daemon=True).start()

    def _cancel_active_launch(*, close_modal: bool = False) -> None:
        with lock:
            cev = state.get("cancel_event")
            if cev is not None:
                cev.set()
            proc = state.get("active_proc")
            state["active_proc"] = None
            state["cancel_event"] = None
            state["launch_gen"] += 1
            was_launch_kind = state.get("busy_kind")
            was_launch = was_launch_kind in ("launch", "race", "bootstrap_winner")
            state["busy_kind"] = ""
            state["busy_detail"] = ""
            state["busy_stage"] = ""
            state["busy_attempt"] = 0
            state["busy_target"] = ""
            state["busy_slot"] = ""
            if close_modal:
                state["result"] = {"ok": False, "cancelled": True}
                state["done"] = True
            elif was_launch_kind == "bootstrap_winner" and state.get("race_winner"):
                # A won VM is already live on Colab — keep the user in the Keep/Stop safety gate on Step 2 so 0 CU leaks.
                state["mode"] = "gpu_config"
                state["prev_mode"] = "gpu_config"
                if state.get("newly_allocated_winner"):
                    state["winner_esc_confirm"] = True
                    state["toast"] = "Bootstrap cancelled — choose [b] Stop & Back, [s] Stop & Quit (0 burn), or [k] Default."
                else:
                    state["toast"] = "Bootstrap cancelled — pre-existing VM left untouched."
                state["toast_until"] = time.monotonic() + 8.0
            else:
                state["mode"] = "gpu_select" if was_launch_kind == "race" else state.get("prev_mode", "gpu_select")
                state["prev_mode"] = state["mode"]
                # Never claim the GPU is gone here: the launcher is still releasing it. The worker
                # posts the verified outcome once release confirmation completes.
                state["toast"] = (
                    "Cancelling — releasing the GPU and verifying..."
                    if was_launch_kind == "launch"
                    else (
                        "Cancelling — stopping the race and releasing any won GPU..."
                        if was_launch_kind == "race"
                        else "Cancelling — waiting for clean launcher teardown..."
                    )
                )
                state["toast_until"] = time.monotonic() + 30.0
            state["dirty"] = True

        # Give the launcher SIGTERM + bounded grace to complete its own verified release (never kill at 1.5 s).
        # A pending on_proc callback observes the cancel event. A slot alone may already belong to another window.
        if proc is not None:
            threading.Thread(target=_cancel_launcher_proc, args=(proc,), daemon=True).start()
        if was_launch and not close_modal:
            def _delayed_refresh():
                time.sleep(1.5)
                _request_prices(changed=True)
                _bg_fetch_status()
            threading.Thread(target=_delayed_refresh, daemon=True).start()

    def _verify_in_background(worker) -> None:
        def _run():
            try:
                worker()
            except Exception:
                with lock:
                    state.update(busy_kind="",mode="error",error_msg="GPU release unconfirmed. Check status and retry Stop.",dirty=True)
        job = threading.Thread(target=_run,daemon=False)
        state["release_worker"] = job
        job.start()

    def _start_stop_colab(slot_override: str = "") -> None:
        with lock:
            slots_map = normalize_colab_slots(state.get("status"))
            req_cs = slot_override or str(state["params"].get("colab_slot") or "auto").strip().lower()
            if req_cs in COLAB_SLOT_STRS:
                stop_slot = req_cs
            else:
                active_sns = [sn for sn in COLAB_SLOT_NUMS if slots_map[sn]["active"]]
                stop_slot = str(active_sns[0]) if len(active_sns) == 1 else "all"
            stop_id = str(slots_map[int(stop_slot)].get("allocation_id") or "") if stop_slot != "all" else ""
            slot_lbl = f"Colab {stop_slot}" if stop_slot in COLAB_SLOT_STRS else "every Colab GPU here"
            state["mode"] = "busy"
            state["busy_kind"] = "stop"
            state["busy_pct"] = 25
            state["busy_started"] = time.monotonic()
            state["busy_stage"] = "stopping"
            state["busy_attempt"] = 0
            state["busy_detail"] = f"Stopping {slot_lbl}..."
            state["busy_msg"] = state["busy_detail"]
            state["dirty"] = True

        def _worker():
            res = request_colab_stop(stop_slot, allocation_id=stop_id)
            _request_prices(changed=True)
            with lock:
                if state.get("busy_kind") != "stop":
                    return
                state["busy_kind"] = ""
                if not stop_confirmed(res):
                    state.update(mode="error",error_msg=res["error"],dirty=True)
                    threading.Thread(target=_bg_fetch_status,daemon=True).start()
                    return
                if stop_slot == "all" or (
                    isinstance(state.get("race_winner"), dict)
                    and str(state["race_winner"].get("slot") or "") == str(stop_slot)
                ):
                    state["race_winner"] = None
                    state["newly_allocated_winner"] = False
                    state["mode"] = "gpu_select"
                    state["prev_mode"] = "gpu_select"
                else:
                    state["mode"] = state.get("prev_mode", "gpu_select")
                if res.get("message"):
                    state["toast"] = res["message"]
                elif res.get("stopped_sessions"):
                    state["toast"] = f"Stopped {slot_lbl}."
                else:
                    st_chk = state.get("status") or {}
                    rd_chk = design.colab_reading(
                        st_chk.get("colab_pricing"),
                        (st_chk.get("colab_auth") or {}).get("profile"),
                        slots=st_chk.get("slots"),
                    )
                    if int(rd_chk.get("external_count") or 0) > 0:
                        state["toast"] = ("No Colab GPU is running here. Press C to manage "
                                          f"{rd_chk['external_count']} started elsewhere.")
                    else:
                        state["toast"] = "No active Colab GPU." if stop_slot == "all" else f"No active GPU on {slot_lbl}."
                state["toast_until"] = time.monotonic() + 4.5
                state["dirty"] = True
            _bg_fetch_status()

        _verify_in_background(_worker)

    def _start_stop_desktop(restart_note: bool = False) -> None:
        with lock:
            state["mode"] = "busy"
            state["busy_kind"] = "stop_desktop"
            state["busy_pct"] = 30
            state["busy_started"] = time.monotonic()
            state["busy_stage"] = "stopping"
            state["busy_attempt"] = 0
            state["busy_detail"] = f"Stopping Desktop :{DESKTOP_PORT} (releasing GPU VRAM)..."
            state["busy_msg"] = state["busy_detail"]
            state["dirty"] = True

        def _worker():
            if simulate_race or is_simulate_mode():
                clear_desktop_slot_state()
                res_d = {"ok": True, "stopped": True}
            else:
                res_d = stop_desktop_backend(state_home)
            with lock:
                if state.get("busy_kind") != "stop_desktop":
                    return
                state["busy_kind"] = ""
                state["mode"] = state.get("prev_mode", "gpu_select")
                state["toast"] = (
                    "Desktop stopped. It restarts on the next Desktop message."
                    if restart_note
                    else "Desktop stopped."
                ) if stop_confirmed(res_d) else "Desktop stop unconfirmed. Check the connection and retry."
                if not stop_confirmed(res_d):
                    state.update(mode="error",error_msg=state["toast"])
                state["toast_until"] = time.monotonic() + (7.0 if restart_note else 4.5)
                state["dirty"] = True
            _bg_fetch_status()

        _verify_in_background(_worker)

    def _stop_everything() -> None:
        with lock:
            state["mode"] = "busy"
            state["busy_kind"] = "stop_all"
            state["busy_pct"] = 25
            state["busy_started"] = time.monotonic()
            state["busy_stage"] = "stopping"
            state["busy_attempt"] = 0
            state["busy_detail"] = "Stopping every GPU: each Colab GPU, then Desktop..."
            state["busy_msg"] = state["busy_detail"]
            state["dirty"] = True

        def _worker():
            res_c = request_colab_stop("all")
            _request_prices(changed=True)
            if simulate_race or is_simulate_mode():
                clear_desktop_slot_state()
                res_d = {"ok": True, "stopped": True}
            else:
                res_d = stop_desktop_backend(state_home)
            with lock:
                if state.get("busy_kind") != "stop_all":
                    return
                state["busy_kind"] = ""
                if stop_confirmed(res_c):
                    state["race_winner"] = None
                    state["newly_allocated_winner"] = False
                state["mode"] = "gpu_select"
                state["prev_mode"] = "gpu_select"
                if stop_confirmed(res_c) and stop_confirmed(res_d):
                    state["toast"] = res_c.get("message") or "Desktop and managed Colab GPUs stopped."
                else:
                    details = [("Colab released." if stop_confirmed(res_c) else res_c["error"]),
                               ("Desktop stopped." if stop_confirmed(res_d) else "Desktop stop unconfirmed. Retry Stop.")]
                    state.update(mode="error",error_msg=" ".join(details),toast="")
                state["toast_until"] = time.monotonic() + 6.0
                state["dirty"] = True
            _bg_fetch_status()

        _verify_in_background(_worker)

    def _reset_menu_items() -> list[dict]:
        """Reset and recovery. Rows 1-2 change settings only. Every other row stops a GPU and needs the same
        key a second time. Colab rows exist only for GPUs running here, so the numbers match what is on
        screen for any number of slots; 0 is always "Stop everything"."""
        st_r = state.get("status") or {}
        sm_r = normalize_colab_slots(st_r)
        desk_r = st_r.get("desktop") if isinstance(st_r.get("desktop"), dict) else {}
        d_on = bool(desk_r.get("healthy")) or not state.get("status_loaded")
        d_win = int(desk_r.get("bound_window_count") or 0)
        d_busy, d_max = desk_r.get("busy_slots"), desk_r.get("max_slots")
        busy = (f"{d_busy} of {d_max} Desktop slots are busy right now."
                if type(d_busy) is int and type(d_max) is int and d_busy > 0 else "")
        items = [
            {"id": "settings", "title": "Reset this GPU's settings", "desc": "back to its fitted start · GPUs keep running",
             "on": True, "confirm": False, "uses": 0, "verb": ""},
            {"id": "all_settings", "title": "Reset all settings",
             "desc": f"Desktop · {MODEL_FAMILIES[offered_family('desktop')]['short']} · 1 instance · GPUs keep running",
             "on": True, "confirm": False, "uses": 0, "verb": ""},
            {"id": "desktop", "title": "Stop Desktop",
             "desc": ((f"{d_busy} of {d_max} slots busy · " if busy else "") + "unloads now · restarts on the next Desktop message"
                      if d_on else "off now · starts on the next Desktop message"),
             "on": d_on, "confirm": True, "uses": d_win, "verb": "stop Desktop", "warn": busy if d_on else ""},
        ]
        running = [sn for sn in COLAB_SLOT_NUMS if sm_r[sn].get("active")]
        for sn in running:
            s_r = sm_r[sn]
            desc = (
                f"{format_target_short(s_r.get('target') or 'gpu')} · "
                f"{s_r.get('bound_window_count', 0)}/{s_r.get('instance_slots', 1)} windows · frees the GPU"
            )
            items.append({"id": f"colab:{sn}", "title": f"Stop Colab {sn}", "desc": desc, "on": True, "confirm": True,
                          "identity": s_r.get("allocation_id") or s_r.get("session_name"),
                          "uses": int(s_r.get("bound_window_count") or 0), "verb": f"stop Colab {sn}"})
        if not running:
            items.append({"id": "colab:none", "title": "Stop Colab", "desc": "no Colab GPU is running here",
                          "on": False, "confirm": True, "uses": 0, "verb": ""})
        for number, item in enumerate(items, 1):
            item["key"] = str(number) if number <= 9 else ""
        all_uses = d_win + sum(int(sm_r[sn].get("bound_window_count") or 0) for sn in COLAB_SLOT_NUMS)
        items.append({"id": "everything", "key": "0", "title": "Stop everything",
                      "desc": "Desktop + every Colab GPU here · 0 CU · 0 VRAM",
                      "identity": tuple(item.get("identity") for item in items),
                      "on": True, "confirm": True, "uses": all_uses, "verb": "stop every GPU", "warn": busy if d_on else ""})
        return items

    def _handle_reset_key(key: str) -> None:
        if key == "EOF":
            state["result"] = {"ok": False, "cancelled": True}
            state["done"] = True
            return
        if key in ("ESC", "CTRL_C", "q", "Q", "BACKSPACE"):
            state["mode"] = state.get("prev_mode", "gpu_select")
            state["reset_confirm"] = ""
            state["dirty"] = True
            return
        items = _reset_menu_items()
        pending = str(state.get("reset_confirm") or "")
        index = max(0, min(len(items) - 1, int(state.get("reset_index", 0) or 0)))
        it, via = None, key.lower()
        if key == "ENTER":
            it, via = items[index], "enter"
        elif key.startswith("row:"):
            row = int(key[4:])
            it = items[row] if 0 <= row < len(items) else None
            via = (it or {}).get("key") or "enter"
        elif key in ("r", "R"):
            it, via = items[0], "1"
        elif key in ("x", "X"):
            it = next((i for i in items if i["id"] == "desktop"), None)
        elif key in ("s", "S"):
            live = [i for i in items if i["id"].startswith("colab:") and i["on"]]
            it = next((i for i in live if i["id"] == pending), live[0] if len(live) == 1 else None)
            if it is None:
                # Several Colab GPUs: the user picks the row. None: there is nothing for this key to stop.
                state["reset_confirm"] = ""
                if live:
                    state["reset_index"] = items.index(live[0])
                state["toast"] = ("Choose which Colab GPU to stop, or 0 for everything." if live
                                  else "No Colab GPU is running here. C lists runtimes started elsewhere.")
                state["toast_until"] = time.monotonic() + 4.0
                state["dirty"] = True
                return
        else:
            it = next((i for i in items if i["key"] and i["key"] == key), None)
        if it is not None:
            state["reset_index"] = items.index(it)
        if it is None or not it["on"]:
            state["reset_confirm"] = ""  # any other key cancels a pending confirmation
            if it is not None:
                state["toast"] = f"{it['title']}: {it['desc']}."
                state["toast_until"] = time.monotonic() + 3.0
            state["dirty"] = True
            return
        asked = (pending == it["id"] and state.get("reset_identity") == it.get("identity")
                 and state.get("reset_via") == via)
        if it["confirm"] and not asked:
            # First press only asks. The same key again, on the same GPU, confirms.
            state["reset_identity"] = it.get("identity")
            state["reset_via"] = via
            state["reset_via_enter"] = via == "enter"
            state["reset_confirm"] = it["id"]
            state["dirty"] = True
            return
        state["reset_confirm"] = ""
        state["mode"] = state.get("prev_mode", "gpu_select")
        act = it["id"]
        if act == "settings":
            _select_target(state["params"]["target"])
            if state["mode"] == "gpu_config":
                act_p = state["params"].get("preset_id")
                if act_p:
                    _focus_row(f"preset:{act_p}", for_mode="gpu_config")
            state["toast"] = "Settings for this GPU reset. GPUs keep running."
            state["toast_until"] = time.monotonic() + 3.0
        elif act == "all_settings":
            state["params"] = _defaults_for("desktop", use_saved=False, model_family=offered_family("desktop"), instance_slots=1)
            state["race_selected"].clear()
            if not state.get("newly_allocated_winner"):
                state["race_winner"] = None
                state["mode"] = "gpu_select"
                state["prev_mode"] = "gpu_select"
                _focus_row("hw:desktop", for_mode="gpu_select")
            state["toast"] = f"All settings reset. GPUs untouched. Desktop · {MODEL_FAMILIES[offered_family('desktop')]['short']} · 1 instance."
            state["toast_until"] = time.monotonic() + 3.5
        elif act == "desktop":
            _start_stop_desktop(restart_note=True)
        elif act.startswith("colab:"):
            _start_stop_colab(slot_override=act.split(":", 1)[1])
        elif act == "everything":
            _stop_everything()
        state["dirty"] = True

    def _open_reset(arm: str = "") -> None:
        """Open Reset and recovery. With arm "x" (Desktop) or "s" (Colab) it opens on that row already asking
        for the second press, so no GPU is ever stopped by a single key."""
        back = state["mode"] if state["mode"] in ("gpu_select", "gpu_config") else state.get("prev_mode", "gpu_select")
        state["prev_mode"] = back
        state.update(mode="reset", reset_index=0, reset_confirm="", reset_via="", reset_via_enter=False, toast="")
        state["dirty"] = True
        if not arm:
            return
        _handle_reset_key(arm)
        if state.get("mode") != "reset" or state.get("reset_confirm"):
            return
        items = _reset_menu_items()
        if arm == "x" and not any(i["id"] == "desktop" and i["on"] for i in items):
            state["mode"] = back
            state["toast"] = "Desktop is not running."
            state["toast_until"] = time.monotonic() + 3.0
        elif arm == "s" and not any(i["id"].startswith("colab:") and i["on"] for i in items):
            state["mode"] = back  # the handler's message says why; it shows on the screen the key was pressed on

    def _start_attach(slot_num: int, *, share_desktop=False) -> None:
        share_desktop = share_desktop and slot_num == 0
        with lock:
            my_gen = state["launch_gen"] + 1
            my_cancel = threading.Event()
            state["launch_gen"] = my_gen
            state["cancel_event"] = my_cancel
            state["active_proc"] = None
            state["mode"] = "busy"
            state["busy_kind"] = "attach"
            state["busy_slot"] = str(slot_num)
            state["busy_stage"] = "attaching"
            state["busy_pct"] = 25
            state["busy_started"] = time.monotonic()
            state["busy_msg"] = ("Connecting to the Desktop…" if share_desktop
                                 else f"Attaching to Colab {slot_num} with its current preset…")
            state["busy_detail"] = state["busy_msg"]
            state["dirty"] = True

        def _on_proc(proc) -> None:
            with lock:
                if state["launch_gen"] != my_gen or my_cancel.is_set():
                    if proc is not None:
                        threading.Thread(target=_cancel_launcher_proc, args=(proc,), daemon=True).start()
                    return
                state["active_proc"] = proc

        def _prog(stage: str, pct: int, msg: str, _info: dict | None = None) -> None:
            with lock:
                if state["launch_gen"] != my_gen or my_cancel.is_set():
                    return
                state["busy_pct"] = max(5, min(100, int(pct)))
                if stage:
                    state["busy_stage"] = stage
                if msg:
                    state["busy_detail"] = msg
                    state["busy_msg"] = msg
                state["dirty"] = True

        def _worker() -> None:
            try:
                if my_cancel.is_set():
                    return
                # For Desktop only, the existing join option admits another window
                # to the scheduler without removing any of the current holders.
                res = execute_attach_flow(
                    state_home, slot=slot_num, session_id=session_id, replace=share_desktop,
                    on_progress=_prog, on_proc=_on_proc, cancel_event=my_cancel,
                )
                if share_desktop and res.get("ok"):
                    res["shareDesktop"] = True
            except (OSError,subprocess.SubprocessError) as exc:
                res = {"ok":False,"error":str(exc)}
            with lock:
                if state["launch_gen"] != my_gen or my_cancel.is_set():
                    return
                state["busy_kind"] = ""
                state["active_proc"] = None
                state["cancel_event"] = None
                if res.get("cancelled") or res.get("code") == "CANCELLED":
                    state["mode"] = state.get("prev_mode", "gpu_select")
                elif res.get("ok"):
                    state["result"] = res
                    state["done"] = True
                else:
                    state["mode"] = "error"
                    state["error_msg"] = str(res.get("error") or "Attach failed")
                state["dirty"] = True

        threading.Thread(target=_worker, daemon=True).start()

    def _start_launch(*, force_vram: bool = False) -> None:
        with lock:
            p = dict(state["params"])
            if (state.get("reuse_allocation_id") and state.get("reuse_live_slot") in COLAB_SLOT_NUMS
                    and str(state["reuse_live_slot"]) == str(p.get("colab_slot"))):
                p["expected_allocation_id"] = state["reuse_allocation_id"]
            mf = normalize_model_family(p.get("model_family"))
            mf_short = MODEL_FAMILIES[mf]["short"]
            ca = (state["status"].get("colab_auth") or {})
            if p["target"] != "desktop" and state["status_loaded"] and ca and not ca.get("authenticated") and not ca.get("token_exists") and not _has_local_colab_token():
                _start_oauth()
                return
            my_gen = state["launch_gen"] + 1
            my_cancel = threading.Event()
            reuse_sn = find_matching_live_slot(state.get("status"), p["target"], str(p.get("colab_slot") or "auto"))
            state["launch_gen"] = my_gen
            state["cancel_event"] = my_cancel
            state["active_proc"] = None
            state["mode"] = "busy"
            state["busy_kind"] = "launch"
            state["busy_target"] = p["target"]
            state["busy_slot"] = str(reuse_sn or p.get("colab_slot") or "auto")
            state["busy_stage"] = "reusing" if reuse_sn else ("assigning" if p["target"] != "desktop" else "starting_server")
            state["busy_attempt"] = 0
            state["busy_pct"] = 5
            state["busy_started"] = time.monotonic()
            if reuse_sn:
                state["busy_msg"] = f"⚡ Reusing live Instance {reuse_sn} {TARGET_BY_ID[p['target']]['compact_title']} ({mf_short}) in-place..."
            else:
                state["busy_msg"] = f"Launching {mf_short} on {TARGET_BY_ID[p['target']]['compact_title']}..."
            state["busy_detail"] = state["busy_msg"]
            state["dirty"] = True

        def _on_proc(proc) -> None:
            with lock:
                if state["launch_gen"] != my_gen or my_cancel.is_set():
                    if proc is not None:
                        threading.Thread(target=_cancel_launcher_proc, args=(proc,), daemon=True).start()
                    return
                state["active_proc"] = proc

        def _prog(stage: str, pct: int, msg: str, info: dict | None = None) -> None:
            with lock:
                if state["launch_gen"] != my_gen or my_cancel.is_set():
                    return
                state["busy_pct"] = max(2, min(100, int(pct)))
                if stage:
                    state["busy_stage"] = stage
                if isinstance(info, dict) and info.get("attempt") is not None:
                    try:
                        state["busy_attempt"] = int(info["attempt"])
                    except Exception:
                        pass
                if msg:
                    state["busy_detail"] = msg
                    state["busy_msg"] = msg
                state["dirty"] = True

        def _worker():
            res = execute_launch_flow(
                state_home,
                p,
                person_chose_model=p["target"] == "desktop" and state.get("desktop_change") is True,
                on_progress=_prog,
                on_proc=_on_proc,
                cancel_event=my_cancel,
                session_id=session_id,
                force_vram=force_vram,
            )
            if my_cancel.is_set() and isinstance(res, dict) and res.get("cancelled"):
                toast = cancelled_launch_toast(res)
                with lock:
                    state["toast"] = toast
                    state["toast_until"] = time.monotonic() + 8.0
                    state["dirty"] = True
                _bg_fetch_status()
                return
            with lock:
                if state["launch_gen"] != my_gen or my_cancel.is_set():
                    return
                state["busy_kind"] = ""
                state["active_proc"] = None
                state["cancel_event"] = None
                if res.get("cancelled") or res.get("code") == "CANCELLED":
                    state["mode"] = state.get("prev_mode", "gpu_config")
                    state["toast"] = cancelled_launch_toast(res)
                    state["toast_until"] = time.monotonic() + 8.0
                elif res.get("ok"):
                    state["result"] = _te_orch_result(res)
                    state["done"] = True
                elif res.get("code") == "COLAB_NEEDS_OAUTH":
                    if _has_local_colab_token():
                        state["mode"] = "error"
                        state["error_msg"] = str(res.get("error") or "Colab request rejected (token is present on disk — no OAuth needed).")
                    else:
                        _start_oauth()
                else:
                    state["mode"] = "error"
                    state["error_msg"] = _refused_text(res, "Launch failed")
                    if res.get("code") == "WON_VM_GONE":
                        state.update(prev_mode="gpu_select", reuse_live_slot=None, reuse_allocation_id=None,
                                     next_status=0, error_msg="This GPU changed while setup was open. Select it again to review its current settings.")
                state["dirty"] = True

        threading.Thread(target=_worker, daemon=True).start()

    def _ordered_race_targets(raw_set: set[str]) -> list[str]:
        return [tid for tid in COLAB_TARGET_IDS if tid in raw_set]

    def _toggle_race_card(tid: str) -> None:
        if tid == "desktop" or tid not in TARGET_BY_ID:
            return
        rs = state["race_selected"]
        if tid in rs:
            rs.remove(tid)
        else:
            rs.add(tid)
        _select_target(tid)
        if rs:
            names = " + ".join(format_target_short(x) for x in _ordered_race_targets(rs))
            state["toast"] = f"Race pool ({len(rs)}): {names} · Enter to race!"
        else:
            state["toast"] = "Race pool cleared."
        state["toast_until"] = time.monotonic() + 3.0
        state["dirty"] = True

    def _toggle_big3_race() -> None:
        rs = state["race_selected"]
        if BIG_GPU_RACE_SET.issubset(rs) and len(rs) == len(BIG_GPU_RACE_SET):
            rs.clear()
            state["toast"] = "Cleared Big3 race selection."
        else:
            rs.clear()
            rs.update(BIG_GPU_RACE_SET)
            _select_target("g4")
            state["toast"] = "🏁 Quick-selected Big3 Race: G4 + A100-80G + H100 (Enter to race!)"
        state["toast_until"] = time.monotonic() + 3.5
        state["dirty"] = True

    def _poll_race_status_from_disk() -> None:
        """Read live target_status from launch-active-slot-*.json if present during race."""
        try:
            sr = colab_state_root()
            for sn in COLAB_SLOT_NUMS:
                lf = sr / "runtime" / f"launch-active-slot-{sn}.json"
                if not lf.is_file():
                    continue
                d = json.loads(lf.read_text(encoding="utf-8"))
                if (not isinstance(d, dict) or not launch_pid_matches(d)
                        or d.get("pid") != getattr(state.get("active_proc"), "pid", None)):
                    continue
                ts = d.get("target_status")
                if isinstance(ts, dict) and ts:
                    state["race_status"].update({str(k).lower(): str(v) for k, v in ts.items()})
                if d.get("stage"):
                    state["busy_stage"] = str(d["stage"])
                if d.get("message"):
                    state["busy_detail"] = str(d["message"])
                if isinstance(d.get("pct"), (int, float)):
                    state["busy_pct"] = max(2, min(99, int(d["pct"])))
        except Exception:
            pass

    reservation_workers: list[threading.Thread] = []

    def _start_race(targets_list: list[str]) -> None:
        ordered = _ordered_race_targets(set(targets_list))
        if not ordered:
            return
        with lock:
            ca = (state["status"].get("colab_auth") or {})
            if not simulate_race and state["status_loaded"] and ca and not ca.get("authenticated") and not ca.get("token_exists") and not _has_local_colab_token():
                _start_oauth()
                return
            orig_params = dict(state["params"])
            my_gen = state["launch_gen"] + 1
            my_cancel = threading.Event()
            req_cs = str(orig_params.get("colab_slot") or "auto").strip().lower()
            idle_t = int(orig_params.get("idle_timeout", 15))
            race_mf = normalize_model_family(orig_params.get("model_family"))
            orig_inst = max(1, int(orig_params.get("instance_slots") or 1))
            state["launch_gen"] = my_gen
            state["cancel_event"] = my_cancel
            state["active_proc"] = None
            state["mode"] = "racing"
            state["busy_kind"] = "race"
            state["busy_slot"] = req_cs
            state["busy_stage"] = "racing"
            state["busy_pct"] = 10
            state["busy_started"] = time.monotonic()
            state["race_targets"] = list(ordered)
            state["race_status"] = {tid: "starting..." for tid in ordered}
            state["race_winner"] = None
            state["winner_model_family"] = race_mf
            state["winner_instance_slots"] = orig_inst
            state["winner_esc_confirm"] = False
            lbl_s = " + ".join(format_target_short(x) for x in ordered)
            if len(ordered) == 1:
                state["busy_msg"] = f"Requesting {lbl_s}. It starts with the setup you chose."
            else:
                state["busy_msg"] = f"Racing {lbl_s}. The first one free starts with the setup you chose for it."
            state["busy_detail"] = state["busy_msg"]
            state["dirty"] = True

        def _on_proc(proc) -> None:
            with lock:
                if state["launch_gen"] != my_gen or my_cancel.is_set():
                    if proc is not None:
                        threading.Thread(target=_cancel_launcher_proc, args=(proc,), daemon=True).start()
                    return
                state["active_proc"] = proc

        def _prog(stage: str, pct: int, msg: str, info: dict | None = None) -> None:
            with lock:
                if state["launch_gen"] != my_gen or my_cancel.is_set():
                    return
                state["busy_pct"] = max(5, min(99, int(pct)))
                if stage:
                    state["busy_stage"] = stage
                if msg:
                    state["busy_detail"] = msg
                    state["busy_msg"] = msg
                if isinstance(info, dict):
                    raw_d = info.get("raw") if isinstance(info.get("raw"), dict) else {}
                    ts = info.get("target_status") or raw_d.get("target_status")
                    if isinstance(ts, dict):
                        state["race_status"].update({str(k).lower(): str(v) for k, v in ts.items()})
                    elif info.get("target") and (info.get("status") or raw_d.get("status")):
                        state["race_status"][str(info["target"]).lower()] = str(info.get("status") or raw_d.get("status"))
                    sl_info = info.get("slot") or raw_d.get("slot")
                    if str(sl_info) in COLAB_SLOT_STRS:
                        state["busy_slot"] = str(sl_info)
                state["dirty"] = True

        def _publish(res, reservation) -> bool:
            with lock:
                if state["launch_gen"] != my_gen or my_cancel.is_set() or state["done"]:
                    return False
                state["busy_kind"] = ""
                state["active_proc"] = None
                state["cancel_event"] = None
                if res.get("cancelled") or res.get("code") == "CANCELLED":
                    state["mode"] = "gpu_select"
                    state["prev_mode"] = "gpu_select"
                    state["toast"] = cancelled_launch_toast(res)
                    state["toast_until"] = time.monotonic() + 8.0
                elif res.get("ok"):
                    win_t = str(res.get("target") or ordered[0]).strip().lower()
                    state["params"]["model_family"] = race_mf if race_mf in compatible_families_for_target(win_t) else offered_family(win_t)
                    state["params"]["instance_slots"] = _clamp_instance_slots(win_t, state["params"]["model_family"], orig_inst)
                    # GPU acquired! Transition cleanly to Step 2 (Presets · Instances · Model · Tuning) for this GPU.
                    state["reservation"] = reservation
                    _enter_gpu_config(win_t, winner_obj=res, newly_allocated=True)
                    pre = ((state.get("race_setup") or {}).get("chosen") or {}).get(win_t) or state.get("preconfig")
                    state["preconfig"] = None
                    state["race_setup"] = None
                    if isinstance(pre, dict) and pre.get("target") == win_t:
                        pre_p = dict(pre)
                        if res.get("slot"):
                            pre_p["colab_slot"] = str(int(res["slot"]))
                        pre_mf = normalize_model_family(pre_p.get("model_family"))
                        pre_est = evaluate_preset(pre_p)["estimate"]
                        if target_compatible_with_family(win_t, pre_mf) and not pre_est.get("hard_oom"):
                            state["params"] = pre_p
                            base_pid = (
                                pre_p.get("preset_id")
                                or match_preset_id(pre_p)
                                or default_preset_id_for(win_t, pre_mf, instance_slots=int(pre_p.get("instance_slots") or 1))
                                or TARGET_BY_ID[win_t]["default_preset"]
                            )
                            _start_winner_bootstrap(str(base_pid), params_override=pre_p, auto_banner=True)
                        else:
                            state["params"] = pre_p
                            state["toast"] = "✕ Pre-setup exceeds memory on won GPU — fix OOM risk before launching!"
                            state["toast_until"] = time.monotonic() + 8.0
                    elif isinstance(pre, dict):
                        state["toast"] = f"Won {format_target_short(win_t)} (pre-setup was for {format_target_short(pre.get('target', ''))}) — review setup below."
                        state["toast_until"] = time.monotonic() + 6.0
                elif res.get("code") == "COLAB_NEEDS_OAUTH":
                    if _has_local_colab_token():
                        state["mode"] = "error"
                        state["error_msg"] = str(res.get("error") or "Colab request rejected (token is present on disk — no OAuth needed).")
                    else:
                        _start_oauth()
                else:
                    state["mode"] = "error"
                    state["error_msg"] = _refused_text(res, "GPU race failed")
                    if state.get("race_setup"):
                        # Back in setup, Enter races again with the same choices.
                        state["preconfig_editing"] = True
                state["dirty"] = True
                return True

        def _worker() -> None:
            # Always pass DEFAULT_MODEL_FAMILY during Step-1 GPU acquisition so T4/L4 targets are never filtered out
            # by a saved Flash-Next preference before Step 2 lets the user choose Model/Instances/Presets/Tuning.
            tries = 0
            while True:
                reservation = _LaunchStamp()
                res = execute_race_flow(
                    state_home,
                    ordered,
                    reservation=reservation,
                    colab_slot=req_cs,
                    idle_timeout=idle_t,
                    on_progress=_prog,
                    on_proc=_on_proc,
                    cancel_event=my_cancel,
                    session_id=session_id,
                    simulate_race=simulate_race,
                    model_family=DEFAULT_MODEL_FAMILY,
                )
                if res.get("ok") or res.get("cancelled") or res.get("code") != "COLAB_TOO_MANY_ASSIGNMENTS":
                    break
                # Google refuses one more GPU for now. That attempt is over and holds nothing: wait, then race again.
                tries += 1
                pause = min(2 * LIMIT_RETRY_SECONDS, LIMIT_RETRY_SECONDS + 5 * (tries - 1))
                with lock:
                    if state["launch_gen"] == my_gen and not my_cancel.is_set():
                        state["active_proc"] = None
                        state["busy_stage"] = "limit_wait"
                        state["busy_pct"] = 10
                        state["race_status"] = {tid: f"Refused {tries}x, next try in {pause}s" for tid in ordered}
                        state["busy_detail"] = _refused_text(res, "", waiting=True)
                        state["dirty"] = True
                if my_cancel.wait(pause):
                    res = {"ok": False, "cancelled": True, "code": "CANCELLED", "slot": res.get("slot") or 0,
                           "release": {"ok": True, "confirmed": True}}
                    break
            if _publish(res, reservation):
                if res.get("ok") and not simulate_race and not is_simulate_mode():
                    _request_prices(changed=True)
                    threading.Thread(target=_bg_fetch_status, daemon=True).start()
                return
            if res.get("ok"):
                res = _cancel_race_winner(res, reservation)
            if not res.get("cancelled"):
                return
            with lock:
                if state["launch_gen"] > my_gen + 1:
                    return
                toast = cancelled_launch_toast(res)
                if state["done"]:
                    release = res.get("release") or {}
                    if not release.get("confirmed") and release.get("source") != "changed":
                        state["result"] = {"ok": False, "error": toast}
                    return
                state.update(toast=toast, toast_until=time.monotonic() + 8.0, dirty=True)
            _bg_fetch_status()

        job = threading.Thread(target=_worker, daemon=False)
        reservation_workers.append(job)
        job.start()

    def _start_winner_bootstrap(
        preset_id: str,
        *,
        params_override: dict | None = None,
        auto_banner: bool = False,
        expected_gen: int | None = None,
        force_vram: bool = False,
    ) -> None:
        with lock:
            if expected_gen is not None and state["launch_gen"] != expected_gen:
                return
            winner = dict(state.get("race_winner") or {})
            if not winner or not winner.get("target"):
                state["mode"] = "gpu_select"
                state["prev_mode"] = "gpu_select"
                state["dirty"] = True
                return
            win_t = str(winner["target"]).lower()
            win_slot = int(winner.get("slot") or 1)
            cp = (
                resolve_preset(preset_id)
                or resolve_preset(str(state.get("last_base_preset_id") or ""))
                or PRESET_BY_ID[TARGET_BY_ID[win_t]["default_preset"]]
            )
            win_mf = normalize_model_family((params_override or {}).get("model_family") or cp.get("model_family"))
            idle_t = int((params_override or state["params"]).get("idle_timeout", 15))
            my_gen = state["launch_gen"] + 1
            my_cancel = threading.Event()
            state["launch_gen"] = my_gen
            state["cancel_event"] = my_cancel
            state["active_proc"] = None
            state["mode"] = "busy"
            state["busy_kind"] = "bootstrap_winner"
            state["busy_target"] = win_t
            state["busy_slot"] = str(win_slot)
            state["busy_stage"] = "reusing"
            state["busy_attempt"] = 0
            state["busy_pct"] = 45 if auto_banner else 12
            state["busy_started"] = time.monotonic()
            win_pfx = f"✓ Won {TARGET_BY_ID[win_t]['compact_title']} [S{win_slot}] · " if auto_banner else ""
            is_cust = isinstance(params_override, dict) and not match_preset_id(params_override)
            lbl_boot = f"{cp['label']} [Custom]" if is_cust else cp["label"]
            if auto_banner:
                state["busy_msg"] = (
                    f"{win_pfx}launching {MODEL_FAMILIES[win_mf]['short']} ({lbl_boot})..."
                )
            else:
                state["busy_msg"] = f"Loading {lbl_boot} onto live Instance {win_slot} {TARGET_BY_ID[win_t]['compact_title']} (ZERO new allocation)..."
            state["busy_detail"] = state["busy_msg"]
            state["dirty"] = True

        def _on_proc(proc) -> None:
            with lock:
                if state["launch_gen"] != my_gen or my_cancel.is_set():
                    if proc is not None:
                        threading.Thread(target=_cancel_launcher_proc, args=(proc,), daemon=True).start()
                    return
                state["active_proc"] = proc

        def _prog(stage: str, pct: int, msg: str, _info: dict | None = None) -> None:
            with lock:
                if state["launch_gen"] != my_gen or my_cancel.is_set():
                    return
                state["busy_pct"] = max(5, min(100, int(pct)))
                if stage:
                    state["busy_stage"] = stage
                if msg:
                    disp_msg = f"{win_pfx}{msg}" if (win_pfx and "Won " not in msg) else msg
                    state["busy_detail"] = disp_msg
                    state["busy_msg"] = disp_msg
                state["dirty"] = True

        def _worker() -> None:
            res = execute_winner_bootstrap(
                state_home,
                winner,
                cp["id"],
                idle_timeout=idle_t,
                params_override=params_override,
                on_progress=_prog,
                on_proc=_on_proc,
                cancel_event=my_cancel,
                session_id=session_id,
                simulate_reuse=simulate_race,
                force_vram=force_vram,
            )
            with lock:
                if state["launch_gen"] != my_gen or my_cancel.is_set():
                    return
                state["busy_kind"] = ""
                state["active_proc"] = None
                state["cancel_event"] = None
                if res.get("cancelled") or res.get("code") == "CANCELLED":
                    state["mode"] = "gpu_config"
                    state["prev_mode"] = "gpu_config"
                    if state.get("newly_allocated_winner"):
                        state["winner_esc_confirm"] = True
                elif res.get("ok"):
                    state["newly_allocated_winner"] = False
                    state["result"] = _te_orch_result(res)
                    state["done"] = True
                else:
                    msg = str(res.get("error") or "Model startup failed.")
                    if res.get("preserved_allocation") or res.get("code") == "VRAM_PREFLIGHT":
                        state["prev_mode"] = "gpu_config"
                        msg = "GPU kept for tuning. " + msg
                    elif res.get("code") == "WON_VM_GONE" or res.get("preserved_allocation") is False:
                        state["race_winner"] = None
                        state["newly_allocated_winner"] = False
                        state["prev_mode"] = "gpu_select"
                    state["mode"] = "error"
                    state["error_msg"] = msg
                state["dirty"] = True

        threading.Thread(target=_worker, daemon=True).start()

    def _release_winner_vm_cleanup(win_slot: int, allocation_id: str = "") -> dict:
        result = _release_preset_reservation(win_slot, allocation_id, state.get("reservation"))
        if not is_simulate_mode():
            _request_prices(changed=True)
        return result

    def _winner_release_failed(result: dict) -> bool:
        if stop_confirmed(result):
            return False
        replaced = bool(result.get("allocation_changed") or result.get("released"))
        state.update(mode="error",prev_mode="gpu_select" if replaced else "gpu_config",
                     error_msg=result["error"],newly_allocated_winner=not replaced,
                     winner_esc_confirm=not replaced,dirty=True)
        if replaced:
            state["race_winner"] = None
        threading.Thread(target=_bg_fetch_status,daemon=True).start()
        return True

    def _stop_winner_vm_and_close() -> None:
        with lock:
            winner = dict(state.get("race_winner") or {})
            win_slot = int(winner.get("slot") or 1)
            state["newly_allocated_winner"] = False
            state["mode"] = "busy"
            state["busy_kind"] = "stop_winner"
            state["busy_stage"] = "stopping"
            state["busy_pct"] = 35
            state["busy_started"] = time.monotonic()
            state["busy_msg"] = f"Verifying release of Instance {win_slot}…"
            state["busy_detail"] = state["busy_msg"]
            state["dirty"] = True

        def _worker() -> None:
            result = _release_winner_vm_cleanup(win_slot, str(winner.get("allocation_id") or ""))
            with lock:
                state["busy_kind"] = ""
                if _winner_release_failed(result):
                    return
                state["race_winner"] = None
                state["result"] = {"ok": False, "cancelled": True, "stopped_winner_slot": win_slot}
                state["done"] = True
                state["dirty"] = True

        _verify_in_background(_worker)

    def _stop_winner_vm_and_back() -> None:
        with lock:
            winner = dict(state.get("race_winner") or {})
            win_slot = int(winner.get("slot") or 1)
            prev_tgt = str(winner.get("target") or state["params"]["target"])
            state["newly_allocated_winner"] = False
            state["winner_esc_confirm"] = False
            state["mode"] = "busy"
            state["busy_kind"] = "stop_winner_back"
            state["busy_stage"] = "stopping"
            state["busy_pct"] = 35
            state["busy_started"] = time.monotonic()
            state["busy_msg"] = f"Verifying release of Instance {win_slot}…"
            state["busy_detail"] = state["busy_msg"]
            state["dirty"] = True

        def _worker() -> None:
            result = _release_winner_vm_cleanup(win_slot, str(winner.get("allocation_id") or ""))
            with lock:
                state["busy_kind"] = ""
                if _winner_release_failed(result):
                    return
                state["race_winner"] = None
                state["mode"] = "gpu_select"
                state["prev_mode"] = "gpu_select"
                _focus_row(f"hw:{prev_tgt}", for_mode="gpu_select")
                state["toast"] = f"Instance {win_slot} released. Select another GPU."
                state["toast_until"] = time.monotonic() + 4.0
                state["dirty"] = True
            _bg_fetch_status()

        _verify_in_background(_worker)

    def _spawn_new_gpu_window(*, from_step2: bool = False) -> None:
        """Spawn a separate OS terminal window (`gnome-terminal`) dedicated to the requested GPU."""
        r_ord = _ordered_race_targets(state["race_selected"])
        if not from_step2 and len(r_ord) >= 2:
            sub_args = ["race", "--targets", ",".join(r_ord)]
            w_title = f"TESolo · Race ({'+'.join(x.upper() for x in r_ord)})"
        else:
            tid = r_ord[0] if (not from_step2 and len(r_ord) == 1) else state["params"]["target"]
            if from_step2 and state.get("newly_allocated_winner"):
                state["toast"] = "This window already holds the newly allocated GPU — press [Enter] here, or [N] on Step 1."
                state["toast_until"] = time.monotonic() + 4.0
                state["dirty"] = True
                return
            act_pid = state["params"].get("preset_id") or match_preset_id(state["params"])
            current = state["params"]
            if from_step2 and (not act_pid or current.get("stop_colab") or current.get("apply_desktop_backend")
                               or current["idle_timeout"] != _idle_minutes(tid)):
                draft = {k:current[k] for k in (*design.CONTROLS,"ple_quant") if current.get(k) is not None}
                sub_args = ["--step-2","--target",tid,"--model-family",current["model_family"],
                            "--instance-slots",str(current["instance_slots"]),"--setup-values",json.dumps(draft)]
            elif from_step2 and act_pid:
                sub_args = ["preset", str(act_pid)]
                if current.get("colab_slot") in ("1","2"):
                    sub_args += ["--slot",current["colab_slot"]]
            else:
                sub_args = [tid]
            w_title = f"TESolo · {format_target_short(tid)}"

        if os.getenv("TE_IM_WARM_ONLY")=="1":
            sub_args.append("--no-tesolo")
        if simulate_race or is_simulate_mode():
            try:
                sr = colab_state_root()
                (sr / "runtime").mkdir(parents=True, exist_ok=True)
                (sr / "runtime" / "sim-spawned-window.json").write_text(
                    json.dumps({"ok": True, "title": w_title, "args": sub_args}),
                    encoding="utf-8",
                )
            except Exception:
                pass
            state["toast"] = f"✓ Launched new window: {w_title}"
            state["toast_until"] = time.monotonic() + 3.5
            state["dirty"] = True
            return

        im_exe = HOME / ".local/bin/instance-manager"
        gt_exe = shutil.which("gnome-terminal")
        has_gui = bool(os.environ.get("DISPLAY") or os.environ.get("WAYLAND_DISPLAY"))
        if not (has_gui and gt_exe and im_exe.is_file()):
            state["toast"] = "GUI terminal unavailable here — press [Enter] to configure & open in this terminal."
            state["toast_until"] = time.monotonic() + 3.5
            state["dirty"] = True
            return
        child_env = dict(os.environ)
        for _k in ("TESOLO_WINDOW_PID", "TESOLO_WINDOW_TOKEN", "TE_WINDOW_PID", "TE_WINDOW_TAG", "TE_STANDALONE_IM"):
            child_env.pop(_k, None)
        try:
            subprocess.Popen(
                [gt_exe, f"--title={w_title}", "--", str(im_exe), *sub_args],
                env=child_env,
                stdin=subprocess.DEVNULL,
                stdout=subprocess.DEVNULL,
                stderr=subprocess.DEVNULL,
                start_new_session=True,
            )
            state["toast"] = f"✓ Launched new window on {w_title}!"
        except Exception as exc:
            state["toast"] = f"New window launch failed: {str(exc)[:48]}"
        state["toast_until"] = time.monotonic() + 4.0
        state["dirty"] = True

    def _ask_desktop(step: str = "attach") -> None:
        """Enter on the Desktop shows what runs there and attaches to it. Another model is a question of its own,
        and only its yes may write another one."""
        state.update(desktop_ask={"step": step, "row": 0}, desktop_change=False, toast="", dirty=True)
        if step != "change":
            return
        ask = state["desktop_ask"]

        def _read():
            only = desktop_relay_model()
            with lock:
                ask["only"] = only
                state["dirty"] = True

        threading.Thread(target=_read, daemon=True).start()

    def _desktop_ask_view() -> dict:
        ask = state["desktop_ask"]
        desk = (state.get("status") or {}).get("desktop") or {}
        pool = (state.get("pool_rows") or {}).get(0) or {}
        runs = bool(desk.get("healthy"))
        name = str(desk.get("model_label") or "Unknown model") if runs else ""
        used, busy = pool.get("boundCount"), int(desk.get("busy_slots") or 0)
        if used is None:  # without TEHarness' own count only the windows of this computer are known
            used = desk.get("bound_window_count") or None
        view = {"now": "", "tone": "body", "about": "", "note": "", "picks": []}
        if ask["step"] == "attach":
            if runs:
                total = desk.get("max_slots") or desk.get("instance_slots")
                each = int(desk.get("per_instance_ctx") or 0)
                view.update(now=name, tone="good", about="   ·   ".join(part for part in (
                    f"{used}/{total or '—'} attached" if used is not None else "",
                    f"{busy}/{desk.get('max_slots') or total or '—'} requests running",
                    f"{round(each / 1000)}K context for each window" if each else "") if part))
            else:
                known = state.get("status_loaded") or not state.get("status_loading")
                view.update(now="Not running" if known else "Checking what runs here…",
                            about="If it is off, Attach starts it with the model it is set to.")
            view["picks"] = [(f"Attach to {name}" if runs else "Attach", "attach"), ("Change the model…", "change")]
            return view
        view["now"] = "Change the model on the Desktop?"
        others = (f" {used} attached now. A change stops their running work." if used else f" {busy} requests are running on it now. A change stops them." if busy else "") if runs else ""
        view["about"] = (f"It runs {name}." if runs else "It is not running.") + others
        if "only" not in ask:
            view.update(note="Checking whether the Desktop can run another model…", picks=[("Back", "back")])
        elif ask["only"] is None:
            view.update(note="The Desktop did not say whether it can run another model. Nothing is changed.", tone="warn", picks=[("Back", "back")])
        elif ask["only"] and not ask["only"].startswith("qwen"):
            known = MODEL_FAMILIES.get(ask["only"])
            view.update(note=f"The Desktop is set to {known['short'] if known else ask['only']} only. Nothing can be changed here.",
                        tone="warn", picks=[("Back", "back")])
        else:
            view["picks"] = [(f"No, keep {name}" if runs else "No, leave it", "back"), ("Yes, choose another model", "yes")]
        return view

    def _draw_desktop_ask(v, cols, rows) -> str:
        view, paint = _desktop_ask_view(), v.paint
        ask = state["desktop_ask"]
        ask["row"] = min(ask["row"], len(view["picks"]) - 1)
        v.header(1)
        v.pair(paint("Desktop", "ink", True), paint(format_target_short("desktop"), "dim"), "base")
        v.gap()
        v.row(paint(view["now"], "ink" if ask["step"] == "change" else view["tone"], True))
        if view["about"]:
            v.notice(view["about"], "body", 3)
        if view["note"]:
            v.notice(view["note"], view["tone"], 3)
        v.gap()
        for index, (label, _action) in enumerate(view["picks"]):
            on = index == ask["row"]
            v.row(paint(("▸ " if on else "  ") + design.fit(label, v.room - 2), "teal" if on else "body", True), "focus" if on else "panel", "blue" if on else None)
            v.bind(f"desk:{index}", anchor=on)
        v.gap()
        v.footer("Enter   " + view["picks"][ask["row"]][0].rstrip("…"), ["Esc  Back"])
        return v.frame(cols, rows)

    def _desktop_ask_key(key: str) -> None:
        ask, picks = state["desktop_ask"], _desktop_ask_view()["picks"]
        actions = [action for _label, action in picks]
        if key.startswith("desk:"):
            ask["row"] = min(int(key[5:]), len(picks) - 1)
            key = "ENTER"
        if key in ("UP", "DOWN", "k", "j", "TAB", "SHIFT_TAB"):
            ask["row"] = (ask["row"] + (-1 if key in ("UP", "k", "SHIFT_TAB") else 1)) % len(picks)
            state["dirty"] = True
            return
        short = {"a": "attach", "m": "change", "y": "yes", "n": "back"}.get(key.lower())
        action = "back" if key in ("ESC", "q", "Q") else picks[min(ask["row"], len(picks) - 1)][1] if key in ("ENTER", " ") else short
        if action == "back":
            state.pop("desktop_ask")
            if ask["step"] == "change":
                _ask_desktop()
            state["dirty"] = True
        elif action not in actions:
            return
        elif action == "change":
            _ask_desktop("change")
        else:
            state.pop("desktop_ask")
            if action == "attach":
                _start_attach(0, share_desktop=True)
            else:
                _enter_gpu_config("desktop", winner_obj=None, newly_allocated=False, reuse_slot=None)
                state["desktop_change"] = True

    def _find_hpcc_slot(slot_num: int) -> dict | None:
        return next((s for s in _hpcc_rows() if int(s.get("slot") or 0) == int(slot_num)), None)

    def _hpcc_slot_models(slot_obj: dict | None) -> list[dict]:
        s = slot_obj or {}
        models = [dict(m) for m in (s.get("models") or []) if isinstance(m, dict) and m.get("key")]
        if not models:
            k = s.get("defaultModel") or s.get("model") or offered_family("hpcc")
            models = [{
                "key": k,
                "modelId": k,
                "presetModel": k,
                "engine": s.get("engine") or "llama.cpp",
                "slots": int(s.get("nSlots") or 48),
                "ctx": int(s.get("ctx") or 110000),
            }]
        return models

    def _hpcc_family_for_model(m: dict) -> str | None:
        for cand in (m.get("presetModel"), m.get("modelId"), m.get("key")):
            c = str(cand or "").strip().lower()
            if not c:
                continue
            if c in MODEL_FAMILIES and target_compatible_with_family("hpcc", c):
                return c
            for mf_k in compatible_families_for_target("hpcc"):
                if str(MODEL_FAMILIES[mf_k].get("model_id") or "").strip().lower() == c:
                    return mf_k
            if "glimmer" in c and "muse-glimmer-1.5" in MODEL_FAMILIES and target_compatible_with_family("hpcc", "muse-glimmer-1.5"):
                return "muse-glimmer-1.5"
            if "teq1" in c and "qwen4-35b-teq1" in MODEL_FAMILIES and target_compatible_with_family("hpcc", "qwen4-35b-teq1"):
                return "qwen4-35b-teq1"
            if "qwen4" in c and "qwen4-35b-base" in MODEL_FAMILIES and target_compatible_with_family("hpcc", "qwen4-35b-base"):
                return "qwen4-35b-base"
        return None

    def _hpcc_model_entry_for_family(hpcc_setup: dict, mf: str) -> dict:
        models = _hpcc_slot_models(hpcc_setup)
        mf_l = normalize_model_family(mf)
        mf_mid = str(MODEL_FAMILIES.get(mf_l, {}).get("model_id") or "").strip().lower()
        for m in models:
            if _hpcc_family_for_model(m) == mf_l:
                return m
            if str(m.get("key") or "").strip().lower() in (mf_l, mf_mid):
                return m
        if "qwen" in mf_l:
            for m in models:
                if "qwen" in str(m.get("key") or "").lower() or "qwen" in str(m.get("modelId") or "").lower():
                    return m
        return models[0]

    def _enter_hpcc_config(slot_num: int, slot_obj: dict | None = None, *, replace_notice: str = "") -> None:
        """Open the unified Step 2 Setup menu for an HPCC GPU (identical to every other GPU, no TE Orch shortcut)."""
        s = slot_obj or _find_hpcc_slot(slot_num) or {"slot": int(slot_num), "label": f"HPCC {slot_num}", "gpu": "Cluster GPU", "vramGb": 48, "ramGb": 140}
        label = str(s.get("label") or f"HPCC {slot_num}")
        gpu_name = str(s.get("gpu") or "Cluster GPU")
        vram_gb = float(s.get("vramGb") or 48.0)
        ram_gb = float(s.get("ramGb") or 140.0)
        models = _hpcc_slot_models(s)
        TARGET_BY_ID["hpcc"]["title"] = f"{label} · {gpu_name}"
        TARGET_BY_ID["hpcc"]["compact_title"] = f"{label} · {gpu_name} ({int(round(vram_gb))}G/{int(round(ram_gb))}G)"
        TARGET_BY_ID["hpcc"]["vram_gib"] = vram_gb
        TARGET_BY_ID["hpcc"]["ram_gib"] = ram_gb
        state.pop("hpcc_ask", None)
        state["race_selected"].clear()
        state["race_setup"] = None
        state["preconfig"] = None
        state["preconfig_editing"] = False
        state["te_orch"] = False
        state["hpcc_setup"] = {
            "slot": int(slot_num),
            "label": label,
            "gpu": gpu_name,
            "vramGb": vram_gb,
            "ramGb": ram_gb,
            "models": models,
            "defaultModel": s.get("defaultModel") or s.get("model") or models[0]["key"],
        }
        def_key = str(s.get("defaultModel") or s.get("model") or models[0]["key"]).strip().lower()
        def_entry = next((m for m in models if str(m.get("key") or "").strip().lower() == def_key), models[0])
        init_hpcc_mf = _hpcc_family_for_model(def_entry)
        if init_hpcc_mf:
            state["params"]["model_family"] = init_hpcc_mf
        state["params"]["instance_slots"] = 1
        _enter_gpu_config("hpcc", winner_obj=None, newly_allocated=False, reuse_slot=None)
        state["toast"] = replace_notice or f"Set up {label} ({gpu_name}) · choose Model, Windows (or TE Orch) & Preset · Enter launches."
        state["toast_until"] = time.monotonic() + 5.0
        state["dirty"] = True

    def _hpcc_window_options() -> list:
        # Normal windows first: index 0 must be a plain 1-window instance.
        # TE Orch is only ever an explicit choice, never the default.
        return [1, 2, 4, 8] + (["orch"] if _te_orch_offered() else [])

    def _ask_hpcc(slot_num: int, step: str = "main") -> None:
        s = _find_hpcc_slot(slot_num)
        if not s:
            state.update(toast=f"HPCC {slot_num} is unavailable", toast_until=time.monotonic() + 3, dirty=True)
            return
        models = list(s.get("models") or [])
        if not models:
            models = [dict(
                key=s.get("defaultModel") or s.get("model") or "__disabled_private_g2__",
                modelId=s.get("defaultModel") or s.get("model") or "__disabled_private_g2__",
                engine=s.get("engine") or "gguf",
                slots=int(s.get("nSlots") or 48),
                ctx=int(s.get("ctx") or 110000),
            )]
        def_key = s.get("model") or s.get("defaultModel") or models[0]["key"]
        m_idx = next((i for i, m in enumerate(models) if m.get("key") == def_key), 0)
        win_opts = _hpcc_window_options()
        state.update(
            hpcc_ask={
                "slot": int(slot_num),
                "step": step,
                "row": 0,
                "models": models,
                "model_idx": m_idx,
                "default_model_idx": m_idx,
                "win_idx": 0,
                "win_opts": win_opts,
                "busy": False,
                "msg": "",
            },
            toast="",
            dirty=True,
        )

    def _hpcc_ask_view() -> dict:
        ask = state["hpcc_ask"]
        s = _find_hpcc_slot(ask["slot"]) or {"slot": ask["slot"], "label": f"HPCC {ask['slot']}", "gpu": "HPCC GPU"}
        models = ask["models"]
        cur_m = models[ask["model_idx"] % len(models)]
        win_opts = ask["win_opts"]
        cur_win = win_opts[ask["win_idx"] % len(win_opts)]
        win_label = "TE Orch · whole GPU (1 window)" if cur_win == "orch" else (f"{cur_win} window" if cur_win == 1 else f"{cur_win} windows")
        view = {
            "title": s.get("label") or f"HPCC {ask['slot']}",
            "sub": f"{s.get('gpu') or 'HPCC GPU'}  ·  {s.get('vramGb') or 48} GB VRAM  ·  {s.get('ramGb') or 140} GB RAM",
            "now": "",
            "tone": "body",
            "about": "",
            "note": ask.get("msg") or "",
            "picks": [],
        }
        if ask.get("busy"):
            view.update(now="Working…", tone="warn", picks=[("Back", "back")])
            return view
        if ask["step"] == "stop":
            view.update(
                now=f"Stop {view['title']}?",
                tone="warn",
                about=f"Stops {s.get('model') or 'running model'} ({s.get('managedId') or 'active job'}) on {view['title']}.",
                picks=[("No, keep running", "back"), (f"Yes, stop {view['title']}", "confirm_stop")],
            )
            return view
        if s.get("ready"):
            used = int(s.get("boundCount") or 0)
            cap = int(s.get("windowCap") or s.get("instanceSlots") or 1)
            n_slots = int(s.get("nSlots") or 48)
            model_name = s.get("model") or cur_m["key"]
            if s.get("teOrch"):
                view.update(
                    now=f"{model_name}   ·   TE Orch",
                    tone="good",
                    about=f"{used}/1 window attached (full)   ·   {n_slots} backend agent slots" if used >= 1 else f"0/1 window attached   ·   {n_slots} backend agent slots",
                )
                if used >= 1:
                    view["note"] = view["note"] or "TE Orch uses 1 attached window (agents run inside it). Choose another HPCC slot or stop this one first."
                    view["picks"] = [("Evict & replace… (Step 2 Setup)", "replace"), (f"Stop {view['title']}…", "stop"), ("Back", "back")]
                else:
                    view["picks"] = [(f"Attach to {model_name}", "attach"), ("Evict & replace… (Step 2 Setup)", "replace"), (f"Stop {view['title']}…", "stop"), ("Back", "back")]
            else:
                free = max(0, cap - used)
                view.update(
                    now=model_name,
                    tone="good",
                    about=f"{used}/{cap} attached   ·   {n_slots} backend slots   ·   {round(int(s.get('ctx') or 0) / 1000)}K context",
                )
                picks = []
                if free > 0:
                    picks.append((f"Attach to {model_name}", "attach"))
                else:
                    view["note"] = view["note"] or "Attachment limit reached on this HPCC slot."
                picks.extend([("Evict & replace… (Step 2 Setup)", "replace"), (f"Stop {view['title']}…", "stop"), ("Back", "back")])
                view["picks"] = picks
            return view
        if s.get("external"):
            jid = s.get("slurmJobId") or "SLURM"
            jname = s.get("slurmName") or s.get("model") or "External job"
            jstate = s.get("slurmState") or s.get("status") or "RUNNING"
            jel = s.get("slurmElapsed") or ""
            jnode = s.get("slurmNode") or ""
            about_parts = [f"SLURM {jid}", jname, jstate + (f" ({jel})" if jel else ""), f"node {jnode}" if jnode else ""]
            view.update(
                now=f"In use (SLURM)   ·   {jname}",
                tone="warn",
                about="   ·   ".join(part for part in about_parts if part),
                note=view["note"] or "This HPCC GPU is currently held by another SLURM job on your account.",
                picks=[("Evict & replace… (Step 2 Setup)", "replace"), ("Refresh status", "refresh"), ("Back", "back")],
            )
            return view
        if s.get("active"):
            view.update(
                now=f"Starting ({s.get('status') or 'starting'})",
                tone="warn",
                about=f"Model: {s.get('model') or cur_m['key']}   ·   Job: {s.get('managedId') or 'pending'}",
                picks=[("Evict & replace… (Step 2 Setup)", "replace"), ("Refresh status", "refresh"), (f"Stop {view['title']}…", "stop"), ("Back", "back")],
            )
            return view
        view.update(
            now="On demand   ·   Ready to launch",
            tone="body",
            about=f"Preset: {cur_m['slots']} slots   ·   {round(cur_m['ctx'] / 1000)}K ctx   ·   {cur_m['engine']}",
            picks=[
                *([] if cur_win == "orch" else [(f"Model: {cur_m['key']}  ({cur_m['slots']} slots · {round(cur_m['ctx'] / 1000)}K)", "cycle_model")]),
                (f"Windows: {win_label}", "cycle_windows"),
                (f"Launch {view['title']}", "launch"),
                ("Back", "back"),
            ],
        )
        return view

    def _draw_hpcc_ask(v, cols, rows) -> str:
        view, paint = _hpcc_ask_view(), v.paint
        ask = state["hpcc_ask"]
        ask["row"] = min(ask["row"], max(0, len(view["picks"]) - 1))
        v.header(1)
        v.pair(paint(view["title"], "ink", True), paint(view["sub"], "dim"), "base")
        v.gap()
        v.row(paint(view["now"], view["tone"], True))
        if view["about"]:
            v.notice(view["about"], "body", 3)
        if view["note"]:
            v.notice(view["note"], "warn", 3)
        v.gap()
        for index, (label, _action) in enumerate(view["picks"]):
            on = index == ask["row"]
            v.row(paint(("▸ " if on else "  ") + design.fit(label, v.room - 2), "teal" if on else "body", True), "focus" if on else "panel", "blue" if on else None)
            v.bind(f"hpcc_ask:{index}", anchor=on)
        v.gap()
        v.footer("Enter   " + view["picks"][ask["row"]][0].rstrip("…"), ["←/→  Change", "Esc  Back"])
        return v.frame(cols, rows)

    def _run_hpcc_cli(args: list[str], done_cb) -> None:
        _sib = Path(__file__).resolve().with_name("te-instance-manager"); cli = str(_sib) if _sib.is_file() else (shutil.which("te-instance-manager") or shutil.which("instance-manager") or str(Path.home() / ".local/bin/te-instance-manager"))
        def _bg():
            ok, msg = False, ""
            try:
                proc = subprocess.run([cli, *args], stdin=subprocess.DEVNULL, stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True, timeout=60)
                raw = (proc.stdout or "").strip()
                parsed = json.loads(raw) if raw.startswith("{") else {}
                ok = proc.returncode == 0 and parsed.get("ok") is not False
                msg = parsed.get("message") or parsed.get("error") or (proc.stderr or "").strip() or (f"Submitted {parsed.get('id')}" if ok else "HPCC command failed")
            except Exception as exc:
                msg = str(exc)
            with lock:
                done_cb(ok, msg)
        threading.Thread(target=_bg, daemon=True).start()

    def _hpcc_ask_key(key: str) -> None:
        ask = state["hpcc_ask"]
        view = _hpcc_ask_view()
        picks = view["picks"]
        if key.startswith("hpcc_ask:"):
            ask["row"] = min(int(key.split(":", 1)[1]), len(picks) - 1)
            key = "ENTER"
        if key in ("UP", "DOWN", "k", "j", "TAB", "SHIFT_TAB"):
            ask["row"] = (ask["row"] + (-1 if key in ("UP", "k", "SHIFT_TAB") else 1)) % len(picks)
            state["dirty"] = True
            return
        cur_action = picks[min(ask["row"], len(picks) - 1)][1]
        if key in ("LEFT", "RIGHT", "[", "]", "-", "+"):
            delta = -1 if key in ("LEFT", "[", "-") else 1
            if cur_action == "cycle_model":
                ask["model_idx"] = (ask["model_idx"] + delta) % len(ask["models"])
                state["dirty"] = True
                return
            if cur_action == "cycle_windows":
                ask["win_idx"] = (ask["win_idx"] + delta) % len(ask["win_opts"])
                state["dirty"] = True
                return
        if key in ("m", "M") and any(a == "cycle_model" for _, a in picks):
            ask["model_idx"] = (ask["model_idx"] + 1) % len(ask["models"])
            state["dirty"] = True
            return
        if key in ("i", "I") and any(a == "cycle_windows" for _, a in picks):
            ask["win_idx"] = (ask["win_idx"] + 1) % len(ask["win_opts"])
            state["dirty"] = True
            return
        action = "back" if key in ("ESC", "q", "Q") else (cur_action if key in ("ENTER", " ") else None)
        if action is None:
            return
        if action == "back":
            if ask["step"] == "stop":
                ask["step"] = "main"
                ask["row"] = 0
            else:
                state.pop("hpcc_ask", None)
            state["dirty"] = True
            return
        if action == "cycle_model":
            ask["model_idx"] = (ask["model_idx"] + 1) % len(ask["models"])
            state["dirty"] = True
            return
        if action == "cycle_windows":
            ask["win_idx"] = (ask["win_idx"] + 1) % len(ask["win_opts"])
            state["dirty"] = True
            return
        if action == "refresh":
            _refresh_pool(force=True)
            ask["msg"] = "Refreshing HPCC status…"
            state["dirty"] = True
            return
        if action == "stop":
            ask["step"] = "stop"
            ask["row"] = 0
            state["dirty"] = True
            return
        s = _find_hpcc_slot(ask["slot"]) or {}
        if action == "replace":
            slot_num = int(ask["slot"])
            mid = s.get("managedId")
            if not mid:
                state.pop("hpcc_ask", None)
                _enter_hpcc_config(slot_num, replace_notice="External job still holds this GPU; a new launch will queue until it ends.")
                return
            ask["busy"] = True
            ask["msg"] = f"Stopping {mid} to replace…"
            state["dirty"] = True
            def _replaced(ok, msg):
                state.pop("hpcc_ask", None)
                _refresh_pool(force=True)
                if ok:
                    _enter_hpcc_config(slot_num, replace_notice=f"Replaced {mid} · set up {slot_num} in Step 2 (Enter launches).")
                else:
                    state.update(toast=f"Evict failed: {msg}", toast_until=time.monotonic() + 5, dirty=True)
            _run_hpcc_cli(["hpcc", "stop", mid, "--json"], _replaced)
            return
        if action == "confirm_stop":
            mid = s.get("managedId")
            if not mid:
                state.pop("hpcc_ask", None)
                state.update(toast="No active HPCC job id to stop", toast_until=time.monotonic() + 3, dirty=True)
                return
            ask["busy"] = True
            ask["msg"] = f"Stopping {mid}…"
            state["dirty"] = True
            def _stopped(ok, msg):
                state.pop("hpcc_ask", None)
                _refresh_pool(force=True)
                state.update(toast=f"Stopped {s.get('label') or 'HPCC'}" if ok else f"Stop failed: {msg}", toast_until=time.monotonic() + 4, dirty=True)
            _run_hpcc_cli(["hpcc", "stop", mid, "--json"], _stopped)
            return
        if action == "attach":
            if s.get("teOrch") and int(s.get("boundCount") or 0) >= 1:
                ask["msg"] = "TE Orch uses 1 attached window (full — agents run inside it)."
                state["dirty"] = True
                return
            state.pop("hpcc_ask", None)
            res = {
                "ok": True,
                "instance": {
                    "target": "hpcc",
                    "hpcc_slot": int(ask["slot"]),
                    "label": s.get("label") or f"HPCC {ask['slot']}",
                    "managed_id": s.get("managedId"),
                    "gpu": s.get("gpu") or "HPCC GPU",
                    "model": s.get("model") or "",
                    "launch_new": False,
                },
            }
            state.update(result=res, done=True)
            return
        if action == "launch":
            cur_m = ask["models"][ask["model_idx"] % len(ask["models"])]
            cur_win = ask["win_opts"][ask["win_idx"] % len(ask["win_opts"])]
            is_orch = (cur_win == "orch") and _te_orch_offered()
            if is_orch:
                cur_m = ask["models"][int(ask.get("default_model_idx") or 0) % len(ask["models"])]
            win_count = 1 if is_orch else int(cur_win)
            if _te_orch_offered():
                state.pop("hpcc_ask", None)
                res = {
                    "ok": True,
                    **({"teOrch": True} if is_orch else {}),
                    "instance": {
                        "target": "hpcc",
                        "hpcc_slot": int(ask["slot"]),
                        "label": s.get("label") or f"HPCC {ask['slot']}",
                        "gpu": s.get("gpu") or "HPCC GPU",
                        "model": cur_m["key"],
                        "slots": int(cur_m["slots"]),
                        "ctx": int(cur_m["ctx"]),
                        "instance_slots": win_count,
                        "te_orch": is_orch,
                        "launch_new": True,
                    },
                }
                state.update(result=res, done=True)
                return
            ask["busy"] = True
            ask["msg"] = f"Submitting {cur_m['key']} on HPCC {ask['slot']}…"
            state["dirty"] = True
            def _launched(ok, msg):
                state.pop("hpcc_ask", None)
                _refresh_pool(force=True)
                state.update(toast=f"HPCC {ask['slot']} launched ({msg})" if ok else f"HPCC launch failed: {msg}", toast_until=time.monotonic() + 5, dirty=True)
            _run_hpcc_cli(["hpcc", "start", "--model", cur_m["key"], "--slots", str(cur_m["slots"]), "--ctx", str(cur_m["ctx"]), "--json"], _launched)

    def _activate_selected_gpu(*, acquire: bool = False) -> None:
        """Step 1 -> Step 2: open setup for the chosen GPU. A GPU that is not running yet is
        only requested after its setup is confirmed (owner, 2026-12-20). A race of 2+ GPUs sets up
        each of them first; the winner starts with its own setup."""
        r_ord = _ordered_race_targets(state["race_selected"])
        last = state.get("race_setup") or {}
        state["race_setup"] = None
        if len(r_ord) >= 2:
            _open_race_setup(r_ord, chosen=last.get("chosen") if last.get("order") == r_ord else None)
            return
        req_tid = r_ord[0] if len(r_ord) == 1 else state["params"]["target"]
        state["race_selected"].clear()
        if req_tid == "desktop":
            _ask_desktop()
            return
        req_cs = str(state["params"].get("colab_slot") or "auto").strip().lower()
        match = _picker_allocation(state.get("status"), req_tid, req_cs)
        if match:
            sn, s_i = match
            if s_i.get("allocated_only"):
                _enter_gpu_config(
                    req_tid,
                    winner_obj={
                        "ok": True,
                        "target": req_tid,
                        "slot": sn,
                        "allocation_id": s_i.get("allocation_id"),
                        "gpu_live": s_i.get("gpu_live") or TARGET_BY_ID[req_tid]["compact_title"],
                        "profile": s_i.get("profile") or "",
                    },
                    newly_allocated=False,
                    reuse_slot=sn,
                )
            else:
                _enter_gpu_config(req_tid, reuse_slot=sn, allocation=s_i)
            return
        if not acquire:
            _enter_gpu_config(req_tid, winner_obj=None, newly_allocated=False, reuse_slot=None)
            state["preconfig_editing"] = True
            state["toast"] = f"Set up {format_target_short(req_tid)} · no GPU requested yet · Enter starts it."
            state["toast_until"] = time.monotonic() + 5.0
            state["dirty"] = True
            return
        _start_race([req_tid])

    def _dispatch_configured_launch(*, reviewed=False) -> None:
        """Step 2 -> Launch: bootstrap chosen Preset/Instances/Model/Tuning onto the selected GPU."""
        p = state["params"]
        p["te_orch"] = _te_orch_on()
        mf = normalize_model_family(p.get("model_family"))
        if not reviewed and not p["te_orch"] and _review_memory(state, p):
            return
        if p.get("target") == "hpcc":
            hs = dict(state.get("hpcc_setup") or {})
            h_slot = int(hs.get("slot") or 1)
            is_orch = bool(p.get("te_orch"))
            cur_m = _hpcc_model_entry_for_family(hs, mf)
            if is_orch:
                models_list = _hpcc_slot_models(hs)
                def_k = str(hs.get("defaultModel") or models_list[0]["key"]).strip().lower()
                cur_m = next((m for m in models_list if str(m.get("key") or "").strip().lower() == def_k), models_list[0])
                win_count = 1
                backend_slots = int(cur_m.get("slots") or 48)
                ctx_val = int(cur_m.get("ctx") or 110000)
                idle_min = 0
            else:
                win_count = max(1, int(p.get("instance_slots") or 1))
                backend_slots = max(win_count, int(p.get("slots") or cur_m.get("slots") or 48))
                ctx_val = int(p.get("per_instance_ctx") or p.get("ctx") or cur_m.get("ctx") or 110000)
                idle_min = int(p.get("idle_timeout") if p.get("idle_timeout") is not None else 20)
            if _te_orch_offered():
                state["hpcc_setup"] = None
                res = {
                    "ok": True,
                    **({"teOrch": True} if is_orch else {}),
                    "instance": {
                        "target": "hpcc",
                        "hpcc_slot": h_slot,
                        "label": hs.get("label") or f"HPCC {h_slot}",
                        "gpu": hs.get("gpu") or "Cluster GPU",
                        "model": cur_m["key"],
                        "model_family": mf,
                        "slots": backend_slots,
                        "ctx": ctx_val,
                        "instance_slots": win_count,
                        "idle_minutes": idle_min,
                        "te_orch": is_orch,
                        "launch_new": True,
                    },
                }
                state.update(result=res, done=True)
                return
            state["toast"] = f"Submitting {cur_m['key']} on HPCC {h_slot}…"
            state["toast_until"] = time.monotonic() + 8.0
            state["dirty"] = True
            def _hpcc_standalone_done(ok_s, msg_s):
                state["hpcc_setup"] = None
                state["mode"] = "gpu_select"
                _refresh_pool(force=True)
                state.update(
                    toast=f"HPCC {h_slot} launched ({msg_s})" if ok_s else f"HPCC launch failed: {msg_s}",
                    toast_until=time.monotonic() + (5 if ok_s else 8),
                    dirty=True,
                )
            _run_hpcc_cli([
                "hpcc", "start",
                "--model", str(cur_m["key"]),
                "--slots", str(backend_slots),
                "--ctx", str(ctx_val),
                "--idle-minutes", str(idle_min),
                "--json",
            ], _hpcc_standalone_done)
            return
        rs = state.get("race_setup")
        if state.get("preconfig_editing") and rs:
            chosen = dict(rs["chosen"], **{p["target"]: dict(p)})
            if rs["at"] + 1 < len(rs["order"]):
                _open_race_setup(rs["order"], rs["at"] + 1, chosen)
                return
            state["race_setup"] = dict(rs, chosen=chosen)
            state["preconfig"] = None
            state["preconfig_editing"] = False
            _start_race(rs["order"])
            return
        if state.get("preconfig_editing"):
            state["preconfig_editing"] = False
            if p["target"] == "desktop":
                state["preconfig"] = None
                _start_launch(force_vram=reviewed)
                return
            state["preconfig"] = dict(p)
            _activate_selected_gpu(acquire=True)
            return
        if isinstance(state.get("race_winner"), dict) and state["race_winner"].get("target"):
            base_pid = (
                p.get("preset_id")
                or match_preset_id(p)
                or state.get("last_base_preset_id")
                or default_preset_id_for(p["target"], mf, instance_slots=int(p.get("instance_slots") or 1))
                or TARGET_BY_ID[p["target"]]["default_preset"]
            )
            _start_winner_bootstrap(str(base_pid), params_override=dict(p), force_vram=reviewed)
            return
        _start_launch(force_vram=reviewed)

    def render_frame(cols, rows) -> str:
        p = state["params"]
        controls = _control_rows(rows)
        state["focus"] = max(0, min(state["focus"], len(controls)-1))
        focus = controls[state["focus"]][0]
        mode = state["mode"]
        _bundled_im = Path(__file__).resolve().with_name("te-instance-manager")
        state["nebius_picker"] = (
            os.environ.get("TE_STANDALONE_IM") == "1"
            and not is_simulate_mode()
            and (
                _bundled_im.is_file()
                or os.access(Path.home() / ".local/bin/te-instance-manager", os.X_OK)
                or bool(shutil.which("te-instance-manager"))
            )
        )
        view = design.Manager(cols, rows, design.preference(state_home), state, focus)
        if state.get("memory_review"):
            return design.Menu(cols, rows, view.mode, "Memory estimate", "Setup").memory(state)
        if state.get("chooser"):
            return design.Menu(cols,rows,design.preference(state_home),"Tuning","Values").choices(state,_choice_estimate(state))
        if state.get("key_help"):
            return view.help(mode == "gpu_config")
        if state.get("desktop_ask") and mode == "gpu_select":
            return _draw_desktop_ask(view, cols, rows)
        if state.get("hpcc_ask") and mode == "gpu_select":
            return _draw_hpcc_ask(view, cols, rows)
        if mode not in ("gpu_select","gpu_config"):
            if mode == "racing":
                _poll_race_status_from_disk()
            rt_prof, rt_items = _selected_account_runtimes() if mode == "account" else ("", None)
            return view.dialog(
                _reset_menu_items() if mode == "reset" else [],
                _active_colab_email() if mode == "oauth" else "",
                account_items=_account_menu_items() if mode == "account" else [],
                account_runtimes=rt_items,
                runtime_acct=rt_prof,
            )
        st = state.get("status") or {}
        cache = st.get("colab_pricing") or {}
        tid = p["target"]
        reuse = None if tid == "desktop" else find_matching_live_slot(st, tid, str(p.get("colab_slot") or "auto"))
        if mode == "gpu_select":
            ca = extract_colab_account_summary(st) or st.get("colab_auth") or load_colab_account_cache(state_home) or {}
            state["colab_accounts"] = colab_pool_accounts(st, state.get("colab_accounts_snapshot"))
            state["rentals"] = active_rentals()
            if not state.get("slot_picker"):
                v = view
                paint = v.paint
                v.header(1)
                checked = time.strftime("%H:%M:%S",time.localtime(state["pool_at"])) if state.get("pool_at") else ""
                stamp = ("Last known " if state.get("pool_failed") else "Updated ") + checked if checked else (
                    "Pool unavailable" if state.get("pool_failed") else "Checking TEHarness…" if harness_cli else "")
                v.pair(paint("Compute slots","ink",True),paint(stamp+"    P  Refresh    C  Accounts","dim"),"base")
                v.links(("P  Refresh","p"),("C  Accounts","c"))
                v.gap()
                w_slot = 13 if v.room >= 88 else (11 if v.room >= 62 else 10)
                w_gpu = 21 if v.room >= 104 else (18 if v.room >= 88 else (14 if v.room >= 62 else 0))
                w_stat = 28 if v.room >= 104 else (24 if v.room >= 88 else (20 if v.room >= 62 else 0))
                w_job = max(0, v.room - w_slot - w_gpu - w_stat - 8) if w_gpu else 0
                if w_gpu and w_job >= 10:
                    hdr = (
                        "  "
                        + design.fit("Slot", w_slot) + "  "
                        + design.fit("GPU", w_gpu) + "  "
                        + design.fit("Status", w_stat) + "  "
                        + design.fit("Job", w_job)
                    )
                    v.row(paint(hdr, "dim", True), "base")

                def _job_tone(job_state, job_text, on):
                    js = str(job_state or "").lower()
                    if js in ("active", "working"):
                        return "teal"
                    if js in ("external", "starting"):
                        return "warn"
                    if js == "ready" or (job_text and job_text not in ("—", "Idle")):
                        return "ink" if on else "body"
                    return "ink" if on else "dim"

                def _slot_job(n, x):
                    pool = state.get("pool_rows", {}).get(n) or {}
                    js = _pool_text(pool.get("jobStatus") or x.get("job_status") or "")
                    st = _pool_text(pool.get("jobState") or x.get("job_state") or "")
                    if js:
                        return js, st
                    holders = pool.get("holders") or []
                    busy = int(x.get("busy_slots") or 0)
                    total = int(x.get("n_slots") or x.get("max_slots") or x.get("instance_slots") or 0)
                    if holders:
                        h_name, h_st = holders[0]
                        tail = f"{busy}/{total} active" if (busy and total) else (f"{busy} active" if busy else (h_st or "ready"))
                        return f"{h_name} · {tail}", ("active" if busy else (h_st or "ready"))
                    if busy > 0:
                        return (f"{busy}/{total} reqs active" if total else f"{busy} reqs active"), "active"
                    if x.get("healthy") or x.get("active"):
                        return "Idle", "idle"
                    return "—", "off"

                def line(key,label,gpu,status,live=False,*,job="",job_state="",status_tone=None):
                    on = key == focus
                    s_tone = status_tone or ("good" if live else "ink" if on else "dim")
                    j_txt = job or "—"
                    if w_gpu and w_job >= 10:
                        row_txt = (
                            paint(("▸ " if on else "  ") + design.fit(label, w_slot), "teal" if on else "body", True)
                            + "  " + paint(design.fit(gpu, w_gpu), "ink" if on else "body", False)
                            + "  " + paint(design.fit(status, w_stat), s_tone, on)
                            + "  " + paint(design.fit(j_txt, w_job), _job_tone(job_state, j_txt, on), on)
                        )
                    else:
                        extra = f"  ·  {j_txt}" if (job and job not in ("—", "Idle")) else ""
                        detail = (design.fit(gpu, min(28, v.room // 3)) + "  " + status + extra) if v.room >= 56 else (status + extra + "  " + gpu)
                        row_txt = (
                            paint(("▸ " if on else "  ") + design.fit(label, w_slot), "teal" if on else "body", True)
                            + paint(design.fit(detail, max(1, v.room - w_slot - 2)), s_tone, on)
                        )
                    v.row(row_txt, "focus" if on else "panel", "blue" if on else None)
                    v.bind("focus:"+key, anchor=on)
                def usage(n,x):
                    pool = state.get("pool_rows",{}).get(n)
                    if x.get("launch_active"): return "Starting"
                    if x.get("reconnecting"): return "Reconnecting"
                    if x.get("allocated_only"): return "Reserved"
                    if harness_cli and not pool and (not n or x.get("active")):
                        return "Pool unavailable" if state.get("pool_failed") else "Checking attachments…"
                    if x.get("te_orch") or (pool and pool.get("teOrch")):
                        used_o = pool.get("boundCount") if pool else x.get("bound_window_count")
                        used_i = int(used_o or 0)
                        return "TE Orch · 1/1 window (full)" if used_i >= 1 else "TE Orch · 0/1 window"
                    if not n:
                        used = pool.get("boundCount") if pool else x.get("bound_window_count")
                        capacity = x.get("max_slots") or x.get("instance_slots") or "—"
                        cached = _desktop_cache_label(pool)
                        return f"{used if used is not None else '—'}/{capacity} attached" + ("   ·   "+cached if cached else "")
                    if pool and not x.get("healthy") and pool.get("boundCount"):
                        return f"{pool['boundCount']} attached   ·   " + ("Endpoint unavailable" if x.get("active") else "On demand")
                    if x.get("healthy"):
                        total = x.get("instance_slots")
                        used = pool.get("boundCount") if pool else x.get("bound_window_count")
                        free = x.get("free_instance_slots")
                        if not total or used is None or free is None: return "Capacity unknown"
                        return f"{used} attached   ·   " + (f"{free} more can attach" if free else "Attachment limit reached")
                    if x.get("active") or x.get("status_unavailable"): return "Endpoint unavailable"
                    if not pool and not state.get("status_loaded"): return "Checking…"
                    return "On demand" if not n else "Empty"
                def hpcc_usage(s):
                    if s.get("external"):
                        st_h = str(s.get("status") or "").lower()
                        return ("Pending (SLURM)", "warn") if st_h == "pending" else ("In use (SLURM)", "warn")
                    if s.get("ready"):
                        used_h = int(s.get("boundCount") or 0)
                        if s.get("teOrch"):
                            return ("TE Orch · 1/1 window (full)" if used_h >= 1 else "TE Orch · 0/1 window", "good")
                        cap_h = int(s.get("windowCap") or s.get("instanceSlots") or 1)
                        free_h = max(0, cap_h - used_h)
                        return (f"{used_h}/{cap_h} attached" + (f" · {free_h} open" if free_h else " · Full"), "good")
                    if s.get("active"):
                        return (_pool_text(s.get("status") or "Starting").capitalize(), "warn")
                    return ("On demand", None)

                def hpcc_job(s):
                    js = _pool_text(s.get("jobStatus") or "")
                    st = _pool_text(s.get("jobState") or "")
                    if js:
                        return js, st
                    holders = s.get("holders") or []
                    if holders:
                        return f"{holders[0][0]} · {holders[0][1] or 'ready'}", (holders[0][1] or "ready")
                    if s.get("ready"):
                        return "Idle", "idle"
                    return "—", "off"

                local_slots = _visible_local_slots()
                colab_nums = _visible_colab_slots()
                rental_slots = _visible_rental_slots()
                non_hpcc = _non_hpcc_rentals()

                # Section 1: Local (Custom) — Desktop + HPCC 1..2 + custom slots (4 standard, expands dynamically)
                v.row(paint("  Local (Custom)", "teal", True), "base")
                desk = _slot_row(0)
                d_job, d_jst = _slot_job(0, desk)
                for l_key, l_lbl, hs in local_slots:
                    if l_key == "local":
                        line("local", l_lbl, format_target_short("desktop"), usage(0, desk), desk.get("healthy"), job=d_job, job_state=d_jst)
                    elif hs is not None:
                        h_stat, h_tone = hpcc_usage(hs)
                        h_job, h_jst = hpcc_job(hs)
                        gpu_lbl = f"{hs.get('label') or 'HPCC'} · {hs.get('gpu') or 'HPCC GPU'}"
                        line(l_key, l_lbl, gpu_lbl, h_stat, bool(hs.get("ready")), job=h_job, job_state=h_jst, status_tone=h_tone)
                    else:
                        line(l_key, l_lbl, "—", "Empty", False, job="—", job_state="off")
                v.gap()

                # Section 2: Colab (4 standard slots, expands to 5..8 as full)
                v.row(paint("  Colab", "teal", True), "base")
                for n in colab_nums:
                    x = _slot_row(n)
                    gpu = _pool_text(x.get("target")).upper() if x.get("active") or x.get("launch_active") else ""
                    if gpu and x.get("profile"): gpu += " · "+_pool_text(x["profile"])
                    c_job, c_jst = _slot_job(n, x)
                    line(f"slot:{n}", f"Colab {n}", gpu or "—", usage(n, x), x.get("healthy"), job=c_job, job_state=c_jst)
                v.gap()

                # Section 3: TEGPU · GPU Rentals (4 standard slots, expands to 5+ as full)
                rent_active = sum(bool(r.get("live")) for r in non_hpcc)
                rent_starting = len(non_hpcc) - rent_active
                r_sum = f"   {rent_active} active" if rent_active else ""
                if rent_starting:
                    r_sum = (f"   {rent_active} active · " if rent_active else "   ") + f"{rent_starting} starting"
                v.row(paint("  TEGPU · GPU Rentals", "teal", True) + (paint(r_sum, "good" if rent_active else "dim") if r_sum else paint("   Press Enter on an empty slot or B to rent", "dim")), "base")
                for r_key, r_lbl, rn in rental_slots:
                    if rn is not None:
                        r_job = _pool_text(rn.get("jobStatus") or "") or ("Idle" if rn.get("live") else "—")
                        r_jst = _pool_text(rn.get("jobState") or "") or ("idle" if rn.get("live") else "off")
                        r_gpu = f"{rn.get('vendor') or 'Rental'} · {rn.get('gpu') or 'GPU'}"
                        line(r_key, r_lbl, r_gpu, rn.get("status") or "Starting", bool(rn.get("live")), job=r_job, job_state=r_jst)
                    else:
                        line(r_key, r_lbl, "—", "Empty", False, job="—", job_state="off")
                apps = [row for row in controls if row[0].startswith("app:")]
                if apps:
                    v.gap()
                    for key,label in apps:
                        on = focus==key
                        about = "Single-agent chat" if key=="app:solo" else "Multi-lead workspace"
                        v.row(paint(("▸ " if on else "  ")+design.fit(label,15 if v.room>=65 else 11),"teal" if on else "body",True)
                              +paint("  "+about,"ink" if on else "dim",on),"focus" if on else "panel","blue" if on else None)
                        v.bind("focus:"+key,anchor=on)
                v.gap()
                slot_focus = 0 if focus == "local" else (int(focus.split(":",1)[1]) if focus.startswith("slot:") else None)
                selected = _slot_row(slot_focus) if slot_focus is not None else {}
                sel_hpcc = _find_hpcc_slot(int(focus.split(":",1)[1])) if focus.startswith("hpcc:") else None
                sel_rental = next((r for r in non_hpcc if f"rental:{r['id']}" == focus), None)
                if state.get("setup_warning"):
                    v.notice(state["setup_warning"][1],"warn",3)
                    v.footer("Enter   Continue to setup",["Esc  Cancel"])
                    return v.frame(cols,rows)
                if state.get("pool_detail") and focus!="rent" and not focus.startswith("app:"):
                    if sel_hpcc is not None:
                        title = sel_hpcc.get("label") or "HPCC"
                        model_lbl = sel_hpcc.get("model") or ""
                        holders = sel_hpcc.get("holders") or []
                        has_data = bool(sel_hpcc.get("active") or state.get("pool_at"))
                    elif sel_rental is not None:
                        title = f"{sel_rental.get('vendor') or 'Rental'} · {sel_rental.get('gpu') or 'GPU'}"
                        model_lbl = sel_rental.get("model") or ""
                        holders = sel_rental.get("holders") or []
                        has_data = True
                    else:
                        pool = state.get("pool_rows",{}).get(slot_focus) or {}
                        title = "Desktop" if focus=="local" else f"Colab {slot_focus}"
                        model_lbl = _pool_text(pool.get("modelLabel"))
                        holders = pool.get("holders",[])
                        has_data = bool(pool)
                    v.pair(paint("Attached TEHarness leads   ·   "+title,"teal",True),paint(model_lbl,"body"),"base")
                    detail_job = (
                        (sel_hpcc.get("jobStatus") if sel_hpcc is not None else "")
                        or (sel_rental.get("jobStatus") if sel_rental is not None else "")
                        or ((state.get("pool_rows", {}).get(slot_focus) or {}).get("jobStatus") if slot_focus is not None else "")
                    )
                    if detail_job:
                        v.row(paint("  Job: " + design.fit(detail_job, max(1, v.room - 8)), "teal"), "panel")
                    if not holders:
                        v.row(paint("  No connected leads" if has_data else "  "+stamp,"dim"))
                    for name, status in holders:
                        v.pair(paint("  "+design.fit(name,max(1,v.room-18)),"body"),paint(design.fit(status,14),"dim"),"panel")
                    v.gap()
                v.pair(paint(state.get("toast") or "↑↓  Choose    V  Pool    A  Attach    B  Rentals","body"),paint("S  Stop    R  Recovery","dim"),"base")
                v.links(("V  Pool","v"),("A  Attach","a"),("B  Rentals","b"),("S  Stop","s"),("R  Recovery","r"))
                if focus.startswith("app:"):
                    enter_lbl = "Open " + dict(controls)[focus]
                elif focus.startswith("rent_empty:") or focus == "rent":
                    enter_lbl = "Rent a GPU (TEGPU)"
                elif focus.startswith("local_empty:"):
                    enter_lbl = "Custom GPU slot"
                elif sel_hpcc is not None:
                    enter_lbl = ("Inspect " if sel_hpcc.get("external") else ("Open " if sel_hpcc.get("active") else "Launch ")) + (sel_hpcc.get("label") or "HPCC")
                elif sel_rental is not None:
                    enter_lbl = "Attach " + (sel_rental.get("vendor") or "Rental")
                elif focus == "local":
                    enter_lbl = "Open the Desktop"
                else:
                    enter_lbl = "Set up" if selected.get("active") else "Open slot"
                v.footer("Enter   " + enter_lbl, ["Esc  Close"])
                return v.frame(cols,rows)
            cards = [{**t, "speed":format_card_speed(t["id"], None, model_family=offered_family(t["id"]))[1]["solo_tps"],
                      "price":_live_target_pricing(t["id"],st,cache)} for t in TARGETS]
            return view.select(cards, ca, normalize_colab_slots(st), st.get("desktop") or {},
                               _attachable_live_slots(), _ordered_race_targets(state["race_selected"]), reuse)
        active = p.get("preset_id") or match_preset_id(p)
        state["preview"] = focus.startswith("preset:") and focus[7:]!=active
        if state["preview"]:
            p = _preset_values(resolve_preset(focus[7:]))
            view.params = p
        mf = normalize_model_family(p.get("model_family"))
        count = max(1,int(p.get("instance_slots") or 1))
        est = evaluate_preset(p)["estimate"]
        presets = [(cp,evaluate_preset(cp)["estimate"]) for cp in presets_for(tid,mf,instance_slots=count)]
        settings = [(k,_control_display(k,p)) for k,_ in controls if k.startswith("ctrl:")]
        win_prof = str((state.get("race_winner") or {}).get("profile") or "").strip().lower()
        if not win_prof and reuse in COLAB_SLOT_NUMS:
            win_prof = str((normalize_colab_slots(st).get(reuse) or {}).get("profile") or "").strip().lower()
        if tid == "hpcc":
            _hs = state.get("hpcc_setup") or {}
            view.device = f"{_hs.get('label') or 'HPCC'} · {_hs.get('gpu') or 'Cluster GPU'}"
        return _call_view_configure(view, presets, active, valid_instance_slots(tid,mf),
                                    settings, est, mf == FLASH_NEXT_MODEL_FAMILY,
                                    target_compatible_with_family(tid,FLASH_NEXT_MODEL_FAMILY),
                                    _live_target_pricing(tid,st,cache,profile_override=win_prof or None),reuse,
                                    model_families=compatible_families_for_target(tid))

    if state["mode"] == "gpu_select":
        _focus_row("hw:"+init_target)
    elif init_params.get("preset_id"):
        _focus_row("preset:"+init_params["preset_id"])
    else:
        _focus_row("step:model")
    if auto_close_ms <= 0:
        if not is_simulate_mode() and design.colab_reading((state.get("status") or {}).get("colab_pricing"))["checked"] is None:
            try:
                _sr = Path(os.environ.get("QWEN4_STATE_ROOT") or (Path.home() / ".local/share/tesolo-agent/state/qwen4-colab-direct"))
                _pf = _sr / "runtime/colab-live-pricing.json"
                if _pf.is_file():
                    _cached_pr = json.loads(_pf.read_text(encoding="utf-8"))
                    if isinstance(_cached_pr, dict) and design.colab_reading(_cached_pr)["checked"] is not None:
                        state["status"]["colab_pricing"] = _cached_pr
                        _age = max(0.0, time.time() - float(_cached_pr.get("fetched_epoch") or 0.0))
                        state["next_price"] = time.monotonic() + max(2.0, min(18.0, 24.0 - _age))
            except (OSError, ValueError, TypeError):
                pass
        if not initial_status:
            _request_routes()
        if not is_simulate_mode() and time.monotonic() >= state["next_price"]:
            _request_prices()

    fd = sys.stdin.fileno()
    old_termios = termios.tcgetattr(fd)
    old_sigwinch = signal.getsignal(signal.SIGWINCH)
    old_sigterm = signal.getsignal(signal.SIGTERM)
    old_sighup = signal.getsignal(signal.SIGHUP)

    def _on_winch(_sig, _frame) -> None:
        state["dirty"] = True

    def _on_term(_sig, _frame) -> None:
        state["result"] = {"ok": False, "cancelled": True}
        state["done"] = True

    signal.signal(signal.SIGWINCH, _on_winch)
    signal.signal(signal.SIGTERM, _on_term)
    if old_sighup != signal.SIG_IGN:
        signal.signal(signal.SIGHUP, _on_term)
    deadline = (time.monotonic() + auto_close_ms / 1000.0) if auto_close_ms > 0 else 0.0

    try:
        tty.setraw(fd)
        sys.stdout.write("\x1b[?1049h\x1b[?25l" + design.MOUSE_ON)
        sys.stdout.flush()

        if acquire_on_start and auto_close_ms <= 0 and not state["done"]:
            _activate_selected_gpu()
        price_visible = False
        while not state["done"]:
            if design.display_changed(state,state_home):
                state["dirty"] = True
            if auto_close_ms <= 0 and not is_simulate_mode():
                if state["mode"] == "gpu_select" and not state.get("slot_picker"):
                    _refresh_pool()
                    if (harness_cli and time.monotonic() >= state.get("next_ui_check",0)
                            and not acquire_on_start and not initial_target and not initial_targets
                            and not state.get("newly_allocated_winner") and not state.get("race_winner")
                            and not state.get("key_help") and not state.get("chooser")):
                        state["next_ui_check"] = time.monotonic()+1
                        try:
                            if ui_file.stat().st_mtime_ns != ui_version:
                                compile(ui_file.read_bytes(),str(ui_file),"exec")
                                state.update(result={"reload_menu":True},done=True)
                                break
                        except (OSError,SyntaxError):
                            pass
                if state["mode"] in ("gpu_select", "gpu_config") and time.monotonic() >= state["next_status"]:
                    _request_routes()
                if not state["price_loading"] and time.monotonic() >= state["next_price"]:
                    _request_prices()
                st_now = state.get("status") or {}
                quote = st_now.get("colab_pricing") or {}
                win_prof_now = str((state.get("race_winner") or {}).get("profile") or "").strip().lower() if state["mode"] == "gpu_config" else ""
                profile = win_prof_now if win_prof_now in COLAB_ACCOUNT_KEYS else (st_now.get("colab_auth") or {}).get("profile")
                rd_now = design.colab_reading(quote, profile)
                visible = (rd_now["checked"], rd_now["account_rate"], rd_now["assignments"], tuple(rd_now["active_targets"]))
                if visible != price_visible:
                    state["dirty"] = True
                    price_visible = visible
            if state["dirty"]:
                _paint_menu(design, state, lock, render_frame)

            if deadline and time.monotonic() >= deadline:
                with lock:
                    p = state["params"]
                    cur_mf = normalize_model_family(p.get("model_family"))
                    cur_inst = max(1, int(p.get("instance_slots") or 1))
                    state["result"] = {
                        "ok": True,
                        "smoke_test": True,
                        "step": state["mode"],
                        "theme": theme["name"],
                        "catalog_loaded": CATALOG_LOADED,
                        "model_family": cur_mf,
                        "model": model_id_for_family(cur_mf),
                        "target": p["target"],
                        "instance_slots": cur_inst,
                        "valid_instance_slots": list(valid_instance_slots(p["target"], cur_mf)),
                        "preset_id": p.get("preset_id") or match_preset_id(p),
                        "attachable_slots": [s["slot"] for s in _attachable_live_slots()],
                        "card_speeds": {
                            t["id"]: format_card_speed(t["id"], p if t["id"] == p["target"] else None, model_family=cur_mf)[0]
                            for t in TARGETS
                        },
                        "visible_presets": [cp["id"] for cp in presets_for(p["target"], cur_mf, instance_slots=cur_inst)],
                    }
                    state["done"] = True
                break

            key = design.read_key(fd, timeout_s=0.10)
            if key is None:
                if state["mode"] in ("busy", "racing"):
                    state["dirty"] = True
                elif state["toast"] and time.monotonic() >= state["toast_until"]:
                    state["toast"] = ""
                    state["dirty"] = True
                continue

            with lock:
                mode = state["mode"]
                key = design.pointer(key,state)
                confirmed_slot = None
                if state.get("setup_warning") and key:
                    number, _ = state.pop("setup_warning")
                    state["dirty"] = True
                    if key=="ENTER" and mode=="gpu_select" and number==state["focus"]:
                        confirmed_slot = number
                    elif key not in ("EOF","CTRL_C"):
                        continue
                if state.get("desktop_ask") and mode == "gpu_select" and key not in ("EOF", "CTRL_C"):
                    if key:
                        _desktop_ask_key(key)
                    continue
                if state.get("hpcc_ask") and mode == "gpu_select" and key not in ("EOF", "CTRL_C"):
                    if key:
                        _hpcc_ask_key(key)
                    continue
                if state.get("memory_review") and key != "EOF":
                    if _memory_decision(state, key):
                        _dispatch_configured_launch(reviewed=True)
                    continue
                if not key or _value_key(design,state,key,_adjust_control):
                    continue
                if state.get("key_help") and key in design.MOVES:
                    state["help_index"] = design.move(state.get("help_index",0),state.get("help_count",1),key,max(1,design.size().lines-5))
                    state["dirty"] = True
                    continue
                if key.startswith("help:"):
                    state.update(help_index=int(key.split(":")[1]),dirty=True)
                    continue
                if mode=="reset" and key.startswith("reset:"):
                    _handle_reset_key("row:" + key.split(":")[1])
                    continue
                if mode=="reset" and key in design.MOVES:
                    index = design.move(state.get("reset_index",0),len(_reset_menu_items()),key)
                    state.update(reset_index=index,reset_confirm="",toast="",dirty=True)
                    continue
                if mode=="account" and key.startswith("runtime:"):
                    r_click = int(key.split(":")[1])
                    _, cur_rts = _selected_account_runtimes()
                    if cur_rts and int(state.get("account_runtime_index") or 0) % len(cur_rts) == r_click:
                        _handle_account_key("x")
                    else:
                        state.update(account_runtime_index=r_click, account_stop_confirm=None, toast="", dirty=True)
                    continue
                if mode=="account" and key.startswith("account:"):
                    _handle_account_key(str(1 + int(key.split(":")[1])))
                    continue
                if mode=="account" and key in design.MOVES:
                    ac_items = _account_menu_items()
                    index = design.move(state.get("account_index",0),max(1,len(ac_items)),key)
                    state.update(account_index=index,account_runtime_index=0,account_stop_confirm=None,toast="",dirty=True)
                    continue
                if mode in ("gpu_select", "gpu_config") and not state.get("winner_esc_confirm"):
                    if key == "?" or (state.get("key_help") and key != "EOF"):
                        state["help_index"] = 0
                        state["key_help"] = not state.get("key_help")
                        state["dirty"] = True
                        continue
                    if key in ("d","D"):
                        _cycle_overlay_theme(design,state_home,state)
                        continue
                if mode == "racing":
                    if key in ("ESC", "CTRL_C", "c", "C"):
                        _cancel_active_launch(close_modal=False)
                    elif key == "EOF":
                        _cancel_active_launch(close_modal=True)
                    continue
                if mode == "busy":
                    if state.get("busy_stage") == "stopping":
                        # A remote release cannot be cancelled once dispatched.
                        if key in ("ESC","CTRL_C","EOF"):
                            state.update(done=True,result={"ok":False,"cancelled":True,"release_pending":True})
                        continue
                    if key in ("ESC", "CTRL_C"):
                        _cancel_active_launch(close_modal=False)
                    elif key == "EOF":
                        _cancel_active_launch(close_modal=True)
                    continue
                if mode == "error":
                    if key == "EOF":
                        state.update(done=True,result={"ok":False,"error":state["error_msg"]})
                    elif key in ("ENTER", "ESC", "q", "Q", "CTRL_C", " "):
                        state["mode"] = state.get("prev_mode", "gpu_select")
                        state["dirty"] = True
                    continue
                if mode == "reset":
                    _handle_reset_key(key)
                    continue
                if mode == "account":
                    _handle_account_key(key)
                    continue
                if mode == "oauth":
                    if key in ("ESC", "CTRL_C"):
                        state["mode"] = state.get("prev_mode", "gpu_select")
                        state["dirty"] = True
                    elif key in ("o", "O") and not state["oauth_code"]:
                        if state["oauth_url"]:
                            open_user_browser(state["oauth_url"])
                            state["oauth_msg"] = f"Opened browser — approve {_active_colab_email()} & paste code here."
                            state["dirty"] = True
                    elif key == "ENTER":
                        _submit_oauth_code()
                    elif key == "BACKSPACE":
                        state["oauth_code"] = state["oauth_code"][:-1]
                        state["dirty"] = True
                    elif key == "CTRL_U":
                        state["oauth_code"] = ""
                        state["dirty"] = True
                    elif len(key) == 1 and key.isprintable():
                        state["oauth_code"] += key
                        state["dirty"] = True
                    continue

                ctrl_rows = _control_rows()
                if state["focus"] >= len(ctrl_rows):
                    state["focus"] = len(ctrl_rows) - 1
                fkey = ctrl_rows[state["focus"]][0]
                if mode in ("gpu_select","gpu_config") and not state.get("winner_esc_confirm"):
                    ids = [row[0] for row in ctrl_rows]
                    if mode=="gpu_select" and not state.get("slot_picker"):
                        if key in ("v","V") or (state.get("pool_detail") and key=="ESC"):
                            state.update(pool_detail=not state.get("pool_detail"),dirty=True)
                            if state["pool_detail"]: _refresh_pool(force=True)
                            continue
                        if key in ("p","P"):
                            _refresh_pool(force=True)
                        if key in ("0","1","2","3","4","5","6","7","8"):
                            target_key = "local" if key == "0" else f"slot:{key}"
                            if target_key in ids:
                                state.update(focus=ids.index(target_key),dirty=True)
                            continue
                    if key.startswith("focus:"):
                        dest = key[6:]
                        if dest in ids:
                            if dest.startswith("hw:"):
                                _select_target(dest[3:])
                            _focus_row(dest)
                            state.update(dirty=True,toast="")
                        continue
                    if key.startswith(("model:","windows:")) or key in ("more","fewer"):
                        params = state["params"]
                        if key.startswith("model:"):
                            compat_m = compatible_families_for_target(params["target"]) or (PRIVATE_MODEL_DISABLED,)
                            try:
                                m_idx = int(key.split(":", 1)[1])
                            except ValueError:
                                m_idx = 0
                            family = compat_m[m_idx] if 0 <= m_idx < len(compat_m) else compat_m[0]
                            if family!=normalize_model_family(params.get("model_family")):
                                _select_model_family(family,keep_focus_on_step=True)
                            _focus_row("step:model")
                        else:
                            if key == "windows:TE Orch":
                                _select_te_orch(keep_focus_on_step=True)
                            elif key.startswith("windows:"):
                                state["te_orch"] = False
                                count = int(key.split(":")[1])
                                if count!=params["instance_slots"]:
                                    _select_instance_slots(count,keep_focus_on_step=True)
                            else:
                                _cycle_instance_slots(1 if key=="more" else -1,keep_focus_on_step=True)
                            _focus_row("step:instance_slots")
                        state["dirty"]=True
                        continue
                    if key.startswith("preset:"):
                        if key in ids:
                            _apply_preset(key[7:])
                            _focus_row(key)
                        continue
                    if key in design.EDIT_KEYS and mode == "gpu_config":
                        key = "choose:" + design.EDIT_KEYS[key]
                    if key.startswith("choose:") or key in ("v","V"):
                        field = key[7:] if key.startswith("choose:") else fkey
                        if field == "step:instance_slots":
                            field = "ctrl:instance_slots"
                        if (field in ids or field == "ctrl:instance_slots") and field.startswith("ctrl:"):
                            preview = fkey.startswith("preset:") and state["params"].get("preset_id")!=fkey[7:]
                            base = _preset_values(resolve_preset(fkey[7:])) if preview else state["params"]
                            _open_values(design,state,field,base,lambda k:_control_display(k,base))
                            if preview:
                                state["chooser"]["from_preset"] = fkey[7:]
                                state["chooser"]["return_focus"] = state["focus"]
                            _focus_row("step:instance_slots" if field=="ctrl:instance_slots" else field)
                        continue
                    if key in design.PAGING or key.startswith("WHEEL") or key in ("TAB","SHIFT_TAB"):
                        pos = state["focus"]
                        if key in ("TAB","SHIFT_TAB"):
                            groups = ("attach:","hw:","btn:") if mode=="gpu_select" else ("step:model","step:instance_slots","ctrl:per_instance_ctx","preset:","ctrl:quant","toggle:","btn:")
                            starts = [next(i for i,v in enumerate(ids) if v.startswith(g)) for g in groups if any(v.startswith(g) for v in ids)]
                            step = 1 if key=="TAB" else -1
                            group = max((i for i,start in enumerate(starts) if start<=pos), default=0)
                            nxt = starts[(group+step)%len(starts)] if starts else (pos+step)%len(ids)
                            if ids[nxt].startswith("preset:"):
                                chosen = "preset:"+str(state["params"].get("preset_id"))
                                if chosen in ids:
                                    nxt = ids.index(chosen)
                            if fkey.startswith("preset:") and key=="TAB" and state["params"].get("preset_id")!=fkey[7:]:
                                _apply_preset(fkey[7:])
                        else:
                            nxt = design.move(pos,len(ids),key,state.get("_page",5))
                        if ids[nxt].startswith("hw:") and nxt!=pos:
                            _select_target(ids[nxt][3:])
                        state.update(focus=nxt,dirty=True,toast="")
                        continue
                    if key in ("UP","DOWN","k","j"):
                        state["toast"]=""

                # ---------------------------------------------------------------
                # STEP 1 KEY HANDLING: SELECT / REQUEST GPU
                # ---------------------------------------------------------------
                if mode == "gpu_select":
                    if state.get("slot_picker") and key in ("ESC","q","Q"):
                        state.update(focus=state.pop("slot_picker"),dirty=True)
                        continue
                    if not state.get("slot_picker"):
                        if key in ("s","S") and fkey.startswith("hpcc:"):
                            hs = _find_hpcc_slot(int(fkey.split(":", 1)[1]))
                            if hs and hs.get("active") and hs.get("managedId"):
                                _ask_hpcc(hs["slot"], step="stop")
                            else:
                                state.update(toast=f"{hs.get('label') if hs else 'HPCC'} is not running.", toast_until=time.monotonic()+3, dirty=True)
                            continue
                        if key in ("ENTER"," ","a","A","m","M"):
                            if fkey.startswith("app:"):
                                if key=="ENTER":
                                    state.update(result={"ok":True,"open_app":fkey[4:]},done=True)
                                continue
                            if fkey == "rent" or fkey.startswith("rent_empty:"):
                                key = "b"
                            elif fkey.startswith("local_empty:"):
                                state.update(toast="Add custom GPUs in ~/.config/tegpu/hpcc.json or use Local 1–3.", toast_until=time.monotonic()+4, dirty=True)
                                continue
                            elif fkey.startswith("hpcc:"):
                                h_num = int(fkey.split(":", 1)[1])
                                hs = _find_hpcc_slot(h_num)
                                if not hs:
                                    state.update(toast=f"HPCC {h_num} is unavailable", toast_until=time.monotonic()+3, dirty=True)
                                    continue
                                if key in ("a","A"):
                                    if hs.get("teOrch") and int(hs.get("boundCount") or 0) >= 1:
                                        state.update(toast="TE Orch uses 1 attached window (full — agents run inside it)", toast_until=time.monotonic()+4, dirty=True)
                                    elif hs.get("ready") and int(hs.get("freeInstanceSlots") or 0) > 0:
                                        state.update(result={"ok": True, "instance": {
                                            "target": "hpcc", "hpcc_slot": h_num, "label": hs.get("label") or f"HPCC {h_num}",
                                            "managed_id": hs.get("managedId"), "gpu": hs.get("gpu") or "HPCC GPU",
                                            "model": hs.get("model") or "", "launch_new": False,
                                        }}, done=True)
                                    elif hs.get("ready"):
                                        state.update(toast=f"{hs.get('label') or 'HPCC'} has no free attachment windows", toast_until=time.monotonic()+3, dirty=True)
                                    elif hs.get("external") or hs.get("active"):
                                        _ask_hpcc(h_num)
                                    else:
                                        _enter_hpcc_config(h_num, hs)
                                elif hs.get("ready") or hs.get("external") or hs.get("active"):
                                    _ask_hpcc(h_num)
                                else:
                                    _enter_hpcc_config(h_num, hs)
                                continue
                            elif fkey.startswith("rental:"):
                                rid = fkey.split(":", 1)[1]
                                rn = next((r for r in _non_hpcc_rentals() if r.get("id") == rid), None)
                                if not rn:
                                    state.update(toast="Rental is no longer active", toast_until=time.monotonic()+3, dirty=True)
                                    continue
                                if rn.get("teOrch") and int(rn.get("used") or 0) >= 1:
                                    state.update(toast="TE Orch uses 1 attached window (full — agents run inside it)", toast_until=time.monotonic()+4, dirty=True)
                                elif rn.get("live"):
                                    state.update(result={"ok": True, "instance": {
                                        "target": "managed", "managed_id": rn["id"],
                                        "label": f"{rn.get('vendor') or 'Rental'} · {rn.get('gpu') or 'GPU'}",
                                        "gpu": rn.get("gpu") or "GPU", "model": rn.get("model") or "",
                                    }}, done=True)
                                else:
                                    state.update(toast="Rental is still starting…", toast_until=time.monotonic()+3, dirty=True)
                                continue
                            else:
                                n = 0 if fkey == "local" else int(fkey.split(":", 1)[1])
                                x = _slot_row(n)
                                if n == 0:
                                    if key in ("a","A"):
                                        if x.get("te_orch") and int(x.get("bound_window_count") or 0) >= 1:
                                            state.update(toast="TE Orch uses 1 attached window (full — agents run inside it)", toast_until=time.monotonic()+4, dirty=True)
                                        else:
                                            _start_attach(0,share_desktop=True)
                                    else:
                                        state["race_selected"].clear()
                                        _select_target("desktop")
                                        _ask_desktop()
                                    continue
                                if harness_cli and n not in state.get("pool_rows",{}) and not state.get("pool_failed") and (not n or x.get("active")):
                                    _refresh_pool(force=True)
                                    state.update(toast="Checking TEHarness attachments…",toast_until=time.monotonic()+3,dirty=True)
                                    continue
                                if key in ("a","A"):
                                    if x.get("te_orch") and int(x.get("bound_window_count") or 0) >= 1:
                                        state.update(toast="TE Orch uses 1 attached window (full — agents run inside it)", toast_until=time.monotonic()+4, dirty=True)
                                    elif x.get("healthy") and int(x.get("free_instance_slots") or 0)>0:
                                        _start_attach(n)
                                    else:
                                        state.update(toast="Colab has no free attachment slots" if x.get("healthy") else "Choose a running Colab GPU to attach",toast_until=time.monotonic()+3,dirty=True)
                                    continue
                                warning = _setup_warning(n,x)
                                if not warning and state.get("pool_failed") and (not n or x.get("active")):
                                    warning = "Attachment status unavailable. Changing presets could interrupt running work."
                                if warning and confirmed_slot != n:
                                    state.update(setup_warning=(n,warning),dirty=True)
                                    continue
                                state["race_selected"].clear()
                                if n and not x.get("active"):
                                    state.update(slot_picker=n,dirty=True)
                                    _select_target("t4")
                                    state["params"]["colab_slot"]=str(n)
                                    _focus_row("hw:t4",for_mode="gpu_select")
                                else:
                                    tid = x.get("target") if n else "desktop"
                                    if tid in TARGET_BY_ID:
                                        _select_target(tid)
                                        if n: state["params"]["colab_slot"]=str(n)
                                        _activate_selected_gpu()
                                continue
                        if key in ("LEFT","RIGHT","[","]","-","+","f","F","n","N"): continue
                    if key in ("p","P"):
                        _request_routes()
                        _request_prices()
                        continue
                    if key in ("b", "B") and state.get("nebius_picker"):
                        state.update(result={"ok":True,"open_provider":"rentals"},done=True)
                        continue
                    if key in ("ESC", "q", "Q", "CTRL_C", "EOF"):
                        state["result"] = {"ok": False, "cancelled": True}
                        state["done"] = True
                    elif key in ("UP", "k", "SHIFT_TAB"):
                        state["focus"] = (state["focus"] - 1) % len(ctrl_rows)
                        nf = ctrl_rows[state["focus"]][0]
                        if nf.startswith("hw:"):
                            _select_target(nf.split(":", 1)[1])
                        state["dirty"] = True
                    elif key in ("DOWN", "j", "TAB"):
                        state["focus"] = (state["focus"] + 1) % len(ctrl_rows)
                        nf = ctrl_rows[state["focus"]][0]
                        if nf.startswith("hw:"):
                            _select_target(nf.split(":", 1)[1])
                        state["dirty"] = True
                    elif key in ("LEFT", "[", "-"):
                        tids = [t["id"] for t in TARGETS]
                        nxt = tids[(tids.index(state["params"]["target"]) - 1) % len(tids)]
                        _select_target(nxt)
                        _focus_row(f"hw:{nxt}", for_mode="gpu_select")
                    elif key in ("RIGHT", "]", "+"):
                        tids = [t["id"] for t in TARGETS]
                        nxt = tids[(tids.index(state["params"]["target"]) + 1) % len(tids)]
                        _select_target(nxt)
                        _focus_row(f"hw:{nxt}", for_mode="gpu_select")
                    elif key in ("1", "2", "3", "4", "5", "6", "7"):
                        idx = int(key) - 1
                        if idx < len(TARGETS):
                            _select_target(TARGETS[idx]["id"])
                            _focus_row(f"hw:{TARGETS[idx]['id']}", for_mode="gpu_select")
                    elif key == " ":
                        if fkey.startswith("attach:"):
                            _start_attach(int(fkey.split(":", 1)[1]))
                        elif fkey.startswith("hw:"):
                            tid = fkey.split(":", 1)[1]
                            if tid == "desktop":
                                state["race_selected"].clear()
                                _select_target("desktop")
                            else:
                                _toggle_race_card(tid)
                        elif fkey == "btn:select_gpu":
                            _activate_selected_gpu()
                    elif key in ("f", "F"):
                        _toggle_big3_race()
                    elif key in ("m", "M"):
                        req_tid = state["params"]["target"]
                        state["race_selected"].clear()
                        _activate_selected_gpu()
                    elif key in ("c", "C"):
                        _open_colab_account_picker()
                    elif key in ("r", "R"):
                        _open_reset()
                    elif key in ("a", "A"):
                        att_list = _attachable_live_slots()
                        desk = (state.get("status") or {}).get("desktop") or {}
                        can_join = desk.get("healthy") and int(desk.get("free_instance_slots") or 0) > 0
                        if fkey.startswith("attach:"):
                            _start_attach(int(fkey.split(":")[1]))
                        elif state["params"]["target"] == "desktop":
                            _start_attach(0)
                        elif any(e["target"]==state["params"]["target"] for e in att_list):
                            _start_attach(int(next(e["slot"] for e in att_list if e["target"]==state["params"]["target"])))
                        else:
                            state["toast"] = "No open window on this GPU. Pick a live row or press Enter for setup."
                            state["toast_until"] = time.monotonic() + 3.0
                            state["dirty"] = True
                    elif key in ("s", "S"):
                        _open_reset("s")
                    elif key in ("x", "X"):
                        _open_reset("x")
                    elif key in ("n", "N") and os.environ.get("TE_IM_FOR_TEHARNESS") != "1":
                        _spawn_new_gpu_window(from_step2=False)
                    elif key == "ENTER":
                        if fkey.startswith("attach:"):
                            _start_attach(int(fkey.split(":", 1)[1]))
                        else:
                            if fkey.startswith("hw:"):
                                _select_target(fkey.split(":", 1)[1])
                            _activate_selected_gpu()
                    continue

                # ---------------------------------------------------------------
                # STEP 2 KEY HANDLING: CONFIGURE SELECTED GPU (MODEL · INST · PRESETS · TUNING)
                # ---------------------------------------------------------------
                if state["winner_esc_confirm"]:
                    p_now = state["params"]
                    cur_mf_c = normalize_model_family(p_now.get("model_family"))
                    cur_inst_c = max(1, int(p_now.get("instance_slots") or 1))
                    w_def_c = (
                        default_preset_id_for(p_now["target"], cur_mf_c, instance_slots=cur_inst_c)
                        or default_preset_id_for(p_now["target"], cur_mf_c)
                        or TARGET_BY_ID[p_now["target"]]["default_preset"]
                    )
                    if key in ("b", "B"):
                        state["winner_esc_confirm"] = False
                        _stop_winner_vm_and_back()
                    elif key in ("s", "S"):
                        state["winner_esc_confirm"] = False
                        _stop_winner_vm_and_close()
                    elif key in ("k", "K"):
                        state["winner_esc_confirm"] = False
                        _start_winner_bootstrap(w_def_c)
                    elif key in ("ESC", "CTRL_C"):
                        state["winner_esc_confirm"] = False
                        state["dirty"] = True
                    elif key == "EOF":
                        state["winner_esc_confirm"] = False
                        _stop_winner_vm_and_close()
                    continue

                if key == "EOF":
                    if state.get("newly_allocated_winner") and state.get("race_winner"):
                        _stop_winner_vm_and_close()
                    else:
                        state["result"] = {"ok": False, "cancelled": True}
                        state["done"] = True
                elif key in ("ESC", "BACKSPACE"):
                    if state.get("newly_allocated_winner") and state.get("race_winner"):
                        state["winner_esc_confirm"] = True
                        state["dirty"] = True
                    elif state.get("preconfig_editing") and (state.get("race_setup") or {}).get("at"):
                        rs = state["race_setup"]
                        _open_race_setup(rs["order"], rs["at"] - 1, dict(rs["chosen"], **{state["params"]["target"]: dict(state["params"])}))
                    else:
                        state["hpcc_setup"] = None
                        state["te_orch"] = False
                        state["race_setup"] = None
                        state["preconfig_editing"] = False
                        state["race_winner"] = None
                        state["reuse_live_slot"] = None
                        state["mode"] = "gpu_select"
                        state["prev_mode"] = "gpu_select"
                        _focus_row(f"hw:{state['params']['target']}", for_mode="gpu_select")
                        state["dirty"] = True
                elif key in ("q", "Q", "CTRL_C"):
                    if state.get("newly_allocated_winner") and state.get("race_winner"):
                        state["winner_esc_confirm"] = True
                        state["dirty"] = True
                    else:
                        state["result"] = {"ok": False, "cancelled": True}
                        state["done"] = True
                elif key in ("UP", "k", "SHIFT_TAB"):
                    state["focus"] = (state["focus"] - 1) % len(ctrl_rows)
                    state["dirty"] = True
                elif key in ("DOWN", "j", "TAB"):
                    state["focus"] = (state["focus"] + 1) % len(ctrl_rows)
                    state["dirty"] = True
                elif key in ("m", "M"):
                    cur_mf_now = normalize_model_family(state["params"].get("model_family"))
                    compat_m = compatible_families_for_target(state["params"]["target"]) or (PRIVATE_MODEL_DISABLED,)
                    idx_m = compat_m.index(cur_mf_now) if cur_mf_now in compat_m else 0
                    nxt_mf = compat_m[(idx_m + 1) % len(compat_m)]
                    _select_model_family(nxt_mf, keep_focus_on_step=(fkey == "step:model"))
                elif key in ("i", "I"):
                    _cycle_instance_slots(+1, keep_focus_on_step=(fkey == "step:instance_slots"))
                elif key in ("e", "E"):
                    _, cur_rows = design.size()
                    if not _is_finetune_expanded(cur_rows):
                        state["finetune_expanded"] = True
                    _focus_row("ctrl:per_instance_ctx")
                    state["toast"] = "Customize — use ←→ / F2–F6 / V."
                    state["toast_until"] = time.monotonic() + 2.5
                    state["dirty"] = True
                elif key in ("t", "T"):
                    _, cur_rows = design.size()
                    state["finetune_expanded"] = not _is_finetune_expanded(cur_rows)
                    _focus_row("ctrl:quant" if state["finetune_expanded"] else "toggle:finetune")
                    state["toast"] = "Fine-tune expanded." if state["finetune_expanded"] else "Fine-tune folded."
                    state["toast_until"] = time.monotonic() + 2.0
                    state["dirty"] = True
                elif key in ("LEFT", "[", "-"):
                    if fkey == "step:model":
                        cur_mf_now = normalize_model_family(state["params"].get("model_family"))
                        compat_m = compatible_families_for_target(state["params"]["target"]) or (PRIVATE_MODEL_DISABLED,)
                        idx_m = compat_m.index(cur_mf_now) if cur_mf_now in compat_m else 0
                        nxt_mf = compat_m[(idx_m - 1) % len(compat_m)]
                        _select_model_family(nxt_mf, keep_focus_on_step=True)
                    elif fkey == "step:instance_slots":
                        _cycle_instance_slots(-1, keep_focus_on_step=True)
                    elif fkey.startswith("preset:"):
                        _cycle_card_preset(-1)
                    elif fkey.startswith("ctrl:"):
                        _adjust_control(fkey, -1)
                elif key == " ":
                    if fkey == "step:model":
                        cur_mf_now = normalize_model_family(state["params"].get("model_family"))
                        compat_m = compatible_families_for_target(state["params"]["target"]) or (PRIVATE_MODEL_DISABLED,)
                        idx_m = compat_m.index(cur_mf_now) if cur_mf_now in compat_m else 0
                        nxt_mf = compat_m[(idx_m + 1) % len(compat_m)]
                        _select_model_family(nxt_mf, keep_focus_on_step=True)
                    elif fkey == "step:instance_slots":
                        _cycle_instance_slots(+1, keep_focus_on_step=True)
                    elif fkey == "toggle:finetune":
                        state["finetune_expanded"] = True
                        _focus_row("ctrl:quant")
                        state["dirty"] = True
                    elif fkey.startswith("preset:"):
                        pid = fkey.split(":", 1)[1]
                        _apply_preset(pid)
                    elif fkey in design.LIMIT_KEYS.values():
                        _open_values(design,state,fkey,state["params"],_control_display)
                    elif fkey.startswith("ctrl:"):
                        _adjust_control(fkey, +1)
                    elif fkey == "btn:launch":
                        _dispatch_configured_launch()
                elif key in ("RIGHT", "]", "+"):
                    if fkey == "step:model":
                        cur_mf_now = normalize_model_family(state["params"].get("model_family"))
                        compat_m = compatible_families_for_target(state["params"]["target"]) or (PRIVATE_MODEL_DISABLED,)
                        idx_m = compat_m.index(cur_mf_now) if cur_mf_now in compat_m else 0
                        nxt_mf = compat_m[(idx_m + 1) % len(compat_m)]
                        _select_model_family(nxt_mf, keep_focus_on_step=True)
                    elif fkey == "step:instance_slots":
                        _cycle_instance_slots(+1, keep_focus_on_step=True)
                    elif fkey.startswith("preset:"):
                        pid = fkey.split(":", 1)[1]
                        if pid != state["params"].get("preset_id"):
                            _apply_preset(pid)
                        else:
                            _cycle_card_preset(+1)
                    elif fkey.startswith("ctrl:"):
                        _adjust_control(fkey, +1)
                elif len(key) == 1 and key.isdigit() and "1" <= key <= "9":
                    p_now = state["params"]
                    c_list = presets_for(
                        p_now["target"],
                        normalize_model_family(p_now.get("model_family")),
                        instance_slots=max(1, int(p_now.get("instance_slots") or 1)),
                    )
                    idx_p = int(key) - 1
                    if idx_p < len(c_list):
                        picked_id = c_list[idx_p]["id"]
                        _apply_preset(picked_id)
                        _focus_row(f"preset:{picked_id}", for_mode="gpu_config")
                elif key in ("p", "P"):
                    _cycle_card_preset(+1)
                elif key in ("u", "U"):
                    _reset_fitted_start()
                elif key in ("c", "C"):
                    _open_colab_account_picker()
                elif key in ("r", "R"):
                    _open_reset()
                elif key in ("s", "S"):
                    _open_reset("s")
                elif key in ("x", "X"):
                    _open_reset("x")
                elif key in ("n", "N") and os.environ.get("TE_IM_FOR_TEHARNESS") != "1":
                    if fkey.startswith("preset:") and state["params"].get("preset_id")!=fkey[7:]:
                        _apply_preset(fkey[7:])
                    _spawn_new_gpu_window(from_step2=True)
                elif key in ("w", "W") and os.environ.get("TE_IM_FOR_TEHARNESS") != "1":
                    state["warm_only"] = True
                    if fkey.startswith("preset:") and fkey[7:] != state["params"].get("preset_id"):
                        _apply_preset(fkey[7:])
                    _dispatch_configured_launch()
                elif key in ("l", "L"):
                    state["warm_only"] = False
                    if fkey.startswith("preset:") and fkey[7:] != state["params"].get("preset_id"):
                        _apply_preset(fkey[7:])
                    _dispatch_configured_launch()
                elif key == "ENTER":
                    state["warm_only"] = False
                    if fkey == "toggle:finetune":
                        state["finetune_expanded"] = True
                        _focus_row("ctrl:quant")
                        state["dirty"] = True
                    elif fkey.startswith("preset:"):
                        pid = fkey.split(":", 1)[1]
                        if pid != state["params"].get("preset_id"):
                            _apply_preset(pid)
                        _dispatch_configured_launch()
                    else:
                        _dispatch_configured_launch()
    finally:
        # Ensure no orphaned SSH, Desktop 503 retry loop, or unbootstrapped Step-1 Colab VM remains on SIGTERM/EOF
        with lock:
            state["done"] = True
            cev = state.get("cancel_event")
            if cev is not None:
                cev.set()
            exit_proc = state.get("active_proc")
            state["active_proc"] = None
        if exit_proc is not None:
            _cancel_launcher_proc(exit_proc)
        for job in reservation_workers:
            if job.is_alive():
                job.join()
        pending = state.get("release_worker")
        if pending is not None and pending.is_alive():
            pending.join()
        if (state.get("result") or {}).get("release_pending"):
            if state.get("mode")=="error":
                state["result"]={"ok":False,"error":state["error_msg"]}
            else:
                state["result"]={"ok":False,"cancelled":True}
        if (
            state.get("newly_allocated_winner")
            and isinstance(state.get("race_winner"), dict)
            and not (state.get("result") or {}).get("ok")
        ):
            try:
                release = _release_winner_vm_cleanup(int(state["race_winner"].get("slot") or 1), str(state["race_winner"].get("allocation_id") or ""))
                if not stop_confirmed(release):
                    state["result"]={"ok":False,"error":release["error"]}
            except Exception:
                state["result"]={"ok":False,"error":"Colab release unconfirmed. Retry Stop."}
            state["newly_allocated_winner"] = False
        signal.signal(signal.SIGWINCH, old_sigwinch)
        signal.signal(signal.SIGTERM, old_sigterm)
        signal.signal(signal.SIGHUP, old_sighup)
        try:
            sys.stdout.write(design.MOUSE_OFF + "\x1b[?25h\x1b[?1049l" + _RST)
            sys.stdout.flush()
        except Exception:
            pass
        try:
            termios.tcsetattr(fd, termios.TCSADRAIN, old_termios)
        except Exception:
            pass

    if state.get("warm_only") and isinstance(state.get("result"), dict):
        state["result"]["warm_only"] = True
    return state["result"]


def _cycle_overlay_theme(design, home, state):
    if getattr(design, "host_theme", lambda: "")():
        # Shown inside TEHarness, this screen takes TEHarness's theme; its own saved choice is left alone.
        state["toast"] = "Theme follows TEHarness. Change it there with /theme."
        state.update(toast_until=time.monotonic()+3, dirty=True)
        return
    modes = design.MODES
    nxt = modes[(modes.index(design.preference(home)) + 1) % len(modes)]
    try:
        design.save(home, nxt)
        state["toast"] = "Theme changed to " + nxt
    except OSError:
        state["toast"] = "Could not save this theme."
    state.update(toast_until=time.monotonic()+2, dirty=True)


def run_model_presets_modal(
    state_home: Path,
    *,
    session_id: str | None = None,
    auto_close_ms: int = 0,
    target_override: str | None = None,
    slot_override: int | None = None,
    origin_override: str | None = None,
    model_family_override: str | None = None,
    instance_slots_override: int | None = None,
) -> dict:
    """Compact TESolo truecolor TUI modal for `/model` showing ONLY the currently running
    GPU card's presets with 1-key Base Model `[m]` & Instance Slots `[i]` hot-swap + shrink guard."""
    if not (sys.stdin.isatty() and sys.stdout.isatty()):
        return {"ok": False, "error": "/model preset picker requires an interactive terminal (use `/model <preset-id>`)."}

    design = _tesolo_design()
    ctx_info = detect_active_card_and_origin(
        state_home,
        session_id=session_id,
        target_override=target_override,
        slot_override=slot_override,
        origin_override=origin_override,
        model_family_override=model_family_override,
    )
    active_target = ctx_info["target"]
    active_slot = int(ctx_info["slot"])
    active_origin = ctx_info["origin"]
    active_mf = ctx_info["model_family"]
    active_inst = max(1, int(ctx_info.get("instance_slots") or 1))
    live_bound = max(0, int(ctx_info.get("bound_window_count") or 0))
    active_pid = ctx_info["active_preset_id"]
    t_cur = TARGET_BY_ID[active_target]

    def _clamp_m_inst(mf_k: str, want: int) -> int:
        if mf_k == active_mf and want == active_inst:
            return want
        opts = valid_instance_slots(active_target, mf_k)
        if want in opts:
            return want
        le = [x for x in opts if x <= want]
        return le[-1] if le else opts[0]

    # Start on the actual shared configuration. A preset id alone loses custom settings.
    active_params = _current_model_settings(ctx_info)
    active_idle = active_params["idle_timeout"]
    live_cp = resolve_preset(active_pid)
    custom_card = None
    if live_cp and active_params["custom_modified"]:
        custom_card = dict(live_cp,**active_params)
        custom_card.update(id="@current",label="Current settings",preset_id=None)

    def _cards(family,count):
        items = presets_for(active_target,family,instance_slots=count)
        if custom_card and (family,count) == (active_mf,active_inst):
            return [custom_card, *items]
        return items or presets_for(active_target,family)

    def _edit_values(card):
        values = preset_params_dict(card, idle_timeout=active_idle,
                                    colab_slot=("auto" if active_slot==0 else str(active_slot)))
        if card is custom_card:
            values["preset_id"] = None
        return values

    init_view_mf = normalize_model_family(model_family_override) if model_family_override else active_mf
    init_view_inst = _clamp_m_inst(init_view_mf, int(instance_slots_override or active_inst))
    init_list = _cards(init_view_mf,init_view_inst)
    marker = "@current" if custom_card else active_pid
    init_idx = next((i for i, cp in enumerate(init_list) if cp["id"] == marker), 0)
    # No presets (owner, 2026-12-20): /model opens straight on the settings of what is running.
    init_base = init_list[init_idx] if init_list else None
    lock = threading.Lock()
    state: dict = {
        "view_mf": init_view_mf,
        "view_inst": init_view_inst,
        "idx": init_idx,
        "mode": "edit" if init_base is not None else "main",  # edit | confirm_shrink | busy | error
        "pending_cp": None,
        "pending_custom_params": None,
        "edit_base_cp": init_base,
        "edit_params": _edit_values(init_base) if init_base is not None else None,
        "current_cp": init_base,
        "edit_idx": 0,
        "toast": "",
        "toast_until": 0.0,
        "busy_msg": "",
        "busy_pct": 0,
        "busy_started": 0.0,
        "error_msg": "",
        "active_proc": None,
        "cancel_event": None,
        "dirty": True,
        "done": False,
        "result": {"ok": False, "cancelled": True},
    }

    def _refit_edit(mf_new: str | None = None, inst_new: int | None = None) -> None:
        """Model, window count or U: start from the fitted settings for that choice."""
        if mf_new is not None:
            state["view_mf"] = mf_new
        state["view_inst"] = _clamp_m_inst(state["view_mf"], int(inst_new if inst_new is not None else state["view_inst"]))
        items = _current_list()
        if not items:
            return
        want = default_preset_id_for(active_target, state["view_mf"], instance_slots=state["view_inst"])
        state["idx"] = next((i for i, cp in enumerate(items) if cp["id"] == want), 0)
        base = items[state["idx"]]
        state["edit_base_cp"] = base
        state["edit_params"] = _edit_values(base)
        state["dirty"] = True

    def _current_list() -> list[dict]:
        vmf = state["view_mf"]
        vinst = _clamp_m_inst(vmf, int(state["view_inst"]))
        state["view_inst"] = vinst
        return _cards(vmf,vinst)

    def _edit_controls(mf_k: str) -> list[tuple[str, str]]:
        p = state.get("edit_params") or {}
        packed = _independent(p)
        return [
            *((key,design.CONTROLS[key[5:]]) for key in design.EDIT_KEYS.values()),
            ("ctrl:quant", "Quantization"),
            *_engine_rows(p),
            *([] if packed or mf_k == PRIVATE_MODEL_DISABLED else [("ctrl:engram", MODEL_FAMILIES[mf_k]["ple_label"])]),
            ("ctrl:ctx", "KV Cache Pool (-c)"),
            *([] if packed else [("ctrl:kv_type", "KV Precision")]),
            ("ctrl:subagents", "Subagents / Inst"),
            ("ctrl:depth", "Collective Depth"),
            ("ctrl:spawn_depth", "Max Spawn Depth"),
            ("ctrl:parent_comp", "Parent Compress"),
            ("ctrl:child_comp", "Subagent Compress"),
        ]

    def _edit_adjust(key: str, delta: int) -> None:
        _change_tuning(state,state["edit_params"],key,delta)

    def _edit_display(key: str) -> str:
        ep = state.get("edit_params") or {}
        if key[5:] in _ENGINE_KEYS:
            return _engine_display(ep,key)
        if key in design.EDIT_KEYS.values() or key=="ctrl:ctx":
            return _size_label(design,key[5:],ep[key[5:]]) if key!="ctrl:ctx" else design.tokens(ep["ctx"])
        mf = normalize_model_family(ep.get("model_family"))
        is_fn = mf == FLASH_NEXT_MODEL_FAMILY
        if key == "ctrl:quant":
            q_tbl = quants_for_family(mf)
            s = q_tbl.get(ep["quant"], next(iter(q_tbl.values())))["short"]
            return f"{s} [locked]" if (not is_fn and t_cur["lock_quant"]) else s
        if key == "ctrl:engram":
            if is_fn:
                pq = normalize_ple_quant(ep.get("ple_quant"), mf)
                pq_lbl = FLASH_NEXT_PLE_QUANTS[pq]["short"]
                if ep.get("mmap_ple") or (ep.get("mmap_ple") is None and active_target in ("desktop", "t4", "l4")):
                    return pq_lbl.replace("CPU)", "mmap)")
                return pq_lbl
            s = "GPU VRAM" if ep["engram"] == "gpu" else "CPU RAM"
            return f"{s} [locked]" if t_cur["lock_engram"] else s
        if key == "ctrl:kv_type":
            return dict(kv_options_for_family(mf, ep.get("inference_engine", "gguf"))).get(ep["kv_type"], str(ep["kv_type"]))
        if key == "ctrl:subagents":
            return "0 (Solo)" if int(ep["subagents"]) == 0 else f"{ep['subagents']} concurrent"
        if key == "ctrl:depth":
            return "auto (/reasoning)" if ep["depth"] == "auto" else f"Depth {ep['depth']}"
        if key == "ctrl:spawn_depth":
            return "0 (Solo)" if int(ep["spawn_depth"]) == 0 or int(ep["subagents"]) == 0 else f"Depth {ep['spawn_depth']}"
        if key == "ctrl:parent_comp":
            return f"{ep['parent_comp']:,}"
        if key == "ctrl:child_comp":
            if int(ep["subagents"]) == 0 or int(ep["child_comp"]) == 0:
                return "Off (Solo)"
            return f"{ep['child_comp']:,}"
        return ""

    def _start_apply(cp: dict, *, force: bool = False, force_vram: bool = False, custom_params: dict | None = None) -> None:
        if cp is custom_card:
            custom_params = custom_params or _edit_values(cp)
            cp = live_cp
        cp_inst = max(1, int((custom_params or {}).get("instance_slots") or cp.get("instance_slots") or 1))
        if live_bound > cp_inst and (not custom_params or cp_inst < active_inst) and not force:
            with lock:
                state["pending_cp"] = cp
                state["pending_custom_params"] = dict(custom_params) if isinstance(custom_params, dict) else None
                state["mode"] = "confirm_shrink"
                state["dirty"] = True
            return
        ev = threading.Event()
        cp_mf = normalize_model_family((custom_params or {}).get("model_family") or cp.get("model_family"))
        with lock:
            state["mode"] = "busy"
            state["pending_cp"] = None
            state["pending_custom_params"] = None
            state["cancel_event"] = ev
            state["busy_pct"] = 8
            state["busy_started"] = time.monotonic()
            swap_s = " (base-model hot-swap)" if cp_mf != active_mf else ""
            cust_s = " [Custom Modified]" if (isinstance(custom_params, dict) and not match_preset_id(custom_params)) else ""
            state["busy_msg"] = f"Applying {MODEL_FAMILIES[cp_mf]['short']} · {cp['label']}{cust_s} in-place on live {t_cur['compact_title']}{swap_s}..."
            state["dirty"] = True

        def _prog(_stage: str, pct: int, msg: str, _info: dict | None = None) -> None:
            with lock:
                state["busy_pct"] = max(2, min(100, int(pct)))
                if msg:
                    state["busy_msg"] = msg
                state["dirty"] = True

        def _on_proc(proc) -> None:
            with lock:
                state["active_proc"] = proc

        def _worker() -> None:
            res = execute_in_place_preset_reload(
                state_home,
                cp["id"],
                session_id=session_id,
                custom_params=custom_params,
                on_progress=_prog,
                on_proc=_on_proc,
                cancel_event=ev,
                target_override=active_target,
                slot_override=active_slot,
                origin_override=active_origin,
                force=force,
                force_vram=force_vram,
                current_info=ctx_info,
            )
            with lock:
                state["active_proc"] = None
                state["cancel_event"] = None
                if res.get("cancelled") or res.get("code") == "CANCELLED":
                    state["mode"] = "main"
                elif res.get("ok"):
                    state["result"] = res
                    state["done"] = True
                else:
                    state["mode"] = "error"
                    state["error_msg"] = str(res.get("error") or "In-place reload failed")
                state["dirty"] = True

        threading.Thread(target=_worker, daemon=True).start()

    def render_frame(cols, rows) -> str:
        mode = design.preference(state_home)
        view = design.Menu(cols, rows, mode, "Model presets", "/model")
        view.nav = state
        if state.get("memory_review"):
            return design.Menu(cols, rows, mode, "Memory estimate", "/model").memory(state)
        if state.get("chooser"):
            return design.Menu(cols,rows,mode,"Tuning","Values").choices(state,_choice_estimate(state))
        if view.pending(state, "Reload model"):
            return view.finish()
        if state["mode"] == "confirm_shrink":
            limit = int((state.get("pending_custom_params") or {}).get("instance_slots")
                        or state["pending_cp"].get("instance_slots") or 1)
            return view.shrink(live_bound,limit,active_slot)
        cards = _current_list()
        if state["idx"] >= len(cards):
            state["idx"] = 0
        selected = cards[state["idx"]]
        mf = state["view_mf"]
        params = dict(selected, target=active_target, instance_slots=state["view_inst"], idle_timeout=active_idle)
        settings = []
        focus = "preset:" + selected["id"]
        if state["mode"] == "edit":
            ep = state["edit_params"]
            params.update(ep)
            e_mf = normalize_model_family(ep.get("model_family") or mf)
            e_est = evaluate_preset(ep)["estimate"]
            settings = [(key,_edit_display(key)) for key,_ in _edit_controls(e_mf)]
            state["edit_idx"] = min(state["edit_idx"], len(settings)-1)
            focus = settings[state["edit_idx"]][0]
            options = [(dict(selected,**ep),e_est)]
            estimate = e_est
        else:
            options = [(cp,evaluate_preset(cp)["estimate"]) for cp in cards]
            estimate = options[state["idx"]][1]
        route = "Desktop" if active_slot == 0 else f"Colab {active_slot}"
        editor = dict(route=route, bound=live_bound, active_windows=active_inst,
                      preset="Custom" if custom_card else active_pid or "Custom", swap=mf!=active_mf)
        display = dict(state,params=params,editor=editor,winner_esc_confirm=False)
        view = design.Manager(cols,rows,mode,display,focus)
        view.nav = state
        return _call_view_configure(view, options,marker,valid_instance_slots(active_target,mf),
                                    settings,estimate,mf==FLASH_NEXT_MODEL_FAMILY,
                                    target_compatible_with_family(active_target,FLASH_NEXT_MODEL_FAMILY),
                                    {"cost_wide":""},None,
                                    model_families=compatible_families_for_target(active_target))

    fd = sys.stdin.fileno()
    old_termios = termios.tcgetattr(fd)
    old_sigwinch = signal.getsignal(signal.SIGWINCH)
    old_sigterm = signal.getsignal(signal.SIGTERM)

    def _on_winch(_sig, _frame) -> None:
        state["dirty"] = True

    def _on_term(_sig, _frame) -> None:
        state["result"] = {"ok": False, "cancelled": True}
        state["done"] = True

    signal.signal(signal.SIGWINCH, _on_winch)
    signal.signal(signal.SIGTERM, _on_term)
    deadline = (time.monotonic() + auto_close_ms / 1000.0) if auto_close_ms > 0 else 0.0

    try:
        tty.setraw(fd)
        sys.stdout.write("\x1b[?1049h\x1b[?25l" + design.MOUSE_ON)
        sys.stdout.flush()
        while not state["done"]:
            if design.display_changed(state,state_home):
                state["dirty"] = True
            if state["dirty"]:
                _paint_menu(design, state, lock, render_frame)
            if deadline and time.monotonic() >= deadline:
                with lock:
                    cur_ps = _current_list()
                    state["result"] = {
                        "ok": True,
                        "smoke_test": True,
                        "action": "model-presets",
                        "target": active_target,
                        "slot": active_slot,
                        "origin": active_origin,
                        "model_family": active_mf,
                        "view_model_family": state["view_mf"],
                        "instance_slots": active_inst,
                        "view_instance_slots": state["view_inst"],
                        "bound_window_count": live_bound,
                        "valid_instance_slots": list(valid_instance_slots(active_target, state["view_mf"])),
                        "active_preset_id": active_pid,
                        "preset_ids": [cp["id"] for cp in cur_ps],
                    }
                    state["done"] = True
                break
            k = design.read_key(fd, 0.12)
            if k is None:
                with lock:
                    if state["mode"] == "busy":
                        state["dirty"] = True
                    elif state["toast"] and time.monotonic() >= state["toast_until"]:
                        state["toast"] = ""
                        state["dirty"] = True
                continue
            with lock:
                mode = state["mode"]
                k = design.pointer(k,state)
                if state.get("memory_review") and k != "EOF":
                    if not _memory_decision(state, k):
                        continue
                    k = "APPLY_REVIEWED"
                if not k or _value_key(design,state,k,_edit_adjust):
                    continue
                if mode in ("main","edit") and k in design.EDIT_KEYS:
                    if mode == "main":
                        base = _current_list()[state["idx"]]
                        state.update(mode="edit", edit_base_cp=base, edit_params=_edit_values(base))
                    field = design.EDIT_KEYS[k]
                    state["edit_idx"] = next(i for i,row in enumerate(_edit_controls(state["view_mf"])) if row[0]==field)
                    _open_values(design,state,field,state["edit_params"],_edit_display)
                    state["chooser"]["from_main"] = mode=="main"
                    continue
                if mode=="edit":
                    controls = _edit_controls(state["view_mf"])
                    if k.startswith("choose:") or k in ("v","V"):
                        if k.startswith("choose:"):
                            state["edit_idx"] = next(i for i,row in enumerate(controls) if row[0]==k[7:])
                        _open_values(design,state,controls[state["edit_idx"]][0],state["edit_params"],_edit_display)
                        continue
                    if k in design.MOVES:
                        state.update(edit_idx=design.move(state["edit_idx"],len(controls),k,(len(controls)+1)//2),dirty=True,toast="")
                        continue
                elif mode=="main":
                    if k.startswith("preset:"):
                        state.update(idx=next((i for i,cp in enumerate(_current_list()) if cp["id"]==k[7:]),state["idx"]),dirty=True)
                        continue
                    if k in design.MOVES:
                        state.update(idx=design.move(state["idx"],len(_current_list()),k,state.get("_page",4)),dirty=True,toast="")
                        continue
                    if k.startswith("model:"):
                        compat_m = compatible_families_for_target(active_target) or (PRIVATE_MODEL_DISABLED,)
                        try:
                            m_idx = int(k.split(":", 1)[1])
                        except ValueError:
                            m_idx = 0
                        target_mf = compat_m[m_idx] if 0 <= m_idx < len(compat_m) else compat_m[0]
                        if target_mf == state["view_mf"]:
                            continue
                        with lock:
                            state["view_mf"] = target_mf
                            state["view_inst"] = _clamp_m_inst(target_mf, int(state["view_inst"]))
                            nxt_ps = _current_list()
                            nxt_def = default_preset_id_for(active_target, target_mf, instance_slots=state["view_inst"])
                            state["idx"] = next((i for i, cp in enumerate(nxt_ps) if cp["id"] == nxt_def), 0)
                            state["dirty"] = True
                        continue
            if k in ("D","d") and mode in ("main","edit"):
                with lock:
                    _cycle_overlay_theme(design,state_home,state)
                continue
            if mode == "busy":
                if k in ("ESC", "CTRL_C"):
                    with lock:
                        ev = state.get("cancel_event")
                        proc = state.get("active_proc")
                    if ev is not None:
                        ev.set()
                    if proc is not None:
                        threading.Thread(target=_cancel_launcher_proc, args=(proc,), daemon=True).start()
                continue
            if mode == "confirm_shrink":
                if k in ("f", "F"):
                    with lock:
                        pend = state.get("pending_cp")
                        pend_cp = state.get("pending_custom_params")
                    if pend is not None:
                        _start_apply(pend, force=True, custom_params=pend_cp)
                elif k in ("ESC", "ENTER", "CTRL_C", "q", "Q"):
                    with lock:
                        state["mode"] = "main"
                        state["pending_cp"] = None
                        state["pending_custom_params"] = None
                        state["dirty"] = True
                continue
            if mode == "edit":
                with lock:
                    ep = state.get("edit_params") or {}
                    base_cp = state.get("edit_base_cp")
                    e_mf = normalize_model_family(ep.get("model_family") or state["view_mf"])
                    e_ctrls = _edit_controls(e_mf)
                if k in ("ESC", "CTRL_C", "q", "Q", "EOF"):
                    with lock:
                        state["result"] = {"ok": False, "cancelled": True}
                        state["done"] = True
                elif k in ("m", "M") or k.startswith("model:"):
                    with lock:
                        compat_m = compatible_families_for_target(active_target) or (PRIVATE_MODEL_DISABLED,)
                        if k.startswith("model:"):
                            try:
                                nxt_mf = compat_m[int(k.split(":", 1)[1])]
                            except (ValueError, IndexError):
                                continue
                        else:
                            idx_m = compat_m.index(state["view_mf"]) if state["view_mf"] in compat_m else 0
                            nxt_mf = compat_m[(idx_m + 1) % len(compat_m)]
                        if nxt_mf != state["view_mf"]:
                            _refit_edit(mf_new=nxt_mf)
                elif k in ("i", "I") or k.startswith("windows:"):
                    with lock:
                        v_opts = valid_instance_slots(active_target, state["view_mf"])
                        cur_i = state["view_inst"]
                        if k.startswith("windows:"):
                            nxt_i = int(k[8:])
                        else:
                            idx_i = v_opts.index(cur_i) if cur_i in v_opts else -1
                            nxt_i = v_opts[(idx_i + 1) % len(v_opts)]
                        if nxt_i != cur_i:
                            _refit_edit(inst_new=nxt_i)
                elif k in ("u", "U"):
                    with lock:
                        _refit_edit()
                        state["toast"] = "Reset to the fitted start for this GPU and model."
                        state["toast_until"] = time.monotonic() + 2.5
                elif k in ("LEFT", "[", "-"):
                    with lock:
                        _edit_adjust(e_ctrls[state["edit_idx"]][0], -1)
                elif k in ("RIGHT", "]", "+", " "):
                    with lock:
                        _edit_adjust(e_ctrls[state["edit_idx"]][0], +1)
                elif k in ("r", "R") and state.get("current_cp") is not None:
                    with lock:
                        cur_cp = state["current_cp"]
                        state["view_mf"], state["view_inst"] = active_mf, active_inst
                        state["idx"] = next((i for i, cp in enumerate(_current_list()) if cp["id"] == cur_cp["id"]), 0)
                        state["edit_base_cp"] = cur_cp
                        state["edit_params"] = _edit_values(cur_cp)
                        state["toast"] = "Back to the running settings."
                        state["toast_until"] = time.monotonic() + 2.5
                        state["dirty"] = True
                elif k in ("ENTER", "APPLY_REVIEWED") and base_cp is not None and isinstance(ep, dict):
                    if k == "ENTER" and _review_memory(state, ep):
                        continue
                    _start_apply(base_cp, force_vram=(k == "APPLY_REVIEWED"), custom_params=dict(ep))
                continue
            if mode == "error":
                if k in ("ENTER", "ESC", "CTRL_C", "q", "Q"):
                    with lock:
                        state["mode"] = "main"
                        state["dirty"] = True
                continue
            with lock:
                cur_ps = _current_list()
            if k in ("ESC", "CTRL_C", "q", "Q","EOF"):
                with lock:
                    state["result"] = {"ok": False, "cancelled": True}
                    state["done"] = True
            elif k in ("e", "E", "t", "T"):
                with lock:
                    sel_e = cur_ps[state["idx"]]
                    state["edit_base_cp"] = sel_e
                    state["edit_params"] = _edit_values(sel_e)
                    state["edit_idx"] = 0
                    state["mode"] = "edit"
                    state["dirty"] = True
            elif k in ("m", "M"):
                with lock:
                    compat_m = compatible_families_for_target(active_target) or (PRIVATE_MODEL_DISABLED,)
                    idx_m = compat_m.index(state["view_mf"]) if state["view_mf"] in compat_m else 0
                    nxt_mf = compat_m[(idx_m + 1) % len(compat_m)]
                    if target_compatible_with_family(active_target, nxt_mf):
                        state["view_mf"] = nxt_mf
                        state["view_inst"] = _clamp_m_inst(nxt_mf, int(state["view_inst"]))
                        nxt_ps = _current_list()
                        nxt_def = default_preset_id_for(active_target, nxt_mf, instance_slots=state["view_inst"])
                        state["idx"] = next((i for i, cp in enumerate(nxt_ps) if cp["id"] == nxt_def), 0)
                        state["dirty"] = True
                    else:
                        state.update(toast=f"{MODEL_FAMILIES[nxt_mf]['short']} needs a compatible GPU.",toast_until=time.monotonic()+3,dirty=True)
            elif k in ("i", "I", "RIGHT", "LEFT") or k.startswith("windows:"):
                with lock:
                    v_opts = valid_instance_slots(active_target, state["view_mf"])
                    cur_i = state["view_inst"]
                    idx_i = v_opts.index(cur_i) if cur_i in v_opts else (0 if k=="LEFT" else -1)
                    delta = -1 if k == "LEFT" else 1
                    nxt_i = int(k[8:]) if k.startswith("windows:") else v_opts[(idx_i + delta) % len(v_opts)]
                    if nxt_i==cur_i:
                        continue
                    state["view_inst"] = nxt_i
                    nxt_ps = _current_list()
                    nxt_def = default_preset_id_for(active_target, state["view_mf"], instance_slots=nxt_i)
                    state["idx"] = next((i for i, cp in enumerate(nxt_ps) if cp["id"] == nxt_def), 0)
                    state["dirty"] = True
            elif k in ("g", "G"):
                with lock:
                    state["toast"] = "Agent Launcher is standalone — run `instance-manager` in a terminal to switch GPUs."
                    state["toast_until"] = time.monotonic() + 3.5
                    state["dirty"] = True
            elif k in ("ENTER", " "):
                with lock:
                    cur_ps = _current_list()
                    chosen = cur_ps[state["idx"]]
                _start_apply(chosen)
            elif len(k) == 1 and k.isdigit() and 1 <= int(k) <= len(cur_ps):
                with lock:
                    state["idx"] = int(k) - 1
                    state["dirty"] = True
    finally:
        try:
            sys.stdout.write(design.MOUSE_OFF + "\x1b[?25h\x1b[?1049l")
            sys.stdout.flush()
        except Exception:
            pass
        try:
            termios.tcsetattr(fd, termios.TCSADRAIN, old_termios)
        except Exception:
            pass
        signal.signal(signal.SIGWINCH, old_sigwinch)
        signal.signal(signal.SIGTERM, old_sigterm)

    return state["result"]


def _join_status():
    return call_local_colab_manager(["status", "--routes-only"], timeout=8)


def run_join_popup(
    state_home: Path,
    *,
    session_id: str | None = None,
    auto_close_ms: int = 0,
) -> dict:
    """TESolo menu for `/join-instance`: join an already-running live GPU
    slot (Colab Instance 1/2 excluding allocated_only/unhealthy, plus Desktop :{DESKTOP_PORT}) with 0 extra CU."""
    if not (sys.stdin.isatty() and sys.stdout.isatty()):
        return {"ok": False, "error": "/join-instance popup requires an interactive terminal (use `/join-instance 1|2|desktop|auto`)."}

    design = _tesolo_design()
    wpid, wtok = _resolve_window_pid_and_token()
    my_wid = wtok or (sanitize_session_id(session_id) if session_id else "") or (f"win-{wpid}" if wpid else "")
    saved = load_saved_instance(state_home, session_id=session_id)

    def _build_entries(st: dict | None) -> tuple[list[dict], int]:
        st = st if isinstance(st, dict) else {}
        slots_m = normalize_colab_slots(st)
        entries: list[dict] = []
        for sn in COLAB_SLOT_NUMS:
            s = slots_m[sn]
            if s.get("launch_active") or not (s["active"] and s["healthy"] and not s.get("allocated_only")):
                continue
            tgt = s.get("target") or "g4"
            if tgt not in TARGET_BY_ID:
                tgt = "g4"
            mf = normalize_model_family(s.get("model_family") or s.get("model"))
            pid = str(s.get("locked_preset_id") or s.get("preset_id") or "").strip().lower()
            rp = resolve_preset(pid) if pid else None
            cap = max(1, int(s.get("instance_slots") or 1))
            bound = max(0, int(s.get("bound_window_count") or 0))
            free_n = max(0, int(s.get("free_instance_slots") or 0))
            already = any(
                (my_wid and str(w.get("window_id") or "") == my_wid)
                or (wpid and wpid > 1 and int(w.get("window_pid") or 0) == wpid)
                for w in (s.get("bound_windows") or [])
            )
            entries.append({
                "slot": sn,
                "key": str(sn),
                "port": int(s.get("port") or COLAB_SLOT_PORTS[sn]),
                "target": tgt,
                "gpu_short": format_target_short(tgt),
                "gpu_title": TARGET_BY_ID[tgt]["compact_title"],
                "model_family": mf,
                "model_short": MODEL_FAMILIES[mf]["short"],
                "preset_id": pid or (rp["id"] if rp else "locked"),
                "preset_label": rp["label"] if rp else (pid or "Locked preset"),
                "preset_badge": rp["badge"] if rp else "Live",
                "ctx": int(s.get("ctx") or (rp["ctx"] if rp else 0)),
                "output_limit": _reply_tokens(s.get("locked_preset_config"),s,rp),
                "per_instance_ctx": s.get("per_instance_ctx") or (rp or {}).get("per_instance_ctx"),
                "instance_slots": cap,
                "slots": s.get("slots") or (rp or {}).get("slots"),
                "idle_timeout_min": s.get("idle_timeout_min"),
                "custom": bool((s.get("locked_preset_config") or {}).get("custom_modified")),
                "subagents": int((s.get("locked_preset_config") or {}).get("subagents") if isinstance(s.get("locked_preset_config"), dict) and (s.get("locked_preset_config") or {}).get("subagents") is not None else (rp["subagents"] if rp else 0)),
                "bound": bound,
                "cap": cap,
                "free": free_n,
                "full": (free_n <= 0 and not already),
                "already_joined": already,
                "cu_note": "0 extra CU",
                "is_desktop": False,
                "healthy": True,
            })

        d_live = get_desktop_slot_status(state_home)
        if not d_live.get("active"):
            d_live = {**_desktop_join_preferences(state_home, saved), "active": False, "healthy": False}
        desk_info = st.get("desktop") if isinstance(st.get("desktop"), dict) else {}
        desk_ok = bool(d_live.get("healthy") or desk_info.get("healthy", False))
        _desk_def = TARGET_BY_ID["desktop"]["default_preset"]
        d_pid = str(d_live.get("locked_preset_id") or d_live.get("preset_id") or _desk_def).strip().lower()
        dp = resolve_preset(d_pid) or PRESET_BY_ID[_desk_def]
        d_mf = normalize_model_family(d_live.get("model_family") or dp.get("model_family"))
        d_cap = max(1, int(d_live.get("instance_slots") or dp.get("instance_slots") or 1))
        d_bound = max(0, int(d_live.get("bound_window_count") or 0)) if d_live.get("active") else 0
        d_free = max(0, d_cap - d_bound) if d_live.get("active") else d_cap
        d_already = any(
            (my_wid and str(w.get("window_id") or w.get("window_token") or "") == my_wid)
            or (wpid and wpid > 1 and int(w.get("window_pid") or 0) == wpid)
            for w in (d_live.get("bound_windows") or [])
        ) or (int(saved.get("slot") or 0) == 0 and d_live.get("active"))
        d_lcfg = d_live.get("locked_preset_config") if isinstance(d_live.get("locked_preset_config"), dict) else d_live
        entries.append({
            "slot": 0,
            "key": "0",
            "port": DESKTOP_PORT,
            "target": "desktop",
            "gpu_short": "Desktop",
            "gpu_title": TARGET_BY_ID["desktop"]["compact_title"],
            "model_family": d_mf,
            "model_short": MODEL_FAMILIES[d_mf]["short"],
            "preset_id": dp["id"],
            "preset_label": dp["label"] if d_live.get("active") else f"{dp['label']} (Starts on demand)",
            "preset_badge": "Live · Free" if d_live.get("active") else "Off · On-Demand",
            "ctx": int(d_live.get("ctx") or dp["ctx"]),
            "output_limit": _reply_tokens(d_lcfg,d_live,dp),
            **_engine_fields({**dp, **d_live, **d_lcfg}),
            "per_instance_ctx": d_live.get("per_instance_ctx") or d_lcfg.get("per_instance_ctx") or dp.get("per_instance_ctx"),
            "instance_slots": d_cap,
            "slots": d_live.get("slots") or dp.get("slots"),
            "idle_timeout_min": _idle_minutes("desktop",d_live,d_lcfg),
            "custom": bool(d_lcfg.get("custom_modified")),
            "subagents": int(d_lcfg.get("subagents") if d_lcfg.get("subagents") is not None else dp["subagents"]),
            "bound": d_bound,
            "cap": d_cap,
            "free": d_free,
            "full": (d_live.get("active") and d_free <= 0 and not d_already),
            "already_joined": bool(d_already),
            "cu_note": "0 CU/hr",
            "is_desktop": True,
            "asleep": not desk_ok,
            "healthy": True,
        })

        # Default focus: first live healthy Colab slot with open capacity (or already joined), else Desktop (:{DESKTOP_PORT}).
        def_idx = next(
            (i for i, e in enumerate(entries) if (not e["is_desktop"]) and (e["free"] > 0 or e["already_joined"])),
            None,
        )
        if def_idx is None:
            def_idx = next((i for i, e in enumerate(entries) if e["is_desktop"]), 0)
        return entries, def_idx

    try:
        init_status = _join_status()
    except Exception:
        init_status = {}
    init_entries, init_idx = _build_entries(init_status)

    lock = threading.Lock()
    state: dict = {
        "entries": init_entries,
        "route_notes": design.join_notes(init_status),
        "idx": init_idx,
        "mode": "main",  # main | busy | error
        "busy_msg": "",
        "busy_pct": 20,
        "busy_started": 0.0,
        "error_msg": "",
        "toast": "",
        "toast_until": 0.0,
        "active_proc": None,
        "cancel_event": None,
        "dirty": True,
        "done": False,
        "result": {"ok": False, "cancelled": True},
    }

    def _start_join(entry: dict) -> None:
        if entry["full"]:
            with lock:
                state["toast"] = f"Instance {entry['slot']} is FULL ({entry['bound']}/{entry['cap']} windows) · Choose another GPU."
                state["toast_until"] = time.monotonic() + 4.5
                state["dirty"] = True
            return
        ev = threading.Event()
        sn = int(entry["slot"])
        with lock:
            state["mode"] = "busy"
            state["cancel_event"] = ev
            state["active_proc"] = None
            state["busy_pct"] = 25
            state["busy_started"] = time.monotonic()
            state["busy_msg"] = (
                f"Joining Desktop :{DESKTOP_PORT} (0 CU/hr)..."
                if sn == 0
                else f"Joining live Instance {sn} {entry['gpu_title']} ({entry['model_short']} · 0 extra CU)..."
            )
            state["dirty"] = True

        def _prog(_stage: str, pct: int, msg: str, _info: dict | None = None) -> None:
            with lock:
                state["busy_pct"] = max(5, min(100, int(pct)))
                if msg:
                    state["busy_msg"] = msg
                state["dirty"] = True

        def _on_proc(proc) -> None:
            with lock:
                state["active_proc"] = proc

        def _worker() -> None:
            res = execute_attach_flow(
                state_home,
                slot=str(sn),
                session_id=session_id,
                replace=False,
                on_progress=_prog,
                on_proc=_on_proc,
                cancel_event=ev,
            )
            with lock:
                state["active_proc"] = None
                state["cancel_event"] = None
                if res.get("cancelled") or res.get("code") == "CANCELLED":
                    state["mode"] = "main"
                elif res.get("ok"):
                    state["result"] = res
                    state["done"] = True
                else:
                    state["mode"] = "error"
                    state["error_msg"] = str(res.get("error") or f"Failed to join Instance {sn}")
                state["dirty"] = True

        threading.Thread(target=_worker, daemon=True).start()

    def _refresh_slots() -> None:
        with lock:
            if state.get("refreshing"):
                return
            state["refreshing"] = True
            state["toast"] = "Refreshing live GPU slots..."
            state["toast_until"] = time.monotonic() + 3.0
            state["dirty"] = True

        def _worker() -> None:
            try:
                st = _join_status()
                if not isinstance(st, dict) or not st or st.get("ok") is False:
                    raise ValueError("Unavailable")
                new_entries, new_def = _build_entries(st)
            except Exception:
                with lock:
                    state.update(refreshing=False,toast="Refresh failed. Showing previous routes.",
                                 toast_until=time.monotonic()+4,dirty=True)
                return
            with lock:
                state["refreshing"] = False
                cur_slot = state["entries"][state["idx"]]["slot"] if state["entries"] else 0
                state["entries"] = new_entries
                state["route_notes"] = design.join_notes(st)
                keep_i = next((i for i, e in enumerate(new_entries) if e["slot"] == cur_slot), None)
                state["idx"] = keep_i if keep_i is not None else new_def
                state["toast"] = "Live GPU slots refreshed."
                state["toast_until"] = time.monotonic() + 2.5
                state["dirty"] = True

        threading.Thread(target=_worker, daemon=True).start()

    def render_frame(cols, rows) -> str:
        view = design.Menu(cols,rows,design.preference(state_home),"Join instance","/join-instance")
        return view.instances(state, int(saved.get("slot") or 0))

    fd = sys.stdin.fileno()
    old_termios = termios.tcgetattr(fd)
    old_sigwinch = signal.getsignal(signal.SIGWINCH)
    old_sigterm = signal.getsignal(signal.SIGTERM)

    def _on_winch(_sig, _frame) -> None:
        state["dirty"] = True

    def _on_term(_sig, _frame) -> None:
        state["result"] = {"ok": False, "cancelled": True}
        state["done"] = True

    signal.signal(signal.SIGWINCH, _on_winch)
    signal.signal(signal.SIGTERM, _on_term)
    deadline = (time.monotonic() + auto_close_ms / 1000.0) if auto_close_ms > 0 else 0.0

    try:
        tty.setraw(fd)
        sys.stdout.write("\x1b[?1049h\x1b[?25l" + design.MOUSE_ON)
        sys.stdout.flush()
        while not state["done"]:
            if design.display_changed(state,state_home):
                state["dirty"] = True
            if state["dirty"]:
                _paint_menu(design, state, lock, render_frame)
            if deadline and time.monotonic() >= deadline:
                with lock:
                    ents = state["entries"]
                    foc = ents[state["idx"]] if ents else {"slot": 0}
                    state["result"] = {
                        "ok": True,
                        "smoke_test": True,
                        "action": "join-popup",
                        "joinable_slots": [e["slot"] for e in ents],
                        "default_slot": init_entries[init_idx]["slot"] if init_entries else 0,
                        "focused_slot": foc["slot"],
                    }
                    state["done"] = True
                break
            k = design.read_key(fd, 0.12)
            if k is None:
                with lock:
                    if state["mode"] == "busy":
                        state["dirty"] = True
                    elif state["toast"] and time.monotonic() >= state["toast_until"]:
                        state["toast"] = ""
                        state["dirty"] = True
                continue
            with lock:
                mode = state["mode"]
                k = design.pointer(k,state)
                if not k:
                    continue
                if mode=="main" and k in design.MOVES:
                    state.update(idx=design.move(state["idx"],len(state["entries"]),k),dirty=True,toast="")
                    continue
            if k in ("D","d") and mode in ("main","edit"):
                with lock:
                    _cycle_overlay_theme(design,state_home,state)
                continue
            if mode == "busy":
                if k in ("ESC", "CTRL_C"):
                    with lock:
                        ev = state.get("cancel_event")
                        proc = state.get("active_proc")
                    if ev is not None:
                        ev.set()
                    if proc is not None:
                        threading.Thread(target=_cancel_launcher_proc, args=(proc,), daemon=True).start()
                continue
            if mode == "error":
                if k in ("ENTER", "ESC", "CTRL_C", "q", "Q", " "):
                    with lock:
                        state["mode"] = "main"
                        state["dirty"] = True
                continue
            if k in ("ESC", "CTRL_C", "q", "Q", "EOF"):
                with lock:
                    state["result"] = {"ok": False, "cancelled": True}
                    state["done"] = True
            elif k in ("m", "M"):
                with lock:
                    state["toast"] = "Agent Launcher is standalone — run `instance-manager` in a terminal to launch GPUs."
                    state["toast_until"] = time.monotonic() + 3.5
                    state["dirty"] = True
            elif k in ("r", "R"):
                _refresh_slots()
            elif k in ("0", *COLAB_SLOT_STRS):
                want_sn = int(k)
                with lock:
                    found_i = next((i for i, e in enumerate(state["entries"]) if e["slot"] == want_sn), None)
                    if found_i is not None:
                        state["idx"] = found_i
                        state["dirty"] = True
                    else:
                        state["toast"] = f"Colab {want_sn} is not ready to join. Press R to refresh."
                        state["toast_until"] = time.monotonic() + 3.5
                        state["dirty"] = True
            elif k in ("ENTER", " "):
                with lock:
                    chosen = state["entries"][state["idx"]] if state["entries"] else None
                if chosen is not None:
                    _start_join(chosen)
    finally:
        try:
            sys.stdout.write(design.MOUSE_OFF + "\x1b[?25h\x1b[?1049l")
            sys.stdout.flush()
        except Exception:
            pass
        try:
            termios.tcsetattr(fd, termios.TCSADRAIN, old_termios)
        except Exception:
            pass
        signal.signal(signal.SIGWINCH, old_sigwinch)
        signal.signal(signal.SIGTERM, old_sigterm)

    return state["result"]


def run_self_test() -> dict:
    checks = []
    for t in TARGETS:
        card_speed_label, est = format_card_speed(t["id"])
        ok = (
            est["max_vram_gib"] <= est["vram_cap_gib"]
            and est["host_ram_gib"] <= est["ram_cap_gib"]
            and est["ctx_ok"]
            and est["risk_tier"] == "ok"
            and "tok/s" in card_speed_label
        )
        checks.append({
            "target": t["id"],
            "ok": ok,
            "max_vram_gib": est["max_vram_gib"],
            "cap_gib": est["vram_cap_gib"],
            "pct": est["vram_pct"],
            "solo_tps": est["solo_tps"],
            "per_agent_tps": est["per_agent_tps"],
            "agg_tps": est["agg_tps"],
            "card_speed_label": card_speed_label,
            "quality_pct": est["quality_pct"],
            "quant_total_gib": est["quant_total_gib"],
            "risk_level": est["risk_level"],
            "risk_tier": est["risk_tier"],
        })

    preset_checks = []
    for tid in TARGET_ORDER:
        for cp in CARD_PRESETS[tid]:
            est = evaluate_preset(cp)["estimate"]
            p_ok = (
                est["risk_tier"] == "ok"
                and est["risk_level"] == "safe"
                and est["ctx_ok"]
                and est["slots_ok"]
                and est["solo_tps"] > 0
                and not est["possible_warnings"]
                and not est["critical_warnings"]
            )
            preset_checks.append({
                "id": cp["id"],
                "target": tid,
                "label": cp["label"],
                "ok": p_ok,
                "solo_tps": est["solo_tps"],
                "per_agent_tps": est["per_agent_tps"],
                "agg_tps": est["agg_tps"],
                "kv_type": cp["kv_type"],
                "quality_pct": est["quality_pct"],
                "vram_pct": est["vram_pct"],
                "risk_tier": est["risk_tier"],
                "risk_level": est["risk_level"],
            })

    poss = estimate_resources("l4", "UD-Q3_K_XL", "cpu", 65536, "q8_0", 6, 4, 52000, 28000, "auto")
    crit = estimate_resources("t4", "Q8_0", "gpu", 65536, "f16", 6, 2, 26000, 18000, "auto")
    prog_sample = parse_progress_line(
        'PROGRESS: {"stage":"retry_503","attempt":3,"target":"h100","wait_sec":5,'
        '"message":"Colab H100 pool busy (503) — attempt 3, retrying in 5s..."}'
    )
    race_prog_sample = parse_progress_line(
        'PROGRESS: {"stage":"racing","slot":1,"targets":["g4","a100","h100"],'
        '"target_status":{"g4":"probing #2","a100":"retry 1.3s","h100":"probing #2"},'
        '"message":"Racing G4 + A100-80G + H100..."}'
    )
    progress_parse_ok = bool(
        prog_sample
        and prog_sample["stage"] == "retry_503"
        and prog_sample["attempt"] == 3
        and "503" in prog_sample["message"]
        and race_prog_sample
        and race_prog_sample["stage"] == "racing"
        and race_prog_sample["slot"] == 1
        and isinstance(race_prog_sample.get("target_status"), dict)
        and race_prog_sample["target_status"].get("a100") == "retry 1.3s"
    )
    solo_ids = (
        "desktop-solo", "desktop-solo-fp8kv", "desktop-iq2m-solo", "desktop-q2kxl-solo", "desktop-q3kxl-solo", "desktop-solo-deep",
        "t4-solo", "t4-solo-deep",
        "l4-solo-4bit", "l4-solo-fp8kv", "l4-solo-deep",
        "a100-40-turbo-solo", "a100-40-precision-solo",
        "a100-turbo-solo", "a100-precision-solo", "a100-ref-q8-solo", "a100-solo-deep",
        "g4-solo-max", "g4-solo-deep", "g4-turbo-solo", "g4-turbo-fp8kv",
        "h100-solo-beast", "h100-solo-deep", "h100-turbo-solo", "h100-turbo-fp8kv",
    )
    solo_checks = []
    for sid in solo_ids:
        cp = PRESET_BY_ID[sid]
        est = evaluate_preset(cp)["estimate"]
        expected_min_slots = (
            4 if sid.endswith("-deep")
            else (2 if cp["target"] in ("a100-40", "a100", "g4", "h100") else 1)
        )
        s_ok = (
            int(cp["subagents"]) == 0
            and int(cp["slots"]) >= expected_min_slots
            and int(cp["spawn_depth"]) == 0
            and int(cp["child_comp"]) == 0
            and int(cp["ctx"]) <= 524288
            and int(cp["parent_comp"]) <= 209715
            and cp["kv_type"] != "q4_0"
            and est["per_agent_tps"] == est["solo_tps"]
            and est["worst_ctx_tokens"] == int(cp["parent_comp"])
            and est["risk_tier"] == "ok"
            and est["risk_level"] == "safe"
        )
        solo_checks.append({
            "id": sid,
            "ok": s_ok,
            "quant": cp["quant"],
            "engram": cp["engram"],
            "kv_type": cp["kv_type"],
            "slots": cp["slots"],
            "depth": cp["depth"],
            "ctx": cp["ctx"],
            "parent_comp": cp["parent_comp"],
            "vram_pct": est["vram_pct"],
            "vram_free_gib": est["vram_free_gib"],
            "solo_tps": est["solo_tps"],
            "quality_pct": est["quality_pct"],
        })
    counts_by_target = {tid: len(CARD_PRESETS[tid]) for tid in TARGET_ORDER}
    zero_q4_kv_ok = all(cp["kv_type"] != "q4_0" for cp in ALL_PRESETS)
    solo_zero_ok = len(solo_checks) == 25 and all(c["ok"] for c in solo_checks)
    fp8_preset_ids = (
        "desktop-solo-fp8kv", "desktop-iq2m-solo", "desktop-q2kxl-solo", "desktop-q3kxl-solo",
        "l4-solo-fp8kv", "g4-turbo-fp8kv", "h100-turbo-fp8kv",
    )
    fp8_kv_presets_ok = all(
        pid in PRESET_BY_ID
        and PRESET_BY_ID[pid]["kv_type"] == "f8_e4m3"
        and evaluate_preset(PRESET_BY_ID[pid])["estimate"]["risk_tier"] == "ok"
        for pid in fp8_preset_ids
    )
    _dq_iq2m = evaluate_preset(PRESET_BY_ID["desktop-iq2m-solo"])["estimate"]
    _dq_q2k = evaluate_preset(PRESET_BY_ID["desktop-q2kxl-solo"])["estimate"]
    _dq_q3k = evaluate_preset(PRESET_BY_ID["desktop-q3kxl-solo"])["estimate"]
    desktop_higher_quant_presets_ok = (
        _dq_iq2m["risk_tier"] == "ok" and _dq_iq2m["vram_pct"] < 96.0 and _dq_iq2m["offloaded_layers"] >= 5 and 95 <= _dq_iq2m["solo_tps"] <= 145
        and _dq_q2k["risk_tier"] == "ok" and _dq_q2k["vram_pct"] < 96.0 and _dq_q2k["offloaded_layers"] >= 9 and 65 <= _dq_q2k["solo_tps"] <= 115
        and _dq_q3k["risk_tier"] == "ok" and _dq_q3k["vram_pct"] < 96.0 and _dq_q3k["offloaded_layers"] >= 15 and 40 <= _dq_q3k["solo_tps"] <= 85
    )
    all_presets_safe = (
        len(preset_checks) == 47
        and zero_q4_kv_ok
        and fp8_kv_presets_ok
        and desktop_higher_quant_presets_ok
        and counts_by_target == {"desktop": 8, "t4": 4, "l4": 6, "a100-40": 5, "a100": 7, "g4": 9, "h100": 8}
        and all(c["ok"] for c in preset_checks)
    )
    fp8_est = estimate_resources("h100", "UD-Q4_K_XL", "gpu", 262144, "f8_e4m3", 1, 0, 208000, 0, "1")
    f16_est = estimate_resources("h100", "UD-Q4_K_XL", "gpu", 262144, "f16", 1, 0, 208000, 0, "1")
    fp8_kv_ok = (
        "f8_e4m3" in KV_KIB_PER_TOK
        and fp8_est["kv_gib"] == round(f16_est["kv_gib"] / 2.0, 2)
        and fp8_est["solo_tps"] > f16_est["solo_tps"]
        and fp8_est["risk_tier"] == "ok"
    )
    h100_uncapped_probe = estimate_resources("h100", "UD-IQ2_XS", "gpu", 262144, "f8_e4m3", 1, 0, 208000, 0, "1")
    h100_swarm_est = evaluate_preset(PRESET_BY_ID["h100-big-swarm-12"])["estimate"]
    uncapped_h100_ok = h100_uncapped_probe["solo_tps"] > 900 and h100_swarm_est["agg_tps"] > 2500
    desk_solo_est = evaluate_preset(PRESET_BY_ID["desktop-solo"])["estimate"]
    desk_squad_est = evaluate_preset(PRESET_BY_ID["desktop-squad"])["estimate"]
    a100_q8_est = evaluate_preset(PRESET_BY_ID["a100-ref-q8-solo"])["estimate"]
    a100_q6_est = evaluate_preset(PRESET_BY_ID["a100-squad-4"])["estimate"]
    measured_calibration_ok = (
        185 <= desk_solo_est["solo_tps"] <= 215
        and 195 <= desk_squad_est["agg_tps"] <= 240
        and 180 <= a100_q8_est["solo_tps"] <= 200
        and 220 <= a100_q6_est["solo_tps"] <= 245
    )
    # Verify per-window isolation (3 concurrent windows on :{DESKTOP_PORT}, :{COLAB_PORT}, :{COLAB_PORT + 1} never overwrite each other)
    import tempfile as _st_tf
    per_window_isolation_ok = False
    with _st_tf.TemporaryDirectory(dir="/tmp", prefix="hri-selftest-win-") as _wd:
        _wh = Path(_wd)
        _cfg_sentinel = _wh / "config.yaml"
        _cfg_sentinel.write_text("model:\n  base_url: http://127.0.0.1:{DESKTOP_PORT}/v1\n", encoding="utf-8")
        save_window_instance(_wh, "win-a", {"target": "g4", "slot": 1, "port": COLAB_PORT, "base_url": "http://127.0.0.1:{COLAB_PORT}/v1", "preset_id": "g4-solo-max", "subagents": 0})
        save_window_instance(_wh, "win-b", {"target": "l4", "slot": 2, "port": (COLAB_PORT + 1), "base_url": "http://127.0.0.1:{COLAB_PORT + 1}/v1", "preset_id": "l4-balanced-4bit", "subagents": 2})
        save_window_instance(_wh, "win-c", {"target": "desktop", "slot": 0, "port": DESKTOP_PORT, "base_url": "http://127.0.0.1:{DESKTOP_PORT}/v1", "preset_id": "desktop-balanced", "subagents": 2})
        la = load_saved_instance(_wh, "win-a")
        lb = load_saved_instance(_wh, "win-b")
        lc = load_saved_instance(_wh, "win-c")
        reuse_mock = {"slots": {"1": {"active": True, "target": "g4", "port": COLAB_PORT}, "2": {"active": True, "target": "l4", "port": (COLAB_PORT + 1)}}}
        per_window_isolation_ok = (
            la["base_url"] == "http://127.0.0.1:{COLAB_PORT}/v1"
            and lb["base_url"] == "http://127.0.0.1:{COLAB_PORT + 1}/v1"
            and lc["base_url"] == "http://127.0.0.1:{DESKTOP_PORT}/v1"
            and "DESKTOP_PORT" in _cfg_sentinel.read_text(encoding="utf-8")
            and find_matching_live_slot(reuse_mock, "g4", "auto") == 1
            and find_matching_live_slot(reuse_mock, "l4", "auto") == 2
            and find_matching_live_slot(reuse_mock, "h100", "auto") is None
        )

    # Verify 100% hermetic simulation mode (#437): ZERO calls to real colab_manager.py,
    # systemctl, ssh, os.kill, or live STATE_DIR across every mutating API AND live PTY `Esc -> s`!
    sim_hermetic_ok = False
    sim_pty_autolaunch_zero_real_calls_ok = False
    sim_pty_esc_s_zero_real_calls_ok = False
    _sim_audit_violations: list[str] = []
    with _st_tf.TemporaryDirectory(dir="/tmp", prefix="hri-selftest-sim-") as _sd:
        _sh = Path(_sd)
        _orig_sim_flag = _SIMULATE_MODE
        _orig_sim_sr = _SIMULATE_STATE_ROOT
        _orig_env_sim = os.environ.get("QWEN4_TEST_SIMULATE")
        _orig_env_sr = os.environ.get("QWEN4_STATE_ROOT")
        _orig_run = subprocess.run
        _orig_popen = subprocess.Popen
        _orig_kill = os.kill
        _real_calls: list[str] = []

        def _trip_run(*a, **kw):
            _real_calls.append(f"subprocess.run:{a[0] if a else ''}")
            raise RuntimeError(f"Forbidden real subprocess.run in simulate mode: {a!r}")

        def _trip_popen(*a, **kw):
            _real_calls.append(f"subprocess.Popen:{a[0] if a else ''}")
            raise RuntimeError(f"Forbidden real subprocess.Popen in simulate mode: {a!r}")

        def _trip_kill(pid, sig):
            if sig != 0:
                _real_calls.append(f"os.kill:{pid}:{sig}")
                raise RuntimeError(f"Forbidden real os.kill in simulate mode: {pid} {sig}")
            return _orig_kill(pid, sig)

        try:
            _bound_sr = enable_simulate_mode(_sh)
            subprocess.run = _trip_run  # type: ignore[assignment]
            subprocess.Popen = _trip_popen  # type: ignore[assignment]
            os.kill = _trip_kill  # type: ignore[assignment]
            _st_r = call_local_colab_manager(["status"])
            _rc_r = execute_race_flow(_sh, ["g4", "a100", "h100"], session_id="sim-s1", simulate_race=True)
            _win_def = TARGET_BY_ID[_rc_r["target"]]["default_preset"]
            _bt_r = execute_winner_bootstrap(_sh, _rc_r, _win_def, session_id="sim-s1", simulate_reuse=True)
            _ln_r = execute_launch_flow(_sh, preset_params_dict(PRESET_BY_ID["a100-squad-4"]), session_id="sim-s2")
            _rl_r = execute_in_place_preset_reload(_sh, "a100-ref-q8-solo", session_id="sim-s2", target_override="a100", slot_override=1)
            _dr_r = execute_in_place_preset_reload(_sh, "desktop-q2kxl-solo", session_id="sim-s3", target_override="desktop", slot_override=0)
            _dl_r = execute_launch_flow(_sh, preset_params_dict(PRESET_BY_ID["desktop-q3kxl-solo"]), session_id="sim-s4")
            _hs_r = call_local_colab_manager(["hot-swap", "--slot", "1"])
            _sp_r = call_local_colab_manager(["stop", "--slot", "1"])
            _cn_r = cancel_desktop_launch(slot="1")
            fire_desktop_cancel_nonblocking(slot="1")
            _dk_r = call_desktop_manager(["stop", "--slot", "1"])
            stop_surface_colab_tunnel("1")
            _tun_ok, _, _ = ensure_surface_tunnel("a100", slot=1)
            open_user_browser("https://example.invalid")
            _rel_r = release_window_pid(_sh, pid=999999, fallback_slot=1)
            _expected_sr = (_sh / "sim-state").resolve()
            sim_hermetic_ok = (
                len(_real_calls) == 0
                and _bound_sr == _expected_sr
                and colab_state_root() == _expected_sr
                and os.environ.get("QWEN4_STATE_ROOT") == str(_expected_sr)
                and _st_r.get("ok") is True and _st_r.get("simulated") is True
                and _rc_r.get("ok") is True and _rc_r.get("simulated") is True
                and _bt_r.get("ok") is True and _bt_r.get("reused_allocation") is True
                and _ln_r.get("ok") is True
                and _rl_r.get("ok") is True
                and _dr_r.get("ok") is True and _dr_r.get("backend", {}).get("simulated") is True
                and _dl_r.get("ok") is True and _dl_r.get("backend", {}).get("simulated") is True
                and _hs_r.get("ok") is True and _hs_r.get("simulated") is True
                and _sp_r.get("ok") is True and _sp_r.get("simulated") is True
                and _cn_r.get("ok") is True and _cn_r.get("simulated") is True
                and _dk_r.get("ok") is True and _dk_r.get("simulated") is True
                and _tun_ok is True
                and _rel_r.get("ok") is True
            )
        finally:
            subprocess.run = _orig_run  # type: ignore[assignment]
            subprocess.Popen = _orig_popen  # type: ignore[assignment]
            os.kill = _orig_kill  # type: ignore[assignment]
            globals()["_SIMULATE_MODE"] = _orig_sim_flag
            globals()["_SIMULATE_STATE_ROOT"] = _orig_sim_sr
            if _orig_env_sim is None:
                os.environ.pop("QWEN4_TEST_SIMULATE", None)
            else:
                os.environ["QWEN4_TEST_SIMULATE"] = _orig_env_sim
            if _orig_env_sr is None:
                os.environ.pop("QWEN4_STATE_ROOT", None)
            else:
                os.environ["QWEN4_STATE_ROOT"] = _orig_env_sr

        # Real PTY regression tests under CPython sys.addaudithook (0 real calls):
        # 1) Auto-launch immediately on select + win (`m` -> `f` -> `Enter`, zero Step 3/3 pause)
        # 2) Esc during auto-bootstrap -> Keep/Stop safety gate -> `s` stops won VM with 0 CU burn
        try:
            import fcntl as _st_fcntl
            import pty as _st_pty
            import struct as _st_struct

            _audit_dir = _sh / "audit_py"
            _audit_dir.mkdir(parents=True, exist_ok=True)
            _audit_log = _sh / "audit_violations.log"
            _live_roots = [str(LIVE_COLAB_STATE_ROOT.resolve()), str(DEFAULT_STATE_HOME.resolve())]
            (_audit_dir / "sitecustomize.py").write_text(
                "import os, sys\n"
                f"LOG = {_audit_log.as_posix()!r}\n"
                f"LIVE_ROOTS = {_live_roots!r}\n"
                "def _rec(msg):\n"
                "    with open(LOG, 'a', encoding='utf-8') as f: f.write(msg + '\\n')\n"
                "def _hook(ev, args):\n"
                "    if ev == 'subprocess.Popen':\n"
                "        _rec(f'POP:{args[0]!r}')\n"
                "    elif ev == 'os.kill' and len(args) >= 2 and args[1] != 0:\n"
                "        _rec(f'KILL:{args!r}')\n"
                "    elif ev in ('open', 'os.remove', 'os.unlink', 'os.rename', 'os.replace', 'os.rmdir', 'os.mkdir'):\n"
                "        for a in args[:2]:\n"
                "            if isinstance(a, (str, bytes, os.PathLike)):\n"
                "                p = os.fspath(a)\n"
                "                if isinstance(p, bytes): p = p.decode('utf-8', 'ignore')\n"
                "                if p.startswith('/'):\n"
                "                    rp = os.path.realpath(p)\n"
                "                    for lr in LIVE_ROOTS:\n"
                "                        if rp == lr or rp.startswith(lr + '/'):\n"
                "                            _rec(f'LIVE:{ev}:{rp}')\n"
                "sys.addaudithook(_hook)\n",
                encoding="utf-8",
            )

            def _spawn_sim_pty(hh_dir: Path, res_file: Path, extra_env: dict[str, str] | None = None):
                mfd, sfd = _st_pty.openpty()
                _st_fcntl.ioctl(sfd, termios.TIOCSWINSZ, _st_struct.pack("HHHH", 34, 116, 0, 0))
                penv = dict(os.environ)
                penv["TERM"] = "xterm-256color"
                penv["COLUMNS"] = "116"
                penv["LINES"] = "34"
                penv["PYTHONPATH"] = str(_audit_dir) + (":" + penv["PYTHONPATH"] if penv.get("PYTHONPATH") else "")
                penv.pop("QWEN4_STATE_ROOT", None)
                penv.pop("QWEN4_TEST_SIMULATE", None)
                penv.pop("QWEN4_SIM_BOOTSTRAP_HOLD_S", None)
                if extra_env:
                    penv.update(extra_env)
                pproc = subprocess.Popen(
                    [str(Path(__file__).resolve()), "--tesolo-home", str(hh_dir), "--action", "popup", "--test-simulate-race", "--result-file", str(res_file)],
                    stdin=sfd, stdout=sfd, stderr=sfd, env=penv, close_fds=True,
                )
                os.close(sfd)
                return mfd, pproc

            def _pty_wait_for(mfd: int, pproc: subprocess.Popen, substr: str, timeout_s: float = 5.0, capture: list[str] | None = None) -> bool:
                buf = bytearray()
                end_t = time.monotonic() + timeout_s
                while time.monotonic() < end_t:
                    r, _, _ = select.select([mfd], [], [], 0.05)
                    if r:
                        try:
                            ch = os.read(mfd, 65536)
                            if ch:
                                buf.extend(ch)
                                plain = re.sub(r"\x1b\[[0-9;?]*[ -/]*[@-~]", "", buf.decode("utf-8", errors="ignore"))
                                if capture is not None:
                                    capture.append(plain)
                                if substr in plain:
                                    return True
                        except OSError:
                            break
                    if pproc.poll() is not None:
                        break
                return False

            def _pty_drain(mfd: int, pproc: subprocess.Popen, timeout_s: float = 5.0, capture: list[str] | None = None) -> None:
                end_w = time.monotonic() + timeout_s
                while time.monotonic() < end_w:
                    r, _, _ = select.select([mfd], [], [], 0.05)
                    if r:
                        try:
                            ch = os.read(mfd, 65536)
                            if ch and capture is not None:
                                capture.append(re.sub(r"\x1b\[[0-9;?]*[ -/]*[@-~]", "", ch.decode("utf-8", errors="ignore")))
                        except OSError:
                            pass
                    if pproc.poll() is not None:
                        break
                if pproc.poll() is None:
                    pproc.kill()
                    pproc.wait(timeout=2.0)

            # Test 1: 2-Step GPU-First flow (`s` -> `f` Big3 -> `Enter` acquires GPU -> Step 2 `m` Flash-Next -> `Enter` launches!)
            _auto_hh = _sh / "pty_auto_hh"
            _auto_hh.mkdir(parents=True, exist_ok=True)
            _auto_res_file = _sh / "pty_auto_result.json"
            _auto_cap: list[str] = []
            _amfd, _aproc = _spawn_sim_pty(_auto_hh, _auto_res_file)
            _a_s1_clean = False
            try:
                _a_s1 = _pty_wait_for(_amfd, _aproc, "Choose a GPU", 3.0, _auto_cap)
                _a_s1_clean = _a_s1 and ("T  Fine-tune" not in "".join(_auto_cap))
                os.write(_amfd, b"s")
                _a_stop = _pty_wait_for(_amfd, _aproc, "No Colab GPU is running here", 3.0, _auto_cap)
                os.write(_amfd, b"f")
                time.sleep(0.12)
                os.write(_amfd, b"\r")
                _a_step2 = _pty_wait_for(_amfd, _aproc, "T  Fine-tune", 5.0, _auto_cap)
                os.write(_amfd, b"m")
                time.sleep(0.15)
                os.write(_amfd, b"\r")
                _pty_drain(_amfd, _aproc, 6.0, _auto_cap)
            finally:
                os.close(_amfd)
            _auto_res = json.loads(_auto_res_file.read_text(encoding="utf-8")) if _auto_res_file.is_file() else {}
            sim_pty_autolaunch_zero_real_calls_ok = (
                _a_s1
                and _a_s1_clean
                and _a_stop
                and _a_step2
                and _aproc.returncode == 0
                and _auto_res.get("ok") is True
                and _auto_res.get("action") == "launched"
                and _auto_res.get("raced") is True
                and _auto_res.get("zero_new_allocation") is True
                and _auto_res.get("model_family") == FLASH_NEXT_MODEL_FAMILY
                and (_auto_hh / "sim-state" / "runtime").is_dir()
            )

            # Test 2: Esc on Step 2 after GPU acquisition -> Stop/Back safety gate -> `s` stops won VM cleanly (0 CU burn)
            _pty_hh = _sh / "pty_hh"
            _pty_hh.mkdir(parents=True, exist_ok=True)
            _res_file = _sh / "pty_result.json"
            _mfd, _pproc = _spawn_sim_pty(_pty_hh, _res_file)
            try:
                _saw_s1 = _pty_wait_for(_mfd, _pproc, "Choose a GPU", 3.0)
                os.write(_mfd, b"f")
                time.sleep(0.15)
                os.write(_mfd, b"\r")
                _saw_boot = _pty_wait_for(_mfd, _pproc, "T  Fine-tune", 5.0)
                os.write(_mfd, b"\x1b")
                _saw_esc = _pty_wait_for(_mfd, _pproc, "Stop the GPU", 3.0)
                os.write(_mfd, b"s")
                _pty_drain(_mfd, _pproc, 5.0)
            finally:
                os.close(_mfd)

            if _audit_log.is_file():
                _sim_audit_violations = [ln.strip() for ln in _audit_log.read_text(encoding="utf-8").splitlines() if ln.strip()]
            _pty_res = json.loads(_res_file.read_text(encoding="utf-8")) if _res_file.is_file() else {}
            sim_pty_autolaunch_zero_real_calls_ok = sim_pty_autolaunch_zero_real_calls_ok and len(_sim_audit_violations) == 0
            sim_pty_esc_s_zero_real_calls_ok = (
                _saw_s1
                and _saw_boot
                and _saw_esc
                and _pproc.returncode == 0
                and _pty_res.get("cancelled") is True
                and int(_pty_res.get("stopped_winner_slot") or 0) in COLAB_SLOT_NUMS
                and len(_sim_audit_violations) == 0
                and (_pty_hh / "sim-state" / "runtime").is_dir()
            )
        except Exception as _sim_exc:
            _sim_audit_violations.append(f"EXC:{_sim_exc}")
            sim_pty_autolaunch_zero_real_calls_ok = False
            sim_pty_esc_s_zero_real_calls_ok = False

    # Verify per-window authoritative token binding & /resume stickiness (#454)
    window_resume_sticky_ok = False
    with _st_tf.TemporaryDirectory(dir="/tmp", prefix="hri-selftest-winbind-") as _wbd:
        _wbh = Path(_wbd)
        _prev_wt = os.environ.get("TESOLO_WINDOW_TOKEN")
        _prev_wp = os.environ.get("TESOLO_WINDOW_PID")
        _prev_sim_f = _SIMULATE_MODE
        _prev_sim_sr = _SIMULATE_STATE_ROOT
        _prev_env_sim = os.environ.get("QWEN4_TEST_SIMULATE")
        _prev_env_sr = os.environ.get("QWEN4_STATE_ROOT")
        try:
            enable_simulate_mode(_wbh)
            # Pre-seed an old Desktop binding on S2 from an earlier window
            os.environ["TESOLO_WINDOW_TOKEN"] = "tok-old"
            os.environ.pop("TESOLO_WINDOW_PID", None)
            save_window_instance(_wbh, "sess-s2", {"target": "desktop", "slot": 0, "port": DESKTOP_PORT, "base_url": "http://127.0.0.1:{DESKTOP_PORT}/v1", "updated_at": "2026-12-08T00:00:00Z"})
            # Window A binds Colab Instance 1 (:{COLAB_PORT}) on S1
            os.environ["TESOLO_WINDOW_TOKEN"] = "tok-win-a"
            save_window_instance(_wbh, "sess-s1", {"target": "a100", "slot": 1, "port": COLAB_PORT, "base_url": "http://127.0.0.1:{COLAB_PORT}/v1", "updated_at": "2026-12-09T00:01:00Z"})
            # Window B binds Desktop (:{DESKTOP_PORT}) on S3
            os.environ["TESOLO_WINDOW_TOKEN"] = "tok-win-b"
            save_window_instance(_wbh, "sess-s3", {"target": "desktop", "slot": 0, "port": DESKTOP_PORT, "base_url": "http://127.0.0.1:{DESKTOP_PORT}/v1", "updated_at": "2026-12-09T00:01:01Z"})
            # Window A switches/resumes to S2 (old Desktop binding) and S4 (no binding) -> MUST stay on :{COLAB_PORT}!
            os.environ["TESOLO_WINDOW_TOKEN"] = "tok-win-a"
            _a_s2 = load_saved_instance(_wbh, "sess-s2")
            _a_s4 = load_saved_instance(_wbh, "sess-s4")
            # Window B stays cleanly isolated on Desktop :{DESKTOP_PORT}
            os.environ["TESOLO_WINDOW_TOKEN"] = "tok-win-b"
            _b_s3 = load_saved_instance(_wbh, "sess-s3")
            # Mirror S2 under Window A, then close Window A -> cleans up win-tok-win-a.json + sess-s1.json + sess-s2.json and stops Instance 1!
            os.environ["TESOLO_WINDOW_TOKEN"] = "tok-win-a"
            save_window_instance(_wbh, "sess-s2", {**_a_s2, "updated_at": "2026-12-09T00:01:05Z"})
            _rel_a = release_window_pid(_wbh, window_token="tok-win-a")
            _wb_dir = _wbh / "window-instances"
            window_resume_sticky_ok = (
                (_wb_dir / "win-tok-win-b.json").is_file()
                and (_wb_dir / "sess-s3.json").is_file()
                and not (_wb_dir / "win-tok-win-a.json").exists()
                and not (_wb_dir / "sess-s1.json").exists()
                and not (_wb_dir / "sess-s2.json").exists()
                and _a_s2["base_url"] == "http://127.0.0.1:{COLAB_PORT}/v1"
                and _a_s4["base_url"] == "http://127.0.0.1:{COLAB_PORT}/v1"
                and _b_s3["base_url"] == "http://127.0.0.1:{DESKTOP_PORT}/v1"
                and _rel_a.get("ok") is True
                and _rel_a.get("stopped_slots") == [1]
                and "win-tok-win-a.json" in (_rel_a.get("removed_window_files") or [])
            )
        finally:
            if _prev_wt is None:
                os.environ.pop("TESOLO_WINDOW_TOKEN", None)
            else:
                os.environ["TESOLO_WINDOW_TOKEN"] = _prev_wt
            if _prev_wp is None:
                os.environ.pop("TESOLO_WINDOW_PID", None)
            else:
                os.environ["TESOLO_WINDOW_PID"] = _prev_wp
            globals()["_SIMULATE_MODE"] = _prev_sim_f
            globals()["_SIMULATE_STATE_ROOT"] = _prev_sim_sr
            if _prev_env_sim is None:
                os.environ.pop("QWEN4_TEST_SIMULATE", None)
            else:
                os.environ["QWEN4_TEST_SIMULATE"] = _prev_env_sim
            if _prev_env_sr is None:
                os.environ.pop("QWEN4_STATE_ROOT", None)
            else:
                os.environ["QWEN4_STATE_ROOT"] = _prev_env_sr

    # Verify preset_catalog.py 4-step matrix (167 presets across 47 (gpu, model, instance_slots) cells, incl. 4 full-size BF16) + Flash-Next calibration
    catalog_total = 0
    catalog_safe = 0
    catalog_cells_ok = True
    catalog_bad: list[str] = []
    for _ckey, _clist in CATALOG_PRESETS_BY_KEY.items():
        if not (1 <= len(_clist) <= 12):
            catalog_cells_ok = False
        if CATALOG_LOADED and sum(1 for _x in _clist if _x.get("default")) != 1:
            catalog_cells_ok = False
        for _cp in _clist:
            catalog_total += 1
            _cest = evaluate_preset(_cp)["estimate"]
            if (
                _cest["risk_tier"] == "ok"
                and _cest["risk_level"] == "safe"
                and _cest["ctx_ok"]
                and _cest["slots_ok"]
                and _cp["kv_type"] != "q4_0"
                and (
                    _cest["vram_pct"] < 95.0
                    # the Desktop runs like this today; on Colab at least 0.5 GiB stays free
                    or (_cp["model_family"] == PRIVATE_MODEL_DISABLED and (_cp["target"] == "desktop" or _cest["vram_free_gib"] >= 0.5))
                    or (
                        _desktop_qwen4_measured(_cp)
                        and _cest["max_vram_gib"] <= _cest["vram_cap_gib"] - DESKTOP_QWEN4_CATALOG_MIN_FREE_GIB
                    )
                )
            ):
                catalog_safe += 1
            else:
                catalog_bad.append(f"{_cp['id']}:{_cest['risk_tier']}:{_cest['vram_pct']}%V:{_cest['ram_pct']}%R")
    catalog_presets_ok = (
        catalog_cells_ok
        and catalog_total > 0
        and catalog_safe == catalog_total
        and (not CATALOG_LOADED or (catalog_total == 461 and len(CATALOG_PRESETS_BY_KEY) == 107))
    )
    _p95 = resolve_preset("desktop-95-allgpu")
    _e95 = evaluate_preset(_p95)["estimate"] if _p95 else {}
    _p95_llama = resolve_preset("desktop-base-balanced-llamacpp")
    _e95_llama = evaluate_preset(_p95_llama)["estimate"] if _p95_llama else {}
    _piq2m = resolve_preset("desktop-iq2m-allgpu")
    _base_all = [p for p in PRESET_BY_ID.values() if p.get("model_family") == QWEN4_BASE_MODEL_FAMILY]
    _base_pure_stock = bool(_base_all) and all(
        p.get("inference_engine", "gguf") == "gguf" and p.get("quant") not in ("UD-IQ4_XS", "UD-IQ4_XS")
        for p in _base_all
    )
    desktop_95_and_bugfix_ok = bool(
        _p95 is not None
        and _p95.get("inference_engine", "gguf") == "gguf"
        and _p95.get("quant") == "UD-IQ4_XS"
        and _e95.get("qsa_indexer_gib", 0) > 0
        and _base_pure_stock
        and default_preset_id_for("desktop", DEFAULT_MODEL_FAMILY, 1) == "desktop-base-balanced"
        and default_preset_id_for("desktop", DISABLED_LEGACY_MODEL_FAMILY, 1) == "desktop-base-balanced"
        and default_preset_id_for("desktop", QWEN4_BASE_MODEL_FAMILY, 1) == "desktop-base-iq2m-allgpu"
        and valid_instance_slots("desktop", DEFAULT_MODEL_FAMILY) == (1, 2, 3, 4, 8)
        and valid_instance_slots("desktop", DISABLED_LEGACY_MODEL_FAMILY) == (1, 2, 3, 4, 8)
        and valid_instance_slots("desktop", QWEN4_BASE_MODEL_FAMILY) == (1, 2, 3)
        and _piq2m is not None
        and evaluate_preset(_piq2m)["estimate"].get("offloaded_layers") == 0
        and evaluate_preset(_piq2m)["estimate"].get("risk_tier") == "ok"
        and _e95.get("offloaded_layers") == 0
        and _e95.get("risk_tier") == "ok"
        and _e95.get("vram_cap_gib") == DESKTOP_VRAM_CAP_GIB
        and resolve_preset("desktop-base-balanced") is not None
        and resolve_preset("desktop-base-balanced")["id"] == "desktop-95-allgpu"
        and _p95_llama is not None
        and _p95_llama.get("id") == "desktop-95-allgpu"
        and _p95_llama.get("quant") == "UD-IQ4_XS"
        and _p95_llama.get("inference_engine", "gguf") == "gguf"
        and _e95_llama.get("offloaded_layers") == 0
        and _e95_llama.get("risk_tier") == "ok"
        and _e95_llama.get("qsa_indexer_gib", 0) > 0
        and "device_budget_mib" not in _p95
        and "cpu_experts" not in _p95
        and "device_budget_mib" not in PRESET_BY_ID["desktop-balanced"]
        and "cpu_experts" not in PRESET_BY_ID["desktop-balanced"]
    )
    legacy_alias_compat_ok = all(resolve_preset(_p["id"]) is not None for _p in ALL_PRESETS)
    _primary_catalogs = {str((Path(__file__).resolve().parent / "preset_catalog.py").resolve())}
    catalog_primary_ok = bool(CATALOG_LOADED and CATALOG_PATH and str(Path(CATALOG_PATH).resolve()) in _primary_catalogs)

    _fn_g4 = evaluate_preset(resolve_preset("g4-fn-solo-max") or PRESET_BY_ID["g4-fn-solo-max"])["estimate"]
    _fn_desk = evaluate_preset(resolve_preset("desktop-fn-iq1s-solo") or PRESET_BY_ID["desktop-fn-iq1s-solo"])["estimate"]
    _fn_a40 = evaluate_preset(resolve_preset("a100-40-fn-iq1m-gpu") or PRESET_BY_ID["a100-40-fn-iq1m-gpu"])["estimate"]
    flash_next_calibration_ok = (
        _fn_g4["risk_tier"] == "ok" and 115 <= _fn_g4["solo_tps"] <= 165 and 82.0 <= _fn_g4["vram_pct"] <= 95.0 and _fn_g4["offloaded_layers"] == 0
        and _fn_desk["risk_tier"] == "ok" and _fn_desk["offloaded_layers"] >= 30 and _fn_desk["engram_mmap_gib"] == 26.82 and _fn_desk["use_mtp"] is False
        and _fn_a40["risk_tier"] == "ok" and _fn_a40["offloaded_layers"] == 0
    )

    with _st_tf.TemporaryDirectory() as folder:
        root = Path(folder)
        _propagate_slot_truth(root, "tesolo", {"slot": 0, "target": "desktop", "model": "local", "ctx": 65536})
        native_config_isolated = not (root / "config.yaml").exists()

    # Verify multi-instance attach/full/shrink-guard/detach + Flash-Next <-> Qwen4 in-place hot-swap roundtrip (100% hermetic)
    multi_instance_attach_detach_ok = False
    flash_next_model_swap_roundtrip_ok = False
    cancel_d16_and_watchdog_parity_ok = False
    with _st_tf.TemporaryDirectory(dir="/tmp", prefix="hri-selftest-inst-") as _id:
        _ih = Path(_id)
        _prev_wt2 = os.environ.get("TESOLO_WINDOW_TOKEN")
        _prev_wp2 = os.environ.get("TESOLO_WINDOW_PID")
        _prev_sim_f2 = _SIMULATE_MODE
        _prev_sim_sr2 = _SIMULATE_STATE_ROOT
        _prev_env_sim2 = os.environ.get("QWEN4_TEST_SIMULATE")
        _prev_env_sr2 = os.environ.get("QWEN4_STATE_ROOT")
        try:
            enable_simulate_mode(_ih)
            os.environ.pop("TESOLO_WINDOW_PID", None)
            _p2_list = presets_for("g4", FLASH_NEXT_MODEL_FAMILY, instance_slots=2)
            _p2 = _p2_list[0] if _p2_list else {**PRESET_BY_ID["g4-fn-solo-max"], "instance_slots": 2}
            # Window A launches 2-instance Flash-Next preset on G4 Instance 1
            os.environ["TESOLO_WINDOW_TOKEN"] = "tok-multi-a"
            _l_a = execute_launch_flow(_ih, preset_params_dict(_p2, colab_slot="1"), session_id="ms-a")
            # Window B attaches (1/2 -> 2/2, 0 new GPU alloc, inherits locked preset)
            os.environ["TESOLO_WINDOW_TOKEN"] = "tok-multi-b"
            _at_b = execute_attach_flow(_ih, slot=1, session_id="ms-b")
            # Window C tries to attach when full -> INSTANCE_SLOTS_FULL
            os.environ["TESOLO_WINDOW_TOKEN"] = "tok-multi-c"
            _at_c = execute_attach_flow(_ih, slot=1, session_id="ms-c")
            # Window A attempts /model shrink to 1-inst preset while 2 attached -> INSTANCE_SLOTS_BELOW_BOUND
            os.environ["TESOLO_WINDOW_TOKEN"] = "tok-multi-a"
            _sh_blk = execute_in_place_preset_reload(_ih, "g4-fn-solo-max", session_id="ms-a", target_override="g4", slot_override=1)
            # Detach Window B -> 1/2 left, GPU stays alive
            os.environ["TESOLO_WINDOW_TOKEN"] = "tok-multi-b"
            _dt_b = execute_detach_flow(_ih, slot=1, session_id="ms-b", stop_if_last=True)
            # Now Window A (only 1 attached) hot-swaps Flash-Next -> Qwen4-35B -> Flash-Next in-place cleanly!
            os.environ["TESOLO_WINDOW_TOKEN"] = "tok-multi-a"
            _sw_q4 = execute_in_place_preset_reload(_ih, "g4-squad-4", session_id="ms-a", target_override="g4", slot_override=1)
            _sw_fn = execute_in_place_preset_reload(_ih, "g4-fn-solo-max", session_id="ms-a", target_override="g4", slot_override=1)
            # Detach last window A with stop_if_last=True -> stops Instance 1!
            _dt_a = execute_detach_flow(_ih, slot=1, session_id="ms-a", stop_if_last=True)

            multi_instance_attach_detach_ok = (
                _l_a.get("ok") is True and int(_l_a.get("instance_slots") or 0) == 2
                and _at_b.get("ok") is True and _at_b.get("zero_new_allocation") is True
                and int(_at_b.get("bound_window_count") or 0) == 2
                and _at_b.get("free_instance_slots") == 0
                and _at_b.get("model_family") == FLASH_NEXT_MODEL_FAMILY
                and _at_c.get("ok") is False and _at_c.get("code") == "INSTANCE_SLOTS_FULL"
                and _sh_blk.get("ok") is False and _sh_blk.get("code") == "INSTANCE_SLOTS_BELOW_BOUND" and _sh_blk.get("preserved_allocation") is True
                and _dt_b.get("ok") is True and _dt_b.get("stopped_slot") is False and _dt_b.get("bound_window_count") == 1
                and _dt_a.get("ok") is True and _dt_a.get("stopped_slot") is True
            )
            flash_next_model_swap_roundtrip_ok = (
                _sw_q4.get("ok") is True and _sw_q4.get("model_family") == DEFAULT_MODEL_FAMILY and _sw_q4.get("model") == "qwen-personal-1"
                and _sw_fn.get("ok") is True and _sw_fn.get("model_family") == FLASH_NEXT_MODEL_FAMILY and _sw_fn.get("model") == "qwen3.8-flash-next"
            )
            # D16 cancel stamp + release verifier + watchdog Desktop fallback parity checks (100% hermetic)
            os.environ["TESOLO_WINDOW_TOKEN"] = "tok-d16"
            _st_d16 = _LaunchStamp()
            _st_d16.begin(_ih, "d16-s1", 1)
            _st_d16.follow(2)
            _w1_mid = _read_json_file(_ih / "window-instances" / "d16-s1.json") or {}
            _wt_mid = _read_json_file(_ih / "window-instances" / "win-tok-d16.json") or {}
            _st_d16.clear()
            _w1_clr = _read_json_file(_ih / "window-instances" / "d16-s1.json") or {}
            _wt_clr = _read_json_file(_ih / "window-instances" / "win-tok-d16.json") or {}
            _rel_v5 = verify_cancelled_launch_release(
                {"manager_result": {"release": {"confirmed": True, "held_vm": True, "session_name": "tesolo-qwen4-s1-a100"}}},
                slot=1, target="a100",
            )
            _rt_d16 = colab_state_root() / "runtime"
            (_rt_d16 / "colab-slot-2.json").write_text(json.dumps({
                "slot": 2, "active": True, "healthy": True, "target": "l4", "allocated_only": False,
                "gpu_live": "Tesla L4", "session_name": "tesolo-qwen4-s2-l4",
            }), encoding="utf-8")
            _rel_kept = verify_cancelled_launch_release({"manager_pid": os.getpid()}, slot=2, target="a100")
            _toast_kept = cancelled_launch_toast({"release": _rel_kept})
            (_rt_d16 / "colab-slot-1.json").write_text(json.dumps({
                "slot": 1, "active": True, "target": "a100", "allocated_only": True,
                "gpu_live": "", "session_name": "tesolo-qwen4-s1-a100",
            }), encoding="utf-8")
            _rel_guard = verify_cancelled_launch_release({"manager_pid": os.getpid()}, slot=1, target="a100")
            # Watchdog fallback record with stale model_family="qwen3.8-flash-next" must load as qwen4-35b
            os.environ["TESOLO_WINDOW_TOKEN"] = "tok-wd-fb"
            (_ih / "window-instances" / "win-tok-wd-fb.json").write_text(json.dumps({
                "target": "desktop", "slot": 0, "preset_id": "desktop-balanced", "model_family": FLASH_NEXT_MODEL_FAMILY,
                "model": "qwen-personal-1", "ple_quant": "", "released_from_slot": 1,
                "released_reason": "colab slot stopped by the idle watchdog",
            }), encoding="utf-8")
            _wd_loaded = load_saved_instance(_ih, "wd-s1")
            cancel_d16_and_watchdog_parity_ok = (
                LAUNCH_CANCEL_GRACE_S >= 60.0
                and _w1_mid.get("launching_slot") == 2 and _wt_mid.get("launching_slot") == 2
                and "launching_slot" not in _w1_clr and "launcher_pid" not in _w1_clr
                and "launching_slot" not in _wt_clr and "launcher_pid" not in _wt_clr
                and _rel_v5.get("confirmed") is True and _rel_v5.get("source") == "launcher"
                and _rel_kept.get("confirmed") is True and _rel_kept.get("kept_vm") == "tesolo-qwen4-s2-l4"
                and (_rt_d16 / "colab-slot-2.json").is_file()
                and "already running is kept" in _toast_kept
                and _rel_guard.get("confirmed") is True and _rel_guard.get("source") == "helper-stop"
                and not (_rt_d16 / "colab-slot-1.json").exists()
                and _wd_loaded.get("target") == "desktop"
                and _wd_loaded.get("model_family") == DEFAULT_MODEL_FAMILY
                and _wd_loaded.get("model") == "qwen-personal-1"
            )
        finally:
            if _prev_wt2 is None:
                os.environ.pop("TESOLO_WINDOW_TOKEN", None)
            else:
                os.environ["TESOLO_WINDOW_TOKEN"] = _prev_wt2
            if _prev_wp2 is None:
                os.environ.pop("TESOLO_WINDOW_PID", None)
            else:
                os.environ["TESOLO_WINDOW_PID"] = _prev_wp2
            globals()["_SIMULATE_MODE"] = _prev_sim_f2
            globals()["_SIMULATE_STATE_ROOT"] = _prev_sim_sr2
            if _prev_env_sim2 is None:
                os.environ.pop("QWEN4_TEST_SIMULATE", None)
            else:
                os.environ["QWEN4_TEST_SIMULATE"] = _prev_env_sim2
            if _prev_env_sr2 is None:
                os.environ.pop("QWEN4_STATE_ROOT", None)
            else:
                os.environ["QWEN4_STATE_ROOT"] = _prev_env_sr2

    all_ok = (
        all(c["ok"] for c in checks)
        and all_presets_safe
        and solo_zero_ok
        and fp8_kv_ok
        and fp8_kv_presets_ok
        and desktop_higher_quant_presets_ok
        and uncapped_h100_ok
        and measured_calibration_ok
        and per_window_isolation_ok
        and window_resume_sticky_ok
        and sim_hermetic_ok
        and sim_pty_autolaunch_zero_real_calls_ok
        and sim_pty_esc_s_zero_real_calls_ok
        and catalog_presets_ok
        and desktop_95_and_bugfix_ok
        and catalog_primary_ok
        and legacy_alias_compat_ok
        and flash_next_calibration_ok
        and native_config_isolated
        and multi_instance_attach_detach_ok
        and flash_next_model_swap_roundtrip_ok
        and cancel_d16_and_watchdog_parity_ok
        and progress_parse_ok
        and poss["risk_level"] == "possible_crash"
        and crit["risk_level"] == "very_likely_crash"
        and crit["hard_oom"] is True
    )
    return {
        "ok": all_ok,
        "ui_mode": "terminal-tui",
        "calibration_source": "measured_20261208_m2_5arch",
        "catalog_loaded": CATALOG_LOADED,
        "catalog_presets_count": catalog_total,
        "catalog_cells_count": len(CATALOG_PRESETS_BY_KEY),
        "catalog_presets_ok": catalog_presets_ok,
        "desktop_95_and_bugfix_ok": desktop_95_and_bugfix_ok,
        "catalog_primary_ok": catalog_primary_ok,
        "catalog_path": CATALOG_PATH,
        "catalog_bad": catalog_bad,
        "legacy_alias_compat_ok": legacy_alias_compat_ok,
        "flash_next_calibration_ok": flash_next_calibration_ok,
        "native_config_isolated": native_config_isolated,
        "multi_instance_attach_detach_ok": multi_instance_attach_detach_ok,
        "flash_next_model_swap_roundtrip_ok": flash_next_model_swap_roundtrip_ok,
        "cancel_d16_and_watchdog_parity_ok": cancel_d16_and_watchdog_parity_ok,
        "presets": checks,
        "card_presets_count": len(preset_checks),
        "counts_by_target": counts_by_target,
        "all_card_presets_safe": all_presets_safe,
        "solo_presets_zero_subagents_ok": solo_zero_ok,
        "fp8_kv_ok": fp8_kv_ok,
        "fp8_kv_presets_ok": fp8_kv_presets_ok,
        "desktop_higher_quant_presets_ok": desktop_higher_quant_presets_ok,
        "uncapped_h100_ok": uncapped_h100_ok,
        "measured_calibration_ok": measured_calibration_ok,
        "per_window_isolation_ok": per_window_isolation_ok,
        "window_resume_sticky_ok": window_resume_sticky_ok,
        "sim_hermetic_ok": sim_hermetic_ok,
        "sim_pty_autolaunch_zero_real_calls_ok": sim_pty_autolaunch_zero_real_calls_ok,
        "sim_pty_esc_s_zero_real_calls_ok": sim_pty_esc_s_zero_real_calls_ok,
        "sim_audit_violations": _sim_audit_violations,
        "solo_presets": solo_checks,
        "card_presets": preset_checks,
        "progress_parse_ok": progress_parse_ok,
        "possible_crash_tier_ok": poss["risk_level"] == "possible_crash",
        "very_likely_crash_tier_ok": crit["risk_level"] == "very_likely_crash",
    }


def _emit_result(res: dict, result_file: Path | None) -> None:
    payload = json.dumps(res)
    if result_file is not None:
        tmp = result_file.with_suffix(".tmp")
        tmp.write_text(payload + "\n", encoding="utf-8")
        os.chmod(tmp, 0o600)
        tmp.replace(result_file)
    else:
        print(payload, flush=True)


def main() -> None:
    ap = argparse.ArgumentParser(description="TESolo /instance-manager terminal TUI modal & shared GPU slot controller")
    ap.add_argument("--tesolo-home", "--state-home", dest="state_home", type=Path, default=DEFAULT_STATE_HOME)
    ap.add_argument(
        "--action",
        choices=[
            "popup", "join-popup", "join-status", "status", "summary", "pricing", "stop", "cancel", "quick", "preset", "presets", "race",
            "attach", "detach", "ensure-desktop", "desktop-watchdog",
            "local-start", "local-status", "local-stop",
            "account-status", "account-use", "account-default", "account-free",
            "release-window-pid", "model-presets", "model-popup", "model-presets-list", "model-preset-apply",
            "self-test",
        ],
        default="popup",
    )
    ap.add_argument("--target", choices=list(TARGET_ORDER), default="desktop")
    ap.add_argument("--targets", default="")
    ap.add_argument("--model-family", dest="model_family", choices=["", *MODEL_FAMILY_ORDER, DEFAULT_MODEL_FAMILY], default="")
    ap.add_argument("--ple-quant", dest="ple_quant", choices=["", "bundled", "iq4_nl", "q5_1", "q8_0"], default="")
    ap.add_argument("--instance-slots", "--windows", dest="instance_slots", type=int, default=None)
    ap.add_argument("--context", "--context-limit", dest="per_instance_ctx")
    ap.add_argument("--kv-pool", "--ctx", dest="ctx")
    ap.add_argument("--slots", "--concurrent-slots", dest="slots")
    ap.add_argument("--idle-timeout", dest="idle_timeout")
    ap.add_argument("--output-limit", "--limit", dest="output_limit")
    ap.add_argument("--engine", "--inference-engine", dest="inference_engine",
                    help="Local GPU Qwen4-35B-A3B engine: gguf (default), cpu or mixed")
    ap.add_argument("--device-budget-mib", help="Mixed engine GPU weight budget in MiB")
    ap.add_argument("--experts", help="Mixed engine expert placement: auto or cpu")
    ap.add_argument("--test-simulate-race", dest="test_simulate_race", action="store_true")
    ap.add_argument("--test-simulate-reuse", dest="test_simulate_reuse", action="store_true")
    ap.add_argument("--preset", default="")
    ap.add_argument("--slot", choices=["auto", "0", *COLAB_SLOT_STRS, "all"], default="auto")
    ap.add_argument("--account", default="")
    ap.add_argument("--session", default="")
    ap.add_argument("--session-id", default="")
    ap.add_argument("--pid", type=int, default=0)
    ap.add_argument("--child-pid", dest="child_pid", type=int, default=0)
    ap.add_argument("--window-token", dest="window_token", default="")
    ap.add_argument("--fallback-slot", dest="fallback_slot", type=int, default=0)
    ap.add_argument("--end-window", action="store_true", help=argparse.SUPPRESS)
    ap.add_argument("--before-binding-ns", type=int, default=0, help=argparse.SUPPRESS)
    ap.add_argument("--fallback-origin", dest="fallback_origin", default="")
    ap.add_argument("--dry-run", dest="dry_run", action="store_true")
    ap.add_argument("--replace", action="store_true")
    ap.add_argument("--force", action="store_true")
    ap.add_argument("--stop-if-last", dest="stop_if_last", action="store_true")
    ap.add_argument("--auto-close-ms", type=int, default=0)
    ap.add_argument("--acquire-on-start", dest="acquire_on_start", action="store_true")
    ap.add_argument("--setup-values", default="", help=argparse.SUPPRESS)
    ap.add_argument("--step-2", dest="step_2", action="store_true")
    ap.add_argument("--refresh", action="store_true")
    ap.add_argument("--result-file", type=Path, default=None)
    ap.add_argument("--json", action="store_true")
    args = ap.parse_args()
    def invalid(message):
        _emit_result({"ok": False, "error": message}, args.result_file)
        raise SystemExit(2)

    limits = {}
    if args.inference_engine is not None:
        engines = {"gguf":"gguf", "default":"gguf", "cpu":"transformers-packed",
                   "mixed":"transformers-mixed", "transformers-packed":"transformers-packed",
                   "transformers-mixed":"transformers-mixed"}
        engine = engines.get(args.inference_engine.lower())
        if not engine:
            invalid("Choose --engine gguf, cpu or mixed.")
        limits["inference_engine"] = engine
    if args.experts is not None:
        if args.experts.lower() not in ("auto","cpu"):
            invalid("Choose --experts auto or cpu.")
        limits["cpu_experts"] = args.experts.lower() == "cpu"
    for field, hint in (
        ("device_budget_mib", "--device-budget-mib takes a positive whole number of MiB"),
        ("per_instance_ctx", "--context takes 1K–10M tokens per window (e.g. 98304 or 96K)"),
        ("ctx", "--kv-pool takes 1K–10M tokens for the shared pool"),
        ("slots", "--slots takes a positive whole number of concurrent requests"),
        ("idle_timeout", "--idle-timeout takes whole minutes or 0 to turn idle stop off"),
        ("output_limit", "--output-limit takes a positive token count per model call (e.g. 16K)"),
    ):
        raw = getattr(args, field)
        if raw is not None:
            value = _read_size(field, raw)
            if value is None:
                invalid(hint)
            limits[field] = value
    def check_engine(params):
        if not limits.keys() & set(_ENGINE_KEYS):
            return
        if not _engine_choices(params):
            invalid("Engine selection requires Local GPU, Qwen4-35B-A3B and a current preset catalog.")
        if failure := _engine_error(params,limits):
            invalid(failure["error"])
        if (limits.keys() & {"device_budget_mib", "cpu_experts"}
                and limits.get("inference_engine",params.get("inference_engine")) != "transformers-mixed"):
            invalid("GPU placement options require --engine mixed.")
    if args.instance_slots is not None and not 1 <= args.instance_slots <= 2147483647:
        invalid("Set --windows to a positive whole number.")
    if "ctx" in limits and limits.get("per_instance_ctx", 0) > limits["ctx"]:
        invalid("The per-window context exceeds the shared KV pool. Increase --kv-pool or omit it to grow automatically.")
    if limits and args.action not in ("quick", "preset", "popup", "model-preset-apply"):
        invalid("Choose a GPU or preset to configure its limits, or edit the running GPU with /model.")
    if args.dry_run and args.action in ("popup", "race"):
        invalid("Preview a GPU or preset with instance-manager <gpu> --dry-run.")
    # Native Desktop chat always identifies its own route as slot zero.
    editing = args.action in ("model-presets", "model-popup", "model-presets-list", "model-preset-apply")
    if args.slot == "0" and editing and args.target == "desktop":
        prior = load_saved_instance(args.state_home, session_id=args.session_id or None)
        if prior and (_record_effective_slot(prior) != 0 or prior.get("target","desktop") != "desktop"
                      or prior.get("slot_released") or prior.get("release_requested") or prior.get("launching_slot")):
            invalid("This window no longer owns Desktop. Rejoin its GPU before editing the preset.")
    elif args.slot == "0" and args.action not in ("attach", "stop", "status", "ensure-desktop"):
        res = {
            "ok": False,
            "code": "INVALID_SLOT",
            "slot": "0",
            "error": f"--slot 0 (Desktop :{DESKTOP_PORT}) requires a Desktop preset action, attach, stop, status or ensure-desktop.",
        }
        _emit_result(res, args.result_file)
        raise SystemExit(1)
    sim_active = bool(args.test_simulate_race or args.test_simulate_reuse or is_simulate_mode())
    if sim_active:
        enable_simulate_mode(args.state_home)

    # `--account te` with a launch means this launch only. It used to be read and dropped, so the shared selection paid.
    launch_account = str(args.account or "").strip().lower() if args.action in ("quick", "preset", "race") else ""
    if launch_account and launch_account not in COLAB_ACCOUNT_KEYS:
        invalid(f"Unknown Colab account {launch_account!r}. Choose one of: {', '.join(COLAB_ACCOUNT_KEYS)}.")

    def _run_cli_launch(params: dict) -> dict:
        check_engine(params)
        if args.instance_slots is not None and params["instance_slots"] != args.instance_slots:
            params["instance_slots"] = args.instance_slots
            params["preset_id"] = match_preset_id(params)
        _apply_limits(params, limits)
        if args.dry_run:
            estimate = evaluate_preset(params)["estimate"]
            return {"ok": True, "dry_run": True, "account": launch_account or None, "requested": params, "estimate": estimate,
                    "preview": dict(params, ctx=estimate["effective_pool"],
                                    per_instance_ctx=estimate["per_instance_ctx"])}
        if args.slot in ("auto", *COLAB_SLOT_STRS):
            params["colab_slot"] = args.slot
        if launch_account:
            params["launch_account"] = launch_account
        if args.replace:
            params["replace_slot"] = True
        cev = threading.Event()
        holder: dict = {"proc": None}

        def _on_sig(_sig, _frame):
            # SIGTERM to the launcher + bounded grace for verified release (in a thread: never block inside
            # a signal handler). execute_launch_flow verifies the release once the launcher exits.
            cev.set()
            lp = holder.get("proc")
            if lp is not None:
                threading.Thread(target=_cancel_launcher_proc, args=(lp,), daemon=True).start()
            elif args.slot in COLAB_SLOT_STRS:
                fire_desktop_cancel_nonblocking(slot=args.slot)

        old_int = signal.getsignal(signal.SIGINT)
        old_term = signal.getsignal(signal.SIGTERM)
        signal.signal(signal.SIGINT, _on_sig)
        signal.signal(signal.SIGTERM, _on_sig)
        try:
            return execute_launch_flow(
                args.state_home,
                params,
                on_proc=lambda p: holder.__setitem__("proc", p),
                cancel_event=cev,
                session_id=args.session_id or None,
            )
        finally:
            signal.signal(signal.SIGINT, old_int)
            signal.signal(signal.SIGTERM, old_term)

    if args.action == "self-test":
        res = run_self_test()
    elif args.action == "presets":
        fams = [args.model_family] if args.model_family else list(MODEL_FAMILY_ORDER)
        req_inst = int(args.instance_slots) if int(args.instance_slots or 0) > 0 else None
        by_target: dict[str, list[dict]] = {}
        by_key: dict[str, list[dict]] = {}
        valid_slots_json: dict[str, dict[str, list[int]]] = {}
        for tid in TARGET_ORDER:
            t_list: list[dict] = []
            valid_slots_json[tid] = {}
            for mf_k in fams:
                v_slots = list(valid_instance_slots(tid, mf_k))
                valid_slots_json[tid][mf_k] = v_slots
                isl_iter = [req_inst] if req_inst is not None else v_slots
                for isl in isl_iter:
                    plist = [evaluate_preset(cp) for cp in presets_for(tid, mf_k, instance_slots=isl)]
                    if plist:
                        by_key[f"{tid}:{mf_k}:{isl}"] = plist
                        t_list.extend(plist)
            by_target[tid] = t_list
        res = {
            "ok": True,
            "catalog_loaded": CATALOG_LOADED,
            "model_families": {k: {"id": v["id"], "model_id": v["model_id"], "short": v["short"], "title": v["title"]} for k, v in MODEL_FAMILIES.items()},
            "valid_instance_slots": valid_slots_json,
            "presets_by_target": by_target,
            "presets_by_key": by_key,
            "presets": [p for lst in by_target.values() for p in lst],
        }
    elif args.action == "preset":
        raw_pid = str(args.preset or "").strip().lower()
        pr = resolve_preset(raw_pid)
        if pr is None:
            res = {
                "ok": False,
                "error": f"Unknown preset {raw_pid!r}. Use --action presets --json to list available presets.",
            }
        else:
            p = preset_params_dict(pr, colab_slot=args.slot if args.slot in ("auto", *COLAB_SLOT_STRS) else "auto")
            if args.ple_quant and normalize_model_family(p.get("model_family")) == FLASH_NEXT_MODEL_FAMILY:
                p["ple_quant"] = normalize_ple_quant(args.ple_quant, FLASH_NEXT_MODEL_FAMILY)
            res = _run_cli_launch(p)
    elif args.action == "attach":
        res = execute_attach_flow(
            args.state_home,
            slot=(args.slot if args.slot in ("0", *COLAB_SLOT_STRS) else None),
            session_id=args.session_id or None,
            replace=bool(args.replace),
        )
    elif args.action == "detach":
        res = execute_detach_flow(
            args.state_home,
            slot=(args.slot if args.slot in COLAB_SLOT_STRS else None),
            session_id=args.session_id or None,
            stop_if_last=bool(args.stop_if_last),
        )
    elif args.action == "account-status":
        res = call_local_colab_manager(["account", "status"], timeout=45)
        _ca_s = extract_colab_account_summary(res)
        if _ca_s:
            save_colab_account_cache(args.state_home, _ca_s)
    elif args.action == "account-use":
        acct = str(args.account or "").strip().lower()
        if acct not in COLAB_ACCOUNT_MODES:
            res = {"ok": False, "error": f"Invalid account mode {acct!r}. Use: {', '.join(COLAB_ACCOUNT_KEYS)}, or auto."}
        else:
            res = call_local_colab_manager(["account", "use", acct], timeout=45)
            _ca_s = extract_colab_account_summary(res)
            if _ca_s:
                save_colab_account_cache(args.state_home, _ca_s)
    elif args.action == "account-default":
        acct = str(args.account or "").strip().lower()
        if acct not in COLAB_ACCOUNT_MODES:
            res = {"ok": False, "error": f"Invalid account mode {acct!r}. Use: {', '.join(COLAB_ACCOUNT_KEYS)}, or auto."}
        else:
            res = call_local_colab_manager(["account", "default", acct], timeout=45)
            _ca_s = extract_colab_account_summary(res)
            if _ca_s:
                save_colab_account_cache(args.state_home, _ca_s)
    elif args.action == "account-free":
        acct = str(args.account or "").strip().lower()
        sess = str(args.session or "").strip()
        if acct not in COLAB_ACCOUNT_KEYS:
            res = {"ok": False, "error": f"Invalid profile {acct!r}. Use: {', '.join(COLAB_ACCOUNT_KEYS)}."}
        elif sess and not re.fullmatch(r"[A-Za-z0-9._:@/-]{1,128}", sess):
            res = {"ok": False, "error": f"Invalid session name {sess!r}."}
        else:
            mgr_args = ["account", "free-slot", "--profile", acct]
            if sess:
                mgr_args.extend(["--session", sess])
            res = call_local_colab_manager(mgr_args, timeout=60)
    elif args.action == "ensure-desktop":
        res = execute_attach_flow(
            args.state_home,
            slot="0",
            session_id=args.session_id or None,
            replace=True,
        )
    elif args.action == "desktop-watchdog":
        res = run_desktop_watchdog_loop(args.state_home)
    elif args.action == "local-start":
        res = _local_runner_module().start_local_server()
    elif args.action == "local-status":
        res = _local_runner_module().local_runner_status()
    elif args.action == "local-stop":
        res = _local_runner_module().stop_local_server()
    elif args.action == "pricing":
        mgr_args = ["pricing", "--refresh"]
        res = call_local_colab_manager(mgr_args, timeout=25)
    elif args.action == "join-status":
        res = _join_status()
        res["desktop"] = get_desktop_slot_status(args.state_home)
    elif args.action == "summary":
        res = _status_summary(args.state_home)
    elif args.action == "status":
        st = call_local_colab_manager(["status"], timeout=30)
        _ca_s = extract_colab_account_summary(st)
        if _ca_s:
            save_colab_account_cache(args.state_home, _ca_s)
        st["desktop"] = get_desktop_slot_status(args.state_home)
        st["runtime_failures"] = runtime_failures()
        st["saved_tesolo_instance"] = load_saved_instance(args.state_home, session_id=args.session_id or None)
        res = st
    elif args.action == "cancel":
        res = cancel_desktop_launch(timeout=15, slot=args.slot if args.slot in (*COLAB_SLOT_STRS, "all") else None)
    elif args.action == "stop":
        res = execute_stop_flow(args.state_home, args.slot, session_id=args.session_id or None, force=args.force)
    elif args.action == "release-window-pid":
        window_pid, window_token = _resolve_window_pid_and_token() if args.end_window else (0, "")
        res = release_window_pid(
            args.state_home,
            pid=int(args.pid or window_pid or 0),
            child_pid=int(args.child_pid or 0),
            window_token=str(args.window_token or window_token or ""),
            fallback_slot=int(args.fallback_slot or 0),
            fallback_origin=str(args.fallback_origin or ""),
            ending_session=args.session_id if args.end_window else None,
            cutoff_ns=args.before_binding_ns or time.time_ns(),
            dry_run=bool(args.dry_run),
        )
    elif args.action == "model-presets-list":
        _slot_ov = int(args.slot) if args.slot in ("0", *COLAB_SLOT_STRS) else None
        _tgt_ov = args.target if ("--target" in sys.argv) else None
        info = detect_active_card_and_origin(
            args.state_home,
            session_id=args.session_id or None,
            target_override=_tgt_ov,
            slot_override=_slot_ov,
            origin_override=args.fallback_origin or None,
            model_family_override=(args.model_family or None),
        )
        req_inst = int(args.instance_slots) if int(args.instance_slots or 0) > 0 else None
        view_presets = (
            [evaluate_preset(cp) for cp in presets_for(info["target"], info["model_family"], instance_slots=req_inst)]
            if req_inst is not None
            else info["presets"]
        )
        res = {
            "ok": True,
            "action": "model-presets-list",
            "target": info["target"],
            "card_title": TARGET_BY_ID[info["target"]]["compact_title"],
            "slot": info["slot"],
            "origin": info["origin"],
            "model_family": info["model_family"],
            "model": info["model"],
            "instance_slots": info["instance_slots"],
            "bound_window_count": info["bound_window_count"],
            "free_instance_slots": info["free_instance_slots"],
            "valid_instance_slots": info["valid_instance_slots"],
            "compatible_model_families": info["compatible_model_families"],
            "active_preset_id": info["active_preset_id"],
            "current_settings": _current_model_settings(info),
            "presets": view_presets,
            "presets_by_model_family": info["presets_by_model_family"],
        }
    elif args.action == "model-preset-apply":
        _slot_ov = int(args.slot) if args.slot in ("0", *COLAB_SLOT_STRS) else None
        _tgt_ov = args.target if ("--target" in sys.argv) else None
        custom_params = info = None
        if not args.preset and (limits or args.instance_slots is not None or args.dry_run):
            info = detect_active_card_and_origin(args.state_home, session_id=args.session_id or None,
                                                 target_override=_tgt_ov, slot_override=_slot_ov,
                                                 origin_override=args.fallback_origin or None)
            args.preset = info["active_preset_id"]
            custom_params = _current_model_settings(info)
        elif (limits or args.instance_slots is not None) and (base := resolve_preset(args.preset)):
            custom_params = preset_params_dict(base)
        if custom_params is not None:
            check_engine(custom_params)
            if args.instance_slots is not None:
                custom_params["instance_slots"] = args.instance_slots
            _apply_limits(custom_params, limits)
            if "idle_timeout" not in limits:
                custom_params.pop("idle_timeout", None)
        res = execute_in_place_preset_reload(
            args.state_home,
            args.preset,
            custom_params=custom_params,
            current_info=info,
            session_id=args.session_id or None,
            target_override=_tgt_ov,
            slot_override=_slot_ov,
            origin_override=args.fallback_origin or None,
            dry_run=bool(args.dry_run),
            force=bool(args.force),
        )
    elif args.action == "join-popup":
        res = run_join_popup(
            args.state_home,
            session_id=args.session_id or None,
            auto_close_ms=max(0, int(args.auto_close_ms)),
        )
    elif args.action in ("model-presets", "model-popup"):
        _slot_ov = int(args.slot) if args.slot in ("0", *COLAB_SLOT_STRS) else None
        _tgt_ov = args.target if ("--target" in sys.argv) else None
        res = run_model_presets_modal(
            args.state_home,
            session_id=args.session_id or None,
            auto_close_ms=max(0, int(args.auto_close_ms)),
            target_override=_tgt_ov,
            slot_override=_slot_ov,
            origin_override=args.fallback_origin or None,
            model_family_override=(args.model_family or None),
            instance_slots_override=(int(args.instance_slots) if int(args.instance_slots or 0) > 0 else None),
        )
    elif args.action == "race":
        raw_tgts = [x.strip().lower() for x in (args.targets or "g4,a100,h100").split(",") if x.strip()]
        res = execute_race_flow(
            args.state_home,
            raw_tgts,
            colab_slot=args.slot if args.slot in ("auto", *COLAB_SLOT_STRS) else "auto",
            session_id=args.session_id or None,
            simulate_race=sim_active,
            model_family=(args.model_family or DEFAULT_MODEL_FAMILY),
            account=launch_account,
        )
    elif args.action == "quick":
        mf_q = normalize_model_family(args.model_family or offered_family(args.target))
        req_inst = int(args.instance_slots) if int(args.instance_slots or 0) > 0 else None
        def_pid = (
            default_preset_id_for(args.target, mf_q, instance_slots=req_inst)
            or default_preset_id_for(args.target, mf_q)
            or TARGET_BY_ID[args.target]["default_preset"]
        )
        pr = resolve_preset(def_pid)
        if pr is None:
            res = {"ok": False, "error": f"No preset found for target={args.target!r}, model_family={mf_q!r}, instance_slots={req_inst!r}"}
        else:
            p = preset_params_dict(pr, colab_slot=args.slot if args.slot in ("auto", *COLAB_SLOT_STRS) else "auto")
            if args.ple_quant and mf_q == FLASH_NEXT_MODEL_FAMILY:
                p["ple_quant"] = normalize_ple_quant(args.ple_quant, FLASH_NEXT_MODEL_FAMILY)
            res = _run_cli_launch(p)
    else:
        _tgt_pop = args.target if ("--target" in sys.argv) else None
        _tgts_pop = [x.strip().lower() for x in (args.targets or "").split(",") if x.strip()] if args.targets else None
        if limits.keys() & set(_ENGINE_KEYS):
            if _tgts_pop or args.slot in ("1","2"):
                invalid("Engine selection applies only to Desktop.")
            _tgt_pop = args.target
            check_engine(dict(target=_tgt_pop, model_family=args.model_family or offered_family(_tgt_pop)))
        res = run_tui_popup(
            args.state_home,
            auto_close_ms=max(0, int(args.auto_close_ms)),
            session_id=args.session_id or None,
            simulate_race=sim_active,
            initial_target=_tgt_pop,
            initial_targets=_tgts_pop,
            initial_model_family=(args.model_family or None),
            initial_instance_slots=(int(args.instance_slots) if int(args.instance_slots or 0) > 0 else None),
            acquire_on_start=bool(args.acquire_on_start),
            initial_step=("gpu_config" if args.step_2 else "gpu_select"),
            setup_values=args.setup_values,
            initial_limits=limits,
        )

    if res.get("reload_menu"):
        if os.name == "nt":
            raise SystemExit(subprocess.call([sys.executable, *sys.argv]))
        getattr(os, "execv")(sys.executable, [sys.executable, *sys.argv])
    _emit_result(res, args.result_file)
    raise SystemExit(0 if res.get("ok") or res.get("cancelled") else 1)


if __name__ == "__main__":
    main()
